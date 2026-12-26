//! A session link that does not fit into the checkpoint of its stream survives every later batch,
//! and a link that an earlier build dropped comes back from the stored copy, with the parent that it
//! names. Until then its session is no top-level session for dreams.

mod common;

use std::collections::BTreeSet;
use std::sync::Mutex;

use anyhow::Result;
use common::{SqliteTestMeta, WorkerHarness, body_str, json_body, user_msg};
use pika_backend::handlers::HttpResponse;
use pika_backend::maintenance::{
    AlarmPlan, AlarmTickReport, StepFailure, plan_alarm_jobs, reindex_user, restore_dropped_links,
    run_alarm_tick,
};
use pika_core::catalog::{self, FOLD_MAX_BYTES, HIDDEN_SESSION_IDS_SQL, SETTING_CATALOG_REV};
use pika_core::fold::{
    ARENA_AGENT_TYPE, FoldState, MEMORY_DREAM_AGENT_TYPE, compute_session_project,
    restore_dropped_session_link, session_id_from_file, str_field,
};
use pika_core::pdx::{PdxFoldCheckpoint, SessionFoldCheckpoint, encode_fold_checkpoint};
use pika_core::redact::RULES_VERSION;
use pika_core::search_seam::{DocKey, SearchDoc, SearchKind, add_search_docs};
use pika_core::traits::{Clock, Meta, MetaRead, MetaTx, SqlRow, SqlVal};
use pika_core::util::{local_project_key, xxh3_64};
use serde_json::{Value, json};

const UID: &str = "default";
const CWD: &str = "/work/sandbox/step-7";
const CWD_FOLDER: &str = "step-7";
const REPO: &str = "/work/checkouts/harbor";
const REPO_FOLDER: &str = "harbor";
const PARENT: &str = "parent-1";
const TS: &str = "2026-06-01T10:00:00Z";
const LEASE: &str = "/api/node/agent/memory/dream/lease";
const KIB: usize = 1024;
/// 2026-06-01T12:00:00Z, the day of the ingested sessions.
const NOW_MS: i64 = 1_780_315_200_000;

// =========================================================================
// Helpers
// =========================================================================

/// One node with read access.
struct Fixture {
    h: WorkerHarness,
    node: String,
    auth: String,
}

/// What is stored of a session.
#[derive(Clone, Debug, PartialEq)]
struct Stored {
    link: Option<String>,
    project: Option<String>,
    project_key: Option<String>,
    parent: Option<String>,
    herder_run_id: Option<String>,
    /// `session_links.source` and `.data`.
    copy: Option<(String, Option<String>)>,
}

fn text(v: &str) -> SqlVal {
    SqlVal::Text(v.to_owned())
}

fn header(id: &str, cwd: &str, parent: Option<&str>) -> String {
    let mut line = json!({ "type": "session", "id": id, "timestamp": TS, "cwd": cwd });
    if let Some(parent) = parent {
        line["parentSession"] = json!(format!("/home/me/sessions/2026_{parent}.jsonl"));
    }
    line.to_string()
}

fn link_line(data: &Value) -> String {
    json!({
        "type": "custom", "customType": "pi-extensions.session-link", "id": "link", "timestamp": TS,
        "data": data,
    })
    .to_string()
}

/// The link of a superagent child in a Herder step, with a long task, padded to `size` bytes by a
/// key that nothing but the stored link knows.
fn link_data(size: usize, task: &str) -> Value {
    let mut data = json!({
        "kind": "herder-step",
        "parentSessionId": PARENT,
        "parentSessionFile": format!("/home/me/sessions/2026_{PARENT}.jsonl"),
        "parentToolCallId": "call-1",
        "agentId": "agent-1",
        "agentType": "ticket",
        "description": "Mend the harbor wall",
        "herder": {
            "runId": "run-1", "stepKey": "step-key-7", "stepId": "step-id-7", "task": task,
            "role": "worker", "attempt": 1, "launch": 1, "repo": REPO,
        },
        "superagent": { "ticketId": 7, "branch": "pi/7-wall", "title": "Harbor wall" },
        "notes": "",
    });
    let rest = size.checked_sub(data.to_string().len()).expect("the link is longer than asked");
    data["notes"] = json!("n".repeat(rest));
    assert_eq!(data.to_string().len(), size);
    data
}

fn long_task() -> String {
    "Mend the \"north\" wall über der Brücke.\n".repeat(40)
}

impl Fixture {
    async fn new() -> Self {
        let mut h = WorkerHarness::none_auth();
        h.clock.set(NOW_MS);
        let (node, token) = h.create_node("link-dev", true, None).await;
        Self { h, node, auth: format!("Bearer {token}") }
    }

    fn scope(&self) -> String {
        local_project_key(&self.node, CWD)
    }

    fn sid(&self, id: &str) -> i64 {
        self.h.query_i64("SELECT sid FROM sessions WHERE id = ?1", &[text(id)])
    }

    async fn send(&mut self, id: &str, lines: &[String], meta: Option<Value>) {
        let key = format!("session:{id}");
        let sql = "SELECT COALESCE(MAX(length), 0) FROM streams WHERE key = ?1";
        let offset = self.h.query_i64(sql, &[text(&key)]);
        let mut stream = json!({ "key": key, "kind": "session", "offset": offset, "lines": lines });
        if let Some(meta) = meta {
            stream["meta"] = meta;
        }
        let resp = self.h.ingest_batch(&self.auth, json!({ "streams": [stream] })).await;
        assert_eq!(resp.status, 200, "ingest of {id}: {}", body_str(&resp));
    }

    async fn append(&mut self, id: &str, lines: &[String]) {
        self.send(id, lines, None).await;
    }

    /// Records a child with this link and one more entry.
    async fn child(&mut self, id: &str, link: &Value) {
        let lines = [header(id, CWD, None), link_line(link), user_msg("m0", TS, "first words")];
        self.append(id, &lines).await;
    }

    fn stored(&self, id: &str) -> Stored {
        let sql = "SELECT s.link, s.project, s.project_key, s.parent_session_id, s.herder_run_id,
                          l.source, l.data
                   FROM sessions s LEFT JOIN session_links l ON l.sid = s.sid WHERE s.id = ?1";
        let row = self.h.meta.read(|r| r.query_opt(sql, &[text(id)])).unwrap().expect("a session");
        let col = |i: usize| row.get_opt_str(i).unwrap().map(str::to_owned);
        Stored {
            link: col(0),
            project: col(1),
            project_key: col(2),
            parent: col(3),
            herder_run_id: col(4),
            copy: col(5).map(|source| (source, col(6))),
        }
    }

    /// The checkpoint of the stream, which must be under its bound.
    fn checkpoint(&self, id: &str) -> SessionFoldCheckpoint {
        let stream = self
            .h
            .meta
            .read(|r| catalog::get_stream_by_key(r, &format!("session:{id}")))
            .unwrap()
            .expect("a stream");
        let bytes = stream.fold.expect("a checkpoint");
        assert!(bytes.len() < FOLD_MAX_BYTES, "{id}: a checkpoint of {} bytes", bytes.len());
        match FoldState::decode(&bytes).unwrap() {
            FoldState::Session(fold) => fold,
            FoldState::Herder(_) => panic!("{id} is a session"),
        }
    }

    /// Leaves the session as an earlier build does after a batch that follows its large link: no
    /// link in the row and the checkpoint, and the project of the working directory.
    fn drop_link(&self, id: &str) {
        let mut fold = self.checkpoint(id);
        fold.link = None;
        fold.project = Some(CWD_FOLDER.to_owned());
        let bytes = encode_fold_checkpoint(&PdxFoldCheckpoint::Session(fold)).unwrap();
        let sid = SqlVal::Int(self.sid(id));
        self.h.exec("UPDATE streams SET fold = ?2 WHERE id = ?1", &[sid.clone(), SqlVal::Blob(bytes)]);
        self.h.exec(
            "UPDATE sessions SET link = NULL, project = ?2 WHERE sid = ?1",
            &[sid, text(CWD_FOLDER)],
        );
    }

