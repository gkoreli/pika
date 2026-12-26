//! The day's key and the rows of page views go on time in a Durable Object that gets nothing but
//! page views, so that its only alarms are the ones that views and the alarms themselves ask for.

mod common;

use std::collections::BTreeSet;
use std::sync::Mutex;

use common::{SqliteTestMeta, WorkerHarness};
use pika_backend::handlers::{HandlerContext, HttpRequest, handle_http_request_with_ctx};
use pika_backend::maintenance::{plan_alarm_jobs, run_alarm_tick};
use pika_core::catalog;
use pika_core::traits::{Clock, Meta, MetaRead, MetaTx, SqlRow, SqlVal};
use pika_core::util::{format_iso_ms, parse_iso_ms};
use serde_json::{Value, json};

const UID: &str = "default";
const DAY_MS: i64 = 86_400_000;
const MINUTE_MS: i64 = 60_000;
const ADDR: &str = "203.0.113.77";
const TOTAL: &str = "visitor:total";

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

fn ms(iso: &str) -> i64 {
    parse_iso_ms(iso).unwrap()
}

/// 00:00 UTC of `day`.
fn midnight(day: &str) -> i64 {
    ms(&format!("{day}T00:00:00.000Z"))
}

fn iso(at: Option<i64>) -> Option<String> {
    at.map(format_iso_ms)
}

fn harness(now: &str) -> WorkerHarness {
    let h = WorkerHarness::none_auth();
    h.clock.set(ms(now));
    h
}

fn gallery() -> Value {
    json!({ "page": "gallery" })
}

