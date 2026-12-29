//! In-memory agent `memory/search` (`RFC-001` §1.2.6, `RFC-014` §4.1, `RFC-016` §6.2).
//!
//! Evaluates `<= 1,400` live notes across canonical logical scopes (`"user"`, `"project:<id>"`,
//! `"bot:<botId>"`, `"room:<room>"`) plus deterministic `< 0.11.0` physical-key resolution
//! (`"repo:<url>"` / `"local:<nodeId>:<16hex>"` via `project_repos.is_legacy_default = 1`) in pure
//! Rust: 3-field (`title`, `hook`, `body`) equal-weight BM25 (`k1 = 1.2`, `b = 0.75`, scope-local
//! `idf`, `note_id` ascending tie-break), `AND -> OR -> case-insensitive substring` fallback in
//! `INDEX_ORDER`, and explicit authorized scope-set filtering BEFORE BM25 scoring (supporting
//! no-user queries for untrusted Bot runs).

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize, Serializer};

use crate::catalog;
use crate::tokenizer::{split_search_phrases, tokenize_terms};
use crate::traits::{MetaRead, MetaReadExt};
use crate::util::{format_iso_ms, is_canonical_local_project_key, valid_project, valid_room_name};
pub use crate::util::{normalize_repository, repository_label};
use crate::{CoreError, CoreResult, sql_params};

pub const CATEGORIES: [&str; 4] = ["user", "feedback", "project", "reference"];
pub const TIERS: [&str; 2] = ["pinned", "archival"];
pub const PINNED: &str = "pinned";
pub const ARCHIVAL: &str = "archival";
pub const SEARCH_DEFAULT_LIMIT: usize = 20;
pub const SEARCH_MAX_LIMIT: usize = 100;
pub const USER_SCOPE_KEY: &str = "user";
pub const PROJECT_SCOPE_KIND: &str = "project";
pub const BOT_SCOPE_KIND: &str = "bot";
pub const ROOM_SCOPE_KIND: &str = "room";
pub const USER_LIMIT_BYTES: usize = 4096;
pub const PROJECT_LIMIT_BYTES: usize = 8192;
pub const BOT_LIMIT_BYTES: usize = 8192;
pub const ROOM_LIMIT_BYTES: usize = 4096;

fn iso<S: Serializer>(ms: &i64, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&format_iso_ms(*ms))
}

