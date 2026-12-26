//! An ingest that raises the search backlog to the flush trigger asks for maintenance at once, once
//! per running flush, and measures only the rows that it added. Both ingest paths are tested: the
//! route of the native server and `do_commit_batch` of the Durable Object.

mod common;

use std::cell::Cell;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Result, bail};
use common::{SqliteTestMeta, WorkerHarness, body_str, session_hdr, user_msg};
use edge_store::redact::json::escaped_json_len;
use pika_backend::handlers::{
    DispatchEffects, HandlerContext, HttpRequest, handle_http_request_with_ctx,
};
use pika_backend::jobs::{JOB_QUARANTINE_RETRY_MS, JobMessage, SETTING_FLUSH_HOT_QUARANTINED_AT};
use pika_backend::maintenance::{IDLE_FLUSH_HOT_MS, plan_alarm_jobs, run_alarm_tick};
use pika_backend::platform::{IsolateCaps, IsolateRole, MemOpClass};
use pika_backend::split_rpc::{
    CommitBatchRpc, CommitBatchRpcResp, EDGE_FLUSH_HOT_JSON_BUDGET_BYTES, IngestHeadsReq,
    JobBeginRpcResp, JobCommitRpcResp, RegisterIntentsReq, do_commit_batch, do_ingest_heads,
    do_job_begin, do_job_commit, do_register_intents, worker_execute_flush_hot,
    worker_prepare_ingest,
};
use pika_core::catalog::{self, ObjectIntentRow};
use pika_core::ingest::{Batch, PrepareOutcome, StreamBatch};
use pika_core::redact::RULES_VERSION;
use pika_core::search_index::ops::FlushHotPlan;
use pika_core::search_index::pipeline::MAX_SEARCH_PLAN_HOT_JSON_BYTES;
use pika_core::search_seam::{
    DocKey, Retraction, SearchDoc, SearchKind, add_search_docs, retract_search,
};
use pika_core::traits::{Clock, Meta, MetaRead, MetaTx, SqlRow, SqlVal};
use pika_core::util::xxh3_64;
use serde_json::json;

const UID: &str = "default";
const TS: &str = "2026-06-01T10:00:00Z";
const JSON_TRIGGER: usize = MAX_SEARCH_PLAN_HOT_JSON_BYTES / 2;
/// How long a requested flush holds back the next request.
const REQUEST_HOLD_MS: i64 = 10_000;
/// A `flush_hot_bytes` that a few small sessions reach.
const SMALL_TRIGGER: usize = 8_192;

const ASCII: &str = "filler words ";
const CHINESE: &str = "检索积压测试，";
const QUOTES_AND_NEWLINES: &str = "\"a\"\n\\b\\\r\n\t";
const CONTROL_CHARS: &str = "\u{0}\u{1}\u{1b}[0m\u{1f} ";

/// Size of one row, of its text and its entry id.
type Charge = fn(&str, Option<&str>) -> usize;

/// What `begin_search` charges against `MAX_SEARCH_PLAN_HOT_JSON_BYTES`.
fn json_charge(text: &str, entry_id: Option<&str>) -> usize {
    escaped_json_len(text) + entry_id.map_or(0, escaped_json_len) + 128
}

/// What counts toward `flush_hot_bytes`.
fn utf8_charge(text: &str, _entry_id: Option<&str>) -> usize {
    text.len() + 96
}

// =========================================================================
// A `Meta` that records, or breaks, the reads of `search_hot`
// =========================================================================

#[derive(Clone, Debug)]
struct HotRead {
    sql: String,
    params: Vec<SqlVal>,
}

#[derive(Default)]
struct Spy {
    reads: Mutex<Vec<HotRead>>,
    broken: AtomicBool,
}

impl Spy {
    fn see(&self, sql: &str, params: &[SqlVal]) -> Result<()> {
        if sql.contains("search_hot") {
            if self.broken.load(Ordering::SeqCst) {
                bail!("injected failure");
            }
            self.reads.lock().unwrap().push(HotRead { sql: sql.to_owned(), params: params.to_vec() });
        }
        Ok(())
    }

    fn take(&self) -> Vec<HotRead> {
        std::mem::take(&mut *self.reads.lock().unwrap())
    }
}

