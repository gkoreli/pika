//! Vault write contracts of the native server: writes to one record that run at the same time all
//! take effect and raise its revision once each, and a refused write changes nothing.

mod common;

use std::cell::Cell;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Barrier, Condvar, Mutex, MutexGuard};
use std::time::Duration;

use axum::Router;
use axum::http::Method;
use common::{json_body, send_json, test_config};
use pika::ServerRuntime;
use pika::http::router;
use pika::meta::RusqliteMeta;
use pika::runtime::SystemClock;
use pika::users::UserHandle;
use pika_backend::auth::WorkerConfig;
use pika_backend::vault::{
    VaultError, ack_node_magpie_sync, delete_cloud_mcp, delete_cloud_providers,
    delete_magpie_cloud_settings, delete_magpie_settings, get_node_magpie_payload, put_cloud_mcp,
    put_cloud_providers, put_magpie_cloud_settings, put_magpie_settings,
    resolve_cloud_direct_providers, resolve_cloud_mcp_servers, resolve_magpie_cloud_credentials,
};
use pika_core::traits::{Meta, MetaRead, MetaTx, SqlRow, SqlVal};
use serde_json::{Value, json};
use tempfile::TempDir;

const UID: &str = "default";
const MAGPIE: &str = "vault:magpie";
const NODE_STATUS: &str = "vault:magpie:node_status";
const CLOUD: &str = "vault:magpie_cloud";
const PROVIDERS: &str = "vault:cloud_providers";
const MCP: &str = "vault:cloud_mcp";
const CLOUD_RECORDS: [&str; 3] = [CLOUD, PROVIDERS, MCP];

const OLD_URL: &str = "https://old.example.com";
const NEW_URL: &str = "https://new.example.com";

/// How long a thread waits for the other one. Only a thread whose partner cannot come waits so long.
const DEADLINE: Duration = Duration::from_secs(10);

fn key(name: &str) -> String {
    ["vault", "test", "value", name].join("-")
}

/// One call of a public write function of the vault.
#[derive(Debug, Clone)]
enum Write {
    Magpie(Value),
    DeleteMagpie,
    Ack(&'static str, Value),
    Cloud(Value),
    DeleteCloud,
    Providers(Value),
    DeleteProviders,
    Mcp(Value),
    DeleteMcp,
}

impl Write {
    /// The returned record where the function returns one, else its view.
    fn run<M: Meta>(&self, v: &Vault, meta: &M) -> Result<Value, VaultError> {
        fn req<T: serde::de::DeserializeOwned>(body: &Value) -> T {
            serde_json::from_value(body.clone()).unwrap()
        }
        fn record<T: serde::Serialize>((record, _): (T, Value)) -> Value {
            serde_json::to_value(record).unwrap()
        }
        let (clock, ws, cfg) = (&SystemClock, v.user.ws.as_ref(), &v.cfg);
        match self {
            Self::Magpie(b) => put_magpie_settings(meta, clock, ws, cfg, UID, req(b)).map(record),
            Self::DeleteMagpie => delete_magpie_settings(meta, clock, ws, cfg).map(record),
            Self::Ack(node, b) => {
                ack_node_magpie_sync(meta, clock, node, req(b)).map(|()| Value::Null)
            }
            Self::Cloud(b) => put_magpie_cloud_settings(meta, clock, cfg, UID, req(b)).map(record),
            Self::DeleteCloud => delete_magpie_cloud_settings(meta, clock, cfg).map(record),
            Self::Providers(b) => put_cloud_providers(meta, clock, cfg, UID, req(b)),
            Self::DeleteProviders => delete_cloud_providers(meta, clock, cfg),
            Self::Mcp(b) => put_cloud_mcp(meta, clock, cfg, UID, req(b)),
            Self::DeleteMcp => delete_cloud_mcp(meta, clock, cfg),
        }
    }
}

/// A write of one entry `id` at `OLD_URL` to a cloud record; without `api_key` it keeps the stored
/// one. `vault:magpie_cloud` has a single entry and no id.
fn put_entry(record: &str, id: &str, api_key: Option<&str>) -> Write {
    match record {
        CLOUD => Write::Cloud(json!({ "baseUrl": OLD_URL, "apiKey": api_key })),
        PROVIDERS => Write::Providers(json!({
            "providers": [{ "id": id, "baseUrl": OLD_URL, "apiKey": api_key }],
        })),
        MCP => Write::Mcp(json!({
            "servers": [{ "id": id, "url": OLD_URL, "apiKey": api_key }],
        })),
        other => panic!("not a cloud record: {other}"),
    }
}

fn delete_all(record: &str) -> Write {
    match record {
        CLOUD => Write::DeleteCloud,
        PROVIDERS => Write::DeleteProviders,
        MCP => Write::DeleteMcp,
        other => panic!("not a cloud record: {other}"),
    }
}

struct Vault {
    app: Router,
    user: Arc<UserHandle>,
    cfg: WorkerConfig,
    _rt: ServerRuntime,
    _dir: TempDir,
}

impl Vault {
    fn open() -> Self {
        Self::open_with(true)
    }

