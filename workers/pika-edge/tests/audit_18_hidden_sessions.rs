//! Private and hidden sessions: the set of hidden session ids, the lookups that start from one
//! session, and every read that filters by them. The set must come from the partial indexes of
//! `session_links` and must be exactly the set that the statements below used to compute.

mod common;

use std::collections::BTreeSet;
use std::sync::Mutex;

use anyhow::Result;
use common::{ManualClock, SeqIdGen, SqliteTestMeta, WorkerHarness, body_str, json_body};
use pika_backend::maintenance::reindex_user;
use pika_backend::memory::handle_acquire_dream_lease;
use pika_backend::read::{
    HerderListQuery, SearchQuery, SessionListQuery, StatisticsQuery, UsageQuery,
    collect_trace_plan_snapshot, handle_facets, handle_get_publishing, handle_get_session,
    handle_herder_runs, handle_list_sessions, handle_search, handle_statistics, handle_tree,
    handle_usage,
};
use pika_core::EngineConfig;
use pika_core::catalog::{self, HIDDEN_SESSION_IDS_SQL, SessionLinkRow};
use pika_core::read_pin::ReadScope;
use pika_core::search_index::{
    ReadScope as SearchScope, SearchRequestParams, begin_search, parse_search_request,
};
use pika_core::tokenizer::parse_search_query;
use pika_core::traits::{Meta, MetaRead, MetaReadExt, MetaTx, SqlRow, SqlVal};
use pika_core::util::local_project_key;
use rusqlite::types::Value as SqliteValue;
use rusqlite::{Connection, StatementStatus, ffi};
use serde_json::{Value, json};

// =========================================================================
// The statements as they were before the set was computed through the indexes
// =========================================================================

const OLD_HIDDEN_SESSION_IDS_SQL: &str = "WITH RECURSIVE _hs(id) AS (
    SELECT id FROM hidden_sessions
    UNION
    SELECT s.id FROM session_links l JOIN sessions s ON s.sid = l.sid
    WHERE l.agent_type IN ('memory-dream', 'foreman-arena')
       OR (l.data IS NOT NULL AND json_valid(l.data) AND json_extract(l.data, '$.foremanArena') = 1)
    UNION
    SELECT c.id FROM sessions c JOIN _hs h ON c.parent_session_id = h.id
) SELECT id FROM _hs";

const OLD_IS_HIDDEN_SQL: &str = "WITH RECURSIVE anc(id) AS (
    SELECT ?1
    UNION
    SELECT s.parent_session_id FROM sessions s JOIN anc a ON s.id = a.id
    WHERE s.parent_session_id IS NOT NULL
 )
 SELECT 1 FROM anc
 WHERE EXISTS(SELECT 1 FROM hidden_sessions h WHERE h.id = anc.id)
    OR EXISTS(
        SELECT 1 FROM sessions s
        JOIN session_links l ON l.sid = s.sid
        WHERE s.id = anc.id
          AND (l.agent_type IN ('memory-dream', 'foreman-arena')
               OR (l.data IS NOT NULL AND json_valid(l.data) AND json_extract(l.data, '$.foremanArena') = 1))
    )
 LIMIT 1";

const OLD_IS_UNSEARCHABLE_SQL: &str = "WITH RECURSIVE anc(id) AS (
    SELECT id FROM sessions WHERE sid = ?1
    UNION
    SELECT s.parent_session_id FROM sessions s JOIN anc a ON s.id = a.id
    WHERE s.parent_session_id IS NOT NULL
 )
 SELECT 1 FROM anc
 JOIN sessions s ON s.id = anc.id
 JOIN session_links l ON l.sid = s.sid
 WHERE l.agent_type IN ('memory-dream', 'foreman-arena')
    OR (l.data IS NOT NULL AND json_valid(l.data) AND json_extract(l.data, '$.foremanArena') = 1)
 LIMIT 1";

const OLD_IS_UNSEARCHABLE_BY_ID_SQL: &str = "WITH RECURSIVE anc(id) AS (
    SELECT ?1
    UNION
    SELECT s.parent_session_id FROM sessions s JOIN anc a ON s.id = a.id
    WHERE s.parent_session_id IS NOT NULL
 )
 SELECT 1 FROM anc
 JOIN sessions s ON s.id = anc.id
 JOIN session_links l ON l.sid = s.sid
 WHERE l.agent_type IN ('memory-dream', 'foreman-arena')
    OR (l.data IS NOT NULL AND json_valid(l.data) AND json_extract(l.data, '$.foremanArena') = 1)
 LIMIT 1";

const OLD_IS_DREAM_BY_ID_SQL: &str = "WITH RECURSIVE anc(id) AS (
    SELECT ?1
    UNION
    SELECT s.parent_session_id FROM sessions s JOIN anc a ON s.id = a.id
    WHERE s.parent_session_id IS NOT NULL
 )
 SELECT 1 FROM anc
 JOIN sessions s ON s.id = anc.id
 JOIN session_links l ON l.sid = s.sid
 WHERE l.agent_type = 'memory-dream'
 LIMIT 1";

const OLD_IS_ARENA_BY_ID_SQL: &str = "WITH RECURSIVE anc(id) AS (
    SELECT ?1
    UNION
    SELECT s.parent_session_id FROM sessions s JOIN anc a ON s.id = a.id
    WHERE s.parent_session_id IS NOT NULL
 )
 SELECT 1 FROM anc
 JOIN sessions s ON s.id = anc.id
 JOIN session_links l ON l.sid = s.sid
 WHERE l.agent_type = 'foreman-arena'
    OR (l.data IS NOT NULL AND json_valid(l.data) AND json_extract(l.data, '$.foremanArena') = 1)
 LIMIT 1";

const OLD_HAS_PRIVATE_LINK_SQL: &str = "SELECT 1 FROM sessions s JOIN session_links l ON l.sid = s.sid
 WHERE s.id = ?1
   AND (l.agent_type IN ('memory-dream', 'foreman-arena')
        OR (l.data IS NOT NULL AND json_valid(l.data) AND json_extract(l.data, '$.foremanArena') = 1))";

const OLD_PRIVATE_ROOTS_SQL: &str = "SELECT s.id FROM session_links l JOIN sessions s USING (sid)
 WHERE l.agent_type IN ('memory-dream', 'foreman-arena')
    OR (l.data IS NOT NULL AND json_valid(l.data) AND json_extract(l.data, '$.foremanArena') = 1)
 ORDER BY s.sid ASC";

const OLD_LEASE_EXCLUDED_SQL: &str = "WITH RECURSIVE dream(id) AS (
     SELECT s.id FROM session_links l JOIN sessions s ON s.sid = l.sid
     WHERE l.agent_type IN ('memory-dream', 'foreman-arena')
        OR (l.data IS NOT NULL AND json_valid(l.data) AND json_extract(l.data, '$.foremanArena') = 1)
     UNION SELECT c.id FROM sessions c JOIN dream d ON c.parent_session_id = d.id
 ) SELECT id FROM dream";