    /// Leaves a session whose link was dropped as an earlier build does after another header line:
    /// the header has replaced the stored copy, and with it the parent.
    fn replace_copy(&self, id: &str) {
        let sid = [SqlVal::Int(self.sid(id))];
        self.h.exec(
            "INSERT OR REPLACE INTO session_links (sid, source, seq, parent_session_id)
             VALUES (?1, 'header', 3, 'other-parent')",
            &sid,
        );
        self.h.exec("UPDATE sessions SET parent_session_id = 'other-parent' WHERE sid = ?1", &sid);
    }

    fn set_checkpoint(&self, id: &str, fold: SessionFoldCheckpoint) {
        let bytes = encode_fold_checkpoint(&PdxFoldCheckpoint::Session(fold)).unwrap();
        let params = [SqlVal::Int(self.sid(id)), SqlVal::Blob(bytes)];
        self.h.exec("UPDATE streams SET fold = ?2 WHERE id = ?1", &params);
    }

    /// Leaves a child as an earlier build does that has dropped its link and then reads another
    /// header line without a parent: only an earlier header can name one now. The stored copy of
    /// the link is untouched.
    fn lose_parent(&self, id: &str) {
        self.drop_link(id);
        let mut fold = self.checkpoint(id);
        let old = fold.parent_session_id.take();
        let new = fold.header_parent.as_deref().and_then(session_id_from_file);
        for (parent, delta) in [(&old, -1), (&new, 1)] {
            if let Some(parent) = parent {
                self.h.exec(
                    "UPDATE sessions SET child_count = MAX(0, child_count + ?2) WHERE id = ?1",
                    &[text(parent), SqlVal::Int(delta)],
                );
            }
        }
        fold.parent_session_id = new.clone();
        self.set_checkpoint(id, fold);
        self.h.exec(
            "UPDATE sessions SET parent_session_id = ?2 WHERE id = ?1",
            &[text(id), new.map_or(SqlVal::Null, |new| text(&new))],
        );
    }

    /// Records one more message, which is in the search index even if the session is private: an
    /// earlier build that has lost the parent does not know that.
    async fn append_indexed(&mut self, id: &str, body: &str) {
        self.append(id, &[user_msg("indexed", TS, body)]).await;
        let sid = self.sid(id);
        let sql = "SELECT line_count - 1 FROM streams WHERE id = ?1";
        let seq = u32::try_from(self.h.query_i64(sql, &[SqlVal::Int(sid)])).unwrap();
        let doc = SearchDoc {
            key: DocKey { at_ms: 1_000, sid: u32::try_from(sid).unwrap(), seq, part: 0 },
            rules_ver: RULES_VERSION,
            kind: SearchKind::User,
            entry_id: None,
            text_xxh3: xxh3_64(body.as_bytes()),
            scrubbed_text: body.to_owned(),
        };
        self.h.meta.tx(|tx| add_search_docs(tx, &[doc])).unwrap();
    }

    /// `sessions.child_count`.
    fn child_count(&self, id: &str) -> i64 {
        self.h.query_i64("SELECT child_count FROM sessions WHERE id = ?1", &[text(id)])
    }

    fn is_recorded(&self, id: &str) -> bool {
        self.h.query_i64("SELECT COUNT(*) FROM sessions WHERE id = ?1", &[text(id)]) > 0
    }

    fn is_hidden(&self, id: &str) -> bool {
        self.h.query_i64(&format!("SELECT ?1 IN ({HIDDEN_SESSION_IDS_SQL})"), &[text(id)]) > 0
    }

    /// All that a restore may write.
    fn written(&self) -> String {
        let tables = [
            "SELECT * FROM sessions ORDER BY sid",
            "SELECT id, hex(fold) FROM streams ORDER BY id",
            "SELECT * FROM index_dead_upto ORDER BY sid",
            "SELECT * FROM index_dead_doc ORDER BY sid, seq, part",
            "SELECT hex(value) FROM settings WHERE key = 'tombstone_gen'",
        ];
        let rows = self.h.meta.read(|r| tables.iter().map(|sql| r.query(sql, &[])).collect());
        let rows: Vec<Vec<SqlRow>> = rows.unwrap();
        format!("{rows:#?}")
    }

    async fn tick(&self) -> AlarmTickReport {
        let h = &self.h;
        run_alarm_tick(&h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, UID)
            .await
            .expect("a tick")
    }

    fn plan(&self) -> AlarmPlan {
        let now_ms = self.h.clock.now_ms();
        plan_alarm_jobs(&self.h.engine_cfg, &self.h.meta, now_ms, UID).expect("a plan")
    }

    async fn post(&mut self, path: &str, body: Value) -> HttpResponse {
        self.h.post_json(path, vec![("authorization", &self.auth)], body).await
    }

    /// The sessions that a dream of the scope of `CWD` gets now.
    async fn leased(&mut self) -> BTreeSet<String> {
        let body = json!({ "scopeKey": self.scope(), "mode": "manual" });
        let resp = self.post(LEASE, body).await;
        assert_eq!(resp.status, 200, "lease: {}", body_str(&resp));
        let granted = json_body(&resp);
        let path = format!(
            "/api/node/agent/memory/dream/{}/release",
            granted["lease"]["id"].as_str().unwrap()
        );
        let resp = self.post(&path, json!({ "outcome": "aborted" })).await;
        assert_eq!(resp.status, 200, "release: {}", body_str(&resp));
        let sessions = granted["sessions"].as_array().unwrap();
        sessions.iter().map(|s| s["id"].as_str().unwrap().to_owned()).collect()
    }
}

fn set(ids: &[&str]) -> BTreeSet<String> {
    ids.iter().map(|id| (*id).to_owned()).collect()
}

// =========================================================================
// Ingest in batches
// =========================================================================

/// Ingests a child with a link of `size` bytes step by step and checks it after each one.
async fn ingest_in_steps(size: usize, words: &str) {
    let what = format!("a link of {size} bytes, turns of {} bytes", words.len());
    let mut f = Fixture::new().await;
    let data = link_data(size, &long_task());
    f.append("child", &[header("child", CWD, None), link_line(&data), user_msg("m0", TS, words)]).await;

    let first = f.stored("child");
    let copy = first.copy.clone().and_then(|(_, data)| data).expect("a stored copy");
    if size <= 32 * KIB {
        assert_eq!(copy, data.to_string(), "{what}: kept whole");
    } else {
        let kept: Value = serde_json::from_str(&copy).unwrap();
        assert_eq!(kept["herder"], data["herder"], "{what}: only the unknown keys are gone");
        assert_eq!(kept.get("superagent"), None, "{what}");
    }
    let expected = Stored {
        link: Some(copy.clone()),
        project: Some(REPO_FOLDER.to_owned()),
        project_key: Some(f.scope()),
        parent: Some(PARENT.to_owned()),
        herder_run_id: Some("run-1".to_owned()),
        copy: Some(("entry".to_owned(), Some(copy))),
    };
    assert_eq!(first, expected, "{what}: after the first batch");

    for n in 1..3 {
        f.append("child", &[user_msg(&format!("m{n}"), TS, words)]).await;
        assert_eq!(f.stored("child"), expected, "{what}: after batch {}", n + 1);
        f.checkpoint("child");
    }

    let repository = "https://example.com/team/harbor";
    f.send("child", &[], Some(json!({ "repository": repository }))).await;
    let expected = Stored { project_key: Some(format!("repo:{repository}")), ..expected };
    assert_eq!(f.stored("child"), expected, "{what}: after a change of the metadata");
    f.checkpoint("child");

    f.append("child", &[header("child", "/work/elsewhere", Some("other-parent"))]).await;
    assert_eq!(f.stored("child"), expected, "{what}: after another header");
    f.checkpoint("child");
    f.append("child", &[user_msg("m9", TS, words)]).await;
    assert_eq!(f.stored("child"), expected, "{what}: after the last batch");
    f.checkpoint("child");
}

#[tokio::test]
async fn audit_36_link_of_20_kib_survives_batches_metadata_and_a_header() {
    ingest_in_steps(20 * KIB, "short words").await;
}

#[tokio::test]
async fn audit_36_links_around_every_bound_survive() {
    for size in [12, 16, 31, 40] {
        ingest_in_steps(size * KIB, "short words").await;
    }
}

#[tokio::test]
async fn audit_36_links_survive_beside_a_long_open_turn() {
    for size in [12, 16, 20, 31, 40] {
        ingest_in_steps(size * KIB, &"Größe \"x\" ".repeat(900)).await;
    }
}

