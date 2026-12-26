use std::collections::HashMap;
use std::net::IpAddr;

use pika_core::catalog::{
    self, RL_VISITOR_PREFIX, RL_VISITOR_TOTAL, VISITOR_LIMIT_WINDOW_MS, VisitorDay,
    check_rate_limit, record_rate_limit_hit,
};
use pika_core::sql_params;
use pika_core::traits::{Clock, IdGen, Meta, MetaRead, MetaReadExt, MetaTx, SqlVal};
use pika_core::util::{hmac_sha256, parse_iso_ms, valid_project};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::random_bytes;
use crate::client_addr::limiter_key;

use super::{DAY_MS, ReadError, bad_read, date_iso_day, is_session_hidden_tx, load_published_projects_tx};

const CLIENT_VIEWS_PER_MINUTE: i64 = 60;
const TOTAL_VIEWS_PER_MINUTE: i64 = 6_000;
/// Rows of a day other than the overflow bucket, which has the last of the 20,000 slots.
const MAX_DAY_GROUPS: i64 = 19_999;

fn normalize_visitor_country(raw: &str) -> Option<&str> {
    let s = raw.trim();
    (s.len() == 2
        && s.bytes().all(|b| b.is_ascii_uppercase())
        && s != "XX"
        && s != "T1"
        && s != "ZZ")
        .then_some(s)
}

pub fn handle_visitor_origins<M: Meta>(meta: &M, clock: &dyn Clock) -> Result<Value, ReadError> {
    let today = date_iso_day(clock.now_ms());
    let today_midnight_ms = parse_iso_ms(&format!("{today}T00:00:00Z")).unwrap_or(0);
    let days_window: Vec<String> = (0..30_i64)
        .rev()
        .map(|offset| date_iso_day(today_midnight_ms - offset * DAY_MS))
        .collect();
    let first_day = days_window.first().cloned().unwrap_or_else(|| today.clone());

    meta.read(|tx| {
        let day_rows = tx.query(
            "SELECT day, COALESCE(SUM(views), 0), COUNT(DISTINCT NULLIF(visitor, x'')) \
             FROM visitor_views \
             WHERE day BETWEEN ?1 AND ?2 \
             GROUP BY day",
            &[SqlVal::Text(first_day.clone()), SqlVal::Text(today.clone())],
        )?;
        let mut by_day: HashMap<String, (i64, i64)> = HashMap::new();
        for r in day_rows {
            by_day.insert(r.get_str(0)?.to_owned(), (r.get_i64(1)?, r.get_i64(2)?));
        }

        let mut daily = Vec::with_capacity(days_window.len());
        let mut views: i64 = 0;
        let mut daily_visitors: i64 = 0;
        for date in days_window {
            let (day_views, day_visitors) = by_day.get(&date).copied().unwrap_or((0, 0));
            views += day_views;
            daily_visitors += day_visitors;
            daily.push(json!({
                "date": date,
                "views": day_views,
                "dailyVisitors": day_visitors,
            }));
        }

        let country_rows = tx.query(
            "SELECT norm_country, COALESCE(SUM(views), 0), COALESCE(SUM(visitors), 0) \
             FROM ( \
                 SELECT CASE \
                     WHEN LENGTH(country) = 2 AND country GLOB '[A-Z][A-Z]' AND country NOT IN ('XX', 'T1', 'ZZ') THEN country \
                     ELSE '' \
                 END AS norm_country, \
                 day, \
                 SUM(views) AS views, \
                 COUNT(DISTINCT NULLIF(visitor, x'')) AS visitors \
                 FROM visitor_views \
                 WHERE day BETWEEN ?1 AND ?2 \
                 GROUP BY norm_country, day \
             ) \
             GROUP BY norm_country \
             ORDER BY SUM(views) DESC, norm_country ASC",
            &[SqlVal::Text(first_day.clone()), SqlVal::Text(today.clone())],
        )?;
        let countries: Vec<Value> = country_rows
            .into_iter()
            .map(|r| {
                let raw_country = r.get_str(0).unwrap_or("");
                let country_val = normalize_visitor_country(raw_country)
                    .map(|c| json!(c))
                    .unwrap_or(Value::Null);
                json!({
                    "country": country_val,
                    "views": r.get_i64(1).unwrap_or(0),
                    "dailyVisitors": r.get_i64(2).unwrap_or(0),
                })
            })
            .collect();

        let project_rows = tx.query(
            "SELECT project, COALESCE(SUM(views), 0), COALESCE(SUM(visitors), 0) \
             FROM ( \
                 SELECT project, day, SUM(views) AS views, COUNT(DISTINCT NULLIF(visitor, x'')) AS visitors \
                 FROM visitor_views \
                 WHERE project <> '' AND day BETWEEN ?1 AND ?2 \
                 GROUP BY project, day \
             ) \
             GROUP BY project \
             ORDER BY SUM(views) DESC, project ASC",
            &[SqlVal::Text(first_day), SqlVal::Text(today)],
        )?;
        let projects: Vec<Value> = project_rows
            .into_iter()
            .map(|r| {
                json!({
                    "project": r.get_str(0).unwrap_or(""),
                    "views": r.get_i64(1).unwrap_or(0),
                    "dailyVisitors": r.get_i64(2).unwrap_or(0),
                })
            })
            .collect();

        Ok(json!({
            "mode": "cloudflare",
            "days": 30,
            "views": views,
            "dailyVisitors": daily_visitors,
            "daily": daily,
            "countries": countries,
            "projects": projects,
        }))
    })
    .map_err(ReadError::from_err)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "page", deny_unknown_fields)]
