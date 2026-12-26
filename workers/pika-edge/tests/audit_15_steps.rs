//! Every step of a native maintenance tick runs whatever happened to the steps before it, and the
//! report tells failures from steps that were only put off. A failure outside a job's data counts no
//! attempt, and a quarantined flush or compaction gets one try an hour.

mod common;

use std::sync::Mutex;

use common::{MemoryTestObjects, WorkerHarness, session_hdr, user_msg};
use pika_backend::jobs::{
    JobAttemptDecision, JobMessage, JobRunOutcome, MAX_JOB_ATTEMPTS, SETTING_COMPACT_ATTEMPTS,
    SETTING_COMPACT_QUARANTINED_AT, SETTING_FLUSH_HOT_ATTEMPTS, SETTING_FLUSH_HOT_QUARANTINED_AT,
    begin_job_attempt, run_job,
};
use pika_backend::maintenance::{
    AlarmPlan, AlarmTickReport, IDLE_FLUSH_HOT_MS, LINK_RESTORE_DONE, SETTING_LINK_RESTORE_CURSOR,
    SETTING_SEARCH_BUSY_FLUSH, plan_alarm_jobs, record_search_hot_activity, request_search_busy_flush,
    run_alarm_tick,
};
use pika_backend::platform::MemOpClass;
use pika_backend::split_rpc::{JobBeginRpcResp, JobCommitRpcReq, do_job_begin, do_job_commit};
use pika_core::catalog::{self, ObjectIntentRow, SETTING_PRICE_GEN};
use pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS;
use pika_core::redact::RULES_VERSION;
use pika_core::seal::SealOutcome;
use pika_core::search_index::ops::{execute_compact_splits, execute_flush_hot};
use pika_core::search_seam::{
    DocKey, Retraction, SearchDoc, SearchKind, add_search_docs, retract_search,
};
use pika_core::traits::{
    Clock, IdGen, MaybeSend, Meta, MetaIntentSink, MultipartUploadedPart, ObjResult, ObjectListPage,
    Objects, ObjectsError, SqlVal,
};
use pika_core::util::xxh3_64;
use pika_core::{CoreError, CoreResult, index_triplet_keys, staging_key};
use serde_json::json;

const UID: &str = "default";
const STEPS: [&str; 8] = ["ws", "seal", "flush", "compact", "reprice", "links", "gc", "reconcile"];
const SECOND_MS: i64 = 1_000;
const MINUTE_MS: i64 = 60 * SECOND_MS;
const HOUR_MS: i64 = 60 * MINUTE_MS;
/// Longer than any idle time that delays a seal or a flush.
const SETTLED_MS: i64 = 35 * MINUTE_MS;
/// When a tick tries a stream again that it did not seal.
const SEAL_RETRY_MS: i64 = MINUTE_MS;

// =========================================================================
// Helpers
// =========================================================================

async fn try_tick(h: &WorkerHarness) -> CoreResult<AlarmTickReport> {
    run_alarm_tick(&h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, UID).await
}

async fn tick(h: &WorkerHarness) -> AlarmTickReport {
    try_tick(h).await.expect("a failed step is no error of the tick")
}

fn plan(h: &WorkerHarness) -> AlarmPlan {
    plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), UID).unwrap()
}

/// `(step, code)` of every failure.
fn failures(report: &AlarmTickReport) -> Vec<(&str, &str)> {
    report.failures.iter().map(|f| (f.step.as_str(), f.code.as_str())).collect()
}

fn text(s: &str) -> SqlVal {
    SqlVal::Text(s.to_owned())
}

fn setting(h: &WorkerHarness, key: &str) -> u64 {
    h.meta.read(|r| catalog::get_u64_setting(r, key)).unwrap().unwrap_or(0)
}

/// Ingests one session per id; their streams get ascending ids.
async fn ingest(h: &mut WorkerHarness, sids: &[&str]) {
    let (_, token) = h.create_node("steps-node", true, None).await;
    for sid in sids {
        let ts = "2026-06-01T00:00:00Z";
        let lines = [session_hdr(sid, ts, "/work/steps"), user_msg("m1", ts, format!("note of {sid}"))];
        let stream = json!({ "key": format!("session:{sid}"), "kind": "session", "offset": 0, "lines": lines });
        let resp = h.ingest_batch(&format!("Bearer {token}"), json!({ "streams": [stream] })).await;
        assert_eq!(resp.status, 200);
    }
    h.queued.clear();
}

/// A child session whose row has lost its link, as an earlier build leaves it.
async fn add_dropped_link(h: &mut WorkerHarness) {
    let (_, token) = h.create_node("links-node", true, None).await;
    let ts = "2026-06-01T00:00:00Z";
    let link = json!({
        "type": "custom", "customType": "pi-extensions.session-link", "id": "link", "timestamp": ts,
        "data": { "kind": "subagent", "parentSessionId": "one" },
    });
    let lines = [session_hdr("child", ts, "/work/steps"), link.to_string(), user_msg("m1", ts, "note of child")];
    let stream = json!({ "key": "session:child", "kind": "session", "offset": 0, "lines": lines });
    let resp = h.ingest_batch(&format!("Bearer {token}"), json!({ "streams": [stream] })).await;
    assert_eq!(resp.status, 200);
    h.queued.clear();
    // Sealed already, so that the seal step has one stream only.
    let stream_id = h.query_i64("SELECT sid FROM sessions WHERE id = 'child'", &[]);
    let out = h.run_job_now(&JobMessage::Seal { uid: UID.to_owned(), stream_id, req_id: None }).await;
    assert!(matches!(out, JobRunOutcome::Seal(SealOutcome::Sealed { .. })), "{out:?}");
    h.exec("UPDATE sessions SET link = NULL WHERE id = 'child'", &[]);
    assert_eq!(dropped_links(h), 1);
}

fn dropped_links(h: &WorkerHarness) -> i64 {
    h.query_i64("SELECT COUNT(*) FROM sessions WHERE is_child_link = 1 AND link IS NULL", &[])
}

/// Adds `n` documents of session `sid`, whose `seq` starts at 0, to the search backlog.
fn add_docs(h: &WorkerHarness, sid: u32, n: u32) {
    let docs: Vec<SearchDoc> = (0..n)
        .map(|seq| {
            let body = format!("document {seq} of {sid}");
            SearchDoc {
                key: DocKey { at_ms: 1_000 + i64::from(sid), sid, seq, part: 0 },
                rules_ver: RULES_VERSION,
                kind: SearchKind::User,
                entry_id: None,
                text_xxh3: xxh3_64(body.as_bytes()),
                scrubbed_text: body,
            }
        })
        .collect();
    h.meta.tx(|tx| add_search_docs(tx, &docs)).unwrap();
}

/// Writes one split with `n` documents of session `sid`.
async fn add_split(h: &WorkerHarness, sid: u32, n: u32) {
    add_docs(h, sid, n);
    let out = h.run_job_now(&job("flush")).await;
    assert!(matches!(out, JobRunOutcome::FlushHot { flushed: true, .. }), "{out:?}");
}

/// Four splits of one size, which is a group to merge.
async fn add_merge_group(h: &WorkerHarness) -> Vec<String> {
    for sid in 901..905 {
        add_split(h, sid, 1).await;
    }
    splits(h)
}

fn splits(h: &WorkerHarness) -> Vec<String> {
    h.meta.read(|r| Ok(catalog::list_index_segments(r)?.into_iter().map(|s| s.id).collect())).unwrap()
}

fn retract_docs(h: &WorkerHarness, sid: u32, n: u32, at_ms: i64) {
    for seq in 0..n {
        h.meta.tx(|tx| retract_search(tx, Retraction::Doc { sid, seq, part: 0 }, at_ms)).unwrap();
    }
}

fn dead_docs(h: &WorkerHarness) -> i64 {
    h.query_i64("SELECT COUNT(*) FROM index_dead_doc", &[])
}