struct SpyMeta<'a> {
    inner: &'a SqliteTestMeta,
    spy: Spy,
}

impl<'a> SpyMeta<'a> {
    fn new(inner: &'a SqliteTestMeta) -> Self {
        Self { inner, spy: Spy::default() }
    }
}

struct SpyRead<'a>(&'a dyn MetaRead, &'a Spy);
struct SpyTx<'a>(&'a mut dyn MetaTx, &'a Spy);

impl MetaRead for SpyRead<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        self.1.see(sql, params)?;
        self.0.query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        self.1.see(sql, params)?;
        self.0.query_opt(sql, params)
    }
}

impl MetaRead for SpyTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        self.1.see(sql, params)?;
        self.0.query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        self.1.see(sql, params)?;
        self.0.query_opt(sql, params)
    }
}

impl MetaTx for SpyTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        self.0.execute(sql, params)
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.0.execute_batch(sql)
    }
}

impl Meta for SpyMeta<'_> {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>,
    {
        self.inner.read(|r| f(&SpyRead(r, &self.spy)))
    }

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>,
    {
        self.inner.tx(|tx| f(&mut SpyTx(tx, &self.spy)))
    }
}

// =========================================================================
// One user, whose ingests go through one of the two paths
// =========================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Path {
    Route,
    CommitBatch,
}

const PATHS: [Path; 2] = [Path::Route, Path::CommitBatch];

struct Rig {
    h: WorkerHarness,
    path: Path,
    node_id: String,
    auth: String,
    sessions: Cell<u32>,
    filled: Cell<u32>,
}

impl Rig {
    async fn new(path: Path) -> Self {
        let mut h = WorkerHarness::none_auth();
        let (node_id, token) = h.create_node("flush-request-dev", true, None).await;
        h.queued.clear();
        Self {
            h,
            path,
            node_id,
            auth: format!("Bearer {token}"),
            sessions: Cell::new(0),
            filled: Cell::new(0),
        }
    }

    async fn with_small_trigger(path: Path) -> Self {
        let mut rig = Self::new(path).await;
        rig.h.engine_cfg.flush_hot_bytes = SMALL_TRIGGER;
        rig
    }

    fn now(&self) -> i64 {
        self.h.clock.now_ms()
    }

    /// Commits a new session with one message per text.
    async fn ingest_with(&self, meta: &impl Meta, caps: &IsolateCaps, texts: &[String]) -> DispatchEffects {
        let n = self.sessions.replace(self.sessions.get() + 1);
        let id = format!("session-{n}");
        let mut lines = vec![session_hdr(&id, TS, "/work/proj")];
        lines.extend(texts.iter().enumerate().map(|(i, text)| user_msg(&format!("m{i}"), TS, text.as_str())));
        let key = format!("session:{id}");
        match self.path {
            Path::Route => self.ingest_by_route(meta, caps, key, lines).await,
            Path::CommitBatch => self.ingest_by_rpc(meta, caps, key, lines).await,
        }
    }

    async fn ingest_by_route(
        &self,
        meta: &impl Meta,
        caps: &IsolateCaps,
        key: String,
        lines: Vec<String>,
    ) -> DispatchEffects {
        let h = &self.h;
        let body = json!({ "streams": [{ "key": key, "kind": "session", "offset": 0, "lines": lines }] });
        let req = HttpRequest {
            method: "POST".to_owned(),
            rel_path: "/api/node/ingest/batch".to_owned(),
            query: String::new(),
            headers: vec![("authorization".to_owned(), self.auth.clone())],
            body: serde_json::to_vec(&body).unwrap(),
            url_scheme: "https".to_owned(),
            explicit_user_mount: false,
            peer_ip: None,
        };
        let (resp, effects) = handle_http_request_with_ctx(
            &h.worker_cfg, &h.engine_cfg, meta, &h.objs, &h.codec, &h.clock, &h.id_gen, caps,
            &h.prices, &h.ws, None, &HandlerContext::default(), UID, &req,
        )
        .await;
        assert_eq!(resp.status, 200, "ingest {key}: {}", body_str(&resp));
        effects
    }