    fn open_with(vault_key: bool) -> Self {
        let dir = TempDir::new().unwrap();
        let mut cfg = test_config(&dir);
        cfg.vault_key = cfg.vault_key.filter(|_| vault_key);
        let rt = ServerRuntime::open(cfg).unwrap();
        let state = rt.app_state();
        Self {
            cfg: state.backend_config.as_ref().clone(),
            app: router(state),
            user: rt.users.get_or_open(UID).unwrap(),
            _rt: rt,
            _dir: dir,
        }
    }

    fn store(&self) -> &RusqliteMeta {
        &self.user.meta
    }

    fn write(&self, write: &Write) {
        write.run(self, self.store()).unwrap();
    }

    /// Every vault row as stored.
    fn rows(&self) -> BTreeMap<String, String> {
        self.store()
            .with_reader(|conn| {
                let mut stmt =
                    conn.prepare("SELECT key, value FROM settings WHERE key LIKE 'vault:%'")?;
                let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
                Ok(rows.collect::<Result<_, _>>()?)
            })
            .unwrap()
    }

    fn record(&self, record: &str) -> Value {
        serde_json::from_str(&self.rows()[record]).unwrap()
    }

    fn set_row(&self, record: &str, text: &str) {
        self.store()
            .tx(|tx| {
                tx.execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                    &[SqlVal::Text(record.to_owned()), SqlVal::Text(text.to_owned())],
                )
            })
            .unwrap();
    }

    /// Revision, gateway URL, and decrypted key of `vault:magpie` as a node receives them.
    fn magpie(&self) -> Value {
        let node = get_node_magpie_payload(self.store(), &self.cfg, UID, "node").unwrap();
        json!([node["revision"], node["baseUrl"], node["apiKey"]])
    }

    /// Id and decrypted key of every entry of a cloud record.
    fn entries(&self, record: &str) -> Vec<(String, Option<String>)> {
        let (store, cfg) = (self.store(), &self.cfg);
        match record {
            CLOUD if self.record(CLOUD).get("encryptedApiKey").is_none() => Vec::new(),
            CLOUD => {
                let creds = resolve_magpie_cloud_credentials(store, cfg, UID).unwrap();
                vec![(String::new(), Some(creds.api_key))]
            }
            PROVIDERS => resolve_cloud_direct_providers(store, cfg, UID, None)
                .unwrap()
                .into_iter()
                .map(|p| (p.id, Some(p.api_key)))
                .collect(),
            MCP => resolve_cloud_mcp_servers(store, cfg, UID)
                .unwrap()
                .into_iter()
                .map(|s| (s.id, s.api_key))
                .collect(),
            other => panic!("not a cloud record: {other}"),
        }
    }

    /// Runs both writes at the same time. Each thread that has read `record` outside a transaction
    /// waits for the other one to do so too, so writes based on such reads start from the same
    /// record. The transaction of `second` begins after that of `first`, so the order is known.
    fn race(&self, record: &str, first: &Write, second: &Write) -> [Result<Value, VaultError>; 2] {
        let meeting = Meeting::default();
        let run = |write: &Write, is_second: bool| {
            let _finished = Finished(&meeting);
            let in_tx = AtomicBool::new(false);
            write.run(self, &Racer { store: self.store(), record, meeting: &meeting, is_second, in_tx })
        };
        std::thread::scope(|s| {
            let first = s.spawn(|| run(first, false));
            let second = s.spawn(|| run(second, true));
            [first.join().unwrap(), second.join().unwrap()]
        })
    }

