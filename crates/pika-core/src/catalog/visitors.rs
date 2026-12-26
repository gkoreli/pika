//! State of visitor analytics beside `visitor_views`: the current day's key, the limiter counters,
//! and the retention of all three.

use anyhow::{Result, bail};

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx};
use crate::util::{format_iso_ms, parse_iso_ms};

use super::nodes::{get_rate_limit, prune_rate_limits_with_prefix};
use super::schema::{delete_setting, get_blob_setting, set_blob_setting};

/// `day` (10 bytes, `YYYY-MM-DD`), `key` (32 bytes), and `groups` (8 bytes, big-endian).
const SETTING_VISITOR_DAY: &str = "visitor_day";
const DAY_LEN: usize = 10;
const KEY_LEN: usize = 32;

const DAY_MS: i64 = 86_400_000;
/// UTC dates that visitor analytics shows and keeps, today included.
const VISITOR_RETENTION_DAYS: i64 = 30;

/// Prefix of the visitor limiter's keys in `rate_limits`.
pub const RL_VISITOR_PREFIX: &str = "visitor:";
/// The counter of all views.
pub const RL_VISITOR_TOTAL: &str = "visitor:total";
pub const VISITOR_LIMIT_WINDOW_MS: i64 = 60_000;

/// The random key behind a UTC day's visitor digests. Whoever has it can test guessed addresses, so
/// it is replaced each day, and the type has no `Debug` or `Serialize` that could reveal it.
pub struct VisitorDay {
    pub day: String,
    pub key: [u8; KEY_LEN],
    /// The day's `visitor_views` rows other than the overflow bucket.
    pub groups: i64,
}

pub fn get_visitor_day(r: &dyn MetaRead) -> Result<Option<VisitorDay>> {
    let Some(bytes) = get_blob_setting(r, SETTING_VISITOR_DAY)? else {
        return Ok(None);
    };
    if bytes.len() != DAY_LEN + KEY_LEN + 8 {
        bail!("invalid setting {SETTING_VISITOR_DAY:?} ({} bytes)", bytes.len());
    }
    let (day, rest) = bytes.split_at(DAY_LEN);
    let (key, groups) = rest.split_at(KEY_LEN);
    Ok(Some(VisitorDay {
        day: std::str::from_utf8(day)?.to_owned(),
        key: key.try_into()?,
        groups: i64::from_be_bytes(groups.try_into()?),
    }))
}

/// Stores `today` in place of the day before it.
pub fn set_visitor_day(tx: &mut dyn MetaTx, today: &VisitorDay) -> Result<()> {
    let value = [today.day.as_bytes(), &today.key, &today.groups.to_be_bytes()].concat();
    set_blob_setting(tx, SETTING_VISITOR_DAY, &value)
}

/// Deletes the visitor limiter's counters whose window has ended.
pub fn prune_visitor_counters(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    prune_rate_limits_with_prefix(
        tx,
        &format!("{RL_VISITOR_PREFIX}%"),
        now_ms.saturating_sub(VISITOR_LIMIT_WINDOW_MS),
    )
}

/// Deletes the views of days before the retention window, and the key of a day that has passed.
pub fn prune_visitor_days(tx: &mut dyn MetaTx, now_ms: i64) -> Result<()> {
    let first_kept = now_ms.saturating_sub((VISITOR_RETENTION_DAYS - 1) * DAY_MS);
    tx.execute(
        "DELETE FROM visitor_views WHERE day < ?1",
        sql_params!(&format_iso_ms(first_kept)[..DAY_LEN]),
    )?;
    // A later day stays: a view may have started it after the caller read the clock.
    if get_visitor_day(tx)?.is_some_and(|d| d.day.as_str() < &format_iso_ms(now_ms)[..DAY_LEN]) {
        delete_setting(tx, SETTING_VISITOR_DAY)?;
    }
    Ok(())
}

/// 00:00 UTC of a stored day.
fn day_start_ms(day: &str) -> Result<i64> {
    match parse_iso_ms(&format!("{day}T00:00:00.000Z")) {
        // The parser takes June 31 for July 1.
        Some(ms) if &format_iso_ms(ms)[..DAY_LEN] == day => Ok(ms),
        _ => bail!("invalid visitor day {day:?}"),
    }
}

/// The earliest time at which [`prune_visitor_days`] deletes something of what is stored now: the
/// key at the end of its day, the oldest rows once their day leaves the retention window. It is in
/// the past when that is overdue.
pub fn next_visitor_expiry_ms(r: &dyn MetaRead) -> Result<Option<i64>> {
    let key_day = get_visitor_day(r)?.map(|d| d.day);
    let oldest_day: Option<String> =
        r.query_scalar("SELECT MIN(day) FROM visitor_views", &[])?.flatten();
    let mut next = None;
    for (day, kept_days) in [(key_day, 1), (oldest_day, VISITOR_RETENTION_DAYS)] {
        if let Some(day) = day {
            let expiry = day_start_ms(&day)?.saturating_add(kept_days * DAY_MS);
            next = Some(next.map_or(expiry, |at: i64| at.min(expiry)));
        }
    }
    Ok(next)
}

/// The end of the current window of all views if it began on an earlier UTC day than `now_ms`. Only
/// the first view of a window asks for maintenance, so a later one can start a day, with a new key,
/// and ask for nothing: maintenance has to look again when the window ends.
pub fn visitor_window_over_midnight_end_ms(r: &dyn MetaRead, now_ms: i64) -> Result<Option<i64>> {
    let Some(total) = get_rate_limit(r, RL_VISITOR_TOTAL)? else {
        return Ok(None);
    };
    let end = total.window_start_ms.saturating_add(VISITOR_LIMIT_WINDOW_MS);
    let over_midnight = total.window_start_ms.div_euclid(DAY_MS) < now_ms.div_euclid(DAY_MS);
    Ok((over_midnight && end > now_ms).then_some(end))
}
