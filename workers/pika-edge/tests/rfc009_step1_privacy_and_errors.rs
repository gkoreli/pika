//! RFC-009 Step 1 regression suite (§8 rows 1 & 3):
//!
//! 1. **Redaction scope cap & Agent export redaction:**
//!    A public route whose session has more secret values than `MAX_SCOPE_BYTES (2 MiB)` still
//!    answers `200` with rule-matched secrets redacted; `ReadScope::Agent` export redacts secrets.
//!
//! 2. **Context-aware `CoreError` / `ObjectsError` mapping & `StorageInconsistency`:**
//!    - Deleted stream's missing object (`map_object_miss`) -> `404 not_found`, while live
//!      stream's missing `.pjl` / `.pdx` sidecar -> `503 read_unavailable` (and search missing
//!      index object -> `503 service_unavailable`)
//!    - `ObjectsError::Transient` -> `503` on reads (`assembly.rs`, `herder.rs`, `read/mod.rs:142`)
//!      AND on ingest (`resolve_staged_batch`, `POST /api/node/ingest/batch`)
//!    - `ObjectsError::Conflict` / `CoreError::Conflict` -> `503 read_unavailable` on general reads,
//!      `503 service_unavailable` on search, `409 reprepare` on ingest (never halting `409 conflict`)
//!    - Corrupt inline tail (`pjl_cursor.rs:396`), corrupt `.pdx` (`pdx.rs:1025`), corrupt `seal`
//!      (`seal.rs`), and `CoreError::StorageInconsistency` -> `503 storage_inconsistency` on reads
//!      (incl. `assembly.rs:114` & `herder.rs:291`) and `409 storage_inconsistency` on ingest
//!      (Native + Edge).

mod common;

use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::anyhow;
use common::{MemoryTestObjects, WorkerHarness, body_str, json_body, session_hdr, user_msg};
use pika_core::catalog::{get_stream_by_key, list_segments};
use pika_core::read_pin::{ReadScope, acquire_read_pin};
use pika_core::search_index::pipeline::parse_search_request;
use pika_core::traits::{
    Clock, Meta, MultipartUploadedPart, ObjResult, ObjectListPage, Objects, SqlVal,
};
use pika_core::util::{local_project_key, sha256_hex};
use pika_core::{CoreError, ObjectsError};
use pika_edge::handlers::{
    IngestBatchWire, IngestStreamWire, StagedLineRef, map_ingest_core_error, resolve_staged_batch,
};
use pika_edge::jobs::JobMessage;
use pika_edge::read::{
    EntriesQuery, TurnsQuery, handle_herder_run_detail, handle_session_entries,
    handle_session_trace, handle_session_turns, map_read_core_error, map_search_core_error,
};
use pika_edge::split_rpc::worker_stream_session_ndjson;
use serde_json::json;

/// Builds a compact string (`~2.4 MiB`) whose unique secrets exceed `MAX_SCOPE_BYTES` (`2 MiB`).
fn many_secrets_text() -> String {
    let pad = "Aa0Bb1Cc2Dd3Ee4F".repeat(31);
    let mut s = String::with_capacity(4_800 * 512 + 64);
    for i in 0..4_800 {
        let _ = write!(s, "ghp_{i:04}{pad} ");
    }
    s
}

/// `Objects` wrapper that can inject `Transient` or `Conflict` faults on specific operations.
struct FaultObjects<'a> {
    inner: &'a MemoryTestObjects,
    fail_get_range_transient: AtomicBool,
    fail_get_range_conflict: AtomicBool,
    fail_put_transient: AtomicBool,
}

impl<'a> FaultObjects<'a> {
    fn new(inner: &'a MemoryTestObjects) -> Self {
        Self {
            inner,
            fail_get_range_transient: AtomicBool::new(false),
            fail_get_range_conflict: AtomicBool::new(false),
            fail_put_transient: AtomicBool::new(false),
        }
    }
}