fn unsealed(h: &WorkerHarness, sid: &str) -> bool {
    h.query_i64(
        "SELECT COUNT(*) FROM tail_chunks tc JOIN streams s ON s.id = tc.stream_id WHERE s.key = ?1",
        &[text(&format!("session:{sid}"))],
    ) > 0
}

fn hot_rows(h: &WorkerHarness) -> i64 {
    h.query_i64("SELECT COUNT(*) FROM search_hot", &[])
}

fn request_busy_flush(h: &WorkerHarness) {
    h.meta.tx(|tx| Ok(request_search_busy_flush(tx)?)).unwrap();
}

fn busy_flag(h: &WorkerHarness) -> bool {
    setting(h, SETTING_SEARCH_BUSY_FLUSH) > 0
}

fn fail_next_put(h: &WorkerHarness, for_good: bool) {
    let mut st = h.objs.state.lock().unwrap();
    st.fail_next_put = true;
    st.fail_put_for_good = for_good;
}

fn put_failure_used(h: &WorkerHarness) -> bool {
    !h.objs.state.lock().unwrap().fail_next_put
}

/// Credentials that WebSocket maintenance has to delete: a browser session that has expired and
/// the stored response of a ticket whose retry window has passed.
fn add_expired_credentials(h: &WorkerHarness) {
    let now = h.clock.now_ms();
    h.exec(
        "INSERT INTO auth_sessions (id_hash, created_at, last_seen_at, expires_at) VALUES ('expired', ?1, ?1, ?2)",
        &[SqlVal::Int(now - 10 * MINUTE_MS), SqlVal::Int(now - 1)],
    );
    add_claimed_ticket(h, now - 30 * MINUTE_MS);
}

fn add_claimed_ticket(h: &WorkerHarness, claimed_at: i64) {
    h.exec(
        "INSERT INTO join_tickets (token_hash, expires_at, created_at, claimed_node_spki_hash, claimed_response_json, claimed_at)
         VALUES ('redeemed', ?1, ?2, 'spki', '{}', ?2)",
        &[SqlVal::Int(h.clock.now_ms() + HOUR_MS), SqlVal::Int(claimed_at)],
    );
}

fn stored_credentials(h: &WorkerHarness) -> i64 {
    h.query_i64(
        "SELECT (SELECT COUNT(*) FROM auth_sessions)
              + (SELECT COUNT(*) FROM join_tickets WHERE claimed_response_json IS NOT NULL)",
        &[],
    )
}

fn add_intent(h: &WorkerHarness, key: &str, expires_at: i64) {
    let intent = ObjectIntentRow { key: key.to_owned(), upload_id: None, expires_at };
    h.meta.tx(|tx| catalog::insert_object_intents(tx, &[intent])).unwrap();
}

/// An object whose upload was never committed, with an intent that has expired.
async fn add_expired_intent(h: &WorkerHarness) -> String {
    let key = staging_key(UID, "never-committed");
    h.objs.put(&key, b"stale".to_vec()).await.unwrap();
    add_intent(h, &key, h.clock.now_ms());
    key
}

/// The object store of a harness with injected failures.
struct FaultyObjects<'a> {
    inner: &'a MemoryTestObjects,
    fault: Fault,
    /// Reads and writes so far; deletions and listings belong to `gc` and `reconcile`.
    calls: Mutex<Vec<&'static str>>,
}

#[derive(Clone, Copy, PartialEq)]
enum Fault {
    None,
    /// The read or write with this index fails, for good or not.
    Call { index: usize, for_good: bool },
    /// Every request fails with a transient error.
    Outage,
}

impl<'a> FaultyObjects<'a> {
    fn new(h: &'a WorkerHarness, fault: Fault) -> Self {
        Self { inner: &h.objs, fault, calls: Mutex::default() }
    }

    fn check_outage(&self, op: &str) -> ObjResult<()> {
        if self.fault == Fault::Outage {
            return Err(ObjectsError::Transient(anyhow::anyhow!("injected outage of {op}")));
        }
        Ok(())
    }

    fn check(&self, op: &'static str) -> ObjResult<()> {
        self.check_outage(op)?;
        let mut calls = self.calls.lock().unwrap();
        calls.push(op);
        match self.fault {
            Fault::Call { index, for_good } if index + 1 == calls.len() => Err(if for_good {
                ObjectsError::InvalidInput(format!("injected permanent failure of {op}"))
            } else {
                ObjectsError::Transient(anyhow::anyhow!("injected failure of {op}"))
            }),
            _ => Ok(()),
        }
    }
}

impl Objects for FaultyObjects<'_> {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        self.check("head_size")?;
        self.inner.head_size(key).await
    }

    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        self.check("put")?;
        self.inner.put(key, data).await
    }

    async fn create_multipart(&self, key: &str) -> ObjResult<String> {
        self.check("create_multipart")?;
        self.inner.create_multipart(key).await
    }

    async fn upload_multipart_part(&self, key: &str, upload_id: &str, part_number: u16, data: &[u8]) -> ObjResult<MultipartUploadedPart> {
        self.check("upload_multipart_part")?;
        self.inner.upload_multipart_part(key, upload_id, part_number, data).await
    }

    async fn complete_multipart(&self, key: &str, upload_id: &str, parts: &[MultipartUploadedPart]) -> ObjResult<()> {
        self.check("complete_multipart")?;
        self.inner.complete_multipart(key, upload_id, parts).await
    }

    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        self.check_outage("abort_multipart")?;
        self.inner.abort_multipart(key, upload_id).await
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        self.check("get_range")?;
        self.inner.get_range(key, start, end_exclusive).await
    }

    async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> anyhow::Result<()> + MaybeSend,
    {
        self.check("get_stream")?;
        self.inner.get_stream(key, on_chunk).await
    }

    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        self.check_outage("delete_batch")?;
        self.inner.delete_batch(keys).await
    }

    async fn list_page(&self, prefix: &str, cursor: Option<&str>, limit: usize) -> ObjResult<ObjectListPage> {
        self.check_outage("list_page")?;
        self.inner.list_page(prefix, cursor, limit).await
    }
}

async fn tick_with(h: &WorkerHarness, objs: &FaultyObjects<'_>) -> AlarmTickReport {
    run_alarm_tick(&h.engine_cfg, &h.meta, objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, UID)
        .await
        .expect("a failed step is no error of the tick")
}

// =========================================================================
// AC-3: independent steps
// =========================================================================

#[tokio::test]
async fn audit_15_failed_seal_does_not_stop_the_other_steps() {
    let mut h = WorkerHarness::adv_none();
    ingest(&mut h, &["broken", "healthy"]).await;
    h.clock.advance(SETTLED_MS);
    add_expired_credentials(&h);
    let stale_key = add_expired_intent(&h).await;
    assert!(hot_rows(&h) > 0 && stored_credentials(&h) == 2);

    // Streams are sealed in the order of their ids, so the first write is that of `broken`.
    fail_next_put(&h, true);
    let result = try_tick(&h).await;
    assert!(put_failure_used(&h), "no seal was tried");

    assert_eq!(
        (unsealed(&h, "broken"), unsealed(&h, "healthy"), hot_rows(&h), h.objs.contains(&stale_key), stored_credentials(&h)),
        (true, false, 0, false, 0),
        "(broken unsealed, healthy unsealed, search backlog, stale object, stored credentials) after {result:?}"
    );
    let report = result.unwrap();
    assert_eq!(failures(&report), [("seal", "bad_request")]);
    assert_eq!((report.seals_attempted, report.sealed_count), (2, 1));
    assert!(report.deferred.is_empty(), "{:?}", report.deferred);
}

/// A database in which every step of the next tick has work.
struct AllSteps {
    h: WorkerHarness,
    splits: Vec<String>,
    stale_key: String,
    orphan_key: String,
}

