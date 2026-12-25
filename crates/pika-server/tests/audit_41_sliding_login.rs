//! The login limits hold in every interval: an attempt counts for the 15 minutes and the hour that
//! follow it, wherever they start, and the counters of an earlier build still refuse.

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Method, Request};
use common::test_config;
use pika::ServerRuntime;
use pika::http::router;
use pika::meta::RusqliteMeta;
use pika::runtime::{SystemClock, UlidIdGen};
use pika_backend::auth::{
    AuthError, AuthMode, BackendConfig, RL_LOGIN_GLOBAL, SETTING_PASSWORD_HASH, handle_login,
    hash_password_pbkdf2,
};
use pika_core::catalog::{
    check_rate_limit, delete_rate_limit, init_schema, prune_rate_limits_with_prefix,
    record_rate_limit_hit, refund_rate_limit_hit, set_blob_setting,
};
use pika_core::traits::{
    Clock, IdGen, Meta, MetaRead, QueryTagCounters, SqlRowCounts, with_query_tag_counters,
};
use pika_core::util::sha256_hex;
use serde_json::json;
use tempfile::TempDir;
use tower::ServiceExt;

const SECOND: i64 = 1_000;
const MINUTE: i64 = 60 * SECOND;
const HOUR: i64 = 60 * MINUTE;
const CLIENT_WINDOW: i64 = 15 * MINUTE;
const CLIENT_MAX: usize = 5;
const GLOBAL_MAX: usize = 100;

/// The time 0:00 of every test.
const START: i64 = 1_800_000_000_000;
const CLIENT: &str = "203.0.113.7";
const CLIENT_KEY: &str = "login:ip:203.0.113.7";

/// Every row of `rate_limits` by key, as `(count, window_start_ms)`.
type Rows = BTreeMap<String, (i64, i64)>;

struct FixedClock(i64);

impl Clock for FixedClock {
    fn now_ms(&self) -> i64 {
        self.0
    }
}

fn password() -> String {
    ["correct", "horse", "battery"].join("-")
}

#[derive(Debug, PartialEq)]
enum Login {
    Accepted,
    /// The password was checked and is wrong.
    Wrong,
    /// Refused with this `Retry-After`, without a check.
    Refused(u64),
}

struct Db {
    meta: RusqliteMeta,
    cfg: BackendConfig,
}

impl Db {
    fn new() -> Self {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let digest = sha256_hex(password().as_bytes());
        let cfg = BackendConfig {
            auth_mode: AuthMode::Password,
            password_hash: Some(["sha256", &digest].join("$")),
            ..BackendConfig::default()
        };
        Self { meta, cfg }
    }

    fn try_login(&self, client: &str, now: i64, password: &str) -> Result<(), AuthError> {
        self.try_login_with(&UlidIdGen, client, now, password)
    }

    fn try_login_with(
        &self,
        ids: &dyn IdGen,
        client: &str,
        now: i64,
        password: &str,
    ) -> Result<(), AuthError> {
        let body = serde_json::from_value(json!({ "password": password })).unwrap();
        let (cfg, clock) = (&self.cfg, FixedClock(now));
        handle_login(&self.meta, cfg, &clock, ids, client, None, body)
            .map(|session| assert!(session.is_some(), "a login stores a session"))
    }

    fn login(&self, client: &str, now: i64, password: &str) -> Login {
        match self.try_login(client, now, password) {
            Ok(()) => Login::Accepted,
            Err(e) => match (e.status, e.error, e.retry_after_secs) {
                (401, "invalid_password", None) => Login::Wrong,
                (429, "too_many_attempts", Some(secs)) => Login::Refused(secs),
                other => panic!("unexpected answer {other:?}"),
            },
        }
    }

    fn guess(&self, client: &str, now: i64) -> Login {
        self.login(client, now, "wrong")
    }

    fn fail(&self, client: &str, now: i64) {
        assert_eq!(self.guess(client, now), Login::Wrong, "{client} at {}", now - START);
    }

    fn rows(&self) -> Rows {
        rows_of(&self.meta)
    }

    fn write(&self, key: &str, count: i64, window_start_ms: i64) {
        write_row(&self.meta, key, count, window_start_ms);
    }

    /// Writes the rows of `n` attempts at `time`.
    fn write_attempts(&self, limit: &str, n: usize, time: i64) {
        for i in 0..n {
            self.write(&format!("{limit}#{time}-{i}"), 1, time);
        }
    }

    fn execute(&self, sql: &str) {
        self.meta
            .with_immediate_tx(|tx| Ok(tx.execute_batch(sql)?))
            .unwrap();
    }

    /// Leaves only the rows of single attempts, so that they alone decide.
    fn drop_counters(&self) {
        self.execute("DELETE FROM rate_limits WHERE instr(key, '#') = 0");
    }
}