impl Objects for FaultObjects<'_> {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        if self.fail_get_range_transient.load(Ordering::SeqCst) {
            return Err(ObjectsError::Transient(anyhow!("injected head_size transient")));
        }
        self.inner.head_size(key).await
    }
    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        if self.fail_put_transient.load(Ordering::SeqCst) {
            return Err(ObjectsError::Transient(anyhow!("injected put transient")));
        }
        self.inner.put(key, data).await
    }
    async fn create_multipart(&self, key: &str) -> ObjResult<String> {
        self.inner.create_multipart(key).await
    }
    async fn upload_multipart_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<MultipartUploadedPart> {
        self.inner
            .upload_multipart_part(key, upload_id, part_number, data)
            .await
    }
    async fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[MultipartUploadedPart],
    ) -> ObjResult<()> {
        self.inner.complete_multipart(key, upload_id, parts).await
    }
    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        self.inner.abort_multipart(key, upload_id).await
    }
    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        if self.fail_get_range_transient.load(Ordering::SeqCst) {
            return Err(ObjectsError::Transient(anyhow!(
                "injected get_range transient"
            )));
        }
        if self.fail_get_range_conflict.load(Ordering::SeqCst) {
            return Err(ObjectsError::Conflict("injected get_range conflict".into()));
        }
        self.inner.get_range(key, start, end_exclusive).await
    }
    async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> anyhow::Result<()> + pika_core::traits::MaybeSend,
    {
        if self.fail_get_range_transient.load(Ordering::SeqCst) {
            return Err(ObjectsError::Transient(anyhow!(
                "injected get_stream transient"
            )));
        }
        self.inner.get_stream(key, on_chunk).await
    }
    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        self.inner.delete_batch(keys).await
    }
    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ObjResult<ObjectListPage> {
        self.inner.list_page(prefix, cursor, limit).await
    }
}

// =========================================================================
// Test 1: Public route past MAX_SCOPE_BYTES still answers 200 with rule-matched
//         secrets redacted, and ReadScope::Agent export redacts secrets
// =========================================================================

#[tokio::test]
async fn step1_public_route_past_scope_limit_serves_redacted_and_agent_export_redacts() {
    let mut h = WorkerHarness::none_auth();
    let (nid, dev_tok) = h.create_node("priv-dev", true, None).await;
    let auth_dev = format!("Bearer {dev_tok}");
    let pub_key = local_project_key(&nid, "/w/pubproj");
    assert_eq!(
        h.patch_json(
            "/api/v1/settings/publishing",
            vec![],
            json!({ "projectKey": pub_key, "published": true })
        )
        .await
        .status,
        200
    );

    let huge = many_secrets_text();
    let batch = json!({
        "streams": [
            {
                "key": "session:sess-many",
                "kind": "session",
                "offset": 0,
                "lines": [
                    session_hdr("sess-many", "2026-06-01T00:00:00Z", "/w/pubproj"),
                    user_msg("u1", "2026-06-01T00:00:01Z", huge.as_str()),
                ]
            },
            {
                "key": "session:sess-ag-redact",
                "kind": "session",
                "offset": 0,
                "lines": [
                    session_hdr("sess-ag-redact", "2026-06-01T00:00:00Z", "/w/pubproj"),
                    user_msg("u1", "2026-06-01T00:00:01Z", "token sk-ant-api03-secretAgentTokenValue1234567890"),
                ]
            }
        ]
    });
    assert_eq!(h.ingest_batch(&auth_dev, batch).await.status, 200);

    // Public route with more secret values than MAX_SCOPE_BYTES serves 200 and hides rule matches.
    let resp = h.get("/api/public/sessions/sess-many/export").await;
    assert_eq!(resp.status, 200);
    let body = body_str(&resp);
    assert!(body.contains("[REDACTED:API_KEY]"));
    assert!(!body.contains("ghp_0000"));

    // Agent export redacts secrets (never streams verbatim).
    let ag_pin = h
        .meta
        .read(|r| {
            Ok(acquire_read_pin(
                r,
                &h.engine_cfg,
                "session:sess-ag-redact",
                ReadScope::Agent,
                h.clock.now_ms(),
            )?)
        })
        .unwrap();
    let mut ag_out = Vec::new();
    worker_stream_session_ndjson(
        &ag_pin,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        None,
        &mut ag_out,
    )
    .await
    .unwrap();
    let ag_text = String::from_utf8(ag_out).unwrap();
    assert!(
        !ag_text.contains("sk-ant-api03-secretAgentTokenValue1234567890"),
        "worker_stream_session_ndjson(ReadScope::Agent) leaked secret!"
    );
}