/// The rest of this checkpoint leaves no room for the compact form either.
#[tokio::test]
async fn audit_36_link_without_any_room_in_the_checkpoint_survives() {
    let mut f = Fixture::new().await;
    let data = link_data(20 * KIB, &long_task().repeat(4));
    let mut lines = vec![header("child", CWD, None), link_line(&data)];
    // The checkpoint lists the models of the session.
    for n in 0..56 {
        let model = format!("model-{n:02}-{}", "m".repeat(240));
        let message = json!({ "role": "assistant", "model": model, "content": [], "stopReason": "stop" });
        lines.push(json!({ "type": "message", "timestamp": TS, "message": message }).to_string());
    }
    f.append("child", &lines).await;
    assert_eq!(f.checkpoint("child").link, None, "the case needs a dropped link");
    for n in 0..3 {
        f.append("child", &[user_msg(&format!("m{n}"), TS, "words")]).await;
        let stored = f.stored("child");
        assert_eq!(stored.link, Some(data.to_string()), "after batch {}", n + 2);
        assert_eq!(stored.project.as_deref(), Some(REPO_FOLDER));
        assert_eq!(f.checkpoint("child").link, None);
    }
    f.append("child", &[header("child", CWD, Some("other-parent"))]).await;
    let stored = f.stored("child");
    assert_eq!(stored.link, Some(data.to_string()), "after another header");
    assert_eq!(stored.parent.as_deref(), Some(PARENT));
}

/// A parent and a repository too long for the compact form are missing there, but not in the row.
#[tokio::test]
async fn audit_36_overlong_parent_and_repo_survive() {
    let mut f = Fixture::new().await;
    let (parent, repo) = ("p".repeat(5 * KIB), format!("/work/{}/harbor", "r".repeat(5 * KIB)));
    let mut data = link_data(12 * KIB, "task");
    data["parentSessionId"] = json!(parent);
    data["herder"]["repo"] = json!(repo);
    f.child("child", &data).await;
    let first = f.stored("child");
    assert_eq!((first.parent.as_deref(), first.project.as_deref()), (Some(&*parent), Some(REPO_FOLDER)));
    f.append("child", &[user_msg("m1", TS, "words")]).await;
    assert_eq!(f.stored("child"), first);
    f.append("child", &[header("child", CWD, Some("other-parent"))]).await;
    assert_eq!(f.stored("child"), first, "after another header");
}

/// Facts of one line hold at most 64 KiB, in which this link counts twice over.
#[tokio::test]
async fn audit_36_link_too_large_for_its_facts_keeps_repo_and_task() {
    let mut f = Fixture::new().await;
    let mut data = link_data(2 * KIB, "Mend the wall");
    data["agentType"] = json!(MEMORY_DREAM_AGENT_TYPE);
    data["notes"] = json!("");
    // Each quote takes two bytes in the link and four in the facts.
    data["notes"] = json!("\"".repeat((32 * KIB - data.to_string().len()) / 2));
    f.child("child", &data).await;
    let first = f.stored("child");
    let link: Value = serde_json::from_str(first.link.as_deref().expect("a link")).unwrap();
    assert_eq!(link.get("notes"), None, "the case needs a link that was shortened");
    assert_eq!(link["agentType"], MEMORY_DREAM_AGENT_TYPE);
    assert_eq!(link["herder"], data["herder"]);
    assert_eq!(first.project.as_deref(), Some(REPO_FOLDER));
    f.append("child", &[user_msg("m1", TS, "words")]).await;
    assert_eq!(f.stored("child"), first);
}

/// The repository and the task may not push the rest of a link out of the facts.
#[tokio::test]
async fn audit_36_repo_and_task_give_way_when_the_facts_are_full() {
    // Each of these takes 13 bytes in the facts, which leaves less than 2,000 for the two.
    let filler = |n: usize| json!("\u{1}".repeat(n));
    let cases = [(0, 1_000, true), (0, 2_000, false), (40 * KIB, 1_000, true), (40 * KIB, 2_000, false)];
    for (size, repo_len, has_repo) in cases {
        let what = format!("notes of {size} bytes, a repository of {repo_len}");
        let mut f = Fixture::new().await;
        let repo = format!("/work/{}/harbor", "r".repeat(repo_len));
        let data = json!({
            "agentType": MEMORY_DREAM_AGENT_TYPE, "parentSessionId": PARENT,
            "parentSessionFile": filler(2_000), "description": filler(2_000),
            "parentToolCallId": filler(215), "agentId": filler(215), "workflowId": filler(215),
            "parentAgentId": filler(215),
            "herder": { "repo": repo, "task": "t".repeat(1_500), "runId": "run-1" },
            "notes": "n".repeat(size),
        });
        f.child("child", &data).await;
        let stored = f.stored("child");
        let link: Value = serde_json::from_str(stored.link.as_deref().expect("a link")).unwrap();
        assert_eq!(link["agentType"], MEMORY_DREAM_AGENT_TYPE, "{what}");
        assert_eq!(link["description"], data["description"], "{what}");
        assert_eq!(link["herder"].get("task"), None, "{what}");
        assert_eq!(link["herder"].get("repo").is_some(), has_repo, "{what}");
        assert_eq!(stored.parent.as_deref(), Some(PARENT), "{what}");
        let project = if has_repo { REPO_FOLDER } else { CWD_FOLDER };
        assert_eq!(stored.project.as_deref(), Some(project), "{what}");
    }
}

#[tokio::test]
async fn audit_36_later_link_entry_replaces_the_link() {
    let mut f = Fixture::new().await;
    f.child("child", &link_data(20 * KIB, "first")).await;
    f.append("child", &[user_msg("m1", TS, "words")]).await;
    let mut second = link_data(21 * KIB, "second");
    second["parentSessionId"] = json!("parent-2");
    second["herder"]["repo"] = json!("/work/checkouts/lighthouse");
    f.append("child", &[link_line(&second)]).await;
    for n in 2..4 {
        let stored = f.stored("child");
        assert_eq!(stored.link, Some(second.to_string()));
        assert_eq!(stored.project.as_deref(), Some("lighthouse"));
        assert_eq!(stored.parent.as_deref(), Some("parent-2"));
        f.append("child", &[user_msg(&format!("m{n}"), TS, "words")]).await;
    }
}

#[tokio::test]
async fn audit_36_reindex_gives_the_same_link_and_project() {
    let mut f = Fixture::new().await;
    for size in [12, 20, 31, 40] {
        let id = format!("child-{size}");
        f.child(&id, &link_data(size * KIB, &long_task())).await;
        for n in 1..3 {
            f.append(&id, &[user_msg(&format!("m{n}"), TS, "more words")]).await;
        }
    }
    let ids = ["child-12", "child-20", "child-31", "child-40"];
    let before: Vec<Stored> = ids.iter().map(|id| f.stored(id)).collect();
    let h = &f.h;
    reindex_user(&h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.prices, UID)
        .await
        .expect("reindex");
    for (id, before) in ids.iter().zip(before) {
        assert_eq!(before.project.as_deref(), Some(REPO_FOLDER), "{id}");
        assert_eq!(f.stored(id), before, "{id}");
        f.checkpoint(id);
    }
}

// =========================================================================
// The compact form
// =========================================================================

/// The link as a checkpoint keeps it that has no room for `data`.
fn compact(data: &Value) -> Value {
    let FoldState::Session(mut fold) = FoldState::new_session("s".to_owned(), "dev".to_owned()) else {
        unreachable!()
    };
    let mut data = data.clone();
    data["padding"] = json!("p".repeat(FOLD_MAX_BYTES));
    fold.link = Some(data.to_string());
    fold.is_child_link = true;
    let bytes = FoldState::Session(fold).encode_bounded().unwrap();
    assert!(bytes.len() < FOLD_MAX_BYTES);
    let FoldState::Session(fold) = FoldState::decode(&bytes).unwrap() else { unreachable!() };
    let link = fold.link.expect("a compact link");
    assert!(link.len() <= 4_096, "{} bytes: {link}", link.len());
    let link: Value = serde_json::from_str(&link).unwrap();
    assert!(link.is_object() && link.get("padding").is_none());
    link
}