fn iso_opt<S: Serializer>(ms: &Option<i64>, s: S) -> Result<S::Ok, S::Error> {
    match ms {
        Some(ms) => iso(ms, s),
        None => s.serialize_none(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryScope {
    pub key: String,
    pub kind: String,
    pub label: String,
}

impl MemoryScope {
    pub fn user() -> Self {
        Self {
            key: USER_SCOPE_KEY.to_owned(),
            kind: "user".to_owned(),
            label: USER_SCOPE_KEY.to_owned(),
        }
    }

    pub fn project_id(id: &str, label: Option<&str>) -> Self {
        let clean_id = id.strip_prefix("project:").unwrap_or(id);
        let display = label
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .unwrap_or(clean_id);
        Self {
            key: format!("project:{clean_id}"),
            kind: PROJECT_SCOPE_KIND.to_owned(),
            label: display.to_owned(),
        }
    }

    pub fn bot(bot_id: &str) -> Self {
        let clean_id = bot_id.strip_prefix("bot:").unwrap_or(bot_id);
        Self {
            key: format!("bot:{clean_id}"),
            kind: BOT_SCOPE_KIND.to_owned(),
            label: clean_id.to_owned(),
        }
    }

    pub fn room(name: &str) -> Self {
        let clean = name.strip_prefix("room:").unwrap_or(name);
        Self {
            key: format!("room:{clean}"),
            kind: ROOM_SCOPE_KIND.to_owned(),
            label: clean.to_owned(),
        }
    }

    pub fn limit_bytes(&self) -> usize {
        match self.kind.as_str() {
            USER_SCOPE_KEY => USER_LIMIT_BYTES,
            ROOM_SCOPE_KIND => ROOM_LIMIT_BYTES,
            BOT_SCOPE_KIND => BOT_LIMIT_BYTES,
            _ => PROJECT_LIMIT_BYTES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySource {
    pub session_id: String,
    pub seq: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryNote {
    pub id: String,
    pub scope: MemoryScope,
    pub category: String,
    pub tier: String,
    pub title: String,
    pub hook: String,
    pub body: String,
    pub provenance: String,
    pub sources: Vec<MemorySource>,
    pub revision: i64,
    #[serde(serialize_with = "iso")]
    pub created_at: i64,
    #[serde(serialize_with = "iso")]
    pub updated_at: i64,
    #[serde(serialize_with = "iso_opt")]
    pub deleted_at: Option<i64>,
    pub device_id: Option<String>,
    pub session_id: Option<String>,
    #[serde(serialize_with = "iso_opt")]
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Default, Clone)]
pub struct MemorySearchQuery<'a> {
    pub q: &'a str,
    pub scope_key: Option<&'a str>,
    pub project_name: Option<&'a str>,
    pub scope: Option<&'a str>,
    pub category: Option<&'a str>,
    pub tier: Option<&'a str>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchView {
    pub scopes: Vec<MemoryScope>,
    pub notes: Vec<MemoryNote>,
    pub mode: String,
    pub total: usize,
}

fn valid_logical_scope_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '\\' | ':'))
}

/// Parses an optional canonical `scopeKey` (`"user"` | `"project:<id>"` | `"repo:<url>"` |
/// `"local:<nodeId>:<16hex>"`) plus optional display `projectName`.
/// Returns `Ok(None)` for `"user"` or omitted `scopeKey`.
pub fn project_scope_from_key(
    scope_key: Option<&str>,
    project_name: Option<&str>,
) -> CoreResult<Option<MemoryScope>> {
    let scope_key = scope_key.map(str::trim).filter(|k| !k.is_empty());
    let project_name = project_name.map(str::trim).filter(|p| !p.is_empty());
    if project_name.is_some_and(|p| !valid_project(p)) {
        return Err(CoreError::BadRequest("invalid projectName".to_owned()));
    }
    let Some(sk) = scope_key else {
        return Ok(None);
    };
    if sk == USER_SCOPE_KEY {
        return Ok(None);
    }
    if let Some(proj_id) = sk.strip_prefix("project:") {
        if !valid_logical_scope_id(proj_id) {
            return Err(CoreError::BadRequest("invalid scopeKey".to_owned()));
        }
        return Ok(Some(MemoryScope::project_id(proj_id, project_name)));
    }
    if let Some(raw_url) = sk.strip_prefix("repo:") {
        let url = normalize_repository(raw_url).ok_or_else(|| {
            CoreError::BadRequest("invalid scopeKey".to_owned())
        })?;
        let label = project_name.map_or_else(|| repository_label(&url), str::to_owned);
        return Ok(Some(MemoryScope {
            key: format!("repo:{url}"),
            kind: PROJECT_SCOPE_KIND.to_owned(),
            label,
        }));
    }
    if is_canonical_local_project_key(sk) {
        let label = project_name.unwrap_or(sk).to_owned();
        return Ok(Some(MemoryScope {
            key: sk.to_owned(),
            kind: PROJECT_SCOPE_KIND.to_owned(),
            label,
        }));
    }
    Err(CoreError::BadRequest("invalid scopeKey".to_owned()))
}

/// Resolves a required target `scopeKey` (`"user"` | `"project:<id>"` | `"bot:<botId>"` |
/// `"room:<room>"` | `"repo:<url>"` | `"local:<nodeId>:<16hex>"`).
pub fn resolve_target_scope(
    scope_key: &str,
    project_name: Option<&str>,
) -> CoreResult<MemoryScope> {
    let trimmed = scope_key.trim();
    if trimmed.is_empty() {
        return Err(CoreError::BadRequest("scopeKey is required".to_owned()));
    }
    if trimmed == USER_SCOPE_KEY {
        let _ = project_scope_from_key(None, project_name)?;
        return Ok(MemoryScope::user());
    }
    if let Some(bot_id) = trimmed.strip_prefix("bot:") {
        if !valid_logical_scope_id(bot_id) {
            return Err(CoreError::BadRequest("invalid scopeKey".to_owned()));
        }
        return Ok(MemoryScope::bot(bot_id));
    }
    if let Some(room_name) = trimmed.strip_prefix("room:") {
        if !valid_room_name(room_name) {
            return Err(CoreError::BadRequest("invalid scopeKey".to_owned()));
        }
        return Ok(MemoryScope::room(room_name));
    }
    project_scope_from_key(Some(trimmed), project_name)?
        .ok_or_else(|| CoreError::BadRequest("invalid scopeKey".to_owned()))
}

#[derive(Debug, Clone)]
pub struct ValidatedMemoryQuery<'a> {
    pub q: &'a str,
    pub scope: Option<&'a str>,
    pub category: Option<&'a str>,
    pub tier: Option<&'a str>,
    pub limit: usize,
    pub project: Option<MemoryScope>,
}

pub fn validate_memory_query<'a>(
    query: &'a MemorySearchQuery<'a>,
) -> CoreResult<ValidatedMemoryQuery<'a>> {
    let q = query.q.trim();
    if q.is_empty() {
        return Err(CoreError::BadRequest("q is required".to_owned()));
    }
    let scope = match query.scope.filter(|s| !s.is_empty()) {
        None => None,
        Some(s @ ("user" | "project" | "bot" | "room")) => Some(s),
        Some(_) => {
            return Err(CoreError::BadRequest(
                "scope must be user, project, bot, or room".to_owned(),
            ));
        }
    };
    let category = match query.category.filter(|c| !c.is_empty()) {
        None => None,
        Some(c) if CATEGORIES.contains(&c) => Some(c),
        Some(_) => {
            return Err(CoreError::BadRequest(format!(
                "category must be one of {}",
                CATEGORIES.join(", ")
            )));
        }
    };
    let tier = match query.tier.filter(|t| !t.is_empty()) {
        None => None,
        Some(t) if TIERS.contains(&t) => Some(t),
        Some(_) => {
            return Err(CoreError::BadRequest(format!(
                "tier must be one of {}",
                TIERS.join(", ")
            )));
        }
    };
    let limit = query.limit.unwrap_or(SEARCH_DEFAULT_LIMIT);
    if !(1..=SEARCH_MAX_LIMIT).contains(&limit) {
        return Err(CoreError::BadRequest(format!(
            "limit must be 1 to {SEARCH_MAX_LIMIT}"
        )));
    }
    let project = project_scope_from_key(query.scope_key, query.project_name)?;
    Ok(ValidatedMemoryQuery {
        q,
        scope,
        category,
        tier,
        limit,
        project,
    })
}

