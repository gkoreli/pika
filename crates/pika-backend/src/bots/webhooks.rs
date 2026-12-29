//! Bot webhook CRUD, AES-256-GCM secret encryption/rotation, constant-time HMAC-SHA256
//! verification, synchronous ingest-time event filtering, sanitized forwarding headers, and
//! idempotent `bot_webhook_outbox` enqueueing (`RFC-016` §3.4).

use std::collections::BTreeMap;

use pika_core::catalog::{
    self, BotWebhookOutboxRow, BotWebhookV2Row, get_blob_setting, get_bot_automation,
    get_bot_by_id, get_bot_webhook, get_bot_webhook_by_id, insert_bot_webhook,
    insert_bot_webhook_outbox_idempotent, list_bot_webhooks as cat_list_webhooks,
    set_blob_setting, touch_bot_webhook_delivery, update_bot_webhook,
};
use pika_core::sql_params;
use pika_core::traits::{Clock, IdGen, Meta, MetaRead, MetaReadExt, MetaTx};
use pika_core::util::{constant_time_eq, hmac_sha256, sha256_hex};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::auth::WorkerConfig;
use crate::maintenance::{BOT_DELIVERY_EXPIRY_LAG_MS, BOT_DELIVERY_RETENTION_MS};
use crate::vault::{self, EncryptedSecret};
use crate::ws_hub::WsTransport;

use super::{
    BotError, BotWebhookDeliveriesResponse, BotWebhookDeliveryView, MAX_WEBHOOK_BODY_BYTES,
    MAX_WEBHOOK_QUEUED_ITEM_BYTES, PatchField, WEBHOOK_OUTBOX_TTL_MS, clean_opt_str,
    truncate_utf8, validate_bot_event_filter, validate_name, validate_safe_id_opt,
    validate_webhook_provider, webhook_ingest_url, webhook_row_to_json,
};

const WEBHOOK_FALLBACK_KEY_SETTING: &str = "bot:webhook_fallback_key";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredWebhookSecret {
    #[serde(flatten)]
    blob: EncryptedSecret,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ks: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWebhookRequest {
    pub name: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub automation_id: Option<String>,
    #[serde(default)]
    pub event_filter: Option<Value>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchWebhookRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub automation_id: PatchField<String>,
    #[serde(default)]
    pub event_filter: Option<Value>,
    #[serde(default)]
    pub project_id: PatchField<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

pub struct WebhookContext<'a> {
    pub clock: &'a dyn Clock,
    pub id_gen: &'a dyn IdGen,
    pub transport: &'a dyn WsTransport,
    pub worker_cfg: &'a WorkerConfig,
    pub uid: &'a str,
}

pub struct WebhookIngestInput<'a> {
    pub hook_id: &'a str,
    pub headers: &'a [(String, String)],
    pub raw_body: &'a [u8],
}

pub struct WebhookIngestResult {
    pub status: u16,
    pub body: Value,
    /// When an accepted `pending` outbox item needs immediate `PikaDO.alarm()` dispatch (`Some(now_ms)`).
    pub dispatch_at_ms: Option<i64>,
    /// When maintenance has to expire or delete the stored outbox item if nothing happens to it.
    pub cleanup_at_ms: i64,
}

fn generate_webhook_secret_hex() -> Result<String, BotError> {
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).map_err(|_| BotError::new(500, "csprng_error"))?;
    Ok(hex::encode(raw))
}

fn webhook_aad_scope(hook_id: &str) -> String {
    format!("bot_webhook:{hook_id}")
}

fn encrypt_webhook_secret_tx(
    tx: &mut dyn MetaTx,
    worker_cfg: &WorkerConfig,
    uid: &str,
    hook_id: &str,
    raw_secret: &str,
) -> Result<String, BotError> {
    let scope = webhook_aad_scope(hook_id);
    let stored = if let Some(master) = worker_cfg
        .vault_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let blob = vault::encrypt_secret(master, uid, &scope, raw_secret.as_bytes())
            .map_err(|e| BotError::with_msg(e.status, e.code, e.message))?;
        StoredWebhookSecret { blob, ks: None }
    } else {
        let fallback_key = match get_blob_setting(tx, WEBHOOK_FALLBACK_KEY_SETTING)
            .map_err(BotError::internal)?
            .and_then(|b| String::from_utf8(b).ok())
            .filter(|s| !s.trim().is_empty())
        {
            Some(existing) => existing,
            None => {
                let fresh = generate_webhook_secret_hex()?;
                set_blob_setting(tx, WEBHOOK_FALLBACK_KEY_SETTING, fresh.as_bytes())
                    .map_err(BotError::internal)?;
                fresh
            }
        };
        let blob = vault::encrypt_secret(&fallback_key, uid, &scope, raw_secret.as_bytes())
            .map_err(|e| BotError::with_msg(e.status, e.code, e.message))?;
        StoredWebhookSecret {
            blob,
            ks: Some("db".to_owned()),
        }
    };
    serde_json::to_string(&stored).map_err(|_| BotError::new(500, "serialize_error"))
}

