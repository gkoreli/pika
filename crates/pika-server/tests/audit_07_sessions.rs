//! Session revocation contracts of the native server: a start with another login secret than the
//! previous start ends every browser session, and a logout that fails says so.

mod common;

use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};

use axum::Router;
use axum::http::{HeaderMap, Method};
use common::{json_body, pika_cli_ok, send, send_json, test_config};
use pika::ServerRuntime;
use pika::config::{AuthMode, ServerConfig};
use pika::http::router;
use pika::meta::RusqliteMeta;
use pika_backend::auth::{SETTING_PASSWORD_HASH, stored_password_hash};
use pika_backend::handlers::WsAcceptPlan;
use pika_backend::ws_hub::{WsAttachment, WsKind};
use pika_core::catalog::{delete_setting, get_blob_setting};
use pika_core::traits::Meta;
use pika_core::util::{base64_decode, base64url_encode, sha256_hex};
use serde_json::{Value, json};
use tempfile::TempDir;

const BIN: &str = env!("CARGO_BIN_EXE_pika");
const FINGERPRINT: &str = "password_fingerprint";

fn password() -> String {
    ["correct", "horse", "battery"].join("-")
}

fn other_password() -> String {
    ["tr0ub4dor", "and", "three"].join("-")
}

fn config(dir: &TempDir, configured: Option<&str>) -> ServerConfig {
    let mut cfg = test_config(dir);
    cfg.auth = AuthMode::Password;
    cfg.password = configured.map(str::to_owned);
    cfg
}

struct Server {
    rt: ServerRuntime,
    app: Router,
}

impl Server {
    /// Serves `dir` in password mode; without a `configured` password the stored one counts.
    fn start(dir: &TempDir, configured: Option<&str>) -> Self {
        Self::open(config(dir, configured))
    }

    fn open(cfg: ServerConfig) -> Self {
        let rt = ServerRuntime::open(cfg).unwrap();
        let app = router(rt.app_state());
        Self { rt, app }
    }

    async fn stop(self) {
        self.rt.shutdown().await;
    }

    /// Creates the database of `uid` when it does not exist, and returns the cookie of a new session.
    async fn login(&self, uid: &str, password: &str) -> String {
        self.rt.users.get_or_open(uid).unwrap();
        let uri = format!("/u/{uid}/api/v1/login");
        let body = json!({ "password": password });
        let (status, headers, _) = send_json(&self.app, Method::POST, &uri, &[], &body).await;
        assert_eq!(status, 200, "login of {uid}");
        let cookie = headers["set-cookie"].to_str().unwrap();
        cookie.split(';').next().unwrap().to_owned()
    }

    async fn is_signed_in(&self, uid: &str, cookie: &str) -> bool {
        let uri = format!("/u/{uid}/api/v1/sessions");
        let (status, _, _) =
            send(&self.app, Method::GET, &uri, &[("cookie", cookie)], vec![]).await;
        match status.as_u16() {
            200 => true,
            401 => false,
            other => panic!("{uid}: unexpected status {other}"),
        }
    }

    async fn logout(&self, uid: &str, cookie: &str) -> (u16, HeaderMap, Value) {
        let uri = format!("/u/{uid}/api/v1/logout");
        let (status, headers, body) =
            send_json(&self.app, Method::POST, &uri, &[("cookie", cookie)], &json!({})).await;
        (status.as_u16(), headers, json_body(&body))
    }
}

fn db_path(dir: &TempDir, uid: &str) -> PathBuf {
    dir.path().join("users").join(format!("{uid}.sqlite"))
}

/// The database of `uid`, which must exist, on a connection of its own.
fn db(dir: &TempDir, uid: &str) -> RusqliteMeta {
    let path = db_path(dir, uid);
    assert!(path.is_file(), "{} does not exist", path.display());
    RusqliteMeta::open(&path).unwrap()
}

fn execute_batch(dir: &TempDir, uid: &str, sql: &str) {
    db(dir, uid).tx(|tx| tx.execute_batch(sql)).unwrap();
}

fn fingerprint(dir: &TempDir, uid: &str) -> Option<String> {
    db(dir, uid)
        .read(|r| get_blob_setting(r, FINGERPRINT))
        .unwrap()
        .map(|value| String::from_utf8(value).unwrap())
}

/// Every session id and the fingerprint: all that a start may change about logins.
fn logins(dir: &TempDir, uid: &str) -> (Vec<String>, Option<String>) {
    let ids = db(dir, uid)
        .with_reader(|conn| {
            let mut stmt = conn.prepare("SELECT id_hash FROM auth_sessions ORDER BY id_hash")?;
            let ids = stmt.query_map([], |row| row.get(0))?;
            Ok(ids.collect::<Result<_, _>>()?)
        })
        .unwrap();
    (ids, fingerprint(dir, uid))
}