    fn race_ok(&self, record: &str, first: &Write, second: &Write) -> [Value; 2] {
        self.race(record, first, second).map(Result::unwrap)
    }
}

#[derive(Default)]
struct MeetingState {
    waiting: bool,
    round: u32,
    first_committed: bool,
    finished: bool,
}

/// Where the two threads of a race wait for each other, at most for `DEADLINE`.
#[derive(Default)]
struct Meeting {
    state: Mutex<MeetingState>,
    changed: Condvar,
}

impl Meeting {
    fn update(&self, f: impl FnOnce(&mut MeetingState)) {
        f(&mut self.state.lock().unwrap());
        self.changed.notify_all();
    }

    fn wait_while<'a>(
        &self,
        state: MutexGuard<'a, MeetingState>,
        cond: impl Fn(&MeetingState) -> bool,
    ) -> MutexGuard<'a, MeetingState> {
        self.changed.wait_timeout_while(state, DEADLINE, |s| cond(s)).unwrap().0
    }

    fn meet(&self) {
        let mut state = self.state.lock().unwrap();
        if state.waiting {
            state.waiting = false;
            state.round += 1;
            self.changed.notify_all();
            return;
        }
        state.waiting = true;
        let round = state.round;
        let mut state = self.wait_while(state, |s| s.round == round && !s.finished);
        if state.round == round {
            state.waiting = false;
        }
    }

    fn wait_for_first(&self) {
        let state = self.state.lock().unwrap();
        drop(self.wait_while(state, |s| !s.first_committed && !s.finished));
    }
}

/// Lets the other thread go when this one ends, also by a panic.
struct Finished<'a>(&'a Meeting);

impl Drop for Finished<'_> {
    fn drop(&mut self) {
        self.0.update(|s| s.finished = true);
    }
}

/// The store as one thread of a race uses it.
struct Racer<'a> {
    store: &'a RusqliteMeta,
    record: &'a str,
    meeting: &'a Meeting,
    is_second: bool,
    in_tx: AtomicBool,
}

impl Meta for Racer<'_> {
    fn read<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
    {
        assert!(!self.in_tx.load(Ordering::SeqCst), "a transaction reads on another connection");
        let seen = Cell::new(false);
        let out = self.store.read(|r| f(&Watched { inner: r, record: self.record, seen: &seen }))?;
        if seen.get() {
            self.meeting.meet();
        }
        Ok(out)
    }

    fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>,
    {
        if self.is_second {
            self.meeting.wait_for_first();
        }
        self.in_tx.store(true, Ordering::SeqCst);
        let out = self.store.tx(f);
        self.in_tx.store(false, Ordering::SeqCst);
        if !self.is_second {
            self.meeting.update(|s| s.first_committed = true);
        }
        out
    }
}

/// Notes whether a query asks for `record`.
struct Watched<'a> {
    inner: &'a dyn MetaRead,
    record: &'a str,
    seen: &'a Cell<bool>,
}

impl Watched<'_> {
    fn note(&self, params: &[SqlVal]) {
        if params.iter().any(|p| matches!(p, SqlVal::Text(s) if s == self.record)) {
            self.seen.set(true);
        }
    }
}

impl MetaRead for Watched<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        self.note(params);
        self.inner.query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        self.note(params);
        self.inner.query_opt(sql, params)
    }
}

/// A vault whose `vault:magpie` has revision 1, `OLD_URL`, and the key `old`.
fn configured_magpie() -> Vault {
    let v = Vault::open();
    v.write(&Write::Magpie(json!({ "baseUrl": OLD_URL, "apiKey": key("old") })));
    assert_eq!(v.magpie(), json!([1, OLD_URL, key("old")]));
    v
}

fn revisions(records: &[Value; 2]) -> [u64; 2] {
    records.each_ref().map(|r| r["revision"].as_u64().unwrap())
}