fn decrypt_webhook_secret(
    r: &dyn MetaRead,
    worker_cfg: &WorkerConfig,
    uid: &str,
    hook_id: &str,
    secret_enc: &str,
) -> Result<String, BotError> {
    let stored: StoredWebhookSecret = serde_json::from_str(secret_enc)
        .map_err(|_| BotError::new(500, "webhook_secret_corrupt"))?;
    let scope = webhook_aad_scope(hook_id);
    let master = if stored.ks.as_deref() == Some("db") {
        get_blob_setting(r, WEBHOOK_FALLBACK_KEY_SETTING)
            .map_err(BotError::internal)?
            .and_then(|b| String::from_utf8(b).ok())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| BotError::new(500, "webhook_secret_decrypt_failed"))?
    } else {
        worker_cfg
            .vault_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                BotError::with_msg(
                    503,
                    "vault_not_configured",
                    "PIKA_VAULT_KEY is required to decrypt stored webhook secret",
                )
            })?
            .to_owned()
    };
    let bytes = vault::decrypt_secret(&master, uid, &scope, &stored.blob)
        .map_err(|e| BotError::with_msg(e.status, e.code, e.message))?;
    String::from_utf8(bytes).map_err(|_| BotError::new(500, "webhook_secret_corrupt"))
}

/// Constant-time HMAC-SHA256 verification over raw webhook body bytes.
///
/// - `provider == "github"`: strictly requires `X-Hub-Signature-256: sha256=<64-hex>`.
/// - `provider == "generic"`: accepts `X-Pika-Signature-256` or `X-Hub-Signature-256` (`sha256=<64-hex>`).
pub fn verify_webhook_signature(
    provider: &str,
    secret: &str,
    raw_body: &[u8],
    hub_sig_256: Option<&str>,
    pika_sig_256: Option<&str>,
) -> bool {
    let header_val = match provider {
        "github" => hub_sig_256,
        _ => pika_sig_256.or(hub_sig_256),
    };
    let Some(raw_sig) = header_val.map(str::trim) else {
        return false;
    };
    let Some(hex_digest) = raw_sig.strip_prefix("sha256=") else {
        return false;
    };
    if hex_digest.len() != 64 {
        return false;
    }
    let Ok(provided) = hex::decode(hex_digest) else {
        return false;
    };
    if provided.len() != 32 {
        return false;
    }
    let expected = hmac_sha256(secret.as_bytes(), raw_body);
    constant_time_eq(&provided, &expected)
}

fn str_array_matches(arr: &[Value], candidate: Option<&str>) -> bool {
    let allowed: Vec<&str> = arr
        .iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if allowed.is_empty() {
        return true;
    }
    let Some(val) = candidate.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    allowed.iter().any(|item| item.eq_ignore_ascii_case(val))
}

/// Evaluates `event_filter_json` (`events?`, `actions?`, `repos?`) against header event and JSON payload.
pub fn matches_webhook_event_filter(
    filter_json: &str,
    event_name: &str,
    payload: &Value,
) -> bool {
    let Ok(filter) = serde_json::from_str::<Value>(filter_json) else {
        return true;
    };
    let Some(obj) = filter.as_object() else {
        return true;
    };

    if let Some(events) = obj.get("events").and_then(Value::as_array)
        && !str_array_matches(events, Some(event_name))
    {
        return false;
    }
    if let Some(actions) = obj.get("actions").and_then(Value::as_array) {
        let action = payload.get("action").and_then(Value::as_str);
        if !str_array_matches(actions, action) {
            return false;
        }
    }
    if let Some(repos) = obj.get("repos").and_then(Value::as_array) {
        let repo = payload
            .get("repository")
            .and_then(|r| r.get("full_name").or_else(|| r.get("name")))
            .or_else(|| payload.get("repo"))
            .and_then(Value::as_str);
        if !str_array_matches(repos, repo) {
            return false;
        }
    }
    true
}