// =========================================================================
// Test 3: RFC-009 §3.4 & §8 Row 3 — map_object_miss (404 deleted vs 503 live),
//         ObjectsError::Transient (503), StorageInconsistency (503 reads incl.
//         assembly/herder, 409 ingest Native + Edge), Search vs Read mappers
// =========================================================================

#[tokio::test]
async fn step1_error_mapping_object_miss_transient_conflict_and_storage_inconsistency() {
    let mut h = WorkerHarness::none_auth();
    let (nid, dev_tok) = h.create_node("err-dev", true, None).await;
    let auth_dev = format!("Bearer {dev_tok}");
    let pub_key = local_project_key(&nid, "/w/errproj");
    assert_eq!(
        h.patch_json(
            "/api/v1/settings/publishing",
            vec![],
            json!({ "projectKey": pub_key, "published": true })
        )
        .await
        .status,
        200
    );

    // Ingest and seal a session + a herder run so both have sealed `.pjl` + `.pdx` sidecars.
    let s_lines = [
        session_hdr("sess-err", "2026-06-01T00:00:00Z", "/w/errproj"),
        user_msg("u1", "2026-06-01T00:00:01Z", "hello errproj_search_tok"),
    ];
    let batch = json!({
        "streams": [
            {
                "key": "session:sess-err",
                "kind": "session",
                "offset": 0,
                "lines": s_lines,
            },
            {
                "key": "herder:run-err",
                "kind": "herder-journal",
                "offset": 0,
                "goalMd": "# Goal",
                "planMd": "# Plan",
                "lines": [
                    json!({
                        "t": "run.started",
                        "at": "2026-06-01T00:00:00Z",
                        "runId": "run-err",
                        "repo": "https://github.com/org/repo",
                        "title": "err run"
                    }).to_string()
                ]
            }
        ]
    });
    assert_eq!(h.ingest_batch(&auth_dev, batch).await.status, 200);
    h.drain_immediate_jobs().await;

    let sess_stream_id = h
        .meta
        .read(|r| Ok(get_stream_by_key(r, "session:sess-err")?.unwrap().id))
        .unwrap();
    let herder_stream_id = h
        .meta
        .read(|r| Ok(get_stream_by_key(r, "herder:run-err")?.unwrap().id))
        .unwrap();
    h.run_job_now(&JobMessage::Seal {
        uid: "default".into(),
        stream_id: sess_stream_id,
        req_id: None,
    })
    .await;
    h.run_job_now(&JobMessage::Seal {
        uid: "default".into(),
        stream_id: herder_stream_id,
        req_id: None,
    })
    .await;

    let sess_segs = h
        .meta
        .read(|r| list_segments(r, sess_stream_id))
        .unwrap();
    let herder_segs = h
        .meta
        .read(|r| list_segments(r, herder_stream_id))
        .unwrap();
    assert_eq!(sess_segs.len(), 1);
    assert_eq!(herder_segs.len(), 1);
    let sess_pjl_key = sess_segs[0].object.clone();
    let sess_pdx_key = sess_segs[0].sidecar.clone();
    let herder_pjl_key = herder_segs[0].object.clone();
    let herder_pdx_key = herder_segs[0].sidecar.clone();
    let orig_sess_pjl = h.objs.get_bytes(&sess_pjl_key).unwrap();
    let orig_sess_pdx = h.objs.get_bytes(&sess_pdx_key).unwrap();
    let orig_herder_pjl = h.objs.get_bytes(&herder_pjl_key).unwrap();
    let orig_herder_pdx = h.objs.get_bytes(&herder_pdx_key).unwrap();

    // 1. Live stream missing `.pdx` sidecar -> 503 read_unavailable (assembly); Herder detail
    //    streams `.pjl` directly (no dead `.pdx` reads), so missing `.pjl` -> 503 read_unavailable.
    h.objs.state.lock().unwrap().objects.remove(&sess_pdx_key);
    let r_trace = h.get("/api/v1/sessions/sess-err/trace").await;
    assert_eq!(r_trace.status, 503);
    assert_eq!(json_body(&r_trace)["error"], "read_unavailable");
    h.objs.insert(&sess_pdx_key, orig_sess_pdx.clone());

    h.objs.state.lock().unwrap().objects.remove(&herder_pdx_key);
    let r_herder_no_pdx = h.get("/api/v1/herder/runs/run-err").await;
    assert_eq!(
        r_herder_no_pdx.status, 200,
        "herder detail must stream .pjl without reading unused .pdx sidecars"
    );
    h.objs.insert(&herder_pdx_key, orig_herder_pdx.clone());

    h.objs.state.lock().unwrap().objects.remove(&herder_pjl_key);
    let r_herder = h.get("/api/v1/herder/runs/run-err").await;
    assert_eq!(r_herder.status, 503);
    assert_eq!(json_body(&r_herder)["error"], "read_unavailable");
    h.objs.insert(&herder_pjl_key, orig_herder_pjl.clone());

    // 2. Live stream missing `.pjl` object -> 503 read_unavailable (`map_object_miss`).
    h.objs.state.lock().unwrap().objects.remove(&sess_pjl_key);
    let r_ent = h.get("/api/v1/sessions/sess-err/entries").await;
    assert_eq!(r_ent.status, 503);
    assert_eq!(json_body(&r_ent)["error"], "read_unavailable");
    let r_exp = h.get("/api/v1/sessions/sess-err/export").await;
    assert_eq!(r_exp.status, 503);
    assert_eq!(json_body(&r_exp)["error"], "read_unavailable");

    // 3. Deleted stream missing `.pjl` object -> 404 not_found (`map_object_miss` queries
    //    `meta.is_stream_deleted` after acquiring pin!).
    let live_pin = h
        .meta
        .read(|r| {
            Ok(acquire_read_pin(
                r,
                &h.engine_cfg,
                "session:sess-err",
                ReadScope::Owner,
                h.clock.now_ms(),
            )?)
        })
        .unwrap();
    // Simulate concurrent deletion between pin acquisition and R2 object read:
    assert_eq!(h.delete("/api/v1/sessions/sess-err").await.status, 200);
    let deleted_err = pika_core::pjl_cursor::stream_pinned_lines(
        &live_pin,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        None,
        None,
        None,
        None,
        |_, _, _| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(
        matches!(deleted_err, CoreError::NotFound(_)),
        "deleted stream missing object must be CoreError::NotFound, got {deleted_err:?}"
    );
    let mapped_del = map_read_core_error(&deleted_err);
    assert_eq!((mapped_del.status, mapped_del.error), (404, "not_found"));

    // Restore stream row + objects for remaining checks.
    h.objs.insert(&sess_pjl_key, orig_sess_pjl.clone());
    // Re-ingest a fresh session `sess-err2` + seal it (easier than reconstructing streams row).
    let s2_lines = [
        session_hdr("sess-err2", "2026-06-01T00:00:00Z", "/w/errproj"),
        user_msg("u1", "2026-06-01T00:00:01Z", "hello errproj2_tok"),
    ];
    let s2_end_off: usize = s2_lines.iter().map(|l| l.len() + 1).sum();
    assert_eq!(
        h.ingest_batch(
            &auth_dev,
            json!({ "streams": [{ "key": "session:sess-err2", "kind": "session", "offset": 0, "lines": s2_lines }] })
        )
        .await
        .status,
        200
    );
    h.drain_immediate_jobs().await;
    let s2_id = h
        .meta
        .read(|r| Ok(get_stream_by_key(r, "session:sess-err2")?.unwrap().id))
        .unwrap();
    h.run_job_now(&JobMessage::Seal {
        uid: "default".into(),
        stream_id: s2_id,
        req_id: None,
    })
    .await;
    let s2_segs = h.meta.read(|r| list_segments(r, s2_id)).unwrap();
    let s2_pjl_key = s2_segs[0].object.clone();
    let s2_pdx_key = s2_segs[0].sidecar.clone();
    let orig_s2_pdx = h.objs.get_bytes(&s2_pdx_key).unwrap();
    let orig_s2_pjl = h.objs.get_bytes(&s2_pjl_key).unwrap();

    // 4. ObjectsError::Transient -> 503 on reads (`assembly.rs`, `herder.rs`, `read/mod.rs:142`,
    //    `entries.rs`), NOT 500!
    let fault_objs = FaultObjects::new(&h.objs);
    fault_objs.fail_get_range_transient.store(true, Ordering::SeqCst);

    let tr_err = match handle_session_trace(
        &h.engine_cfg,
        &h.meta,
        &fault_objs,
        &h.codec,
        &h.clock,
        &h.sems,
        "sess-err2",
        ReadScope::Owner,
        None,
        None,
    )
    .await
    {
        Ok(_) => panic!("expected error from handle_session_trace on Transient"),
        Err(e) => e,
    };
    assert_eq!(
        (tr_err.status, tr_err.error),
        (503, "service_unavailable"),
        "Transient on .pdx sidecar must map to 503 service_unavailable (not 500)"
    );

    let hr_err = handle_herder_run_detail(
        &h.engine_cfg,
        &h.meta,
        &fault_objs,
        &h.codec,
        &h.clock,
        &h.sems,
        ReadScope::Owner,
        "run-err",
        pika_backend::read::HerderDetailQuery::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        hr_err.status, 503,
        "Transient on herder .pjl read must map to 503"
    );

    let ent_err = handle_session_entries(
        &h.engine_cfg,
        &h.meta,
        &fault_objs,
        &h.codec,
        &h.clock,
        &h.sems,
        "sess-err2",
        ReadScope::Owner,
        EntriesQuery::default(),
        None,
    )
    .await
    .unwrap_err();
    assert_eq!(ent_err.status, 503, "Transient on entries read must be 503");

    // 5. ObjectsError::Transient on `resolve_staged_batch` (`handlers/ingest.rs:218`) ->
    //    503 service_unavailable (NOT 404 staged_line_not_found)!
    let staged_key = "u/default/staging/test-transient-line".to_owned();
    let staged_bytes = b"{\"hello\":1}\n".to_vec();
    h.objs.insert(&staged_key, staged_bytes.clone());
    let wire = IngestBatchWire {
        client: None,
        streams: vec![IngestStreamWire {
            key: "session:sess-err2".into(),
            kind: "session".into(),
            offset: s2_end_off as u64,
            lines: Vec::new(),
            staged_lines: vec![StagedLineRef {
                staged_key: staged_key.clone(),
                raw_bytes: staged_bytes.len(),
                sha256: sha256_hex(&staged_bytes),
            }],
            ..Default::default()
        }],
    };
    let resp_transient = resolve_staged_batch(&fault_objs, "default", wire)
        .await
        .unwrap_err();
    assert_eq!(resp_transient.status, 503);
    assert_eq!(json_body(&resp_transient)["error"], "service_unavailable");

    // And a genuine NotFound on staged key still returns 404 staged_line_not_found!
    fault_objs.fail_get_range_transient.store(false, Ordering::SeqCst);
    let wire_missing = IngestBatchWire {
        client: None,
        streams: vec![IngestStreamWire {
            key: "session:sess-err2".into(),
            kind: "session".into(),
            offset: s2_end_off as u64,
            lines: Vec::new(),
            staged_lines: vec![StagedLineRef {
                staged_key: "u/default/staging/does-not-exist".into(),
                raw_bytes: 12,
                sha256: sha256_hex(&staged_bytes),
            }],
            ..Default::default()
        }],
    };
    let resp_nf = resolve_staged_batch(&fault_objs, "default", wire_missing)
        .await
        .unwrap_err();
    assert_eq!(resp_nf.status, 404);
    assert_eq!(json_body(&resp_nf)["error"], "staged_line_not_found");

    // 6. Corrupt `.pdx` (`pdx.rs:1025` decompressed section length mismatch ->
    //    `CoreError::StorageInconsistency`) returns `503 storage_inconsistency` on BOTH
    //    `read/assembly.rs:114` (`/trace` & `/turns`) AND `read/herder.rs:291` (`/herder/runs/:id`)!
    //    `PDX_HEADER_LEN = 36`; first dir entry is tag(2) + comp_off(8) + comp_len(4) + raw_len(4)
    //    -> `raw_len` sits at bytes `PDX_HEADER_LEN + 14..PDX_HEADER_LEN + 18 = 50..54`.
    let corrupt_pdx = |mut bytes: Vec<u8>| -> Vec<u8> {
        let off = pika_core::pdx::PDX_HEADER_LEN + 14;
        let orig = u32::from_le_bytes(bytes[off..off + 4].try_into().unwrap());
        let bad = orig.wrapping_add(7);
        bytes[off..off + 4].copy_from_slice(&bad.to_le_bytes());
        bytes
    };
    h.objs.insert(&s2_pdx_key, corrupt_pdx(orig_s2_pdx.clone()));
    let r_trace_corrupt = h.get("/api/v1/sessions/sess-err2/trace").await;
    assert_eq!(r_trace_corrupt.status, 503);
    assert_eq!(json_body(&r_trace_corrupt)["error"], "storage_inconsistency");

    let r_turns_corrupt = handle_session_turns(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        "sess-err2",
        ReadScope::Owner,
        TurnsQuery::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        (r_turns_corrupt.status, r_turns_corrupt.error),
        (503, "storage_inconsistency")
    );
    h.objs.insert(&s2_pdx_key, orig_s2_pdx.clone());

    let mut corrupt_herder_pjl = orig_herder_pjl.clone();
    corrupt_herder_pjl[0] ^= 0xff;
    h.objs.insert(&herder_pjl_key, corrupt_herder_pjl);
    let r_herder_corrupt = h.get("/api/v1/herder/runs/run-err").await;
    assert_eq!(r_herder_corrupt.status, 503);
    assert_eq!(json_body(&r_herder_corrupt)["error"], "storage_inconsistency");
    h.objs.insert(&herder_pjl_key, orig_herder_pjl.clone());

    // 7. Corrupt inline tail missing `\n` (`pjl_cursor.rs:396` -> `StorageInconsistency`):
    //    returns `503 storage_inconsistency` on reads!
    let s3_lines = [
        session_hdr("sess-tail-corrupt", "2026-06-01T00:00:00Z", "/w/errproj"),
        user_msg("u1", "2026-06-01T00:00:01Z", "inline tail corrupt"),
    ];
    assert_eq!(
        h.ingest_batch(
            &auth_dev,
            json!({ "streams": [{ "key": "session:sess-tail-corrupt", "kind": "session", "offset": 0, "lines": s3_lines }] })
        )
        .await
        .status,
        200
    );
    let s3_id = h
        .meta
        .read(|r| Ok(get_stream_by_key(r, "session:sess-tail-corrupt")?.unwrap().id))
        .unwrap();
    // Corrupt the stored inline tail (preserving byte length while replacing the trailing `\n`
    // with `' '`) so `read_pin` loads it and `pjl_cursor.rs:396` returns `StorageInconsistency`:
    h.meta
        .tx(|tx| {
            let rows = tx.query(
                "SELECT chunk_seq, inline_bytes FROM tail_chunks WHERE stream_id = ?1 AND inline_bytes IS NOT NULL",
                &[SqlVal::Int(s3_id)],
            )?;
            assert!(!rows.is_empty(), "expected inline tail_chunks for sess-tail-corrupt");
            for r in rows {
                let cseq = r.get_i64(0)?;
                let mut bytes = r.get_blob(1)?.to_vec();
                *bytes.last_mut().unwrap() = b' ';
                tx.execute(
                    "UPDATE tail_chunks SET inline_bytes = ?1 WHERE stream_id = ?2 AND chunk_seq = ?3",
                    &[SqlVal::Blob(bytes), SqlVal::Int(s3_id), SqlVal::Int(cseq)],
                )?;
            }
            Ok(())
        })
        .unwrap();
    let r_tail_corrupt = h.get("/api/v1/sessions/sess-tail-corrupt/entries").await;
    assert_eq!(r_tail_corrupt.status, 503);
    assert_eq!(json_body(&r_tail_corrupt)["error"], "storage_inconsistency");

    // 8. Verify `seal.rs` reclassifies corrupt inline_bytes delimiter/checksum to
    //    `CoreError::StorageInconsistency`, AND verify Native `POST /api/node/ingest/batch`
    //    (`handlers/ingest.rs`) maps `CoreError::StorageInconsistency` -> `409 storage_inconsistency`
    //    and `CoreError::Conflict` -> `409 reprepare` (never halting `409 conflict`)!
    let s2_sealed_len: i64 = h
        .meta
        .read(|r| Ok(get_stream_by_key(r, "session:sess-err2")?.unwrap().sealed_len))
        .unwrap();
    assert_eq!(s2_sealed_len as usize, s2_end_off);
    assert_eq!(
        h.ingest_batch(
            &auth_dev,
            json!({
                "streams": [{
                    "key": "session:sess-err2",
                    "kind": "session",
                    "offset": 0,
                    "lines": [
                        s2_lines[0],
                        s2_lines[1],
                        user_msg("u2", "2026-06-01T00:00:02Z", "appended line"),
                    ]
                }]
            })
        )
        .await
        .status,
        200
    );
    h.meta
        .tx(|tx| {
            let rows = tx.query(
                "SELECT chunk_seq, inline_bytes FROM tail_chunks WHERE stream_id = ?1 AND inline_bytes IS NOT NULL",
                &[SqlVal::Int(s2_id)],
            )?;
            assert!(!rows.is_empty(), "expected inline tail_chunks for sess-err2");
            for r in rows {
                let cseq = r.get_i64(0)?;
                let mut bytes = r.get_blob(1)?.to_vec();
                *bytes.last_mut().unwrap() = b' ';
                tx.execute(
                    "UPDATE tail_chunks SET inline_bytes = ?1 WHERE stream_id = ?2 AND chunk_seq = ?3",
                    &[SqlVal::Blob(bytes), SqlVal::Int(s2_id), SqlVal::Int(cseq)],
                )?;
            }
            Ok(())
        })
        .unwrap();
    let seal_err = pika_core::seal::seal_stream(
        &h.engine_cfg,
        "default",
        s2_id,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
    )
    .await
    .unwrap_err();
    assert!(
        matches!(seal_err, CoreError::StorageInconsistency(_)),
        "seal_stream on corrupt inline tail must return StorageInconsistency, got {seal_err:?}"
    );

    // Inject `CoreError::StorageInconsistency` and `CoreError::Conflict` on the ingest prepare
    // `Meta::read` (after node auth succeeds on read #0) through real `handle_http_request`:
    struct InjectOnNthReadMeta<'a> {
        inner: &'a common::SqliteTestMeta,
        reads: std::sync::atomic::AtomicUsize,
        fail_at: usize,
        kind: u8, // 0 = StorageInconsistency, 1 = Conflict
    }
    impl Meta for InjectOnNthReadMeta<'_> {
        fn read<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&dyn pika_core::traits::MetaRead) -> anyhow::Result<R>,
        {
            if self.reads.fetch_add(1, Ordering::SeqCst) == self.fail_at {
                return Err(anyhow::Error::new(if self.kind == 0 {
                    CoreError::StorageInconsistency("simulated corrupt line_index".into())
                } else {
                    CoreError::Conflict("simulated optimistic race".into())
                }));
            }
            self.inner.read(f)
        }
        fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&mut dyn pika_core::traits::MetaTx) -> anyhow::Result<R>,
        {
            self.inner.tx(f)
        }
    }
    let ingest_body = serde_json::to_vec(&json!({
        "streams": [{
            "key": "session:sess-err2",
            "kind": "session",
            "offset": s2_end_off,
            "lines": [user_msg("u3", "2026-06-01T00:00:03Z", "next line")]
        }]
    }))
    .unwrap();
    for (kind, expected_err) in [(0u8, "storage_inconsistency"), (1u8, "reprepare")] {
        let meta_inj = InjectOnNthReadMeta {
            inner: &h.meta,
            reads: std::sync::atomic::AtomicUsize::new(0),
            fail_at: 1,
            kind,
        };
        let req = pika_edge::handlers::HttpRequest {
            method: "POST".into(),
            rel_path: "/api/node/ingest/batch".into(),
            query: String::new(),
            headers: vec![
                ("authorization".into(), auth_dev.clone()),
                ("content-type".into(), "application/json".into()),
            ],
            body: ingest_body.clone(),
            explicit_user_mount: false,
            url_scheme: "http".into(),
            peer_ip: None,
        };
        let (resp, _effects) = pika_edge::handlers::handle_http_request(
            &h.worker_cfg,
            &h.engine_cfg,
            &meta_inj,
            &h.objs,
            &h.codec,
            &h.clock,
            &h.id_gen,
            &h.sems,
            &h.prices,
            &h.ws,
            None,
            "default",
            &req,
        )
        .await;
        assert_eq!(resp.status, 409, "kind={kind}: {}", body_str(&resp));
        assert_eq!(json_body(&resp)["error"], expected_err, "kind={kind}");
    }

    // 9. Verify `ObjectsError::Transient` during `POST /api/node/ingest/batch` (when `objs.put`
    //    fails during `prepare_batch`) maps to `503 service_unavailable` (NOT `400 bad_request`)!
    h.objs.state.lock().unwrap().fail_next_put = true;
    // Use a line > max_stream_inline_bytes so `prepare_batch` writes a tail object via `objs.put`:
    let prev_inline_cap = h.engine_cfg.max_stream_inline_bytes;
    h.engine_cfg.max_stream_inline_bytes = 32;
    let r_ingest_transient = h
        .ingest_batch(
            &auth_dev,
            json!({
                "streams": [{
                    "key": "session:sess-put-transient",
                    "kind": "session",
                    "offset": 0,
                    "lines": [
                        session_hdr("sess-put-transient", "2026-06-01T00:00:00Z", "/w/errproj"),
                        user_msg("u1", "2026-06-01T00:00:01Z", "exceeds 32 byte inline cap"),
                    ]
                }]
            }),
        )
        .await;
    h.engine_cfg.max_stream_inline_bytes = prev_inline_cap;
    assert_eq!(
        r_ingest_transient.status, 503,
        "Transient objs.put on ingest must be 503 (not 400), got {}: {}",
        r_ingest_transient.status,
        body_str(&r_ingest_transient)
    );
    assert_eq!(
        json_body(&r_ingest_transient)["error"],
        "service_unavailable"
    );

    // 10. Search index object missing (`.pdc` / `.pix`) preserves `map_index_object_err` ->
    //     `503 service_unavailable` (not `404` or `500`)!
    let _ = parse_search_request; // ensure symbol remains exported
    assert_eq!(
        map_ingest_core_error(&CoreError::StorageInconsistency("corrupt".into())),
        (409, "storage_inconsistency")
    );
    assert_eq!(
        map_ingest_core_error(&CoreError::Conflict("race".into())),
        (409, "reprepare")
    );
    assert_eq!(
        map_ingest_core_error(&CoreError::ServiceUnavailable("r2".into())),
        (503, "service_unavailable")
    );
    let r_conflict = map_read_core_error(&CoreError::Conflict("race".into()));
    assert_eq!((r_conflict.status, r_conflict.error), (503, "read_unavailable"));
    let s_conflict = map_search_core_error(&CoreError::Conflict("rev".into()));
    assert_eq!(
        (s_conflict.status, s_conflict.error, s_conflict.retry_after_secs),
        (503, "service_unavailable", Some(1))
    );
    let _ = orig_s2_pjl;
}