impl AllSteps {
    async fn new() -> Self {
        let mut h = WorkerHarness::adv_none();
        let splits = add_merge_group(&h).await;
        ingest(&mut h, &["one"]).await;
        add_dropped_link(&mut h).await;
        h.clock.advance(SETTLED_MS);
        add_expired_credentials(&h);
        let stale_key = add_expired_intent(&h).await;
        let old_ms = h.clock.now_ms() - h.engine_cfg.intent_ttl_ms - MINUTE_MS;
        let orphan_key = staging_key(UID, &h.id_gen.next_ulid(old_ms));
        h.objs.put(&orphan_key, b"orphan".to_vec()).await.unwrap();
        h.meta.tx(|tx| catalog::set_u64_setting(tx, SETTING_PRICE_GEN, 1)).unwrap();
        let all = Self { h, splits, stale_key, orphan_key };
        for step in STEPS {
            assert!(!all.done(step), "{step} has no work");
        }
        all
    }

    fn done(&self, step: &str) -> bool {
        let h = &self.h;
        match step {
            "ws" => stored_credentials(h) == 0,
            "seal" => !unsealed(h, "one"),
            "flush" => hot_rows(h) == 0,
            "compact" => splits(h).iter().all(|id| !self.splits.contains(id)),
            "reprice" => h.query_i64("SELECT COUNT(*) FROM sessions WHERE price_gen < 1", &[]) == 0,
            "links" => dropped_links(h) == 0,
            "gc" => !h.objs.contains(&self.stale_key),
            "reconcile" => {
                h.query_i64("SELECT COUNT(*) FROM retired_objects WHERE key_or_prefix = ?1", &[text(&self.orphan_key)]) == 1
            }
            other => panic!("unknown step {other}"),
        }
    }

    /// Makes `step`, and no other one, fail.
    fn break_step(&self, step: &str) {
        let h = &self.h;
        match step {
            "ws" => h.exec("INSERT INTO settings (key, value) VALUES ('visitor_day', x'00')", &[]),
            // The first write of the tick.
            "seal" => fail_next_put(h, true),
            "flush" => h.exec(
                "INSERT INTO search_hot (sid, seq, part, at_ms, kind, rules_ver, text_xxh3, text)
                 VALUES (1, 900, 0, 1000, 250, 1, x'00', 'row of an unknown kind')",
                &[],
            ),
            "compact" => h.objs.insert(index_triplet_keys(UID, &self.splits[0]).0, b"garbage".to_vec()),
            "reprice" => h.meta.tx(|tx| catalog::set_u64_setting(tx, SETTING_PRICE_GEN, u64::MAX)).unwrap(),
            "links" => h.exec("INSERT INTO settings (key, value) VALUES (?1, x'00')", &[text(SETTING_LINK_RESTORE_CURSOR)]),
            "gc" => h.objs.state.lock().unwrap().fail_next_delete = true,
            "reconcile" => h
                .meta
                .tx(|tx| {
                    tx.execute_batch(&format!(
                        "CREATE TRIGGER refuse_orphan BEFORE INSERT ON retired_objects
                         WHEN NEW.key_or_prefix = '{}' BEGIN SELECT RAISE(ABORT, 'injected'); END;",
                        self.orphan_key
                    ))
                })
                .unwrap(),
            other => panic!("unknown step {other}"),
        }
    }
}

#[tokio::test]
async fn audit_15_every_step_can_fail_alone() {
    let all = AllSteps::new().await;
    let report = tick(&all.h).await;
    assert!(report.failures.is_empty() && report.deferred.is_empty(), "{report:?}");
    for step in STEPS {
        assert!(all.done(step), "{step} did nothing in a healthy tick");
    }

    for broken in STEPS {
        let all = AllSteps::new().await;
        all.break_step(broken);
        let report = tick(&all.h).await;
        let failed: Vec<&str> = report.failures.iter().map(|f| f.step.as_str()).collect();
        assert_eq!(failed, [broken], "{:?}", report.failures);
        assert!(report.deferred.is_empty(), "{broken}: {:?}", report.deferred);
        for step in STEPS {
            assert_eq!(all.done(step), step != broken, "{step} while {broken} fails");
        }
        assert_eq!(report.next_alarm_ms, Some(all.h.clock.now_ms() + 30 * SECOND_MS), "{broken}");
    }
}

#[tokio::test]
async fn audit_15_every_step_can_fail_in_one_tick() {
    let all = AllSteps::new().await;
    for step in STEPS {
        all.break_step(step);
    }
    let report = tick(&all.h).await;
    let failed: Vec<&str> = report.failures.iter().map(|f| f.step.as_str()).collect();
    assert_eq!(failed, STEPS, "{:?}", report.failures);
    assert!(report.failures.iter().all(|f| !f.code.is_empty() && !f.message.is_empty()), "{:?}", report.failures);
}

/// What a step reads for itself belongs to it, as the list of the streams to seal does.
#[tokio::test]
async fn audit_15_failed_read_stops_only_the_steps_that_need_it() {
    let all = AllSteps::new().await;
    all.h.meta.tx(|tx| tx.execute_batch("ALTER TABLE tail_chunks RENAME TO tail_chunks_gone")).unwrap();
    let report = tick(&all.h).await;
    let failed: Vec<&str> = report.failures.iter().map(|f| f.step.as_str()).collect();
    all.h.meta.tx(|tx| tx.execute_batch("ALTER TABLE tail_chunks_gone RENAME TO tail_chunks")).unwrap();
    // Reconciliation looks for live objects in the same table.
    assert_eq!(failed, ["seal", "reconcile"], "{:?}", report.failures);
    for step in STEPS {
        assert_eq!(all.done(step), !failed.contains(&step), "{step}: {:?}", report.failures);
    }
}

#[tokio::test]
async fn audit_15_outage_of_the_store_stops_only_the_steps_that_need_it() {
    let all = AllSteps::new().await;
    let h = &all.h;
    for n in 0..5 {
        let report = tick_with(h, &FaultyObjects::new(h, Fault::Outage)).await;
        for step in ["seal", "flush", "compact", "reconcile"] {
            let codes: Vec<&str> = failures(&report).into_iter().filter(|(s, _)| *s == step).map(|(_, c)| c).collect();
            assert_eq!(codes, ["service_unavailable"], "{step} in tick {n}");
        }
        assert!(report.deferred.is_empty(), "{:?}", report.deferred);
        for step in ["ws", "reprice", "links"] {
            assert!(all.done(step), "{step} in tick {n}");
        }
        for step in ["seal", "flush", "compact"] {
            assert_eq!(attempts(h, step), (0, false), "{step} in tick {n}");
        }
        h.clock.advance(SEAL_RETRY_MS);
    }
    assert_eq!(quarantine_anomalies(h), 0);

    // A failed deletion is tried again after five minutes.
    h.clock.advance(5 * MINUTE_MS);
    let report = tick(h).await;
    assert!(report.failures.is_empty() && report.deferred.is_empty(), "{report:?}");
    for step in STEPS {
        assert!(all.done(step), "{step} after the outage");
    }
}

#[tokio::test]
async fn audit_15_invalid_user_is_an_error_and_runs_nothing() {
    let h = WorkerHarness::adv_none();
    add_expired_credentials(&h);
    let result =
        run_alarm_tick(&h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, "../up").await;
    assert!(matches!(result, Err(CoreError::BadRequest(_))), "{result:?}");
    assert_eq!(stored_credentials(&h), 2);
}

#[test]
fn audit_15_report_without_the_new_lists_can_be_read() {
    let mut old = serde_json::to_value(AlarmTickReport { sealed_count: 3, ..Default::default() }).unwrap();
    let fields = old.as_object_mut().unwrap();
    assert!(fields.remove("failures").is_some() && fields.remove("deferred").is_some());
    let report: AlarmTickReport = serde_json::from_value(old).unwrap();
    assert!(report.sealed_count == 3 && report.failures.is_empty() && report.deferred.is_empty());
}

