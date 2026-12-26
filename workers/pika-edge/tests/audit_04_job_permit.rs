//! `run_job` admission order: the memory permit is acquired before the durable attempt begins, so
//! pool contention never burns an attempt, while failures under a held permit still count toward
//! the 3-strike quarantine.

mod common;

use common::WorkerHarness;
use pika_backend::jobs::{
    JobMessage, JobRunOutcome, MAX_JOB_ATTEMPTS, SETTING_FLUSH_HOT_ATTEMPTS,
    SETTING_FLUSH_HOT_QUARANTINED_AT, run_job,
};
use pika_core::catalog;
use pika_core::mem_cap::{MemOpClass, MemPermit};
use pika_core::seal::SealOutcome;
use pika_core::traits::{Meta, SqlVal};
use pika_core::{CoreError, CoreResult};

/// Durable `(attempts, quarantined)` state of a job target.
type AttemptState = (i64, bool);

async fn harness_with_session(sid: &str) -> (WorkerHarness, i64) {
    let mut h = WorkerHarness::adv_none();
    let (_nid, pkn) = h.create_node("permit-node", true, None).await;
    let resp = h
        .ingest_simple(&format!("Bearer {pkn}"), sid, "/work/permit", "2026-06-01T00:00:00Z", "permit order probe", None)
        .await;
    assert_eq!(resp.status, 200);
    let stream_id = h.query_i64(
        "SELECT id FROM streams WHERE key = ?1",
        &[SqlVal::Text(format!("session:{sid}"))],
    );
    (h, stream_id)
}

fn seal_job(stream_id: i64) -> JobMessage {
    JobMessage::Seal { uid: "default".into(), stream_id, req_id: None }
}

fn flush_job() -> JobMessage {
    JobMessage::FlushHot { uid: "default".into(), force_all: true, req_id: None }
}

async fn try_run(h: &WorkerHarness, job: &JobMessage) -> CoreResult<JobRunOutcome> {
    run_job(&h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, job).await
}

fn seal_state(h: &WorkerHarness, stream_id: i64) -> AttemptState {
    let head = h.meta.read(|r| catalog::get_stream_by_id(r, stream_id)).unwrap().expect("stream row");
    (head.attempt_count, head.quarantined_at.is_some())
}

fn flush_state(h: &WorkerHarness) -> AttemptState {
    h.meta
        .read(|r| {
            let attempts = catalog::get_u64_setting(r, SETTING_FLUSH_HOT_ATTEMPTS)?.unwrap_or(0);
            let quarantined_at = catalog::get_u64_setting(r, SETTING_FLUSH_HOT_QUARANTINED_AT)?.unwrap_or(0);
            Ok((attempts as i64, quarantined_at > 0))
        })
        .unwrap()
}

fn quarantine_anomalies(h: &WorkerHarness) -> i64 {
    h.query_i64("SELECT COUNT(*) FROM telemetry_anomalies WHERE kind = 'job_quarantined'", &[])
}

/// Holds the permit of a concurrent compaction, which leaves too little of the pool for a seal or
/// a flush.
fn occupy_pool(h: &WorkerHarness) -> MemPermit {
    let held = h.sems.try_acquire(MemOpClass::QueueCompactSplits).expect("idle pool");
    assert!(h.sems.mem_pool.available_bytes() < MemOpClass::QueueSealSlice.permit_bytes());
    assert!(h.sems.mem_pool.available_bytes() < MemOpClass::QueueFlushHot.permit_bytes());
    held
}

async fn assert_busy(h: &WorkerHarness, job: &JobMessage) {
    match try_run(h, job).await {
        Err(err @ CoreError::MemPoolBusy(_)) => assert_eq!(err.http_status(), 503),
        other => panic!("expected MemPoolBusy, got {other:?}"),
    }
}

/// Runs `job` against an object store whose next `put` fails for good, after the permit was granted.
async fn assert_put_failure(h: &WorkerHarness, job: &JobMessage) {
    {
        let mut objs = h.objs.state.lock().unwrap();
        objs.fail_next_put = true;
        objs.fail_put_for_good = true;
    }
    let err = try_run(h, job).await.expect_err("injected put failure must fail the job");
    assert!(!matches!(err, CoreError::MemPoolBusy(_)), "unexpected busy error: {err}");
    assert!(!h.objs.state.lock().unwrap().fail_next_put, "job failed before reaching the object store: {err}");
}