fn rows_of(meta: &RusqliteMeta) -> Rows {
    meta.with_reader(|conn| {
        let mut stmt = conn.prepare("SELECT key, count, window_start_ms FROM rate_limits")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?;
        Ok(rows.collect::<Result<_, _>>()?)
    })
    .unwrap()
}

fn write_row(meta: &RusqliteMeta, key: &str, count: i64, window_start_ms: i64) {
    meta.with_immediate_tx(|tx| {
        tx.execute(
            "INSERT INTO rate_limits (key, count, window_start_ms) VALUES (?1, ?2, ?3)",
            (key, count, window_start_ms),
        )?;
        Ok(())
    })
    .unwrap();
}

/// The ids of the attempts that `limit` holds, with their times.
fn attempts(rows: &Rows, limit: &str) -> BTreeMap<String, i64> {
    let prefix = format!("{limit}#");
    rows.iter()
        .filter_map(|(key, (count, time))| {
            let id = key.strip_prefix(&prefix)?;
            assert_eq!(*count, 1, "{key}");
            Some((id.to_owned(), *time))
        })
        .collect()
}

/// One of many clients that share no limit but the global one.
fn client(i: usize) -> String {
    format!("198.51.{}.{}", i / 250, i % 250 + 1)
}

/// No interval of `window` holds more than `max` of `times`, which are in order.
fn assert_within_limit(times: &[i64], max: usize, window: i64) {
    for run in times.windows(max + 1) {
        assert!(run[max] - run[0] >= window, "{} checks since {}", max + 1, run[0] - START);
    }
}

#[test]
fn audit_41_a_client_gets_no_new_guesses_when_a_fixed_window_would_end() {
    let db = Db::new();
    db.fail(CLIENT, START);
    for _ in 0..4 {
        db.fail(CLIENT, START + 14 * MINUTE + 59 * SECOND);
    }
    let now = START + 15 * MINUTE + SECOND;
    db.fail(CLIENT, now);
    assert_eq!(db.guess(CLIENT, now), Login::Refused(898));
    assert_eq!(db.login(CLIENT, now, &password()), Login::Refused(898));
}

#[test]
fn audit_41_the_global_limit_holds_in_an_hour_that_begins_later() {
    let db = Db::new();
    let mut checked = vec![START];
    checked.extend((1..100).map(|i| START + HOUR - MINUTE + i * 500));
    for (i, time) in checked.iter().enumerate() {
        db.fail(&client(i), *time);
    }

    // The failure at the start of the hour has just left the interval; the other 99 have not.
    let next = START + HOUR;
    db.fail(&client(100), next);
    checked.push(next);
    assert_eq!(db.guess(&client(101), next), Login::Refused(3_541));

    let mut refused = 0;
    for (i, time) in (102..).zip((next..next + 2 * HOUR).step_by(10_000)) {
        match db.guess(&client(i), time) {
            Login::Wrong => checked.push(time),
            Login::Refused(_) => refused += 1,
            Login::Accepted => panic!("a wrong password was accepted"),
        }
    }
    assert!(checked.len() > 200 && refused > 300, "{} checked, {refused} refused", checked.len());
    assert_within_limit(&checked, GLOBAL_MAX, HOUR);
}

#[test]
fn audit_41_counters_of_an_earlier_build_still_refuse() {
    for (key, count, secs) in [(CLIENT_KEY, 5, 840), (RL_LOGIN_GLOBAL, 100, 3_540)] {
        let db = Db::new();
        db.write(key, count, START - MINUTE);
        let before = db.rows();
        for guess in [password(), "wrong".to_owned()] {
            assert_eq!(db.login(CLIENT, START, &guess), Login::Refused(secs), "{key}");
        }
        assert_eq!(db.rows(), before, "{key}");
    }
}

#[test]
fn audit_41_failures_counted_by_two_builds_add_up() {
    let db = Db::new();
    db.write(CLIENT_KEY, 3, START - MINUTE);
    db.write(RL_LOGIN_GLOBAL, 3, START - MINUTE);
    db.fail(CLIENT, START);
    db.fail(CLIENT, START);
    let rows = db.rows();
    assert_eq!((rows[CLIENT_KEY], rows[RL_LOGIN_GLOBAL]), ((5, START - MINUTE), (5, START - MINUTE)));
    assert_eq!(db.guess(CLIENT, START), Login::Refused(840));
}

