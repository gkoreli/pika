//! RFC-009 Step 1 Native Axum server integration tests:
//!
//! Verifies the real `pika-server` Axum HTTP router + `RusqliteMeta` + `LocalObjects` stack for:
//! - A public route with more secret values than `MAX_SCOPE_BYTES (2 MiB)` serving `200` with
//!   rule-matched secrets redacted
//! - Corrupt `.pdx` (`StorageInconsistency`) returning `503 storage_inconsistency` on reads.

mod common;

use std::fmt::Write as _;

use axum::http::{Method, StatusCode};
use common::{json_body, send, send_json, test_config};
use pika::ServerRuntime;
use pika::http::router;
use pika_core::catalog::{get_stream_by_key, list_segments};
use pika_core::traits::{Meta, Objects};
use pika_core::util::local_project_key;
use serde_json::json;
use tempfile::TempDir;

fn many_secrets_text() -> String {
    let pad = "Aa0Bb1Cc2Dd3Ee4F".repeat(31);
    let mut s = String::with_capacity(4_800 * 512 + 64);
    for i in 0..4_800 {
        let _ = write!(s, "ghp_{i:04}{pad} ");
    }
    s
}

#[tokio::test]
async fn native_server_scope_cap_and_storage_inconsistency() {
    let dir = TempDir::new().unwrap();
    let cfg = test_config(&dir);
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());

    // Create a node with read access + publish project `/w/native-pub`.
    let (st, _, node_body) = send_json(
        &app,
        Method::POST,
        "/api/v1/nodes",
        &[],
        &json!({ "name": "nat-dev", "readAccess": true }),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let node_json = json_body(&node_body);
    let node_id = node_json["id"].as_str().unwrap().to_owned();
    let node_tok = node_json["token"].as_str().unwrap().to_owned();
    let auth = format!("Bearer {node_tok}");
    let auth_hdr = [("authorization", auth.as_str())];

    let pub_key = local_project_key(&node_id, "/w/native-pub");
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        "/api/v1/settings/publishing",
        &[],
        &json!({ "projectKey": pub_key, "published": true }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 1. A public route whose session exceeds MAX_SCOPE_BYTES serves 200 and hides rule matches.
    let huge = many_secrets_text();
    let hdr = json!({
        "type": "session",
        "version": 3,
        "id": "nat-many",
        "timestamp": "2026-06-01T00:00:00Z",
        "cwd": "/w/native-pub"
    })
    .to_string();
    let user_line = json!({
        "type": "message",
        "id": "u1",
        "timestamp": "2026-06-01T00:00:01Z",
        "message": { "role": "user", "content": huge }
    })
    .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/node/ingest/batch",
        &auth_hdr,
        &json!({
            "streams": [
                { "key": "session:nat-many", "kind": "session", "offset": 0, "lines": [hdr, user_line] }
            ]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, body) = send(
        &app,
        Method::GET,
        "/api/public/sessions/nat-many/export",
        &[],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let body_text = String::from_utf8_lossy(&body);
    assert!(body_text.contains("[REDACTED:API_KEY]"));
    assert!(!body_text.contains("ghp_0000"));

    // 2. Corrupt `.pdx` sidecar raw_len returns `503 storage_inconsistency` on reads.
    let clean_hdr = json!({
        "type": "session",
        "version": 3,
        "id": "nat-pdx-corrupt",
        "timestamp": "2026-06-01T00:00:00Z",
        "cwd": "/w/native-pub"
    })
    .to_string();
    let clean_u = json!({
        "type": "message",
        "id": "u1",
        "timestamp": "2026-06-01T00:00:01Z",
        "message": { "role": "user", "content": "clean prompt" }
    })
    .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/node/ingest/batch",
        &auth_hdr,
        &json!({ "streams": [{ "key": "session:nat-pdx-corrupt", "kind": "session", "offset": 0, "lines": [clean_hdr, clean_u] }] }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let store = rt.users.get_or_open("default").unwrap();
    let codec = pika::runtime::RealZstd;
    let clock = pika::runtime::SystemClock;
    let id_gen = pika::runtime::UlidIdGen;
    let stream_id = store
        .meta
        .read(|r| Ok(get_stream_by_key(r, "session:nat-pdx-corrupt")?.unwrap().id))
        .unwrap();
    pika_core::seal::seal_stream(
        &rt.engine_config,
        "default",
        stream_id,
        store.meta.as_ref(),
        &rt.objects,
        &codec,
        &clock,
        &id_gen,
    )
    .await
    .unwrap();

    let segs = store
        .meta
        .read(|r| list_segments(r, stream_id))
        .unwrap();
    let pdx_key = segs[0].sidecar.clone();
    let mut pdx_bytes = rt.objects.get_all(&pdx_key).await.unwrap();
    let off = pika_core::pdx::PDX_HEADER_LEN + 14;
    let bad_len = u32::from_le_bytes(pdx_bytes[off..off + 4].try_into().unwrap()).wrapping_add(11);
    pdx_bytes[off..off + 4].copy_from_slice(&bad_len.to_le_bytes());
    rt.objects.put(&pdx_key, pdx_bytes).await.unwrap();

    let (st, _, body) = send(
        &app,
        Method::GET,
        "/api/v1/sessions/nat-pdx-corrupt/trace",
        &[],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json_body(&body)["error"], "storage_inconsistency");

    rt.shutdown().await;
}