    async fn ingest_by_rpc(
        &self,
        meta: &impl Meta,
        caps: &IsolateCaps,
        key: String,
        lines: Vec<String>,
    ) -> DispatchEffects {
        let h = &self.h;
        let batch = Batch {
            client: None,
            streams: vec![StreamBatch { key, kind: "session".into(), lines, ..Default::default() }],
        };
        let plan = do_ingest_heads(meta, &IngestHeadsReq::from_batch(&batch)).unwrap();
        let on_intents = |rows: &[ObjectIntentRow]| {
            do_register_intents(meta, RegisterIntentsReq { intents: rows.to_vec() })
        };
        let prepared = match worker_prepare_ingest(
            &h.engine_cfg, UID, &plan, &h.objs, &h.codec, &h.clock, &h.id_gen, batch, &on_intents, None,
        )
        .await
        .unwrap()
        {
            PrepareOutcome::Prepared(p) => p,
            other => panic!("expected Prepared, got {other:?}"),
        };
        let rpc = CommitBatchRpc::from_prepared(
            UID.into(), self.node_id.clone(), "Flush Node".into(), None, prepared,
        );
        let (resp, effects) = do_commit_batch(
            &h.engine_cfg, meta, &h.codec, &h.clock, &h.prices, caps, &serde_json::to_vec(&rpc).unwrap(),
        )
        .await
        .unwrap();
        assert!(matches!(resp, CommitBatchRpcResp::Committed { .. }), "{resp:?}");
        effects
    }

    /// The time at which an ingest of `texts` asks for maintenance.
    async fn ingest(&self, texts: &[String]) -> i64 {
        let effects = self.ingest_with(&self.h.meta, &self.h.sems, texts).await;
        effects.schedule_alarm_ms.expect("an ingest asks for maintenance")
    }

    /// [`Self::ingest`] of one ASCII message of `len` bytes, with the reads of `search_hot`.
    async fn ingest_seen(&self, len: usize) -> (i64, Vec<HotRead>) {
        let meta = SpyMeta::new(&self.h.meta);
        let effects = self.ingest_with(&meta, &self.h.sems, &[ascii(len)]).await;
        (effects.schedule_alarm_ms.expect("an ingest asks for maintenance"), meta.spy.take())
    }

    /// Adds `search_hot` rows of repeated `sample` text whose charges sum to exactly `total`. Every
    /// second row has an entry id, which contains a character that JSON escapes. The last row is
    /// ASCII, where one more character costs one more byte.
    fn fill(&self, sample: &str, total: usize, charge: Charge) {
        let body = sample.repeat((total / 16 / escaped_json_len(sample)).max(1));
        let mut docs: Vec<SearchDoc> = Vec::new();
        let mut left = total;
        loop {
            let next = self.doc(body.clone());
            let cost = charge(&next.scrubbed_text, next.entry_id.as_deref());
            if cost + 256 > left {
                break;
            }
            left -= cost;
            docs.push(next);
        }
        let mut last = self.doc(String::new());
        let empty_cost = charge("", last.entry_id.as_deref());
        last.scrubbed_text = ascii(left - empty_cost);
        docs.push(last);
        self.h.meta.tx(|tx| add_search_docs(tx, &docs)).unwrap();
    }

    fn doc(&self, text: String) -> SearchDoc {
        let seq = self.filled.replace(self.filled.get() + 1);
        SearchDoc {
            key: DocKey { at_ms: self.now(), sid: 9_000, seq, part: 0 },
            rules_ver: RULES_VERSION,
            kind: SearchKind::User,
            entry_id: seq.is_multiple_of(2).then(|| format!("entry\"{seq}")),
            text_xxh3: xxh3_64(text.as_bytes()),
            scrubbed_text: text,
        }
    }

    /// The size of the whole backlog, measured in Rust.
    fn backlog(&self, charge: Charge) -> usize {
        self.h
            .meta
            .read(|r| {
                r.query("SELECT text, entry_id FROM search_hot", &[])?
                    .iter()
                    .map(|row| Ok(charge(row.get_str(0)?, row.get_opt_str(1)?)))
                    .sum()
            })
            .unwrap()
    }

    fn last_hot_seq(&self) -> i64 {
        self.h.query_i64("SELECT COALESCE(MAX(hot_seq), 0) FROM search_hot", &[])
    }