/// As the fold decides about a link entry.
fn is_private(link: &Value) -> bool {
    matches!(str_field(link, "agentType"), Some(MEMORY_DREAM_AGENT_TYPE | ARENA_AGENT_TYPE))
        || link["foremanArena"].as_bool() == Some(true)
}

fn parent_of(link: &Value) -> Option<String> {
    str_field(link, "parentSessionId")
        .map(str::to_owned)
        .or_else(|| str_field(link, "parentSessionFile").and_then(session_id_from_file))
}

fn project_of(link: &Value) -> Option<String> {
    compute_session_project(None, Some(&link.to_string()), Some(CWD))
}

#[test]
fn audit_36_compact_form_keeps_what_later_code_reads() {
    let mut data = link_data(2 * KIB, "Mend the wall");
    data["foremanArena"] = json!(true);
    let expected = json!({
        "kind": "herder-step", "parentSessionId": PARENT, "parentToolCallId": "call-1",
        "agentType": "ticket", "description": "Mend the harbor wall", "foremanArena": true,
        "herder": {
            "runId": "run-1", "stepKey": "step-key-7", "role": "worker", "task": "Mend the wall",
            "repo": REPO,
        },
    });
    assert_eq!(compact(&data), expected);

    // The file names the parent only when there is no id.
    data.as_object_mut().unwrap().remove("parentSessionId");
    let link = compact(&data);
    assert_eq!(link["parentSessionFile"], data["parentSessionFile"]);
    assert_eq!(parent_of(&link).as_deref(), Some(PARENT));
    assert_eq!(compact(&json!({})), json!({}));
}

#[test]
fn audit_36_compact_form_shortens_the_task_first() {
    for filler in ["x", "\u{1}", "\"", "語", "🚢"] {
        let long = filler.repeat(6 * KIB);
        let mut data = link_data(2 * KIB, "");
        data["herder"]["task"] = json!(long);
        data["description"] = json!("d".repeat(600));
        let link = compact(&data);
        assert_eq!(link["description"], json!("d".repeat(512)), "{filler:?}");
        for key in ["runId", "stepKey", "role", "repo"] {
            assert_eq!(link["herder"][key], data["herder"][key], "{filler:?}: {key}");
        }
        let task = link["herder"]["task"].as_str().expect("a shortened task");
        assert!(!task.is_empty() && long.starts_with(task), "{filler:?}");
        // Nothing is cut that had room.
        let len = link.to_string().len();
        assert!((4_096 - 16..=4_096).contains(&len), "{filler:?}: {len} bytes");
    }
}

/// splitmix64, so that every run builds the same links.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }

    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len())]
    }

    fn text(&mut self, max_chars: usize) -> String {
        const CHARS: &[char] =
            &['a', 'Z', '7', ' ', '/', '\\', '"', '\n', '\u{1}', '\u{1f}', '\u{7f}', 'é', '語', '🚢'];
        let plain = self.chance(40);
        (0..self.below(max_chars + 1)).map(|_| if plain { 'a' } else { *self.pick(CHARS) }).collect()
    }

    /// Mostly a text, sometimes a value that is none.
    fn value(&mut self, max_chars: usize) -> Value {
        match self.below(20) {
            0 => Value::Null,
            1 => json!(7),
            2 => json!(["a"]),
            _ => json!(self.text(max_chars)),
        }
    }

    /// A link whose parent and repository have at most `id_chars` characters each, and every other
    /// field at most `chars`.
    fn link(&mut self, id_chars: usize, chars: usize) -> Value {
        let mut link = json!({});
        let agent_types = [MEMORY_DREAM_AGENT_TYPE, ARENA_AGENT_TYPE, "worker", "memory-dreams"];
        if self.chance(80) {
            link["agentType"] =
                if self.chance(60) { json!(self.pick(&agent_types)) } else { self.value(chars) };
        }
        if self.chance(50) {
            let flags = [json!(true), json!(false), json!(1), json!("true"), Value::Null];
            link["foremanArena"] = self.pick(&flags).clone();
        }
        for (key, max) in [("parentSessionId", id_chars), ("parentSessionFile", id_chars)] {
            if self.chance(60) {
                link[key] = self.value(max);
            }
        }
        for key in ["kind", "description", "parentToolCallId", "agentId", "workflowId", "extra"] {
            if self.chance(70) {
                link[key] = self.value(chars);
            }
        }
        if self.chance(80) {
            let mut herder = json!({});
            if self.chance(70) {
                herder["repo"] = self.value(id_chars);
            }
            for key in ["runId", "stepKey", "stepId", "role", "task"] {
                if self.chance(70) {
                    herder[key] = self.value(chars);
                }
            }
            link["herder"] = if self.chance(95) { herder } else { json!("none") };
        }
        link
    }
}

#[test]
fn audit_36_compact_form_means_the_same_as_the_full_link() {
    let mut rng = Rng(0x36_36_36);
    let (mut private, mut parents, mut repos, mut shortened) = (0, 0, 0, 0);
    for case in 0..4_000 {
        let full = rng.link(150, if case % 2 == 0 { 40 } else { 3_000 });
        let short = compact(&full);
        assert_eq!(is_private(&short), is_private(&full), "case {case}: {full}");
        assert_eq!(parent_of(&short), parent_of(&full), "case {case}: {full}");
        assert_eq!(project_of(&short), project_of(&full), "case {case}: {full}");
        private += usize::from(is_private(&full));
        parents += usize::from(parent_of(&full).is_some());
        repos += usize::from(str_field(&full["herder"], "repo").is_some());
        shortened += usize::from(full.to_string().len() > 4_096);
    }
    for (what, count) in
        [("private", private), ("with a parent", parents), ("with a repo", repos), ("long", shortened)]
    {
        assert!((400..=3_800).contains(&count), "{count} generated links are {what}");
    }
}

/// With values of any length, a parent and a repository are whole or missing, never cut.
#[test]
fn audit_36_compact_form_never_cuts_a_name() {
    let mut rng = Rng(0x36);
    let mut left_out = 0;
    for case in 0..1_000 {
        let full = rng.link(5_000, 5_000);
        let short = compact(&full);
        assert_eq!(is_private(&short), is_private(&full), "case {case}");
        for (short, full) in [
            (&short["parentSessionId"], &full["parentSessionId"]),
            (&short["parentSessionFile"], &full["parentSessionFile"]),
            (&short["parentToolCallId"], &full["parentToolCallId"]),
            (&short["herder"]["repo"], &full["herder"]["repo"]),
            (&short["herder"]["runId"], &full["herder"]["runId"]),
            (&short["herder"]["stepKey"], &full["herder"]["stepKey"]),
        ] {
            assert!(short.is_null() || short == full, "case {case}: {short} of {full}");
            left_out += usize::from(short.is_null() && full.is_string());
        }
    }
    assert!(left_out > 100, "only {left_out} values were left out");
}

// =========================================================================
// Private sessions
// =========================================================================

async fn search_hits(f: &mut Fixture, prefix: &str, word: &str) -> usize {
    let auth = f.auth.clone();
    let hdrs = if prefix == "/api/node/agent" { vec![("authorization", auth.as_str())] } else { vec![] };
    let resp = f.h.get_hdrs(&format!("{prefix}/search?q={word}&limit=100"), hdrs).await;
    assert_eq!(resp.status, 200, "{prefix}: {}", body_str(&resp));
    json_body(&resp)["items"].as_array().unwrap().len()
}

/// The status of a session in a scope.
async fn status(f: &mut Fixture, prefix: &str, id: &str) -> u16 {
    let auth = f.auth.clone();
    let hdrs = if prefix == "/api/node/agent" { vec![("authorization", auth.as_str())] } else { vec![] };
    f.h.get_hdrs(&format!("{prefix}/sessions/{id}"), hdrs).await.status
}

