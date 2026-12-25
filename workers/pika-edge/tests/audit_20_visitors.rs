//! Anonymous page views: what is stored about a visitor, the limits per client, in total, and at a
//! time, the row limit per day, and the retention.

mod common;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::net::IpAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Barrier, Mutex};

use common::{SqliteTestMeta, WorkerHarness, body_str, json_body};
use pika_backend::client_addr::{VisitorSource, limiter_key};
use pika_backend::handlers::{
    HandlerContext, HttpRequest, HttpResponse, handle_http_request_with_ctx,
};
use pika_core::catalog;
use pika_core::traits::{Clock, IdGen, Meta, MetaRead, MetaTx, SqlRow, SqlVal};
use pika_core::util::{
    base64url_encode, format_iso_ms, hmac_sha256, local_project_key, parse_iso_ms, sha256_hex,
};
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

fn project(name: &str) -> Value {
    json!({ "page": "gallery", "project": name })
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

fn assert_refused(resp: &HttpResponse, retry_after: &str) {
    assert_eq!(resp.status, 429, "{}", body_str(resp));
    assert_eq!(json_body(resp)["error"], "rate_limited");
    assert_eq!(resp.header("retry-after"), Some(retry_after));
    assert_eq!(resp.header("cache-control"), Some("no-store"));
}

fn today(h: &WorkerHarness) -> String {
    day(h, 0)
}

fn day(h: &WorkerHarness, offset: i64) -> String {
    format_iso_ms(h.clock.now_ms() + offset * DAY_MS)[..10].to_owned()
}

/// Every row of every table.
fn dump(h: &WorkerHarness) -> BTreeMap<String, Vec<SqlRow>> {
    h.meta
        .read(|r| {
            r.query("SELECT name FROM sqlite_master WHERE type = 'table'", &[])?
                .iter()
                .map(|t| {
                    let name = t.get_str(0)?.to_owned();
                    let rows = r.query(&format!("SELECT * FROM \"{name}\""), &[])?;
                    Ok((name, rows))
                })
                .collect()
        })
        .unwrap()
}

/// The stored bytes of every column of every table.
fn stored_bytes(h: &WorkerHarness) -> Vec<(String, Vec<u8>)> {
    dump(h)
        .into_iter()
        .flat_map(|(table, rows)| {
            rows.into_iter().flat_map(|row| row.0).map(move |val| {
                let bytes = match val {
                    SqlVal::Null => Vec::new(),
                    SqlVal::Int(i) => i.to_string().into_bytes(),
                    SqlVal::Real(f) => f.to_string().into_bytes(),
                    SqlVal::Text(s) => s.into_bytes(),
                    SqlVal::Blob(b) => b,
                };
                (table.clone(), bytes)
            })
        })
        .collect()
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|part| part == needle)
}

/// `(country, project, visitor, views)` of a day.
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

fn only_visitor(h: &WorkerHarness) -> Vec<u8> {
    let rows = views_of(h, &today(h));
    assert_eq!(rows.len(), 1, "{rows:?}");
    rows[0].2.clone()
}

/// The stored day and key.
fn stored_keys(h: &WorkerHarness) -> Vec<(String, Vec<u8>)> {
    h.meta
        .read(|r| {
            r.query("SELECT value FROM settings WHERE key LIKE '%visitor%'", &[])?
                .iter()
                .map(|row| {
                    let SqlVal::Blob(value) = &row.0[0] else { panic!("{row:?}") };
                    let (day, rest) = value.split_at(10);
                    Ok((String::from_utf8(day.to_vec())?, rest[..32].to_vec()))
                })
                .collect()
        })
        .unwrap()
}

fn count_rows(h: &WorkerHarness) -> i64 {
    h.query_i64("SELECT COUNT(*) FROM visitor_views WHERE day = ?1", &[SqlVal::Text(today(h))])
}

/// Inserts `n` groups for today directly, as an earlier build could have left them.
fn fill_day(h: &WorkerHarness, n: i64) {
    h.exec(
        "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?2)
         INSERT INTO visitor_views (day, country, project, visitor, views)
         SELECT ?1, 'US', '', CAST(printf('%032d', n) AS BLOB), 1 FROM i",
        &[SqlVal::Text(today(h)), SqlVal::Int(n)],
    );
    assert_eq!(count_rows(h), n);
}

fn bucket_views(h: &WorkerHarness) -> Option<i64> {
    views_of(h, &today(h))
        .into_iter()
        .find(|(country, project, visitor, _)| {
            country.is_empty() && project.is_empty() && visitor.is_empty()
        })
        .map(|row| row.3)
}

fn counters(h: &WorkerHarness) -> Vec<(String, i64)> {
    h.meta
        .read(|r| {
            r.query("SELECT key, count FROM rate_limits ORDER BY key", &[])?
                .iter()
                .map(|row| Ok((row.get_str(0)?.to_owned(), row.get_i64(1)?)))
                .collect()
        })
        .unwrap()
}

fn total(h: &WorkerHarness) -> i64 {
    h.query_i64("SELECT count FROM rate_limits WHERE key = 'visitor:total'", &[])
}

// ---------------------------------------------------------------------------------------------
// What is stored
// ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn audit_20_one_address_is_one_visitor_whatever_its_user_agent() {
    let mut h = harness();
    for agent in ["agent-one/1", "agent-two/2", "agent-three/3"] {
        let resp = view_with(&mut h, Some(ADDR), vec![("user-agent", agent)], gallery()).await;
        assert_eq!(resp.status, 204);
    }
    // The IPv4-mapped form is the same address.
    assert_eq!(view(&mut h, "::ffff:203.0.113.77").await, 204);

    let rows = views_of(&h, &today(&h));
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0].3, 4);
    for (table, bytes) in stored_bytes(&h) {
        assert!(!contains(&bytes, b"agent-"), "{table}");
    }
    let report = json_body(&h.get("/api/v1/visitor-origins").await);
    assert_eq!((&report["views"], &report["dailyVisitors"]), (&json!(4), &json!(1)));
}