fn header_ci<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn sanitize_webhook_headers(headers: &[(String, String)]) -> BTreeMap<String, String> {
    const SAFE_HEADERS: &[&str] = &[
        "content-type",
        "user-agent",
        "x-github-event",
        "x-github-delivery",
        "x-github-hook-id",
        "x-pika-event",
        "x-pika-delivery",
    ];
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        if SAFE_HEADERS.contains(&lower.as_str()) {
            let clean: String = v.trim().chars().take(512).collect();
            map.insert(lower, clean);
        }
    }
    map
}

/// Reserved headroom for worst-case first-turn `<pinned_memory>` prefix (`<= 12,288 B` + tags)
/// plus conservative `id` digits so an accepted webhook NEVER fails `ConversationDO`'s `512 KiB`
/// queued-item cap even after the second JSON string-escaping pass (`P1-7`).
const WEBHOOK_PINNED_MEMORY_HEADROOM_BYTES: usize = 16 * 1024;

/// Computes the exact UTF-8 byte size of `ConversationDO`'s queued-item JSON wrapper
/// (`{ id, mode: "followUp", content: serialized_envelope, onAbort: "keep" }`), accounting for
/// the second JSON string-escaping pass over `serialized_envelope`.
pub(crate) fn webhook_queued_item_bytes(serialized_envelope: &str) -> usize {
    serde_json::to_string(&json!({
        "id": 999_999_999i64,
        "mode": "followUp",
        "content": serialized_envelope,
        "onAbort": "keep",
    }))
    .map_or(usize::MAX, |s| s.len())
}

fn fits_webhook_queued_item_cap(serialized_envelope: &str) -> bool {
    serialized_envelope.len() < MAX_WEBHOOK_QUEUED_ITEM_BYTES
        && webhook_queued_item_bytes(serialized_envelope)
            .saturating_add(WEBHOOK_PINNED_MEMORY_HEADROOM_BYTES)
            <= MAX_WEBHOOK_QUEUED_ITEM_BYTES
}