#[test]
fn audit_41_a_failure_stores_one_row_per_limit_and_both_counters() {
    let db = Db::new();
    for i in 0..3 {
        db.fail(CLIENT, START + i);
    }
    let rows = db.rows();
    let of_client = attempts(&rows, CLIENT_KEY);
    assert_eq!(of_client.values().copied().collect::<Vec<_>>(), [START, START + 1, START + 2]);
    assert!(of_client.keys().all(|id| id.len() == 26), "{of_client:?}");
    assert_eq!(attempts(&rows, RL_LOGIN_GLOBAL), of_client, "both rows of an attempt share its id");
    assert_eq!((rows[CLIENT_KEY], rows[RL_LOGIN_GLOBAL]), ((3, START), (3, START)));
    assert_eq!(rows.len(), 8);
}

#[test]
fn audit_41_a_login_leaves_every_row_of_other_clients() {
    let db = Db::new();
    // One client that only an earlier build counted, and two with rows of their own.
    db.write("login:ip:198.51.100.200", 5, START - MINUTE);
    db.write(RL_LOGIN_GLOBAL, 5, START - MINUTE);
    for (i, other) in ["203.0.113.70", "203.0.113.8"].iter().enumerate() {
        db.fail(other, START + i as i64);
    }
    for i in 0..3 {
        db.fail(CLIENT, START + 10 + i);
    }

    let mut expected = db.rows();
    assert_eq!(db.login(CLIENT, START + MINUTE, &password()), Login::Accepted);
    // Its earlier failures stay in the global limit; only the attempt itself is taken back.
    expected.retain(|key, _| key != CLIENT_KEY && !key.starts_with(&format!("{CLIENT_KEY}#")));
    assert_eq!(db.rows(), expected);
    assert_eq!(attempts(&expected, RL_LOGIN_GLOBAL).len(), 5);
    assert_eq!(expected[RL_LOGIN_GLOBAL], (10, START - MINUTE));

    for i in 0..5 {
        db.fail(CLIENT, START + 2 * MINUTE + i);
    }
    assert!(matches!(db.guess(CLIENT, START + 3 * MINUTE), Login::Refused(_)));
}

#[test]
fn audit_41_an_attempt_whose_session_cannot_be_stored_keeps_its_rows() {
    let db = Db::new();
    db.execute(
        "CREATE TRIGGER refuse_session BEFORE INSERT ON auth_sessions
         BEGIN SELECT RAISE(ABORT, 'refused'); END;",
    );
    let err = db.try_login(CLIENT, START, &password()).unwrap_err();
    assert_eq!((err.status, err.error), (500, "internal_error"));
    let rows = db.rows();
    for limit in [CLIENT_KEY, RL_LOGIN_GLOBAL] {
        assert_eq!(attempts(&rows, limit).into_values().collect::<Vec<_>>(), [START], "{limit}");
        assert_eq!(rows[limit], (1, START), "{limit}");
    }
}

/// SplitMix64, so that every run generates the same sequences.
struct Random(u64);

impl Random {
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        (z ^ (z >> 31)) % n
    }

    fn millis(&mut self, n: i64) -> i64 {
        self.below(n as u64) as i64
    }
}

/// What the limits promise, kept as the times of the failed checks.
#[derive(Default)]
struct Model {
    /// The failures of each client since its last successful login.
    by_client: BTreeMap<String, Vec<i64>>,
    all: Vec<i64>,
}

impl Model {
    fn client_is_full(&self, client: &str, now: i64) -> bool {
        let times = self.by_client.get(client).map_or(&[][..], Vec::as_slice);
        times.iter().filter(|time| now - **time < CLIENT_WINDOW).count() >= CLIENT_MAX
    }

    fn all_is_full(&self, now: i64) -> bool {
        self.all.iter().filter(|time| now - **time < HOUR).count() >= GLOBAL_MAX
    }

    fn refuses(&self, client: &str, now: i64) -> bool {
        self.client_is_full(client, now) || self.all_is_full(now)
    }

    fn fail(&mut self, client: &str, now: i64) {
        self.by_client.entry(client.to_owned()).or_default().push(now);
        self.all.push(now);
    }

    fn succeed(&mut self, client: &str) {
        let times = self.by_client.remove(client).unwrap_or_default();
        assert_within_limit(&times, CLIENT_MAX, CLIENT_WINDOW);
    }
}