#[tokio::test]
async fn audit_20_the_stored_visitor_is_a_keyed_digest_that_changes_daily() {
    let mut h = harness();
    let mut seen = Vec::new();
    for _ in 0..2 {
        assert_eq!(view(&mut h, ADDR).await, 204);
        let visitor = only_visitor(&h);
        assert_eq!(visitor.len(), 32);

        let day = today(&h);
        for seed in [ADDR.to_owned(), format!("{day}:{ADDR}"), format!("{day}:{ADDR}:"), format!("{day}{ADDR}")] {
            let hex = sha256_hex(seed.as_bytes());
            let digest = hex::decode(&hex).unwrap();
            for unkeyed in [hex.as_bytes(), digest.as_slice()] {
                assert!(!visitor.starts_with(&unkeyed[..16]), "{seed}");
            }
        }
        let keys = stored_keys(&h);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].0, day);
        assert_eq!(visitor, hmac_sha256(&keys[0].1, ADDR.as_bytes()));

        seen.push((keys[0].1.clone(), visitor));
        h.clock.advance(DAY_MS);
    }
    assert_ne!(seen[0].0, seen[1].0, "the key must be replaced");
    assert_ne!(seen[0].1, seen[1].1, "the digest must change");
    for (table, bytes) in stored_bytes(&h) {
        assert!(!contains(&bytes, &seen[0].0), "the first day's key is still in {table}");
    }
}

#[tokio::test]
async fn audit_20_the_key_changes_at_utc_midnight() {
    let mut h = harness();
    h.clock.set(parse_iso_ms("2026-06-10T23:59:59.999Z").unwrap());
    assert_eq!(view(&mut h, ADDR).await, 204);
    let before = stored_keys(&h);
    h.clock.advance(1);
    assert_eq!(view(&mut h, ADDR).await, 204);
    let after = stored_keys(&h);
    assert_eq!((before.len(), after.len()), (1, 1));
    assert_eq!((before[0].0.as_str(), after[0].0.as_str()), ("2026-06-10", "2026-06-11"));
    assert_ne!(before[0].1, after[0].1);
}

#[tokio::test]
async fn audit_20_no_table_contains_the_address_in_any_form() {
    const V6: &str = "2001:db8:12:34::ab";
    let mut h = harness();
    for addr in [ADDR, V6] {
        for body in [gallery(), project(PUBLISHED), project("missing")] {
            assert_eq!(view_with(&mut h, Some(addr), vec![], body).await.status, 204);
        }
    }

    let day = today(&h);
    let mut needles: Vec<Vec<u8>> = [
        "203.0.113",
        "2001:db8:12:34",
        "2001:0db8:0012:0034",
        "cb00:714d",
        "3405803853",
    ]
    .map(|s| s.as_bytes().to_vec())
    .into();
    let octets = [
        ADDR.parse::<std::net::Ipv4Addr>().unwrap().octets().to_vec(),
        V6.parse::<std::net::Ipv6Addr>().unwrap().octets()[..8].to_vec(),
    ];
    for raw in octets {
        needles.push(hex::encode(&raw).into_bytes());
        needles.push(hex::encode_upper(&raw).into_bytes());
        needles.push(raw);
    }
    for text in [ADDR, V6, "2001:db8:12:34::/64"] {
        for seed in [text.to_owned(), format!("{day}:{text}"), format!("{day}:{text}:")] {
            let hex = sha256_hex(seed.as_bytes());
            let digest = hex::decode(&hex).unwrap();
            needles.push(base64url_encode(&digest).as_bytes()[..16].to_vec());
            needles.push(hex.as_bytes()[..16].to_vec());
            needles.push(digest[..16].to_vec());
        }
    }
    let stored = stored_bytes(&h);
    assert!(stored.iter().any(|(table, _)| table == "visitor_views"));
    assert!(stored.iter().any(|(table, _)| table == "rate_limits"));
    for (table, bytes) in &stored {
        for needle in &needles {
            assert!(!contains(bytes, needle), "{table} contains {needle:?}");
        }
    }
    // A counter cannot be matched with the visitor it limits.
    for (_, _, visitor, _) in views_of(&h, &day) {
        for (key, _) in counters(&h) {
            assert!(!key.contains(&hex::encode(&visitor)), "{key}");
            assert!(!key.contains(&base64url_encode(&visitor)), "{key}");
        }
    }
}

#[tokio::test]
async fn audit_20_an_unknown_address_is_a_view_without_a_visitor() {
    let mut h = harness();
    for _ in 0..60 {
        assert_eq!(view_with(&mut h, None, vec![], gallery()).await.status, 204);
    }
    assert_eq!(views_of(&h, &today(&h)), [(String::new(), String::new(), Vec::new(), 60)]);
    let report = json_body(&h.get("/api/v1/visitor-origins").await);
    assert_eq!((&report["views"], &report["dailyVisitors"]), (&json!(60), &json!(0)));

    // They share one counter, also with an unusable header, and take nothing from a known client.
    assert_refused(&view_with(&mut h, None, vec![], gallery()).await, "60");
    assert_refused(&view_with(&mut h, Some("unknown"), vec![], gallery()).await, "60");
    assert_eq!(view(&mut h, ADDR).await, 204);
}

#[tokio::test]
async fn audit_20_an_unpublished_page_answers_204_without_a_row() {
    let mut h = harness();
    let (_, token) = h.create_node("views-dev", true, None).await;
    h.ingest_session(&token, "private-session", "/work/private", None, None, vec![]).await;
    for body in [
        project("private"),
        json!({ "page": "session", "sessionId": "private-session" }),
        json!({ "page": "session", "sessionId": "missing" }),
    ] {
        let resp = view_with(&mut h, Some(ADDR), vec![], body).await;
        assert_eq!((resp.status, resp.body.len()), (204, 0));
    }
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM visitor_views", &[]), 0);
    // It counts in the limits all the same.
    assert_eq!(total(&h), 3);
    for _ in 0..57 {
        let resp = view_with(&mut h, Some(ADDR), vec![], project("private")).await;
        assert_eq!(resp.status, 204);
    }
    assert_refused(&view_with(&mut h, Some(ADDR), vec![], gallery()).await, "60");
}

#[tokio::test]
async fn audit_20_an_unreadable_key_fails_the_view_and_writes_nothing() {
    let mut h = harness();
    assert_eq!(view(&mut h, ADDR).await, 204);
    h.exec("UPDATE settings SET value = x'00' WHERE key LIKE '%visitor%'", &[]);
    let before = dump(&h);
    assert_eq!(view(&mut h, ADDR).await, 500);
    assert_eq!(dump(&h), before);
}

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn audit_20_the_61st_view_in_a_minute_is_refused_and_writes_nothing() {
    let mut h = harness();
    for _ in 0..60 {
        assert_eq!(view(&mut h, ADDR).await, 204);
    }
    h.clock.advance(15_000);
    let before = dump(&h);
    assert_refused(&view_with(&mut h, Some(ADDR), vec![], gallery()).await, "45");
    let us = vec![("cf-ipcountry", "US")];
    assert_refused(&view_with(&mut h, Some(ADDR), us, project(PUBLISHED)).await, "45");
    assert_eq!(dump(&h), before, "a refused view must write nothing");

    // Neither the total nor another client pays for the refused views.
    assert_eq!(total(&h), 60);
    assert_eq!(view(&mut h, "203.0.113.78").await, 204);

    h.clock.advance(44_999);
    assert_refused(&view_with(&mut h, Some(ADDR), vec![], gallery()).await, "1");
    h.clock.advance(1);
    assert_eq!(view(&mut h, ADDR).await, 204);
}