fn stored_scope(r: &dyn MetaRead, mut scope: MemoryScope) -> CoreResult<MemoryScope> {
    if scope.kind == PROJECT_SCOPE_KIND && !scope.key.starts_with("project:") {
        let rebound = catalog::resolve_project_key_rebind(r, &scope.key)?;
        if let Some(proj_id) = catalog::resolve_legacy_physical_project_id(r, &rebound)? {
            let logical_key = format!("project:{proj_id}");
            let has_logical = r.exists(
                "SELECT 1 FROM memory_scopes WHERE key = ?1 LIMIT 1",
                sql_params![logical_key.as_str()],
            )?;
            let has_physical = if has_logical {
                false
            } else {
                r.exists(
                    "SELECT 1 FROM memory_scopes WHERE key = ?1 LIMIT 1",
                    sql_params![rebound.as_str()],
                )?
            };
            scope.key = if has_physical { rebound } else { logical_key };
        } else {
            scope.key = rebound;
        }
    }
    let label = r.query_scalar::<String>(
        "SELECT label FROM memory_scopes WHERE key = ?1",
        sql_params![scope.key.as_str()],
    )?;
    let label = match label {
        Some(l) => Some(l),
        None if scope.kind == PROJECT_SCOPE_KIND => {
            if let Some(proj_id) = scope.key.strip_prefix("project:") {
                r.query_scalar::<Option<String>>(
                    "SELECT name FROM projects WHERE id = ?1",
                    sql_params![proj_id],
                )?
                .flatten()
                .filter(|n| !n.is_empty())
            } else {
                None
            }
        }
        None => None,
    };
    Ok(match label {
        Some(label) => MemoryScope { label, ..scope },
        None => scope,
    })
}