/// Builds the final serialized queued-item envelope strictly beneath `MAX_WEBHOOK_QUEUED_ITEM_BYTES`
/// (`512 KiB`, `RFC-016` §3.4 / `Astra n2` / `P1-7`) AFTER `ConversationDO`'s second JSON
/// string-escaping pass and first-turn `<pinned_memory>` headroom, retaining ONLY the sanitized
/// forwarding header allowlist and truncating the payload preview with an explicit
/// `payloadTruncated: true` marker if escaping or wrapper overhead would otherwise exceed the cap.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_bounded_webhook_envelope(
    receipt_id: &str,
    webhook_id: &str,
    bot_id: &str,
    automation_id: Option<&str>,
    project_id: Option<&str>,
    provider: &str,
    event_name: &str,
    delivery_id: &str,
    sanitized_headers: &BTreeMap<String, String>,
    payload_preview_raw: &str,
    received_at: i64,
) -> String {
    let build = |preview: &str, truncated: bool| -> String {
        json!({
            "kind": "webhook",
            "triggerKind": "external_webhook",
            "trustClass": "untrusted_external",
            "receiptId": receipt_id,
            "webhookId": webhook_id,
            "botId": bot_id,
            "automationId": automation_id,
            "projectId": project_id,
            "provider": provider,
            "eventName": event_name,
            "deliveryId": delivery_id,
            "headers": sanitized_headers,
            "payloadPreview": preview,
            "payloadTruncated": truncated,
            "receivedAt": received_at,
        })
        .to_string()
    };

    let full = build(payload_preview_raw, false);
    if fits_webhook_queued_item_cap(&full) {
        return full;
    }

    // Binary-search largest UTF-8 prefix whose doubly-serialized `ConversationDO` queued item
    // (including second-pass JSON escaping for quotes/backslashes/control chars plus first-turn
    // `<pinned_memory>` headroom) fits within `MAX_WEBHOOK_QUEUED_ITEM_BYTES`.
    let mut lo = 0usize;
    let mut hi = payload_preview_raw.len();
    let mut best = build("", true);
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        let cut = truncate_utf8(payload_preview_raw, mid);
        let candidate = build(&cut, true);
        if fits_webhook_queued_item_cap(&candidate) {
            best = candidate;
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    best
}

fn outbox_row_from_sql(r: &pika_core::traits::SqlRow) -> anyhow::Result<BotWebhookOutboxRow> {
    let mut c = r.cursor();
    Ok(BotWebhookOutboxRow {
        receipt_id: c.take()?,
        webhook_id: c.take()?,
        bot_id: c.take()?,
        dedup_key: c.take()?,
        conv_id: c.take()?,
        frozen_admission_id: c.take()?,
        serialized_envelope: c.take()?,
        content_digest: c.take()?,
        status: c.take()?,
        expires_at: c.take()?,
        created_at: c.take()?,
        updated_at: c.take()?,
    })
}

fn list_webhook_outbox_rows(
    r: &dyn MetaRead,
    hook_id: &str,
    limit: usize,
) -> anyhow::Result<Vec<BotWebhookOutboxRow>> {
    r.query_map(
        "SELECT receipt_id, webhook_id, bot_id, dedup_key, conv_id, frozen_admission_id, \
                serialized_envelope, content_digest, status, expires_at, created_at, updated_at \
         FROM bot_webhook_outbox \
         WHERE webhook_id = ?1 \
         ORDER BY created_at DESC, receipt_id DESC LIMIT ?2",
        sql_params!(hook_id, limit.clamp(1, 200) as i64),
        outbox_row_from_sql,
    )
}

// ============================================================================
// Owner Webhook CRUD & Rotation
// ============================================================================

pub fn list_bot_webhooks<M: Meta>(
    meta: &M,
    bot_id: &str,
    ingest_base: &str,
) -> Result<Value, BotError> {
    meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
        if get_bot_by_id(r, bot_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        let webhooks: Vec<Value> = cat_list_webhooks(r, bot_id, 500)?
            .iter()
            .map(|h| webhook_row_to_json(h, ingest_base))
            .collect();
        Ok(Ok(json!({ "webhooks": webhooks })))
    })
    .map_err(BotError::internal)?
}

pub fn create_bot_webhook<M: Meta>(
    meta: &M,
    ctx: &WebhookContext<'_>,
    bot_id: &str,
    ingest_base: &str,
    req: CreateWebhookRequest,
) -> Result<Value, BotError> {
    let name = validate_name(&req.name, 120, "invalid_webhook_name")?;
    let provider = match req.provider.as_deref() {
        Some(p) => validate_webhook_provider(p)?,
        None => "generic",
    }
    .to_owned();
    let automation_id = clean_opt_str(req.automation_id, 128, "invalid_automation_id")?;
    let event_filter_json = match req.event_filter.as_ref() {
        Some(v) => validate_bot_event_filter(v)?,
        None => "{}".to_owned(),
    };
    let project_id = validate_safe_id_opt(req.project_id, "invalid_project_id")?;

    let now_ms = ctx.clock.now_ms();
    let hook_id = format!("whk_{}", ctx.id_gen.next_ulid(now_ms));
    let raw_secret = generate_webhook_secret_hex()?;
    let secret_preview = vault::mask_api_key(&raw_secret);

    let webhook_json = meta
        .tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
            if get_bot_by_id(tx, bot_id)?.is_none() {
                return Ok(Err(BotError::new(404, "not_found")));
            }
            if let Some(ref aid) = automation_id
                && get_bot_automation(tx, bot_id, aid)?.is_none()
            {
                return Ok(Err(BotError::new(404, "unknown_automation")));
            }
            let secret_enc = match encrypt_webhook_secret_tx(
                tx,
                ctx.worker_cfg,
                ctx.uid,
                &hook_id,
                &raw_secret,
            ) {
                Ok(s) => s,
                Err(e) => return Ok(Err(e)),
            };
            let row = BotWebhookV2Row {
                id: hook_id.clone(),
                bot_id: bot_id.to_owned(),
                automation_id,
                name,
                provider,
                secret_enc,
                secret_preview,
                event_filter_json,
                project_id,
                enabled: req.enabled.unwrap_or(true),
                created_at: now_ms,
                updated_at: now_ms,
                last_delivery_at: None,
            };
            insert_bot_webhook(tx, &row)?;
            Ok(Ok(webhook_row_to_json(&row, ingest_base)))
        })
        .map_err(BotError::internal)??;

    Ok(json!({
        "webhook": webhook_json,
        "secret": raw_secret,
        "ingestUrl": webhook_ingest_url(ingest_base, &hook_id),
    }))
}

