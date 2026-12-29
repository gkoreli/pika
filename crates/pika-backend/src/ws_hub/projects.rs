//! Logical `Project` & `M:N` `project_repos` HTTP handlers (`DOMAIN.md` §1 & §3, `RFC-016` §6.2).
//!
//! Replaces retired `ws_hub/deck.rs` (`local:<name>@node:<id>` Deck keys are strictly forbidden).
//! Supports both logical `/api/v1/projects*` CRUD + repo linking and backward-compatible
//! `/api/v1/workspace/projects*` routes backed directly by `projects` + `project_repos`.

use pika_core::catalog::{
    PatchProject, ProjectRepoRow, ProjectRow, create_project, delete_project,
    deterministic_legacy_project_id, get_project, link_project_repo, list_project_repos,
    list_projects, patch_project, resolve_legacy_physical_project_id, unlink_project_repo,
};
use pika_core::memory_search::normalize_repository;
use pika_core::traits::{Clock, IdGen, Meta, MetaRead};
use pika_core::util::{
    format_iso_ms, is_canonical_local_project_key, local_project_key, valid_project,
};
use serde::Deserialize;
use serde_json::{Value, json};

use super::HubHttpError;
use super::helpers::{json_opt_str_strict, valid_node_id};

/// Validates a canonical physical repository or folder key (`repo:<normalized-url>` or
/// `local:<nodeId>:<sha256_16(root)>`). Explicitly rejects forbidden legacy Deck keys
/// (`local:<name>@node:<id>`).
pub fn valid_canonical_repo_key(key: &str) -> bool {
    if let Some(url) = key.strip_prefix("repo:") {
        return normalize_repository(url).as_deref() == Some(url);
    }
    is_canonical_local_project_key(key)
}

/// Validates a logical `Project` ID (`proj_...` or safe identifier without control/path chars).
pub fn valid_logical_project_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '\\' | ':'))
}

/// Canonical physical key helper (`DOMAIN.md` §2):
/// - Git repository -> `repo:<normalized-url>`
/// - Non-Git directory -> `local:<nodeId>:<sha256_16(canonicalRootPath)>`
///
/// Never produces retired `local:<name>@node:<id>` Deck keys.
pub fn canonical_physical_project_key(
    repository: Option<&str>,
    root_path: Option<&str>,
    node: &str,
) -> Option<String> {
    if !valid_node_id(node) {
        return None;
    }
    if let Some(repo) = repository.filter(|r| !r.is_empty()) {
        return normalize_repository(repo).map(|url| format!("repo:{url}"));
    }
    let root = root_path.map(str::trim).filter(|p| !p.is_empty())?;
    if !root.starts_with('/') || root.chars().any(char::is_control) {
        return None;
    }
    Some(local_project_key(node, root))
}

fn repo_row_to_json(row: &ProjectRepoRow) -> Value {
    json!({
        "projectId": row.project_id,
        "repoKey": row.repo_key,
        "isLegacyDefault": row.is_legacy_default,
        "reboundTo": row.rebound_to,
        "createdAt": format_iso_ms(row.created_at),
        "updatedAt": format_iso_ms(row.updated_at),
    })
}

fn project_row_to_json(row: &ProjectRow, repos: &[ProjectRepoRow]) -> Value {
    let primary_key = repos
        .iter()
        .find(|r| r.rebound_to.is_none() && r.is_legacy_default)
        .or_else(|| repos.iter().find(|r| r.rebound_to.is_none()))
        .map(|r| r.repo_key.as_str())
        .unwrap_or(row.id.as_str());
    let repo_views: Vec<Value> = repos
        .iter()
        .filter(|r| r.rebound_to.is_none())
        .map(repo_row_to_json)
        .collect();
    json!({
        "id": row.id,
        "key": primary_key,
        "name": row.name,
        "collapsed": row.collapsed,
        "published": row.published,
        "repos": repo_views,
        "createdAt": format_iso_ms(row.created_at),
        "updatedAt": format_iso_ms(row.updated_at),
    })
}