/// A page view, and the time at which it asks for maintenance.
async fn dispatch<M: Meta>(h: &WorkerHarness, meta: &M, addr: &str, body: &Value) -> (u16, Option<i64>) {
    let headers = [("cf-connecting-ip", addr), ("content-type", "application/json")];
    let req = HttpRequest {
        method: "POST".to_owned(),
        rel_path: "/api/public/visitor-view".to_owned(),
        query: String::new(),
        headers: headers.map(|(k, v)| (k.to_owned(), v.to_owned())).to_vec(),
        body: body.to_string().into_bytes(),
        url_scheme: "https".to_owned(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (resp, effects) = handle_http_request_with_ctx(
        &h.worker_cfg, &h.engine_cfg, meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems,
        &h.prices, &h.ws, None, &HandlerContext::default(), UID, &req,
    )
    .await;
    assert!(effects.queued_jobs.is_empty() && effects.warnings.is_empty(), "{effects:?}");
    (resp.status, effects.schedule_alarm_ms)
}

/// What a view that is counted asks for.
async fn view(h: &WorkerHarness, addr: &str) -> Option<String> {
    let (status, at) = dispatch(h, &h.meta, addr, &gallery()).await;
    assert_eq!(status, 204);
    iso(at)
}

/// Runs the alarm plan at `now`, which must have no other work, and gives its next time.
fn alarm(h: &WorkerHarness, now: i64) -> Option<String> {
    h.clock.set(now);
    let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, now, UID).unwrap();
    assert!(plan.jobs.is_empty() && plan.cloud_jobs.is_empty(), "{plan:?}");
    iso(plan.next_alarm_ms)
}

/// The day whose key is stored.
fn key_day(h: &WorkerHarness) -> Option<String> {
    h.meta.read(|r| Ok(catalog::get_visitor_day(r)?.map(|d| d.day))).unwrap()
}

/// The days that have rows.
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

fn insert_row(h: &WorkerHarness, day: &str) {
    h.exec(
        "INSERT INTO visitor_views (day, country, project, visitor, views) VALUES (?1, '', '', x'', 1)",
        &[SqlVal::Text(day.to_owned())],
    );
}

/// A Durable Object that gets page views. As in `schedule_alarm_at`, a request changes nothing when
/// there is an earlier alarm, and an alarm is gone once it runs.
struct Edge {
    h: WorkerHarness,
    alarm_ms: Option<i64>,
    /// How long after its time an alarm runs.
    late_ms: i64,
    /// When a view asked for maintenance.
    requests: Vec<i64>,
    alarms_run: usize,
    views: u32,
}

impl Edge {
    fn new(late_ms: i64) -> Self {
        let h = harness("2026-06-01T00:00:00Z");
        Self { h, alarm_ms: None, late_ms, requests: Vec::new(), alarms_run: 0, views: 0 }
    }

    /// Nothing is stored at `now` for longer than the delay of an alarm after its time.
    fn assert_nothing_overdue(&self, now: i64) {
        let at = format_iso_ms(now);
        if let Some(day) = key_day(&self.h) {
            assert!(now <= midnight(&day) + DAY_MS + self.late_ms, "key of {day} at {at}");
        }
        if let Some(day) = row_days(&self.h).first() {
            assert!(now <= midnight(day) + 30 * DAY_MS + self.late_ms, "rows of {day} at {at}");
        }
    }

    /// Runs the alarms that are due up to `now`.
    fn run_until(&mut self, now: i64) {
        while let Some(at) = self.alarm_ms.map(|at| at + self.late_ms).filter(|&at| at <= now) {
            self.assert_nothing_overdue(at);
            self.alarm_ms = alarm(&self.h, at).as_deref().map(ms);
            self.alarms_run += 1;
        }
        self.assert_nothing_overdue(now);
    }

    /// A view at `now` of a visitor that has not come before.
    async fn view(&mut self, now: i64, body: &Value) {
        self.run_until(now);
        self.h.clock.set(now);
        self.views += 1;
        let [_, a, b, c] = self.views.to_be_bytes();
        let (status, at) = dispatch(&self.h, &self.h.meta, &format!("11.{a}.{b}.{c}"), body).await;
        assert_eq!(status, 204);
        if let Some(at) = at {
            self.requests.push(now);
            self.alarm_ms = Some(self.alarm_ms.map_or(at, |existing| existing.min(at)));
        }
    }

    fn assert_one_request_a_minute(&self) {
        for pair in self.requests.windows(2) {
            assert!(pair[1] - pair[0] >= MINUTE_MS, "{pair:?}");
        }
    }
}

// ---------------------------------------------------------------------------------------------
// What a view asks for
// ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn audit_45_the_first_view_of_a_minute_asks_for_the_end_of_the_day() {
    let h = harness("2026-06-01T12:00:00Z");
    let end_of_day = Some("2026-06-02T00:00:00.000Z".to_owned());
    assert_eq!(view(&h, ADDR).await, end_of_day);
    for n in 0..50 {
        h.clock.advance(1_199);
        assert_eq!(view(&h, &format!("198.51.100.{n}")).await, None, "view {n}");
    }
    h.clock.set(ms("2026-06-01T12:00:59.999Z"));
    assert_eq!(view(&h, ADDR).await, None);
    h.clock.advance(1);
    assert_eq!(view(&h, ADDR).await, end_of_day);
    assert_eq!(view(&h, ADDR).await, None);
}

#[tokio::test]
async fn audit_45_a_view_with_overdue_rows_asks_for_now() {
    let h = harness("2026-06-15T12:00:00.123Z");
    insert_row(&h, "2026-05-01");
    assert_eq!(view(&h, ADDR).await.as_deref(), Some("2026-06-15T12:00:00.123Z"));

    let next = alarm(&h, h.clock.now_ms());
    assert_eq!(next.as_deref(), Some("2026-06-16T00:00:00.000Z"));
    assert_eq!(row_days(&h), ["2026-06-15"]);
}

#[tokio::test]
async fn audit_45_a_view_that_is_not_recorded_asks_for_nothing() {
    // A client over its limit, in a new window of the total.
    let h = harness("2026-06-01T12:00:00Z");
    assert!(view(&h, "198.51.100.1").await.is_some());
    h.clock.advance(MINUTE_MS / 2);
    for _ in 0..60 {
        assert_eq!(view(&h, ADDR).await, None);
    }
    h.clock.advance(MINUTE_MS / 2);
    assert_eq!(dispatch(&h, &h.meta, ADDR, &gallery()).await, (429, None));
    assert!(view(&h, "198.51.100.1").await.is_some());

    // Every client, once the total is used up.
    let h = harness("2026-06-01T12:00:00Z");
    h.exec(
        "INSERT INTO rate_limits (key, count, window_start_ms) VALUES (?1, 6000, ?2)",
        &[SqlVal::Text(TOTAL.to_owned()), SqlVal::Int(h.clock.now_ms())],
    );
    assert_eq!(dispatch(&h, &h.meta, ADDR, &gallery()).await, (429, None));

    // Too many at a time.
    let h = harness("2026-06-01T12:00:00Z");
    let permits: Vec<_> = (0..4).map(|_| h.sems.visitor_writes.try_acquire().unwrap()).collect();
    assert_eq!(dispatch(&h, &h.meta, ADDR, &gallery()).await, (429, None));
    drop(permits);

    // The owner's tailnet.
    for addr in ["100.64.0.1", "fd7a:115c:a1e0::1"] {
        assert_eq!(dispatch(&h, &h.meta, addr, &gallery()).await, (204, None), "{addr}");
    }
    assert_eq!((key_day(&h), row_days(&h)), (None, vec![]));
}