/// Every test that ticks through the harness relies on this.
#[tokio::test]
#[should_panic(expected = "reprice")]
async fn audit_15_harness_alarm_fails_a_test_with_a_broken_step() {
    let mut h = WorkerHarness::adv_none();
    h.meta.tx(|tx| catalog::set_u64_setting(tx, SETTING_PRICE_GEN, u64::MAX)).unwrap();
    h.run_alarm(UID).await;
}

/// `Err` is left for a tick that cannot name its next run; what failed before is then in the error.
#[tokio::test]
async fn audit_15_unreadable_deadline_still_names_the_failed_steps() {
    let h = WorkerHarness::adv_none();
    add_expired_credentials(&h);
    h.exec("INSERT INTO settings (key, value) VALUES ('worker_last_hot_write_ms', x'00')", &[]);
    let err = try_tick(&h).await.unwrap_err().to_string();
    assert!(err.contains("next deadline") && err.contains("\"flush\""), "{err}");
    assert_eq!(stored_credentials(&h), 0);
}

// =========================================================================
// AC-4: steps that are put off
// =========================================================================

fn job(step: &str) -> JobMessage {
    let uid = UID.to_owned();
    match step {
        "flush" => JobMessage::FlushHot { uid, force_all: true, req_id: None },
        "compact" => JobMessage::CompactSplits { uid, req_id: None },
        other => panic!("no job of the step {other}"),
    }
}

/// Durable `(attempts, quarantined)` state of the job behind `step`; for seals of the only stream.
fn attempts(h: &WorkerHarness, step: &str) -> (i64, bool) {
    let (attempts, quarantined_at) = match step {
        "seal" => {
            let query = |sql| h.query_i64(sql, &[]);
            return (
                query("SELECT MAX(attempt_count) FROM streams"),
                query("SELECT COUNT(*) FROM streams WHERE quarantined_at IS NOT NULL") > 0,
            );
        }
        "flush" => (SETTING_FLUSH_HOT_ATTEMPTS, SETTING_FLUSH_HOT_QUARANTINED_AT),
        "compact" => (SETTING_COMPACT_ATTEMPTS, SETTING_COMPACT_QUARANTINED_AT),
        other => panic!("the step {other} has no durable attempts"),
    };
    (setting(h, attempts) as i64, setting(h, quarantined_at) > 0)
}

fn quarantine_anomalies(h: &WorkerHarness) -> i64 {
    h.query_i64("SELECT COUNT(*) FROM telemetry_anomalies WHERE kind = 'job_quarantined'", &[])
}

#[tokio::test]
async fn audit_15_busy_pool_puts_steps_off_without_failures_or_attempts() {
    let mut h = WorkerHarness::adv_none();
    let group = add_merge_group(&h).await;
    ingest(&mut h, &["one"]).await;
    h.clock.advance(SETTLED_MS);
    request_busy_flush(&h);

    let held = h.sems.try_acquire(MemOpClass::QueueCompactSplits).expect("idle pool");
    for _ in 0..5 {
        let report = tick(&h).await;
        assert!(report.failures.is_empty(), "{:?}", report.failures);
        assert_eq!(report.deferred, ["seal", "flush", "compact"]);
        for step in ["seal", "flush", "compact"] {
            assert_eq!(attempts(&h, step), (0, false), "{step}");
        }
        assert!(busy_flag(&h) && unsealed(&h, "one") && hot_rows(&h) > 0);
        assert_eq!(splits(&h), group);
        // The list is what the caller needs: the deadline does not repeat it.
        assert!(report.next_alarm_ms.unwrap() > h.clock.now_ms() + HOUR_MS, "{:?}", report.next_alarm_ms);
        h.clock.advance(30 * SECOND_MS);
    }

    drop(held);
    let report = tick(&h).await;
    assert!(report.failures.is_empty() && report.deferred.is_empty(), "{report:?}");
    assert_eq!((report.sealed_count, report.flushed_hot), (1, true));
    assert_eq!(report.compact.expect("compaction ran").merges_run, 1);
    assert!(!busy_flag(&h));
}

#[tokio::test]
async fn audit_15_held_leases_put_flush_and_merge_off() {
    // Without a tombstone the plan of the merge is empty; with one the job runs and finds nothing.
    for with_tombstone in [false, true] {
        let h = WorkerHarness::adv_none();
        let group = add_merge_group(&h).await;
        add_docs(&h, 1, 1);
        if with_tombstone {
            retract_docs(&h, 901, 1, h.clock.now_ms());
        }
        request_busy_flush(&h);
        let now = h.clock.now_ms();
        let expires_at = now + 10 * MINUTE_MS;
        h.meta
            .tx(|tx| {
                assert!(catalog::try_acquire_flush_lease(tx, "other-flush", 0, 1, 0, expires_at, now)?);
                assert!(catalog::try_acquire_merge_lease(tx, "other-merge", &group, 0, expires_at, now)?);
                Ok(())
            })
            .unwrap();

        for _ in 0..=MAX_JOB_ATTEMPTS {
            let report = tick(&h).await;
            assert!(report.failures.is_empty(), "{:?}", report.failures);
            assert_eq!(report.deferred, ["flush", "compact"], "tombstone: {with_tombstone}");
            assert_eq!((attempts(&h, "flush"), attempts(&h, "compact")), ((0, false), (0, false)));
            assert!(busy_flag(&h) && hot_rows(&h) == 1 && !report.flushed_hot);
            assert_eq!(splits(&h), group);
            assert_eq!(report.next_alarm_ms, Some(expires_at));
        }

        h.clock.set(expires_at);
        let report = tick(&h).await;
        assert!(report.failures.is_empty() && report.deferred.is_empty(), "{report:?}");
        assert!(report.flushed_hot && !busy_flag(&h));
        assert_ne!(splits(&h), group);
    }
}

/// Whatever failed before: the lease of another run neither counts an attempt nor quarantines.
#[tokio::test]
async fn audit_15_held_lease_counts_no_attempt_after_earlier_failures() {
    let mut seen = Vec::new();
    let mut expected = Vec::new();
    for step in ["flush", "compact"] {
        for earlier in 0..MAX_JOB_ATTEMPTS {
            let h = with_work_for(step).await;
            for _ in 0..earlier {
                assert_eq!(failing_tick(&h, true).await, failure(step, "bad_request"));
            }
            let now = h.clock.now_ms();
            let ids = splits(&h);
            if step == "compact" {
                // Work besides the leased group, so that the job runs.
                retract_docs(&h, 901, 1, now);
            }
            h.meta
                .tx(|tx| {
                    assert!(catalog::try_acquire_flush_lease(tx, "other-flush", 0, 1, 0, now + MINUTE_MS, now)?);
                    assert!(catalog::try_acquire_merge_lease(tx, "other-merge", &ids, 0, now + MINUTE_MS, now)?);
                    Ok(())
                })
                .unwrap();
            let report = tick(&h).await;
            let failed: Vec<String> = report.failures.iter().map(|f| f.code.clone()).collect();
            let put_off = report.deferred.iter().any(|s| s == step);
            seen.push((step, earlier, put_off, failed, attempts(&h, step), quarantine_anomalies(&h)));
            expected.push((step, earlier, true, vec![], (earlier, false), 0));
        }
    }
    assert_eq!(seen, expected, "(step, earlier failures, put off, failures, (attempts, quarantined), anomalies)");
}