pub enum VisitorViewRequest {
    #[serde(rename = "gallery")]
    Gallery { project: Option<String> },
    #[serde(rename = "session")]
    Session {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
}

impl VisitorViewRequest {
    pub fn validate(&self) -> Result<(), ReadError> {
        let valid = match self {
            Self::Gallery { project } => project.as_ref().is_none_or(|p| valid_project(p)),
            Self::Session { session_id } => {
                !session_id.is_empty()
                    && session_id.len() <= 1024
                    && !session_id.chars().any(char::is_control)
            }
        };
        if valid { Ok(()) } else { Err(bad_read("invalid_body")) }
    }
}

/// A new key for `day`. The day can have rows already, from a build that did not count them.
fn start_visitor_day(
    r: &dyn MetaRead,
    id_gen: &dyn IdGen,
    day: String,
) -> anyhow::Result<VisitorDay> {
    let mut key = [0u8; 32];
    random_bytes(id_gen, &mut key);
    let groups = r.query_count(
        "SELECT COUNT(*) FROM visitor_views \
         WHERE day = ?1 AND (country <> '' OR project <> '' OR visitor <> x'')",
        sql_params!(&day),
    )?;
    Ok(VisitorDay { day, key, groups })
}

/// The counter a client's views are limited by. The text before the limiter key keeps its digest
/// different from the visitor digest, so that a counter does not name the visitor's rows.
fn client_counter(today: &VisitorDay, addr: Option<IpAddr>) -> String {
    match addr {
        Some(addr) => {
            let message = format!("limit:{}", limiter_key(addr));
            let digest = hex::encode(hmac_sha256(&today.key, message.as_bytes()));
            format!("{RL_VISITOR_PREFIX}client:{digest}")
        }
        None => format!("{RL_VISITOR_PREFIX}unknown"),
    }
}

/// Adds a view to its group, or to the overflow bucket when the group is new and the day is full.
/// `visitor` is `None` without a known address.
fn add_view(
    tx: &mut dyn MetaTx,
    today: &mut VisitorDay,
    country: &str,
    project: &str,
    visitor: Option<[u8; 32]>,
) -> anyhow::Result<()> {
    let is_bucket = country.is_empty() && project.is_empty() && visitor.is_none();
    let group = sql_params!(&today.day, country, project, visitor.map(|v| v.to_vec()));
    let counted = tx.execute(
        "UPDATE visitor_views SET views = views + 1 \
         WHERE day = ?1 AND country = ?2 AND project = ?3 AND visitor = COALESCE(?4, x'')",
        group,
    )?;
    if counted > 0 {
        return Ok(());
    }
    if is_bucket || today.groups >= MAX_DAY_GROUPS {
        tx.execute(
            "INSERT INTO visitor_views (day, country, project, visitor, views) \
             VALUES (?1, '', '', x'', 1) \
             ON CONFLICT(day, country, project, visitor) DO UPDATE SET views = views + 1",
            sql_params!(&today.day),
        )?;
        return Ok(());
    }
    tx.execute(
        "INSERT INTO visitor_views (day, country, project, visitor, views) \
         VALUES (?1, ?2, ?3, COALESCE(?4, x''), 1)",
        group,
    )?;
    today.groups += 1;
    catalog::set_visitor_day(tx, today)
}

/// Records one valid view and returns when maintenance has to run to delete visitor data on time.
/// Only the first view of a window of the total names a time, so two that do are at least
/// [`VISITOR_LIMIT_WINDOW_MS`] apart. A view over a limit is refused with 429 and writes nothing.
pub fn handle_record_visitor_view<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    country_hdr: Option<&str>,
    client_ip: Option<IpAddr>,
    req: VisitorViewRequest,
) -> Result<Option<i64>, ReadError> {
    let country: String = country_hdr
        .and_then(normalize_visitor_country)
        .unwrap_or("")
        .to_owned();

    // The inner error is how long the view is refused for, in ms.
    let recorded = meta.tx(|tx| {
        // Read inside the transaction: views commit in the order of their days, so none brings back
        // a day that has already been replaced.
        let now = clock.now_ms();
        let day = date_iso_day(now);
        let stored = catalog::get_visitor_day(tx)?.filter(|d| d.day == day);
        let is_new_day = stored.is_none();
        let mut today = match stored {
            Some(today) => today,
            None => start_visitor_day(tx, id_gen, day)?,
        };

        // The client comes first, so that a refused client takes nothing from the total.
        let client = client_counter(&today, client_ip);
        for (key, max) in [
            (client.as_str(), CLIENT_VIEWS_PER_MINUTE),
            (RL_VISITOR_TOTAL, TOTAL_VIEWS_PER_MINUTE),
        ] {
            if let Some(ms) = check_rate_limit(tx, key, now, VISITOR_LIMIT_WINDOW_MS, max)? {
                return Ok(Err(ms));
            }
        }
        if is_new_day {
            catalog::set_visitor_day(tx, &today)?;
        }
        record_rate_limit_hit(tx, &client, now, VISITOR_LIMIT_WINDOW_MS)?;
        let total = record_rate_limit_hit(tx, RL_VISITOR_TOTAL, now, VISITOR_LIMIT_WINDOW_MS)?;
        let begins_window = total.count == 1;
        if begins_window {
            // Once per window of the total, so at most two windows' worth of counters exist.
            catalog::prune_visitor_counters(tx, now)?;
        }

        let published = load_published_projects_tx(tx)?;
        let project = match &req {
            VisitorViewRequest::Gallery { project: None } => Some(String::new()),
            VisitorViewRequest::Gallery { project: Some(p) } => {
                if published.contains(p) {
                    Some(p.clone())
                } else {
                    // Check if any canonical published project_key uses display name `p`.
                    let mut matched = false;
                    for row in tx.query(
                        "SELECT DISTINCT project_key FROM sessions WHERE project = ?1 AND project_key IS NOT NULL",
                        &[SqlVal::Text(p.clone())],
                    )? {
                        if published.contains(row.get_str(0)?) {
                            matched = true;
                            break;
                        }
                    }
                    matched.then(|| p.clone())
                }
            }
            VisitorViewRequest::Session { session_id } => tx
                .query_opt(
                    "SELECT sid, project, project_key FROM sessions WHERE id = ?1",
                    &[SqlVal::Text(session_id.clone())],
                )?
                .and_then(|r| {
                    let sid = r.get_i64(0).ok()?;
                    let proj = r.get_opt_str(1).ok().flatten().map(str::to_owned);
                    let pkey = r.get_opt_str(2).ok().flatten().map(str::to_owned);
                    let hidden = is_session_hidden_tx(tx, sid, session_id).ok()?;
                    (!hidden && catalog::is_session_published(&published, pkey.as_deref()))
                        .then(|| proj.or(pkey).unwrap_or_default())
                }),
        };
        if let Some(project) = project {
            let visitor = client_ip.map(|ip| hmac_sha256(&today.key, ip.to_string().as_bytes()));
            add_view(tx, &mut today, &country, &project, visitor)?;
        }
        if !begins_window {
            return Ok(Ok(None));
        }
        // After the writes, and also for a view that counts for no project: its day has a key.
        Ok(Ok(catalog::next_visitor_expiry_ms(tx)?.map(|at| at.max(now))))
    })
    .map_err(ReadError::from_err)?;
    recorded.map_err(|ms| ReadError {
        retry_after_secs: Some(ms.max(1).unsigned_abs().div_ceil(1_000)),
        ..ReadError::new(429, "rate_limited")
    })
}
