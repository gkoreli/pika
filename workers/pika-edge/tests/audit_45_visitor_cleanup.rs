//! Maintenance alarms for page views: a view schedules midnight cleanup for its daily key and
//! 30-day expiry for its rows, and overdue rows schedule immediate cleanup.

mod common;

use common::WorkerHarness;
use pika_backend::handlers::{HandlerContext, HttpRequest, handle_http_request_with_ctx};
use pika_backend::maintenance::plan_alarm_jobs;
use pika_core::catalog;
use pika_core::traits::Meta;
use pika_core::util::{format_iso_ms, parse_iso_ms};
use serde_json::json;

const UID: &str = "default";
const ADDR: &str = "203.0.113.77";

fn ms(iso: &str) -> i64 {
    parse_iso_ms(iso).unwrap()
}

fn harness(now: &str) -> WorkerHarness {
    let h = WorkerHarness::none_auth();
    h.clock.set(ms(now));
    h
}

async fn view(h: &WorkerHarness) -> Option<String> {
    let req = HttpRequest {
        method: "POST".to_owned(),
        rel_path: "/api/public/visitor-view".to_owned(),
        query: String::new(),
        headers: vec![
            ("cf-connecting-ip".to_owned(), ADDR.to_owned()),
            ("content-type".to_owned(), "application/json".to_owned()),
        ],
        body: json!({ "page": "gallery" }).to_string().into_bytes(),
        url_scheme: "https".to_owned(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (resp, effects) = handle_http_request_with_ctx(
        &h.worker_cfg, &h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems,
        &h.prices, &h.ws, None, &HandlerContext::default(), UID, &req,
    )
    .await;
    assert_eq!(resp.status, 204);
    effects.schedule_alarm_ms.map(format_iso_ms)
}

fn alarm(h: &WorkerHarness, now: i64) -> Option<String> {
    h.clock.set(now);
    plan_alarm_jobs(&h.engine_cfg, &h.meta, now, UID)
        .unwrap()
        .next_alarm_ms
        .map(format_iso_ms)
}

fn key_day(h: &WorkerHarness) -> Option<String> {
    h.meta.read(|r| Ok(catalog::get_visitor_day(r)?.map(|d| d.day))).unwrap()
}

fn row_days(h: &WorkerHarness) -> Vec<String> {
    h.meta
        .read(|r| {
            r.query("SELECT DISTINCT day FROM visitor_views ORDER BY day", &[])?
                .iter()
                .map(|row| Ok(row.get_str(0)?.to_owned()))
                .collect()
        })
        .unwrap()
}

#[tokio::test]
async fn audit_45_alarms_delete_daily_key_at_midnight_and_rows_after_30_days() {
    let h = harness("2026-06-01T12:00:00Z");
    assert_eq!(view(&h).await.as_deref(), Some("2026-06-02T00:00:00.000Z"));
    assert_eq!(key_day(&h).as_deref(), Some("2026-06-01"));

    assert_eq!(alarm(&h, ms("2026-06-02T00:00:00.000Z")).as_deref(), Some("2026-07-01T00:00:00.000Z"));
    assert_eq!(key_day(&h), None);
    assert_eq!(row_days(&h), ["2026-06-01"]);

    assert_eq!(alarm(&h, ms("2026-07-01T00:00:00.000Z")), None);
    assert!(row_days(&h).is_empty());
}

#[tokio::test]
async fn audit_45_overdue_rows_schedule_immediate_cleanup() {
    let h = harness("2026-06-15T12:00:00.123Z");
    h.exec(
        "INSERT INTO visitor_views (day, country, project, visitor, views) VALUES ('2026-05-01', '', '', x'', 1)",
        &[],
    );
    assert_eq!(view(&h).await.as_deref(), Some("2026-06-15T12:00:00.123Z"));
    assert_eq!(alarm(&h, ms("2026-06-15T12:00:00.123Z")).as_deref(), Some("2026-06-16T00:00:00.000Z"));
    assert_eq!(row_days(&h), ["2026-06-15"]);
}