const NOTE_SELECT: &str = "SELECT n.id, n.category, n.title, n.hook, n.body, n.provenance, n.revision,
    n.created_at, n.updated_at, n.deleted_at, n.node_id, n.session_id, s.key, s.kind, s.label,
    n.sources, n.last_used_at, n.tier
    FROM memory_notes n JOIN memory_scopes s ON s.key = n.scope_key";

const INDEX_ORDER: &str = "ORDER BY CASE n.category WHEN 'user' THEN 0 WHEN 'feedback' THEN 1
    WHEN 'project' THEN 2 WHEN 'reference' THEN 3 ELSE 4 END, n.category, n.created_at, n.id";

/// Loads live memory notes strictly across an explicit caller-authorized slice of [`MemoryScope`]s
/// BEFORE BM25 scoring (`RFC-014` §4.1, `RFC-016` §6.2).
///
/// Explicitly supports **no-user** queries (e.g., untrusted Bot runs passing `&[MemoryScope::bot(id)]`
/// without `"user"` or `"project:*"`). Physical keys (`repo:*` / `local:*`) passed in
/// `authorized_scopes` are mapped deterministically via `project_repos.is_legacy_default = 1`.
pub fn load_memory_search_inputs_for_scopes(
    r: &dyn MetaRead,
    authorized_scopes: &[MemoryScope],
) -> CoreResult<(Vec<MemoryScope>, Vec<MemoryNote>)> {
    let mut scopes = Vec::with_capacity(authorized_scopes.len());
    let mut seen_keys: BTreeSet<String> = BTreeSet::new();
    for raw_scope in authorized_scopes {
        let resolved = stored_scope(r, raw_scope.clone())?;
        if seen_keys.insert(resolved.key.clone()) {
            scopes.push(resolved);
        }
    }

    let sql = format!(
        "{NOTE_SELECT} WHERE n.scope_key = ?1 AND n.deleted_at IS NULL {INDEX_ORDER}"
    );
    let mut notes = Vec::new();
    for scope in &scopes {
        for row in r.query(&sql, sql_params![scope.key.as_str()])? {
            let mut c = row.cursor();
            notes.push(MemoryNote {
                id: c.take()?,
                category: c.take()?,
                title: c.take()?,
                hook: c.take()?,
                body: c.take()?,
                provenance: c.take()?,
                revision: c.take()?,
                created_at: c.take()?,
                updated_at: c.take()?,
                deleted_at: c.take()?,
                device_id: c.take()?,
                session_id: c.take()?,
                scope: MemoryScope {
                    key: c.take()?,
                    kind: c.take()?,
                    label: c.take()?,
                },
                sources: c.json_or_default()?,
                last_used_at: c.take()?,
                tier: c.take()?,
            });
        }
    }
    Ok((scopes, notes))
}

pub fn load_memory_search_inputs(
    r: &dyn MetaRead,
    scope_key: Option<&str>,
    project_name: Option<&str>,
) -> CoreResult<(Vec<MemoryScope>, Vec<MemoryNote>)> {
    load_memory_search_inputs_with_extra(r, scope_key, project_name, &[])
}