    fn splits(&self) -> i64 {
        self.h.query_i64("SELECT COUNT(*) FROM index_segments", &[])
    }

    /// Whether `read` looks only at the rows after one that was counted before.
    fn is_added_rows_read(&self, read: &HotRead) -> bool {
        let explain = format!("EXPLAIN QUERY PLAN {}", read.sql);
        let plan: Vec<String> = self
            .h
            .meta
            .read(|r| r.query(&explain, &read.params)?.iter().map(|row| Ok(row.get_str(3)?.to_owned())).collect())
            .unwrap();
        matches!(plan.as_slice(), [step] if step.starts_with("SEARCH search_hot") && step.contains("(rowid>?)"))
            && matches!(read.params.as_slice(), [SqlVal::Int(after)] if *after > 0)
    }

    fn whole_reads(&self, reads: &[HotRead]) -> usize {
        reads.iter().filter(|read| !self.is_added_rows_read(read)).count()
    }

    fn begin_job(&self, job: &JobMessage) -> JobBeginRpcResp {
        let h = &self.h;
        do_job_begin(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.id_gen, &h.prices, job).unwrap()
    }

    /// Plans a flush of the Edge, which takes the lease.
    fn begin_flush(&self) -> FlushHotPlan {
        match self.begin_job(&flush_job()) {
            JobBeginRpcResp::FlushHot { plan, .. } => plan,
            other => panic!("expected a FlushHot plan, got {other:?}"),
        }
    }

    async fn finish_flush(&self, plan: &FlushHotPlan) -> JobCommitRpcResp {
        let h = &self.h;
        let caps = IsolateCaps::for_role(IsolateRole::QueueWorker);
        let permit = caps.try_acquire(MemOpClass::QueueFlushHot).unwrap();
        let on_intents = |rows: &[ObjectIntentRow]| {
            do_register_intents(&h.meta, RegisterIntentsReq { intents: rows.to_vec() })
        };
        let commit = worker_execute_flush_hot(
            &h.engine_cfg, UID, plan, &h.objs, &h.codec, &h.clock, &h.id_gen, &permit, &on_intents,
        )
        .await
        .unwrap()
        .expect("a flush commits");
        let resp = do_job_commit(&h.engine_cfg, &h.meta, &h.clock, commit).unwrap();
        assert!(resp.committed);
        resp
    }

    /// Flushes the backlog as the platform of this path does it.
    async fn flush(&mut self) {
        let before = self.splits();
        match self.path {
            Path::Route => self.h.run_alarm(UID).await,
            Path::CommitBatch => {
                let plan = self.begin_flush();
                self.finish_flush(&plan).await;
            }
        }
        assert_eq!(self.splits(), before + 1);
    }

    async fn assert_searchable(&mut self) {
        let resp = self.h.get("/api/v1/search?q=quokka").await;
        assert_eq!(resp.status, 200, "{:?}: {}", self.path, body_str(&resp));
    }
}

fn flush_job() -> JobMessage {
    JobMessage::FlushHot { uid: UID.into(), force_all: false, req_id: None }
}

fn ascii(len: usize) -> String {
    "fill ".chars().cycle().take(len).collect()
}

// =========================================================================
// The trigger
// =========================================================================

#[tokio::test]
async fn audit_44_ingest_asks_for_now_exactly_at_the_trigger() {
    let cases: [(&str, usize, Charge, Option<usize>); 8] = [
        (ASCII, JSON_TRIGGER, json_charge, None),
        (CHINESE, JSON_TRIGGER, json_charge, None),
        (QUOTES_AND_NEWLINES, JSON_TRIGGER, json_charge, None),
        (CONTROL_CHARS, JSON_TRIGGER, json_charge, None),
        (ASCII, SMALL_TRIGGER, utf8_charge, Some(SMALL_TRIGGER)),
        (CHINESE, SMALL_TRIGGER, utf8_charge, Some(SMALL_TRIGGER)),
        (QUOTES_AND_NEWLINES, SMALL_TRIGGER, utf8_charge, Some(SMALL_TRIGGER)),
        (CONTROL_CHARS, SMALL_TRIGGER, utf8_charge, Some(SMALL_TRIGGER)),
    ];
    for path in PATHS {
        for (sample, trigger, charge, flush_hot_bytes) in cases {
            for (total, delay_ms) in [(trigger - 1, IDLE_FLUSH_HOT_MS), (trigger, 0)] {
                let mut rig = Rig::new(path).await;
                if let Some(bytes) = flush_hot_bytes {
                    rig.h.engine_cfg.flush_hot_bytes = bytes;
                }
                let case = format!("{path:?} {sample:?} {total} of {trigger}");
                assert_eq!(rig.ingest(&["counted before".into()]).await, rig.now() + IDLE_FLUSH_HOT_MS, "{case}");
                let probe = "quokka probe".to_owned();
                rig.fill(sample, total - rig.backlog(charge) - charge(&probe, Some("m0")), charge);
                rig.h.clock.advance(1_000);
                let asked = rig.ingest(&[probe]).await;
                assert_eq!(rig.backlog(charge), total, "{case}");
                assert_eq!(asked - rig.now(), delay_ms, "{case}");
            }
        }
    }
}