#[tokio::test]
async fn audit_20_an_ipv6_64_shares_the_limit_but_not_the_visitor() {
    const FIRST: &str = "2001:db8:12:34::1";
    const SECOND: &str = "2001:db8:12:34:ffff::2";
    let mut h = harness();
    for _ in 0..30 {
        assert_eq!(view(&mut h, FIRST).await, 204);
        assert_eq!(view(&mut h, SECOND).await, 204);
    }
    for addr in [FIRST, SECOND, "2001:db8:12:34::3"] {
        assert_refused(&view_with(&mut h, Some(addr), vec![], gallery()).await, "60");
    }
    assert_eq!(view(&mut h, "2001:db8:12:35::1").await, 204);

    let rows = views_of(&h, &today(&h));
    let mut views: Vec<i64> = rows.iter().map(|r| r.3).collect();
    views.sort_unstable();
    assert_eq!(views, [1, 30, 30]);
}

#[tokio::test]
async fn audit_20_the_6001st_view_in_total_is_refused_and_writes_nothing() {
    let mut h = harness();
    h.exec(
        "INSERT INTO rate_limits (key, count, window_start_ms) VALUES ('visitor:total', 5999, ?1)",
        &[SqlVal::Int(h.clock.now_ms())],
    );
    assert_eq!(view(&mut h, ADDR).await, 204);
    assert_eq!(total(&h), 6000);

    h.clock.advance(20_000);
    let before = dump(&h);
    assert_refused(&view_with(&mut h, Some("198.51.100.1"), vec![], gallery()).await, "40");
    assert_refused(&view_with(&mut h, None, vec![], project("missing")).await, "40");
    assert_eq!(dump(&h), before, "a refused view must write nothing");

    h.clock.advance(40_000);
    assert_eq!(view(&mut h, "198.51.100.1").await, 204);
    assert_eq!(total(&h), 1);
}

#[tokio::test]
async fn audit_20_a_refused_first_view_of_a_day_stores_no_key() {
    let mut h = harness();
    h.exec(
        "INSERT INTO rate_limits (key, count, window_start_ms) VALUES ('visitor:total', 6000, ?1)",
        &[SqlVal::Int(h.clock.now_ms())],
    );
    let before = dump(&h);
    assert_refused(&view_with(&mut h, Some(ADDR), vec![], gallery()).await, "60");
    assert_eq!(dump(&h), before);
}

#[tokio::test]
async fn audit_20_a_new_total_window_deletes_expired_counters() {
    let mut h = harness();
    h.exec(
        "INSERT INTO rate_limits (key, count, window_start_ms) VALUES ('login:global', 1, 0)",
        &[],
    );
    for addr in ["203.0.113.1", "203.0.113.2", "203.0.113.3"] {
        assert_eq!(view(&mut h, addr).await, 204);
    }
    h.clock.advance(MINUTE_MS - 1);
    assert_eq!(view(&mut h, "203.0.113.4").await, 204);
    assert_eq!(counters(&h).len(), 1 + 1 + 4);

    h.clock.advance(1);
    assert_eq!(view(&mut h, "203.0.113.5").await, 204);
    // The other limiter, the total, and the clients of the last millisecond and of now.
    let left = counters(&h);
    assert_eq!(left.len(), 1 + 1 + 2, "{left:?}");
    assert!(left.contains(&("login:global".to_owned(), 1)));
    assert!(left.contains(&("visitor:total".to_owned(), 1)));
}

#[tokio::test]
async fn audit_20_a_fifth_view_at_a_time_is_refused() {
    let mut h = harness();
    assert_eq!(view(&mut h, ADDR).await, 204);
    let before = dump(&h);
    let writes = h.sems.visitor_writes.clone();
    let mut held: Vec<_> = std::iter::from_fn(|| writes.try_acquire()).collect();
    assert_eq!(held.len(), 4);
    assert_refused(&view_with(&mut h, Some(ADDR), vec![], gallery()).await, "1");
    assert_eq!(dump(&h), before, "a refused view must write nothing");

    // The checks before it keep their answers.
    assert_eq!(view(&mut h, "100.100.1.1").await, 204);
    let invalid = json!({ "page": "session", "sessionId": "" });
    assert_eq!(view_with(&mut h, Some(ADDR), vec![], invalid).await.status, 400);
    assert_eq!(dump(&h), before);

    held.pop();
    assert_eq!(view(&mut h, ADDR).await, 204);
    assert_eq!(view(&mut h, ADDR).await, 204, "a finished view must give its permit back");
}

#[tokio::test]
async fn audit_20_tailnet_views_leave_no_trace() {
    let mut h = harness();
    let before = dump(&h);
    for addr in [
        "100.64.0.0",
        "100.100.1.1",
        "100.127.255.255",
        "::ffff:100.64.0.1",
        "fd7a:115c:a1e0::",
        "fd7a:115c:a1e0:ffff:ffff:ffff:ffff:ffff",
    ] {
        for _ in 0..61 {
            assert_eq!(view(&mut h, addr).await, 204, "{addr}");
        }
        let invalid = json!({ "page": "session", "sessionId": "" });
        assert_eq!(view_with(&mut h, Some(addr), vec![], invalid).await.status, 400, "{addr}");
    }
    assert_eq!(dump(&h), before);

    let outside = [
        "100.63.255.255",
        "100.128.0.0",
        "fd7a:115c:a1df:ffff::1",
        "fd7a:115c:a1e1::1",
        // Loopback and private addresses are visitors too.
        "127.0.0.1",
        "192.168.1.5",
    ];
    for addr in outside {
        assert_eq!(view(&mut h, addr).await, 204, "{addr}");
    }
    assert_eq!(count_rows(&h), outside.len() as i64);
}

