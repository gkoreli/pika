//! Anonymous page views: views are counted, one visitor counts once a day without storing the
//! raw IP, the daily key rotates at UTC midnight, old days are deleted, and limits are enforced.

mod common;

use std::collections::BTreeSet;

use common::{WorkerHarness, body_str, json_body};
use pika_backend::handlers::HttpResponse;
use pika_core::catalog;
use pika_core::traits::{Clock, Meta, SqlVal};
use pika_core::util::{format_iso_ms, hmac_sha256, parse_iso_ms};
use serde_json::{Value, json};

const PATH: &str = "/api/public/visitor-view";
const DAY_MS: i64 = 86_400_000;
const MINUTE_MS: i64 = 60_000;
const NOON: &str = "2026-06-10T12:00:00Z";
const ADDR: &str = "203.0.113.77";
const PUBLISHED: &str = "shown-project";

fn harness() -> WorkerHarness {
    let h = WorkerHarness::none_auth();
    h.clock.set(parse_iso_ms(NOON).unwrap());
    h.meta
        .tx(|tx| catalog::set_published_projects(tx, &BTreeSet::from([PUBLISHED.to_owned()])))
        .unwrap();
    h
}

fn gallery() -> Value {
    json!({ "page": "gallery" })
}

async fn view_with(
    h: &mut WorkerHarness,
    addr: Option<&str>,
    mut headers: Vec<(&str, &str)>,
    body: Value,
) -> HttpResponse {
    headers.extend(addr.map(|a| ("cf-connecting-ip", a)));
    h.post_json(PATH, headers, body).await
}

async fn view(h: &mut WorkerHarness, addr: &str) -> u16 {
    view_with(h, Some(addr), vec![], gallery()).await.status
}

fn day(h: &WorkerHarness, offset: i64) -> String {
    format_iso_ms(h.clock.now_ms() + offset * DAY_MS)[..10].to_owned()
}

fn views_of(h: &WorkerHarness, day: &str) -> Vec<(String, String, Vec<u8>, i64)> {
    h.meta
        .read(|r| {
            r.query(
                "SELECT country, project, visitor, views FROM visitor_views WHERE day = ?1",
                &[SqlVal::Text(day.to_owned())],
            )?
            .iter()
            .map(|row| {
                let SqlVal::Blob(visitor) = &row.0[2] else { panic!("{row:?}") };
                Ok((
                    row.get_str(0)?.to_owned(),
                    row.get_str(1)?.to_owned(),
                    visitor.clone(),
                    row.get_i64(3)?,
                ))
            })
            .collect()
        })
        .unwrap()
}

fn stored_keys(h: &WorkerHarness) -> Vec<(String, Vec<u8>)> {
    h.meta
        .read(|r| {
            r.query("SELECT value FROM settings WHERE key LIKE '%visitor%'", &[])?
                .iter()
                .map(|row| {
                    let SqlVal::Blob(value) = &row.0[0] else { panic!("{row:?}") };
                    let (d, rest) = value.split_at(10);
                    Ok((String::from_utf8(d.to_vec())?, rest[..32].to_vec()))
                })
                .collect()
        })
        .unwrap()
}

#[tokio::test]
async fn audit_20_views_are_counted_and_one_address_is_one_daily_visitor() {
    let mut h = harness();
    for agent in ["agent-one/1", "agent-two/2"] {
        let resp = view_with(&mut h, Some(ADDR), vec![("user-agent", agent)], gallery()).await;
        assert_eq!(resp.status, 204);
    }
    assert_eq!(view(&mut h, "::ffff:203.0.113.77").await, 204);
    assert_eq!(
        view_with(&mut h, Some("198.51.100.1"), vec![("cf-ipcountry", "US")], json!({ "page": "gallery", "project": PUBLISHED }))
            .await
            .status,
        204
    );
    // Unpublished projects and tailnet views are accepted without storing rows.
    assert_eq!(
        view_with(&mut h, Some(ADDR), vec![], json!({ "page": "gallery", "project": "private" }))
            .await
            .status,
        204
    );
    assert_eq!(view(&mut h, "100.64.0.1").await, 204);

    let rows = views_of(&h, &day(&h, 0));
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|(_, _, v, _)| !v.windows(ADDR.len()).any(|w| w == ADDR.as_bytes())));
    let report = json_body(&h.get("/api/v1/visitor-origins").await);
    assert_eq!((&report["views"], &report["dailyVisitors"]), (&json!(4), &json!(2)));
}