pub fn patch_bot_webhook<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    bot_id: &str,
    hook_id: &str,
    ingest_base: &str,
    req: PatchWebhookRequest,
) -> Result<Value, BotError> {
    let next_name = match req.name {
        Some(raw) => Some(validate_name(&raw, 120, "invalid_webhook_name")?),
        None => None,
    };
    let next_provider = match req.provider.as_deref() {
        Some(p) => Some(validate_webhook_provider(p)?.to_owned()),
        None => None,
    };
    let next_auto = match req.automation_id {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => Some(clean_opt_str(Some(v), 128, "invalid_automation_id")?),
    };
    let next_filter = match req.event_filter.as_ref() {
        Some(v) => Some(validate_bot_event_filter(v)?),
        None => None,
    };
    let next_project_id = match req.project_id {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => Some(validate_safe_id_opt(Some(v), "invalid_project_id")?),
    };

    let now_ms = clock.now_ms();
    let webhook_json = meta
        .tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
            let Some(mut row) = get_bot_webhook(tx, bot_id, hook_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            if let Some(ref aid_opt) = next_auto {
                if let Some(aid) = aid_opt
                    && get_bot_automation(tx, bot_id, aid)?.is_none()
                {
                    return Ok(Err(BotError::new(404, "unknown_automation")));
                }
                row.automation_id = aid_opt.clone();
            }
            if let Some(name) = next_name {
                row.name = name;
            }
            if let Some(provider) = next_provider {
                row.provider = provider;
            }
            if let Some(ef) = next_filter {
                row.event_filter_json = ef;
            }
            if let Some(pid) = next_project_id {
                row.project_id = pid;
            }
            if let Some(en) = req.enabled {
                row.enabled = en;
            }
            row.updated_at = now_ms;
            update_bot_webhook(tx, &row)?;
            Ok(Ok(webhook_row_to_json(&row, ingest_base)))
        })
        .map_err(BotError::internal)??;

    Ok(json!({ "webhook": webhook_json }))
}

pub fn delete_bot_webhook<M: Meta>(
    meta: &M,
    bot_id: &str,
    hook_id: &str,
) -> Result<Value, BotError> {
    let deleted = meta
        .tx(|tx| catalog::delete_bot_webhook(tx, bot_id, hook_id))
        .map_err(BotError::internal)?;
    if !deleted {
        return Err(BotError::new(404, "not_found"));
    }
    Ok(json!({ "ok": true, "deleted": true }))
}

pub fn rotate_bot_webhook_secret<M: Meta>(
    meta: &M,
    ctx: &WebhookContext<'_>,
    bot_id: &str,
    hook_id: &str,
    ingest_base: &str,
) -> Result<Value, BotError> {
    let raw_secret = generate_webhook_secret_hex()?;
    let secret_preview = vault::mask_api_key(&raw_secret);
    let now_ms = ctx.clock.now_ms();

    let webhook_json = meta
        .tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
            let Some(mut row) = get_bot_webhook(tx, bot_id, hook_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            let secret_enc = match encrypt_webhook_secret_tx(
                tx,
                ctx.worker_cfg,
                ctx.uid,
                hook_id,
                &raw_secret,
            ) {
                Ok(s) => s,
                Err(e) => return Ok(Err(e)),
            };
            row.secret_enc = secret_enc;
            row.secret_preview = secret_preview;
            row.updated_at = now_ms;
            update_bot_webhook(tx, &row)?;
            Ok(Ok(webhook_row_to_json(&row, ingest_base)))
        })
        .map_err(BotError::internal)??;

    Ok(json!({
        "webhook": webhook_json,
        "secret": raw_secret,
        "ingestUrl": webhook_ingest_url(ingest_base, hook_id),
    }))
}