// ---------------------------------------------------------------------------------------------
// Rows per day
// ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn audit_20_a_full_day_counts_new_groups_in_the_bucket() {
    let mut h = harness();
    fill_day(&h, 19_998);
    let us = || vec![("cf-ipcountry", "US")];
    assert_eq!(view_with(&mut h, Some(ADDR), us(), gallery()).await.status, 204);
    assert_eq!((count_rows(&h), bucket_views(&h)), (19_999, None));

    // The bucket did not exist: it takes the last slot.
    assert_eq!(view_with(&mut h, Some("198.51.100.1"), us(), gallery()).await.status, 204);
    assert_eq!((count_rows(&h), bucket_views(&h)), (20_000, Some(1)));
    for (n, body) in [gallery(), project(PUBLISHED), gallery()].into_iter().enumerate() {
        let addr = format!("198.51.100.{}", n + 2);
        assert_eq!(view_with(&mut h, Some(&addr), us(), body).await.status, 204);
    }
    assert_eq!((count_rows(&h), bucket_views(&h)), (20_000, Some(4)));

    // An existing group keeps counting.
    assert_eq!(view_with(&mut h, Some(ADDR), us(), gallery()).await.status, 204);
    let visitor = hmac_sha256(&stored_keys(&h)[0].1, ADDR.as_bytes()).to_vec();
    let rows = views_of(&h, &today(&h));
    assert!(rows.contains(&("US".to_owned(), String::new(), visitor, 2)));
    assert_eq!((count_rows(&h), bucket_views(&h)), (20_000, Some(4)));

    // The next day starts with room again.
    h.clock.advance(DAY_MS);
    assert_eq!(view_with(&mut h, Some(ADDR), us(), gallery()).await.status, 204);
    assert_eq!((count_rows(&h), bucket_views(&h)), (1, None));
}

#[tokio::test]
async fn audit_20_the_bucket_does_not_take_the_slot_of_a_group() {
    let mut h = harness();
    fill_day(&h, 19_998);
    // A view without address, country, and project is the bucket's own row.
    assert_eq!(view_with(&mut h, None, vec![], gallery()).await.status, 204);
    assert_eq!((count_rows(&h), bucket_views(&h)), (19_999, Some(1)));
    assert_eq!(view(&mut h, ADDR).await, 204);
    assert_eq!((count_rows(&h), bucket_views(&h)), (20_000, Some(1)));
    assert_eq!(view(&mut h, "198.51.100.1").await, 204);
    assert_eq!((count_rows(&h), bucket_views(&h)), (20_000, Some(2)));
}

#[tokio::test]
async fn audit_20_a_day_that_is_already_too_long_gets_only_the_bucket() {
    let mut h = harness();
    fill_day(&h, 20_500);
    for addr in [ADDR, "198.51.100.1"] {
        assert_eq!(view(&mut h, addr).await, 204);
    }
    assert_eq!((count_rows(&h), bucket_views(&h)), (20_501, Some(2)));
}

// ---------------------------------------------------------------------------------------------
// Maintenance
// ---------------------------------------------------------------------------------------------

fn days_with_rows(h: &WorkerHarness) -> Vec<String> {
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
async fn audit_20_a_tick_deletes_old_rows_keys_and_counters() {
    for analytics in [true, false] {
        let mut h = harness();
        assert_eq!(view(&mut h, ADDR).await, 204);
        h.worker_cfg.visitor_analytics_enabled = analytics;
        for offset in [-30, -29, -400] {
            h.exec(
                "INSERT INTO visitor_views (day, country, project, visitor, views)
                 VALUES (?1, '', '', x'010203', 1)",
                &[SqlVal::Text(day(&h, offset))],
            );
        }

        // Within the day and the minute, the key and the counters are in use.
        let kept = (stored_keys(&h), counters(&h));
        h.run_alarm("default").await;
        assert_eq!((stored_keys(&h), counters(&h)), kept);
        assert_eq!(days_with_rows(&h), [day(&h, -29), today(&h)]);

        h.clock.advance(MINUTE_MS);
        h.run_alarm("default").await;
        assert_eq!(counters(&h), []);
        assert_eq!(stored_keys(&h), kept.0);

        h.clock.advance(DAY_MS);
        h.run_alarm("default").await;
        assert_eq!(stored_keys(&h), []);
        assert_eq!(days_with_rows(&h), [day(&h, -1)]);
        for (table, bytes) in stored_bytes(&h) {
            assert!(!contains(&bytes, &kept.0[0].1), "yesterday's key is still in {table}");
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Failures, concurrency, and cost: requests through a store that watches the statements
// ---------------------------------------------------------------------------------------------

/// The harness's store, which records every statement, can fail one write, and can hold a
/// transaction before it begins.
struct Probe<'a> {
    inner: &'a SqliteTestMeta,
    statements: Mutex<Vec<(String, Vec<SqlVal>)>>,
    writes: AtomicUsize,
    fail_write: Option<usize>,
    before_tx: Option<&'a (dyn Fn() + Sync)>,
}

impl<'a> Probe<'a> {
    fn new(inner: &'a SqliteTestMeta) -> Self {
        Self {
            inner,
            statements: Mutex::default(),
            writes: AtomicUsize::new(0),
            fail_write: None,
            before_tx: None,
        }
    }

    fn record(&self, sql: &str, params: &[SqlVal]) {
        self.statements.lock().unwrap().push((sql.to_owned(), params.to_vec()));
    }
}

struct ProbeRead<'a, 'b>(&'a dyn MetaRead, &'a Probe<'b>);
struct ProbeTx<'a, 'b>(&'a mut dyn MetaTx, &'a Probe<'b>);

impl MetaRead for ProbeRead<'_, '_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        self.1.record(sql, params);
        self.0.query(sql, params)
    }
    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        self.1.record(sql, params);
        self.0.query_opt(sql, params)
    }
}

impl MetaRead for ProbeTx<'_, '_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        self.1.record(sql, params);
        self.0.query(sql, params)
    }
    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        self.1.record(sql, params);
        self.0.query_opt(sql, params)
    }
}

impl MetaTx for ProbeTx<'_, '_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> anyhow::Result<usize> {
        self.1.record(sql, params);
        let n = self.1.writes.fetch_add(1, Ordering::SeqCst);
        anyhow::ensure!(self.1.fail_write != Some(n), "injected failure of write {n}");
        self.0.execute(sql, params)
    }
    fn execute_batch(&mut self, sql: &str) -> anyhow::Result<()> {
        self.1.record(sql, &[]);
        self.0.execute_batch(sql)
    }
}

impl Meta for Probe<'_> {
    fn read<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
    {
        self.inner.read(|r| f(&ProbeRead(r, self)))
    }
    fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>,
    {
        if let Some(wait) = self.before_tx {
            wait();
        }
        self.inner.tx(|tx| f(&mut ProbeTx(tx, self)))
    }
}