#[test]
fn audit_24_magpie_url_and_key_set_together_are_both_stored() {
    let url = Write::Magpie(json!({ "baseUrl": NEW_URL }));
    let api_key = Write::Magpie(json!({ "apiKey": key("new") }));
    for (first, second) in [(&url, &api_key), (&api_key, &url)] {
        let v = configured_magpie();
        let written = v.race_ok(MAGPIE, first, second);
        assert_eq!(v.magpie(), json!([3, NEW_URL, key("new")]), "{first:?} first");
        assert_eq!(revisions(&written), [2, 3], "nodes are told the revision of each write");
        assert_eq!(v.record(MAGPIE), written[1]);
    }
}

#[test]
fn audit_24_a_cleared_magpie_key_does_not_come_back() {
    let url = Write::Magpie(json!({ "baseUrl": NEW_URL }));
    let clear = Write::Magpie(json!({ "clearApiKey": true }));
    for (first, second) in [(&clear, &url), (&url, &clear)] {
        let v = configured_magpie();
        v.race_ok(MAGPIE, first, second);
        assert_eq!(v.magpie(), json!([3, NEW_URL, null]), "{first:?} first");
        let record = v.record(MAGPIE);
        assert!(record.get("encryptedApiKey").is_none() && record.get("keyHint").is_none());
    }
}

#[test]
fn audit_24_a_magpie_delete_and_a_put_both_take_effect() {
    let url = Write::Magpie(json!({ "baseUrl": NEW_URL }));
    for (first, second, left) in
        [(&Write::DeleteMagpie, &url, json!(NEW_URL)), (&url, &Write::DeleteMagpie, Value::Null)]
    {
        let v = configured_magpie();
        v.race_ok(MAGPIE, first, second);
        assert_eq!(v.magpie(), json!([3, left, null]), "{first:?} first");
        assert_eq!(v.record(MAGPIE)["cleared"], left.is_null());
    }
}

/// A write of `vault:magpie` clears a stored `vault:magpie_cloud`, so the later write decides
/// whether the legacy record is empty, and each change of it raises its revision.
#[test]
fn audit_24_magpie_and_its_legacy_cloud_record_stay_consistent() {
    let legacy = |api_key: Option<&str>| Write::Cloud(json!({ "baseUrl": OLD_URL, "apiKey": api_key }));
    let (new, stored) = (key("new"), key("legacy"));
    for unified in [Write::Magpie(json!({ "baseUrl": NEW_URL })), Write::DeleteMagpie] {
        let setup = || {
            let v = configured_magpie();
            v.write(&legacy(Some(&stored)));
            v
        };

        let v = setup();
        v.race_ok(CLOUD, &unified, &legacy(Some(&new)));
        assert_eq!(v.entries(CLOUD), [(String::new(), Some(new.clone()))], "{unified:?} first");
        assert_eq!((&v.record(MAGPIE)["revision"], &v.record(CLOUD)["revision"]), (&json!(2), &json!(3)));

        let v = setup();
        v.race_ok(CLOUD, &legacy(Some(&new)), &unified);
        assert_eq!(v.entries(CLOUD), [], "{unified:?} second");
        assert_eq!((&v.record(MAGPIE)["revision"], &v.record(CLOUD)["revision"]), (&json!(2), &json!(3)));

        // A legacy write that names no key has none to keep once the record is cleared.
        let v = setup();
        let [first, second] = v.race(CLOUD, &unified, &legacy(None));
        first.unwrap();
        let err = second.unwrap_err();
        assert_eq!((err.status, err.code), (400, "api_key_required_on_origin_change"), "{unified:?}");
        assert_eq!(v.entries(CLOUD), []);
        assert_eq!((&v.record(MAGPIE)["revision"], &v.record(CLOUD)["revision"]), (&json!(2), &json!(2)));
    }
}

