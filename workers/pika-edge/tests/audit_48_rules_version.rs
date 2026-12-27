//! Search over rows that were written under an older `RULES_VERSION`: they are found, counted, and
//! paged like rows of the current version, and every title and snippet is scrubbed by the current
//! rules. Both search paths are tested: the route of the native server and the split RPCs of the Edge.

mod common;

use common::{WorkerHarness, body_str, json_body, session_hdr, user_msg};
use edge_store::util::format_iso_ms;
use pika_backend::jobs::JobMessage;
use pika_backend::split_rpc::{LocalSplitSearchCatalog, worker_execute_search};
use pika_core::EngineConfig;
use pika_core::read_pin::ReadScope;
use pika_core::redact::RULES_VERSION;
use pika_core::search_index::ReadScope as SearchScope;
use pika_core::search_index::pipeline::SearchRequestParams;
use pika_core::traits::SqlVal;
use pika_core::util::local_project_key;
use serde_json::{Value, json};

const UID: &str = "default";
const CWD: &str = "/work/rules";
const BASE_MS: i64 = 1_690_000_000_000;
const SCOPES: [ReadScope; 3] = [ReadScope::Owner, ReadScope::Agent, ReadScope::Public];

#[derive(Clone, Copy, Debug, Default)]
struct Query<'a> {
    q: &'a str,
    sort: Option<&'a str>,
    group: Option<&'a str>,
    limit: Option<i64>,
}

/// Status and body of an answer.
type Answer = (u16, Value);

struct Store {
    h: WorkerHarness,
    auth: String,
}

impl Store {
    async fn new() -> Self {
        let mut h = WorkerHarness::none_auth();
        h.engine_cfg = EngineConfig::edge_default();
        let (node_id, token) = h.create_node("rules-dev", true, None).await;
        let published = json!({ "projectKey": local_project_key(&node_id, CWD), "published": true });
        assert_eq!(h.patch_json("/api/v1/settings/publishing", vec![], published).await.status, 200);
        Self { h, auth: format!("Bearer {token}") }
    }

    /// Ingests session `n` with one message per text.
    async fn ingest(&mut self, n: i64, texts: &[&str]) {
        let id = format!("s-{n}");
        let at = |m: usize| format_iso_ms(BASE_MS + n * 60_000 + i64::try_from(m).unwrap() * 1_000);
        let mut lines = vec![session_hdr(&id, &at(0), CWD)];
        lines.extend(texts.iter().enumerate().map(|(m, text)| user_msg(&format!("m{m}"), &at(m), *text)));
        let stream = json!({ "key": format!("session:{id}"), "kind": "session", "offset": 0, "lines": lines });
        let resp = self.h.ingest_batch(&self.auth, json!({ "streams": [stream] })).await;
        assert_eq!(resp.status, 200, "{}", body_str(&resp));
        self.h.queued.clear();
    }

    async fn flush(&self) {
        self.h.run_job_now(&JobMessage::FlushHot { uid: UID.into(), force_all: true, req_id: None }).await;
        assert_eq!(self.count("search_hot"), 0);
    }

    fn count(&self, table: &str) -> i64 {
        self.h.query_i64(&format!("SELECT COUNT(*) FROM {table}"), &[])
    }

    fn mark(&self, table: &str, version: u32) {
        self.h.exec(&format!("UPDATE {table} SET rules_ver = ?1"), &[SqlVal::Int(version.into())]);
    }

    async fn by_route(&mut self, scope: ReadScope, query: Query<'_>, cursor: Option<&str>) -> Answer {
        let base = match scope {
            ReadScope::Owner => "/api/v1/search",
            ReadScope::Agent => "/api/node/agent/search",
            ReadScope::Public => "/api/public/search",
        };
        let limit = query.limit.map(|n| n.to_string());
        let params = [("sort", query.sort), ("group", query.group), ("limit", limit.as_deref()), ("cursor", cursor)];
        let mut path = format!("{base}?q={}", query.q);
        for (name, value) in params {
            path.extend(value.map(|value| format!("&{name}={value}")));
        }
        let auth = self.auth.clone();
        let resp = match scope {
            ReadScope::Agent => self.h.get_auth(&path, &auth).await,
            _ => self.h.get(&path).await,
        };
        (resp.status, json_body(&resp))
    }