#[tokio::test]
async fn audit_04_busy_pool_does_not_count_seal_attempts() {
    let (h, stream_id) = harness_with_session("sess-permit-seal").await;
    let job = seal_job(stream_id);
    let idle_bytes = h.sems.mem_pool.available_bytes();

    let held = occupy_pool(&h);
    for run in 0..=MAX_JOB_ATTEMPTS {
        assert_busy(&h, &job).await;
        assert_eq!(seal_state(&h, stream_id), (0, false), "busy run #{run} changed the durable attempt state");
    }
    assert_eq!(quarantine_anomalies(&h), 0);

    drop(held);
    let out = try_run(&h, &job).await.expect("seal with a free pool");
    assert!(matches!(out, JobRunOutcome::Seal(SealOutcome::Sealed { .. })), "unexpected outcome: {out:?}");
    assert_eq!(seal_state(&h, stream_id), (0, false));
    assert_eq!(h.sems.mem_pool.available_bytes(), idle_bytes, "job permit must be released");
}

#[tokio::test]
async fn audit_04_busy_pool_does_not_count_flush_hot_attempts() {
    let (h, _stream_id) = harness_with_session("sess-permit-flush").await;
    let job = flush_job();
    let idle_bytes = h.sems.mem_pool.available_bytes();

    let held = occupy_pool(&h);
    for run in 0..=MAX_JOB_ATTEMPTS {
        assert_busy(&h, &job).await;
        assert_eq!(flush_state(&h), (0, false), "busy run #{run} changed the durable attempt state");
    }
    assert_eq!(quarantine_anomalies(&h), 0);

    drop(held);
    let out = try_run(&h, &job).await.expect("flush with a free pool");
    assert!(matches!(out, JobRunOutcome::FlushHot { flushed: true, .. }), "unexpected outcome: {out:?}");
    assert_eq!(flush_state(&h), (0, false));
    assert_eq!(h.sems.mem_pool.available_bytes(), idle_bytes, "job permit must be released");
}

/// A busy pool between real failures neither adds nor clears a strike.
#[tokio::test]
async fn audit_04_failures_after_permit_still_quarantine_on_third_strike() {
    let (h, stream_id) = harness_with_session("sess-permit-fail").await;
    let idle_bytes = h.sems.mem_pool.available_bytes();

    let seal = seal_job(stream_id);
    for strike in 1..MAX_JOB_ATTEMPTS {
        assert_put_failure(&h, &seal).await;
        assert_eq!(seal_state(&h, stream_id), (strike, false));
        let held = occupy_pool(&h);
        assert_busy(&h, &seal).await;
        assert_eq!(seal_state(&h, stream_id), (strike, false));
        drop(held);
    }
    let out = try_run(&h, &seal).await.expect("quarantine is an outcome, not an error");
    assert!(
        matches!(out, JobRunOutcome::Quarantined { attempts: MAX_JOB_ATTEMPTS, .. }),
        "unexpected outcome: {out:?}"
    );
    assert_eq!(seal_state(&h, stream_id), (MAX_JOB_ATTEMPTS, true));
    assert_eq!(quarantine_anomalies(&h), 1);

    let flush = flush_job();
    for strike in 1..MAX_JOB_ATTEMPTS {
        assert_put_failure(&h, &flush).await;
        assert_eq!(flush_state(&h), (strike, false));
    }
    let out = try_run(&h, &flush).await.expect("quarantine is an outcome, not an error");
    assert!(
        matches!(out, JobRunOutcome::Quarantined { attempts: MAX_JOB_ATTEMPTS, .. }),
        "unexpected outcome: {out:?}"
    );
    assert_eq!(flush_state(&h), (MAX_JOB_ATTEMPTS, true));
    assert_eq!(h.sems.mem_pool.available_bytes(), idle_bytes, "job permits must be released");
}