#[test]
fn audit_24_two_nodes_acknowledge_at_the_same_time() {
    let v = Vault::open();
    let ack = |node, revision: u64| {
        Write::Ack(node, json!({ "revision": revision, "modelCount": revision + 10 }))
    };
    v.write(&ack("other", 1));
    v.race_ok(NODE_STATUS, &ack("a", 2), &ack("b", 3));
    v.race_ok(NODE_STATUS, &ack("b", 5), &ack("a", 4));

    let statuses = v.record(NODE_STATUS);
    let stored: Vec<_> = statuses
        .as_object()
        .unwrap()
        .iter()
        .map(|(node, st)| (node.as_str(), st["revision"].as_u64(), st["modelCount"].as_u64()))
        .collect();
    assert_eq!(
        stored,
        [("a", Some(4), Some(14)), ("b", Some(5), Some(15)), ("other", Some(1), Some(11))]
    );
}

#[test]
fn audit_24_a_cloud_write_without_a_key_keeps_the_one_stored_when_it_commits() {
    let new = key("new");
    for record in CLOUD_RECORDS {
        let rekey = put_entry(record, "p", Some(&new));
        let keyless = put_entry(record, "p", None);
        for (first, second) in [(&rekey, &keyless), (&keyless, &rekey)] {
            let v = Vault::open();
            v.write(&put_entry(record, "p", Some(&key("old"))));
            v.race_ok(record, first, second);
            assert_eq!(v.record(record)["revision"], 3, "{record}: {first:?} first");
            let entries = v.entries(record);
            assert_eq!(entries.len(), 1, "{record}");
            assert_eq!(entries[0].1.as_ref(), Some(&new), "{record}: {first:?} first");
        }
    }
}

#[test]
fn audit_24_a_deleted_cloud_key_does_not_come_back() {
    for record in CLOUD_RECORDS {
        let keyless = put_entry(record, "p", None);
        let setup = || {
            let v = Vault::open();
            v.write(&put_entry(record, "p", Some(&key("old"))));
            v
        };

        let v = setup();
        let [first, second] = v.race(record, &delete_all(record), &keyless);
        first.unwrap();
        if record == MCP {
            // An MCP server needs no key, so it is stored without one.
            second.unwrap();
            assert_eq!(v.entries(record), [("p".to_owned(), None)]);
            assert_eq!(v.record(record)["revision"], 3);
        } else {
            let err = second.unwrap_err();
            let refused = (400, "api_key_required_on_origin_change");
            assert_eq!((err.status, err.code), refused, "{record}");
            assert_eq!(v.entries(record), [], "{record}");
            assert_eq!(v.record(record)["revision"], 2, "{record}");
        }

        let v = setup();
        v.race_ok(record, &keyless, &delete_all(record));
        assert_eq!(v.entries(record), [], "{record}");
        assert_eq!(v.record(record)["revision"], 3, "{record}");
    }
}

#[test]
fn audit_24_the_later_list_replaces_the_earlier_one() {
    for record in [PROVIDERS, MCP] {
        let v = Vault::open();
        let (a, b) = (key("a"), key("b"));
        v.race_ok(record, &put_entry(record, "a", Some(&a)), &put_entry(record, "b", Some(&b)));
        assert_eq!(v.entries(record), [("b".to_owned(), Some(b))], "{record}");
        assert_eq!(v.record(record)["revision"], 2, "{record}");
    }
}

#[test]
fn audit_24_parallel_writes_in_any_order_are_all_counted() {
    const THREADS: usize = 8;
    const ROUNDS: usize = 5;
    let nodes = ["n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7"];
    let v = Vault::open();
    let start = Barrier::new(THREADS);
    std::thread::scope(|s| {
        for node in nodes {
            let (v, start) = (&v, &start);
            s.spawn(move || {
                start.wait();
                for round in 0..ROUNDS {
                    v.write(&Write::Ack(node, json!({ "revision": round })));
                    v.write(&Write::Magpie(json!({ "baseUrl": OLD_URL })));
                    v.write(&put_entry(PROVIDERS, node, Some(&key(node))));
                    v.write(&put_entry(MCP, node, None));
                }
            });
        }
    });
    for record in [MAGPIE, PROVIDERS, MCP] {
        assert_eq!(v.record(record)["revision"], THREADS * ROUNDS, "{record}");
    }
    let statuses = v.record(NODE_STATUS);
    assert_eq!(statuses.as_object().unwrap().keys().collect::<Vec<_>>(), nodes);
    assert!(statuses.as_object().unwrap().values().all(|st| st["revision"] == ROUNDS - 1));
}