#[tokio::test]
async fn audit_45_with_analytics_off_only_stored_data_has_a_deadline() {
    let mut h = harness("2026-06-01T12:00:00Z");
    h.worker_cfg.visitor_analytics_enabled = false;
    assert_eq!(view(&h, ADDR).await, None);
    assert_eq!((key_day(&h), row_days(&h)), (None, vec![]));
    assert_eq!(alarm(&h, h.clock.now_ms()), None);

    h.worker_cfg.visitor_analytics_enabled = true;
    assert!(view(&h, ADDR).await.is_some());
    h.worker_cfg.visitor_analytics_enabled = false;
    h.clock.advance(MINUTE_MS);
    assert_eq!(view(&h, ADDR).await, None);
    let next = alarm(&h, h.clock.now_ms());
    assert_eq!(next.as_deref(), Some("2026-06-02T00:00:00.000Z"));
    assert_eq!(alarm(&h, ms(&next.unwrap())).as_deref(), Some("2026-07-01T00:00:00.000Z"));
    assert_eq!(key_day(&h), None);
}

#[tokio::test]
async fn audit_45_a_view_of_an_unpublished_project_asks_as_any_other() {
    for body in [
        json!({ "page": "gallery", "project": "not-published" }),
        json!({ "page": "session", "sessionId": "missing" }),
    ] {
        let h = harness("2026-06-01T12:00:00Z");
        let (status, at) = dispatch(&h, &h.meta, ADDR, &body).await;
        assert_eq!((status, iso(at).as_deref()), (204, Some("2026-06-02T00:00:00.000Z")), "{body}");
        // It counts for no project, but its day has a key.
        assert_eq!((key_day(&h).as_deref(), row_days(&h)), (Some("2026-06-01"), vec![]), "{body}");
        assert_eq!(alarm(&h, midnight("2026-06-02")), None, "{body}");
        assert_eq!(key_day(&h), None, "{body}");
    }
}

#[tokio::test]
async fn audit_45_a_stored_day_that_is_no_date_is_an_error() {
    for day in ["2026-06-31", "2026-13-01", "9999-1-001", "tomorrow"] {
        let h = harness("2026-06-01T12:00:00Z");
        insert_row(&h, day);
        let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), UID);
        assert!(plan.unwrap_err().to_string().contains(day), "{day}");
    }

    let h = harness("2026-06-01T12:00:00Z");
    let key = catalog::VisitorDay { day: "2026-06-31".to_owned(), key: [7; 32], groups: 0 };
    h.meta.tx(|tx| catalog::set_visitor_day(tx, &key)).unwrap();
    let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), UID);
    assert!(plan.unwrap_err().to_string().contains("2026-06-31"));
    let tick = run_alarm_tick(
        &h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, UID,
    );
    assert!(tick.await.unwrap_err().to_string().contains("2026-06-31"));

    // The view starts its day only if it can say when maintenance has to run.
    let h = harness("2026-06-01T12:00:00Z");
    insert_row(&h, "2026-05-32");
    assert_eq!(dispatch(&h, &h.meta, ADDR, &gallery()).await, (500, None));
    assert_eq!((key_day(&h), row_days(&h)), (None, vec!["2026-05-32".to_owned()]));
}