/// A visitor-view request with a shared harness, another store, and a socket peer.
async fn dispatch<M: Meta>(
    h: &WorkerHarness,
    meta: &M,
    id_gen: &dyn IdGen,
    peer: Option<&str>,
    headers: &[(&str, &str)],
    body: Vec<u8>,
) -> HttpResponse {
    let req = HttpRequest {
        method: "POST".to_owned(),
        rel_path: PATH.to_owned(),
        query: String::new(),
        headers: headers.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect(),
        body,
        url_scheme: "https".to_owned(),
        explicit_user_mount: false,
        peer_ip: peer.map(str::to_owned),
    };
    let (resp, _) = handle_http_request_with_ctx(
        &h.worker_cfg, &h.engine_cfg, meta, &h.objs, &h.codec, &h.clock, id_gen, &h.sems,
        &h.prices, &h.ws, None, &HandlerContext::default(), "default", &req,
    )
    .await;
    resp
}

async fn dispatch_view<M: Meta>(h: &WorkerHarness, meta: &M, addr: &str, body: &Value) -> HttpResponse {
    let headers = [("cf-connecting-ip", addr), ("content-type", "application/json")];
    dispatch(h, meta, &h.id_gen, None, &headers, body.to_string().into_bytes()).await
}

/// `dispatch_view` on the calling thread, for views from several threads.
fn blocking_view<M: Meta>(h: &WorkerHarness, meta: &M, addr: &str) -> HttpResponse {
    tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(dispatch_view(h, meta, addr, &gallery()))
}

#[tokio::test]
async fn audit_20_a_view_that_fails_at_any_write_leaves_nothing_behind() {
    // The first view of a day in a new window of the total, which writes the most.
    let prepared = || async {
        let mut h = harness();
        assert_eq!(view(&mut h, "198.51.100.1").await, 204);
        h.clock.advance(DAY_MS);
        h
    };
    let writes = {
        let h = prepared().await;
        let probe = Probe::new(&h.meta);
        assert_eq!(dispatch_view(&h, &probe, ADDR, &gallery()).await.status, 204);
        probe.writes.load(Ordering::SeqCst)
    };
    // At least the key, two counters, and the row.
    assert!(writes >= 4, "{writes}");

    for n in 0..writes {
        let mut h = prepared().await;
        let before = dump(&h);
        let probe = Probe { fail_write: Some(n), ..Probe::new(&h.meta) };
        assert_eq!(dispatch_view(&h, &probe, ADDR, &gallery()).await.status, 500, "write {n}");
        assert_eq!(dump(&h), before, "write {n}");
        assert_eq!(h.sems.visitor_writes.available_permits(), 4, "write {n}");

        assert_eq!(view(&mut h, ADDR).await, 204, "write {n}");
        assert_eq!((count_rows(&h), total(&h)), (1, 1), "write {n}");
    }
}

#[test]
fn audit_20_four_views_write_at_a_time_and_a_fifth_is_refused() {
    let h = harness();
    let (inside, go_on) = (Barrier::new(5), Barrier::new(5));
    let hold = || {
        inside.wait();
        go_on.wait();
    };
    let held = Probe { before_tx: Some(&hold), ..Probe::new(&h.meta) };
    std::thread::scope(|scope| {
        let views: Vec<_> = (1..=4)
            .map(|n| {
                let (h, held) = (&h, &held);
                scope.spawn(move || blocking_view(h, held, &format!("203.0.113.{n}")).status)
            })
            .collect();
        inside.wait();
        let before = dump(&h);
        let fifth = blocking_view(&h, &h.meta, ADDR);
        let after = dump(&h);
        go_on.wait();
        let statuses: Vec<u16> = views.into_iter().map(|v| v.join().unwrap()).collect();

        assert_eq!(fifth.status, 429, "{}", body_str(&fifth));
        assert!(fifth.header("retry-after").is_some());
        assert_eq!(after, before, "a refused view must write nothing");
        assert_eq!(statuses, [204; 4]);
    });
    assert_eq!((count_rows(&h), total(&h)), (4, 4));
    assert_eq!(blocking_view(&h, &h.meta, ADDR).status, 204);
}

#[test]
fn audit_20_simultaneous_views_of_a_client_do_not_pass_the_limit() {
    let h = harness();
    let accepted = AtomicUsize::new(0);
    let start = Barrier::new(8);
    std::thread::scope(|scope| {
        for n in 0..8 {
            let (h, accepted, start) = (&h, &accepted, &start);
            scope.spawn(move || {
                start.wait();
                for _ in 0..40 {
                    // One client, but eight visitors.
                    let resp = blocking_view(h, &h.meta, &format!("2001:db8:1:2::{n}"));
                    match resp.status {
                        204 => accepted.fetch_add(1, Ordering::SeqCst),
                        429 => 0,
                        other => panic!("{other}: {}", body_str(&resp)),
                    };
                }
            });
        }
    });
    let accepted = accepted.into_inner() as i64;
    let views = || h.query_i64("SELECT COALESCE(SUM(views), 0) FROM visitor_views", &[]);
    assert!((1..=60).contains(&accepted), "{accepted}");
    assert_eq!((views(), total(&h)), (accepted, accepted));
    assert_eq!(stored_keys(&h).len(), 1);

    // Those that the limit on simultaneous views refused have used up nothing.
    for _ in accepted..60 {
        assert_eq!(blocking_view(&h, &h.meta, "2001:db8:1:2::9").status, 204);
    }
    assert_eq!(blocking_view(&h, &h.meta, "2001:db8:1:2::9").status, 429);
    assert_eq!((views(), total(&h)), (60, 60));
}

#[tokio::test]
async fn audit_20_a_view_of_an_existing_group_does_not_read_the_day() {
    let mut h = harness();
    fill_day(&h, 19_998);
    for _ in 0..2 {
        assert_eq!(view(&mut h, ADDR).await, 204);
    }
    assert_eq!(count_rows(&h), 19_999);

    for (n, status) in [204; 58].into_iter().chain([429]).enumerate() {
        let probe = Probe::new(&h.meta);
        assert_eq!(dispatch_view(&h, &probe, ADDR, &gallery()).await.status, status, "view {n}");
        let statements = probe.statements.into_inner().unwrap();
        let of_views: Vec<_> =
            statements.iter().filter(|(sql, _)| sql.contains("visitor_views")).collect();
        assert_eq!(of_views.is_empty(), status == 429, "view {n}: {of_views:?}");
        let mut searches = 0;
        for (sql, params) in of_views {
            let plan = h
                .meta
                .read(|r| r.query(&format!("EXPLAIN QUERY PLAN {sql}"), params))
                .unwrap();
            for step in &plan {
                let step = step.get_str(3).unwrap();
                // A search by less than the whole key reads up to 20,000 rows.
                if step.contains("visitor_views") {
                    assert!(step.contains("visitor=?"), "{step}: {sql}");
                    searches += 1;
                }
            }
        }
        assert_eq!(searches > 0, status == 204, "view {n}");
    }
}