/// A vault with every record stored.
fn full_vault() -> Vault {
    let v = configured_magpie();
    v.write(&Write::Ack("node", json!({ "revision": 1 })));
    for record in CLOUD_RECORDS {
        v.write(&put_entry(record, "p", Some(&key("old"))));
    }
    assert_eq!(v.rows().len(), 5);
    v
}

#[track_caller]
fn assert_refused(v: &Vault, write: &Write, status: u16, code: &str, message: &str) {
    let before = v.rows();
    let err = write.run(v, v.store()).unwrap_err();
    assert_eq!((err.status, err.code, err.message.as_str()), (status, code, message), "{write:?}");
    assert_eq!(v.rows(), before, "{write:?}");
}

const NO_VAULT_KEY: &str = "Set the PIKA_VAULT_KEY secret on the server to encrypt and store API keys.";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn audit_24_refused_magpie_requests_keep_their_answers_and_change_nothing() {
    let long_key = "x".repeat(4097);
    let bad_override = json!({ "n1": { "baseUrl": "https://example.com/other" } });
    let many: BTreeMap<_, _> =
        (0..257).map(|i| (format!("n{i}"), json!({ "baseUrl": OLD_URL }))).collect();
    let scheme = "Gateway URL must use http:// or https://.";
    let too_long = "API key exceeds maximum allowed length.";
    let override_message =
        "Invalid override URL for node n1: Gateway URL must be an origin (optionally ending in /v1).";

    let (full, keyless) = (full_vault(), Vault::open_with(false));
    keyless.write(&Write::Magpie(json!({ "baseUrl": OLD_URL })));
    for (v, body, status, code, message) in [
        (&full, json!({ "baseUrl": "ftp://example.com" }), 400, "invalid_base_url", scheme),
        (&full, json!({ "baseUrl": NEW_URL, "apiKey": long_key }), 400, "invalid_api_key", too_long),
        (
            &full,
            json!({ "baseUrl": NEW_URL, "apiKey": key("new"), "nodeOverrides": bad_override }),
            400,
            "invalid_override_url",
            override_message,
        ),
        (
            &full,
            json!({ "clearApiKey": true, "nodeOverrides": many }),
            400,
            "too_many_overrides",
            "Too many node overrides.",
        ),
        // The first of several faults is reported.
        (
            &full,
            json!({ "baseUrl": "ftp://example.com", "apiKey": long_key }),
            400,
            "invalid_base_url",
            scheme,
        ),
        (
            &full,
            json!({ "apiKey": long_key, "nodeOverrides": bad_override }),
            400,
            "invalid_api_key",
            too_long,
        ),
        (&keyless, json!({ "apiKey": long_key }), 400, "invalid_api_key", too_long),
        (
            &keyless,
            json!({ "baseUrl": NEW_URL, "apiKey": key("new") }),
            503,
            "vault_not_configured",
            NO_VAULT_KEY,
        ),
    ] {
        let before = v.rows();
        let (got, headers, answer) =
            send_json(&v.app, Method::PUT, "/api/v1/settings/magpie", &[], &body).await;
        let answer = json_body(&answer);
        assert_eq!(got.as_u16(), status, "{code}: {answer}");
        assert_eq!((&answer["error"], &answer["message"]), (&json!(code), &json!(message)));
        assert_eq!(headers["cache-control"], "no-store", "{code}");
        assert_eq!(v.rows(), before, "{code}");
    }
}