// ---------------------------------------------------------------------------------------------
// When maintenance runs
// ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn audit_45_alarms_delete_the_key_and_the_rows_at_their_exact_times() {
    // The day, the end of its key, and the end of its rows.
    for (day, key_end, rows_end) in [
        ("2026-06-01", "2026-06-02", "2026-07-01"),
        ("2026-07-31", "2026-08-01", "2026-08-30"),
        ("2026-01-31", "2026-02-01", "2026-03-02"),
        ("2026-12-31", "2027-01-01", "2027-01-30"),
        ("2027-02-28", "2027-03-01", "2027-03-30"),
        ("2028-02-28", "2028-02-29", "2028-03-29"),
        ("2028-02-29", "2028-03-01", "2028-03-30"),
    ] {
        for time in ["00:00:00.000", "12:34:56.789", "23:59:59.999"] {
            let h = harness(&format!("{day}T{time}Z"));
            let key_at = format!("{key_end}T00:00:00.000Z");
            let rows_at = format!("{rows_end}T00:00:00.000Z");
            assert_eq!(view(&h, ADDR).await.as_ref(), Some(&key_at), "{day}");

            assert_eq!(alarm(&h, ms(&key_at) - 1).as_ref(), Some(&key_at), "{day}");
            assert_eq!((key_day(&h).as_deref(), row_days(&h)), (Some(day), vec![day.to_owned()]));

            // A window that began less than a minute ago brings the alarm back at its end.
            let mut next = alarm(&h, ms(&key_at));
            assert_eq!((key_day(&h), row_days(&h)), (None, vec![day.to_owned()]));
            if time == "23:59:59.999" {
                assert_eq!(next, Some(format!("{key_end}T00:00:59.999Z")), "{day}");
                next = alarm(&h, ms(&next.unwrap()));
            }
            assert_eq!(next.as_ref(), Some(&rows_at), "{day}");

            assert_eq!(alarm(&h, ms(&rows_at) - 1).as_ref(), Some(&rows_at), "{day}");
            assert_eq!(row_days(&h), [day]);
            assert_eq!(alarm(&h, ms(&rows_at)), None, "{day}");
            assert_eq!((key_day(&h), row_days(&h)), (None, vec![]));
        }
    }
}

#[tokio::test]
async fn audit_45_the_next_time_is_the_earliest_of_several_days() {
    let h = harness("2026-06-01T12:00:00Z");
    view(&h, ADDR).await;
    assert_eq!(alarm(&h, midnight("2026-06-02")).as_deref(), Some("2026-07-01T00:00:00.000Z"));

    // The key of a later day ends before the oldest rows do.
    h.clock.set(ms("2026-06-03T12:00:00Z"));
    assert_eq!(view(&h, ADDR).await.as_deref(), Some("2026-06-04T00:00:00.000Z"));
    assert_eq!(alarm(&h, midnight("2026-06-04")).as_deref(), Some("2026-07-01T00:00:00.000Z"));
    assert_eq!(row_days(&h), ["2026-06-01", "2026-06-03"]);

    // Both end at once.
    h.clock.set(ms("2026-06-30T12:00:00Z"));
    assert_eq!(view(&h, ADDR).await.as_deref(), Some("2026-07-01T00:00:00.000Z"));
    assert_eq!(alarm(&h, midnight("2026-07-01")).as_deref(), Some("2026-07-03T00:00:00.000Z"));
    assert_eq!((key_day(&h), row_days(&h)), (None, vec!["2026-06-03".into(), "2026-06-30".into()]));

    assert_eq!(alarm(&h, midnight("2026-07-03")).as_deref(), Some("2026-07-30T00:00:00.000Z"));
    assert_eq!(alarm(&h, midnight("2026-07-30")), None);
    assert_eq!(row_days(&h), Vec::<String>::new());
}