pub fn load_memory_search_inputs_with_extra(
    r: &dyn MetaRead,
    scope_key: Option<&str>,
    project_name: Option<&str>,
    extra_scopes: &[MemoryScope],
) -> CoreResult<(Vec<MemoryScope>, Vec<MemoryNote>)> {
    let proj = project_scope_from_key(scope_key, project_name)?;
    let mut requested = Vec::with_capacity(2 + extra_scopes.len());
    requested.push(MemoryScope::user());
    if let Some(p) = proj {
        requested.push(p);
    }
    requested.extend(extra_scopes.iter().cloned());
    load_memory_search_inputs_for_scopes(r, &requested)
}

#[inline]
fn count_phrase_occurrences(doc_terms: &[Vec<u8>], phrase: &[Vec<u8>]) -> usize {
    let m = phrase.len();
    if m == 0 || doc_terms.len() < m {
        return 0;
    }
    let mut count = 0usize;
    for i in 0..=(doc_terms.len() - m) {
        if doc_terms[i..i + m] == *phrase {
            count += 1;
        }
    }
    count
}

struct TokenizedNote {
    title: Vec<Vec<u8>>,
    hook: Vec<Vec<u8>>,
    body: Vec<Vec<u8>>,
    len: usize,
}

impl TokenizedNote {
    fn from_note(n: &MemoryNote) -> Self {
        let title = tokenize_terms(&n.title);
        let hook = tokenize_terms(&n.hook);
        let body = tokenize_terms(&n.body);
        let len = title.len() + hook.len() + body.len();
        Self {
            title,
            hook,
            body,
            len,
        }
    }

    fn phrase_freq(&self, phrase: &[Vec<u8>]) -> usize {
        count_phrase_occurrences(&self.title, phrase)
            + count_phrase_occurrences(&self.hook, phrase)
            + count_phrase_occurrences(&self.body, phrase)
    }
}

