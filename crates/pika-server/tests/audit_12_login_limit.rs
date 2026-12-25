//! Login limit contracts of the native server: parallel requests get no more guesses than the
//! limits allow, few password checks run at once, and a restart starts without login counters.

mod common;

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Method, Request};
use common::{json_body, send, test_config};
use futures_util::stream;
use pika::ServerRuntime;
use pika::config::AuthMode;
use pika::http::router;
use pika::runtime::{SystemClock, UlidIdGen};
use pika::users::UserHandle;
use pika_backend::auth::{
    AuthMode as BackendAuthMode, BackendConfig, LOGIN_GLOBAL_WINDOW_MS, LOGIN_IP_WINDOW_MS,
    RL_LOGIN_GLOBAL, SETTING_PASSWORD_HASH, handle_login, hash_password_pbkdf2,
};
use pika_core::catalog::{
    RateLimitRow, get_rate_limit, record_rate_limit_hit, refund_rate_limit_hit, set_blob_setting,
};
use pika_core::traits::{Clock, Meta};
use pika_core::util::base64url_encode;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tower::ServiceExt;

const CLIENT: &str = "203.0.113.7:1000";
const CLIENT_KEY: &str = "login:ip:203.0.113.7";
const OTHER_CLIENT: &str = "203.0.113.8:1000";
const OTHER_CLIENT_KEY: &str = "login:ip:203.0.113.8";

/// Enough iterations that one check outlasts many polls of the database.
const SLOW: u32 = 1_000_000;

fn password() -> String {
    ["correct", "horse", "battery"].join("-")
}

/// A supported login hash that no known password matches.
fn unmatched_hash(iterations: u32) -> String {
    let (salt, digest) = (base64url_encode(&[1; 16]), base64url_encode(&[2; 32]));
    ["pbkdf2_sha256", &iterations.to_string(), &salt, &digest].join("$")
}

struct Answer {
    status: u16,
    headers: HeaderMap,
    body: Value,
}

struct LoginServer {
    rt: ServerRuntime,
    app: Router,
}

/// Counter rows by key, as `(count, window_start_ms)`.
type Counters = BTreeMap<String, (i64, i64)>;

impl LoginServer {
    /// Serves `dir` in password mode with `password()` configured.
    fn start(dir: &TempDir) -> Self {
        Self::open(dir, Some(password()))
    }

    /// Serves `dir` in password mode with `hash` stored for the default user.
    fn start_with_hash(dir: &TempDir, hash: &str) -> Self {
        let srv = Self::open(dir, None);
        srv.store_hash("default", hash);
        srv
    }

    fn open(dir: &TempDir, configured: Option<String>) -> Self {
        let mut cfg = test_config(dir);
        cfg.auth = AuthMode::Password;
        cfg.password = configured;
        let rt = ServerRuntime::open(cfg).unwrap();
        let app = router(rt.app_state());
        Self { rt, app }
    }

    fn user(&self, uid: &str) -> Arc<UserHandle> {
        self.rt.users.get_or_open(uid).unwrap()
    }

    fn store_hash(&self, uid: &str, hash: &str) {
        self.user(uid)
            .meta
            .tx(|tx| set_blob_setting(tx, SETTING_PASSWORD_HASH, hash.as_bytes()))
            .unwrap();
    }

    /// Every row of `rate_limits`.
    fn rows(&self, uid: &str) -> Counters {
        self.user(uid)
            .meta
            .with_reader(|conn| {
                let mut stmt =
                    conn.prepare("SELECT key, count, window_start_ms FROM rate_limits")?;
                let rows = stmt.query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?;
                Ok(rows.collect::<Result<_, _>>()?)
            })
            .unwrap()
    }

    fn free_checks(&self) -> usize {
        self.rt.password_checks.available_permits()
    }

    fn count(&self, key: &str) -> i64 {
        self.rows("default").get(key).map_or(0, |row| row.0)
    }