/// Never repeats a block, and no block has a zero byte.
struct RecordingIdGen(Mutex<Vec<u128>>);

impl IdGen for RecordingIdGen {
    fn random_u128(&self) -> u128 {
        let mut drawn = self.0.lock().unwrap();
        let block = u128::from_le_bytes([0xA1 + drawn.len() as u8; 16]);
        drawn.push(block);
        block
    }
}

#[tokio::test]
async fn audit_20_the_key_is_32_bytes_of_the_requests_random_source() {
    let h = harness();
    let id_gen = RecordingIdGen(Mutex::default());
    let headers = [("cf-connecting-ip", ADDR), ("content-type", "application/json")];
    let body = gallery().to_string().into_bytes();
    let resp = dispatch(&h, &h.meta, &id_gen, None, &headers, body).await;
    assert_eq!(resp.status, 204);

    let key = stored_keys(&h).remove(0).1;
    let drawn: Vec<[u8; 16]> = id_gen.0.lock().unwrap().iter().map(|b| b.to_le_bytes()).collect();
    let (first, second) = key.split_at(16);
    assert_ne!(first, second);
    for half in [first, second] {
        assert!(drawn.iter().any(|block| block == half), "{half:02x?}");
    }
}

// ---------------------------------------------------------------------------------------------
// Order of the checks, and the address that decides
// ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn audit_20_refusals_of_the_request_come_before_the_limits_and_count_nowhere() {
    let mut h = harness();
    for _ in 0..60 {
        assert_eq!(view(&mut h, ADDR).await, 204);
    }
    let before = dump(&h);
    let writes = h.sems.visitor_writes.clone();
    let mut held: Vec<_> = std::iter::from_fn(|| writes.try_acquire()).collect();

    let padded = |len: usize| {
        let mut body = gallery().to_string().into_bytes();
        body.resize(len, b' ');
        body
    };
    let raw = |body: Value| body.to_string().into_bytes();
    const JSON: &str = "application/json";
    let cases = [
        (JSON, padded(4097), 413),
        ("text/plain", padded(100), 415),
        ("text/plain", b"{".to_vec(), 415),
        (JSON, Vec::new(), 400),
        (JSON, b"{".to_vec(), 400),
        (JSON, b"\xff\xfe".to_vec(), 400),
        (JSON, raw(json!([])), 400),
        (JSON, raw(json!({})), 400),
        (JSON, raw(json!({ "page": "other" })), 400),
        (JSON, raw(json!({ "page": "session" })), 400),
        (JSON, raw(json!({ "page": "session", "sessionId": "s".repeat(1025) })), 400),
        (JSON, raw(json!({ "page": "session", "sessionId": "a\u{0}b" })), 400),
        (JSON, raw(json!({ "page": "gallery", "project": "" })), 400),
        (JSON, raw(json!({ "page": "gallery", "project": "a/b" })), 400),
        (JSON, raw(json!({ "page": "gallery", "project": "p".repeat(1025) })), 400),
        (JSON, raw(json!({ "page": "gallery", "visitor": "me" })), 400),
        // Valid, up to the longest body: only now the limits decide.
        (JSON, padded(4096), 429),
        (JSON, raw(json!({ "page": "session", "sessionId": "s".repeat(1024) })), 429),
        (JSON, raw(json!({ "page": "gallery", "project": "p".repeat(1024) })), 429),
    ];
    // First without a free permit, then with the client's limit alone.
    for free in [false, true] {
        if free {
            held.clear();
        }
        for (n, (content_type, body, status)) in cases.iter().enumerate() {
            let headers = vec![("cf-connecting-ip", ADDR), ("content-type", *content_type)];
            let resp = h.call(PATH, "POST", headers, body.clone()).await;
            assert_eq!(resp.status, *status, "case {n}, free {free}: {}", body_str(&resp));
        }
        assert_eq!(dump(&h), before);
    }

    // Disabled comes first of all.
    let _held: Vec<_> = std::iter::from_fn(|| writes.try_acquire()).collect();
    h.worker_cfg.visitor_analytics_enabled = false;
    for (n, (content_type, body, _)) in cases.iter().enumerate() {
        let headers = vec![("cf-connecting-ip", ADDR), ("content-type", *content_type)];
        assert_eq!(h.call(PATH, "POST", headers, body.clone()).await.status, 204, "case {n}");
    }
    assert_eq!(dump(&h), before);
}

#[tokio::test]
async fn audit_20_the_resolved_address_decides_what_is_tailnet() {
    const TAILNET: &str = "100.64.0.1";
    use VisitorSource::{Auto, Cloudflare, Direct, Proxy};
    // source, trusted proxy, socket peer, X-Forwarded-For, CF-Connecting-IP, recorded
    let cases = [
        (Direct, true, TAILNET, ADDR, ADDR, false),
        (Direct, true, "::ffff:100.64.0.1", ADDR, ADDR, false),
        (Direct, true, "fd7a:115c:a1e0::1", ADDR, ADDR, false),
        (Auto, false, TAILNET, ADDR, ADDR, false),
        (Proxy, true, ADDR, TAILNET, ADDR, false),
        (Auto, true, ADDR, "100.127.255.255", ADDR, false),
        (Cloudflare, true, ADDR, ADDR, TAILNET, false),
        // A client cannot keep out of the numbers with a header that is not used, and a proxy
        // inside the tailnet does not hide its visitors.
        (Direct, true, ADDR, TAILNET, TAILNET, true),
        (Auto, false, ADDR, TAILNET, TAILNET, true),
        (Proxy, true, TAILNET, ADDR, TAILNET, true),
        (Proxy, true, TAILNET, "100.64.0.1, 203.0.113.77", TAILNET, true),
        (Cloudflare, true, TAILNET, TAILNET, ADDR, true),
    ];
    for (n, (source, trust_proxy, peer, forwarded, cloudflare, recorded)) in cases.into_iter().enumerate() {
        let mut h = harness();
        h.worker_cfg.visitor_source = source;
        h.worker_cfg.trust_proxy = trust_proxy;
        let before = dump(&h);
        let headers = [
            ("x-forwarded-for", forwarded),
            ("cf-connecting-ip", cloudflare),
            ("content-type", "application/json"),
        ];
        let body = gallery().to_string().into_bytes();
        let resp = dispatch(&h, &h.meta, &h.id_gen, Some(peer), &headers, body).await;
        assert_eq!(resp.status, 204, "case {n}");
        assert_eq!(count_rows(&h), i64::from(recorded), "case {n}");
        assert_eq!(dump(&h) == before, !recorded, "case {n}");
    }
}