// =========================================================================
// What is read
// =========================================================================

#[tokio::test]
async fn audit_44_a_commit_reads_only_the_rows_that_it_added() {
    for path in PATHS {
        let rig = Rig::new(path).await;
        let docs: Vec<SearchDoc> = (0..2_000).map(|_| rig.doc(ascii(40))).collect();
        rig.h.meta.tx(|tx| add_search_docs(tx, &docs)).unwrap();
        rig.ingest_seen(40).await;
        for _ in 0..3 {
            let counted = rig.last_hot_seq();
            // The request handlers work with clones of the caps.
            let caps = rig.h.sems.clone();
            let meta = SpyMeta::new(&rig.h.meta);
            rig.ingest_with(&meta, &caps, &[ascii(40)]).await;
            let reads = meta.spy.take();
            assert_eq!(rig.whole_reads(&reads), 0, "{path:?}: {reads:?}");
            assert_eq!(reads.len(), 1, "{path:?}: {reads:?}");
            assert_eq!(reads[0].params, [SqlVal::Int(counted)], "{path:?}");
        }
    }
}

/// The memory of an isolate is only a hint: with a new one for every commit the answers are the same.
#[tokio::test]
async fn audit_44_a_new_isolate_gives_the_same_answers() {
    for path in PATHS {
        let warm = Rig::with_small_trigger(path).await;
        let cold = Rig::with_small_trigger(path).await;
        let mut asked_now = false;
        for step in 0..20 {
            let texts = [ascii(700)];
            let asked = warm.ingest(&texts).await;
            let effects = cold.ingest_with(&cold.h.meta, &IsolateCaps::default(), &texts).await;
            assert_eq!(effects.schedule_alarm_ms, Some(asked), "{path:?}, commit {step}");
            asked_now = asked == warm.now();
            assert_eq!(asked_now, warm.backlog(utf8_charge) >= SMALL_TRIGGER, "{path:?}, commit {step}");
            if asked_now {
                break;
            }
        }
        assert!(asked_now, "{path:?}: the backlog reached the trigger");
    }
}

// =========================================================================
// Once per running flush
// =========================================================================

#[tokio::test]
async fn audit_44_commits_beside_a_running_flush_ask_for_nothing_earlier() {
    for path in PATHS {
        let rig = Rig::with_small_trigger(path).await;
        rig.ingest(&["counted before".into()]).await;
        assert_eq!(rig.ingest(&[ascii(SMALL_TRIGGER)]).await, rig.now(), "{path:?}");
        rig.begin_flush();
        for commit in 0..50 {
            rig.h.clock.advance(1_000);
            let (asked, reads) = rig.ingest_seen(500).await;
            assert_eq!(asked, rig.now() + IDLE_FLUSH_HOT_MS, "{path:?}, commit {commit}");
            assert_eq!(rig.whole_reads(&reads), 0, "{path:?}, commit {commit}: {reads:?}");
        }
    }
}