fn resolve_project_id_by_id_or_key(
    r: &dyn MetaRead,
    id_or_key: &str,
) -> anyhow::Result<Option<String>> {
    if get_project(r, id_or_key)?.is_some() {
        return Ok(Some(id_or_key.to_owned()));
    }
    if valid_canonical_repo_key(id_or_key) {
        return resolve_legacy_physical_project_id(r, id_or_key);
    }
    Ok(None)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCreateInput {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub repos: Vec<String>,
    /// Backward-compatible alias for `/api/v1/workspace/projects` (`repo:*` or `local:<node>:<16hex>`).
    #[serde(default)]
    pub key: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPatchInput {
    #[serde(default)]
    pub name: Option<Option<String>>,
    #[serde(default)]
    pub collapsed: Option<bool>,
    #[serde(default)]
    pub published: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRepoLinkInput {
    pub repo_key: String,
    #[serde(default)]
    pub is_legacy_default: Option<bool>,
}

pub fn http_projects_list<M: Meta>(meta: &M) -> Result<Value, HubHttpError> {
    meta.read(|r| {
        let rows = list_projects(r, 500)?;
        let mut projects = Vec::with_capacity(rows.len());
        for row in &rows {
            let repos = list_project_repos(r, &row.id)?;
            projects.push(project_row_to_json(row, &repos));
        }
        Ok(json!({ "projects": projects }))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_project_get<M: Meta>(meta: &M, id: &str) -> Result<Option<Value>, HubHttpError> {
    meta.read(|r| {
        let Some(row) = get_project(r, id)? else {
            return Ok(None);
        };
        let repos = list_project_repos(r, &row.id)?;
        Ok(Some(json!({ "project": project_row_to_json(&row, &repos) })))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_project_create<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    input: ProjectCreateInput,
) -> Result<Value, HubHttpError> {
    let name = match input.name {
        Some(ref raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else if !valid_project(trimmed) {
                return Err(HubHttpError::new(400, "invalid_project"));
            } else {
                Some(trimmed.to_owned())
            }
        }
        None => None,
    };

    let mut repo_keys: Vec<String> = Vec::new();
    if let Some(ref raw_key) = input.key {
        let trimmed = raw_key.trim();
        if !trimmed.is_empty() {
            if !valid_canonical_repo_key(trimmed) {
                return Err(HubHttpError::new(400, "invalid_key"));
            }
            repo_keys.push(trimmed.to_owned());
        }
    }
    for raw in &input.repos {
        let trimmed = raw.trim();
        if !valid_canonical_repo_key(trimmed) {
            return Err(HubHttpError::new(400, "invalid_key"));
        }
        if !repo_keys.iter().any(|existing| existing == trimmed) {
            repo_keys.push(trimmed.to_owned());
        }
    }
    if repo_keys.len() > 64 {
        return Err(HubHttpError::new(400, "too_many_repos"));
    }

    let now = clock.now_ms();
    let fresh_id = format!("proj_{}", id_gen.next_ulid(now));

    meta.tx(|tx| {
        // Backward-compatible idempotent upsert when `key` is supplied by `/workspace/projects`.
        let proj_id = if let Some(key) = input.key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(existing_id) = resolve_legacy_physical_project_id(tx, key)? {
                let patch = PatchProject {
                    name: name.as_ref().map(|n| Some(n.clone())),
                    collapsed: Some(input.collapsed),
                    published: None,
                };
                let _ = patch_project(tx, &existing_id, &patch, now)?;
                existing_id
            } else {
                let det_id = deterministic_legacy_project_id(key);
                if get_project(tx, &det_id)?.is_none() {
                    create_project(
                        tx,
                        &ProjectRow {
                            id: det_id.clone(),
                            name: name.clone(),
                            collapsed: input.collapsed,
                            published: false,
                            created_at: now,
                            updated_at: now,
                        },
                    )?;
                } else {
                    let patch = PatchProject {
                        name: name.as_ref().map(|n| Some(n.clone())),
                        collapsed: Some(input.collapsed),
                        published: None,
                    };
                    let _ = patch_project(tx, &det_id, &patch, now)?;
                }
                det_id
            }
        } else {
            create_project(
                tx,
                &ProjectRow {
                    id: fresh_id.clone(),
                    name: name.clone(),
                    collapsed: input.collapsed,
                    published: false,
                    created_at: now,
                    updated_at: now,
                },
            )?;
            fresh_id
        };

        for repo_key in &repo_keys {
            let has_default = resolve_legacy_physical_project_id(tx, repo_key)?.is_some();
            link_project_repo(tx, &proj_id, repo_key, !has_default, now)?;
        }

        let row = get_project(tx, &proj_id)?
            .ok_or_else(|| anyhow::anyhow!("missing projects row after create"))?;
        let repos = list_project_repos(tx, &proj_id)?;
        Ok(project_row_to_json(&row, &repos))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_project_patch<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_or_key: &str,
    body: &Value,
) -> Result<Value, HubHttpError> {
    let Some(obj) = body.as_object() else {
        return Err(HubHttpError::new(400, "invalid"));
    };
    let is_valid_lookup = valid_logical_project_id(id_or_key) || valid_canonical_repo_key(id_or_key);
    if !is_valid_lookup {
        return Err(HubHttpError::new(400, "invalid"));
    }
    let name_upd: Option<Option<String>> = match obj.get("name") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) if valid_project(s.trim()) => Some(Some(s.trim().to_owned())),
        Some(_) => return Err(HubHttpError::new(400, "invalid")),
    };
    let collapsed_upd: Option<bool> = match obj.get("collapsed") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(HubHttpError::new(400, "invalid")),
    };
    let published_upd: Option<bool> = match obj.get("published") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(HubHttpError::new(400, "invalid")),
    };

    let now = clock.now_ms();
    meta.tx(|tx| -> anyhow::Result<Result<Value, HubHttpError>> {
        let target_id = match resolve_project_id_by_id_or_key(tx, id_or_key)? {
            Some(id) => id,
            None if valid_canonical_repo_key(id_or_key) => {
                // Preserve `/workspace/projects/*key` upsert-on-patch semantics for valid
                // canonical physical keys (`repo:*` / `local:<node>:<16hex>`).
                let det_id = deterministic_legacy_project_id(id_or_key);
                create_project(
                    tx,
                    &ProjectRow {
                        id: det_id.clone(),
                        name: None,
                        collapsed: false,
                        published: false,
                        created_at: now,
                        updated_at: now,
                    },
                )?;
                link_project_repo(tx, &det_id, id_or_key, true, now)?;
                det_id
            }
            None => return Ok(Err(HubHttpError::new(404, "not_found"))),
        };
        let patch = PatchProject {
            name: name_upd,
            collapsed: collapsed_upd,
            published: published_upd,
        };
        let Some(row) = patch_project(tx, &target_id, &patch, now)? else {
            return Ok(Err(HubHttpError::new(404, "not_found")));
        };
        let repos = list_project_repos(tx, &row.id)?;
        Ok(Ok(project_row_to_json(&row, &repos)))
    })
    .map_err(HubHttpError::from_err)?
}

pub fn http_project_delete<M: Meta>(meta: &M, id_or_key: &str) -> Result<bool, HubHttpError> {
    if !valid_logical_project_id(id_or_key) && !valid_canonical_repo_key(id_or_key) {
        return Err(HubHttpError::new(400, "invalid"));
    }
    meta.tx(|tx| {
        let Some(target_id) = resolve_project_id_by_id_or_key(tx, id_or_key)? else {
            return Ok(false);
        };
        delete_project(tx, &target_id)
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_project_repos_list<M: Meta>(
    meta: &M,
    project_id: &str,
) -> Result<Option<Value>, HubHttpError> {
    meta.read(|r| {
        if get_project(r, project_id)?.is_none() {
            return Ok(None);
        }
        let repos: Vec<Value> = list_project_repos(r, project_id)?
            .iter()
            .filter(|row| row.rebound_to.is_none())
            .map(repo_row_to_json)
            .collect();
        Ok(Some(json!({
            "projectId": project_id,
            "repos": repos,
        })))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_project_repo_link<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    project_id: &str,
    input: ProjectRepoLinkInput,
) -> Result<Value, HubHttpError> {
    let repo_key = input.repo_key.trim().to_owned();
    if !valid_canonical_repo_key(&repo_key) {
        return Err(HubHttpError::new(400, "invalid_key"));
    }
    let now = clock.now_ms();
    meta.tx(|tx| -> anyhow::Result<Result<Value, HubHttpError>> {
        if get_project(tx, project_id)?.is_none() {
            return Ok(Err(HubHttpError::new(404, "not_found")));
        }
        let existing_default = resolve_legacy_physical_project_id(tx, &repo_key)?;
        let is_legacy_default = match input.is_legacy_default {
            Some(true) => {
                if let Some(ref other) = existing_default
                    && other != project_id
                {
                    return Ok(Err(HubHttpError::new(409, "legacy_default_conflict")));
                }
                true
            }
            Some(false) => false,
            None => existing_default.is_none(),
        };
        link_project_repo(tx, project_id, &repo_key, is_legacy_default, now)?;
        let repos: Vec<Value> = list_project_repos(tx, project_id)?
            .iter()
            .filter(|row| row.rebound_to.is_none())
            .map(repo_row_to_json)
            .collect();
        Ok(Ok(json!({
            "projectId": project_id,
            "repoKey": repo_key,
            "repos": repos,
        })))
    })
    .map_err(HubHttpError::from_err)?
}

pub fn http_project_repo_unlink<M: Meta>(
    meta: &M,
    project_id: &str,
    repo_key: &str,
) -> Result<Value, HubHttpError> {
    let trimmed = repo_key.trim();
    if !valid_canonical_repo_key(trimmed) {
        return Err(HubHttpError::new(400, "invalid_key"));
    }
    meta.tx(|tx| -> anyhow::Result<Result<Value, HubHttpError>> {
        if get_project(tx, project_id)?.is_none() {
            return Ok(Err(HubHttpError::new(404, "not_found")));
        }
        let unlinked = unlink_project_repo(tx, project_id, trimmed)?;
        Ok(Ok(json!({
            "projectId": project_id,
            "repoKey": trimmed,
            "unlinked": unlinked,
        })))
    })
    .map_err(HubHttpError::from_err)?
}

/// Backward-compatible `/api/v1/workspace/project-keys` resolver producing ONLY canonical
/// `repo:<normalized>` or `local:<nodeId>:<sha256_16(rootPath)>` keys (never retired Deck keys).
pub fn http_workspace_project_keys(body: &Value) -> Result<Value, HubHttpError> {
    const MAX_KEY_ITEMS: usize = 1024;
    let Some(items) = body.get("items").and_then(Value::as_array) else {
        return Err(HubHttpError::new(400, "invalid"));
    };
    if items.is_empty() || items.len() > MAX_KEY_ITEMS {
        return Err(HubHttpError::new(400, "invalid"));
    }
    let mut keys = Vec::with_capacity(items.len());
    for item in items {
        let Some(obj) = item.as_object() else {
            return Err(HubHttpError::new(400, "invalid"));
        };
        let key = match (
            json_opt_str_strict(obj, "repository"),
            json_opt_str_strict(obj, "rootPath"),
            json_opt_str_strict(obj, "node"),
        ) {
            (Ok(repo), Ok(root), Ok(Some(node))) => canonical_physical_project_key(repo, root, node),
            _ => None,
        };
        keys.push(key);
    }
    Ok(json!({ "keys": keys }))
}
