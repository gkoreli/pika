//! The maintenance tick flushes `search_hot` before the backlog exceeds what `begin_search` may
//! load: at `flush_hot_bytes` of UTF-8 text, or at half of `MAX_SEARCH_PLAN_HOT_JSON_BYTES`
//! measured with the search's own JSON formula, whichever comes first.

mod common;

use common::{WorkerHarness, body_str, json_body};
use edge_store::redact::json::escaped_json_len;
use pika_backend::jobs::JobMessage;
use pika_backend::maintenance::plan_alarm_jobs;
use pika_core::redact::RULES_VERSION;
use pika_core::search_index::pipeline::MAX_SEARCH_PLAN_HOT_JSON_BYTES;
use pika_core::search_seam::{DocKey, SearchDoc, SearchKind, add_search_docs};
use pika_core::traits::{Clock, Meta, SqlVal};
use pika_core::util::xxh3_64;

const UID: &str = "default";
const SESSION: &str = "hot-limit";
const JSON_TRIGGER: usize = MAX_SEARCH_PLAN_HOT_JSON_BYTES / 2;

const ASCII: &str = "filler words ";
const CHINESE: &str = "检索积压测试，";
const QUOTES_AND_NEWLINES: &str = "\"a\"\n\\b\\\r\n\t";
const CONTROL_CHARS: &str = "\u{0}\u{1}\u{1b}[0m\u{1f} ";

/// Size that `begin_search` charges against `MAX_SEARCH_PLAN_HOT_JSON_BYTES` for one row.
fn json_charge(d: &SearchDoc) -> usize {
    escaped_json_len(&d.scrubbed_text) + d.entry_id.as_deref().map_or(0, escaped_json_len) + 128
}

/// Size that counts toward `flush_hot_bytes` for one row.
fn utf8_charge(d: &SearchDoc) -> usize {
    d.scrubbed_text.len() + 96
}

struct Backlog {
    h: WorkerHarness,
    sid: u32,
    next_seq: u32,
}

impl Backlog {
    /// One visible session with an empty `search_hot` and a hot write at the current time, so the
    /// idle rule cannot flush while the clock stands still.
    async fn new() -> Self {
        let mut h = WorkerHarness::none_auth();
        let (_, token) = h.create_node("hot-limit-dev", true, None).await;
        h.ingest_session(&token, SESSION, "/work/proj", None, None, vec![]).await;
        h.exec("DELETE FROM search_hot", &[]);
        h.queued.clear();
        let sid = h.query_i64("SELECT sid FROM sessions WHERE id = ?1", &[SqlVal::Text(SESSION.into())]);
        Self { h, sid: u32::try_from(sid).unwrap(), next_seq: 100 }
    }

    /// Every second row has an entry id, which contains a character that JSON escapes.
    fn doc(&mut self, text: String) -> SearchDoc {
        let seq = self.next_seq;
        self.next_seq += 1;
        SearchDoc {
            key: DocKey { at_ms: self.h.clock.now_ms(), sid: self.sid, seq, part: 0 },
            rules_ver: RULES_VERSION,
            kind: SearchKind::User,
            entry_id: seq.is_multiple_of(2).then(|| format!("entry\"{seq}")),
            text_xxh3: xxh3_64(text.as_bytes()),
            scrubbed_text: text,
        }
    }

    fn add(&self, docs: &[SearchDoc]) {
        self.h.meta.tx(|tx| add_search_docs(tx, docs)).unwrap();
    }

    /// Adds rows of repeated `sample` text whose charges sum to exactly `total`. The first row
    /// contains `word`; the last one is ASCII, where one more character costs one more byte.
    fn fill(&mut self, word: &str, sample: &str, total: usize, charge: fn(&SearchDoc) -> usize) {
        let body = sample.repeat((total / 16 / escaped_json_len(sample)).max(1));
        let first = self.doc(format!("{word} {body}"));
        let mut used = charge(&first);
        let mut docs = vec![first];
        loop {
            let next = self.doc(body.clone());
            if used + charge(&next) + 256 > total {
                break;
            }
            used += charge(&next);
            docs.push(next);
        }
        let mut last = self.doc(String::new());
        last.scrubbed_text = "fill ".chars().cycle().take(total - used - charge(&last)).collect();
        docs.push(last);
        assert_eq!(docs.iter().map(charge).sum::<usize>(), total);
        self.add(&docs);
    }

    /// `(index splits, search_hot rows)`.
    fn state(&self) -> (i64, i64) {
        (
            self.h.query_i64("SELECT COUNT(*) FROM index_segments", &[]),
            self.h.query_i64("SELECT COUNT(*) FROM search_hot", &[]),
        )
    }