#[test]
fn audit_41_generated_logins_match_a_model_of_the_limits() {
    // How often each kind of answer came up, so that the sequences are known to reach them all.
    let (mut accepted, mut full_client, mut full_global, mut retried) = (0, 0, 0, 0);
    for seed in [41, 42, 43, 44] {
        let (db, mut random, mut model) = (Db::new(), Random(seed), Model::default());
        let mut now = START;
        while now < START + 6 * HOUR {
            now += match random.below(10) {
                0..=3 => 0,
                4..=6 => random.millis(2 * SECOND),
                7..=8 => random.millis(40 * SECOND),
                _ => random.millis(4 * MINUTE),
            };
            // Low numbers come up more often, so that some clients use up their own limit.
            let client = client(random.below(16).min(random.below(16)) as usize);
            let guess = if random.below(8) == 0 { password() } else { "wrong".to_owned() };
            let at = format!("seed {seed}, {client} at {}", now - START);

            let refused = model.refuses(&client, now);
            match db.login(&client, now, &guess) {
                Login::Accepted => {
                    assert!(!refused, "{at}");
                    model.succeed(&client);
                    accepted += 1;
                }
                Login::Wrong => {
                    assert!(!refused, "{at}");
                    model.fail(&client, now);
                }
                Login::Refused(secs) => {
                    assert!(refused, "{at}");
                    full_client += u32::from(model.client_is_full(&client, now));
                    full_global += u32::from(model.all_is_full(now));

                    let end = now + secs as i64 * SECOND;
                    assert!(model.refuses(&client, end - SECOND), "{at}: {secs} s is too long");
                    assert!(!model.refuses(&client, end), "{at}: {secs} s is too short");
                    let early = db.guess(&client, end - SECOND);
                    assert!(matches!(early, Login::Refused(_)), "{at}: {early:?}");
                    if random.below(12) == 0 {
                        now = end;
                        assert_eq!(db.guess(&client, now), Login::Wrong, "{at}: after {secs} s");
                        model.fail(&client, now);
                        retried += 1;
                    }
                }
            }
        }
        for times in model.by_client.values() {
            assert_within_limit(times, CLIENT_MAX, CLIENT_WINDOW);
        }
        assert_within_limit(&model.all, GLOBAL_MAX, HOUR);
    }
    let reached = [accepted, full_client, full_global, retried];
    assert!(reached.iter().all(|n| *n >= 20), "{reached:?}");
}

/// The longest wait of the two fixed-window counters, the only limits an earlier build knows.
fn wait_of_counters(
    r: &dyn MetaRead,
    client_key: &str,
    now: i64,
) -> anyhow::Result<Option<i64>> {
    let client = check_rate_limit(r, client_key, now, CLIENT_WINDOW, CLIENT_MAX as i64)?;
    let all = check_rate_limit(r, RL_LOGIN_GLOBAL, now, HOUR, GLOBAL_MAX as i64)?;
    Ok(client.max(all))
}

/// One login as the build that stored only counters handles it. Returns whether it was checked.
fn login_by_earlier_build(meta: &RusqliteMeta, client_key: &str, now: i64, correct: bool) -> bool {
    meta.tx(|tx| {
        if wait_of_counters(tx, client_key, now)?.is_some() {
            return Ok(false);
        }
        prune_rate_limits_with_prefix(tx, "login:ip:%", now - CLIENT_WINDOW)?;
        record_rate_limit_hit(tx, client_key, now, CLIENT_WINDOW)?;
        let global = record_rate_limit_hit(tx, RL_LOGIN_GLOBAL, now, HOUR)?;
        if correct {
            delete_rate_limit(tx, client_key)?;
            refund_rate_limit_hit(tx, RL_LOGIN_GLOBAL, global.window_start_ms)?;
        }
        Ok(true)
    })
    .unwrap()
}

fn window_of(limit: &str) -> i64 {
    if limit == RL_LOGIN_GLOBAL { HOUR } else { CLIENT_WINDOW }
}

/// How long the stored attempts, as `(limit, time)`, refuse for `limit`.
fn wait_of_attempts(stored: &[(String, i64)], limit: &str, max: usize, now: i64) -> Option<i64> {
    let mut waits: Vec<i64> = stored
        .iter()
        .filter(|(of, _)| of == limit)
        .map(|(_, time)| time + window_of(limit) - now)
        .filter(|wait| *wait > 0)
        .collect();
    waits.sort_unstable();
    // One guess is allowed as soon as fewer than `max` attempts are left.
    waits.len().checked_sub(max).map(|surplus| waits[surplus])
}