#[tokio::test]
async fn audit_44_a_requested_flush_holds_back_requests_for_ten_seconds() {
    for path in PATHS {
        let mut rig = Rig::with_small_trigger(path).await;
        // Above the trigger in small rows, most of which fit into one flush of the Edge.
        let backlog = vec![ascii(SMALL_TRIGGER / 8); 8];
        rig.ingest(&["counted before".into()]).await;
        let requested_at = rig.now();
        assert_eq!(rig.ingest(&backlog).await, requested_at, "{path:?}");
        for after_ms in [0, 1, 5_000, REQUEST_HOLD_MS - 1] {
            rig.h.clock.set(requested_at + after_ms);
            let (asked, reads) = rig.ingest_seen(100).await;
            assert_eq!(asked, requested_at + REQUEST_HOLD_MS, "{path:?}, {after_ms} ms later");
            assert_eq!(rig.whole_reads(&reads), 0, "{path:?}, {after_ms} ms later: {reads:?}");
        }

        let again_at = requested_at + REQUEST_HOLD_MS;
        rig.h.clock.set(again_at);
        let (asked, reads) = rig.ingest_seen(100).await;
        assert_eq!((asked, rig.whole_reads(&reads)), (again_at, 1), "{path:?}: no flush came");

        // The flush answers the request, so that the next backlog does not wait for the 10 seconds.
        rig.h.clock.advance(1_000);
        rig.flush().await;
        rig.h.clock.advance(1_000);
        assert_eq!(rig.ingest(&[ascii(100)]).await, rig.now() + IDLE_FLUSH_HOT_MS, "{path:?}");
        assert_eq!(rig.ingest(&backlog).await, rig.now(), "{path:?}: a new backlog");
        assert!(rig.now() < again_at + REQUEST_HOLD_MS);
    }
}

/// A clock that was set back must not hold back requests until it has caught up.
#[tokio::test]
async fn audit_44_a_clock_set_back_does_not_hold_back_requests() {
    for path in PATHS {
        let rig = Rig::with_small_trigger(path).await;
        assert_eq!(rig.ingest(&[ascii(SMALL_TRIGGER)]).await, rig.now(), "{path:?}");
        rig.h.clock.advance(-3_600_000);
        assert_eq!(rig.ingest(&[ascii(100)]).await, rig.now(), "{path:?}");
    }
}

#[tokio::test]
async fn audit_44_a_quarantined_flush_is_not_asked_for() {
    for path in PATHS {
        let rig = Rig::with_small_trigger(path).await;
        rig.ingest(&["counted before".into()]).await;
        let quarantined_at = u64::try_from(rig.now()).unwrap();
        rig.h
            .meta
            .tx(|tx| catalog::set_u64_setting(tx, SETTING_FLUSH_HOT_QUARANTINED_AT, quarantined_at))
            .unwrap();
        for commit in 0..5 {
            rig.h.clock.advance(1_000);
            let (asked, reads) = rig.ingest_seen(SMALL_TRIGGER).await;
            assert_eq!(asked, rig.now() + IDLE_FLUSH_HOT_MS, "{path:?}, commit {commit}");
            assert_eq!(rig.whole_reads(&reads), 0, "{path:?}, commit {commit}: {reads:?}");
        }
        rig.h.clock.advance(JOB_QUARANTINE_RETRY_MS);
        assert_eq!(rig.ingest(&[ascii(100)]).await, rig.now(), "{path:?}: due for its try");
    }
}

// =========================================================================
// An estimate that is too high
// =========================================================================