    fn write_row(&self, uid: &str, key: &str, count: i64, window_start_ms: i64) {
        self.user(uid)
            .meta
            .with_immediate_tx(|tx| {
                tx.execute(
                    "INSERT OR REPLACE INTO rate_limits (key, count, window_start_ms) VALUES (?1, ?2, ?3)",
                    (key, count, window_start_ms),
                )?;
                Ok(())
            })
            .unwrap();
    }

    /// Sends one login in its own task, so that it runs in parallel with others.
    fn spawn_login(&self, peer: &str, password: &str) -> JoinHandle<Answer> {
        self.spawn_login_at("/api/v1/login", peer, password)
    }

    fn spawn_login_at(&self, uri: &str, peer: &str, password: &str) -> JoinHandle<Answer> {
        self.spawn_login_with(uri, peer, &[], password)
    }

    fn spawn_login_with(
        &self,
        uri: &str,
        peer: &str,
        headers: &[(&str, &str)],
        password: &str,
    ) -> JoinHandle<Answer> {
        self.spawn_login_body(uri, peer, headers, json!({ "password": password }).to_string())
    }

    fn spawn_login_body(
        &self,
        uri: &str,
        peer: &str,
        headers: &[(&str, &str)],
        body: impl Into<Body>,
    ) -> JoinHandle<Answer> {
        let mut req = Request::builder()
            .method(Method::POST)
            .uri(uri)
            .extension(ConnectInfo(peer.parse::<SocketAddr>().unwrap()))
            .header("content-type", "application/json");
        for (name, value) in headers {
            req = req.header(*name, *value);
        }
        let req = req.body(body.into()).unwrap();
        let app = self.app.clone();
        tokio::spawn(async move {
            let resp = app.oneshot(req).await.unwrap();
            let (status, headers) = (resp.status().as_u16(), resp.headers().clone());
            let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
            Answer { status, headers, body: json_body(&bytes) }
        })
    }

    async fn login(&self, peer: &str, password: &str) -> Answer {
        self.spawn_login(peer, password).await.unwrap()
    }
}

/// Removes the rows of single attempts, `<limit>#<id>`, and returns how many each limit had. What
/// is left are the counters.
fn take_attempts(rows: &mut Counters) -> BTreeMap<String, usize> {
    let mut attempts = BTreeMap::new();
    rows.retain(|key, (count, _)| {
        let Some((limit, _)) = key.split_once('#') else {
            return true;
        };
        assert_eq!(*count, 1, "{key}");
        *attempts.entry(limit.to_owned()).or_default() += 1;
        false
    });
    attempts
}