pub fn search_memory_in_ram(
    scopes: Vec<MemoryScope>,
    all_notes: Vec<MemoryNote>,
    query: &MemorySearchQuery<'_>,
) -> CoreResult<MemorySearchView> {
    let validated = validate_memory_query(query)?;
    let total = all_notes.len();
    let candidates: Vec<MemoryNote> = all_notes
        .into_iter()
        .filter(|n| n.deleted_at.is_none())
        .filter(|n| validated.scope.is_none_or(|s| n.scope.kind == s))
        .filter(|n| validated.category.is_none_or(|c| n.category == c))
        .filter(|n| validated.tier.is_none_or(|t| n.tier == t))
        .collect();

    if candidates.is_empty() {
        return Ok(MemorySearchView {
            scopes,
            notes: Vec::new(),
            mode: "lexical".to_owned(),
            total,
        });
    }

    let raw_phrases = split_search_phrases(validated.q);
    let phrases: Vec<Vec<Vec<u8>>> = raw_phrases
        .into_iter()
        .map(|(p, _)| tokenize_terms(&p))
        .collect();

    let mut lexical_indices: Vec<usize> = Vec::new();
    if !phrases.is_empty() {
        let tok_notes: Vec<TokenizedNote> =
            candidates.iter().map(TokenizedNote::from_note).collect();
        let n_docs = tok_notes.len() as f64;
        let total_tokens: usize = tok_notes.iter().map(|t| t.len).sum();
        let avgdl = if total_tokens == 0 {
            0.0
        } else {
            total_tokens as f64 / n_docs
        };

        let mut freqs: Vec<Vec<usize>> = Vec::with_capacity(tok_notes.len());
        let mut n_hit = vec![0usize; phrases.len()];
        for tn in &tok_notes {
            let mut row = Vec::with_capacity(phrases.len());
            for (pi, phrase) in phrases.iter().enumerate() {
                let f = tn.phrase_freq(phrase);
                if f > 0 {
                    n_hit[pi] += 1;
                }
                row.push(f);
            }
            freqs.push(row);
        }

        let idfs: Vec<f64> = n_hit
            .iter()
            .map(|&hit| {
                let idf = ((n_docs - hit as f64 + 0.5) / (hit as f64 + 0.5)).ln();
                if idf <= 0.0 { 1e-6 } else { idf }
            })
            .collect();

        const K1: f64 = 1.2;
        const B: f64 = 0.75;

        let score_note = |idx: usize, row: &[usize]| -> f64 {
            let dl = tok_notes[idx].len as f64;
            let len_norm = if avgdl > 0.0 {
                1.0 - B + B * (dl / avgdl)
            } else {
                1.0
            };
            let mut score = 0.0;
            for (pi, &f) in row.iter().enumerate() {
                if f > 0 {
                    let tf = f as f64;
                    score += idfs[pi] * ((tf * (K1 + 1.0)) / (tf + K1 * len_norm));
                }
            }
            -score
        };

        // Try AND first: all phrases must have freq > 0.
        let mut scored: Vec<(f64, usize)> = freqs
            .iter()
            .enumerate()
            .filter(|(_, row)| row.iter().all(|&f| f > 0))
            .map(|(idx, row)| (score_note(idx, row), idx))
            .collect();

        // If AND yields 0 hits and multiple phrases exist, try OR fallback.
        if scored.is_empty() && phrases.len() > 1 {
            scored = freqs
                .iter()
                .enumerate()
                .filter(|(_, row)| row.iter().any(|&f| f > 0))
                .map(|(idx, row)| (score_note(idx, row), idx))
                .collect();
        }

        scored.sort_by(|a, b| {
            a.0.total_cmp(&b.0)
                .then_with(|| candidates[a.1].id.cmp(&candidates[b.1].id))
        });
        lexical_indices = scored
            .into_iter()
            .take(validated.limit)
            .map(|(_, idx)| idx)
            .collect();
    }

    if !lexical_indices.is_empty() {
        let mut opt_notes: Vec<Option<MemoryNote>> = candidates.into_iter().map(Some).collect();
        let notes = lexical_indices
            .into_iter()
            .filter_map(|idx| opt_notes[idx].take())
            .collect();
        return Ok(MemorySearchView {
            scopes,
            notes,
            mode: "lexical".to_owned(),
            total,
        });
    }

    let needle = validated.q.to_lowercase();
    let notes = candidates
        .into_iter()
        .filter(|n| {
            n.title.to_lowercase().contains(&needle)
                || n.hook.to_lowercase().contains(&needle)
                || n.body.to_lowercase().contains(&needle)
        })
        .take(validated.limit)
        .collect();
    Ok(MemorySearchView {
        scopes,
        notes,
        mode: "substring".to_owned(),
        total,
    })
}

/// Runs bounded BM25 memory search strictly over an explicit caller-authorized scope set
/// (`RFC-014` §4.1, `RFC-016` §6.2). Never implicitly adds `"user"` or unauthorized project scopes.
pub fn search_memory_notes_in_scopes(
    r: &dyn MetaRead,
    authorized_scopes: &[MemoryScope],
    query: &MemorySearchQuery<'_>,
) -> CoreResult<MemorySearchView> {
    let _ = validate_memory_query(query)?;
    let (scopes, notes) = load_memory_search_inputs_for_scopes(r, authorized_scopes)?;
    search_memory_in_ram(scopes, notes, query)
}

pub fn search_memory(
    r: &dyn MetaRead,
    query: &MemorySearchQuery<'_>,
) -> CoreResult<MemorySearchView> {
    search_memory_with_extra(r, query, &[])
}