    fn edge_alarm_plans_flush(&self) -> bool {
        let plan = plan_alarm_jobs(&self.h.engine_cfg, &self.h.meta, self.h.clock.now_ms(), UID).unwrap();
        plan.jobs.iter().any(|j| matches!(j, JobMessage::FlushHot { force_all: false, .. }))
    }

    async fn assert_found(&mut self, word: &str) {
        let resp = self.h.get(&format!("/api/v1/search?q={word}")).await;
        assert_eq!(resp.status, 200, "search {word}: {}", body_str(&resp));
        let body = json_body(&resp);
        let sids: Vec<&str> =
            body["items"].as_array().unwrap().iter().map(|i| i["sessionId"].as_str().unwrap()).collect();
        assert_eq!(sids, vec![SESSION], "search {word}");
        assert!(self.h.queued.is_empty(), "search {word} queued {:?}", self.h.queued);
    }
}

/// One byte below `trigger` nothing is flushed and searches succeed; the next row makes one tick
/// flush the whole backlog although no idle time passed.
async fn check_trigger(
    sample: &str,
    trigger: usize,
    charge: fn(&SearchDoc) -> usize,
    flush_hot_bytes: Option<usize>,
) {
    let mut b = Backlog::new().await;
    if let Some(bytes) = flush_hot_bytes {
        b.h.engine_cfg.flush_hot_bytes = bytes;
    }

    b.fill("quokkabacklog", sample, trigger - 1, charge);
    let (_, rows) = b.state();
    assert!(!b.edge_alarm_plans_flush(), "alarm plan below the trigger must not flush");
    b.h.run_alarm(UID).await;
    assert_eq!(b.state(), (0, rows), "tick below the trigger must not flush");
    b.assert_found("quokkabacklog").await;

    let next = b.doc("quokkanext".to_owned());
    b.add(&[next]);
    b.assert_found("quokkanext").await;
    assert!(b.edge_alarm_plans_flush(), "alarm plan at the trigger must flush");
    b.h.run_alarm(UID).await;
    assert_eq!(b.state(), (1, 0), "tick at the trigger must flush the backlog");
    b.assert_found("quokkabacklog").await;
    b.assert_found("quokkanext").await;
}

#[tokio::test]
async fn audit_05_search_budget_triggers_flush_for_ascii() {
    check_trigger(ASCII, JSON_TRIGGER, json_charge, None).await;
}

#[tokio::test]
async fn audit_05_search_budget_triggers_flush_for_chinese() {
    check_trigger(CHINESE, JSON_TRIGGER, json_charge, None).await;
}

#[tokio::test]
async fn audit_05_search_budget_triggers_flush_for_quotes_and_newlines() {
    check_trigger(QUOTES_AND_NEWLINES, JSON_TRIGGER, json_charge, None).await;
}

#[tokio::test]
async fn audit_05_search_budget_triggers_flush_for_control_chars() {
    check_trigger(CONTROL_CHARS, JSON_TRIGGER, json_charge, None).await;
}

#[tokio::test]
async fn audit_05_configured_flush_hot_bytes_triggers_by_itself() {
    for sample in [ASCII, CHINESE, QUOTES_AND_NEWLINES, CONTROL_CHARS] {
        check_trigger(sample, 8_192, utf8_charge, Some(8_192)).await;
    }
}

/// The flush trigger measures rows in SQL, the search in Rust: both must agree on every string.
#[test]
fn audit_05_sql_json_length_equals_escaped_json_len() {
    let h = WorkerHarness::none_auth();
    let mut cases: Vec<String> = (0u8..=0x7f).map(|b| char::from(b).to_string()).collect();
    cases.push(cases.concat());
    cases.extend(
        ["", "é", "中文", "🚀", "\u{80}\u{9f}\u{2028}\u{2029}\u{feff}\u{ffff}", ASCII, CHINESE, QUOTES_AND_NEWLINES, CONTROL_CHARS]
            .map(str::to_owned),
    );
    for s in cases {
        let text = [SqlVal::Text(s.clone())];
        let json = h.query_i64("SELECT LENGTH(CAST(json_quote(?1) AS BLOB))", &text);
        assert_eq!(usize::try_from(json).unwrap(), escaped_json_len(&s), "JSON length of {s:?}");
        let utf8 = h.query_i64("SELECT LENGTH(CAST(?1 AS BLOB))", &text);
        assert_eq!(usize::try_from(utf8).unwrap(), s.len(), "UTF-8 length of {s:?}");
    }
}