#[tokio::test]
async fn audit_44_the_exact_sum_corrects_an_estimate_that_is_too_high() {
    for path in PATHS {
        for removal in ["flush", "deletion", "retraction"] {
            let case = format!("{path:?}, {removal}");
            let mut rig = Rig::with_small_trigger(path).await;
            rig.ingest(&["counted before".into()]).await;
            // Session 1 alone stays below the trigger, and with session 2 the estimate exceeds it.
            let asked = rig.ingest(&[ascii(SMALL_TRIGGER / 2)]).await;
            assert_eq!(asked, rig.now() + IDLE_FLUSH_HOT_MS, "{case}");
            match removal {
                "flush" => {
                    rig.h.clock.advance(IDLE_FLUSH_HOT_MS);
                    rig.flush().await;
                }
                "deletion" => {
                    let resp = rig.h.delete("/api/v1/sessions/session-1").await;
                    assert_eq!(resp.status, 200, "{case}: {}", body_str(&resp));
                }
                _ => {
                    let sid = rig.h.query_i64("SELECT sid FROM sessions WHERE id = 'session-1'", &[]);
                    let all = Retraction::UpTo { sid: u32::try_from(sid).unwrap(), seq: 1 };
                    let now = rig.now();
                    rig.h.meta.tx(|tx| retract_search(tx, all, now)).unwrap();
                }
            }

            let (asked, reads) = rig.ingest_seen(SMALL_TRIGGER / 2).await;
            assert!(rig.backlog(utf8_charge) < SMALL_TRIGGER, "{case}");
            assert_eq!(asked, rig.now() + IDLE_FLUSH_HOT_MS, "{case}: below the trigger");
            assert_eq!(rig.whole_reads(&reads), 1, "{case}: {reads:?}");
            let (asked, reads) = rig.ingest_seen(100).await;
            assert_eq!(asked, rig.now() + IDLE_FLUSH_HOT_MS, "{case}: below the trigger");
            assert_eq!(rig.whole_reads(&reads), 0, "{case}: corrected once, {reads:?}");
            assert_eq!(rig.ingest(&[ascii(SMALL_TRIGGER / 2)]).await, rig.now(), "{case}: at the trigger");
        }
    }
}

// =========================================================================
// A measurement that fails
// =========================================================================

#[tokio::test]
async fn audit_44_a_failing_measurement_does_not_fail_the_ingest() {
    for path in PATHS {
        let rig = Rig::with_small_trigger(path).await;
        rig.ingest(&["counted before".into()]).await;
        rig.h.clock.advance(1_000);
        let meta = SpyMeta::new(&rig.h.meta);
        meta.spy.broken.store(true, Ordering::SeqCst);
        let effects = rig.ingest_with(&meta, &rig.h.sems, &[ascii(SMALL_TRIGGER / 2)]).await;
        assert_eq!(effects.schedule_alarm_ms, Some(rig.now()), "{path:?}");
        assert!(
            matches!(effects.warnings.as_slice(), [w] if w.contains("injected failure")),
            "{path:?}: {:?}",
            effects.warnings
        );

        // The rows that could not be counted are counted by the next commit.
        meta.spy.broken.store(false, Ordering::SeqCst);
        rig.h.clock.advance(1_000);
        let effects = rig.ingest_with(&meta, &rig.h.sems, &[ascii(100)]).await;
        assert_eq!(effects.schedule_alarm_ms, Some(rig.now() + IDLE_FLUSH_HOT_MS), "{path:?}");
        assert!(effects.warnings.is_empty(), "{path:?}: {:?}", effects.warnings);
        assert_eq!(rig.ingest(&[ascii(SMALL_TRIGGER / 2)]).await, rig.now(), "{path:?}");
    }
}

// =========================================================================
// Rows that arrive while a flush runs
// =========================================================================

#[tokio::test]
async fn audit_44_a_flush_looks_again_when_it_commits() {
    for (arriving, followup_ms) in [(JSON_TRIGGER / 2, None), (JSON_TRIGGER, Some(1_000))] {
        let rig = Rig::new(Path::CommitBatch).await;
        rig.ingest(&["before the plan".into()]).await;
        let plan = rig.begin_flush();
        assert!(!plan.has_more);
        rig.fill(ASCII, arriving, json_charge);
        assert_eq!(rig.ingest(&["during the flush".into()]).await, rig.now() + IDLE_FLUSH_HOT_MS);
        let resp = rig.finish_flush(&plan).await;
        assert_eq!(resp.followup_alarm_ms, followup_ms.map(|ms| rig.now() + ms), "{arriving} bytes arrived");
    }
}

// =========================================================================
// The whole way
// =========================================================================

/// The one alarm of a Durable Object: the earliest request wins, and a run clears it.
#[derive(Default)]
struct Alarm(Option<i64>);

impl Alarm {
    fn ask(&mut self, at: Option<i64>) {
        self.0 = [self.0, at].into_iter().flatten().min();
    }
}

struct Import {
    rig: Rig,
    alarm: Alarm,
    /// Flush jobs on their way through the queue, with the time of their delivery.
    queue: Vec<(i64, JobMessage)>,
    batches_left: usize,
    json_bytes: usize,
    sent: usize,
}