pub fn list_bot_webhook_deliveries<M: Meta>(
    meta: &M,
    bot_id: &str,
    hook_id: &str,
) -> Result<Value, BotError> {
    meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
        if get_bot_webhook(r, bot_id, hook_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        let deliveries: Vec<BotWebhookDeliveryView> = list_webhook_outbox_rows(r, hook_id, 50)?
            .iter()
            .map(BotWebhookDeliveryView::from)
            .collect();
        Ok(Ok(json!({ "deliveries": deliveries })))
    })
    .map_err(BotError::internal)?
}

pub fn list_bot_webhook_deliveries_at<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    bot_id: &str,
    hook_id: &str,
) -> Result<BotWebhookDeliveriesResponse, BotError> {
    let now_ms = clock.now_ms();
    meta.read(|r| -> anyhow::Result<Result<BotWebhookDeliveriesResponse, BotError>> {
        if get_bot_webhook(r, bot_id, hook_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        let deliveries: Vec<BotWebhookDeliveryView> = list_webhook_outbox_rows(r, hook_id, 50)?
            .iter()
            .map(|row| BotWebhookDeliveryView::from_row_at(row, now_ms))
            .collect();
        Ok(Ok(BotWebhookDeliveriesResponse { deliveries }))
    })
    .map_err(BotError::internal)?
}

// ============================================================================
// Public Signed Webhook Ingest (`POST /api/public/webhooks/:hookId`)
// ============================================================================

pub fn ingest_signed_webhook<M: Meta>(
    meta: &M,
    ctx: &WebhookContext<'_>,
    input: WebhookIngestInput<'_>,
) -> Result<WebhookIngestResult, BotError> {
    if input.raw_body.len() > MAX_WEBHOOK_BODY_BYTES {
        return Err(BotError::new(413, "payload_too_large"));
    }

    let (webhook, bot, secret) = meta
        .read(|r| -> anyhow::Result<Result<_, BotError>> {
            let Some(hook) = get_bot_webhook_by_id(r, input.hook_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            if !hook.enabled {
                return Ok(Err(BotError::new(404, "not_found")));
            }
            let Some(bot) = get_bot_by_id(r, &hook.bot_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            if !bot.enabled {
                return Ok(Err(BotError::new(404, "not_found")));
            }
            let secret = match decrypt_webhook_secret(
                r,
                ctx.worker_cfg,
                ctx.uid,
                &hook.id,
                &hook.secret_enc,
            ) {
                Ok(s) => s,
                Err(e) => return Ok(Err(e)),
            };
            Ok(Ok((hook, bot, secret)))
        })
        .map_err(BotError::internal)??;

    let hub_sig = header_ci(input.headers, "x-hub-signature-256");
    let pika_sig = header_ci(input.headers, "x-pika-signature-256");
    if !verify_webhook_signature(&webhook.provider, &secret, input.raw_body, hub_sig, pika_sig) {
        return Err(BotError::new(401, "invalid_signature"));
    }

    let (payload_val, payload_json) = if input.raw_body.is_empty() {
        (json!({}), "{}".to_owned())
    } else {
        let raw_str =
            std::str::from_utf8(input.raw_body).map_err(|_| BotError::new(400, "invalid_json"))?;
        let val: Value =
            serde_json::from_str(raw_str).map_err(|_| BotError::new(400, "invalid_json"))?;
        (val, raw_str.to_owned())
    };

    let (event_name, delivery_id) = if webhook.provider == "github" {
        (
            header_ci(input.headers, "x-github-event")
                .map(str::trim)
                .unwrap_or("")
                .chars()
                .take(256)
                .collect::<String>(),
            header_ci(input.headers, "x-github-delivery")
                .map(str::trim)
                .unwrap_or("")
                .chars()
                .take(256)
                .collect::<String>(),
        )
    } else {
        (
            header_ci(input.headers, "x-pika-event")
                .or_else(|| header_ci(input.headers, "x-github-event"))
                .map(str::trim)
                .unwrap_or("")
                .chars()
                .take(256)
                .collect::<String>(),
            header_ci(input.headers, "x-pika-delivery")
                .or_else(|| header_ci(input.headers, "x-github-delivery"))
                .map(str::trim)
                .unwrap_or("")
                .chars()
                .take(256)
                .collect::<String>(),
        )
    };

    let sanitized_headers = sanitize_webhook_headers(input.headers);
    let now_ms = ctx.clock.now_ms();
    let expires_at = now_ms.saturating_add(WEBHOOK_OUTBOX_TTL_MS);
    let receipt_id = format!("whr_{}", ctx.id_gen.next_ulid(now_ms));
    let dedup_key = if !delivery_id.is_empty() {
        format!("p:{}", sha256_hex(delivery_id.as_bytes()))
    } else {
        format!("g:{}", ctx.id_gen.next_ulid(now_ms))
    };

    let passes_hook_filter =
        matches_webhook_event_filter(&webhook.event_filter_json, &event_name, &payload_val);
    let frozen_admission_id = format!("adm_wh_{}", ctx.id_gen.next_ulid(now_ms));

    // Evaluate bound automation status (`exists && enabled && !revoked`) and insert the
    // idempotent outbox row synchronously inside ONE `PikaDO` transaction (`RFC-016` §3.4).
    let (stored, inserted, was_filtered) = meta
        .tx(|tx| {
            let bound_auto = match webhook.automation_id.as_deref() {
                Some(aid) => get_bot_automation(tx, &bot.bot_id, aid)?,
                None => None,
            };
            let bound_auto_allowed = webhook.automation_id.is_none()
                || bound_auto
                    .as_ref()
                    .is_some_and(|a| a.enabled && !a.revoked);

            let row = if !passes_hook_filter || !bound_auto_allowed {
                BotWebhookOutboxRow {
                    receipt_id: receipt_id.clone(),
                    webhook_id: webhook.id.clone(),
                    bot_id: bot.bot_id.clone(),
                    dedup_key: dedup_key.clone(),
                    conv_id: format!("hook:{receipt_id}"),
                    frozen_admission_id: frozen_admission_id.clone(),
                    serialized_envelope: "{}".to_owned(),
                    content_digest: sha256_hex(b"{}"),
                    status: "filtered".to_owned(),
                    expires_at,
                    created_at: now_ms,
                    updated_at: now_ms,
                }
            } else {
                let effective_project_id = webhook
                    .project_id
                    .as_deref()
                    .or_else(|| bound_auto.as_ref().and_then(|a| a.project_id.as_deref()));
                let serialized_envelope = build_bounded_webhook_envelope(
                    &receipt_id,
                    &webhook.id,
                    &bot.bot_id,
                    webhook.automation_id.as_deref(),
                    effective_project_id,
                    &webhook.provider,
                    &event_name,
                    &delivery_id,
                    &sanitized_headers,
                    &payload_json,
                    now_ms,
                );
                let content_digest = sha256_hex(serialized_envelope.as_bytes());
                BotWebhookOutboxRow {
                    receipt_id: receipt_id.clone(),
                    webhook_id: webhook.id.clone(),
                    bot_id: bot.bot_id.clone(),
                    dedup_key: dedup_key.clone(),
                    conv_id: format!("hook:{receipt_id}"),
                    frozen_admission_id: frozen_admission_id.clone(),
                    serialized_envelope,
                    content_digest,
                    status: "pending".to_owned(),
                    expires_at,
                    created_at: now_ms,
                    updated_at: now_ms,
                }
            };
            let (stored, inserted) = insert_bot_webhook_outbox_idempotent(tx, &row)?;
            touch_bot_webhook_delivery(tx, &webhook.id, now_ms)?;
            let is_filtered = stored.status == "filtered";
            Ok((stored, inserted, is_filtered))
        })
        .map_err(BotError::internal)?;

    if was_filtered {
        return Ok(WebhookIngestResult {
            status: 202,
            body: json!({
                "ok": true,
                "accepted": false,
                "reason": "filtered",
                "receiptId": stored.receipt_id,
                "deliveryId": stored.receipt_id,
                "deduplicated": !inserted,
            }),
            dispatch_at_ms: None,
            cleanup_at_ms: now_ms.saturating_add(BOT_DELIVERY_RETENTION_MS),
        });
    }

    Ok(WebhookIngestResult {
        status: 202,
        body: json!({
            "ok": true,
            "accepted": stored.status != "filtered",
            "receiptId": stored.receipt_id,
            "deliveryId": stored.receipt_id,
            "status": stored.status,
            "deduplicated": !inserted,
        }),
        dispatch_at_ms: (stored.status == "pending").then_some(now_ms),
        cleanup_at_ms: stored.expires_at.saturating_add(BOT_DELIVERY_EXPIRY_LAG_MS),
    })
}