#[tokio::test]
async fn audit_36_private_child_stays_hidden_after_each_batch() {
    let cases = [
        ("dream", true, "agentType", json!(MEMORY_DREAM_AGENT_TYPE)),
        ("arena flag", true, "foremanArena", json!(true)),
        ("neither", false, "foremanArena", json!(false)),
    ];
    for (what, private, key, value) in cases {
        let mut f = Fixture::new().await;
        let publish = json!({ "projectKey": f.scope(), "published": true });
        // The project exists once a session of it is recorded.
        f.append("other", &[header("other", CWD, None), user_msg("m", TS, "words")]).await;
        let resp = f.h.patch_json("/api/v1/settings/publishing", vec![], publish).await;
        assert_eq!(resp.status, 200, "{}", body_str(&resp));

        let mut data = link_data(20 * KIB, &long_task());
        data[key] = value;
        let steps: [Vec<String>; 5] = [
            vec![header("child", CWD, None), link_line(&data), user_msg("m0", TS, "zanzibar")],
            vec![user_msg("m1", TS, "zanzibar")],
            vec![header("child", CWD, Some("other")), user_msg("m2", TS, "zanzibar")],
            vec![user_msg("m3", TS, "zanzibar")],
            vec![user_msg("m4", TS, "zanzibar")],
        ];
        let mut said = 0;
        for (n, lines) in steps.iter().enumerate() {
            f.append("child", lines).await;
            let grandchild = json!({ "kind": "subagent", "parentSessionId": "child" });
            let id = format!("grandchild-{n}");
            f.append(
                &id,
                &[header(&id, CWD, None), link_line(&grandchild), user_msg("m", TS, "zanzibar")],
            )
            .await;
            said += 2;
            for prefix in ["/api/public", "/api/node/agent", "/api/v1"] {
                let hits = search_hits(&mut f, prefix, "zanzibar").await;
                assert_eq!(hits, if private { 0 } else { said }, "{what}: {prefix} after batch {n}");
                let hidden = private && prefix != "/api/v1";
                for id in ["child", "grandchild-0", &id] {
                    let expected = if hidden { 404 } else { 200 };
                    assert_eq!(status(&mut f, prefix, id).await, expected, "{what}: {prefix} {id} {n}");
                }
            }
            let leased = f.leased().await;
            assert_eq!(leased, set(&["other"]), "{what}: after batch {n}");
        }
    }
}

// =========================================================================
// Links that an earlier build dropped
// =========================================================================

/// A child whose link was dropped, and what is stored of it before that.
async fn dropped(f: &mut Fixture, id: &str) -> Stored {
    f.child(id, &link_data(20 * KIB, &long_task())).await;
    let before = f.stored(id);
    assert_eq!(before.project.as_deref(), Some(REPO_FOLDER));
    f.drop_link(id);
    let now = f.stored(id);
    assert_eq!((now.link, now.project.as_deref()), (None, Some(CWD_FOLDER)));
    before
}

#[tokio::test]
async fn audit_36_next_batch_restores_a_dropped_link() {
    let mut f = Fixture::new().await;
    let before = dropped(&mut f, "child").await;
    assert_eq!(f.leased().await, set(&[]), "while the link is missing");
    f.append("child", &[user_msg("m1", TS, "words")]).await;
    assert_eq!(f.stored("child"), before);
    assert!(f.checkpoint("child").link.is_some());
    assert_eq!(f.leased().await, set(&[]));
}

#[tokio::test]
async fn audit_36_next_header_restores_a_dropped_link() {
    let mut f = Fixture::new().await;
    let before = dropped(&mut f, "child").await;
    f.append("child", &[header("child", CWD, Some("other-parent"))]).await;
    assert_eq!(f.stored("child"), before);
}

#[tokio::test]
async fn audit_36_dropped_private_link_stays_private_after_a_header() {
    let mut f = Fixture::new().await;
    let mut data = link_data(20 * KIB, "task");
    data["agentType"] = json!(MEMORY_DREAM_AGENT_TYPE);
    f.child("dream", &data).await;
    f.drop_link("dream");
    let lines = [header("dream", CWD, Some("other-parent")), user_msg("m1", TS, "zanzibar")];
    f.append("dream", &lines).await;
    f.append("dream", &[user_msg("m2", TS, "zanzibar")]).await;
    assert_eq!(f.stored("dream").link, Some(data.to_string()));
    assert_eq!(status(&mut f, "/api/node/agent", "dream").await, 404);
    assert_eq!(search_hits(&mut f, "/api/v1", "zanzibar").await, 0);
    assert_eq!(f.leased().await, set(&[]));
}

#[tokio::test]
async fn audit_36_change_of_metadata_restores_a_dropped_link() {
    let mut f = Fixture::new().await;
    let before = dropped(&mut f, "child").await;
    let sid = f.sid("child");
    // The run id is read again too when it is missing.
    let mut fold = f.checkpoint("child");
    fold.herder_run_id = None;
    let bytes = encode_fold_checkpoint(&PdxFoldCheckpoint::Session(fold)).unwrap();
    f.h.exec("UPDATE streams SET fold = ?2 WHERE id = ?1", &[SqlVal::Int(sid), SqlVal::Blob(bytes)]);
    f.h.exec("UPDATE sessions SET herder_run_id = NULL WHERE sid = ?1", &[SqlVal::Int(sid)]);

    f.send("child", &[], Some(json!({ "note": "changed" }))).await;
    assert_eq!(f.stored("child"), before);
    let fold = f.checkpoint("child");
    assert!(fold.link.is_some());
    assert_eq!(fold.herder_run_id.as_deref(), Some("run-1"));
}

// =========================================================================
// The dream lease
// =========================================================================

#[tokio::test]
async fn audit_36_lease_leaves_out_a_child_without_its_link() {
    let mut f = Fixture::new().await;
    f.append("root", &[header("root", CWD, None), user_msg("m", TS, "words")]).await;
    f.append("fork", &[header("fork", CWD, Some("root")), user_msg("m", TS, "words")]).await;
    let orphan = json!({ "kind": "subagent", "agentType": "worker" });
    f.child("no-parent", &orphan).await;
    f.child("child", &link_data(2 * KIB, "task")).await;
    dropped(&mut f, "lost").await;
    dropped(&mut f, "lost-orphan").await;
    f.h.exec("UPDATE sessions SET parent_session_id = NULL WHERE id = 'lost-orphan'", &[]);
    assert_eq!(f.leased().await, set(&["root", "fork", "no-parent"]));

    assert_eq!(f.plan().link_failures, []);
    assert_eq!(f.leased().await, set(&["root", "fork", "no-parent"]), "after the pass");
    for id in ["lost", "lost-orphan"] {
        assert_eq!(f.stored(id).parent.as_deref(), Some(PARENT), "{id}");
    }
}

// =========================================================================
// Maintenance
// =========================================================================

/// The two callers of the pass.
#[derive(Clone, Copy, Debug)]
enum Maintenance {
    NativeTick,
    AlarmPlan,
}

const BOTH: [Maintenance; 2] = [Maintenance::NativeTick, Maintenance::AlarmPlan];

impl Maintenance {
    /// Runs it once and returns what it says about links.
    async fn run(self, f: &Fixture) -> Vec<StepFailure> {
        match self {
            Self::NativeTick => {
                let report = f.tick().await;
                // The seal reads the checkpoint too.
                let (links, others): (Vec<_>, Vec<_>) =
                    report.failures.into_iter().partition(|x| x.step == "links");
                assert!(others.iter().all(|x| x.step == "seal"), "{others:?}");
                links
            }
            Self::AlarmPlan => f.plan().link_failures,
        }
    }
}

#[tokio::test]
async fn audit_36_maintenance_alone_restores_dropped_links() {
    for by in BOTH {
        let mut f = Fixture::new().await;
        f.append("root", &[header("root", CWD, None), user_msg("m", TS, "words")]).await;
        let child = dropped(&mut f, "child").await;
        // The project of this one comes from its metadata, with the link or without it.
        let named = dropped(&mut f, "named").await;
        let meta = json!({ "project": "beacon", "repository": "https://example.com/team/beacon" });
        f.h.exec("UPDATE streams SET meta = ?1 WHERE key = 'session:named'", &[text(&meta.to_string())]);
        let named = Stored {
            project: Some("beacon".to_owned()),
            project_key: Some("repo:https://example.com/team/beacon".to_owned()),
            ..named
        };
        assert_eq!(f.leased().await, set(&["root"]), "{by:?}: before");

        let failures = by.run(&f).await;
        assert_eq!(failures, [], "{by:?}");
        assert_eq!(f.stored("child"), child, "{by:?}");
        assert_eq!(f.stored("named"), named, "{by:?}");
        for id in ["child", "named"] {
            let fold = f.checkpoint(id);
            assert!(fold.link.is_some(), "{by:?}: {id}");
            assert_eq!(fold.project, f.stored(id).project, "{by:?}: {id}");
        }
        assert_eq!(f.leased().await, set(&["root"]), "{by:?}: after");
        f.append("child", &[user_msg("m1", TS, "words")]).await;
        assert_eq!(f.stored("child"), child, "{by:?}: after another batch");
    }
}