#[test]
fn audit_24_refused_cloud_writes_keep_their_errors_and_change_nothing() {
    let full = full_vault();
    let mut keyless = full_vault();
    keyless.cfg.vault_key = None;
    let long_key = "x".repeat(4097);
    let new = key("new");
    let provider = |fields: Value| {
        let mut entry = json!({ "id": "p", "baseUrl": OLD_URL });
        entry.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        entry
    };
    let server = |fields: Value| {
        let mut entry = json!({ "id": "p", "url": OLD_URL });
        entry.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        entry
    };
    let providers = |list: Vec<Value>| Write::Providers(json!({ "providers": list }));
    let servers = |list: Vec<Value>| Write::Mcp(json!({ "servers": list }));
    let one_provider = |fields: Value| providers(vec![provider(fields)]);
    let one_server = |fields: Value| servers(vec![server(fields)]);

    let https = "Cloud URL must use https://.";
    let empty_key = "API key must not be empty.";
    let too_long = "API key exceeds maximum allowed length.";
    let control = "API key must not contain control characters.";
    let cloud_origin = "A non-empty API key is required when creating or changing Cloud Magpie baseUrl.";
    let provider_origin = "API key required when creating or changing origin for provider p.";
    let server_origin = "API key required when changing origin for MCP server p.";

    for (write, code, message) in [
        (Write::Cloud(json!({ "baseUrl": "http://example.com" })), "invalid_base_url", https),
        (Write::Cloud(json!({ "baseUrl": NEW_URL })), "api_key_required_on_origin_change", cloud_origin),
        (
            Write::Cloud(json!({ "baseUrl": NEW_URL, "apiKey": " " })),
            "api_key_required_on_origin_change",
            cloud_origin,
        ),
        (Write::Cloud(json!({ "apiKey": " " })), "invalid_api_key", empty_key),
        (Write::Cloud(json!({ "baseUrl": NEW_URL, "apiKey": long_key })), "invalid_api_key", too_long),
        (Write::Cloud(json!({ "apiKey": "a\nb" })), "invalid_api_key", control),
        (
            providers((0..17).map(|_| provider(json!({ "id": "Bad Id" }))).collect()),
            "too_many_providers",
            "At most 16 direct providers are allowed.",
        ),
        (
            one_provider(json!({ "id": "Bad Id" })),
            "invalid_id",
            "Invalid provider id \"Bad Id\".",
        ),
        (
            one_provider(json!({ "id": "magpie", "apiKey": new })),
            "reserved_provider_id",
            "Provider id \"magpie\" is reserved for Cloud Magpie.",
        ),
        (
            providers(vec![provider(json!({ "apiKey": new })), provider(json!({}))]),
            "duplicate_provider_id",
            "Duplicate provider id \"p\".",
        ),
        (one_provider(json!({ "api": "a b" })), "invalid_api", "Invalid provider api."),
        (one_provider(json!({ "baseUrl": "http://example.com" })), "invalid_base_url", https),
        (
            one_provider(json!({ "contextWindow": 4095 })),
            "invalid_model_limits",
            "contextWindow must be between 4096 and 10000000.",
        ),
        (
            one_provider(json!({ "maxTokens": 255 })),
            "invalid_model_limits",
            "maxTokens must be between 256 and 1000000.",
        ),
        (
            one_provider(json!({ "contextWindow": 4096, "maxTokens": 4096 })),
            "invalid_model_limits",
            "maxTokens must be smaller than contextWindow.",
        ),
        (
            one_provider(json!({ "headers": { "bad header": "v" } })),
            "invalid_header",
            "Invalid custom header \"bad header\".",
        ),
        (
            one_provider(json!({ "baseUrl": NEW_URL })),
            "api_key_required_on_origin_change",
            provider_origin,
        ),
        (one_provider(json!({ "apiKey": "" })), "invalid_api_key", empty_key),
        (one_provider(json!({ "apiKey": long_key })), "invalid_api_key", too_long),
        (
            servers((0..17).map(|_| server(json!({ "id": "Bad Id" }))).collect()),
            "too_many_mcp_servers",
            "At most 16 remote MCP servers are allowed.",
        ),
        (one_server(json!({ "id": "" })), "invalid_id", "Invalid mcp server id \"\"."),
        (
            servers(vec![server(json!({ "apiKey": new })), server(json!({}))]),
            "duplicate_mcp_server_id",
            "Duplicate MCP server id \"p\".",
        ),
        (one_server(json!({ "url": "http://example.com" })), "invalid_mcp_url", https),
        (
            one_server(json!({ "allowedTools": vec!["t"; 65] })),
            "too_many_allowed_tools",
            "Too many allowedTools entries.",
        ),
        (
            one_server(json!({ "allowedTools": ["ok", " "] })),
            "invalid_tool_name",
            "Invalid MCP allowed tool name.",
        ),
        (one_server(json!({ "url": NEW_URL })), "api_key_required_on_origin_change", server_origin),
        (
            one_server(json!({ "url": NEW_URL, "apiKey": "" })),
            "api_key_required_on_origin_change",
            server_origin,
        ),
        (one_server(json!({ "apiKey": "" })), "invalid_api_key", empty_key),
        // A later entry that is refused takes the earlier ones with it.
        (
            providers(vec![provider(json!({ "apiKey": new })), provider(json!({ "id": "q" }))]),
            "api_key_required_on_origin_change",
            "API key required when creating or changing origin for provider q.",
        ),
    ] {
        assert_refused(&full, &write, 400, code, message);
    }
    for record in CLOUD_RECORDS {
        let write = put_entry(record, "p", Some(&new));
        assert_refused(&keyless, &write, 503, "vault_not_configured", NO_VAULT_KEY);
    }
}