#[tokio::test]
async fn audit_15_lost_fence_puts_flush_and_merge_off() {
    let h = WorkerHarness::adv_none();
    let group = add_merge_group(&h).await;
    add_docs(&h, 1, 1);
    request_busy_flush(&h);
    h.meta
        .tx(|tx| {
            tx.execute_batch(
                "CREATE TRIGGER lose_lease AFTER INSERT ON object_intents BEGIN DELETE FROM flush_leases; END;",
            )
        })
        .unwrap();
    for _ in 0..=MAX_JOB_ATTEMPTS {
        let report = tick(&h).await;
        assert!(report.failures.is_empty(), "{:?}", report.failures);
        assert_eq!(report.deferred, ["flush", "compact"]);
        assert_eq!((attempts(&h, "flush"), attempts(&h, "compact")), ((0, false), (0, false)));
        assert!(busy_flag(&h) && hot_rows(&h) == 1);
        assert_eq!(splits(&h), group);
    }
}

#[tokio::test]
async fn audit_15_seal_that_lost_its_race_is_put_off() {
    let mut h = WorkerHarness::adv_none();
    // The tail goes to an object, which another run has taken away.
    h.engine_cfg.max_stream_inline_bytes = 32;
    ingest(&mut h, &["one"]).await;
    h.exec("DELETE FROM search_hot", &[]);
    h.objs.state.lock().unwrap().objects.clear();
    h.clock.advance(SETTLED_MS);
    for _ in 0..=MAX_JOB_ATTEMPTS {
        let report = tick(&h).await;
        assert!(report.failures.is_empty(), "{:?}", report.failures);
        assert_eq!(report.deferred, ["seal"]);
        assert_eq!(attempts(&h, "seal"), (0, false));
        h.clock.advance(SEAL_RETRY_MS);
    }
}

// =========================================================================
// Attempts and quarantine
// =========================================================================

/// A database in which only `step` has work, so that the next write is its own.
async fn with_work_for(step: &str) -> WorkerHarness {
    let mut h = WorkerHarness::adv_none();
    match step {
        "seal" => {
            ingest(&mut h, &["one"]).await;
            h.exec("DELETE FROM search_hot", &[]);
        }
        "flush" => add_docs(&h, 1, 1),
        "compact" => drop(add_merge_group(&h).await),
        other => panic!("no work for the step {other}"),
    }
    h.clock.advance(SETTLED_MS);
    h
}

/// Runs a tick in which the first write fails and returns the failures.
async fn failing_tick(h: &WorkerHarness, for_good: bool) -> Vec<(String, String)> {
    fail_next_put(h, for_good);
    let report = tick(h).await;
    assert!(put_failure_used(h), "nothing was written: {report:?}");
    failures(&report).into_iter().map(|(s, c)| (s.to_owned(), c.to_owned())).collect()
}

fn failure(step: &str, code: &str) -> Vec<(String, String)> {
    vec![(step.to_owned(), code.to_owned())]
}

/// Three ticks that fail for good; the third one quarantines the job instead of running it.
async fn quarantine(h: &WorkerHarness, step: &str) {
    for attempt in 1..MAX_JOB_ATTEMPTS {
        assert_eq!(failing_tick(h, true).await, failure(step, "bad_request"));
        assert_eq!(attempts(h, step), (attempt, false), "{step}");
        h.clock.advance(SEAL_RETRY_MS);
    }
    let report = tick(h).await;
    assert_eq!(failures(&report), [(step, "quarantined")]);
    assert_eq!(attempts(h, step), (MAX_JOB_ATTEMPTS, true), "{step}");
    assert_eq!(quarantine_anomalies(h), 1);
}

#[tokio::test]
async fn audit_15_unavailable_store_counts_no_attempt() {
    for step in ["seal", "flush", "compact"] {
        let h = with_work_for(step).await;
        for _ in 0..5 {
            assert_eq!(failing_tick(&h, false).await, failure(step, "service_unavailable"));
            assert_eq!(attempts(&h, step), (0, false), "{step}");
            h.clock.advance(SEAL_RETRY_MS);
        }
        assert_eq!(quarantine_anomalies(&h), 0);
        let report = tick(&h).await;
        assert!(report.failures.is_empty(), "{:?}", report.failures);
        let done = report.sealed_count + usize::from(report.flushed_hot) + report.compact.map_or(0, |c| c.merges_run);
        assert_eq!(done, 1, "{step}");
    }
}

#[tokio::test]
async fn audit_15_permanent_error_quarantines_at_the_third_attempt() {
    for step in ["seal", "flush", "compact"] {
        let h = with_work_for(step).await;
        quarantine(&h, step).await;
        // A quarantined flush or compaction is not forgotten; a quarantined stream is left alone.
        let report = tick(&h).await;
        let expected: &[(&str, &str)] = if step == "seal" { &[] } else { &[(step, "quarantined")] };
        assert_eq!(failures(&report), expected);
        assert_eq!(quarantine_anomalies(&h), 1);
        h.clock.advance(2 * HOUR_MS);
        let report = tick(&h).await;
        assert!(report.failures.is_empty(), "{:?}", report.failures);
        assert_eq!(attempts(&h, step).1, step == "seal", "{step}");
    }
}

/// A database for one job that reads and writes; returns the step that runs it.
async fn with_store_calls(kind: &str) -> (WorkerHarness, &'static str) {
    match kind {
        "seal" => (with_work_for("seal").await, "seal"),
        "seal of a staged tail" => {
            let mut h = WorkerHarness::adv_none();
            h.engine_cfg.max_stream_inline_bytes = 32;
            ingest(&mut h, &["one"]).await;
            h.exec("DELETE FROM search_hot", &[]);
            h.clock.advance(SETTLED_MS);
            (h, "seal")
        }
        "flush" => (with_work_for("flush").await, "flush"),
        "merge" => (with_work_for("compact").await, "compact"),
        "rewrite" => {
            let h = WorkerHarness::adv_none();
            add_split(&h, 901, 10).await;
            retract_docs(&h, 901, 3, h.clock.now_ms());
            (h, "compact")
        }
        other => panic!("no work for {other}"),
    }
}

/// Every read and write of a job in turn: a transient failure counts no attempt and leaves nothing
/// behind that holds up the next tick, a permanent one counts an attempt.
#[tokio::test]
async fn audit_15_failure_of_any_store_call_counts_by_its_kind() {
    for kind in ["seal", "seal of a staged tail", "flush", "merge", "rewrite"] {
        let (h, _) = with_store_calls(kind).await;
        let healthy = FaultyObjects::new(&h, Fault::None);
        assert!(tick_with(&h, &healthy).await.failures.is_empty());
        let calls = healthy.calls.into_inner().unwrap();
        assert!(calls.contains(&"put") && (["seal", "flush"].contains(&kind) || calls.contains(&"get_range")), "{calls:?}");

        for (index, op) in calls.iter().enumerate() {
            for for_good in [false, true] {
                let (h, step) = with_store_calls(kind).await;
                let report = tick_with(&h, &FaultyObjects::new(&h, Fault::Call { index, for_good })).await;
                let code = if for_good { "bad_request" } else { "service_unavailable" };
                assert_eq!(failures(&report), [(step, code)], "{kind}: {op} {index}");
                assert_eq!(attempts(&h, step), (i64::from(for_good), false), "{kind}: {op} {index} for good: {for_good}");
                h.clock.advance(SEAL_RETRY_MS);
                let report = tick(&h).await;
                assert!(report.failures.is_empty() && report.deferred.is_empty(), "{kind}: {op} {index}: {report:?}");
                assert_eq!(attempts(&h, step), (0, false), "{kind}: {op} {index} for good: {for_good}");
            }
        }
    }
}

/// The try after an hour is for one run: a second begin, or one after a crash, waits for the next.
#[tokio::test]
async fn audit_15_only_one_run_gets_the_try() {
    for step in ["flush", "compact"] {
        let h = with_work_for(step).await;
        quarantine(&h, step).await;
        let begin = || begin_job_attempt(&h.meta, h.clock.now_ms(), &job(step)).unwrap();
        for _ in 0..2 {
            h.clock.advance(HOUR_MS - 1);
            assert!(matches!(begin(), JobAttemptDecision::Quarantined { .. }), "{step}");
            h.clock.advance(1);
            assert!(matches!(begin(), JobAttemptDecision::Run { halved: true, .. }), "{step}");
            assert!(matches!(begin(), JobAttemptDecision::Quarantined { .. }), "{step}");
            assert_eq!(failures(&tick(&h).await), [(step, "quarantined")]);
        }
        assert_eq!(quarantine_anomalies(&h), 1);
    }
}