#[tokio::test]
async fn audit_36_rows_that_cannot_be_restored_stop_nothing() {
    for by in BOTH {
        let mut f = Fixture::new().await;
        for id in ["replaced", "unreadable"] {
            dropped(&mut f, id).await;
        }
        f.replace_copy("replaced");
        f.h.exec("UPDATE streams SET fold = x'00' WHERE key = 'session:unreadable'", &[]);
        let child = dropped(&mut f, "child").await;
        let broken = [f.stored("replaced"), f.stored("unreadable")];
        assert_eq!(f.leased().await, set(&[]), "{by:?}: before");

        let failures = by.run(&f).await;
        let codes: Vec<&str> = failures.iter().map(|x| x.code.as_str()).collect();
        assert_eq!(codes, ["storage_inconsistency"; 2], "{by:?}: {failures:?}");
        for (id, failure) in ["replaced", "unreadable"].iter().zip(&failures) {
            let name = format!("link of session {}:", f.sid(id));
            assert!(failure.message.contains(&name), "{by:?}: {failure:?}");
        }
        assert_eq!(f.stored("child"), child, "{by:?}");
        assert_eq!([f.stored("replaced"), f.stored("unreadable")], broken, "{by:?}");
        assert_eq!(f.leased().await, set(&[]), "{by:?}: after");
        assert_eq!(by.run(&f).await, [], "{by:?}: the pass does not come back to them");
    }
}

#[tokio::test]
async fn audit_36_failed_pass_is_reported_and_tried_again() {
    for by in BOTH {
        let mut f = Fixture::new().await;
        let child = dropped(&mut f, "child").await;
        f.h.exec("INSERT INTO settings (key, value) VALUES ('worker_link_restore_cursor', x'00')", &[]);
        for _ in 0..2 {
            let failures = by.run(&f).await;
            assert_eq!(failures.len(), 1, "{by:?}: {failures:?}");
            assert_eq!(f.stored("child").link, None, "{by:?}");
        }
        f.h.exec("DELETE FROM settings WHERE key = 'worker_link_restore_cursor'", &[]);
        assert_eq!(by.run(&f).await, [], "{by:?}");
        assert_eq!(f.stored("child"), child, "{by:?}");
    }
}

#[test]
fn audit_36_plan_without_the_new_list_can_be_read() {
    let mut old = serde_json::to_value(AlarmPlan { alert_over_22h: true, ..Default::default() }).unwrap();
    assert!(old.as_object_mut().unwrap().remove("link_failures").is_some());
    let plan: AlarmPlan = serde_json::from_value(old).unwrap();
    assert!(plan.alert_over_22h && plan.link_failures.is_empty());
}

/// A `Meta` that also records every query with the number of its rows.
struct CountingMeta<'a> {
    inner: &'a SqliteTestMeta,
    log: Mutex<Vec<(String, usize)>>,
}

struct CountingRead<'a>(&'a dyn MetaRead, &'a Mutex<Vec<(String, usize)>>);
struct CountingTx<'a>(&'a mut dyn MetaTx, &'a Mutex<Vec<(String, usize)>>);

impl MetaRead for CountingRead<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        let rows = self.0.query(sql, params)?;
        self.1.lock().unwrap().push((sql.to_owned(), rows.len()));
        Ok(rows)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        let row = self.0.query_opt(sql, params)?;
        self.1.lock().unwrap().push((sql.to_owned(), usize::from(row.is_some())));
        Ok(row)
    }
}

impl MetaRead for CountingTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        CountingRead(&*self.0, self.1).query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        CountingRead(&*self.0, self.1).query_opt(sql, params)
    }
}

impl MetaTx for CountingTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        self.0.execute(sql, params)
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.0.execute_batch(sql)
    }
}

impl Meta for CountingMeta<'_> {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>,
    {
        self.inner.read(|r| f(&CountingRead(r, &self.log)))
    }

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>,
    {
        self.inner.tx(|tx| f(&mut CountingTx(tx, &self.log)))
    }
}

/// 3,000 sessions, of which 1,200 in one piece have lost their link; every tenth of them has no
/// stored copy.
fn insert_many(f: &Fixture) {
    let link = link_data(2 * KIB, "task").to_string();
    f.h.meta
        .tx(|tx| {
            for i in 0..3_000 {
                let id = format!("s{i:04}");
                let lost = (1_200..2_400).contains(&i);
                let sid = catalog::insert_stream(tx, &format!("session:{id}"), "session", &f.node, None)?.id;
                let FoldState::Session(mut fold) = FoldState::new_session(id.clone(), f.node.clone())
                else {
                    unreachable!()
                };
                fold.cwd = Some(CWD.to_owned());
                fold.project = Some(CWD_FOLDER.to_owned());
                fold.is_child_link = lost;
                let bytes = encode_fold_checkpoint(&PdxFoldCheckpoint::Session(fold))?;
                tx.execute(
                    "UPDATE streams SET fold = ?2 WHERE id = ?1",
                    &[SqlVal::Int(sid), SqlVal::Blob(bytes)],
                )?;
                tx.execute(
                    "INSERT INTO sessions (sid, id, node_id, project, project_key, cwd, last_at, entry_count, is_child_link)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?1, 1, ?7)",
                    &[
                        SqlVal::Int(sid),
                        text(&id),
                        text(&f.node),
                        text(CWD_FOLDER),
                        text(&f.scope()),
                        text(CWD),
                        SqlVal::Int(i64::from(lost)),
                    ],
                )?;
                if lost && i % 10 != 0 {
                    tx.execute(
                        "INSERT INTO session_links (sid, source, data) VALUES (?1, 'entry', ?2)",
                        &[SqlVal::Int(sid), text(&link)],
                    )?;
                }
            }
            Ok(())
        })
        .unwrap();
}

#[tokio::test]
async fn audit_36_pass_stays_within_its_bounds_and_ends() {
    let mut f = Fixture::new().await;
    insert_many(&f);
    let missing = "SELECT COUNT(*) FROM sessions WHERE is_child_link = 1 AND link IS NULL";
    assert_eq!(f.h.query_i64(missing, &[]), 1_200);
    let rev = |f: &Fixture| f.h.meta.read(|r| catalog::get_u64_setting(r, SETTING_CATALOG_REV)).unwrap();

    // The alarm asks to go on soon.
    let now_ms = f.h.clock.now_ms();
    assert_eq!(f.plan().next_alarm_ms, Some(now_ms + 1_000));

    let meta = CountingMeta { inner: &f.h.meta, log: Mutex::default() };
    let (mut runs, mut restored, mut failed) = (1, 0, 0);
    loop {
        let before = rev(&f);
        let run = restore_dropped_links(&meta).unwrap();
        runs += 1;
        let log = std::mem::take(&mut *meta.log.lock().unwrap());
        let read = |table: &str| -> usize {
            log.iter().filter(|(sql, _)| sql.contains(table)).map(|(_, rows)| rows).sum()
        };
        assert!(read("FROM sessions") <= 500, "run {runs}: {} sessions", read("FROM sessions"));
        assert!(read("FROM streams") <= 50 && read("FROM session_links") <= 50, "run {runs}");
        let tried = run.restored + run.failures.len();
        assert!(tried <= 50, "run {runs}: {tried}");
        assert_eq!(rev(&f) != before, run.restored > 0, "run {runs}: catalog_rev");
        restored += run.restored;
        failed += run.failures.len();
        if !run.has_more {
            break;
        }
        assert!(runs < 60, "the pass does not end");
    }
    assert_eq!((restored, failed), (1_080, 120));
    assert_eq!(f.h.query_i64(missing, &[]), 120);
    let sql = "SELECT COUNT(*) FROM sessions WHERE is_child_link = 1 AND project = ?1";
    assert_eq!(f.h.query_i64(sql, &[text(REPO_FOLDER)]), 1_080);

    // It is over: one read of a setting, whatever an earlier build drops from now on.
    f.h.exec("UPDATE sessions SET link = NULL WHERE id = 's1201'", &[]);
    let run = restore_dropped_links(&meta).unwrap();
    assert_eq!((run.restored, run.failures.len(), run.has_more), (0, 0, false));
    let log = std::mem::take(&mut *meta.log.lock().unwrap());
    assert_eq!(log.len(), 1, "{log:?}");
    assert!(log[0].0.contains("FROM settings"), "{log:?}");
    let children = "s1200".to_owned().."s2400".to_owned();
    assert_eq!(f.leased().await.range(children).count(), 0);
}