#[tokio::test]
async fn audit_45_a_key_that_a_window_over_midnight_started_is_deleted() {
    let before = ms("2026-06-01T23:59:50Z");
    let next_day = midnight("2026-06-02");
    for late_ms in [0, 20_000, 55_000] {
        for after_ms in [0, 5_000, 30_000, 49_999, 50_000, 57_000] {
            let case = format!("alarms {late_ms} ms late, view {after_ms} ms after midnight");
            let mut edge = Edge::new(late_ms);
            edge.view(before, &gallery()).await;
            edge.view(next_day + after_ms, &gallery()).await;
            assert_eq!(key_day(&edge.h).as_deref(), Some("2026-06-02"), "{case}");
            // Only a view after the end of the window asks again.
            let asked_again = (after_ms >= 50_000).then_some(next_day + after_ms);
            assert_eq!(
                edge.requests,
                [before].into_iter().chain(asked_again).collect::<Vec<_>>(),
                "{case}"
            );
            edge.assert_one_request_a_minute();

            let end = next_day + DAY_MS + late_ms;
            edge.run_until(end - 1);
            assert_eq!(key_day(&edge.h).as_deref(), Some("2026-06-02"), "{case}");
            edge.run_until(end);
            assert_eq!(key_day(&edge.h), None, "{case}");
            // The end of each day, and at most once the end of the window.
            assert!((2..=3).contains(&edge.alarms_run), "{case}: {}", edge.alarms_run);
        }
    }
}

/// xorshift64: the same numbers in every run.
struct Random(u64);

impl Random {
    /// A number from 0 to `end`, exclusive.
    fn below(&mut self, end: i64) -> i64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        i64::try_from(self.0 % u64::try_from(end).unwrap()).unwrap()
    }
}

#[tokio::test]
async fn audit_45_random_views_over_40_days_leave_nothing_overdue() {
    let start = midnight("2026-06-01");
    let bodies = [gallery(), json!({ "page": "gallery", "project": "not-published" })];
    for late_ms in [0, 20_000, 55_000] {
        let mut random = Random(0x2026_0601_4500_0001);
        let mut edge = Edge::new(late_ms);
        // Views that started a day in a window of the day before.
        let mut started_over_midnight = 0;
        let mut silences = 0;
        let mut over_midnight = false;
        let mut now = start;
        loop {
            now += match random.below(10) {
                // No other view may cover for the one that asked for nothing.
                0..=4 if over_midnight => {
                    silences += 1;
                    DAY_MS + random.below(DAY_MS)
                }
                0..=4 => random.below(90_000),
                5..=7 => random.below(2 * 60 * MINUTE_MS),
                8 => random.below(20 * 60 * MINUTE_MS),
                // Within a minute of the next midnight.
                _ => DAY_MS - now % DAY_MS - random.below(MINUTE_MS),
            };
            if now >= start + 40 * DAY_MS {
                break;
            }
            edge.run_until(now);
            let day = format_iso_ms(now)[..10].to_owned();
            let starts_day = key_day(&edge.h).as_ref() != Some(&day);
            let body = &bodies[usize::from(random.below(4) == 0)];
            edge.view(now, body).await;
            let window = edge.h.meta.read(|r| catalog::get_rate_limit(r, TOTAL)).unwrap().unwrap();
            over_midnight = starts_day && window.window_start_ms < midnight(&day);
            started_over_midnight += usize::from(over_midnight);
        }
        edge.assert_one_request_a_minute();
        assert!(
            edge.views > 150 && started_over_midnight > silences && silences > 1,
            "{} views, {started_over_midnight} days started over midnight, {silences} silences",
            edge.views
        );
        // Each day has at most the end of its key, which is also one of rows, and of a window.
        assert!(edge.alarms_run <= 2 * 40, "{}", edge.alarms_run);

        edge.run_until(now + 31 * DAY_MS);
        assert_eq!((key_day(&edge.h), row_days(&edge.h)), (None, vec![]));
        assert_eq!(edge.alarm_ms, None);
    }
}

#[tokio::test]
async fn audit_45_the_native_tick_names_the_time_of_the_alarm_plan() {
    let tick = async |h: &WorkerHarness| {
        let report = run_alarm_tick(
            &h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, UID,
        )
        .await
        .unwrap();
        assert!(report.failures.is_empty(), "{report:?}");
        iso(report.next_alarm_ms)
    };
    // All within a day, after which the native tick has a deadline of its own.
    for (viewed, now, next) in [
        ("2026-06-01T12:00:00Z", "2026-06-01T12:00:01Z", "2026-06-02T00:00:00.000Z"),
        ("2026-06-01T23:59:50Z", "2026-06-02T00:00:00Z", "2026-06-02T00:00:50.000Z"),
        ("2026-06-01T12:00:00Z", "2026-06-30T12:00:00Z", "2026-07-01T00:00:00.000Z"),
    ] {
        let (native, edge) = (harness(viewed), harness(viewed));
        for h in [&native, &edge] {
            view(h, ADDR).await;
            h.clock.set(ms(now));
        }
        assert_eq!(tick(&native).await.as_deref(), Some(next), "{now}");
        assert_eq!(alarm(&edge, ms(now)).as_deref(), Some(next), "{now}");
        assert_eq!((key_day(&native), row_days(&native)), (key_day(&edge), row_days(&edge)), "{now}");
    }
}