#[tokio::test]
async fn audit_15_busy_pool_does_not_use_the_try_up() {
    for step in ["flush", "compact"] {
        let h = with_work_for(step).await;
        quarantine(&h, step).await;
        h.clock.advance(HOUR_MS);
        let held = h.sems.try_acquire(MemOpClass::QueueCompactSplits).expect("idle pool");
        for _ in 0..3 {
            let report = tick(&h).await;
            assert_eq!((failures(&report), report.deferred.as_slice()), (vec![], [step.to_owned()].as_slice()));
            assert_eq!(attempts(&h, step), (MAX_JOB_ATTEMPTS, true));
        }
        drop(held);
        let report = tick(&h).await;
        assert!(report.failures.is_empty() && report.deferred.is_empty(), "{report:?}");
        assert_eq!(attempts(&h, step), (0, false), "{step}");
    }
}

#[tokio::test]
async fn audit_15_failed_undo_of_an_attempt_reports_both_errors() {
    let h = with_work_for("seal").await;
    h.meta
        .tx(|tx| {
            tx.execute_batch(
                "CREATE TRIGGER refuse_undo BEFORE UPDATE OF attempt_count ON streams
                 WHEN NEW.attempt_count < OLD.attempt_count BEGIN SELECT RAISE(ABORT, 'undo refused'); END;",
            )
        })
        .unwrap();
    fail_next_put(&h, false);
    let stream_id = h.query_i64("SELECT id FROM streams", &[]);
    let job = JobMessage::Seal { uid: UID.to_owned(), stream_id, req_id: None };
    let err = run_job(&h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, &job)
        .await
        .unwrap_err();
    assert!(matches!(err, CoreError::Internal(_)), "{err:?}");
    let err = err.to_string();
    assert!(err.contains("injected put failure") && err.contains("undo refused"), "{err}");
}

#[tokio::test]
async fn audit_15_native_quarantine_allows_one_try_an_hour() {
    for step in ["flush", "compact"] {
        let h = with_work_for(step).await;
        request_busy_flush(&h);
        quarantine(&h, step).await;
        if step == "flush" {
            assert!(busy_flag(&h), "a quarantined flush must keep the request of the busy search");
        }

        for _ in 0..2 {
            // A failure for good uses the try up: the next one comes an hour after it.
            h.clock.advance(59 * MINUTE_MS);
            assert_eq!(failures(&tick(&h).await), [(step, "quarantined")]);
            h.clock.advance(MINUTE_MS);
            assert_eq!(failing_tick(&h, true).await, failure(step, "bad_request"));
            assert_eq!(attempts(&h, step), (MAX_JOB_ATTEMPTS, true));
            assert_eq!(failures(&tick(&h).await), [(step, "quarantined")]);
            assert_eq!(quarantine_anomalies(&h), 1, "a failed try is no new anomaly");
        }

        // A lease that another run holds does not, and it is no success either.
        h.clock.advance(HOUR_MS);
        let now = h.clock.now_ms();
        let ids = splits(&h);
        h.meta
            .tx(|tx| {
                catalog::try_acquire_flush_lease(tx, "other-flush", 0, 1, 0, now + 1, now)?;
                catalog::try_acquire_merge_lease(tx, "other-merge", &ids, 0, now + 1, now)
            })
            .unwrap();
        let report = tick(&h).await;
        assert_eq!((failures(&report), report.deferred.contains(&step.to_owned())), (vec![], true));
        assert_eq!(attempts(&h, step), (MAX_JOB_ATTEMPTS, true));
        h.clock.advance(1);

        // Nor does a transient failure: the next tick tries again.
        for _ in 0..4 {
            assert_eq!(failing_tick(&h, false).await, failure(step, "service_unavailable"));
            assert_eq!(attempts(&h, step), (MAX_JOB_ATTEMPTS, true));
        }
        let report = tick(&h).await;
        assert!(report.failures.is_empty(), "{:?}", report.failures);
        assert_eq!(attempts(&h, step), (0, false), "a success clears everything");
        assert_eq!(quarantine_anomalies(&h), 1);
    }
}

fn edge_begin(h: &WorkerHarness, step: &str) -> JobBeginRpcResp {
    do_job_begin(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.id_gen, &h.prices, &job(step)).unwrap()
}

/// Begins the job as a queue delivery does and returns `(lease, halved)`, or `None` in quarantine.
fn edge_try(h: &WorkerHarness, step: &str) -> Option<(String, bool)> {
    match edge_begin(h, step) {
        JobBeginRpcResp::FlushHot { plan, halved, .. } => Some((plan.lease_id, halved)),
        JobBeginRpcResp::CompactSplits { plan, halved, .. } => Some((plan.lease_id, halved)),
        JobBeginRpcResp::Quarantined { attempts: MAX_JOB_ATTEMPTS, .. } => None,
        other => panic!("unexpected answer to {step}: {other:?}"),
    }
}

fn edge_abort(h: &WorkerHarness, step: &str, lease_id: String, transient: bool) {
    let req = JobCommitRpcReq::AbortLease { uid: UID.to_owned(), lease_id, job: job(step), transient };
    do_job_commit(&h.engine_cfg, &h.meta, &h.clock, req).unwrap();
}

/// Runs the job as `QueueWorker` does and commits it.
async fn edge_run(h: &WorkerHarness, step: &str) {
    let sink = MetaIntentSink(&h.meta);
    let uid = UID.to_owned();
    let commit = match edge_begin(h, step) {
        JobBeginRpcResp::FlushHot { plan, .. } => JobCommitRpcReq::FlushHot {
            uid,
            outcome: execute_flush_hot(&h.engine_cfg, UID, &plan, &h.objs, &h.codec, &h.clock, &h.id_gen, &sink)
                .await
                .unwrap(),
        },
        JobBeginRpcResp::CompactSplits { plan, .. } => JobCommitRpcReq::CompactSplits {
            uid,
            outcome: execute_compact_splits(&h.engine_cfg, UID, &plan, &h.objs, &h.codec, &h.clock, &h.id_gen, &sink)
                .await
                .unwrap(),
        },
        other => panic!("unexpected answer to {step}: {other:?}"),
    };
    assert!(do_job_commit(&h.engine_cfg, &h.meta, &h.clock, commit).unwrap().committed);
}

fn edge_plans(h: &WorkerHarness, step: &str) -> bool {
    plan(h).jobs.iter().any(|j| j.entry_tag() == job(step).entry_tag())
}

#[tokio::test]
async fn audit_15_edge_quarantine_allows_one_try_an_hour() {
    for step in ["flush", "compact"] {
        let h = with_work_for(step).await;
        for attempt in 1..MAX_JOB_ATTEMPTS {
            assert!(edge_plans(&h, step));
            let (lease_id, halved) = edge_try(&h, step).expect("not quarantined yet");
            assert_eq!(halved, attempt > 1);
            edge_abort(&h, step, lease_id, false);
        }
        assert_eq!(edge_try(&h, step), None);
        assert_eq!((attempts(&h, step), quarantine_anomalies(&h)), ((MAX_JOB_ATTEMPTS, true), 1));

        for _ in 0..2 {
            h.clock.advance(59 * MINUTE_MS);
            assert!(!edge_plans(&h, step), "{step} planned before the hour has passed");
            assert_eq!(plan(&h).next_alarm_ms, None, "the end of a quarantine is no deadline");
            assert_eq!(edge_try(&h, step), None);
            h.clock.advance(MINUTE_MS);
            assert!(edge_plans(&h, step), "{step} not planned after the hour");
            let (lease_id, halved) = edge_try(&h, step).expect("one try");
            assert!(halved);
            edge_abort(&h, step, lease_id, false);
            assert!(!edge_plans(&h, step));
            assert_eq!(edge_try(&h, step), None);
            assert_eq!(quarantine_anomalies(&h), 1, "a failed try is no new anomaly");
        }

        h.clock.advance(HOUR_MS);
        for _ in 0..4 {
            let (lease_id, _) = edge_try(&h, step).expect("a transient failure keeps the try");
            edge_abort(&h, step, lease_id, true);
            assert!(edge_plans(&h, step));
        }
        edge_run(&h, step).await;
        assert_eq!((attempts(&h, step), quarantine_anomalies(&h)), ((0, false), 1));
    }
}