impl Import {
    const QUEUE_DELAY_MS: i64 = 1_000;

    async fn next_batch(&mut self) {
        if self.batches_left == 0 {
            return;
        }
        self.batches_left -= 1;
        let body = QUOTES_AND_NEWLINES.repeat(32 * 1024 / QUOTES_AND_NEWLINES.len());
        let texts = [format!("quokka {body}"), body];
        self.json_bytes += texts.iter().map(|t| json_charge(t, Some("m0"))).sum::<usize>();
        let asked = self.rig.ingest(&texts).await;
        self.alarm.ask(Some(asked));
        self.rig.assert_searchable().await;
    }

    /// Runs what is due: the alarm, and on the Edge the jobs that the queue delivers.
    async fn run_due(&mut self, rows_arrive_during_flush: bool) {
        let now = self.rig.now();
        if self.alarm.0.is_some_and(|at| at <= now) {
            self.alarm.0 = None;
            let h = &self.rig.h;
            match self.rig.path {
                Path::Route => {
                    let report = run_alarm_tick(
                        &h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, UID,
                    )
                    .await
                    .unwrap();
                    assert!(report.failures.is_empty(), "{:?}", report.failures);
                    self.sent += usize::from(report.flushed_hot);
                    self.alarm.ask(report.next_alarm_ms);
                }
                Path::CommitBatch => {
                    let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, now, UID).unwrap();
                    self.alarm.ask(plan.next_alarm_ms);
                    for job in plan.jobs.into_iter().filter(|j| matches!(j, JobMessage::FlushHot { .. })) {
                        self.sent += 1;
                        self.queue.push((now + Self::QUEUE_DELAY_MS, job));
                    }
                }
            }
        }
        let (due, waiting) = std::mem::take(&mut self.queue).into_iter().partition(|(at, _)| *at <= now);
        self.queue = waiting;
        let due: Vec<(i64, JobMessage)> = due;
        for (_, job) in due {
            let begun = self.rig.begin_job(&job);
            self.alarm.ask(begun.followup_alarm_ms(now));
            let JobBeginRpcResp::FlushHot { plan, .. } = begun else {
                panic!("a flush job without work: {begun:?}");
            };
            if rows_arrive_during_flush {
                self.next_batch().await;
            }
            let resp = self.rig.finish_flush(&plan).await;
            self.alarm.ask(resp.followup_alarm_ms);
            self.rig.assert_searchable().await;
        }
    }
}

/// Imports 1.5 MiB of text, two batches per second, and runs maintenance only when it was asked for.
async fn check_import(path: Path, rows_arrive_during_flush: bool) {
    let case = format!("{path:?}, rows during a flush: {rows_arrive_during_flush}");
    let mut import = Import {
        rig: Rig::new(path).await,
        alarm: Alarm::default(),
        queue: Vec::new(),
        batches_left: 24,
        json_bytes: 0,
        sent: 0,
    };
    while import.batches_left > 0 {
        import.next_batch().await;
        import.run_due(rows_arrive_during_flush).await;
        import.rig.h.clock.advance(500);
    }
    let flushes = usize::try_from(import.rig.splits()).unwrap();
    assert!(import.json_bytes > MAX_SEARCH_PLAN_HOT_JSON_BYTES, "{case}: a search could not hold all of it");
    // A flush of the native server takes the whole backlog, one of the Edge a limited part of it.
    let most = match path {
        Path::Route => import.json_bytes / JSON_TRIGGER,
        Path::CommitBatch => {
            let doc = import.json_bytes / 48;
            (import.json_bytes - JSON_TRIGGER) / (EDGE_FLUSH_HOT_JSON_BUDGET_BYTES - doc - doc / 8) + 1
        }
    };
    assert!((1..=most).contains(&flushes), "{case}: {flushes} flushes, at most {most} needed");
    assert!(import.sent - flushes <= import.queue.len(), "{case}: {} jobs for {flushes} flushes", import.sent);
}

#[tokio::test]
async fn audit_44_searches_answer_during_a_large_import() {
    for path in PATHS {
        check_import(path, false).await;
    }
}

#[tokio::test]
async fn audit_44_searches_answer_while_rows_arrive_during_a_flush() {
    check_import(Path::CommitBatch, true).await;
}