// =========================================================================
// Parents that were lost with a link
// =========================================================================

/// What gives a session its link back.
#[derive(Clone, Copy, Debug)]
enum Restore {
    Pass(Maintenance),
    Message,
    Header,
    Metadata,
}

const EVERY_RESTORE: [Restore; 5] = [
    Restore::Pass(Maintenance::NativeTick),
    Restore::Pass(Maintenance::AlarmPlan),
    Restore::Message,
    Restore::Header,
    Restore::Metadata,
];

impl Restore {
    async fn run(self, f: &mut Fixture, id: &str) {
        match self {
            Self::Pass(by) => {
                // It walks once only.
                f.h.exec("DELETE FROM settings WHERE key = 'worker_link_restore_cursor'", &[]);
                assert_eq!(by.run(f).await, [], "{self:?}");
            }
            Self::Message => f.append(id, &[user_msg("later", TS, "zanzibar again")]).await,
            Self::Header => f.append(id, &[header(id, CWD, None)]).await,
            Self::Metadata => {
                let sql = "SELECT COALESCE(MAX(length(meta)), 0) FROM streams";
                let note = "n".repeat(usize::try_from(f.h.query_i64(sql, &[])).unwrap() + 1);
                f.send(id, &[], Some(json!({ "note": note }))).await;
            }
        }
    }
}

/// Records a session with one entry.
async fn root(f: &mut Fixture, id: &str) {
    f.append(id, &[header(id, CWD, None), user_msg("m", TS, "words")]).await;
}

#[tokio::test]
async fn audit_36_restored_link_brings_its_parent_back() {
    for by in EVERY_RESTORE {
        let mut f = Fixture::new().await;
        root(&mut f, PARENT).await;
        f.child("sibling", &link_data(2 * KIB, "task")).await;
        f.child("child", &link_data(20 * KIB, &long_task())).await;
        let before = f.stored("child");
        assert_eq!((before.parent.as_deref(), f.child_count(PARENT)), (Some(PARENT), 2));
        f.lose_parent("child");
        assert_eq!((f.stored("child").parent, f.child_count(PARENT)), (None, 1), "{by:?}");

        for round in 0..3 {
            by.run(&mut f, "child").await;
            assert_eq!(f.stored("child"), before, "{by:?}: round {round}");
            let fold = f.checkpoint("child");
            assert_eq!(fold.parent_session_id.as_deref(), Some(PARENT), "{by:?}: round {round}");
            assert_eq!(f.child_count(PARENT), 2, "{by:?}: round {round}");
            assert_eq!(f.leased().await, set(&[PARENT]), "{by:?}: round {round}");
        }
        // The parent counts its children itself.
        f.append(PARENT, &[user_msg("m1", TS, "words")]).await;
        assert_eq!(f.child_count(PARENT), 2, "{by:?}");
    }
}

/// The parent may be named by its file only.
#[tokio::test]
async fn audit_36_restored_link_brings_the_parent_of_its_file_back() {
    for by in EVERY_RESTORE {
        let mut f = Fixture::new().await;
        root(&mut f, PARENT).await;
        let mut data = link_data(20 * KIB, "task");
        data.as_object_mut().unwrap().remove("parentSessionId");
        f.child("child", &data).await;
        f.lose_parent("child");
        by.run(&mut f, "child").await;
        assert_eq!(f.stored("child").parent.as_deref(), Some(PARENT), "{by:?}");
        assert_eq!(f.child_count(PARENT), 1, "{by:?}");
    }
}

#[tokio::test]
async fn audit_36_child_of_a_hidden_parent_is_hidden_again() {
    for by in EVERY_RESTORE {
        let mut f = Fixture::new().await;
        root(&mut f, PARENT).await;
        root(&mut f, "other").await;
        let link = link_line(&link_data(20 * KIB, &long_task()));
        f.append("child", &[header("child", CWD, None), link, user_msg("m0", TS, "zanzibar")]).await;
        let resp = f.h.patch_json(&format!("/api/v1/sessions/{PARENT}"), vec![], json!({ "hidden": true })).await;
        assert_eq!(resp.status, 200, "{}", body_str(&resp));
        assert!(f.is_hidden("child"));
        f.lose_parent("child");
        assert!(!f.is_hidden("child"), "{by:?}: the case needs a child that is not hidden");
        assert_eq!(search_hits(&mut f, "/api/node/agent", "zanzibar").await, 1, "{by:?}");

        by.run(&mut f, "child").await;
        assert!(f.is_hidden("child"), "{by:?}");
        assert_eq!(status(&mut f, "/api/node/agent", "child").await, 404, "{by:?}");
        assert_eq!(search_hits(&mut f, "/api/node/agent", "zanzibar").await, 0, "{by:?}");
        assert_eq!(f.leased().await, set(&["other"]), "{by:?}");
        // The owner still finds it.
        assert!(search_hits(&mut f, "/api/v1", "zanzibar").await > 0, "{by:?}");
    }
}

/// A private parent keeps its whole family out of the search index, also what an earlier build has
/// put there in the meantime.
#[tokio::test]
async fn audit_36_child_of_a_private_parent_leaves_the_search_index() {
    for by in EVERY_RESTORE {
        for flushed in [false, true] {
            let what = format!("{by:?}, flushed: {flushed}");
            let mut f = Fixture::new().await;
            f.child(PARENT, &json!({ "agentType": MEMORY_DREAM_AGENT_TYPE })).await;
            f.child("child", &link_data(20 * KIB, &long_task())).await;
            f.child("grandchild", &json!({ "kind": "subagent", "parentSessionId": "child" })).await;
            for id in ["child", "grandchild"] {
                f.append_indexed(id, "zanzibar").await;
            }
            if flushed {
                f.h.clock.advance(60 * 60_000);
                f.tick().await;
                assert_eq!(f.h.query_i64("SELECT COUNT(*) FROM search_hot", &[]), 0, "{what}");
            }
            f.lose_parent("child");
            assert_eq!(search_hits(&mut f, "/api/v1", "zanzibar").await, 2, "{what}");

            by.run(&mut f, "child").await;
            assert_eq!(search_hits(&mut f, "/api/v1", "zanzibar").await, 0, "{what}");
            assert_eq!(search_hits(&mut f, "/api/node/agent", "zanzibar").await, 0, "{what}");
            // Their age decides when the text leaves the splits.
            let oldest = f.h.query_i64("SELECT MIN(at) FROM index_dead_upto", &[]);
            assert!(oldest >= NOW_MS, "{what}: a tombstone of {oldest}");
            assert!(f.is_hidden("child") && f.is_hidden("grandchild"), "{what}");
            assert_eq!(f.leased().await, set(&[]), "{what}");
        }
    }
}

/// After the link was dropped, the parent of an earlier header took the place of the right one.
#[tokio::test]
async fn audit_36_restored_link_replaces_the_parent_of_a_header() {
    for by in EVERY_RESTORE {
        let mut f = Fixture::new().await;
        root(&mut f, PARENT).await;
        f.child("dream", &json!({ "agentType": MEMORY_DREAM_AGENT_TYPE })).await;
        let link = link_line(&link_data(20 * KIB, &long_task()));
        let lines = [header("child", CWD, Some("dream")), link, user_msg("m0", TS, "words")];
        f.append("child", &lines).await;
        let before = f.stored("child");
        f.lose_parent("child");
        assert_eq!(f.stored("child").parent.as_deref(), Some("dream"), "{by:?}");
        assert_eq!((f.child_count("dream"), f.child_count(PARENT)), (1, 0), "{by:?}");

        by.run(&mut f, "child").await;
        assert_eq!(f.stored("child"), before, "{by:?}");
        assert_eq!((f.child_count("dream"), f.child_count(PARENT)), (0, 1), "{by:?}");
        // The batch that brings the right parent back is already indexed as one of its child.
        let hits = usize::from(matches!(by, Restore::Message));
        assert_eq!(search_hits(&mut f, "/api/v1", "zanzibar").await, hits, "{by:?}");
    }
}