    async fn by_split_rpc(&self, scope: ReadScope, query: Query<'_>, cursor: Option<&str>) -> Answer {
        let h = &self.h;
        let catalog =
            LocalSplitSearchCatalog { engine_cfg: &h.engine_cfg, meta: &h.meta, clock: &h.clock, uid: UID };
        let params = SearchRequestParams {
            q: Some(query.q),
            sort: query.sort,
            group: query.group,
            limit: query.limit,
            cursor,
            scope: match scope {
                ReadScope::Owner => SearchScope::Owner,
                ReadScope::Agent => SearchScope::Agent,
                ReadScope::Public => SearchScope::Public,
            },
            exclude_hidden: scope != ReadScope::Owner,
            ..Default::default()
        };
        let result = worker_execute_search(
            &catalog, &h.objs, &h.codec, &h.clock, &h.sems, scope, &params,
        )
        .await;
        match result {
            Ok((body, _, _)) => (200, body),
            Err(err) => (err.http_status(), json!({ "message": err.to_string() })),
        }
    }

    /// All pages of both paths, up to the first one that fails.
    async fn pages(&mut self, scope: ReadScope, query: Query<'_>) -> Vec<Answer> {
        let mut pages = Vec::new();
        for edge in [false, true] {
            let mut cursor = None::<String>;
            loop {
                let answer = match edge {
                    false => self.by_route(scope, query, cursor.as_deref()).await,
                    true => self.by_split_rpc(scope, query, cursor.as_deref()).await,
                };
                cursor = answer.1["nextCursor"].as_str().map(str::to_owned);
                pages.push(answer);
                if cursor.is_none() {
                    break;
                }
            }
        }
        pages
    }
}

fn hits(pages: &[Answer]) -> usize {
    pages.iter().map(|(_, body)| body["items"].as_array().map_or(0, Vec::len)).sum()
}

#[tokio::test]
async fn audit_48_old_rows_answer_like_current_rows() {
    const SESSIONS: usize = 120;
    const ENTRIES: usize = SESSIONS * 3;
    let mut store = Store::new().await;
    for n in 0..SESSIONS {
        store.ingest(i64::try_from(n).unwrap(), &["needleword one", "two needleword", "needleword three"]).await;
        if n % 30 == 29 && n + 1 < SESSIONS {
            store.flush().await;
        }
    }
    assert_eq!((store.count("index_segments"), store.count("search_hot")), (3, 90));

    let flat = Query { q: "needleword", ..Default::default() };
    let grouped = Query { group: Some("session"), ..flat };
    let ranked = |query| Query { sort: Some("relevance"), ..query };
    // The number of hits or groups on all pages of one path.
    let queries = [
        (flat, ENTRIES),
        (Query { limit: Some(200), ..flat }, ENTRIES),
        (ranked(flat), 50),
        (Query { limit: Some(100), ..ranked(flat) }, 100),
        (grouped, 20),
        (Query { limit: Some(100), ..grouped }, 100),
        (Query { limit: Some(100), ..ranked(grouped) }, 100),
    ];
    let mut failed = Vec::new();
    for scope in SCOPES {
        for (query, expected) in queries {
            for table in ["index_segments", "search_hot"] {
                store.mark(table, RULES_VERSION);
            }
            let current = store.pages(scope, query).await;
            assert_eq!(hits(&current), 2 * expected, "{scope:?} {query:?}");
            for old_tables in [&["index_segments", "search_hot"][..], &["index_segments"], &["search_hot"]] {
                for table in ["index_segments", "search_hot"] {
                    store.mark(table, RULES_VERSION - u32::from(old_tables.contains(&table)));
                }
                let old = store.pages(scope, query).await;
                if old != current {
                    let answers: Vec<_> = old.iter().map(|(status, body)| (status, &body["message"])).collect();
                    failed.push(format!("{scope:?} {query:?}, old {old_tables:?}: {} hits, {answers:?}", hits(&old)));
                }
            }
        }
    }
    assert!(failed.is_empty(), "{} differ from a current store:\n{}", failed.len(), failed.join("\n"));
}
