//! `POST /api/node/ingest/batch` leaves new documents in `search_hot` instead of writing one index
//! split per batch: the maintenance tick flushes at `flush_hot_bytes` or after `IDLE_FLUSH_HOT_MS`
//! without writes, and only a busy search queues a forced `FlushHot`.

mod common;

use common::{WorkerHarness, body_str, json_body, session_hdr, user_msg};
use pika_backend::handlers::{
    DispatchEffects, HandlerContext, HttpRequest, handle_http_request_with_ctx,
};
use pika_backend::jobs::JobMessage;
use pika_backend::maintenance::{IDLE_FLUSH_HOT_MS, SETTING_LAST_HOT_WRITE_MS};
use pika_core::catalog::get_u64_setting;
use pika_core::traits::{Clock, Meta};
use serde_json::json;

const TS: &str = "2026-06-01T10:00:00Z";
const WORDS: [&str; 3] = ["quokkaone", "quokkatwo", "quokkathree"];

/// Ingests one new session through the native route and returns every dispatch effect, including
/// the alarm hint that `WorkerHarness::call` drops.
async fn ingest(h: &WorkerHarness, auth: &str, sid: &str, text: &str) -> DispatchEffects {
    let body = json!({ "streams": [{
        "key": format!("session:{sid}"), "kind": "session", "offset": 0,
        "lines": [session_hdr(sid, TS, "/work/proj"), user_msg("m1", TS, text)],
    }]});
    let req = HttpRequest {
        method: "POST".to_owned(),
        rel_path: "/api/node/ingest/batch".to_owned(),
        query: String::new(),
        headers: vec![("authorization".to_owned(), auth.to_owned())],
        body: serde_json::to_vec(&body).unwrap(),
        url_scheme: "https".to_owned(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (resp, effects) = handle_http_request_with_ctx(
        &h.worker_cfg, &h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems,
        &h.prices, &h.ws, None, &HandlerContext::default(), "default", &req,
    )
    .await;
    assert_eq!(resp.status, 200, "ingest {sid}: {}", body_str(&resp));
    effects
}

async fn setup() -> (WorkerHarness, String) {
    let mut h = WorkerHarness::none_auth();
    let (_, token) = h.create_node("flush-dev", true, None).await;
    h.queued.clear();
    (h, format!("Bearer {token}"))
}

/// Ingests one small session per entry of [`WORDS`], one second apart, and runs every job the
/// route queued, as the native job loop does.
async fn ingest_small_sessions(h: &mut WorkerHarness, auth: &str) {
    for (i, word) in WORDS.iter().enumerate() {
        h.clock.advance(1_000);
        let now = h.clock.now_ms();
        let effects = ingest(h, auth, &format!("small-{i}"), &format!("note about {word}")).await;
        assert!(
            !has_flush_job(&effects.queued_jobs),
            "ingest below flush_hot_bytes queued {:?}",
            effects.queued_jobs
        );
        assert_eq!(effects.schedule_alarm_ms, Some(now + IDLE_FLUSH_HOT_MS));
        assert_eq!(
            h.meta.read(|r| get_u64_setting(r, SETTING_LAST_HOT_WRITE_MS)).unwrap(),
            Some(u64::try_from(now).unwrap())
        );
        h.queued.extend(effects.queued_jobs);
        h.drain_immediate_jobs().await;
    }
}

fn has_flush_job(jobs: &[(JobMessage, Option<u64>)]) -> bool {
    jobs.iter().any(|(j, _)| matches!(j, JobMessage::FlushHot { .. }))
}

fn segments(h: &WorkerHarness) -> i64 {
    h.query_i64("SELECT COUNT(*) FROM index_segments", &[])
}

fn hot_rows(h: &WorkerHarness) -> i64 {
    h.query_i64("SELECT COUNT(*) FROM search_hot", &[])
}

async fn assert_found(h: &mut WorkerHarness, word: &str, sid: &str) {
    let resp = h.get(&format!("/api/v1/search?q={word}")).await;
    assert_eq!(resp.status, 200, "search {word}: {}", body_str(&resp));
    let body = json_body(&resp);
    let sids: Vec<&str> =
        body["items"].as_array().unwrap().iter().map(|i| i["sessionId"].as_str().unwrap()).collect();
    assert_eq!(sids, vec![sid], "search {word}: {body}");
}

async fn assert_small_sessions_found(h: &mut WorkerHarness) {
    for (i, word) in WORDS.iter().enumerate() {
        assert_found(h, word, &format!("small-{i}")).await;
    }
}

#[tokio::test]
async fn audit_05_small_ingests_write_no_split_and_are_searchable() {
    let (mut h, auth) = setup().await;
    ingest_small_sessions(&mut h, &auth).await;

    assert_eq!(segments(&h), 0);
    assert!(hot_rows(&h) >= 3);
    assert_small_sessions_found(&mut h).await;
    assert!(h.queued.is_empty(), "search below the scan budget queued {:?}", h.queued);
}

#[tokio::test]
async fn audit_05_idle_maintenance_tick_flushes_once() {
    let (mut h, auth) = setup().await;
    ingest_small_sessions(&mut h, &auth).await;

    h.clock.advance(IDLE_FLUSH_HOT_MS - 1);
    h.run_alarm("default").await;
    assert_eq!(segments(&h), 0, "tick before the idle time must not flush");

    h.clock.advance(1);
    h.run_alarm("default").await;
    assert_eq!((segments(&h), hot_rows(&h)), (1, 0));
    assert_small_sessions_found(&mut h).await;

    h.clock.advance(IDLE_FLUSH_HOT_MS);
    h.run_alarm("default").await;
    assert_eq!(segments(&h), 1, "tick without new documents must not write a split");
}

#[tokio::test]
async fn audit_05_maintenance_tick_flushes_at_byte_limit_without_idle_time() {
    let (mut h, auth) = setup().await;
    h.engine_cfg.flush_hot_bytes = 4_096;
    ingest_small_sessions(&mut h, &auth).await;
    h.run_alarm("default").await;
    assert_eq!(segments(&h), 0, "tick below flush_hot_bytes must not flush");

    let text = format!("quokkabulk {}", "filler words ".repeat(400));
    let effects = ingest(&h, &auth, "bulk", &text).await;
    assert!(!has_flush_job(&effects.queued_jobs));
    h.run_alarm("default").await;
    assert_eq!(segments(&h), 1);
    assert_small_sessions_found(&mut h).await;
    assert_found(&mut h, "quokkabulk", "bulk").await;
}

#[tokio::test]
async fn audit_05_busy_search_still_queues_forced_flush() {
    let (mut h, auth) = setup().await;
    ingest_small_sessions(&mut h, &auth).await;

    let scan_budget = std::mem::replace(&mut h.engine_cfg.hot_scan_budget_bytes, 1);
    let busy = h.get(&format!("/api/v1/search?q={}", WORDS[0])).await;
    assert_eq!(busy.status, 503);
    assert_eq!(json_body(&busy)["error"], "search_busy");
    assert!(
        matches!(h.queued.as_slice(), [(JobMessage::FlushHot { force_all: true, .. }, None)]),
        "busy search queued {:?}",
        h.queued
    );

    h.engine_cfg.hot_scan_budget_bytes = scan_budget;
    h.drain_immediate_jobs().await;
    assert_eq!((segments(&h), hot_rows(&h)), (1, 0));
    assert_small_sessions_found(&mut h).await;
}