pub fn search_memory_with_extra(
    r: &dyn MetaRead,
    query: &MemorySearchQuery<'_>,
    extra_scopes: &[MemoryScope],
) -> CoreResult<MemorySearchView> {
    let _ = validate_memory_query(query)?;
    let (scopes, notes) =
        load_memory_search_inputs_with_extra(r, query.scope_key, query.project_name, extra_scopes)?;
    search_memory_in_ram(scopes, notes, query)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(
        id: &str,
        scope_kind: &str,
        category: &str,
        tier: &str,
        title: &str,
        hook: &str,
        body: &str,
    ) -> MemoryNote {
        MemoryNote {
            id: id.to_owned(),
            scope: MemoryScope {
                key: if scope_kind == "user" {
                    "user".into()
                } else {
                    "local:d:0123456789abcdef".into()
                },
                kind: scope_kind.to_owned(),
                label: if scope_kind == "user" {
                    "user".into()
                } else {
                    "p".into()
                },
            },
            category: category.to_owned(),
            tier: tier.to_owned(),
            title: title.to_owned(),
            hook: hook.to_owned(),
            body: body.to_owned(),
            provenance: "agent".to_owned(),
            sources: Vec::new(),
            revision: 1,
            created_at: 100,
            updated_at: 100,
            deleted_at: None,
            device_id: Some("d".into()),
            session_id: None,
            last_used_at: None,
        }
    }

    #[test]
    fn memory_search_validation_and_modes() {
        let scopes = vec![MemoryScope::user()];
        let notes = vec![
            note("n1", "user", "feedback", "pinned", "Auth OAuth", "oauth login", "PKCE flow"),
            note("n2", "user", "reference", "archival", "缓存策略", "本地缓存", "SQLite 缓存"),
            note("n3", "project", "project", "pinned", "Flags", "flag qx_marker", "details"),
        ];

        for bad in [
            MemorySearchQuery { q: "  ", ..Default::default() },
            MemorySearchQuery { q: "a", scope: Some("global"), ..Default::default() },
            MemorySearchQuery { q: "a", category: Some("bogus"), ..Default::default() },
            MemorySearchQuery { q: "a", tier: Some("bogus"), ..Default::default() },
            MemorySearchQuery { q: "a", limit: Some(0), ..Default::default() },
            MemorySearchQuery { q: "a", limit: Some(101), ..Default::default() },
            MemorySearchQuery { q: "a", scope_key: Some("repo:ftp://bad"), ..Default::default() },
            MemorySearchQuery { q: "a", scope_key: Some("bogus:key"), ..Default::default() },
            MemorySearchQuery { q: "a", project_name: Some("bad/name"), ..Default::default() },
        ] {
            assert_eq!(
                search_memory_in_ram(scopes.clone(), notes.clone(), &bad)
                    .unwrap_err()
                    .http_status(),
                400
            );
        }

        // AND match
        let res = search_memory_in_ram(
            scopes.clone(),
            notes.clone(),
            &MemorySearchQuery { q: "oauth pkce", ..Default::default() },
        )
        .unwrap();
        assert_eq!(res.mode, "lexical");
        assert_eq!(res.total, 3);
        assert_eq!(res.notes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), ["n1"]);

        // OR fallback
        let res = search_memory_in_ram(
            scopes.clone(),
            notes.clone(),
            &MemorySearchQuery { q: "pkce qx_marker", ..Default::default() },
        )
        .unwrap();
        assert_eq!(res.mode, "lexical");
        assert_eq!(res.notes.len(), 2);

        // CJK lexical
        let res = search_memory_in_ram(
            scopes.clone(),
            notes.clone(),
            &MemorySearchQuery { q: "缓存策略", ..Default::default() },
        )
        .unwrap();
        assert_eq!(res.mode, "lexical");
        assert_eq!(res.notes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), ["n2"]);

        // Substring fallback
        let res = search_memory_in_ram(
            scopes,
            notes,
            &MemorySearchQuery { q: "x_m", ..Default::default() },
        )
        .unwrap();
        assert_eq!(res.mode, "substring");
        assert_eq!(res.notes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), ["n3"]);
    }
}