/// Two builds share a database, and the clock jumps both ways. The attempts have to match the rules
/// row for row, and the counters those of a second database that only the earlier build writes.
#[test]
fn audit_41_two_builds_and_a_jumping_clock_leave_exactly_the_expected_rows() {
    let (mut accepted, mut only_attempts, mut only_counters, mut both, mut back) = (0, 0, 0, 0, 0);
    for seed in [1, 2] {
        let (db, earlier, mut random) = (Db::new(), Db::new(), Random(seed));
        let mut stored: Vec<(String, i64)> = Vec::new();
        let mut now = START;
        for step in 0..1_200 {
            now += match random.below(80) {
                0 => {
                    back += 1;
                    -random.millis(20 * MINUTE)
                }
                // To the millisecond in which an attempt leaves its limit, or the one before.
                1..=4 => {
                    let of_client = random.below(2) == 0;
                    let next = stored.iter().find(|(limit, time)| {
                        (limit != RL_LOGIN_GLOBAL) == of_client && time + window_of(limit) > now
                    });
                    let left = next.map_or(0, |(limit, time)| time + window_of(limit) - now);
                    (left - random.millis(2)).max(0)
                }
                5..=8 => random.millis(5 * MINUTE),
                9..=28 => random.millis(MINUTE),
                29..=50 => random.millis(2 * SECOND),
                _ => 0,
            };
            let client = client(random.below(16).min(random.below(16)) as usize);
            let client_key = format!("login:ip:{client}");
            let correct = random.below(8) == 0;
            let at = format!("seed {seed}, step {step}, {client} at {}", now - START);

            if random.below(4) == 0 {
                let checked = login_by_earlier_build(&earlier.meta, &client_key, now, correct);
                assert_eq!(
                    login_by_earlier_build(&db.meta, &client_key, now, correct),
                    checked,
                    "{at}"
                );
                if checked {
                    // Its pattern for the clients' counters also matches their attempts.
                    stored.retain(|(limit, time)| {
                        limit == RL_LOGIN_GLOBAL || now - time < CLIENT_WINDOW
                    });
                }
            } else {
                let by_attempts = wait_of_attempts(&stored, &client_key, CLIENT_MAX, now)
                    .max(wait_of_attempts(&stored, RL_LOGIN_GLOBAL, GLOBAL_MAX, now));
                let by_counters =
                    earlier.meta.read(|r| wait_of_counters(r, &client_key, now)).unwrap();
                let expected = match by_attempts.max(by_counters) {
                    Some(ms) => Login::Refused((ms as u64).div_ceil(1_000)),
                    None if correct => Login::Accepted,
                    None => Login::Wrong,
                };
                let guess = if correct { password() } else { "wrong".to_owned() };
                assert_eq!(db.login(&client, now, &guess), expected, "{at}");

                match (by_attempts, by_counters) {
                    (Some(_), None) => only_attempts += 1,
                    (None, Some(_)) => only_counters += 1,
                    (Some(_), Some(_)) => both += 1,
                    (None, None) => {
                        assert!(login_by_earlier_build(&earlier.meta, &client_key, now, correct));
                        stored.retain(|(limit, time)| now - time < window_of(limit));
                        if correct {
                            stored.retain(|(limit, _)| *limit != client_key);
                            accepted += 1;
                        } else {
                            stored.push((client_key, now));
                            stored.push((RL_LOGIN_GLOBAL.to_owned(), now));
                        }
                    }
                }
            }

            let mut counters = db.rows();
            let mut found = Vec::new();
            for (key, (count, time)) in &counters {
                if let Some((limit, id)) = key.split_once('#') {
                    assert_eq!(*count, 1, "{at}: {key}");
                    let global = counters.get(&format!("{RL_LOGIN_GLOBAL}#{id}"));
                    assert_eq!(global, Some(&(1, *time)), "{at}: {key}");
                    found.push((limit.to_owned(), *time));
                }
            }
            counters.retain(|key, _| !key.contains('#'));
            let mut expected = stored.clone();
            expected.sort_unstable();
            found.sort_unstable();
            assert_eq!(found, expected, "{at}");
            assert_eq!(counters, earlier.rows(), "{at}");
            assert!(found.len() <= 2 * GLOBAL_MAX, "{at}: {} attempts", found.len());
        }
    }
    let reached = [accepted, only_attempts, only_counters, both, back];
    assert!(reached.iter().all(|n| *n >= 20), "{reached:?}");
}

#[test]
fn audit_41_parallel_logins_share_the_guess_that_a_limit_has_left() {
    let now = START + HOUR;
    for (limit, max) in [(CLIENT_KEY, CLIENT_MAX), (RL_LOGIN_GLOBAL, GLOBAL_MAX)] {
        let db = Db::new();
        db.write_attempts(limit, 1, now - window_of(limit) - SECOND);
        db.write_attempts(limit, max - 1, now - MINUTE);
        // Each request read the clock at a slightly different time.
        let answers: Vec<Login> = std::thread::scope(|scope| {
            let logins: Vec<_> = (0..16)
                .map(|i| {
                    let db = &db;
                    let one_client = limit == CLIENT_KEY;
                    let client = if one_client { CLIENT.to_owned() } else { client(i) };
                    scope.spawn(move || db.guess(&client, now - i as i64))
                })
                .collect();
            logins.into_iter().map(|login| login.join().unwrap()).collect()
        });
        let checked = answers.iter().filter(|answer| **answer == Login::Wrong).count();
        assert_eq!(checked, 1, "{limit}: {answers:?}");
        assert_eq!(attempts(&db.rows(), limit).len(), max, "{limit}");
    }
}