// ---------------------------------------------------------------------------------------------
// Days that have rows before their key
// ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn audit_20_a_day_starts_from_the_rows_already_there() {
    // Groups that share two of the bucket's three empty columns are not the bucket.
    const NEAR: [&str; 3] = ["'US', '', x''", "'', 'shown-project', x''", "'', '', x'01'"];
    const BUCKET: &str = "'', '', x''";
    for near in [false, true] {
        for has_bucket in [false, true] {
            for (groups, room) in [(19_997, 2), (19_998, 1), (19_999, 0)] {
                let case = format!("near {near}, bucket {has_bucket}, groups {groups}");
                let mut h = harness();
                let mut extra = if near { NEAR.to_vec() } else { vec![] };
                fill_day(&h, groups - extra.len() as i64);
                if has_bucket {
                    extra.push(BUCKET);
                }
                for row in extra {
                    let sql = format!("INSERT INTO visitor_views VALUES (?1, {row}, 1)");
                    h.exec(&sql, &[SqlVal::Text(today(&h))]);
                }

                let earlier = i64::from(has_bucket);
                for n in 1..=4 {
                    assert_eq!(view(&mut h, &format!("198.51.100.{n}")).await, 204, "{case}");
                    let in_bucket = earlier + (n - room).max(0);
                    let rows = groups + n.min(room) + in_bucket.min(1);
                    assert_eq!(bucket_views(&h).unwrap_or(0), in_bucket, "{case}, view {n}");
                    assert_eq!(count_rows(&h), rows, "{case}, view {n}");
                    assert!(rows <= 20_000, "{case}, view {n}");
                }
            }
        }
    }
}

#[tokio::test]
async fn audit_20_a_clock_that_goes_back_a_day_keeps_the_row_limit() {
    let mut h = harness();
    h.clock.set(parse_iso_ms("2026-06-10T23:59:59.900Z").unwrap());
    fill_day(&h, 19_998);
    for n in 1..=2 {
        assert_eq!(view(&mut h, &format!("198.51.100.{n}")).await, 204);
    }
    assert_eq!((count_rows(&h), bucket_views(&h)), (20_000, Some(1)));

    h.clock.advance(200);
    assert_eq!(view(&mut h, ADDR).await, 204);
    assert_eq!(count_rows(&h), 1);
    let next_day = stored_keys(&h);

    h.clock.advance(-200);
    assert_eq!(view(&mut h, ADDR).await, 204);
    assert_eq!((count_rows(&h), bucket_views(&h)), (20_000, Some(2)));
    let back = stored_keys(&h);
    assert_eq!((back.len(), back[0].0.clone()), (1, today(&h)));
    assert_ne!(back[0].1, next_day[0].1, "a replaced key must not come back");
}

// ---------------------------------------------------------------------------------------------
// Long mixed sequences against a model of the contract
// ---------------------------------------------------------------------------------------------

/// xorshift64*, so that a failing seed can be run again.
struct Rng(u64);

impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        (self.0.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 33) as usize % n
    }
    fn pick<T: Copy>(&mut self, from: &[T]) -> T {
        from[self.below(from.len())]
    }
}

/// `(country, project, views)` of each visitor of a day; the flag is set for "no visitor".
type DayViews = Vec<(bool, Vec<(String, String, i64)>)>;

/// Address, country, and project.
type Group = (Option<IpAddr>, String, String);

#[derive(Default)]
struct Model {
    /// Views by day, visitor, country, and project.
    views: BTreeMap<String, BTreeMap<Group, i64>>,
    /// Rows by day that the test inserted.
    filled: BTreeMap<String, i64>,
    /// Count and start of a client's window, by limiter key.
    clients: HashMap<Option<String>, (i64, i64)>,
}

impl Model {
    /// The seconds until a refused view may come again, or `None` for an accepted one.
    fn view(
        &mut self,
        now: i64,
        day: &str,
        addr: Option<IpAddr>,
        country: &str,
        project: Option<&str>,
    ) -> Option<i64> {
        let window = self.clients.entry(addr.map(limiter_key)).or_insert((0, now));
        if now - window.1 >= MINUTE_MS {
            *window = (0, now);
        }
        if window.0 == 60 {
            return Some((window.1 + MINUTE_MS - now + 999) / 1000);
        }
        window.0 += 1;

        if let Some(project) = project {
            let bucket = (None, String::new(), String::new());
            let groups = self.views.entry(day.to_owned()).or_default();
            let others = groups.keys().filter(|g| **g != bucket).count() as i64
                + self.filled.get(day).copied().unwrap_or(0);
            let group = (addr, country.to_owned(), project.to_owned());
            let has_room = groups.contains_key(&group) || others < 19_999;
            *groups.entry(if has_room { group } else { bucket }).or_default() += 1;
        }
        None
    }

    fn days(&self) -> BTreeMap<String, DayViews> {
        let grouped = |groups: &BTreeMap<Group, i64>| {
            let mut visitors: BTreeMap<_, Vec<_>> = BTreeMap::new();
            for ((addr, country, project), n) in groups {
                visitors.entry(*addr).or_default().push((country.clone(), project.clone(), *n));
            }
            let mut out: DayViews = visitors.into_iter().map(|(a, g)| (a.is_none(), g)).collect();
            out.sort();
            out
        };
        self.views.iter().map(|(day, groups)| (day.clone(), grouped(groups))).collect()
    }
}

/// The stored rows in the form of `Model::days`, without the rows of `fill` and without a use of
/// the key: only which rows belong to one visitor.
fn stored_days(h: &WorkerHarness) -> BTreeMap<String, DayViews> {
    let rows = h
        .meta
        .read(|r| {
            r.query(
                "SELECT day, visitor, country, project, views FROM visitor_views
                 WHERE country <> 'QQ' ORDER BY day, visitor, country, project",
                &[],
            )
        })
        .unwrap();
    let mut days: BTreeMap<String, BTreeMap<Vec<u8>, Vec<_>>> = BTreeMap::new();
    for row in &rows {
        let SqlVal::Blob(visitor) = &row.0[1] else { panic!("{row:?}") };
        days.entry(row.get_str(0).unwrap().to_owned())
            .or_default()
            .entry(visitor.clone())
            .or_default()
            .push((
                row.get_str(2).unwrap().to_owned(),
                row.get_str(3).unwrap().to_owned(),
                row.get_i64(4).unwrap(),
            ));
    }
    let grouped = |visitors: BTreeMap<Vec<u8>, Vec<_>>| {
        let mut out: DayViews = visitors.into_iter().map(|(v, g)| (v.is_empty(), g)).collect();
        out.sort();
        out
    };
    days.into_iter().map(|(day, visitors)| (day, grouped(visitors))).collect()
}