#[tokio::test]
async fn audit_20_daily_key_rotates_at_utc_midnight() {
    let mut h = harness();
    h.clock.set(parse_iso_ms("2026-06-10T23:59:59.999Z").unwrap());
    assert_eq!(view(&mut h, ADDR).await, 204);
    let before_key = stored_keys(&h).remove(0);
    let before_visitor = views_of(&h, "2026-06-10").remove(0).2;
    assert_eq!(before_visitor, hmac_sha256(&before_key.1, ADDR.as_bytes()));

    h.clock.advance(1);
    assert_eq!(view(&mut h, ADDR).await, 204);
    let after_key = stored_keys(&h).remove(0);
    let after_visitor = views_of(&h, "2026-06-11").remove(0).2;
    assert_eq!((before_key.0.as_str(), after_key.0.as_str()), ("2026-06-10", "2026-06-11"));
    assert_ne!(before_key.1, after_key.1);
    assert_ne!(before_visitor, after_visitor);
}

#[tokio::test]
async fn audit_20_maintenance_deletes_old_days_keys_and_expired_counters() {
    let mut h = harness();
    assert_eq!(view(&mut h, ADDR).await, 204);
    for offset in [-30, -29, -400] {
        h.exec(
            "INSERT INTO visitor_views (day, country, project, visitor, views) VALUES (?1, '', '', x'01', 1)",
            &[SqlVal::Text(day(&h, offset))],
        );
    }

    h.run_alarm("default").await;
    let days = |h: &WorkerHarness| -> Vec<String> {
        h.meta
            .read(|r| {
                r.query("SELECT DISTINCT day FROM visitor_views ORDER BY day", &[])?
                    .iter()
                    .map(|row| Ok(row.get_str(0)?.to_owned()))
                    .collect()
            })
            .unwrap()
    };
    assert_eq!(days(&h), [day(&h, -29), day(&h, 0)]);
    assert_eq!(stored_keys(&h).len(), 1);

    h.clock.advance(MINUTE_MS);
    h.run_alarm("default").await;
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM rate_limits", &[]), 0);

    h.clock.advance(DAY_MS);
    h.run_alarm("default").await;
    assert!(stored_keys(&h).is_empty());
}

#[tokio::test]
async fn audit_20_rate_and_daily_row_limits_are_enforced() {
    let mut h = harness();
    for _ in 0..60 {
        assert_eq!(view(&mut h, ADDR).await, 204);
    }
    let refused = view_with(&mut h, Some(ADDR), vec![], gallery()).await;
    assert_eq!(refused.status, 429, "{}", body_str(&refused));
    assert_eq!(json_body(&refused)["error"], "rate_limited");
    assert!(refused.header("retry-after").is_some());

    // Another client still succeeds; advancing past the minute resets the window.
    assert_eq!(view(&mut h, "203.0.113.78").await, 204);
    h.clock.advance(MINUTE_MS);
    assert_eq!(view(&mut h, ADDR).await, 204);

    // Concurrent write cap (4 permits).
    let writes = h.sems.visitor_writes.clone();
    let held: Vec<_> = std::iter::from_fn(|| writes.try_acquire()).collect();
    assert_eq!(held.len(), 4);
    assert_eq!(view(&mut h, ADDR).await, 429);
    drop(held);

    // Daily row cap (20,000 rows -> overflow bucket).
    let mut h = harness();
    let today = day(&h, 0);
    h.exec(
        "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < 19999)
         INSERT INTO visitor_views (day, country, project, visitor, views)
         SELECT ?1, 'US', '', CAST(printf('%032d', n) AS BLOB), 1 FROM i",
        &[SqlVal::Text(today.clone())],
    );
    assert_eq!(view(&mut h, "198.51.100.1").await, 204);
    assert_eq!(view(&mut h, "198.51.100.2").await, 204);
    assert_eq!(
        h.query_i64("SELECT COUNT(*) FROM visitor_views WHERE day = ?1", &[SqlVal::Text(today.clone())]),
        20_000
    );
    let bucket = views_of(&h, &today)
        .into_iter()
        .find(|(c, p, v, _)| c.is_empty() && p.is_empty() && v.is_empty())
        .map(|row| row.3);
    assert_eq!(bucket, Some(2));
}