// =========================================================================
// Compaction
// =========================================================================

#[tokio::test]
async fn audit_15_compaction_without_work_takes_no_permit() {
    let h = WorkerHarness::adv_none();
    add_split(&h, 901, 10).await;
    let held = h.sems.try_acquire(MemOpClass::QueueSealSlice).expect("idle pool");
    assert!(h.sems.mem_pool.available_bytes() < MemOpClass::QueueCompactSplits.permit_bytes());

    let report = tick(&h).await;
    assert!(report.failures.is_empty() && report.deferred.is_empty(), "{report:?}");
    assert!(report.compact.is_none() && !report.alert_over_22h);

    // A tombstone is work, and its age is known although the compaction is put off.
    retract_docs(&h, 901, 1, h.clock.now_ms() - 22 * HOUR_MS);
    let report = tick(&h).await;
    assert_eq!(report.deferred, ["compact"]);
    assert!(report.alert_over_22h);

    drop(held);
    let report = tick(&h).await;
    assert!(report.deferred.is_empty() && report.alert_over_22h, "{report:?}");
    assert_eq!((report.compact.unwrap().merges_run, dead_docs(&h)), (1, 0));
}

#[tokio::test]
async fn audit_15_tick_rewrites_a_split_with_many_young_tombstones() {
    let h = WorkerHarness::adv_none();
    add_split(&h, 901, 10).await;
    let before = splits(&h);
    retract_docs(&h, 901, 3, h.clock.now_ms());
    h.clock.advance(MINUTE_MS);
    let report = tick(&h).await;
    assert!(report.failures.is_empty() && !report.alert_over_22h, "{report:?}");
    assert_eq!(report.compact.expect("compaction ran").merges_run, 1);
    assert_ne!(splits(&h), before);
    assert_eq!(dead_docs(&h), 0);
}

// =========================================================================
// Deadlines
// =========================================================================

const DEADLINES: [&str; 9] = [
    "intent", "retired", "room", "lease", "dead_upto", "dead_doc", "idempotency", "join_response", "idle_flush",
];

fn add_idempotency_key(h: &WorkerHarness, expires_at: i64) {
    h.exec(
        "INSERT INTO cloud_idempotency_keys (scope, key, req_hash, resource_id, created_at, expires_at)
         VALUES ('scope', 'key', 'hash', 'resource', 0, ?1)",
        &[SqlVal::Int(expires_at)],
    );
}

/// Adds the only deadline of `kind` to an empty database and returns when it is due.
async fn add_deadline(h: &WorkerHarness, kind: &str) -> i64 {
    let now = h.clock.now_ms();
    let due = now + 10 * MINUTE_MS;
    match kind {
        "intent" => add_intent(h, "u/default/staging/open", due),
        "retired" => {
            h.meta.tx(|tx| catalog::insert_retired_object(tx, "u/default/staging/old", None, false, due)).unwrap();
        }
        "room" => h.exec(
            "INSERT INTO relay_rooms (name, created_at, updated_at, next_seq, kind, archived_at)
             VALUES ('proj-old', 0, 0, 1, 'project', ?1)",
            &[SqlVal::Int(due - ARCHIVED_PROJECT_ROOM_TTL_MS)],
        ),
        "lease" => h.meta.tx(|tx| catalog::insert_seal_lease(tx, "seal:other", 1, due)).unwrap(),
        // One of ten documents is dead: too few for a rewrite before the tombstone is old.
        "dead_upto" | "dead_doc" => {
            add_split(h, 901, 10).await;
            let retraction = if kind == "dead_doc" {
                Retraction::Doc { sid: 901, seq: 0, part: 0 }
            } else {
                Retraction::UpTo { sid: 901, seq: 0 }
            };
            let at_ms = due - h.engine_cfg.tombstone_rewrite_age_ms;
            h.meta.tx(|tx| retract_search(tx, retraction, at_ms)).unwrap();
        }
        "idempotency" => add_idempotency_key(h, due),
        "join_response" => {
            add_claimed_ticket(h, now);
            return h.meta.read(catalog::next_join_response_clear_at).unwrap().unwrap();
        }
        "idle_flush" => {
            add_docs(h, 1, 1);
            h.meta.tx(|tx| Ok(record_search_hot_activity(tx, now)?)).unwrap();
            return now + IDLE_FLUSH_HOT_MS;
        }
        other => panic!("unknown deadline {other}"),
    }
    due
}

#[tokio::test]
async fn audit_15_tick_and_plan_agree_on_every_deadline() {
    for kind in DEADLINES {
        let h = WorkerHarness::adv_none();
        assert_eq!(plan(&h).next_alarm_ms, None);
        let due = add_deadline(&h, kind).await;
        assert!(due > h.clock.now_ms());
        let planned = plan(&h);
        assert!(planned.jobs.is_empty(), "{kind}: {:?}", planned.jobs);
        assert_eq!(planned.next_alarm_ms, Some(due), "{kind}: plan");
        let report = tick(&h).await;
        assert!(report.failures.is_empty() && report.deferred.is_empty(), "{kind}: {report:?}");
        assert_eq!(report.next_alarm_ms, Some(due), "{kind}: tick");
    }
}

/// A deadline leads somewhere: when it is reached, and not before, there is work, and the tick that
/// does this work does not ask for another one within 30 seconds.
#[tokio::test]
async fn audit_15_reached_deadline_is_due_work() {
    // The end of a lease only lets another run do what the lease held back.
    for kind in DEADLINES.into_iter().filter(|&kind| kind != "lease") {
        for late_ms in [0, HOUR_MS] {
            let h = WorkerHarness::adv_none();
            let due = add_deadline(&h, kind).await;
            h.clock.set(due - 1);
            let early = plan(&h);
            assert_eq!((early.jobs.as_slice(), early.next_alarm_ms), ([].as_slice(), Some(due)), "{kind}");

            h.clock.set(due + late_ms);
            if kind == "join_response" {
                assert_eq!(stored_credentials(&h), 1);
                plan(&h);
                assert_eq!(stored_credentials(&h), 0);
                continue;
            }
            assert_eq!(plan(&h).jobs.len(), 1, "{kind}");
            let report = tick(&h).await;
            assert!(report.failures.is_empty() && report.deferred.is_empty(), "{kind}: {report:?}");
            assert!(report.next_alarm_ms.is_none_or(|t| t >= h.clock.now_ms() + 30 * SECOND_MS), "{kind}: {report:?}");
            assert!(plan(&h).jobs.is_empty(), "{kind}: {:?}", plan(&h).jobs);
        }
    }
}

#[tokio::test]
async fn audit_15_held_back_tombstone_is_no_deadline() {
    let h = WorkerHarness::adv_none();
    add_split(&h, 901, 10).await;
    let now = h.clock.now_ms();
    retract_docs(&h, 901, 1, now - 19 * HOUR_MS);
    let expires_at = now + 10 * MINUTE_MS;
    let ids = splits(&h);
    h.meta
        .tx(|tx| {
            assert!(catalog::try_acquire_merge_lease(tx, "other-merge", &ids, 0, expires_at, now)?);
            Ok(())
        })
        .unwrap();
    let report = tick(&h).await;
    assert_eq!((failures(&report), report.deferred.as_slice()), (vec![], ["compact".to_owned()].as_slice()));
    assert_eq!(dead_docs(&h), 1);
    // Only the lease itself has a deadline.
    assert_eq!(report.next_alarm_ms, Some(expires_at));
    assert_eq!(plan(&h).next_alarm_ms, Some(expires_at));
}

