//! Vault write contracts of the native server: parallel writes to one record all take effect and
//! raise its revision once each, and a refused write changes nothing.

mod common;

use std::collections::BTreeMap;
use std::sync::{Arc, Barrier};

use common::test_config;
use pika::ServerRuntime;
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

fn key(name: &str) -> String {
    ["vault", "test", "value", name].join("-")
}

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
    fn run(&self, v: &Vault) -> Result<Value, VaultError> {
        fn req<T: serde::de::DeserializeOwned>(body: &Value) -> T {
            serde_json::from_value(body.clone()).unwrap()
        }
        fn record<T: serde::Serialize>((record, _): (T, Value)) -> Value {
            serde_json::to_value(record).unwrap()
        }
        let (meta, clock, ws, cfg) = (v.store(), &SystemClock, v.user.ws.as_ref(), &v.cfg);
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

fn put_entry(record: &str, id: &str, api_key: Option<&str>) -> Write {
    match record {
        CLOUD => Write::Cloud(json!({ "baseUrl": OLD_URL, "apiKey": api_key })),
        PROVIDERS => Write::Providers(json!({
            "providers": [{ "id": id, "baseUrl": OLD_URL, "apiKey": api_key }],
        })),
        MCP => Write::Mcp(json!({
            "servers": [{ "id": id, "url": OLD_URL, "apiKey": api_key }],
        })),
        other => panic!("not a cloud list record: {other}"),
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
    user: Arc<UserHandle>,
    cfg: WorkerConfig,
    _rt: ServerRuntime,
    _dir: TempDir,
}

impl Vault {
    fn open() -> Self {
        let dir = TempDir::new().unwrap();
        let rt = ServerRuntime::open(test_config(&dir)).unwrap();
        let state = rt.app_state();
        Self {
            cfg: state.backend_config.as_ref().clone(),
            user: rt.users.get_or_open(UID).unwrap(),
            _rt: rt,
            _dir: dir,
        }
    }

    fn store(&self) -> &RusqliteMeta {
        &self.user.meta
    }

    fn write(&self, write: &Write) {
        write.run(self).unwrap();
    }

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

    fn magpie(&self) -> Value {
        let node = get_node_magpie_payload(self.store(), &self.cfg, UID, "node").unwrap();
        json!([node["revision"], node["baseUrl"], node["apiKey"]])
    }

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

    fn parallel(&self, a: &Write, b: &Write) -> [Result<Value, VaultError>; 2] {
        let start = Barrier::new(2);
        std::thread::scope(|s| {
            let t1 = s.spawn(|| {
                start.wait();
                a.run(self)
            });
            let t2 = s.spawn(|| {
                start.wait();
                b.run(self)
            });
            [t1.join().unwrap(), t2.join().unwrap()]
        })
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

#[test]
fn audit_24_parallel_magpie_url_and_key_both_persist() {
    let v = Vault::open();
    v.write(&Write::Magpie(json!({ "baseUrl": OLD_URL, "apiKey": key("old") })));
    let start = Barrier::new(2);
    std::thread::scope(|s| {
        let (v, start) = (&v, &start);
        s.spawn(move || {
            start.wait();
            v.write(&Write::Magpie(json!({ "baseUrl": NEW_URL })));
        });
        s.spawn(move || {
            start.wait();
            v.write(&Write::Magpie(json!({ "apiKey": key("new") })));
        });
    });
    assert_eq!(v.magpie(), json!([3, NEW_URL, key("new")]));
}

#[test]
fn audit_24_a_cleared_magpie_key_does_not_come_back() {
    let v = Vault::open();
    v.write(&Write::Magpie(json!({ "baseUrl": OLD_URL, "apiKey": key("old") })));
    let [r1, r2] = v.parallel(
        &Write::Magpie(json!({ "clearApiKey": true })),
        &Write::Magpie(json!({ "baseUrl": NEW_URL })),
    );
    r1.unwrap();
    r2.unwrap();
    assert_eq!(v.magpie(), json!([3, NEW_URL, null]));
    let record = v.record(MAGPIE);
    assert!(record.get("encryptedApiKey").is_none() && record.get("keyHint").is_none());
}

#[test]
fn audit_24_a_magpie_delete_and_a_put_both_take_effect() {
    let v = Vault::open();
    v.write(&Write::Magpie(json!({ "baseUrl": OLD_URL, "apiKey": key("old") })));
    let [r1, r2] = v.parallel(&Write::DeleteMagpie, &Write::Magpie(json!({ "baseUrl": NEW_URL })));
    r1.unwrap();
    r2.unwrap();
    let magpie = v.magpie();
    assert_eq!(magpie[0], 3);
    assert_eq!(magpie[2], Value::Null);
    let cleared = v.record(MAGPIE)["cleared"].as_bool().unwrap();
    assert_eq!(magpie[1], if cleared { Value::Null } else { json!(NEW_URL) });
}

#[test]
fn audit_24_a_deleted_cloud_key_does_not_come_back() {
    for record in CLOUD_RECORDS {
        let v = Vault::open();
        v.write(&put_entry(record, "p", Some(&key("old"))));
        let [del, put] = v.parallel(&delete_all(record), &put_entry(record, "p", None));
        del.unwrap();
        let entries = v.entries(record);
        match (record, put) {
            (MCP, Ok(_)) => {
                assert_eq!(v.record(record)["revision"], 3);
                assert!(entries.is_empty() || entries == [("p".to_owned(), None)], "{entries:?}");
            }
            (_, Ok(_)) => {
                assert_eq!(v.record(record)["revision"], 3, "{record}");
                assert!(entries.is_empty(), "{record}: {entries:?}");
            }
            (_, Err(err)) => {
                assert_eq!((err.status, err.code), (400, "api_key_required_on_origin_change"), "{record}");
                assert_eq!(v.record(record)["revision"], 2, "{record}");
                assert!(entries.is_empty(), "{record}: {entries:?}");
            }
        }
    }
}

#[test]
fn audit_24_a_cloud_write_without_a_key_keeps_the_stored_one() {
    let new = key("new");
    for record in CLOUD_RECORDS {
        let v = Vault::open();
        v.write(&put_entry(record, "p", Some(&key("old"))));
        let [r1, r2] = v.parallel(&put_entry(record, "p", Some(&new)), &put_entry(record, "p", None));
        r1.unwrap();
        r2.unwrap();
        assert_eq!(v.record(record)["revision"], 3, "{record}");
        let entries = v.entries(record);
        assert_eq!(entries.len(), 1, "{record}");
        assert_eq!(entries[0].1.as_ref(), Some(&new), "{record}");
    }
}

#[test]
fn audit_24_refused_write_leaves_stored_record_unchanged() {
    let v = Vault::open();
    v.write(&Write::Magpie(json!({ "baseUrl": OLD_URL, "apiKey": key("old") })));
    let before = v.rows();
    let err = Write::Magpie(json!({ "baseUrl": "ftp://example.com" })).run(&v).unwrap_err();
    assert_eq!((err.status, err.code), (400, "invalid_base_url"));
    assert_eq!(v.rows(), before);
}