/// Calls `during` between the count of an attempt, which draws the first id, and its session, which
/// draws the next ones.
struct DuringCheck<F> {
    drawn: AtomicUsize,
    during: F,
}

impl<F: Fn() + Send + Sync> IdGen for DuringCheck<F> {
    fn random_u128(&self) -> u128 {
        if self.drawn.fetch_add(1, Ordering::Relaxed) == 1 {
            (self.during)();
        }
        UlidIdGen.random_u128()
    }
}

#[test]
fn audit_41_overlapping_logins_take_back_only_their_own_attempts() {
    let db = Db::new();
    db.fail(CLIENT, START);
    let other = "203.0.113.70";
    let ids = DuringCheck {
        drawn: AtomicUsize::new(0),
        during: || {
            let limits = [CLIENT_KEY, RL_LOGIN_GLOBAL];
            let counted = limits.map(|limit| attempts(&db.rows(), limit).len());
            assert_eq!(counted, [2, 2], "the first login is counted, and not yet taken back");
            db.fail(CLIENT, START + 2);
            assert_eq!(db.login(CLIENT, START + 3, &password()), Login::Accepted);
            db.fail(CLIENT, START + 4);
            db.fail(other, START + 5);
        },
    };
    db.try_login_with(&ids, CLIENT, START + 1, &password()).unwrap();
    assert!(ids.drawn.load(Ordering::Relaxed) > 1);

    let rows = db.rows();
    let times = |limit: &str| attempts(&rows, limit).into_values().collect::<BTreeSet<_>>();
    assert_eq!(times(CLIENT_KEY), BTreeSet::new());
    assert_eq!(times("login:ip:203.0.113.70"), BTreeSet::from([START + 5]));
    assert_eq!(times(RL_LOGIN_GLOBAL), BTreeSet::from([START, START + 2, START + 4, START + 5]));
    assert_eq!(rows.get(CLIENT_KEY), None);
    assert_eq!(rows[RL_LOGIN_GLOBAL], (4, START));
}

/// Draws the same random part for every id.
struct SameIds;

impl IdGen for SameIds {
    fn random_u128(&self) -> u128 {
        7
    }
}

#[test]
fn audit_41_an_attempt_whose_id_is_taken_fails_without_a_check() {
    let db = Db::new();
    let first = db.try_login_with(&SameIds, CLIENT, START, "wrong").unwrap_err();
    assert_eq!((first.status, first.error), (401, "invalid_password"));
    let before = db.rows();
    // The other client collides only in the global limit.
    for client in [CLIENT, "203.0.113.8"] {
        for guess in [password(), "wrong".to_owned()] {
            let err = db.try_login_with(&SameIds, client, START, &guess).unwrap_err();
            assert_eq!((err.status, err.error), (500, "internal_error"), "{client}");
            assert_eq!(db.rows(), before, "{client}");
        }
    }
}

#[test]
fn audit_41_counting_reads_only_the_rows_of_its_own_limits() {
    // The work of one refused login while `others` rows of each other limit are stored.
    let work = |limit: &str, max: usize, others: usize| -> SqlRowCounts {
        let db = Db::new();
        db.write_attempts(limit, max, START - MINUTE);
        for other in ["login:ip:203.0.113.6", "login:ip:203.0.113.70", "rtc_ice", "ws:conn"] {
            // Older and newer than the attempts that decide.
            db.write_attempts(other, others, START - 2 * MINUTE);
            db.write_attempts(other, others, START);
        }
        let counters = Arc::new(QueryTagCounters::new());
        let answer = with_query_tag_counters(Arc::clone(&counters), || db.guess(CLIENT, START));
        assert!(matches!(answer, Login::Refused(_)), "{limit}: {answer:?}");
        counters.totals()
    };
    for (limit, max) in [(CLIENT_KEY, CLIENT_MAX), (RL_LOGIN_GLOBAL, GLOBAL_MAX)] {
        let few = work(limit, max, 1);
        assert!(few.vm_steps > 0, "{few:?}");
        assert_eq!(few.fullscan_steps, 0, "{limit}");
        assert_eq!(work(limit, max, 300), few, "{limit}");
    }
}