/// Polls `cond`; the generous deadline only keeps a broken server from hanging the test.
async fn wait_until(what: &str, cond: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(120);
    while !cond() {
        assert!(Instant::now() < deadline, "timed out waiting until {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

fn assert_too_many(answer: &Answer) {
    assert_eq!((answer.status, &answer.body["error"]), (429, &json!("too_many_attempts")));
    let secs = answer.body["details"]["retryAfter"].as_u64().unwrap();
    assert!(secs >= 1);
    assert_eq!(answer.headers["retry-after"], secs.to_string());
    assert_eq!(answer.headers["cache-control"], "no-store");
}

/// Counts the 401 answers and checks that every other one is a complete 429.
async fn count_rejected_guesses(logins: Vec<JoinHandle<Answer>>) -> usize {
    let mut guesses = 0;
    for login in logins {
        let answer = login.await.unwrap();
        if answer.status == 401 {
            assert_eq!(answer.body["error"], "invalid_password");
            guesses += 1;
        } else {
            assert_too_many(&answer);
        }
    }
    guesses
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_parallel_wrong_logins_from_one_address_get_five_guesses() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start_with_hash(&dir, &unmatched_hash(5_000));
    let logins = (0..40).map(|_| srv.spawn_login(CLIENT, "wrong")).collect();
    assert_eq!(count_rejected_guesses(logins).await, 5);
    assert_eq!((srv.count(CLIENT_KEY), srv.count(RL_LOGIN_GLOBAL)), (5, 5));
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_a_guess_counts_while_it_is_being_checked() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start_with_hash(&dir, &unmatched_hash(SLOW));
    let now = SystemClock.now_ms();
    srv.write_row("default", CLIENT_KEY, 4, now);
    srv.write_row("default", RL_LOGIN_GLOBAL, 4, now);

    let fifth = srv.spawn_login(CLIENT, "wrong");
    wait_until("the fifth guess is counted", || srv.count(CLIENT_KEY) == 5).await;
    assert!(!fifth.is_finished(), "counted only after its check");
    assert_too_many(&srv.login(CLIENT, "another guess").await);

    assert_eq!(fifth.await.unwrap().status, 401);
    assert_eq!((srv.count(CLIENT_KEY), srv.count(RL_LOGIN_GLOBAL)), (5, 5));
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_parallel_wrong_logins_from_many_addresses_stay_within_the_global_limit() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start_with_hash(&dir, &unmatched_hash(1_000));
    srv.write_row("default", RL_LOGIN_GLOBAL, 80, SystemClock.now_ms());
    let logins = (1..=40)
        .map(|i| srv.spawn_login(&format!("198.51.100.{i}:1000"), "wrong"))
        .collect();
    assert_eq!(count_rejected_guesses(logins).await, 20);

    // A login that one limit refuses is counted in neither.
    let mut rows = srv.rows("default");
    let mut attempts = take_attempts(&mut rows);
    assert_eq!(rows.remove(RL_LOGIN_GLOBAL).unwrap().0, 100);
    assert_eq!(rows.values().map(|row| row.0).collect::<Vec<_>>(), [1; 20]);
    assert_eq!(attempts.remove(RL_LOGIN_GLOBAL), Some(20));
    assert_eq!(attempts, rows.into_keys().map(|key| (key, 1)).collect());
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_a_login_takes_back_its_own_attempt_only() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start(&dir);
    assert_eq!(srv.login(CLIENT, &password()).await.status, 200);
    assert_eq!(srv.rows("default"), Counters::new(), "nothing failed yet");

    for _ in 0..4 {
        assert_eq!(srv.login(CLIENT, "wrong").await.status, 401);
    }
    assert_eq!(srv.login(OTHER_CLIENT, "wrong").await.status, 401);
    let mut expected = srv.rows("default");
    assert_eq!((expected[CLIENT_KEY].0, expected[RL_LOGIN_GLOBAL].0), (4, 5));

    assert_eq!(srv.login(CLIENT, &password()).await.status, 200);
    expected.remove(CLIENT_KEY);
    expected.retain(|key, _| !key.starts_with(&format!("{CLIENT_KEY}#")));
    assert_eq!(srv.rows("default"), expected);
    assert_eq!(expected[OTHER_CLIENT_KEY].0, 1);
    // The client's failures stay in the global limit.
    let attempts = [(OTHER_CLIENT_KEY.to_owned(), 1), (RL_LOGIN_GLOBAL.to_owned(), 5)];
    assert_eq!(take_attempts(&mut expected), BTreeMap::from(attempts));
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_a_login_does_not_lower_a_later_global_window() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start_with_hash(&dir, &hash_password_pbkdf2(&password(), &UlidIdGen, SLOW));
    let login = srv.spawn_login(CLIENT, &password());
    wait_until("the attempt is counted", || srv.count(RL_LOGIN_GLOBAL) == 1).await;
    let later = srv.rows("default")[RL_LOGIN_GLOBAL].1 + 1;
    srv.write_row("default", RL_LOGIN_GLOBAL, 7, later);
    assert!(!login.is_finished(), "the window must change during the check");

    assert_eq!(login.await.unwrap().status, 200);
    let expected = Counters::from([(RL_LOGIN_GLOBAL.to_owned(), (7, later))]);
    assert_eq!(srv.rows("default"), expected);
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_an_attempt_whose_session_cannot_be_stored_stays_counted() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start(&dir);
    srv.user("default")
        .meta
        .with_immediate_tx(|tx| {
            tx.execute_batch(
                "CREATE TRIGGER refuse_session BEFORE INSERT ON auth_sessions
                 BEGIN SELECT RAISE(ABORT, 'refused'); END;",
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(srv.login(CLIENT, &password()).await.status, 500);
    assert_eq!((srv.count(CLIENT_KEY), srv.count(RL_LOGIN_GLOBAL)), (1, 1));
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_a_login_without_a_configured_password_is_not_counted() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::open(&dir, None);
    let answer = srv.login(CLIENT, "wrong").await;
    assert_eq!((answer.status, &answer.body["error"]), (503, &json!("password_not_configured")));
    assert_eq!(srv.rows("default"), Counters::new());
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_a_restart_clears_the_login_counters_of_every_user() {
    let dir = TempDir::new().unwrap();
    let now = SystemClock.now_ms();
    let others = Counters::from([
        ("rtc_ice".to_owned(), (3, now)),
        ("ws:login:c1".to_owned(), (2, now)),
    ]);
    let srv = LoginServer::start(&dir);
    for uid in ["default", "alice"] {
        for (key, (count, start)) in &others {
            srv.write_row(uid, key, *count, *start);
        }
    }
    for uri in ["/api/v1/login", "/u/alice/api/v1/login"] {
        for _ in 0..5 {
            assert_eq!(srv.spawn_login_at(uri, CLIENT, "wrong").await.unwrap().status, 401);
        }
        assert_too_many(&srv.spawn_login_at(uri, CLIENT, "wrong").await.unwrap());
    }
    srv.rt.shutdown().await;
    drop(srv);

    let srv = LoginServer::start(&dir);
    for uid in ["default", "alice"] {
        assert_eq!(srv.rows(uid), others, "{uid}");
    }
    assert_eq!(srv.login(CLIENT, "wrong").await.status, 401);
    srv.rt.shutdown().await;
}

#[test]
fn audit_12_a_database_that_cannot_be_cleared_stops_the_start() {
    let dir = TempDir::new().unwrap();
    let users = dir.path().join("users");
    std::fs::create_dir_all(&users).unwrap();
    std::fs::write(users.join("broken.sqlite"), [b'x'; 4096]).unwrap();
    let err = ServerRuntime::open(test_config(&dir)).err().expect("must refuse to start");
    assert!(format!("{err:#}").contains("broken.sqlite"), "{err:#}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_a_login_that_finds_no_free_check_is_refused_and_not_counted() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start(&dir);
    assert_eq!(srv.free_checks(), 2);
    let running = Arc::clone(&srv.rt.password_checks).acquire_many_owned(2).await.unwrap();

    let sent = Instant::now();
    let answer = srv.login(CLIENT, &password()).await;
    assert!(sent.elapsed() >= Duration::from_secs(5), "refused without waiting");
    assert_too_many(&answer);
    assert_eq!(answer.headers["retry-after"], "1");
    assert_eq!(srv.rows("default"), Counters::new());

    drop(running);
    assert_eq!(srv.login(CLIENT, &password()).await.status, 200);
    assert_eq!(srv.free_checks(), 2);
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_all_users_and_routers_wait_for_the_same_checks() {
    let dir = TempDir::new().unwrap();
    let mut srv = LoginServer::start(&dir);
    srv.user("alice");
    let running = Arc::clone(&srv.rt.password_checks).acquire_many_owned(2).await.unwrap();

    let first = srv.spawn_login(CLIENT, "wrong");
    srv.app = router(srv.rt.app_state());
    let second = srv.spawn_login_at("/u/alice/api/v1/login", CLIENT, "wrong");
    tokio::time::sleep(Duration::from_millis(200)).await;
    for (login, uid) in [(&first, "default"), (&second, "alice")] {
        assert!(!login.is_finished(), "{uid}");
        assert_eq!(srv.rows(uid), Counters::new(), "{uid}");
    }

    drop(running);
    for (login, uid) in [(first, "default"), (second, "alice")] {
        assert_eq!(login.await.unwrap().status, 401, "{uid}");
        assert_eq!(srv.rows(uid)[CLIENT_KEY].0, 1, "{uid}");
    }
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_a_dropped_request_keeps_its_check_until_it_ends() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start_with_hash(&dir, &unmatched_hash(SLOW));
    let logins = [srv.spawn_login(CLIENT, "wrong"), srv.spawn_login(OTHER_CLIENT, "wrong")];
    wait_until("both checks run", || srv.count(RL_LOGIN_GLOBAL) == 2).await;
    for login in logins {
        login.abort();
        assert!(login.await.err().expect("the check ended too early").is_cancelled());
    }
    assert_eq!(srv.free_checks(), 0, "a check goes on after its request is dropped");

    wait_until("both checks end", || srv.free_checks() == 2).await;
    let rows = srv.rows("default");
    let counts = [CLIENT_KEY, OTHER_CLIENT_KEY, RL_LOGIN_GLOBAL].map(|key| rows[key].0);
    assert_eq!(counts, [1, 1, 2], "a dropped attempt stays counted");
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_only_password_logins_need_a_free_check() {
    for auth in [AuthMode::Password, AuthMode::Proxy, AuthMode::None] {
        let dir = TempDir::new().unwrap();
        let mut cfg = test_config(&dir);
        cfg.auth = auth;
        cfg.password = Some(password());
        let rt = ServerRuntime::open(cfg).unwrap();
        let app = router(rt.app_state());
        let srv = LoginServer { rt, app };
        let _running = Arc::clone(&srv.rt.password_checks).acquire_many_owned(2).await.unwrap();

        if auth == AuthMode::Password {
            // A login that is refused before its body is read has no password to check.
            let bearer = srv.spawn_login_with(
                "/api/v1/login",
                CLIENT,
                &[("authorization", "Bearer unknown")],
                "wrong",
            );
            assert_eq!(bearer.await.unwrap().status, 401);
        } else {
            assert_eq!(srv.login(CLIENT, "").await.status, 200, "{auth:?}");
        }
        assert_eq!(srv.free_checks(), 0);
        srv.rt.shutdown().await;
    }
}

#[test]
fn audit_12_a_refund_gives_back_one_hit_of_its_own_window() {
    let dir = TempDir::new().unwrap();
    let rt = ServerRuntime::open(test_config(&dir)).unwrap();
    let meta = Arc::clone(&rt.users.get_or_open("default").unwrap().meta);
    let row = |count, window_start_ms| Some(RateLimitRow { count, window_start_ms });
    let refund = |start| {
        meta.tx(|tx| {
            refund_rate_limit_hit(tx, "k", start)?;
            get_rate_limit(tx, "k")
        })
        .unwrap()
    };

    assert_eq!(refund(100), None, "no row");
    for now in [100, 150, 200] {
        meta.tx(|tx| record_rate_limit_hit(tx, "k", now, 1_000)).unwrap();
    }
    assert_eq!(refund(99), row(3, 100));
    assert_eq!(refund(101), row(3, 100));
    assert_eq!(refund(100), row(2, 100));
    assert_eq!(refund(100), row(1, 100));
    assert_eq!(refund(100), None, "an empty window does not stay open");
    assert_eq!(refund(100), None, "never below zero");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_a_correct_login_dropped_during_its_check_stays_counted() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start_with_hash(&dir, &hash_password_pbkdf2(&password(), &UlidIdGen, SLOW));
    let login = srv.spawn_login(CLIENT, &password());
    wait_until("the attempt is counted", || srv.count(RL_LOGIN_GLOBAL) == 1).await;
    login.abort();
    assert!(login.await.err().expect("the check ended too early").is_cancelled());

    wait_until("the check ends", || srv.free_checks() == 2).await;
    assert_eq!((srv.count(CLIENT_KEY), srv.count(RL_LOGIN_GLOBAL)), (1, 1));
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_at_most_two_checks_run_and_only_checked_logins_are_counted() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start_with_hash(&dir, &unmatched_hash(SLOW));
    let logins: Vec<_> = (1..=6)
        .map(|i| srv.spawn_login(&format!("198.51.100.{i}:1000"), "wrong"))
        .collect();
    // An attempt is counted right before its check, so the counter shows the checks that began.
    wait_until("two checks run", || srv.count(RL_LOGIN_GLOBAL) >= 2).await;
    for _ in 0..20 {
        assert_eq!(srv.count(RL_LOGIN_GLOBAL), 2, "a third check began");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(!logins.iter().any(JoinHandle::is_finished), "the checks must outlast the samples");

    // Whether a waiting login gets a check in time depends on the machine; its counting does not.
    let guesses = count_rejected_guesses(logins).await;
    let mut rows = srv.rows("default");
    let mut attempts = take_attempts(&mut rows);
    assert_eq!(rows.remove(RL_LOGIN_GLOBAL).unwrap().0, guesses as i64);
    assert_eq!(rows.len(), guesses);
    assert_eq!(attempts.remove(RL_LOGIN_GLOBAL), Some(guesses));
    assert_eq!(attempts, rows.into_keys().map(|key| (key, 1)).collect());
    assert_eq!(srv.free_checks(), 2);
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_a_login_without_its_whole_body_takes_no_check() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start(&dir);
    let mut unfinished = Vec::new();
    for _ in 0..2 {
        let reading = Arc::new(Notify::new());
        let read = Arc::clone(&reading);
        let body = Body::from_stream(stream::once(async move {
            read.notify_one();
            std::future::pending::<Result<Vec<u8>, Infallible>>().await
        }));
        unfinished.push(srv.spawn_login_body("/api/v1/login", OTHER_CLIENT, &[], body));
        reading.notified().await;
    }
    assert_eq!(srv.free_checks(), 2);
    assert_eq!(srv.login(CLIENT, &password()).await.status, 200);

    for login in unfinished {
        login.abort();
        assert!(login.await.err().expect("the body never ends").is_cancelled());
    }
    assert_eq!(srv.rows("default"), Counters::new());
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_other_routes_do_not_wait_for_a_check() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start(&dir);
    let _running = Arc::clone(&srv.rt.password_checks).acquire_many_owned(2).await.unwrap();
    for (method, uri) in [
        (Method::GET, "/api/v1/me"),
        (Method::GET, "/api/v1/sessions"),
        (Method::GET, "/api/v1/login"),
        (Method::POST, "/api/v1/logout"),
    ] {
        let (status, _, _) = send(&srv.app, method.clone(), uri, &[], b"{}".to_vec()).await;
        assert_ne!(status.as_u16(), 429, "{method} {uri}");
    }
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_parallel_correct_and_wrong_logins_leave_only_the_failures() {
    let dir = TempDir::new().unwrap();
    let hash = hash_password_pbkdf2(&password(), &UlidIdGen, 1_000);
    let srv = LoginServer::start_with_hash(&dir, &hash);
    let logins: Vec<_> = (1..=40)
        .map(|i| {
            let guess = if i % 2 == 0 { password() } else { "wrong".to_owned() };
            srv.spawn_login(&format!("198.51.100.{i}:1000"), &guess)
        })
        .collect();
    let mut failed = Vec::new();
    for (i, login) in (1..).zip(logins) {
        let expected = if i % 2 == 0 { 200 } else { 401 };
        assert_eq!(login.await.unwrap().status, expected, "client {i}");
        if expected == 401 {
            failed.push(format!("login:ip:198.51.100.{i}"));
        }
    }

    let mut rows = srv.rows("default");
    let mut attempts = take_attempts(&mut rows);
    let mut counts: BTreeMap<_, _> = rows.into_iter().map(|(key, row)| (key, row.0)).collect();
    assert_eq!(counts.remove(RL_LOGIN_GLOBAL), Some(20));
    assert_eq!(counts, failed.iter().map(|key| (key.clone(), 1)).collect());
    assert_eq!(attempts.remove(RL_LOGIN_GLOBAL), Some(20));
    assert_eq!(attempts, failed.into_iter().map(|key| (key, 1)).collect());
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_parallel_wrong_logins_from_one_ipv6_network_get_five_guesses() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start_with_hash(&dir, &unmatched_hash(5_000));
    let logins = (1..=40)
        .map(|i| srv.spawn_login(&format!("[2001:db8:0:1::{i:x}]:1000"), "wrong"))
        .collect();
    assert_eq!(count_rejected_guesses(logins).await, 5);
    let mut rows = srv.rows("default");
    let attempts: Vec<_> = take_attempts(&mut rows).into_values().collect();
    let counts: Vec<_> = rows.into_values().map(|row| row.0).collect();
    assert_eq!(counts, [5, 5], "one client and the global counter");
    assert_eq!(attempts, [5, 5], "one client and the global limit");
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_a_login_is_counted_exactly_when_its_password_is_checked() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start_with_hash(&dir, &unmatched_hash(1_000));
    let long = |len: usize| json!({ "password": "x".repeat(len) }).to_string();
    let bodies = [
        (String::new(), false),
        ("{".to_owned(), false),
        ("[1]".to_owned(), false),
        (json!({ "password": 5 }).to_string(), false),
        (json!({ "password": null }).to_string(), false),
        (long(2 << 20), false),
        (json!({}).to_string(), true),
        (json!({ "password": "" }).to_string(), true),
        (long(100_000), true),
    ];
    let mut counted = 0;
    for (i, (body, checked)) in bodies.into_iter().enumerate() {
        let start: String = body.chars().take(30).collect();
        let peer = format!("198.51.100.{i}:1000");
        let answer = srv.spawn_login_body("/api/v1/login", &peer, &[], body).await.unwrap();
        counted += i64::from(checked);
        assert_eq!(answer.status == 401, checked, "{start:?}: {}", answer.status);
        assert_eq!(srv.count(RL_LOGIN_GLOBAL), counted, "{start:?}");
        assert_eq!(srv.free_checks(), 2, "{start:?}");
    }
    srv.rt.shutdown().await;
}

struct FixedClock(i64);

impl Clock for FixedClock {
    fn now_ms(&self) -> i64 {
        self.0
    }
}

/// Logs in from `203.0.113.7` at `now`; an error is its status and `retryAfter`.
fn login_at(srv: &LoginServer, now: i64, password: &str) -> Result<(), (u16, Option<u64>)> {
    let cfg = BackendConfig { auth_mode: BackendAuthMode::Password, ..BackendConfig::default() };
    let body = serde_json::from_value(json!({ "password": password })).unwrap();
    let meta = Arc::clone(&srv.user("default").meta);
    match handle_login(
        meta.as_ref(),
        &cfg,
        &FixedClock(now),
        &UlidIdGen,
        "203.0.113.7",
        None,
        body,
    ) {
        Ok(session) => {
            assert!(session.is_some());
            Ok(())
        }
        Err(e) => Err((e.status, e.retry_after_secs)),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_each_limit_holds_until_its_window_ends() {
    const NOW: i64 = 1_800_000_000_000;
    let (ip, global) = (LOGIN_IP_WINDOW_MS, LOGIN_GLOBAL_WINDOW_MS);
    let dir = TempDir::new().unwrap();
    let hash = hash_password_pbkdf2(&password(), &UlidIdGen, 1_000);
    let srv = LoginServer::start_with_hash(&dir, &hash);

    // (count, age) of the client's and of the global counter, and the `retryAfter` of a refusal.
    for (client, all, refused) in [
        ((5, 0), (5, 0), Some(900)),
        ((5, ip - 1_001), (5, 0), Some(2)),
        ((5, ip - 1), (5, 0), Some(1)),
        ((0, 0), (100, 0), Some(3_600)),
        ((4, 0), (100, global - 1), Some(1)),
        ((5, 0), (100, 0), Some(3_600)),
        ((4, 0), (99, 0), None),
        ((5, ip), (5, ip), None),
        ((4, 0), (100, global), None),
    ] {
        let case = format!("client {client:?}, global {all:?}");
        for guess in [password(), "wrong".to_owned()] {
            srv.write_row("default", CLIENT_KEY, client.0, NOW - client.1);
            srv.write_row("default", RL_LOGIN_GLOBAL, all.0, NOW - all.1);
            let before = srv.rows("default");
            let answer = login_at(&srv, NOW, &guess);
            let after = srv.rows("default");

            if let Some(secs) = refused {
                assert_eq!(answer, Err((429, Some(secs))), "{case}");
                assert_eq!(after, before, "{case}: a refused login is not counted");
                continue;
            }
            let hit = |(count, age): (i64, i64), window: i64| {
                if age < window { (count + 1, NOW - age) } else { (1, NOW) }
            };
            if guess == "wrong" {
                assert_eq!(answer, Err((401, None)), "{case}");
                assert_eq!(after[CLIENT_KEY], hit(client, ip), "{case}");
                assert_eq!(after[RL_LOGIN_GLOBAL], hit(all, global), "{case}");
            } else {
                assert_eq!(answer, Ok(()), "{case}");
                assert_eq!(after.get(CLIENT_KEY), None, "{case}");
                let left = after.get(RL_LOGIN_GLOBAL).map_or(0, |row| row.0);
                assert_eq!(left, hit(all, global).0 - 1, "{case}");
            }
        }
    }
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_an_attempt_prunes_only_ended_client_counters() {
    const NOW: i64 = 1_800_000_000_000;
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start_with_hash(&dir, &unmatched_hash(1_000));
    let ended = NOW - LOGIN_IP_WINDOW_MS;
    for (key, start) in [
        ("login:ip:198.51.100.1", ended),
        ("login:ip:198.51.100.2", ended + 1),
        (RL_LOGIN_GLOBAL, ended),
        ("rtc_ice", ended),
    ] {
        srv.write_row("default", key, 3, start);
    }
    assert_eq!(login_at(&srv, NOW, "wrong"), Err((401, None)));
    let expected = Counters::from([
        ("login:ip:198.51.100.2".to_owned(), (3, ended + 1)),
        (CLIENT_KEY.to_owned(), (1, NOW)),
        (RL_LOGIN_GLOBAL.to_owned(), (4, ended)),
        ("rtc_ice".to_owned(), (3, ended)),
    ]);
    let mut rows = srv.rows("default");
    let attempts = [(CLIENT_KEY.to_owned(), 1), (RL_LOGIN_GLOBAL.to_owned(), 1)];
    assert_eq!(take_attempts(&mut rows), BTreeMap::from(attempts));
    assert_eq!(rows, expected);
    srv.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_12_a_counter_that_cannot_be_deleted_stops_the_start() {
    let dir = TempDir::new().unwrap();
    let srv = LoginServer::start(&dir);
    for uid in ["alice", "default"] {
        srv.write_row(uid, CLIENT_KEY, 5, SystemClock.now_ms());
    }
    srv.user("alice")
        .meta
        .with_immediate_tx(|tx| {
            tx.execute_batch(
                "CREATE TRIGGER keep_counters BEFORE DELETE ON rate_limits
                 BEGIN SELECT RAISE(ABORT, 'refused'); END;",
            )?;
            Ok(())
        })
        .unwrap();
    srv.rt.shutdown().await;
    drop(srv);

    let err = ServerRuntime::open(test_config(&dir)).err().expect("must refuse to start");
    let text = format!("{err:#}");
    assert!(text.contains("alice.sqlite") && !text.contains("default.sqlite"), "{text}");
}