#[tokio::test]
async fn audit_36_child_whose_link_names_no_parent_is_leased_as_before() {
    for by in EVERY_RESTORE {
        let mut f = Fixture::new().await;
        let link = json!({ "kind": "subagent", "agentType": "worker", "notes": "n".repeat(20 * KIB) });
        f.child("no-parent", &link).await;
        let before = f.stored("no-parent");
        assert_eq!(f.leased().await, set(&["no-parent"]));
        f.drop_link("no-parent");
        assert_eq!(f.leased().await, set(&[]), "{by:?}: while the link is missing");
        by.run(&mut f, "no-parent").await;
        assert_eq!(f.stored("no-parent"), before, "{by:?}");
        assert_eq!(before.parent, None);
        assert_eq!(f.leased().await, set(&["no-parent"]), "{by:?}");
    }
}

#[tokio::test]
async fn audit_36_lost_parent_that_is_not_recorded_yet() {
    for by in EVERY_RESTORE {
        let mut f = Fixture::new().await;
        f.child("child", &link_data(20 * KIB, "task")).await;
        f.lose_parent("child");
        by.run(&mut f, "child").await;
        assert_eq!(f.stored("child").parent.as_deref(), Some(PARENT), "{by:?}");
        assert_eq!(f.leased().await, set(&[]), "{by:?}");
        root(&mut f, PARENT).await;
        assert_eq!(f.child_count(PARENT), 1, "{by:?}");
        assert_eq!(f.leased().await, set(&[PARENT]), "{by:?}");
    }
}

#[tokio::test]
async fn audit_36_lost_parent_that_is_the_session_itself() {
    for by in EVERY_RESTORE {
        let mut f = Fixture::new().await;
        for id in ["child", "control"] {
            let mut data = link_data(20 * KIB, "task");
            data["parentSessionId"] = json!(id);
            f.child(id, &data).await;
        }
        let before = f.stored("child");
        f.lose_parent("child");
        by.run(&mut f, "child").await;
        assert_eq!(f.stored("child"), before, "{by:?}");
        assert_eq!(f.leased().await, set(&[]), "{by:?}");
        for id in ["child", "control"] {
            f.append(id, &[user_msg("m9", TS, "words")]).await;
        }
        assert_eq!(f.child_count("child"), f.child_count("control"), "{by:?}");
    }
}

/// Ingest deletes the child of a deleted parent. The pass gives the link and the parent back, and
/// leaves the deletion to the next batch.
#[tokio::test]
async fn audit_36_lost_parent_that_is_deleted() {
    for by in EVERY_RESTORE {
        let mut f = Fixture::new().await;
        root(&mut f, PARENT).await;
        f.child("child", &link_data(20 * KIB, "task")).await;
        let before = f.stored("child");
        f.lose_parent("child");
        let resp = f.h.delete(&format!("/api/v1/sessions/{PARENT}")).await;
        assert_eq!(resp.status, 200, "{}", body_str(&resp));
        assert!(f.is_recorded("child"), "{by:?}: the case needs a child that was not deleted");

        by.run(&mut f, "child").await;
        if matches!(by, Restore::Pass(_)) {
            assert_eq!(f.stored("child"), before, "{by:?}");
            assert_eq!(f.leased().await, set(&[]), "{by:?}");
            f.append("child", &[user_msg("m9", TS, "words")]).await;
        }
        assert!(!f.is_recorded("child"), "{by:?}");
        let sql = "SELECT COUNT(*) FROM deleted_streams WHERE key = 'session:child'";
        assert_eq!(f.h.query_i64(sql, &[]), 1, "{by:?}");
    }
}

/// A restore of what is right already writes the same rows again, and no count or tombstone.
#[tokio::test]
async fn audit_36_second_restore_changes_nothing() {
    let mut f = Fixture::new().await;
    f.child(PARENT, &json!({ "agentType": MEMORY_DREAM_AGENT_TYPE })).await;
    for id in ["child", "sound"] {
        f.child(id, &link_data(20 * KIB, &long_task())).await;
    }
    let restore = |f: &Fixture, id: &str| {
        let sid = f.sid(id);
        f.h.meta.tx(|tx| Ok(restore_dropped_session_link(tx, sid)?)).unwrap();
        f.written()
    };
    let sound = f.written();
    assert_eq!(restore(&f, "sound"), sound, "nothing was dropped");
    f.append_indexed("child", "zanzibar").await;
    f.lose_parent("child");
    let once = restore(&f, "child");
    assert_eq!(f.child_count(PARENT), 2);
    assert_eq!(search_hits(&mut f, "/api/v1", "zanzibar").await, 0);
    assert_eq!(restore(&f, "child"), once);
}

/// A write that fails takes the ones before it back, and the pass tries again.
#[tokio::test]
async fn audit_36_failed_write_undoes_the_restore() {
    for by in BOTH {
        let mut f = Fixture::new().await;
        f.child(PARENT, &json!({ "agentType": MEMORY_DREAM_AGENT_TYPE })).await;
        f.child("child", &link_data(20 * KIB, "task")).await;
        let child = f.stored("child");
        f.lose_parent("child");
        // The other steps of a tick write too, but not these.
        let rows = |f: &Fixture| (f.stored("child"), f.checkpoint("child"), f.child_count(PARENT));
        let lost = rows(&f);
        for (table, event) in [("streams", "UPDATE OF fold"), ("index_dead_upto", "INSERT")] {
            f.h.exec(
                &format!(
                    "CREATE TRIGGER broken BEFORE {event} ON {table}
                     BEGIN SELECT RAISE(ABORT, 'broken by the test'); END"
                ),
                &[],
            );
            for _ in 0..2 {
                let failures = by.run(&f).await;
                assert_eq!(failures.len(), 1, "{by:?}, {table}: {failures:?}");
                assert!(failures[0].message.contains("broken by the test"), "{by:?}: {failures:?}");
                assert_eq!(rows(&f), lost, "{by:?}, {table}");
            }
            f.h.exec("DROP TRIGGER broken", &[]);
        }
        assert_eq!(by.run(&f).await, [], "{by:?}");
        assert_eq!(f.stored("child"), child, "{by:?}");
        assert_eq!(f.child_count(PARENT), 1, "{by:?}");
    }
}

/// A child whose checkpoint has no room for the parent is reported like any other that cannot be
/// restored: nothing of it is written, and the pass goes on.
#[tokio::test]
async fn audit_36_parent_without_room_in_the_checkpoint_changes_nothing() {
    for by in BOTH {
        let mut f = Fixture::new().await;
        root(&mut f, "other").await;
        let mut data = link_data(12 * KIB, "task");
        data["parentSessionId"] = json!("p".repeat(5 * KIB));
        f.append("full", &[header("full", CWD, Some("other")), link_line(&data)]).await;
        f.lose_parent("full");
        let mut fold = f.checkpoint("full");
        fold.models = (0..56).map(|n| format!("model-{n:02}-{}", "m".repeat(240))).collect();
        f.set_checkpoint("full", fold);
        let child = dropped(&mut f, "child").await;
        let (full, checkpoint) = (f.stored("full"), f.checkpoint("full"));
        assert_eq!((full.parent.as_deref(), f.child_count("other")), (Some("other"), 1));

        let failures = by.run(&f).await;
        assert_eq!(failures.len(), 1, "{by:?}: {failures:?}");
        assert_eq!(failures[0].code, "storage_inconsistency", "{by:?}: {failures:?}");
        assert_eq!((f.stored("full"), f.checkpoint("full")), (full, checkpoint), "{by:?}");
        assert_eq!(f.child_count("other"), 1, "{by:?}");
        assert_eq!(f.stored("child"), child, "{by:?}");
        assert_eq!(by.run(&f).await, [], "{by:?}: the pass does not come back to it");
        assert_eq!(f.leased().await, set(&["other"]), "{by:?}");
    }
}