#[test]
fn audit_41_the_longest_wait_is_reported() {
    // The ages of a limit that is used up, with the seconds it still refuses; 0 when it is unused.
    let client_ages = [(0, 0), (MINUTE, 840), (14 * MINUTE, 60)];
    let global_ages = [(0, 0), (MINUTE, 3_540), (50 * MINUTE, 600), (59 * MINUTE, 60)];
    let db = Db::new();
    for client_rows in client_ages {
        for client_counter in client_ages {
            for global_rows in global_ages {
                for global_counter in global_ages {
                    db.execute("DELETE FROM rate_limits");
                    for (limit, max, (age, secs)) in [
                        (CLIENT_KEY, CLIENT_MAX, client_rows),
                        (RL_LOGIN_GLOBAL, GLOBAL_MAX, global_rows),
                    ] {
                        db.write_attempts(limit, if secs > 0 { max } else { 0 }, START - age);
                    }
                    for (limit, max, (age, secs)) in [
                        (CLIENT_KEY, CLIENT_MAX, client_counter),
                        (RL_LOGIN_GLOBAL, GLOBAL_MAX, global_counter),
                    ] {
                        if secs > 0 {
                            db.write(limit, max as i64, START - age);
                        }
                    }
                    let waits = [client_rows, client_counter, global_rows, global_counter];
                    let longest = waits.iter().map(|(_, secs)| *secs).max().unwrap();
                    let expected =
                        if longest > 0 { Login::Refused(longest) } else { Login::Wrong };
                    assert_eq!(db.guess(CLIENT, START), expected, "{waits:?}");
                }
            }
        }
    }
}

#[test]
fn audit_41_the_wait_ends_when_the_fifth_newest_attempt_leaves() {
    let db = Db::new();
    // More than five can count at once, for example after the clock went back.
    for minutes in [14, 12, 10, 8, 6, 4, 2] {
        db.write_attempts(CLIENT_KEY, 1, START - minutes * MINUTE);
    }
    assert_eq!(db.guess(CLIENT, START), Login::Refused(300));
    assert_eq!(db.guess(CLIENT, START + 300 * SECOND - 1), Login::Refused(1));
    db.fail(CLIENT, START + 300 * SECOND);
}

#[test]
fn audit_41_a_refused_login_leaves_the_table_as_it_was() {
    for (limit, max) in [(CLIENT_KEY, CLIENT_MAX), (RL_LOGIN_GLOBAL, GLOBAL_MAX)] {
        let db = Db::new();
        db.write_attempts(limit, max, START - MINUTE);
        db.write_attempts("login:ip:198.51.100.1", 3, START - CLIENT_WINDOW);
        db.write_attempts(CLIENT_KEY, 2, START - HOUR);
        db.write_attempts(RL_LOGIN_GLOBAL, 3, START - 2 * HOUR);
        db.write("login:ip:198.51.100.1", 3, START - CLIENT_WINDOW);
        db.write(CLIENT_KEY, 5, START - HOUR);
        db.write(RL_LOGIN_GLOBAL, 100, START - 2 * HOUR);
        db.write("rtc_ice", 3, START - 2 * HOUR);
        let before = db.rows();
        for guess in [password(), "wrong".to_owned()] {
            assert!(matches!(db.login(CLIENT, START, &guess), Login::Refused(_)), "{limit}");
            assert_eq!(db.rows(), before, "{limit}");
        }
    }
}

#[test]
fn audit_41_an_attempt_prunes_only_rows_that_no_longer_count() {
    let db = Db::new();
    let other = "login:ip:198.51.100.1";
    let rows = [
        (format!("{CLIENT_KEY}#ended"), CLIENT_WINDOW, false),
        (format!("{CLIENT_KEY}#live"), CLIENT_WINDOW - 1, true),
        (format!("{other}#ended"), CLIENT_WINDOW, false),
        (format!("{other}#live"), CLIENT_WINDOW - 1, true),
        (format!("{RL_LOGIN_GLOBAL}#ended"), HOUR, false),
        (format!("{RL_LOGIN_GLOBAL}#live"), HOUR - 1, true),
        (format!("{RL_LOGIN_GLOBAL}#recent"), 20 * MINUTE, true),
        (format!("{RL_LOGIN_GLOBAL}#future"), -MINUTE, true),
        ("rtc_ice".to_owned(), 2 * HOUR, true),
    ];
    for (key, age, _) in &rows {
        db.write(key, 1, START - age);
    }
    db.fail(CLIENT, START);

    let after = db.rows();
    for (key, age, stays) in &rows {
        assert_eq!(after.get(key), stays.then_some(&(1, START - age)), "{key}");
    }
    let kept = rows.iter().filter(|(_, _, stays)| *stays).count();
    assert_eq!(after.len(), kept + 4, "the attempt adds two rows and two counters: {after:?}");
}

#[test]
fn audit_41_a_clock_that_goes_back_does_not_open_the_limits() {
    let db = Db::new();
    for _ in 0..5 {
        db.fail(CLIENT, START);
    }
    let back = START - 10 * MINUTE;
    assert_eq!(db.guess(CLIENT, back), Login::Refused(1_500));
    db.drop_counters();
    assert_eq!(db.guess(CLIENT, back), Login::Refused(1_500), "by the rows alone");
    db.write_attempts(RL_LOGIN_GLOBAL, 95, START);
    assert_eq!(db.guess("203.0.113.8", back), Login::Refused(4_200), "by the global rows alone");
    db.fail(CLIENT, START + HOUR);
}