/// Link data, and whether it alone makes a session private: only a `foremanArena` that SQLite
/// compares equal to 1 does. The fold decides about new entries in Rust (`private_link_json` in
/// `fold/session.rs`) and accepts only `true`; it writes only `true` into the link data too. That
/// difference is on purpose: SQL is the wider filter and judges whatever a row holds.
const LINK_DATA: &[(Option<&str>, bool)] = &[
    (Some(r#"{"foremanArena":true}"#), true),
    (Some(r#"{"foremanArena":1}"#), true),
    (Some(r#"{"foremanArena":1.0}"#), true),
    (Some(r#"{"agentType":"worker","foremanArena":true}"#), true),
    (Some(r#"{"foremanArena":false}"#), false),
    (Some(r#"{"foremanArena":0}"#), false),
    (Some(r#"{"foremanArena":2}"#), false),
    (Some(r#"{"foremanArena":"true"}"#), false),
    (Some(r#"{"foremanArena":"1"}"#), false),
    (Some(r#"{"foremanArena":null}"#), false),
    (Some(r#"{"foremanArena":[1]}"#), false),
    (Some(r#"{"nested":{"foremanArena":true}}"#), false),
    (Some(r#"{"agentType":"memory-dream"}"#), false),
    (Some("{}"), false),
    (Some(r#"[{"foremanArena":true}]"#), false),
    (Some("true"), false),
    (Some("1"), false),
    (Some(""), false),
    (Some("not json"), false),
    (Some(r#"{"foremanArena":true"#), false),
    (Some("{foremanArena:true}"), false),
    (None, false),
];

const AGENT_TYPES: &[Option<&str>] =
    &[Some("memory-dream"), Some("foreman-arena"), Some("worker"), None];

// =========================================================================
// Helpers
// =========================================================================

/// A `Meta` that also records every query with its parameters and rows.
struct RecordingMeta<'a> {
    inner: &'a SqliteTestMeta,
    log: Mutex<Vec<Recorded>>,
}

#[derive(Clone)]
struct Recorded {
    sql: String,
    params: Vec<SqlVal>,
    rows: Vec<SqlRow>,
}

struct RecordingRead<'a> {
    inner: &'a dyn MetaRead,
    log: &'a Mutex<Vec<Recorded>>,
}

struct RecordingTx<'a> {
    inner: &'a mut dyn MetaTx,
    log: &'a Mutex<Vec<Recorded>>,
}

fn record(log: &Mutex<Vec<Recorded>>, sql: &str, params: &[SqlVal], rows: &[SqlRow]) {
    log.lock().unwrap().push(Recorded {
        sql: sql.to_owned(),
        params: params.to_vec(),
        rows: rows.to_vec(),
    });
}

impl MetaRead for RecordingRead<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        let rows = self.inner.query(sql, params)?;
        record(self.log, sql, params, &rows);
        Ok(rows)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        let row = self.inner.query_opt(sql, params)?;
        record(self.log, sql, params, row.as_slice());
        Ok(row)
    }
}

impl MetaRead for RecordingTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        let rows = self.inner.query(sql, params)?;
        record(self.log, sql, params, &rows);
        Ok(rows)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        let row = self.inner.query_opt(sql, params)?;
        record(self.log, sql, params, row.as_slice());
        Ok(row)
    }
}

impl MetaTx for RecordingTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        self.inner.execute(sql, params)
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.inner.execute_batch(sql)
    }
}

impl<'a> RecordingMeta<'a> {
    fn new(inner: &'a SqliteTestMeta) -> Self {
        Self { inner, log: Mutex::new(Vec::new()) }
    }

    fn take(&self) -> Vec<Recorded> {
        std::mem::take(&mut *self.log.lock().unwrap())
    }

    /// The recorded statements that contain the hidden set.
    fn take_hidden_set_queries(&self) -> Vec<Recorded> {
        self.take().into_iter().filter(|q| q.sql.contains("_hs(id)")).collect()
    }
}

impl Meta for RecordingMeta<'_> {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>,
    {
        self.inner.read(|r| f(&RecordingRead { inner: r, log: &self.log }))
    }

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>,
    {
        self.inner.tx(|tx| f(&mut RecordingTx { inner: tx, log: &self.log }))
    }
}

/// splitmix64, so that every run builds the same databases.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }

    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len())]
    }
}

fn text(v: &str) -> SqlVal {
    SqlVal::Text(v.to_owned())
}

fn opt_text(v: Option<&str>) -> SqlVal {
    v.map_or(SqlVal::Null, text)
}

fn insert_session(
    tx: &mut dyn MetaTx,
    sid: i64,
    id: &str,
    parent: Option<&str>,
    project_key: &str,
) -> Result<()> {
    tx.execute(
        "INSERT INTO sessions (sid, id, node_id, kind, project_key, last_at, entry_count, parent_session_id)
         VALUES (?1, ?2, 'n1', 'agent', ?3, ?4, 1, ?5)",
        &[SqlVal::Int(sid), text(id), text(project_key), SqlVal::Int(1_000 + sid), opt_text(parent)],
    )?;
    Ok(())
}

fn insert_link(
    tx: &mut dyn MetaTx,
    sid: i64,
    agent_type: Option<&str>,
    data: Option<&str>,
) -> Result<()> {
    tx.execute(
        "INSERT INTO session_links (sid, source, agent_type, data) VALUES (?1, 'entry', ?2, ?3)",
        &[SqlVal::Int(sid), opt_text(agent_type), opt_text(data)],
    )?;
    Ok(())
}

fn hide(tx: &mut dyn MetaTx, id: &str) -> Result<()> {
    tx.execute("INSERT OR IGNORE INTO hidden_sessions (id, hidden_at) VALUES (?1, 1)", &[text(id)])?;
    Ok(())
}

fn id_set(r: &dyn MetaRead, sql: &str) -> Result<BTreeSet<String>> {
    let ids: Vec<String> = r.query_col(sql, &[])?;
    let set: BTreeSet<String> = ids.iter().cloned().collect();
    assert_eq!(ids.len(), set.len(), "a set has no duplicates");
    Ok(set)
}

/// The nearest hidden id from `id` upwards, by the old text of the lookup.
fn old_hidden_by(r: &dyn MetaRead, id: &str) -> Result<Option<String>> {
    let mut seen = BTreeSet::new();
    let mut current = Some(id.to_owned());
    while let Some(cid) = current.take().filter(|c| seen.insert(c.clone())) {
        if r.exists("SELECT 1 FROM hidden_sessions WHERE id = ?1", &[text(&cid)])?
            || r.exists(OLD_HAS_PRIVATE_LINK_SQL, &[text(&cid)])?
        {
            return Ok(Some(cid));
        }
        current = r
            .query_scalar::<Option<String>>(
                "SELECT parent_session_id FROM sessions WHERE id = ?1",
                &[text(&cid)],
            )?
            .flatten();
    }
    Ok(None)
}

/// The values of `key` in a list of objects.
fn ids_in(list: &Value, key: &str) -> BTreeSet<String> {
    let list = list.as_array().unwrap_or_else(|| panic!("not a list: {list}"));
    list.iter()
        .map(|item| item[key].as_str().unwrap_or_else(|| panic!("no {key}: {item}")).to_owned())
        .collect()
}

fn set_of(ids: &[&str]) -> BTreeSet<String> {
    ids.iter().map(|id| (*id).to_owned()).collect()
}

// =========================================================================
// The same result as before
// =========================================================================

struct GeneratedDb {
    meta: SqliteTestMeta,
    /// Every id that occurs anywhere, and some that belong to no session.
    ids: BTreeSet<String>,
    session_ids: BTreeSet<String>,
    max_sid: i64,
}

fn generate_db(rng: &mut Rng, project_key: &str) -> GeneratedDb {
    let meta = SqliteTestMeta::in_memory().unwrap();
    let count = 1 + rng.below(14);
    let session_ids: Vec<String> = (0..count).map(|i| format!("s{:02}", (i * 5 + 3) % 17)).collect();
    let ghosts = ["ghost-a", "ghost-b", "ghost-c"];
    let mut ids: BTreeSet<String> = session_ids.iter().cloned().collect();
    ids.extend(ghosts.iter().map(|g| (*g).to_owned()));

    meta.tx(|tx| {
        for (i, id) in session_ids.iter().enumerate() {
            // Any session can be the parent, itself and later ones included, so cycles occur.
            let parent = match rng.below(10) {
                0..=2 => None,
                3 => Some(*rng.pick(&ghosts)),
                _ => Some(rng.pick(&session_ids).as_str()),
            };
            let sid = i as i64 + 1;
            insert_session(tx, sid, id, parent, project_key)?;
            if rng.chance(35) {
                insert_link(tx, sid, *rng.pick(AGENT_TYPES), rng.pick(LINK_DATA).0)?;
            }
        }
        // A link whose session does not exist.
        if rng.chance(30) {
            insert_link(tx, count as i64 + 1, *rng.pick(AGENT_TYPES), rng.pick(LINK_DATA).0)?;
        }
        for _ in 0..rng.below(3) {
            let id = if rng.chance(40) { *rng.pick(&ghosts) } else { rng.pick(&session_ids).as_str() };
            hide(tx, id)?;
        }
        Ok(())
    })
    .unwrap();
    GeneratedDb {
        meta,
        ids,
        session_ids: session_ids.into_iter().collect(),
        max_sid: count as i64 + 1,
    }
}

/// The ids of the sessions that a search in the agent scope may read.
fn searchable_ids(r: &dyn MetaRead) -> Result<BTreeSet<String>> {
    let params = SearchRequestParams {
        q: Some("anything"),
        scope: SearchScope::Agent,
        exclude_hidden: true,
        ..Default::default()
    };
    let req = parse_search_request(&params).unwrap();
    let query = parse_search_query("anything", false);
    let clock = ManualClock::new(1_700_000_000_000);
    let plan =
        begin_search(r, &EngineConfig::default(), &clock, "default", &req, query.as_ref()).unwrap();
    let sessions: Vec<(i64, String)> =
        r.query_map("SELECT sid, id FROM sessions", &[], |row| Ok((row.col(0)?, row.col(1)?)))?;
    Ok(sessions
        .into_iter()
        .filter(|(sid, _)| plan.allowed_sids.contains(u32::try_from(*sid).unwrap()))
        .map(|(_, id)| id)
        .collect())
}

fn list_all(meta: &SqliteTestMeta, scope: ReadScope) -> Value {
    let query = SessionListQuery { limit: Some(500), ..Default::default() };
    serde_json::to_value(handle_list_sessions(meta, scope, query).unwrap()).unwrap()
}

fn assert_same_as_before(db: &GeneratedDb, project_key: &str, case: usize) -> BTreeSet<String> {
    let (hidden, lease_excluded) = db
        .meta
        .read(|r| {
            let hidden = id_set(r, OLD_HIDDEN_SESSION_IDS_SQL)?;
            assert_eq!(id_set(r, HIDDEN_SESSION_IDS_SQL)?, hidden, "case {case}: the hidden set");
            for id in &db.ids {
                let id_param = [text(id)];
                assert_eq!(
                    catalog::is_session_hidden(r, id)?,
                    r.exists(OLD_IS_HIDDEN_SQL, &id_param)?,
                    "case {case}: is_session_hidden({id})"
                );
                assert_eq!(
                    catalog::is_session_unsearchable_by_id(r, id)?,
                    r.exists(OLD_IS_UNSEARCHABLE_BY_ID_SQL, &id_param)?,
                    "case {case}: is_session_unsearchable_by_id({id})"
                );
                assert_eq!(
                    catalog::is_session_dream_by_id(r, id)?,
                    r.exists(OLD_IS_DREAM_BY_ID_SQL, &id_param)?,
                    "case {case}: is_session_dream_by_id({id})"
                );
                assert_eq!(
                    catalog::is_session_arena_by_id(r, id)?,
                    r.exists(OLD_IS_ARENA_BY_ID_SQL, &id_param)?,
                    "case {case}: is_session_arena_by_id({id})"
                );
                // The set and the walk up from one session agree.
                assert_eq!(catalog::is_session_hidden(r, id)?, hidden.contains(id), "case {case}: {id}");
            }
            for sid in 0..=db.max_sid {
                let id: Option<String> =
                    r.query_scalar("SELECT id FROM sessions WHERE sid = ?1", &[SqlVal::Int(sid)])?;
                assert_eq!(
                    catalog::is_session_unsearchable(r, sid)?,
                    r.exists(OLD_IS_UNSEARCHABLE_SQL, &[SqlVal::Int(sid)])?,
                    "case {case}: is_session_unsearchable({sid})"
                );
                let dream = match &id {
                    Some(id) => r.exists(OLD_IS_DREAM_BY_ID_SQL, &[text(id)])?,
                    None => false,
                };
                assert_eq!(catalog::is_session_dream(r, sid)?, dream, "case {case}: is_session_dream({sid})");
            }
            let visible: BTreeSet<String> = db.session_ids.difference(&hidden).cloned().collect();
            assert_eq!(searchable_ids(r)?, visible, "case {case}: the search filter");
            Ok((hidden, id_set(r, OLD_LEASE_EXCLUDED_SQL)?))
        })
        .unwrap();

    let visible: BTreeSet<String> = db.session_ids.difference(&hidden).cloned().collect();
    assert_eq!(ids_in(&list_all(&db.meta, ReadScope::Agent)["items"], "id"), visible, "case {case}: the list");

    let owner = list_all(&db.meta, ReadScope::Owner);
    assert_eq!(ids_in(&owner["items"], "id"), db.session_ids, "case {case}: the owner's list");
    for item in owner["items"].as_array().unwrap() {
        let id = item["id"].as_str().unwrap();
        let by = db.meta.read(|r| old_hidden_by(r, id)).unwrap();
        assert_eq!(item["hidden"], json!(hidden.contains(id)), "case {case}: hidden of {id}");
        assert_eq!(item["hiddenBy"].as_str(), by.as_deref(), "case {case}: hiddenBy of {id}");
    }

    let leased = leased_ids(&db.meta, project_key);
    for id in &db.session_ids {
        // Sessions that only the owner hid are left out of this comparison.
        if lease_excluded.contains(id) {
            assert!(!leased.contains(id), "case {case}: private {id} in a lease");
        } else if !hidden.contains(id) {
            assert!(leased.contains(id), "case {case}: {id} missing in a lease");
        }
    }
    hidden
}

fn leased_ids<M: Meta>(meta: &M, scope_key: &str) -> BTreeSet<String> {
    let req = serde_json::from_value(json!({ "scopeKey": scope_key, "mode": "manual" })).unwrap();
    let clock = ManualClock::new(1_700_000_000_000);
    let granted = handle_acquire_dream_lease(meta, &clock, &SeqIdGen::new(), "n1", req)
        .unwrap_or_else(|_| panic!("lease of {scope_key}"));
    ids_in(&granted["sessions"], "id")
}

#[test]
fn audit_18_generated_databases_give_the_same_result_as_before() {
    let mut rng = Rng(0x18_18_18);
    let project_key = local_project_key("n1", "/w/generated");
    let (mut some_hidden, mut some_visible, mut by_link, mut by_owner) = (0, 0, 0, 0);
    for case in 0..300 {
        let db = generate_db(&mut rng, &project_key);
        let hidden = assert_same_as_before(&db, &project_key, case);
        some_hidden += usize::from(!hidden.is_empty());
        some_visible += usize::from(!db.session_ids.is_subset(&hidden));
        let roots = db.meta.read(|r| id_set(r, OLD_PRIVATE_ROOTS_SQL)).unwrap();
        by_link += usize::from(!roots.is_empty());
        by_owner += usize::from(!hidden.is_empty() && roots.is_empty());
    }
    for (what, n) in [
        ("hidden sessions", some_hidden),
        ("visible sessions", some_visible),
        ("private roots", by_link),
        ("only sessions hidden by the owner", by_owner),
    ] {
        assert!(n >= 30, "only {n} of the generated databases have {what}");
    }
}

#[test]
fn audit_18_every_agent_type_and_link_data() {
    let project_key = local_project_key("n1", "/w/table");
    let mut case = 1_000;
    for agent_type in AGENT_TYPES {
        for (data, flagged) in LINK_DATA {
            let meta = SqliteTestMeta::in_memory().unwrap();
            meta.tx(|tx| {
                insert_session(tx, 1, "root", None, &project_key)?;
                insert_session(tx, 2, "child", Some("root"), &project_key)?;
                insert_session(tx, 3, "other", None, &project_key)?;
                insert_link(tx, 1, *agent_type, *data)
            })
            .unwrap();
            let db = GeneratedDb {
                meta,
                ids: set_of(&["root", "child", "other"]),
                session_ids: set_of(&["root", "child", "other"]),
                max_sid: 3,
            };
            let private = *flagged || matches!(agent_type, Some("memory-dream" | "foreman-arena"));
            let expected = if private { set_of(&["root", "child"]) } else { BTreeSet::new() };
            assert_eq!(
                assert_same_as_before(&db, &project_key, case),
                expected,
                "agent type {agent_type:?}, data {data:?}"
            );
            case += 1;
        }
    }
}

// =========================================================================
// The plan
// =========================================================================

/// The steps of every hidden set inside `query`, one list for each occurrence. The steps around
/// it, such as a list that walks `sessions_last` in its order, are left out by the plan's tree.
fn hidden_set_plans(meta: &SqliteTestMeta, query: &Recorded) -> Vec<Vec<String>> {
    let steps: Vec<(i64, i64, String)> = meta
        .read(|r| {
            r.query_map(&format!("EXPLAIN QUERY PLAN {}", query.sql), &query.params, |row| {
                Ok((row.col(0)?, row.col(1)?, row.col(3)?))
            })
        })
        .unwrap();
    let is_set = |detail: &str| matches!(detail, "CO-ROUTINE _hs" | "MATERIALIZE _hs");
    steps
        .iter()
        .filter(|(_, _, detail)| is_set(detail))
        .map(|(root, _, _)| {
            let mut inside = BTreeSet::from([*root]);
            let mut details = Vec::new();
            // A step comes after its parent.
            for (id, parent, detail) in &steps {
                if inside.contains(parent) {
                    inside.insert(*id);
                    details.push(detail.clone());
                }
            }
            details
        })
        .collect()
}

fn assert_hidden_set_uses_the_indexes(meta: &SqliteTestMeta, query: &Recorded) {
    let sql = &query.sql;
    let plans = hidden_set_plans(meta, query);
    assert_eq!(plans.len(), sql.matches("_hs(id)").count(), "every hidden set has a plan: {sql}");
    for steps in plans {
        for index in ["session_links_dream", "session_links_arena", "session_links_arena_flag"] {
            assert!(
                steps.iter().any(|s| s.split_whitespace().any(|word| word == index)),
                "{index} is not used by {steps:#?} of {sql}"
            );
        }
        for scan in steps.iter().filter(|s| s.starts_with("SCAN ")) {
            // Whatever else is scanned here is `sessions`, under whichever alias.
            let allowed = scan == "SCAN hidden_sessions"
                || scan == "SCAN h"
                || (scan.starts_with("SCAN l USING ") && scan.contains(" INDEX session_links_"));
            assert!(allowed, "{scan:?} walks a whole table in {steps:#?} of {sql}");
        }
    }
}

#[test]
fn audit_18_plan_of_the_hidden_set() {
    let meta = SqliteTestMeta::in_memory().unwrap();
    let query = Recorded { sql: HIDDEN_SESSION_IDS_SQL.to_owned(), params: vec![], rows: vec![] };
    assert_hidden_set_uses_the_indexes(&meta, &query);
}

#[tokio::test]
async fn audit_18_plan_of_the_hidden_set_inside_reads() {
    let mut h = WorkerHarness::none_auth();
    ingest_family(&mut h).await;
    let rec = RecordingMeta::new(&h.meta);

    for scope in [ReadScope::Public, ReadScope::Agent] {
        for (root, sets) in [(false, 1), (true, 2)] {
            let query = SessionListQuery { root, ..Default::default() };
            handle_list_sessions(&rec, scope, query).unwrap();
            let queries = rec.take_hidden_set_queries();
            let list = queries.iter().find(|q| q.sql.contains("NOT IN (")).expect("the list");
            assert_eq!(list.sql.matches("_hs(id)").count(), sets, "{scope:?} root={root}");
            for query in &queries {
                assert_hidden_set_uses_the_indexes(&h.meta, query);
            }
        }

        // Groups look up the parents of the hits, and `exclude` a single session.
        for (group, statements) in [(None, 1), (Some("session"), 3)] {
            let query = SearchQuery {
                q: Some("hello".into()),
                group: group.map(str::to_owned),
                exclude: group.map(|_| "q-other".to_owned()),
                ..Default::default()
            };
            handle_search(
                &h.engine_cfg, &rec, &h.objs, &h.codec, &h.clock, &h.sems, "default", scope, query,
            )
            .await
            .unwrap();
            let queries = rec.take_hidden_set_queries();
            let distinct: BTreeSet<&str> = queries.iter().map(|q| q.sql.as_str()).collect();
            assert!(distinct.len() >= statements, "{scope:?} group={group:?}: {distinct:#?}");
            for query in &queries {
                assert!(query.sql.contains("s.id NOT IN ("), "{}", query.sql);
                assert_hidden_set_uses_the_indexes(&h.meta, query);
            }
        }

        let query = StatisticsQuery { days: Some("all".into()), exclude_unpublished: true };
        handle_statistics(&rec, &h.clock, scope, query).unwrap();
        let queries = rec.take_hidden_set_queries();
        assert!(!queries.is_empty(), "{scope:?}: statistics filter by the hidden set");
        for query in &queries {
            assert_hidden_set_uses_the_indexes(&h.meta, query);
        }
    }
}

// =========================================================================
// The reads
// =========================================================================

const CWD: &str = "/w/pubproj";
const ROOT: &str = "p-plain";
/// Public: an ordinary session, a subagent of it, and an unrelated one.
const VISIBLE: &[&str] = &[ROOT, "p-child", "q-other"];
/// Private sessions and their descendants, with the nearest hidden session of each. The ids
/// descend while the row ids ascend, so that the two orders differ.
const PRIVATE: &[(&str, &str)] = &[
    ("z-flagged", "z-flagged"),
    ("y-flagged-child", "z-flagged"),
    ("x-flagged-fork", "z-flagged"),
    ("w-dream", "w-dream"),
    ("v-arena", "v-arena"),
];
/// Sessions that the owner hid, and their descendants.
const OWNER_HIDDEN: &[(&str, &str)] = &[("o-hidden", "o-hidden"), ("o-hidden-fork", "o-hidden")];
/// Children of `ROOT` for the owner; the others see only the ordinary one.
const ROOT_CHILDREN: &[&str] = &["p-child", "v-arena", "w-dream", "z-flagged"];

fn link_line(id: &str, parent: &str, agent_type: &str, flag: Option<Value>) -> String {
    let mut data = json!({ "kind": "subagent", "parentSessionId": parent, "agentType": agent_type });
    if let Some(flag) = flag {
        data["foremanArena"] = flag;
    }
    json!({
        "type": "custom",
        "id": format!("lnk-{id}"),
        "timestamp": "2026-06-01T10:00:00Z",
        "customType": "pi-extensions.session-link",
        "data": data,
    })
    .to_string()
}

/// Ingests the family above into a published project; returns the agent's `Authorization` value
/// and the project key. Every session says `hello`.
async fn ingest_family(h: &mut WorkerHarness) -> (String, String) {
    // 2026-06-01T12:00:00Z, the day of the sessions.
    h.clock.set(1_780_315_200_000);
    let (nid, tok) = h.create_node("family-dev", true, None).await;
    let project_key = local_project_key(&nid, CWD);

    h.ingest_session(&tok, ROOT, CWD, None, None, vec![]).await;
    for (id, parent, agent_type, flag) in [
        ("p-child", ROOT, "worker", None),
        ("z-flagged", ROOT, "worker", Some(json!(true))),
        ("y-flagged-child", "z-flagged", "scout", None),
    ] {
        let link = link_line(id, parent, agent_type, flag);
        h.ingest_session(&tok, id, CWD, None, None, vec![link]).await;
    }
    h.ingest_session(&tok, "x-flagged-fork", CWD, Some("z-flagged"), None, vec![]).await;
    for (id, agent_type) in [("w-dream", "memory-dream"), ("v-arena", "foreman-arena")] {
        let link = link_line(id, ROOT, agent_type, None);
        h.ingest_session(&tok, id, CWD, None, None, vec![link]).await;
    }
    h.ingest_session(&tok, "q-other", CWD, None, None, vec![]).await;
    h.ingest_session(&tok, "o-hidden", CWD, None, None, vec![]).await;
    h.ingest_session(&tok, "o-hidden-fork", CWD, Some("o-hidden"), None, vec![]).await;

    let resp = h.patch_json("/api/v1/sessions/o-hidden", vec![], json!({ "hidden": true })).await;
    assert_eq!(resp.status, 200, "hide: {}", body_str(&resp));
    let publish = json!({ "projectKey": project_key, "published": true });
    let resp = h.patch_json("/api/v1/settings/publishing", vec![], publish).await;
    assert_eq!(resp.status, 200, "publish: {}", body_str(&resp));
    (format!("Bearer {tok}"), project_key)
}

const PUBLIC: &str = "/api/public";
const AGENT: &str = "/api/node/agent";
const OWNER: &str = "/api/v1";

async fn get_ok(h: &mut WorkerHarness, prefix: &str, auth: &str, path: &str) -> Value {
    let path = format!("{prefix}{path}");
    let resp = if prefix == AGENT { h.get_auth(&path, auth).await } else { h.get(&path).await };
    assert_eq!(resp.status, 200, "{path}: {}", body_str(&resp));
    json_body(&resp)
}

async fn status(h: &mut WorkerHarness, prefix: &str, auth: &str, path: &str) -> u16 {
    let path = format!("{prefix}{path}");
    let resp = if prefix == AGENT { h.get_auth(&path, auth).await } else { h.get(&path).await };
    resp.status
}

fn family_ids() -> BTreeSet<String> {
    let hidden = PRIVATE.iter().chain(OWNER_HIDDEN).map(|(id, _)| *id);
    VISIBLE.iter().copied().chain(hidden).map(str::to_owned).collect()
}

/// Lists, sessions, trees, statistics, and trace children in all three scopes.
async fn assert_family_reads(h: &mut WorkerHarness, auth: &str) {
    for prefix in [PUBLIC, AGENT] {
        let list = get_ok(h, prefix, auth, "/sessions?limit=100").await;
        assert_eq!(ids_in(&list["items"], "id"), set_of(VISIBLE), "{prefix}: list");
        let roots = get_ok(h, prefix, auth, "/sessions?limit=100&root=true").await;
        assert_eq!(ids_in(&roots["items"], "id"), set_of(&[ROOT, "q-other"]), "{prefix}: root list");

        for (id, _) in PRIVATE.iter().chain(OWNER_HIDDEN) {
            for path in ["", "/tree", "/trace", "/turns", "/entries"] {
                let path = format!("/sessions/{id}{path}");
                assert_eq!(status(h, prefix, auth, &path).await, 404, "{prefix}{path}");
            }
        }

        let detail = get_ok(h, prefix, auth, &format!("/sessions/{ROOT}")).await;
        assert_eq!(ids_in(&detail["children"], "id"), set_of(&["p-child"]), "{prefix}: children");
        let tree = get_ok(h, prefix, auth, &format!("/sessions/{ROOT}/tree")).await;
        assert_eq!(ids_in(&tree["nodes"], "id"), set_of(&[ROOT, "p-child"]), "{prefix}: tree");
        let roots = get_ok(h, prefix, auth, "/tree").await;
        let expected = set_of(&[ROOT, "q-other"]);
        assert_eq!(ids_in(&roots["roots"], "session_id"), expected, "{prefix}: trees");
        for (id, _) in PRIVATE.iter().chain(OWNER_HIDDEN) {
            assert!(!roots.to_string().contains(id), "{prefix}: {id} in {roots}");
        }
        let trace = get_ok(h, prefix, auth, &format!("/sessions/{ROOT}/trace")).await;
        assert_eq!(ids_in(&trace["children"], "sessionId"), set_of(&["p-child"]), "{prefix}: trace");

        let stats = get_ok(h, prefix, auth, "/statistics?excludeUnpublished=true").await;
        assert_eq!(stats["totals"]["sessions"], json!(VISIBLE.len()), "{prefix}: statistics");
    }
    // Without the filter, statistics are anonymous totals; public ones do not name the project
    // of a hidden session.
    let stats = get_ok(h, PUBLIC, auth, "/statistics").await;
    assert_eq!(stats["totals"]["sessions"], json!(family_ids().len()));
    let named = stats["projects"].as_array().unwrap().iter().filter(|p| p["kind"] == "project");
    let named: Vec<i64> = named.map(|p| p["sessions"].as_i64().expect("sessions")).collect();
    assert_eq!(named, [VISIBLE.len() as i64], "public statistics: {stats}");

    let list = get_ok(h, OWNER, auth, "/sessions?limit=100").await;
    assert_eq!(ids_in(&list["items"], "id"), family_ids(), "the owner's list");
    for item in list["items"].as_array().unwrap() {
        let id = item["id"].as_str().unwrap();
        let hidden = PRIVATE.iter().chain(OWNER_HIDDEN).find(|(hid, _)| *hid == id);
        assert_eq!(item["hidden"], json!(hidden.is_some()), "the owner's list: {id}");
        assert_eq!(item["hiddenBy"].as_str(), hidden.map(|(_, by)| *by), "the owner's list: {id}");
    }
    for (id, by) in PRIVATE.iter().chain(OWNER_HIDDEN) {
        let detail = get_ok(h, OWNER, auth, &format!("/sessions/{id}")).await;
        assert_eq!(detail["hidden"], json!(true), "the owner's {id}");
        assert_eq!(detail["hiddenBy"], json!(by), "the owner's {id}");
    }
    let detail = get_ok(h, OWNER, auth, &format!("/sessions/{ROOT}")).await;
    assert_eq!(ids_in(&detail["children"], "id"), set_of(ROOT_CHILDREN), "the owner's children");
    let trace = get_ok(h, OWNER, auth, &format!("/sessions/{ROOT}/trace")).await;
    assert_eq!(ids_in(&trace["children"], "sessionId"), set_of(ROOT_CHILDREN), "the owner's trace");
    let tree = get_ok(h, OWNER, auth, &format!("/sessions/{ROOT}/tree")).await;
    let expected: BTreeSet<String> =
        set_of(&[ROOT, "p-child"]).into_iter().chain(PRIVATE.iter().map(|(id, _)| (*id).to_owned())).collect();
    assert_eq!(ids_in(&tree["nodes"], "id"), expected, "the owner's tree");
}

/// Search in all three scopes. A private session is not searchable for anyone, while a session
/// that the owner hid stays searchable for the owner.
async fn assert_family_search(h: &mut WorkerHarness, auth: &str) {
    for prefix in [PUBLIC, AGENT, OWNER] {
        let mut expected = set_of(VISIBLE);
        if prefix == OWNER {
            expected.extend(OWNER_HIDDEN.iter().map(|(id, _)| (*id).to_owned()));
        }
        let page = get_ok(h, prefix, auth, "/search?q=hello&limit=100").await;
        assert_eq!(ids_in(&page["items"], "sessionId"), expected, "{prefix}: search");

        // `exclude` drops the group of the whole tree, but only for a scope that sees the session.
        let path = "/search?q=hello&group=session&exclude=z-flagged";
        let page = get_ok(h, prefix, auth, path).await;
        let mut expected = set_of(&[ROOT, "q-other"]);
        if prefix == OWNER {
            expected = set_of(&["q-other", "o-hidden"]);
        }
        assert_eq!(ids_in(&page["items"], "sessionId"), expected, "{prefix}: groups");
        let page = page.to_string();
        for (id, _) in PRIVATE {
            assert!(!page.contains(id), "{prefix}: {id} in {page}");
        }
    }
}

#[tokio::test]
async fn audit_18_family_reads_in_all_scopes() {
    let mut h = WorkerHarness::none_auth();
    let (auth, _) = ingest_family(&mut h).await;
    assert_family_reads(&mut h, &auth).await;
}

#[tokio::test]
async fn audit_18_family_search_in_all_scopes() {
    let mut h = WorkerHarness::none_auth();
    let (auth, _) = ingest_family(&mut h).await;
    assert_family_search(&mut h, &auth).await;
}

#[tokio::test]
async fn audit_18_dream_lease_leaves_out_private_sessions() {
    let mut h = WorkerHarness::none_auth();
    let (_, project_key) = ingest_family(&mut h).await;
    let leased = leased_ids(&h.meta, &project_key);
    assert!(leased.contains(ROOT) && leased.contains("q-other"), "{leased:?}");
    for (id, _) in PRIVATE {
        assert!(!leased.contains(*id), "private {id} in a lease: {leased:?}");
    }
}

#[tokio::test]
async fn audit_18_reindex_keeps_private_sessions_private() {
    let mut h = WorkerHarness::none_auth();
    let (auth, _) = ingest_family(&mut h).await;
    let old_roots: Vec<String> = h.meta.read(|r| r.query_col(OLD_PRIVATE_ROOTS_SQL, &[])).unwrap();
    assert_eq!(old_roots, ["z-flagged", "w-dream", "v-arena"], "ordered by row id, not by id");

    let rec = RecordingMeta::new(&h.meta);
    reindex_user(&h.engine_cfg, &rec, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.prices, "default")
        .await
        .expect("reindex_user");
    // Lookups of one session have a parameter; the list of all private roots has none.
    let lists: Vec<Vec<SqlRow>> = rec
        .take()
        .into_iter()
        .filter(|q| q.params.is_empty() && q.sql.contains("'memory-dream'"))
        .map(|q| q.rows)
        .collect();
    let expected: Vec<SqlRow> = old_roots.iter().map(|id| SqlRow(vec![text(id)])).collect();
    assert_eq!(lists, [expected], "reindex lists the private roots once, ordered by row id");

    assert_family_reads(&mut h, &auth).await;
    assert_family_search(&mut h, &auth).await;
}

// =========================================================================
// Every read that carries the hidden set
// =========================================================================

/// Runs every read that filters by the hidden set or looks up private links, except search.
/// `check` runs after each one, with its name and whether it must contain the hidden set.
fn for_each_read(rec: &RecordingMeta, h: &WorkerHarness, mut check: impl FnMut(&str, bool)) {
    for scope in [ReadScope::Public, ReadScope::Agent] {
        let query = SessionListQuery { root: true, ..Default::default() };
        handle_list_sessions(rec, scope, query).unwrap();
        check(&format!("{scope:?} list"), true);
        handle_facets(rec, scope).unwrap();
        check(&format!("{scope:?} facets"), true);
        for session in [None, Some(ROOT)] {
            handle_tree(rec, scope, session).unwrap();
            check(&format!("{scope:?} tree of {session:?}"), true);
        }
        collect_trace_plan_snapshot(&h.engine_cfg, rec, &h.clock, ROOT, scope).unwrap();
        check(&format!("{scope:?} trace"), true);
        handle_get_session(rec, scope, ROOT).unwrap();
        check(&format!("{scope:?} session"), true);
        for days in [None, Some("all".to_owned())] {
            let query = StatisticsQuery { days: days.clone(), exclude_unpublished: true };
            handle_statistics(rec, &h.clock, scope, query).unwrap();
            check(&format!("{scope:?} statistics of {days:?}"), true);
            let query = UsageQuery { days: days.clone(), exclude_unpublished: true, ..Default::default() };
            handle_usage(rec, &h.clock, scope, query).unwrap();
            check(&format!("{scope:?} usage of {days:?}"), true);
        }
    }
    // Public totals include hidden sessions but do not name their projects.
    handle_statistics(rec, &h.clock, ReadScope::Public, StatisticsQuery::default()).unwrap();
    check("public totals", true);
    handle_herder_runs(rec, ReadScope::Agent, HerderListQuery::default()).unwrap();
    check("runs", true);
    handle_get_publishing(rec).unwrap();
    check("publishing", true);
    handle_get_session(rec, ReadScope::Owner, "x-flagged-fork").unwrap();
    check("the owner's session", false);
}

#[tokio::test]
async fn audit_18_plan_of_the_hidden_set_in_every_read() {
    let mut h = WorkerHarness::none_auth();
    ingest_family(&mut h).await;
    let rec = RecordingMeta::new(&h.meta);
    for_each_read(&rec, &h, |what, has_set| {
        let queries = rec.take_hidden_set_queries();
        assert!(!has_set || !queries.is_empty(), "{what} does not filter by the hidden set");
        for query in &queries {
            assert_hidden_set_uses_the_indexes(&h.meta, query);
        }
    });
}

/// A connection with the schema, for what `Meta` does not offer: limits and step counters.
fn raw_connection(prepare: impl FnOnce(&Connection)) -> Connection {
    let schema: Vec<String> = SqliteTestMeta::in_memory()
        .unwrap()
        .read(|r| {
            r.query_col(
                "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
                 ORDER BY rowid",
                &[],
            )
        })
        .unwrap();
    let conn = Connection::open_in_memory().unwrap();
    prepare(&conn);
    for sql in schema {
        conn.execute_batch(&sql).unwrap_or_else(|e| panic!("{e}: {sql}"));
    }
    conn
}

fn bound(params: &[SqlVal]) -> Vec<SqliteValue> {
    let value = |p: &SqlVal| match p {
        SqlVal::Null => SqliteValue::Null,
        SqlVal::Int(i) => SqliteValue::Integer(*i),
        SqlVal::Real(f) => SqliteValue::Real(*f),
        SqlVal::Text(s) => SqliteValue::Text(s.clone()),
        SqlVal::Blob(b) => SqliteValue::Blob(b.clone()),
    };
    params.iter().map(value).collect()
}

/// Runs a statement to its end; returns its number of rows, full-scan steps, and VM steps.
fn run_steps(conn: &Connection, sql: &str, params: &[SqlVal]) -> rusqlite::Result<(usize, i32, i32)> {
    let mut stmt = conn.prepare(sql)?;
    let mut rows = stmt.query(rusqlite::params_from_iter(bound(params)))?;
    let mut count = 0;
    while rows.next()?.is_some() {
        count += 1;
    }
    drop(rows);
    let (scan, vm) = (StatementStatus::FullscanStep, StatementStatus::VmStep);
    Ok((count, stmt.get_status(scan), stmt.get_status(vm)))
}

/// The limits that workerd sets on the SQLite of a Durable Object (`SQLITE_POLICY_LIMITS`). The
/// hidden set has as many `UNION` terms as `SQLITE_LIMIT_COMPOUND_SELECT` allows.
fn set_durable_object_limits(conn: &Connection) {
    for (id, limit) in [
        (ffi::SQLITE_LIMIT_SQL_LENGTH, 100_000),
        (ffi::SQLITE_LIMIT_COLUMN, 100),
        (ffi::SQLITE_LIMIT_EXPR_DEPTH, 100),
        (ffi::SQLITE_LIMIT_COMPOUND_SELECT, 5),
        (ffi::SQLITE_LIMIT_VDBE_OP, 250_000),
        (ffi::SQLITE_LIMIT_FUNCTION_ARG, 127),
        (ffi::SQLITE_LIMIT_LIKE_PATTERN_LENGTH, 50),
        (ffi::SQLITE_LIMIT_VARIABLE_NUMBER, 100),
    ] {
        // SAFETY: the handle belongs to the open connection `conn`.
        unsafe { ffi::sqlite3_limit(conn.handle(), id, limit) };
    }
}

#[tokio::test]
async fn audit_18_statements_fit_the_limits_of_durable_objects() {
    let mut h = WorkerHarness::none_auth();
    let (_, project_key) = ingest_family(&mut h).await;
    let rec = RecordingMeta::new(&h.meta);
    for_each_read(&rec, &h, |_, _| {});
    for scope in [ReadScope::Public, ReadScope::Agent, ReadScope::Owner] {
        let query = SearchQuery {
            q: Some("hello".into()),
            group: Some("session".into()),
            exclude: Some("q-other".into()),
            ..Default::default()
        };
        handle_search(
            &h.engine_cfg, &rec, &h.objs, &h.codec, &h.clock, &h.sems, "default", scope, query,
        )
        .await
        .unwrap();
    }
    leased_ids(&rec, &project_key);
    rec.read(|r| {
        for id in ["y-flagged-child", ROOT] {
            catalog::is_session_hidden(r, id)?;
            catalog::is_session_unsearchable_by_id(r, id)?;
            catalog::is_session_dream_by_id(r, id)?;
            catalog::is_session_arena_by_id(r, id)?;
        }
        catalog::is_session_unsearchable(r, 1)?;
        catalog::is_session_dream(r, 1)
    })
    .unwrap();
    reindex_user(&h.engine_cfg, &rec, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.prices, "default")
        .await
        .expect("reindex_user");

    // The limits come first, so that they hold for the schema and its index too.
    let conn = raw_connection(set_durable_object_limits);
    let queries: Vec<Recorded> =
        rec.take().into_iter().filter(|q| q.sql.contains("session_links")).collect();
    for part in ["_hs(id)", "anc(id)", "ORDER BY sid ASC"] {
        assert!(queries.iter().any(|q| q.sql.contains(part)), "no statement with {part}");
    }
    for Recorded { sql, params, .. } in &queries {
        run_steps(&conn, sql, params).unwrap_or_else(|e| panic!("{e}: {sql}"));
    }
}

// =========================================================================
// The cost
// =========================================================================

/// A fixed family of private sessions among `ordinary` other sessions, each with a link.
fn cost_connection(ordinary: i64) -> Connection {
    let mut conn = raw_connection(|_| {});
    let tx = conn.transaction().unwrap();
    {
        let mut session = tx
            .prepare(
                "INSERT INTO sessions (sid, id, node_id, kind, last_at, parent_session_id)
                 VALUES (?1, ?2, 'n1', 'agent', ?1, ?3)",
            )
            .unwrap();
        let mut link = tx
            .prepare("INSERT INTO session_links (sid, source, agent_type, data) VALUES (?1, 'entry', ?2, ?3)")
            .unwrap();
        for (sid, id, parent, agent_type, data) in [
            (1, "dream", None, Some("memory-dream"), None),
            (2, "arena", None, Some("foreman-arena"), Some("not json")),
            (3, "flagged", None, Some("worker"), Some(r#"{"foremanArena":true}"#)),
            (4, "child", Some("flagged"), Some("worker"), Some("{}")),
            (5, "grandchild", Some("child"), None, None),
            (6, "plain", None, Some("worker"), Some("not json")),
            (7, "plain-child", Some("plain"), Some("worker"), Some("{}")),
        ] {
            session.execute((sid, id, parent)).unwrap();
            link.execute((sid, agent_type, data)).unwrap();
        }
        for i in 0..ordinary {
            let sid = 100 + i;
            let parent = (i % 3 != 0).then(|| format!("o{}", sid - 1));
            let data = if i % 2 == 0 { r#"{"foremanArena":false}"# } else { "not json" };
            session.execute((sid, format!("o{sid}"), parent)).unwrap();
            link.execute((sid, "worker", data)).unwrap();
        }
        tx.execute("INSERT INTO hidden_sessions (id, hidden_at) VALUES ('plain-child', 1)", [])
            .unwrap();
    }
    tx.commit().unwrap();
    conn
}

#[test]
fn audit_18_cost_does_not_grow_with_ordinary_sessions() {
    let (small, large) = (cost_connection(50), cost_connection(5_000));
    let steps = |conn: &Connection, sql: &str, params: &[SqlVal]| {
        run_steps(conn, sql, params).unwrap_or_else(|e| panic!("{e}: {sql}"))
    };
    let old = steps(&large, OLD_HIDDEN_SESSION_IDS_SQL, &[]);
    assert!(old.0 == 6 && old.1 > 5_000, "the old statement walked the table: {old:?}");
    let set = steps(&large, HIDDEN_SESSION_IDS_SQL, &[]);
    assert_eq!(set.0, 6, "hidden ids");
    assert_eq!(set, steps(&small, HIDDEN_SESSION_IDS_SQL, &[]), "rows, scan steps, and VM steps");

    // The lookups that start from one session.
    let meta = SqliteTestMeta::in_memory().unwrap();
    meta.tx(|tx| {
        insert_session(tx, 6, "plain", None, "")?;
        insert_session(tx, 7, "plain-child", Some("plain"), "")?;
        hide(tx, "plain")
    })
    .unwrap();
    let rec = RecordingMeta::new(&meta);
    rec.read(|r| {
        catalog::is_session_hidden(r, "plain")?;
        catalog::is_session_unsearchable(r, 7)?;
        catalog::is_session_unsearchable_by_id(r, "plain-child")?;
        catalog::is_session_dream(r, 7)?;
        catalog::is_session_dream_by_id(r, "plain-child")?;
        catalog::is_session_arena_by_id(r, "plain-child")
    })
    .unwrap();
    // `hiddenBy` of the owner's detail.
    let detail = handle_get_session(&rec, ReadScope::Owner, "plain-child").unwrap();
    assert_eq!(serde_json::to_value(detail).unwrap()["hiddenBy"], json!("plain"));
    let lookups: Vec<Recorded> = rec
        .take()
        .into_iter()
        .filter(|q| q.sql.contains("l.agent_type = ") && !q.sql.contains("_hs(id)"))
        .collect();
    assert!(lookups.len() >= 7, "{} lookups", lookups.len());
    for Recorded { sql, params, .. } in &lookups {
        assert_eq!(steps(&large, sql, params), steps(&small, sql, params), "steps of {sql}");
    }
}

// =========================================================================
// Changes, large families, and odd link data
// =========================================================================

fn link_row(sid: i64, agent_type: Option<&str>, data: Option<&str>) -> SessionLinkRow {
    SessionLinkRow {
        sid,
        source: "entry".to_owned(),
        seq: None,
        kind: None,
        parent_session_id: None,
        parent_session_file: None,
        parent_tool_call_id: None,
        agent_id: None,
        parent_agent_id: None,
        workflow_id: None,
        agent_type: agent_type.map(str::to_owned),
        description: None,
        herder_run_id: None,
        herder_step_key: None,
        herder_step_id: None,
        herder_role: None,
        herder_attempt: None,
        herder_launch: None,
        data: data.map(str::to_owned),
    }
}

#[test]
fn audit_18_set_follows_every_change() {
    let mut rng = Rng(0x18_c4a6);
    let mut changes = 0;
    for case in 0..40 {
        let db = generate_db(&mut rng, "");
        let ids: Vec<&String> = db.ids.iter().collect();
        db.meta
            .tx(|tx| {
                let mut before = id_set(tx, HIDDEN_SESSION_IDS_SQL)?;
                for step in 0..40 {
                    let link_sid = 1 + rng.below(db.max_sid as usize) as i64;
                    let sid = SqlVal::Int(link_sid);
                    let (agent_type, data) = (*rng.pick(AGENT_TYPES), rng.pick(LINK_DATA).0);
                    let id = rng.pick(&ids).as_str();
                    match rng.below(8) {
                        0 | 1 => catalog::upsert_session_link(tx, &link_row(link_sid, agent_type, data))?,
                        2 => {
                            let sql = "UPDATE session_links SET data = ?2 WHERE sid = ?1";
                            tx.execute(sql, &[sid, opt_text(data)])?;
                        }
                        3 => {
                            let sql = "UPDATE session_links SET agent_type = ?2 WHERE sid = ?1";
                            tx.execute(sql, &[sid, opt_text(agent_type)])?;
                        }
                        4 => {
                            tx.execute("DELETE FROM session_links WHERE sid = ?1", &[sid])?;
                        }
                        5 => {
                            let sql = "UPDATE sessions SET parent_session_id = ?2 WHERE sid = ?1";
                            tx.execute(sql, &[sid, text(id)])?;
                        }
                        6 => hide(tx, id)?,
                        _ => {
                            tx.execute("DELETE FROM hidden_sessions WHERE id = ?1", &[text(id)])?;
                        }
                    }
                    let set = id_set(tx, HIDDEN_SESSION_IDS_SQL)?;
                    assert_eq!(set, id_set(tx, OLD_HIDDEN_SESSION_IDS_SQL)?, "case {case}, step {step}");
                    for id in &db.ids {
                        assert_eq!(
                            catalog::is_session_hidden(tx, id)?,
                            set.contains(id),
                            "case {case}, step {step}: {id}"
                        );
                    }
                    changes += usize::from(set != before);
                    before = set;
                }
                let check: Option<String> = tx.query_scalar("PRAGMA integrity_check", &[])?;
                assert_eq!(check.as_deref(), Some("ok"), "case {case}: the indexes match the table");
                Ok(())
            })
            .unwrap();
    }
    assert!(changes >= 200, "only {changes} steps changed the set");
}

#[test]
fn audit_18_large_families() {
    const CHAIN: i64 = 2_000;
    let meta = SqliteTestMeta::in_memory().unwrap();
    let project_key = local_project_key("n1", "/w/large");
    let mut visible = BTreeSet::new();
    meta.tx(|tx| {
        // A chain below a flagged session, whose last session is the parent of the first.
        for i in 0..CHAIN {
            let parent = format!("chain{}", (i + CHAIN - 1) % CHAIN);
            insert_session(tx, 1 + i, &format!("chain{i}"), Some(&parent), &project_key)?;
        }
        insert_link(tx, CHAIN / 2, Some("worker"), Some(r#"{"foremanArena":true}"#))?;
        // Many private roots, each with a fork, among ordinary sessions.
        for i in 0..1_000 {
            let sid = 10_000 + 3 * i;
            let (root, plain) = (format!("root{i}"), format!("plain{i}"));
            insert_session(tx, sid, &root, None, &project_key)?;
            insert_session(tx, sid + 1, &format!("fork{i}"), Some(&root), &project_key)?;
            insert_session(tx, sid + 2, &plain, None, &project_key)?;
            let agent_type = AGENT_TYPES[i as usize % 2];
            insert_link(tx, sid, agent_type, Some("not json"))?;
            insert_link(tx, sid + 2, Some("worker"), Some("not json"))?;
            visible.insert(plain);
        }
        Ok(())
    })
    .unwrap();

    meta.read(|r| {
        let hidden = id_set(r, HIDDEN_SESSION_IDS_SQL)?;
        assert_eq!(hidden.len() as i64, CHAIN + 2_000);
        assert!(hidden == id_set(r, OLD_HIDDEN_SESSION_IDS_SQL)?, "the same set as before");
        assert!(hidden.is_disjoint(&visible));
        for id in ["chain0", "chain1999", "root0", "fork999"] {
            assert!(catalog::is_session_hidden(r, id)?, "{id}");
            assert!(catalog::is_session_unsearchable_by_id(r, id)?, "{id}");
        }
        assert!(searchable_ids(r)? == visible, "the search filter");
        Ok(())
    })
    .unwrap();

    let (mut listed, mut cursor) = (BTreeSet::new(), None);
    loop {
        let query = SessionListQuery { limit: Some(500), cursor, ..Default::default() };
        let page = handle_list_sessions(&meta, ReadScope::Agent, query).unwrap();
        listed.extend(page.items.into_iter().map(|s| s.id));
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert!(listed == visible, "{} of {} sessions listed", listed.len(), visible.len());
}

/// Every link must be accepted by the table with its index, and be judged as before. `Some` says
/// what the definition demands; `None` leaves it to the old statement.
#[test]
fn audit_18_odd_link_data() {
    let flag = r#""foremanArena":true"#;
    let nested = |depth: usize| format!("{{{flag},\"deep\":{}{}}}", "[".repeat(depth), "]".repeat(depth));
    let pad = "x".repeat(2 * 1024 * 1024);
    let odd: Vec<(String, Option<bool>)> = vec![
        (format!("{{\"pad\":\"{pad}\",{flag}}}"), Some(true)),
        (format!("{{\"pad\":\"{pad}\",{flag}"), Some(false)),
        (nested(500), Some(true)),
        (nested(5_000), None),
        ("[".repeat(100_000), Some(false)),
        (format!(" \n\t{{ {flag} }} \r\n"), Some(true)),
        (r#"{"foremanArena":1e0}"#.into(), Some(true)),
        (r#"{"foremanArena":10e-1}"#.into(), Some(true)),
        (r#"{"foremanArena":1.0000000000000000000001}"#.into(), None),
        (r#"{"foremanArena":-1}"#.into(), Some(false)),
        (r#"{"foremanArena":1e999}"#.into(), Some(false)),
        (r#"{"foremanArena":99999999999999999999999}"#.into(), Some(false)),
        (r#"{"foremanArena":{"foremanArena":true}}"#.into(), Some(false)),
        (r#"{"foremanarena":true}"#.into(), Some(false)),
        (r#"{"foreman\u0041rena":true}"#.into(), None),
        (r#"{"foremanArena":false,"foremanArena":true}"#.into(), None),
        (r#"{"foremanArena":true,"foremanArena":false}"#.into(), None),
        // Accepted by `json_extract`, but not valid JSON.
        (format!("{{{flag},}}"), Some(false)),
        ("{'foremanArena':true}".into(), Some(false)),
        (format!("/* c */{{{flag}}}"), Some(false)),
        (r#"{"foremanArena":+1}"#.into(), Some(false)),
        (r#"{"foremanArena":0x1}"#.into(), Some(false)),
        (format!("{{{flag}}}x"), Some(false)),
        (format!("{{{flag}}}{{{flag}}}"), Some(false)),
        (format!("{{{flag}}}\0"), None),
        (format!("\u{feff}{{{flag}}}"), None),
        ("\0".into(), None),
        ("null".into(), Some(false)),
    ];
    let project_key = local_project_key("n1", "/w/odd");
    for (i, (data, private)) in odd.iter().enumerate() {
        let shown: String = data.chars().take(60).collect();
        let meta = SqliteTestMeta::in_memory().unwrap();
        meta.tx(|tx| {
            insert_session(tx, 1, "root", None, &project_key)?;
            insert_session(tx, 2, "child", Some("root"), &project_key)?;
            insert_session(tx, 3, "other", None, &project_key)?;
            catalog::upsert_session_link(tx, &link_row(1, Some("worker"), Some(data)))
        })
        .unwrap_or_else(|e| panic!("{shown:?} is not accepted: {e:#}"));
        let ids = set_of(&["root", "child", "other"]);
        let db = GeneratedDb { meta, ids: ids.clone(), session_ids: ids, max_sid: 3 };
        let hidden = assert_same_as_before(&db, &project_key, 2_000 + i);
        if let Some(private) = private {
            let expected = if *private { set_of(&["root", "child"]) } else { BTreeSet::new() };
            assert_eq!(hidden, expected, "{shown:?}");
        }
    }
}

// =========================================================================
// The statements of a dream lease
// =========================================================================

#[test]
fn audit_18_every_lease_statement_leaves_out_private_sessions() {
    const URL: &str = "https://example.com/team/repo";
    let local_key = local_project_key("n1", "/w/lease");
    let repo_key = format!("repo:{URL}");
    let with_git = format!("{URL}.git");
    // The scope, and the project key and repositories of its sessions. A repository scope also
    // finds sessions without a project key, by one spelling of the repository or by several.
    let scopes: [(&str, Option<&str>, &[&str]); 4] = [
        (&local_key, Some(&local_key), &[]),
        (&repo_key, Some(&repo_key), &[]),
        (&repo_key, None, &[URL]),
        (&repo_key, None, &[URL, &with_git]),
    ];
    let mut statements = BTreeSet::new();
    for (scope_key, project_key, repositories) in scopes {
        let meta = SqliteTestMeta::in_memory().unwrap();
        let sessions = [
            ("plain", None, None),
            ("plain-fork", Some("plain"), None),
            ("dream", None, Some((Some("memory-dream"), None))),
            ("arena", None, Some((Some("foreman-arena"), Some("not json")))),
            ("flagged", Some("plain"), Some((Some("worker"), Some(r#"{"foremanArena":true}"#)))),
            ("flagged-fork", Some("flagged"), None),
            ("cycle-a", Some("cycle-b"), Some((None, Some(r#"{"foremanArena":1}"#)))),
            ("cycle-b", Some("cycle-a"), None),
            ("malformed", None, Some((Some("worker"), Some("not json")))),
        ];
        meta.tx(|tx| {
            for (i, (id, parent, link)) in sessions.into_iter().enumerate() {
                let sid = i as i64 + 1;
                insert_session(tx, sid, id, parent, "")?;
                let repository = (!repositories.is_empty()).then(|| repositories[i % repositories.len()]);
                tx.execute(
                    "UPDATE sessions SET project_key = ?2, repository = ?3 WHERE sid = ?1",
                    &[SqlVal::Int(sid), opt_text(project_key), opt_text(repository)],
                )?;
                if let Some((agent_type, data)) = link {
                    insert_link(tx, sid, agent_type, data)?;
                }
            }
            Ok(())
        })
        .unwrap();
        let rec = RecordingMeta::new(&meta);
        let leased = leased_ids(&rec, scope_key);
        let what = format!("{scope_key} with {repositories:?}");
        assert_eq!(leased, set_of(&["plain", "plain-fork", "malformed"]), "{what}");
        let excluded = meta.read(|r| id_set(r, OLD_LEASE_EXCLUDED_SQL)).unwrap();
        assert_eq!(leased.union(&excluded).count(), sessions.len(), "{what}: the same set as before");
        let is_lease = |sql: &String| sql.contains("_hs(id)") && sql.contains("s.entry_count");
        statements.extend(rec.take().into_iter().map(|q| q.sql).filter(is_lease));
    }
    assert_eq!(statements.len(), 3, "by project key, by one repository, and by several");
}

// =========================================================================
// A database of an earlier build
// =========================================================================

#[test]
fn audit_18_existing_database_gets_the_index() {
    let meta = SqliteTestMeta::in_memory().unwrap();
    let project_key = local_project_key("n1", "/w/earlier");
    let has_index = |r: &dyn MetaRead| {
        r.exists(
            "SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'session_links'
               AND name = 'session_links_arena_flag'",
            &[],
        )
    };
    let malformed = ["not json", "", r#"{"foremanArena":true"#, "{foremanArena:true}"];
    meta.tx(|tx| {
        tx.execute_batch("DROP INDEX IF EXISTS session_links_arena_flag")?;
        for (i, data) in malformed.iter().enumerate() {
            let sid = i as i64 + 1;
            insert_session(tx, sid, &format!("malformed-{i}"), None, &project_key)?;
            insert_link(tx, sid, Some("worker"), Some(data))?;
        }
        insert_session(tx, 10, "flagged", None, &project_key)?;
        insert_link(tx, 10, Some("worker"), Some(r#"{"foremanArena":true}"#))?;
        insert_session(tx, 11, "flagged-child", Some("flagged"), &project_key)?;
        insert_session(tx, 12, "malformed-dream", None, &project_key)?;
        insert_link(tx, 12, Some("memory-dream"), Some("not json"))?;
        assert!(!has_index(tx)?);
        Ok(())
    })
    .unwrap();

    meta.tx(|tx| catalog::init_schema(tx)).unwrap();
    let expected = set_of(&["flagged", "flagged-child", "malformed-dream"]);
    meta.read(|r| {
        assert!(has_index(r)?, "opening the database creates the index");
        assert_eq!(id_set(r, HIDDEN_SESSION_IDS_SQL)?, expected);
        assert_eq!(id_set(r, OLD_HIDDEN_SESSION_IDS_SQL)?, expected);
        Ok(())
    })
    .unwrap();

    // The index does not reject malformed data, and follows changes of a link.
    meta.tx(|tx| {
        insert_session(tx, 20, "later", None, &project_key)?;
        insert_link(tx, 20, None, Some("{still not json"))?;
        assert_eq!(id_set(tx, HIDDEN_SESSION_IDS_SQL)?, expected);
        let set_data = "UPDATE session_links SET data = ?2 WHERE sid = ?1";
        tx.execute(set_data, &[SqlVal::Int(20), text(r#"{"foremanArena":1}"#)])?;
        assert!(id_set(tx, HIDDEN_SESSION_IDS_SQL)?.contains("later"));
        tx.execute(set_data, &[SqlVal::Int(20), text("not json again")])?;
        assert_eq!(id_set(tx, HIDDEN_SESSION_IDS_SQL)?, expected);
        Ok(())
    })
    .unwrap();
}