// ---------------------------------------------------------------------------------------------
// Cost
// ---------------------------------------------------------------------------------------------

/// The harness's store, which records every statement.
struct Recorder<'a> {
    inner: &'a SqliteTestMeta,
    statements: Mutex<Vec<(String, Vec<SqlVal>)>>,
}

impl Recorder<'_> {
    fn record(&self, sql: &str, params: &[SqlVal]) {
        self.statements.lock().unwrap().push((sql.to_owned(), params.to_vec()));
    }
}

struct RecorderRead<'a, 'b>(&'a dyn MetaRead, &'a Recorder<'b>);
struct RecorderTx<'a, 'b>(&'a mut dyn MetaTx, &'a Recorder<'b>);

impl MetaRead for RecorderRead<'_, '_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        self.1.record(sql, params);
        self.0.query(sql, params)
    }
    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        self.1.record(sql, params);
        self.0.query_opt(sql, params)
    }
}

impl MetaRead for RecorderTx<'_, '_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        self.1.record(sql, params);
        self.0.query(sql, params)
    }
    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        self.1.record(sql, params);
        self.0.query_opt(sql, params)
    }
}

impl MetaTx for RecorderTx<'_, '_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> anyhow::Result<usize> {
        self.1.record(sql, params);
        self.0.execute(sql, params)
    }
    fn execute_batch(&mut self, sql: &str) -> anyhow::Result<()> {
        self.1.record(sql, &[]);
        self.0.execute_batch(sql)
    }
}

impl Meta for Recorder<'_> {
    fn read<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
    {
        self.inner.read(|r| f(&RecorderRead(r, self)))
    }
    fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>,
    {
        self.inner.tx(|tx| f(&mut RecorderTx(tx, self)))
    }
}

#[tokio::test]
async fn audit_45_no_deadline_scans_the_views_or_the_counters() {
    let h = harness("2026-06-01T23:59:50Z");
    let recorder = Recorder { inner: &h.meta, statements: Mutex::default() };
    let steps_of = |table: &str| -> BTreeSet<String> {
        let statements = std::mem::take(&mut *recorder.statements.lock().unwrap());
        let of_table: Vec<_> =
            statements.iter().filter(|(sql, _)| sql.contains(table)).cloned().collect();
        *recorder.statements.lock().unwrap() = statements;
        h.meta
            .read(|r| {
                let mut steps = BTreeSet::new();
                for (sql, params) in &of_table {
                    for step in r.query(&format!("EXPLAIN QUERY PLAN {sql}"), params)? {
                        steps.insert(format!("{}: {sql}", step.get_str(3)?));
                    }
                }
                Ok(steps)
            })
            .unwrap()
    };
    let assert_searches = |from: &str| {
        for (table, wanted) in [("visitor_views", "MIN(day)"), ("rate_limits", "WHERE key = ?1")] {
            let steps = steps_of(table);
            assert!(steps.iter().any(|step| step.contains(wanted)), "{from}, {table}: {steps:?}");
            for step in &steps {
                assert!(!step.contains("SCAN"), "{from}, {table}: {step}");
            }
        }
        recorder.statements.lock().unwrap().clear();
    };

    let (status, at) = dispatch(&h, &recorder, ADDR, &gallery()).await;
    assert_eq!((status, at), (204, Some(midnight("2026-06-02"))));
    assert_searches("view");

    let plan = plan_alarm_jobs(&h.engine_cfg, &recorder, midnight("2026-06-02"), UID).unwrap();
    assert_eq!(iso(plan.next_alarm_ms).as_deref(), Some("2026-06-02T00:00:50.000Z"));
    assert_searches("alarm");
}