#[tokio::test]
async fn audit_15_leftover_work_asks_for_the_next_second() {
    // One stream more than a tick seals.
    let mut h = WorkerHarness::adv_none();
    let sids: Vec<String> = (0..9).map(|i| format!("s{i}")).collect();
    ingest(&mut h, &sids.iter().map(String::as_str).collect::<Vec<_>>()).await;
    h.clock.advance(SETTLED_MS);
    let report = tick(&h).await;
    assert_eq!((report.sealed_count, report.next_alarm_ms), (8, Some(h.clock.now_ms() + SECOND_MS)));
    let report = tick(&h).await;
    assert_eq!(report.sealed_count, 1);
    assert!(report.next_alarm_ms.unwrap() > h.clock.now_ms() + MINUTE_MS);

    // More expired intents than one sweep takes, and an expired idempotency key.
    let h = WorkerHarness::adv_none();
    let now = h.clock.now_ms();
    for i in 0..300 {
        add_intent(&h, &format!("u/default/staging/x{i}"), now);
    }
    add_idempotency_key(&h, now);
    let report = tick(&h).await;
    assert_eq!(report.next_alarm_ms, Some(now + SECOND_MS));
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM cloud_idempotency_keys", &[]), 0);
    let report = tick(&h).await;
    assert!(report.next_alarm_ms.unwrap() > now + MINUTE_MS);
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM object_intents", &[]), 0);
}

/// Compaction, repricing, the pass over the links, and reconciliation go on in the next second, too,
/// until they are done.
#[tokio::test]
async fn audit_15_every_unfinished_step_asks_for_the_next_second() {
    for step in ["compact", "reprice", "links", "reconcile"] {
        let mut h = WorkerHarness::adv_none();
        match step {
            "compact" => {
                // Two groups; a tick merges one.
                for sid in 901..909 {
                    add_split(&h, sid, 1).await;
                }
            }
            "reprice" => {
                h.engine_cfg.reprice_batch_limit = 1;
                ingest(&mut h, &["one", "two"]).await;
                h.exec("DELETE FROM search_hot", &[]);
                h.meta.tx(|tx| catalog::set_u64_setting(tx, SETTING_PRICE_GEN, 1)).unwrap();
            }
            // A tick reads 500 sessions.
            "links" => h.exec(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
                 INSERT INTO sessions (sid, id, node_id, last_at, entry_count) SELECT i, 's' || i, 'node', 0, 0 FROM n",
                &[],
            ),
            // A tick lists 2000 objects.
            _ => {
                for _ in 0..2_100 {
                    let key = staging_key(UID, &h.id_gen.next_ulid(h.clock.now_ms()));
                    h.objs.insert(key, vec![0]);
                }
            }
        }
        let now = h.clock.now_ms();
        let report = tick(&h).await;
        assert!(report.failures.is_empty() && report.deferred.is_empty(), "{step}: {report:?}");
        assert_eq!(report.next_alarm_ms, Some(now + SECOND_MS), "{step}: {report:?}");
        let mut ticks = 1;
        while tick(&h).await.next_alarm_ms.is_some_and(|t| t <= now + SECOND_MS) {
            ticks += 1;
            assert!(ticks < 10, "{step} never ends");
        }
        match step {
            "compact" => assert!(splits(&h).len() <= 2, "{:?}", splits(&h)),
            "reprice" => assert_eq!(h.query_i64("SELECT COUNT(*) FROM sessions WHERE price_gen < 1", &[]), 0),
            "links" => assert_eq!(setting(&h, SETTING_LINK_RESTORE_CURSOR), LINK_RESTORE_DONE),
            _ => assert!(setting(&h, "worker_last_reconcile_ms") > 0),
        }
    }
}

/// More streams than one tick seals are no reason for the next second when none was sealed.
#[tokio::test]
async fn audit_15_step_that_did_nothing_does_not_ask_for_the_next_second() {
    let mut h = WorkerHarness::adv_none();
    let sids: Vec<String> = (0..9).map(|i| format!("s{i}")).collect();
    ingest(&mut h, &sids.iter().map(String::as_str).collect::<Vec<_>>()).await;
    h.exec("DELETE FROM search_hot", &[]);
    h.clock.advance(SETTLED_MS);
    let now = h.clock.now_ms();

    let held = h.sems.try_acquire(MemOpClass::QueueCompactSplits).expect("idle pool");
    let report = tick(&h).await;
    assert_eq!(report.deferred, ["seal"]);
    assert!(report.next_alarm_ms.is_none_or(|t| t > now + 30 * SECOND_MS), "put off: {:?}", report.next_alarm_ms);
    drop(held);

    let report = tick_with(&h, &FaultyObjects::new(&h, Fault::Outage)).await;
    assert_eq!(report.failures.iter().filter(|f| f.step == "seal").count(), 8, "{:?}", report.failures);
    assert_eq!(report.next_alarm_ms, Some(now + 30 * SECOND_MS), "failed");

    h.clock.advance(SEAL_RETRY_MS);
    let now = h.clock.now_ms();
    let report = tick(&h).await;
    assert_eq!((report.sealed_count, report.next_alarm_ms), (8, Some(now + SECOND_MS)));
}

#[tokio::test]
async fn audit_15_overdue_entry_hides_no_later_deadline() {
    for kind in ["intent", "retired", "room", "lease", "dead_upto", "dead_doc", "idempotency"] {
        let h = WorkerHarness::adv_none();
        let now = h.clock.now_ms();
        let later = now + 10 * MINUTE_MS;
        if kind.starts_with("dead") {
            add_split(&h, 901, 20).await;
        }
        for (n, due) in [(0, now - MINUTE_MS), (1, now), (2, later), (3, later + 1)] {
            let name = format!("u/default/staging/entry{n}");
            match kind {
                "intent" => add_intent(&h, &name, due),
                "retired" => {
                    h.meta.tx(|tx| catalog::insert_retired_object(tx, &name, None, false, due)).unwrap();
                }
                "room" => h.exec(
                    "INSERT INTO relay_rooms (name, created_at, updated_at, next_seq, kind, archived_at)
                     VALUES (?1, 0, 0, 1, 'project', ?2)",
                    &[text(&name), SqlVal::Int(due - ARCHIVED_PROJECT_ROOM_TTL_MS)],
                ),
                "lease" => h.meta.tx(|tx| catalog::insert_seal_lease(tx, &name, n, due)).unwrap(),
                "idempotency" => h.exec(
                    "INSERT INTO cloud_idempotency_keys (scope, key, req_hash, resource_id, created_at, expires_at)
                     VALUES ('scope', ?1, 'hash', 'resource', 0, ?2)",
                    &[text(&name), SqlVal::Int(due)],
                ),
                _ => {
                    let seq = n as u32;
                    // Tombstones of one kind for a session replace each other, so each has its own.
                    let retraction = if kind == "dead_doc" {
                        Retraction::Doc { sid: 901, seq, part: 0 }
                    } else {
                        Retraction::UpTo { sid: 901 + seq, seq: 0 }
                    };
                    let at_ms = due - h.engine_cfg.tombstone_rewrite_age_ms;
                    h.meta.tx(|tx| retract_search(tx, retraction, at_ms)).unwrap();
                }
            }
        }
        assert_eq!(plan(&h).next_alarm_ms, Some(later), "{kind}: plan");
        if !kind.starts_with("dead") {
            // A rewrite would take the later tombstones along.
            assert_eq!(tick(&h).await.next_alarm_ms, Some(later), "{kind}: tick");
        }
    }
}