#[test]
fn audit_24_a_corrupt_record_is_reported_and_kept() {
    let bad_url = json!({ "baseUrl": "ftp://example.com" });
    let good_url = json!({ "baseUrl": NEW_URL });
    let invalid = |record| match record {
        CLOUD => Write::Cloud(bad_url.clone()),
        PROVIDERS => Write::Providers(json!({ "providers": [{ "id": "", "baseUrl": "" }] })),
        _ => Write::Mcp(json!({ "servers": [{ "id": "", "url": "" }] })),
    };
    let mut cases = vec![
        (MAGPIE, Write::Magpie(bad_url.clone())),
        (MAGPIE, Write::DeleteMagpie),
        (NODE_STATUS, Write::Ack("node", json!({ "revision": 2 }))),
        // The legacy record is read last, and then nothing of either record is written.
        (CLOUD, Write::Magpie(good_url)),
        (CLOUD, Write::DeleteMagpie),
    ];
    for record in CLOUD_RECORDS {
        cases.push((record, invalid(record)));
        cases.push((record, delete_all(record)));
    }
    for (record, write) in cases {
        let v = full_vault();
        v.set_row(record, "{");
        let message =
            format!("corrupt setting {record}: EOF while parsing an object at line 1 column 1");
        assert_refused(&v, &write, 500, "db_error", &message);
    }

    // Checks that need no stored record come before the first read.
    let v = full_vault();
    for record in CLOUD_RECORDS {
        v.set_row(record, "{");
    }
    let many = |field: &str| vec![json!({ "id": "p", field: OLD_URL }); 17];
    for (write, code, message) in [
        (Write::Magpie(bad_url), "invalid_base_url", "Gateway URL must use http:// or https://."),
        (
            Write::Providers(json!({ "providers": many("baseUrl") })),
            "too_many_providers",
            "At most 16 direct providers are allowed.",
        ),
        (
            Write::Mcp(json!({ "servers": many("url") })),
            "too_many_mcp_servers",
            "At most 16 remote MCP servers are allowed.",
        ),
    ] {
        assert_refused(&v, &write, 400, code, message);
    }
}

#[test]
fn audit_24_a_write_that_the_database_refuses_changes_no_record() {
    for refused in [MAGPIE, NODE_STATUS, CLOUD, PROVIDERS, MCP] {
        let v = full_vault();
        v.store()
            .tx(|tx| {
                tx.execute_batch(&format!(
                    "CREATE TRIGGER refuse_write BEFORE INSERT ON settings WHEN NEW.key = '{refused}'
                     BEGIN SELECT RAISE(ABORT, 'refused'); END;"
                ))
            })
            .unwrap();
        let writes = match refused {
            MAGPIE => vec![Write::Magpie(json!({ "baseUrl": NEW_URL })), Write::DeleteMagpie],
            NODE_STATUS => vec![Write::Ack("node", json!({ "revision": 2 }))],
            // `vault:magpie` is written first and must not stay.
            CLOUD => vec![
                Write::Magpie(json!({ "baseUrl": NEW_URL })),
                Write::DeleteMagpie,
                put_entry(CLOUD, "", None),
                Write::DeleteCloud,
            ],
            record => vec![put_entry(record, "p", None), delete_all(record)],
        };
        for write in writes {
            assert_refused(&v, &write, 500, "db_error", "write settings failed: refused");
        }
    }
}