#[test]
fn audit_41_clients_are_told_apart_by_their_whole_address() {
    for (full, same, others) in [
        ("203.0.113.70", "::ffff:203.0.113.70", ["203.0.113.7", "203.0.113.71"]),
        ("203.0.113.7", "::ffff:203.0.113.7", ["203.0.113.70", "203.0.113.77"]),
        ("::ffff:203.0.113.7", "203.0.113.7", ["203.0.113.70", "::ffff:203.0.113.78"]),
        ("2001:db8:0:1::1", "2001:db8:0:1:ffff::2", ["2001:db8:0:10::1", "2001:db8::1"]),
        ("2001:db8:0:10::1", "2001:db8:0:10::2", ["2001:db8:0:1::1", "2001:db8:0:100::1"]),
    ] {
        let db = Db::new();
        for i in 0..5 {
            db.fail(if i % 2 == 0 { full } else { same }, START);
        }
        db.drop_counters();
        for address in [full, same] {
            assert_eq!(db.guess(address, START), Login::Refused(900), "{address}");
        }
        for other in others {
            db.fail(other, START);
            assert_eq!(db.login(other, START, &password()), Login::Accepted, "{other}");
        }
        db.drop_counters();
        assert_eq!(db.guess(full, START), Login::Refused(900), "{full} after other logins");
    }
}

/// Polls `cond`; the generous deadline only keeps a broken server from hanging the test.
async fn wait_until(what: &str, cond: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(120);
    while !cond() {
        assert!(Instant::now() < deadline, "timed out waiting until {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_41_a_correct_login_dropped_during_its_check_keeps_its_rows() {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.auth = pika::config::AuthMode::Password;
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    // Enough iterations that the check outlasts many polls of the table.
    let hash = hash_password_pbkdf2(&password(), &UlidIdGen, 200_000);
    user.meta.tx(|tx| set_blob_setting(tx, SETTING_PASSWORD_HASH, hash.as_bytes())).unwrap();
    let free_checks = rt.password_checks.available_permits();

    let peer: SocketAddr = format!("{CLIENT}:1000").parse().unwrap();
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/login")
        .extension(ConnectInfo(peer))
        .header("content-type", "application/json")
        .body(Body::from(json!({ "password": password() }).to_string()))
        .unwrap();
    let login = tokio::spawn(router(rt.app_state()).oneshot(req));
    wait_until("the attempt is stored", || !rows_of(&user.meta).is_empty()).await;
    login.abort();
    assert!(login.await.expect_err("the check ended too early").is_cancelled());
    wait_until("the check ends", || rt.password_checks.available_permits() == free_checks).await;

    let rows = rows_of(&user.meta);
    let of_client = attempts(&rows, CLIENT_KEY);
    assert_eq!(of_client.len(), 1);
    assert_eq!(attempts(&rows, RL_LOGIN_GLOBAL), of_client);
    assert_eq!((rows[CLIENT_KEY].0, rows[RL_LOGIN_GLOBAL].0), (1, 1));
    rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_41_a_restart_clears_attempts_and_counters_of_every_user() {
    let dir = TempDir::new().unwrap();
    let now = SystemClock.now_ms();
    let others = Rows::from([
        ("rtc_ice".to_owned(), (3, now)),
        ("ws:login:c1".to_owned(), (2, now)),
    ]);
    let users = ["alice", "default"];
    let rows = |rt: &ServerRuntime, uid: &str| rows_of(&rt.users.get_or_open(uid).unwrap().meta);

    let rt = ServerRuntime::open(test_config(&dir)).unwrap();
    for uid in users {
        let meta = &rt.users.get_or_open(uid).unwrap().meta;
        for (key, (count, start)) in &others {
            write_row(meta, key, *count, *start);
        }
        for limit in [CLIENT_KEY, "login:ip:2001:db8:0:1::/64", RL_LOGIN_GLOBAL] {
            write_row(meta, limit, 5, now);
            // One attempt that ended long ago, one that counts, and one from the future.
            for time in [START - 10_000 * HOUR, now, now + HOUR] {
                write_row(meta, &format!("{limit}#{time}"), 1, time);
            }
        }
        assert_eq!(rows(&rt, uid).len(), others.len() + 12, "{uid}");
    }
    rt.shutdown().await;
    drop(rt);

    let rt = ServerRuntime::open(test_config(&dir)).unwrap();
    let known: BTreeSet<String> = rt.users.known_uids().unwrap().into_iter().collect();
    assert_eq!(known, users.map(str::to_owned).into());
    for uid in users {
        assert_eq!(rows(&rt, uid), others, "{uid}");
    }
    rt.shutdown().await;
}
