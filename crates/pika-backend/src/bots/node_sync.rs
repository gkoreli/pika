//! Retired legacy Bot v1 node-sync endpoints (`/api/node/sync/bots/*`).
//!
//! `Migration 1` (`migration:bots_v2_cutover`) dropped legacy node-hosted Bot v1 tables
//! (`bot_runs`, `bot_needs`, `bot_webhook_deliveries`, `bots.node_id`). To keep `< 0.11.0`
//! nodes from crashing while polling `/api/node/sync/bots` before remote upgrade, `GET` returns
//! an empty bundle with zero queries to dropped tables, and all mutating v1 sync endpoints return
//! `410 bot_v1_retired`.

use pika_core::traits::{Clock, IdGen, Meta};
use serde::Deserialize;
use serde_json::Value;

use super::{BotError, NodeBotsBundleResponse, PatchField};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeBotMemoryRequest {
    #[serde(default)]
    pub memory_md: Option<String>,
    #[serde(default)]
    pub soul_md: Option<String>,
    #[serde(default)]
    pub save_undo: bool,
    #[serde(default)]
    pub clear_undo: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeCreateRunRequest {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub automation_id: Option<String>,
    #[serde(default)]
    pub trigger_kind: String,
    #[serde(default)]
    pub trigger_ref: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub worker_branch: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub finished_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodePatchRunRequest {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub session_id: PatchField<String>,
    #[serde(default)]
    pub worker_branch: PatchField<String>,
    #[serde(default)]
    pub summary: PatchField<String>,
    #[serde(default)]
    pub error: PatchField<String>,
    #[serde(default)]
    pub finished_at: PatchField<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeCreateNeedRequest {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub metadata: Option<Value>,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodePatchNeedRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub metadata: Option<Value>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub resolution: PatchField<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AckDeliveryRequest {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

fn bot_v1_retired() -> BotError {
    BotError::with_msg(
        410,
        "bot_v1_retired",
        "legacy node-hosted bot v1 sync endpoints are retired in 0.11.0; upgrade pika-node",
    )
}

/// Returns an empty bundle for `< 0.11.0` nodes polling `GET /api/node/sync/bots` without
/// querying dropped v1 tables.
pub fn get_node_bots_bundle<M: Meta>(
    _meta: &M,
    _clock: &dyn Clock,
    _caller_node_id: &str,
) -> Result<NodeBotsBundleResponse, BotError> {
    Ok(NodeBotsBundleResponse {
        bots: Vec::new(),
        automations: Vec::new(),
        deliveries: Vec::new(),
        needs: Vec::new(),
    })
}

pub fn update_bot_memory_from_node<M: Meta>(
    _meta: &M,
    _clock: &dyn Clock,
    _caller_node_id: &str,
    _bot_id: &str,
    _req: NodeBotMemoryRequest,
) -> Result<Value, BotError> {
    Err(bot_v1_retired())
}

pub fn create_bot_run_from_node<M: Meta>(
    _meta: &M,
    _clock: &dyn Clock,
    _id_gen: &dyn IdGen,
    _caller_node_id: &str,
    _bot_id: &str,
    _req: NodeCreateRunRequest,
) -> Result<Value, BotError> {
    Err(bot_v1_retired())
}

pub fn patch_bot_run_from_node<M: Meta>(
    _meta: &M,
    _clock: &dyn Clock,
    _caller_node_id: &str,
    _bot_id: &str,
    _run_id: &str,
    _req: NodePatchRunRequest,
) -> Result<Value, BotError> {
    Err(bot_v1_retired())
}

pub fn create_bot_need_from_node<M: Meta>(
    _meta: &M,
    _clock: &dyn Clock,
    _id_gen: &dyn IdGen,
    _caller_node_id: &str,
    _bot_id: &str,
    _req: NodeCreateNeedRequest,
) -> Result<Value, BotError> {
    Err(bot_v1_retired())
}

pub fn patch_bot_need_from_node<M: Meta>(
    _meta: &M,
    _clock: &dyn Clock,
    _caller_node_id: &str,
    _bot_id: &str,
    _need_id: &str,
    _req: NodePatchNeedRequest,
) -> Result<Value, BotError> {
    Err(bot_v1_retired())
}

pub fn ack_bot_delivery_from_node<M: Meta>(
    _meta: &M,
    _clock: &dyn Clock,
    _caller_node_id: &str,
    _delivery_id: &str,
    _req: AckDeliveryRequest,
) -> Result<Value, BotError> {
    Err(bot_v1_retired())
}