/// Runs `pika password set` for `uid`, with the password on stdin.
fn cli_password_set(dir: &TempDir, uid: &str, password: &str) {
    let mut child = Command::new(BIN)
        .arg("--data-dir")
        .arg(dir.path())
        .args(["--user", uid, "password", "set"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(format!("{password}\n").as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

/// Runs `pika serve` in password mode, for starts that end by themselves.
fn cli_serve(dir: &TempDir, bind: &str, configured: Option<&str>) -> Output {
    let mut cmd = Command::new(BIN);
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("PIKA_") {
            cmd.env_remove(name);
        }
    }
    if let Some(password) = configured {
        cmd.env("PIKA_PASSWORD", password);
    }
    cmd.arg("--data-dir")
        .arg(dir.path())
        .args(["serve", "--bind", bind, "--prices", "off"])
        .output()
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_rotate_the_same_password_keeps_sessions_from_the_first_start_on() {
    let dir = TempDir::new().unwrap();
    let srv = Server::start(&dir, Some(&password()));
    let cookie = srv.login("default", &password()).await;
    srv.stop().await;
    let before = logins(&dir, "default");
    assert_eq!(before.0.len(), 1);
    assert!(before.1.is_some(), "a new database gets its fingerprint at once");

    for start in 2..=3 {
        let srv = Server::start(&dir, Some(&password()));
        assert!(srv.is_signed_in("default", &cookie).await, "start {start}");
        srv.stop().await;
        assert_eq!(logins(&dir, "default"), before, "start {start}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_rotate_another_password_revokes_once() {
    let dir = TempDir::new().unwrap();
    let srv = Server::start(&dir, Some(&password()));
    let old = srv.login("default", &password()).await;
    srv.stop().await;
    let before = fingerprint(&dir, "default");

    let srv = Server::start(&dir, Some(&other_password()));
    assert!(!srv.is_signed_in("default", &old).await);
    let new = srv.login("default", &other_password()).await;
    srv.stop().await;
    assert_ne!(fingerprint(&dir, "default"), before);

    let srv = Server::start(&dir, Some(&other_password()));
    assert!(srv.is_signed_in("default", &new).await);
    srv.stop().await;

    // Going back to an earlier password is a change as well.
    let srv = Server::start(&dir, Some(&password()));
    assert!(!srv.is_signed_in("default", &new).await);
    srv.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_rotate_a_password_file_counts_by_its_password() {
    let dir = TempDir::new().unwrap();
    let file = dir.path().join("login");
    let start = |text: String| {
        std::fs::write(&file, text).unwrap();
        let mut cfg = config(&dir, None);
        cfg.password_file = Some(file.clone());
        Server::open(cfg)
    };

    let srv = start(password());
    let cookie = srv.login("default", &password()).await;
    srv.stop().await;

    let srv = start(format!("{}\n", password()));
    assert!(srv.is_signed_in("default", &cookie).await, "the same password in the file");
    srv.stop().await;

    let srv = Server::start(&dir, Some(&password()));
    assert!(srv.is_signed_in("default", &cookie).await, "the same password without the file");
    srv.stop().await;

    let srv = start(other_password());
    assert!(!srv.is_signed_in("default", &cookie).await, "another password in the file");
    srv.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_rotate_a_switch_between_configured_and_stored_revokes() {
    let dir = TempDir::new().unwrap();
    cli_password_set(&dir, "default", &password());
    let stored_hash = stored_password_hash(&db(&dir, "default")).unwrap().unwrap();

    // The same password, and a configured password that has the text of the stored hash.
    for configured in [password(), stored_hash] {
        let srv = Server::start(&dir, Some(&configured));
        let cookie = srv.login("default", &configured).await;
        srv.stop().await;

        let srv = Server::start(&dir, None);
        assert!(!srv.is_signed_in("default", &cookie).await, "configured to stored");
        let cookie = srv.login("default", &password()).await;
        srv.stop().await;

        let srv = Server::start(&dir, Some(&configured));
        assert!(!srv.is_signed_in("default", &cookie).await, "stored to configured");
        srv.stop().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_rotate_a_stored_password_counts_as_changed_when_it_is_set() {
    let dir = TempDir::new().unwrap();
    cli_password_set(&dir, "default", &password());
    let srv = Server::start(&dir, None);
    let cookie = srv.login("default", &password()).await;
    srv.stop().await;
    let before = logins(&dir, "default");
    assert_eq!(before.0.len(), 1);

    let srv = Server::start(&dir, None);
    assert!(srv.is_signed_in("default", &cookie).await, "an unchanged stored password");
    assert_eq!(logins(&dir, "default"), before);

    // Set while the server runs: it applies at once, and the next start revokes once more.
    cli_password_set(&dir, "default", &other_password());
    assert_eq!(logins(&dir, "default"), (vec![], before.1.clone()));
    let cookie = srv.login("default", &other_password()).await;
    srv.stop().await;
    let srv = Server::start(&dir, None);
    assert!(!srv.is_signed_in("default", &cookie).await);
    let cookie = srv.login("default", &other_password()).await;
    srv.stop().await;
    let after = fingerprint(&dir, "default");
    assert_ne!(after, before.1);

    // Set between two starts, here to the same password: its hash has a new salt.
    cli_password_set(&dir, "default", &other_password());
    assert_eq!(logins(&dir, "default"), (vec![], after.clone()));
    let srv = Server::start(&dir, None);
    assert!(!srv.is_signed_in("default", &cookie).await);
    srv.stop().await;
    assert_ne!(fingerprint(&dir, "default"), after);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_rotate_every_user_database_is_compared() {
    const USERS: [&str; 4] = ["alice", "bob", "carol", "default"];
    let dir = TempDir::new().unwrap();
    let srv = Server::start(&dir, Some(&password()));
    srv.login("alice", &password()).await;
    srv.stop().await;

    // Created while the server runs: `bob` and `default` by it, `carol` by the CLI.
    let srv = Server::start(&dir, Some(&password()));
    pika_cli_ok(BIN, dir.path().to_str().unwrap(), &["--user", "carol", "node", "list"]);
    let mut cookies = Vec::new();
    for uid in USERS {
        cookies.push(srv.login(uid, &password()).await);
    }
    srv.stop().await;

    let srv = Server::start(&dir, Some(&password()));
    for (uid, cookie) in USERS.iter().zip(&cookies) {
        assert!(srv.is_signed_in(uid, cookie).await, "{uid}");
    }
    srv.stop().await;

    let srv = Server::start(&dir, Some(&other_password()));
    for (uid, cookie) in USERS.iter().zip(&cookies) {
        assert!(!srv.is_signed_in(uid, cookie).await, "{uid}");
    }
    srv.stop().await;
    let shared = logins(&dir, "default");
    assert!(shared.0.is_empty() && shared.1.is_some());
    for uid in USERS {
        assert_eq!(logins(&dir, uid), shared, "{uid}: one start computes one fingerprint");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_rotate_proxy_and_none_mode_change_nothing() {
    let dir = TempDir::new().unwrap();
    let srv = Server::start(&dir, Some(&password()));
    let cookie = srv.login("default", &password()).await;
    srv.stop().await;
    let before = logins(&dir, "default");

    for auth in [AuthMode::Proxy, AuthMode::None] {
        for configured in [None, Some(other_password())] {
            let mut cfg = config(&dir, configured.as_deref());
            cfg.auth = auth;
            let srv = Server::open(cfg);
            srv.rt.users.get_or_open("default").unwrap();
            srv.rt.users.get_or_open("alice").unwrap();
            srv.stop().await;
            assert_eq!(logins(&dir, "default"), before, "{auth:?}");
            assert_eq!(logins(&dir, "alice"), (vec![], None), "{auth:?}");
        }
    }

    let srv = Server::start(&dir, Some(&password()));
    assert!(srv.is_signed_in("default", &cookie).await);
    srv.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_rotate_a_database_without_a_fingerprint_is_revoked_once() {
    let dir = TempDir::new().unwrap();
    let srv = Server::start(&dir, Some(&password()));
    let cookie = srv.login("default", &password()).await;
    srv.stop().await;
    // As an earlier build left it.
    db(&dir, "default").tx(|tx| delete_setting(tx, FINGERPRINT)).unwrap();

    let srv = Server::start(&dir, Some(&password()));
    assert!(!srv.is_signed_in("default", &cookie).await);
    let cookie = srv.login("default", &password()).await;
    srv.stop().await;

    let srv = Server::start(&dir, Some(&password()));
    assert!(srv.is_signed_in("default", &cookie).await);
    srv.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_rotate_a_database_without_a_login_secret_loses_its_sessions() {
    let dir = TempDir::new().unwrap();
    let srv = Server::start(&dir, Some(&password()));
    for uid in ["alice", "bob", "default"] {
        srv.login(uid, &password()).await;
    }
    srv.stop().await;
    db(&dir, "bob").tx(|tx| delete_setting(tx, FINGERPRINT)).unwrap();

    // Only `default` has a stored password when no password is configured any more.
    cli_password_set(&dir, "default", &password());
    let srv = Server::start(&dir, None);
    let cookie = srv.login("default", &password()).await;
    srv.stop().await;
    for uid in ["alice", "bob"] {
        assert_eq!(logins(&dir, uid), (vec![], None), "{uid}");
    }

    // `pika password clear` leaves the fingerprint to the next start.
    let left = fingerprint(&dir, "default");
    pika_cli_ok(BIN, dir.path().to_str().unwrap(), &["password", "clear"]);
    assert!(left.is_some());
    assert_eq!(logins(&dir, "default"), (vec![], left));
    let srv = Server::start(&dir, None);
    assert!(!srv.is_signed_in("default", &cookie).await);
    srv.stop().await;
    assert_eq!(logins(&dir, "default"), (vec![], None));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_rotate_no_setting_reveals_the_login_secret() {
    let iterations = |hash: &str| hash.split('$').nth(1).unwrap().to_owned();
    let dir = TempDir::new().unwrap();
    let srv = Server::start(&dir, Some(&password()));
    srv.login("default", &password()).await;
    srv.stop().await;
    let configured = fingerprint(&dir, "default").unwrap();

    cli_password_set(&dir, "default", &password());
    let srv = Server::start(&dir, None);
    srv.login("default", &password()).await;
    srv.stop().await;
    let stored = fingerprint(&dir, "default").unwrap();
    let stored_hash = stored_password_hash(&db(&dir, "default")).unwrap().unwrap();
    for value in [&configured, &stored] {
        assert!(value.starts_with("pbkdf2_sha256$"), "{value}");
        assert_eq!(iterations(value), iterations(&stored_hash));
    }

    let mut needles = vec![password().into_bytes()];
    for secret in [password(), stored_hash] {
        let hex = sha256_hex(secret.as_bytes());
        let digest: Vec<u8> = (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect();
        let base64url = base64url_encode(&digest);
        assert_eq!(base64_decode(&base64url).as_ref(), Some(&digest));
        needles.push(base64url.replace('-', "+").replace('_', "/").into_bytes());
        needles.push(base64url.into_bytes());
        needles.push(hex.to_uppercase().into_bytes());
        needles.push(hex.into_bytes());
        needles.push(digest);
    }
    let mut settings: Vec<(String, Vec<u8>)> = db(&dir, "default")
        .with_reader(|conn| {
            let mut stmt = conn.prepare("SELECT key, CAST(value AS BLOB) FROM settings")?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .unwrap();
    for key in [FINGERPRINT, SETTING_PASSWORD_HASH] {
        assert!(settings.iter().any(|(k, _)| k == key), "{key}");
    }
    settings.push(("the fingerprint of the configured password".to_owned(), configured.clone().into_bytes()));
    for (key, value) in &settings {
        for needle in &needles {
            assert!(!value.windows(needle.len()).any(|part| part == needle), "{key}");
        }
    }

    // The salt is random: the same password has another fingerprint elsewhere.
    let elsewhere = TempDir::new().unwrap();
    let srv = Server::start(&elsewhere, Some(&password()));
    srv.login("default", &password()).await;
    srv.stop().await;
    assert_ne!(fingerprint(&elsewhere, "default").unwrap(), configured);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_rotate_a_failed_revocation_stops_the_start_and_changes_nothing() {
    let dir = TempDir::new().unwrap();
    let srv = Server::start(&dir, Some(&password()));
    let cookie = srv.login("alice", &password()).await;
    srv.login("default", &password()).await;
    srv.stop().await;
    let before = logins(&dir, "alice");
    assert_eq!(before.0.len(), 1);

    // Whichever half fails, the other one must not stay.
    for event in [
        "BEFORE DELETE ON auth_sessions",
        "BEFORE UPDATE ON settings WHEN old.key = 'password_fingerprint'",
    ] {
        let refuse = format!("CREATE TRIGGER refuse {event} BEGIN SELECT RAISE(ABORT, 'refused'); END;");
        execute_batch(&dir, "alice", &refuse);
        let err = ServerRuntime::open(config(&dir, Some(&other_password())))
            .err()
            .expect("must refuse to start");
        let text = format!("{err:#}");
        assert!(text.contains("alice.sqlite") && text.contains("refused"), "{text}");
        assert!(!text.contains(&other_password()), "{text}");
        assert_eq!(logins(&dir, "alice"), before, "{event}");

        // An unchanged password writes nothing, so nothing fails.
        let srv = Server::start(&dir, Some(&password()));
        assert!(srv.is_signed_in("alice", &cookie).await, "{event}");
        srv.stop().await;
        execute_batch(&dir, "alice", "DROP TRIGGER refuse;");
    }

    let srv = Server::start(&dir, Some(&other_password()));
    assert!(!srv.is_signed_in("alice", &cookie).await);
    srv.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_rotate_a_start_that_never_serves_changes_nothing() {
    let dir = TempDir::new().unwrap();
    let srv = Server::start(&dir, Some(&password()));
    let cookie = srv.login("default", &password()).await;
    srv.stop().await;
    let before = logins(&dir, "default");

    let out = cli_serve(&dir, "127.0.0.1:0", None);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(2), "{stderr}");
    assert!(stderr.contains("no password configured"), "{stderr}");
    assert_eq!(logins(&dir, "default"), before, "no password configured");

    // A server that still runs with the old password could add sessions after the revocation.
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = taken.local_addr().unwrap().to_string();
    let out = cli_serve(&dir, &addr, Some(&other_password()));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains(&addr), "{stderr}");
    assert_eq!(logins(&dir, "default"), before, "the address is in use");

    let srv = Server::start(&dir, Some(&password()));
    assert!(srv.is_signed_in("default", &cookie).await);
    srv.stop().await;
}

/// Registers a socket that belongs to the session of `cookie`.
fn attach_socket(srv: &Server, uid: &str, cookie: &str) {
    let token = cookie.split_once('=').unwrap().1;
    let attachment = WsAttachment {
        conn_id: "c1".to_owned(),
        kind: WsKind::NodeBrowser,
        accepted_at_ms: 0,
        last_seen_ms: 0,
        hello_done: true,
        node_id: None,
        token_hash: None,
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: Some(sha256_hex(token.as_bytes())),
        capabilities: Vec::new(),
        pairing_gen: None,
        tenant_id: None,
    };
    let tags = attachment.tags();
    let plan = WsAcceptPlan { attachment, tags, initial_frames: Vec::new() };
    srv.rt.users.get_or_open(uid).unwrap().ws.register(plan);
}

fn assert_clears_cookie(headers: &HeaderMap) {
    assert_eq!(headers["cache-control"], "no-store");
    let cookie = headers["set-cookie"].to_str().unwrap();
    assert!(cookie.starts_with("pika_session=;") && cookie.contains("Max-Age=0"), "{cookie}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_logout_that_cannot_delete_the_session_is_an_error() {
    let dir = TempDir::new().unwrap();
    let srv = Server::start(&dir, Some(&password()));
    let cookie = srv.login("default", &password()).await;
    attach_socket(&srv, "default", &cookie);
    let ws = &srv.rt.users.get_or_open("default").unwrap().ws;
    execute_batch(
        &dir,
        "default",
        "CREATE TRIGGER refuse BEFORE DELETE ON auth_sessions
         BEGIN SELECT RAISE(ABORT, 'refused'); END;",
    );

    let (status, headers, body) = srv.logout("default", &cookie).await;
    assert_eq!((status, &body["error"]), (500, &json!("internal_error")), "{body}");
    assert_clears_cookie(&headers);
    assert!(srv.is_signed_in("default", &cookie).await, "the session is still there");
    assert!(ws.has_conns(), "its sockets stay open");

    execute_batch(&dir, "default", "DROP TRIGGER refuse;");
    let (status, headers, body) = srv.logout("default", &cookie).await;
    assert_eq!((status, body), (200, json!({ "authenticated": false })));
    assert_clears_cookie(&headers);
    assert!(!srv.is_signed_in("default", &cookie).await);
    assert!(logins(&dir, "default").0.is_empty());
    assert!(!ws.has_conns());
    srv.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn audit_07_logout_without_a_session_row_is_a_success() {
    let dir = TempDir::new().unwrap();
    let mut cfg = config(&dir, None);
    cfg.auth = AuthMode::None;
    let srv = Server::open(cfg);
    srv.rt.users.get_or_open("default").unwrap();
    for cookie in ["pika_session=unknown", "theme=dark"] {
        let (status, headers, body) = srv.logout("default", cookie).await;
        assert_eq!((status, body), (200, json!({ "authenticated": true })), "{cookie}");
        assert_clears_cookie(&headers);
    }
    srv.stop().await;
}