#[tokio::test]
async fn audit_20_mixed_sequences_follow_the_contract() {
    const ADDRS: [Option<&str>; 12] = [
        None,
        Some("not-an-address"),
        // One address in two forms.
        Some("203.0.113.1"),
        Some("::ffff:203.0.113.1"),
        Some("203.0.113.2"),
        // One /64 with two addresses, the first in two forms.
        Some("2001:db8:1:2::1"),
        Some("2001:0DB8:1:2:0:0:0:1"),
        Some("2001:db8:1:2::2"),
        Some("2001:db8:1:3::1"),
        Some("127.0.0.1"),
        Some("100.101.102.103"),
        Some("fd7a:115c:a1e0:1::1"),
    ];
    const COUNTRIES: [(Option<&str>, &str); 5] =
        [(None, ""), (Some("US"), "US"), (Some("DE"), "DE"), (Some("XX"), ""), (Some("us"), "")];

    for seed in 1..=2_u64 {
        let mut rng = Rng(seed);
        let mut h = harness();
        let (node, token) = h.create_node("views-dev", true, None).await;
        let cwd = format!("/work/{PUBLISHED}");
        // A session is published by the key of its project, and counts under the project's name.
        let keys = BTreeSet::from([PUBLISHED.to_owned(), local_project_key(&node, &cwd)]);
        h.meta.tx(|tx| catalog::set_published_projects(tx, &keys)).unwrap();
        h.ingest_session(&token, "shown", &cwd, None, None, vec![]).await;
        h.ingest_session(&token, "private", "/work/private", None, None, vec![]).await;
        let pages = [
            (gallery(), Some("")),
            (project(PUBLISHED), Some(PUBLISHED)),
            (json!({ "page": "session", "sessionId": "shown" }), Some(PUBLISHED)),
            (json!({ "page": "session", "sessionId": "private" }), None),
            (project("missing"), None),
        ];
        let mut model = Model::default();
        let (mut refused, mut full) = (0, 0);

        for step in 0..1_500 {
            let case = format!("seed {seed}, step {step}");
            match rng.below(1_000) {
                // Over midnight always by more than a window, so that no client is within one.
                0..6 => {
                    let days = rng.pick(&[1, 1, 1, 2, 29, 30]);
                    h.clock.advance(days * DAY_MS + rng.below(7_200_000) as i64);
                }
                6..16 => {
                    h.clock.advance(rng.below(30_000) as i64);
                }
                16..30 => {
                    h.run_alarm("default").await;
                    let first_kept = day(&h, -29);
                    model.views.retain(|d, _| *d >= first_kept);
                    model.filled.retain(|d, _| *d >= first_kept);
                    let now = h.clock.now_ms();
                    let expired = "SELECT COUNT(*) FROM rate_limits WHERE window_start_ms <= ?1";
                    assert_eq!(h.query_i64(expired, &[SqlVal::Int(now - MINUTE_MS)]), 0, "{case}");
                    assert!(stored_keys(&h).iter().all(|k| k.0 == today(&h)), "{case}");
                    assert_eq!(stored_days(&h), model.days(), "{case}");
                }
                _ => {}
            }
            // Some days are nearly full before their first view.
            let date = today(&h);
            if !model.views.contains_key(&date)
                && !model.filled.contains_key(&date)
                && stored_keys(&h).iter().all(|k| k.0 != date)
            {
                let n = rng.pick(&[0, 19_985, 19_998]);
                h.exec(
                    "WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?2)
                     INSERT INTO visitor_views (day, country, project, visitor, views)
                     SELECT ?1, 'QQ', '', CAST(printf('%032d', n) AS BLOB), 1 FROM i WHERE ?2 > 0",
                    &[SqlVal::Text(date.clone()), SqlVal::Int(n)],
                );
                model.filled.insert(date.clone(), n);
            }

            // Mostly the same few clients, so that they reach their limit.
            let sent = if rng.below(3) == 0 { rng.pick(&ADDRS) } else { rng.pick(&ADDRS[2..8]) };
            let (sent_country, country) = rng.pick(&COUNTRIES);
            let (body, shown) = &pages[rng.below(pages.len())];
            let addr = sent.and_then(|a| a.parse::<IpAddr>().ok()).map(|a| a.to_canonical());
            let is_tailnet = sent.is_some_and(|a| a.starts_with("100.") || a.starts_with("fd7a:"));

            let changes = |h: &WorkerHarness| h.query_i64("SELECT total_changes()", &[]);
            let before = changes(&h);
            let now = h.clock.now_ms();
            let headers = sent_country.map(|c| ("cf-ipcountry", c)).into_iter().collect();
            let resp = view_with(&mut h, sent, headers, body.clone()).await;
            if is_tailnet {
                assert_eq!((resp.status, changes(&h)), (204, before), "{case}");
                continue;
            }
            match model.view(now, &date, addr, country, *shown) {
                Some(seconds) => {
                    assert_refused(&resp, &seconds.to_string());
                    assert_eq!(changes(&h), before, "{case}: a refused view must write nothing");
                    refused += 1;
                }
                None => {
                    assert_eq!(resp.status, 204, "{case}: {}", body_str(&resp));
                    let old = "SELECT COUNT(*) FROM rate_limits WHERE window_start_ms <= ?1";
                    let two_windows = SqlVal::Int(now - 2 * MINUTE_MS);
                    assert_eq!(h.query_i64(old, &[two_windows]), 0, "{case}");
                    let rows = count_rows(&h);
                    assert!(rows <= 20_000, "{case}: {rows}");
                    full += i32::from(rows == 20_000);
                }
            }
            if step % 50 == 0 {
                assert_eq!(stored_days(&h), model.days(), "{case}");
            }
        }
        assert_eq!(stored_days(&h), model.days(), "seed {seed}");
        assert!(refused > 0 && full > 0, "seed {seed} reached {refused} refusals, {full} full days");
    }
}
