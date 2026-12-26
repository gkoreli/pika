//! Thin background job scheduler delegating directly to `pika_backend::{jobs, maintenance, ws_hub}`.

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use anyhow::Result;
use pika_backend::handlers::DispatchEffects;
use pika_backend::jobs::{JOB_QUARANTINE_RETRY_MS, JobMessage, JobRunOutcome, run_job};
use pika_backend::maintenance::{
    AlarmTickReport, CODE_QUARANTINED, FAILED_STEP_RETRY_MS, SEAL_RETRY_MS, StepFailure,
    job_outcome_needs_followup_alarm, run_alarm_tick,
};
use pika_backend::ws_hub::on_alarm_ws_with_ttl;
use pika_core::catalog::{self, RETIRED_OBJECT_RETRY_BACKOFF_MS, SETTING_PRICE_GEN};
use pika_core::seal::SealOutcome;
use pika_core::traits::{Clock, Meta, SqlVal};
use pika_core::EngineConfig;
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinHandle;

use crate::config::ServerConfig;
use crate::model_catalog::ModelCatalogState;
use crate::objects::LocalObjects;
use crate::runtime::{RealZstd, SystemClock, UlidIdGen};
use crate::users::{UserHandle, UserRegistry};

const SETTING_PRICE_SIG: &str = "price_table_sig";
/// The longest time between two maintenance ticks. Several things have no deadline that anybody
/// computes: expired browser sessions, the mailbox of sessions without a connection, the counters in
/// `rate_limits`, and `evict_idle`. Overdue work that cannot be done yet waits for this too.
const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(30);
/// How long a tick that is due waits, so that a burst of requests gives one tick.
const REQUEST_BURST: Duration = Duration::from_millis(250);
const RETRY_BASE_DELAY_MS: u64 = 50;
const RETRY_MAX_DELAY_MS: u64 = 2_000;
/// How often the log repeats a maintenance failure that goes on.
const FAILURE_LOG_INTERVAL: Duration = Duration::from_secs(600);
/// How long a failure stays away before it counts as recovered: longer than a step, a stream, or a
/// deletion that failed waits for its next try. Ticks before that try have nothing to fail at.
const RECOVERY_DELAY: Duration =
    longer_than(&[FAILED_STEP_RETRY_MS, SEAL_RETRY_MS, RETIRED_OBJECT_RETRY_BACKOFF_MS]);
/// The same for a step whose job is quarantined and gets a try only now and then.
const QUARANTINED_RECOVERY_DELAY: Duration = longer_than(&[JOB_QUARANTINE_RETRY_MS]);
/// Stands for the step in a failure that ends a user's tick outside its steps.
const STEP_TICK: &str = "tick";

/// Longer than each of `retry_delays_ms` by the time that may pass until a tick makes that try and ends.
const fn longer_than(retry_delays_ms: &[i64]) -> Duration {
    let mut longest_ms = 0;
    let mut i = 0;
    while i < retry_delays_ms.len() {
        if retry_delays_ms[i] > longest_ms {
            longest_ms = retry_delays_ms[i];
        }
        i += 1;
    }
    Duration::from_millis(longest_ms.unsigned_abs()).saturating_add(MAINTENANCE_INTERVAL)
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum JobKey {
    FlushHot(String),
    Seal(String, i64),
    CompactSplits(String),
    SweepGc(String),
    RepriceChunk(String, u64),
    CloudMaintenance(String),
}

fn job_key(msg: &JobMessage) -> JobKey {
    match msg {
        JobMessage::FlushHot { uid, .. } => JobKey::FlushHot(uid.clone()),
        JobMessage::Seal { uid, stream_id, .. } => JobKey::Seal(uid.clone(), *stream_id),
        JobMessage::CompactSplits { uid, .. } => JobKey::CompactSplits(uid.clone()),
        JobMessage::SweepGc { uid, .. } => JobKey::SweepGc(uid.clone()),
        JobMessage::RepriceChunk {
            uid,
            target_price_gen,
            ..
        } => JobKey::RepriceChunk(uid.clone(), *target_price_gen),
        JobMessage::CloudMaintenance { uid, .. } => JobKey::CloudMaintenance(uid.clone()),
    }
}

/// Ensures `uid`'s `settings.price_gen` matches the active `ModelCatalogState` price signature
/// and returns `(target_price_gen, needs_reprice)`.
pub fn sync_user_price_gen(
    handle: &UserHandle,
    model_catalog: &ModelCatalogState,
) -> Result<(u64, bool)> {
    let snap = model_catalog.price_snapshot();
    handle.meta.tx(|tx| {
        let cur_gen = catalog::get_u64_setting(tx, SETTING_PRICE_GEN)?.unwrap_or(0);
        let cur_sig = catalog::get_blob_setting(tx, SETTING_PRICE_SIG)?;

        let target_gen = if cur_sig.as_deref() != Some(snap.signature.as_slice()) {
            let next_gen = cur_gen.saturating_add(1).max(1);
            catalog::set_u64_setting(tx, SETTING_PRICE_GEN, next_gen)?;
            catalog::set_blob_setting(tx, SETTING_PRICE_SIG, &snap.signature)?;
            next_gen
        } else {
            cur_gen
        };

        let pending = if target_gen > 0 {
            tx.query_opt(
                "SELECT 1 FROM sessions WHERE price_gen < ?1 LIMIT 1",
                &[SqlVal::Int(i64::try_from(target_gen)?)],
            )?
            .is_some()
        } else {
            false
        };
        Ok((target_gen, pending))
    })
}

/// What wakes the maintenance loop besides the report of its last tick.
#[derive(Debug, Default)]
struct Wakeups {
    /// The earliest time in Unix ms that a request named and no tick has served yet.
    requested_ms: Option<i64>,
    /// Users whose last tick put a step off.
    put_off: BTreeSet<String>,
    /// Users for whom a job has ended since their last tick began.
    job_ended: BTreeSet<String>,
}

impl Wakeups {
    fn request(&mut self, at_ms: i64) {
        self.requested_ms = Some(self.requested_ms.map_or(at_ms, |at| at.min(at_ms)));
    }

    /// Takes the request that a tick starting at `now_ms` serves. One for later stays.
    fn take_due(&mut self, now_ms: i64) {
        self.requested_ms = self.requested_ms.filter(|&at| at > now_ms);
    }

    fn tick_began(&mut self, uid: &str) {
        self.put_off.remove(uid);
        self.job_ended.remove(uid);
    }

    /// The job loop holds what a step that was put off waits for, so the end of its job is the time
    /// to try again, also when it came before the end of the tick.
    fn tick_ended(&mut self, uid: &str, put_off: bool, now_ms: i64) {
        if put_off {
            if self.job_ended.contains(uid) {
                self.request(now_ms);
            } else {
                self.put_off.insert(uid.to_owned());
            }
        }
    }

    /// Whether the end of the job requests a tick.
    fn job_ended(&mut self, uid: &str, now_ms: i64) -> bool {
        self.job_ended.insert(uid.to_owned());
        let waited = self.put_off.remove(uid);
        if waited {
            self.request(now_ms);
        }
        waited
    }
}

/// How long the maintenance loop still sleeps at `now_ms`: until the earliest of the requested time,
/// the one that the last tick named, and [`MAINTENANCE_INTERVAL`] after that tick. The interval does
/// not depend on the clock of the other two, which may be set back.
fn until_next_tick(
    now_ms: i64,
    since_last_tick: Duration,
    requested_ms: Option<i64>,
    reported_ms: Option<i64>,
) -> Duration {
    [requested_ms, reported_ms]
        .into_iter()
        .flatten()
        .map(|at| Duration::from_millis(u64::try_from(at.saturating_sub(now_ms)).unwrap_or(0)))
        .fold(MAINTENANCE_INTERVAL.saturating_sub(since_last_tick), Duration::min)
}

#[derive(Clone)]
pub struct JobScheduler {
    inner: Arc<SchedulerInner>,
}

struct SchedulerInner {
    config: Arc<ServerConfig>,
    engine_cfg: EngineConfig,
    users: Arc<UserRegistry>,
    objects: LocalObjects,
    model_catalog: Arc<ModelCatalogState>,
    tx: mpsc::UnboundedSender<JobMessage>,
    pending_keys: Mutex<HashSet<JobKey>>,
    wakeups: Mutex<Wakeups>,
    /// Makes the maintenance loop compute the time of its next tick again.
    alarm_wake: Notify,
    shutdown_tx: watch::Sender<bool>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl SchedulerInner {
    fn enqueue_dedup(&self, msg: JobMessage) {
        let key = job_key(&msg);
        {
            let mut pending = self.pending_keys.lock().unwrap_or_else(|e| e.into_inner());
            if !pending.insert(key.clone()) {
                return;
            }
        }
        if self.tx.send(msg).is_err() {
            let mut pending = self.pending_keys.lock().unwrap_or_else(|e| e.into_inner());
            pending.remove(&key);
        }
    }

    fn release_pending(&self, key: &JobKey) {
        let mut pending = self.pending_keys.lock().unwrap_or_else(|e| e.into_inner());
        pending.remove(key);
    }

    fn wakeups(&self) -> MutexGuard<'_, Wakeups> {
        self.wakeups.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn request_maintenance(&self, at_ms: i64) {
        self.wakeups().request(at_ms);
        self.alarm_wake.notify_one();
    }

    fn job_ended(&self, uid: &str) {
        if self.wakeups().job_ended(uid, SystemClock.now_ms()) {
            self.alarm_wake.notify_one();
        }
    }
}

impl JobScheduler {
    pub fn start(
        config: Arc<ServerConfig>,
        engine_cfg: EngineConfig,
        users: Arc<UserRegistry>,
        objects: LocalObjects,
        model_catalog: Arc<ModelCatalogState>,
    ) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let inner = Arc::new(SchedulerInner {
            config,
            engine_cfg,
            users,
            objects,
            model_catalog,
            tx,
            pending_keys: Mutex::new(HashSet::new()),
            wakeups: Mutex::default(),
            alarm_wake: Notify::new(),
            shutdown_tx,
            tasks: Mutex::new(Vec::new()),
        });

        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let tasks = vec![
                handle.spawn(run_job_loop(Arc::clone(&inner), rx, shutdown_rx.clone())),
                handle.spawn(run_ws_tick_loop(Arc::clone(&inner), shutdown_rx.clone())),
                handle.spawn(run_maintenance_loop(Arc::clone(&inner), shutdown_rx)),
            ];
            *inner.tasks.lock().unwrap_or_else(|e| e.into_inner()) = tasks;
        }

        Self { inner }
    }

    pub fn enqueue(&self, msg: JobMessage) {
        self.inner.enqueue_dedup(msg);
    }

    /// Dispatches jobs and alarm hints emitted by `pika_backend::handlers::handle_http_request`.
    pub fn enqueue_effects(&self, effects: DispatchEffects) {
        for warning in &effects.warnings {
            tracing::warn!("{warning}");
        }
        for (msg, delay_secs) in effects.queued_jobs {
            if let Some(secs) = delay_secs.filter(|s| *s > 0)
                && let Ok(handle) = tokio::runtime::Handle::try_current()
            {
                let inner = Arc::clone(&self.inner);
                let mut shutdown_rx = self.inner.shutdown_tx.subscribe();
                handle.spawn(async move {
                    tokio::select! {
                        _ = shutdown_rx.changed() => {}
                        _ = tokio::time::sleep(Duration::from_secs(secs)) => {
                            inner.enqueue_dedup(msg);
                        }
                    }
                });
            } else {
                self.enqueue(msg);
            }
        }
        if let Some(at_ms) = effects.schedule_alarm_ms {
            self.inner.request_maintenance(at_ms);
        }
    }

    /// Syncs `price_gen` across known user DBs and queues `RepriceChunk` where needed.
    pub fn schedule_reprice_all(&self) {
        let inner = Arc::clone(&self.inner);
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        handle.spawn_blocking(move || {
            let Ok(uids) = inner.users.known_uids() else {
                return;
            };
            for uid in uids {
                let Ok(user) = inner.users.get_or_open(&uid) else {
                    continue;
                };
                if let Ok((target_price_gen, true)) =
                    sync_user_price_gen(&user, &inner.model_catalog)
                {
                    inner.enqueue_dedup(JobMessage::RepriceChunk {
                        uid,
                        target_price_gen,
                        req_id: None,
                    });
                }
            }
        });
    }

    pub async fn shutdown(&self) {
        let _ = self.inner.shutdown_tx.send(true);
        self.inner.alarm_wake.notify_waiters();
        let handles: Vec<JoinHandle<()>> = {
            let mut guard = self.inner.tasks.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *guard)
        };
        for h in handles {
            h.abort();
            let _ = h.await;
        }
    }
}

async fn run_job_loop(
    inner: Arc<SchedulerInner>,
    mut rx: mpsc::UnboundedReceiver<JobMessage>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut retry_attempts: HashMap<JobKey, u32> = HashMap::new();
    let rt_handle = tokio::runtime::Handle::current();

    loop {
        let msg = tokio::select! {
            _ = shutdown_rx.changed() => break,
            maybe = rx.recv() => match maybe {
                Some(m) => m,
                None => break,
            }
        };
        let key = job_key(&msg);
        // Release dedup slot BEFORE executing so new arrivals during execution are not lost.
        inner.release_pending(&key);

        let Ok(user) = inner.users.get_or_open_async(msg.uid()).await else {
            retry_attempts.remove(&key);
            continue;
        };
        let prices = inner.model_catalog.price_snapshot().table;
        let inner_c = Arc::clone(&inner);
        let msg_c = msg.clone();
        let handle_c = rt_handle.clone();
        let res = tokio::task::spawn_blocking(move || {
            handle_c.block_on(run_job(
                &inner_c.engine_cfg,
                user.meta.as_ref(),
                &inner_c.objects,
                &RealZstd,
                &SystemClock,
                &UlidIdGen,
                &user.job_caps,
                prices.as_ref(),
                &msg_c,
            ))
        })
        .await;
        inner.job_ended(msg.uid());

        match res {
            Ok(Ok(JobRunOutcome::Seal(SealOutcome::RetryConcurrent))) => {
                let attempt = retry_attempts.entry(key).or_insert(0);
                *attempt = attempt.saturating_add(1).min(8);
                let delay_ms = (RETRY_BASE_DELAY_MS << (*attempt - 1)).min(RETRY_MAX_DELAY_MS);
                let inner_re = Arc::clone(&inner);
                let mut sd_rx = inner.shutdown_tx.subscribe();
                tokio::spawn(async move {
                    tokio::select! {
                        _ = sd_rx.changed() => {}
                        _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {
                            inner_re.enqueue_dedup(msg);
                        }
                    }
                });
            }
            Ok(Ok(outcome)) => {
                retry_attempts.remove(&key);
                if job_outcome_needs_followup_alarm(&outcome) {
                    inner.enqueue_dedup(msg);
                }
            }
            Ok(Err(e)) => {
                retry_attempts.remove(&key);
                tracing::debug!("background job {msg:?} failed: {e}");
            }
            Err(e) => {
                retry_attempts.remove(&key);
                tracing::warn!("background job task {msg:?} panicked: {e}");
            }
        }
    }
}

async fn run_ws_tick_loop(inner: Arc<SchedulerInner>, mut shutdown_rx: watch::Receiver<bool>) {
    let tick_dur = inner
        .config
        .nodes
        .revalidate
        .min(inner.config.relay.heartbeat)
        .clamp(Duration::from_millis(50), Duration::from_secs(2));

    let mut interval = tokio::time::interval(tick_dur);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => break,
            _ = interval.tick() => {}
        }
        let active: Vec<Arc<UserHandle>> = inner
            .users
            .loaded_handles()
            .into_iter()
            .filter(|h| h.ws.has_conns())
            .collect();
        if active.is_empty() {
            continue;
        }
        let now_ms = SystemClock.now_ms();
        let relay_ttl_ms = i64::try_from(inner.config.relay.ttl.as_millis()).unwrap_or(300_000);
        let _ = tokio::task::spawn_blocking(move || {
            for user in active {
                let _ = on_alarm_ws_with_ttl(
                    user.meta.as_ref(),
                    user.ws.as_ref(),
                    now_ms,
                    relay_ttl_ms,
                );
            }
        })
        .await;
    }
}

#[derive(Debug, PartialEq, Eq)]
enum FailureLogLine {
    /// `count` failures since the previous warning, or in this tick when it is the first one.
    Failing {
        step: String,
        code: String,
        count: usize,
        message: String,
    },
    Recovered { step: String, code: String },
}

impl FailureLogLine {
    fn write(&self, uid: &str) {
        match self {
            Self::Failing {
                step,
                code,
                count,
                message,
            } => tracing::warn!(
                "maintenance({uid}): step {step} failed {count} time(s) with {code}: {message}"
            ),
            Self::Recovered { step, code } => {
                tracing::info!("maintenance({uid}): step {step} no longer fails with {code}");
            }
        }
    }
}

struct OngoingFailure {
    failed_at: Instant,
    logged_at: Instant,
    /// Failures since `logged_at`.
    unlogged: usize,
}

/// Decides what the log says about maintenance ticks: a failure at once, the same one again at most
/// every [`FAILURE_LOG_INTERVAL`], and its end once, when it stayed away for [`RECOVERY_DELAY`]. Holds
/// only failures whose end it has not told yet.
#[derive(Default)]
struct FailureLog {
    /// By `(uid, step, code)`.
    ongoing: BTreeMap<(String, String, String), OngoingFailure>,
}

impl FailureLog {
    /// Forgets the users that are gone: no tick will tell the end of their failures.
    fn keep_users(&mut self, uids: &HashSet<String>) {
        self.ongoing.retain(|(uid, ..), _| uids.contains(uid));
    }

    /// A tick that ran its steps. One that was put off neither failed nor recovered.
    fn tick_ended(&mut self, uid: &str, report: &AlarmTickReport, now: Instant) -> Vec<FailureLogLine> {
        let ran = |step: &str| !report.deferred.iter().any(|s| s == step);
        self.observe(uid, &report.failures, ran, now)
    }

    /// A tick that ended outside its steps, about which it therefore says nothing.
    fn tick_stopped(
        &mut self,
        uid: &str,
        code: &str,
        message: String,
        now: Instant,
    ) -> Vec<FailureLogLine> {
        let failure = StepFailure {
            step: STEP_TICK.to_owned(),
            code: code.to_owned(),
            message,
        };
        self.observe(uid, &[failure], |step| step == STEP_TICK, now)
    }

    fn observe(
        &mut self,
        uid: &str,
        failures: &[StepFailure],
        ran: impl Fn(&str) -> bool,
        now: Instant,
    ) -> Vec<FailureLogLine> {
        let mut kinds: BTreeMap<(&str, &str), (usize, &str)> = BTreeMap::new();
        for f in failures {
            kinds.entry((&f.step, &f.code)).or_insert((0, &f.message)).0 += 1;
        }

        let mut lines = Vec::new();
        for (&(step, code), &(failed, message)) in &kinds {
            let key = (uid.to_owned(), step.to_owned(), code.to_owned());
            let count = match self.ongoing.entry(key) {
                Entry::Vacant(slot) => {
                    slot.insert(OngoingFailure { failed_at: now, logged_at: now, unlogged: 0 });
                    failed
                }
                Entry::Occupied(mut slot) => {
                    let ongoing = slot.get_mut();
                    ongoing.failed_at = now;
                    ongoing.unlogged += failed;
                    if now.duration_since(ongoing.logged_at) < FAILURE_LOG_INTERVAL {
                        continue;
                    }
                    ongoing.logged_at = now;
                    std::mem::take(&mut ongoing.unlogged)
                }
            };
            lines.push(FailureLogLine::Failing {
                step: step.to_owned(),
                code: code.to_owned(),
                count,
                message: message.to_owned(),
            });
        }
        let quarantined: BTreeSet<String> = self
            .ongoing
            .keys()
            .filter(|(owner, _, code)| owner == uid && code == CODE_QUARANTINED)
            .map(|(_, step, _)| step.clone())
            .collect();
        self.ongoing.retain(|(owner, step, code), ongoing| {
            let delay =
                if quarantined.contains(step) { QUARANTINED_RECOVERY_DELAY } else { RECOVERY_DELAY };
            let recovered =
                owner == uid && ran(step) && now.duration_since(ongoing.failed_at) > delay;
            if recovered {
                lines.push(FailureLogLine::Recovered { step: step.clone(), code: code.clone() });
            }
            !recovered
        });
        lines
    }
}

async fn run_maintenance_loop(inner: Arc<SchedulerInner>, mut shutdown_rx: watch::Receiver<bool>) {
    let rt_handle = tokio::runtime::Handle::current();
    let mut failure_log = FailureLog::default();
    let mut last_tick = Instant::now();
    // The earliest time that the last tick named for any user.
    let mut reported_ms: Option<i64> = None;
    loop {
        let requested_ms = inner.wakeups().requested_ms;
        let wait =
            until_next_tick(SystemClock.now_ms(), last_tick.elapsed(), requested_ms, reported_ms);
        if !wait.is_zero() {
            tokio::select! {
                _ = shutdown_rx.changed() => break,
                _ = inner.alarm_wake.notified() => {}
                _ = tokio::time::sleep(wait) => {}
            }
            continue;
        }
        tokio::time::sleep(REQUEST_BURST).await;
        if *shutdown_rx.borrow() {
            break;
        }
        // Before the tick, so that a request that arrives during it is kept.
        inner.wakeups().take_due(SystemClock.now_ms());
        reported_ms = None;
        let mut uids: HashSet<String> = inner
            .users
            .loaded_handles()
            .into_iter()
            .map(|h| h.uid.clone())
            .collect();
        let inner_uids = Arc::clone(&inner);
        if let Ok(Ok(disk_uids)) =
            tokio::task::spawn_blocking(move || inner_uids.users.known_uids()).await
        {
            uids.extend(disk_uids);
            failure_log.keep_users(&uids);
        }
        for uid in uids {
            let user = match inner.users.get_or_open_async(&uid).await {
                Ok(user) => user,
                Err(e) => {
                    for line in failure_log.tick_stopped(&uid, "open", format!("{e:#}"), Instant::now()) {
                        line.write(&uid);
                    }
                    continue;
                }
            };
            inner.wakeups().tick_began(&uid);
            let prices = inner.model_catalog.price_snapshot().table;
            let inner_c = Arc::clone(&inner);
            let uid_c = uid.clone();
            let handle_c = rt_handle.clone();
            let res = tokio::task::spawn_blocking(move || {
                handle_c.block_on(run_alarm_tick(
                    &inner_c.engine_cfg,
                    user.meta.as_ref(),
                    &inner_c.objects,
                    &RealZstd,
                    &SystemClock,
                    &UlidIdGen,
                    &user.job_caps,
                    prices.as_ref(),
                    &uid_c,
                ))
            })
            .await;
            let now = Instant::now();
            let lines = match res {
                Ok(Ok(report)) => {
                    let put_off = !report.deferred.is_empty();
                    inner.wakeups().tick_ended(&uid, put_off, SystemClock.now_ms());
                    reported_ms = reported_ms.into_iter().chain(report.next_alarm_ms).min();
                    failure_log.tick_ended(&uid, &report, now)
                }
                Ok(Err(e)) => {
                    let StepFailure { code, message, .. } = StepFailure::new(STEP_TICK, &e);
                    failure_log.tick_stopped(&uid, &code, message, now)
                }
                Err(e) => failure_log.tick_stopped(&uid, "panic", e.to_string(), now),
            };
            for line in lines {
                line.write(&uid);
            }
        }
        let inner_evict = Arc::clone(&inner);
        let _ = tokio::task::spawn_blocking(move || inner_evict.users.evict_idle()).await;
        last_tick = Instant::now();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicI64, Ordering};

    use pika_backend::maintenance::SETTING_LAST_RECONCILE_MS;
    use pika_core::ingest::{
        Batch, CommitOutcome, PrepareOutcome, StreamBatch, commit_batch_tx, prepare_batch,
    };
    use pika_core::pricing::PriceTable;
    use pika_core::traits::MetaReadExt;

    use super::*;

    const TICK: Duration = Duration::from_secs(27);
    /// Long enough without a failure for its recovery.
    const AWAY: Duration = RECOVERY_DELAY.saturating_add(Duration::from_millis(1));

    fn report(failures: &[(&str, &str)], deferred: &[&str]) -> AlarmTickReport {
        AlarmTickReport {
            failures: failures
                .iter()
                .map(|(step, code)| StepFailure {
                    step: (*step).to_owned(),
                    code: (*code).to_owned(),
                    message: format!("{step} broke"),
                })
                .collect(),
            deferred: deferred.iter().map(|&s| s.to_owned()).collect(),
            ..Default::default()
        }
    }

    fn failing(step: &str, code: &str, count: usize) -> FailureLogLine {
        FailureLogLine::Failing {
            step: step.to_owned(),
            code: code.to_owned(),
            count,
            message: format!("{step} broke"),
        }
    }

    fn recovered(step: &str, code: &str) -> FailureLogLine {
        FailureLogLine::Recovered { step: step.to_owned(), code: code.to_owned() }
    }

    #[test]
    fn audit_15_repeated_failure_is_logged_every_ten_minutes_with_its_count() {
        let mut log = FailureLog::default();
        let start = Instant::now();
        let broken = report(&[("flush", "bad_request")], &[]);
        let mut lines = Vec::new();
        for tick in 0..20 {
            lines.extend(log.tick_ended("ann", &broken, start + TICK * tick));
        }
        assert!(TICK * 19 < Duration::from_secs(9 * 60));
        assert_eq!(lines, [failing("flush", "bad_request", 1)]);

        let almost = start + FAILURE_LOG_INTERVAL - Duration::from_millis(1);
        assert_eq!(log.tick_ended("ann", &report(&[], &["flush"]), almost), []);
        let second = start + FAILURE_LOG_INTERVAL;
        assert_eq!(log.tick_ended("ann", &broken, second), [failing("flush", "bad_request", 20)]);
        // The interval and the count start again with each warning.
        assert_eq!(log.tick_ended("ann", &broken, second + TICK), []);
        let third = second + FAILURE_LOG_INTERVAL;
        assert_eq!(log.tick_ended("ann", &broken, third), [failing("flush", "bad_request", 2)]);
    }

    #[test]
    fn audit_15_each_user_step_and_code_has_its_own_warning() {
        let mut log = FailureLog::default();
        let now = Instant::now();
        let flush = report(&[("flush", "bad_request")], &[]);
        assert_eq!(log.tick_ended("ann", &flush, now), [failing("flush", "bad_request", 1)]);
        assert_eq!(log.tick_ended("bob", &flush, now), [failing("flush", "bad_request", 1)]);
        let more = report(
            &[("flush", "bad_request"), ("flush", "not_found"), ("gc", "bad_request")],
            &[],
        );
        assert_eq!(
            log.tick_ended("ann", &more, now + TICK),
            [failing("flush", "not_found", 1), failing("gc", "bad_request", 1)]
        );
        // The end of one failure ends neither the others nor those of another user.
        let left = report(&[("flush", "bad_request"), ("gc", "bad_request")], &[]);
        assert_eq!(log.tick_ended("ann", &left, now + TICK + AWAY), [recovered("flush", "not_found")]);
        assert_eq!(log.ongoing.len(), 3);
    }

    #[test]
    fn audit_15_failures_of_one_kind_in_a_tick_are_one_warning() {
        let mut log = FailureLog::default();
        let now = Instant::now();
        let seals = report(&[("seal", "service_unavailable"); 8], &[]);
        assert_eq!(log.tick_ended("ann", &seals, now), [failing("seal", "service_unavailable", 8)]);
        assert_eq!(log.tick_ended("ann", &seals, now + TICK), []);
        assert_eq!(
            log.tick_ended("ann", &seals, now + FAILURE_LOG_INTERVAL),
            [failing("seal", "service_unavailable", 16)]
        );
    }

    #[test]
    fn audit_15_recovery_is_logged_once_and_forgotten() {
        let mut log = FailureLog::default();
        let now = Instant::now();
        let broken = report(&[("compact", "quarantined")], &[]);
        let healthy = report(&[], &[]);
        assert_eq!(log.tick_ended("ann", &healthy, now), []);
        log.tick_ended("ann", &broken, now);
        let away = now + QUARANTINED_RECOVERY_DELAY + Duration::from_millis(1);
        assert_eq!(log.tick_ended("bob", &healthy, away), []);
        assert_eq!(log.tick_ended("ann", &healthy, away), [recovered("compact", "quarantined")]);
        assert!(log.ongoing.is_empty());
        assert_eq!(log.tick_ended("ann", &healthy, away + TICK), []);
        // A new failure is news again.
        assert_eq!(log.tick_ended("ann", &broken, away + TICK * 2), [failing("compact", "quarantined", 1)]);
    }

    /// Ticks in which the step has nothing to do yet look like healthy ones.
    #[test]
    fn audit_15_failure_ends_only_after_every_retry_could_have_failed() {
        for retry_ms in [FAILED_STEP_RETRY_MS, SEAL_RETRY_MS, RETIRED_OBJECT_RETRY_BACKOFF_MS] {
            assert!(RECOVERY_DELAY >= Duration::from_millis(retry_ms as u64) + MAINTENANCE_INTERVAL);
        }
        let mut log = FailureLog::default();
        let start = Instant::now();
        let broken = report(&[("gc", "service_unavailable")], &[]);
        let healthy = report(&[], &[]);
        assert_eq!(log.tick_ended("ann", &broken, start), [failing("gc", "service_unavailable", 1)]);
        assert_eq!(log.tick_ended("ann", &healthy, start + RECOVERY_DELAY), []);
        // It fails again, and the time starts again.
        assert_eq!(log.tick_ended("ann", &broken, start + RECOVERY_DELAY), []);
        let failed_at = start + RECOVERY_DELAY;
        for at in [failed_at + TICK, failed_at + RECOVERY_DELAY] {
            assert_eq!(log.tick_ended("ann", &healthy, at), []);
        }
        // A tick that puts the step off does not know.
        assert_eq!(log.tick_ended("ann", &report(&[], &["gc"]), failed_at + AWAY), []);
        assert_eq!(log.tick_ended("ann", &healthy, failed_at + AWAY), [recovered("gc", "service_unavailable")]);
        assert_eq!(log.tick_ended("ann", &healthy, failed_at + AWAY * 2), []);
    }

    /// The try once an hour fails as before the quarantine, and in between the step says `quarantined`,
    /// or nothing while the job is not due.
    #[test]
    fn audit_15_quarantined_job_has_not_recovered_between_two_tries() {
        const HOUR: Duration = Duration::from_secs(3_600);
        let mut log = FailureLog::default();
        let start = Instant::now();
        let broken = report(&[("flush", "bad_request")], &[]);
        let held = report(&[("flush", CODE_QUARANTINED)], &[]);
        let healthy = report(&[], &[]);
        let mut recoveries = Vec::new();
        let mut tell = |report: &AlarmTickReport, at: Duration| {
            let lines = log.tick_ended("ann", report, start + at);
            recoveries.extend(lines.into_iter().filter(|l| matches!(l, FailureLogLine::Recovered { .. })));
            recoveries.len()
        };
        for hour in 0..4 {
            let tried = (HOUR + MAINTENANCE_INTERVAL) * hour;
            assert_eq!(tell(&broken, tried), 0, "hour {hour}");
            for tick in 1..120 {
                let report = if (40..80).contains(&tick) { &healthy } else { &held };
                assert_eq!(tell(report, tried + MAINTENANCE_INTERVAL * tick), 0, "hour {hour}, tick {tick}");
            }
        }
        for tick in 0..400 {
            tell(&healthy, HOUR * 5 + MAINTENANCE_INTERVAL * tick);
        }
        assert_eq!(recoveries, [recovered("flush", "bad_request"), recovered("flush", CODE_QUARANTINED)]);
        assert!(log.ongoing.is_empty());
    }

    #[test]
    fn audit_15_log_forgets_users_that_are_gone() {
        let mut log = FailureLog::default();
        let now = Instant::now();
        let broken = report(&[("flush", "bad_request"), ("gc", "bad_request")], &[]);
        for uid in ["ann", "bob"] {
            log.tick_ended(uid, &broken, now);
        }
        log.keep_users(&HashSet::from(["ann".to_owned(), "eve".to_owned()]));
        assert_eq!(log.ongoing.len(), 2);
        assert_eq!(log.tick_ended("ann", &broken, now + TICK), []);
        log.keep_users(&HashSet::new());
        assert!(log.ongoing.is_empty());
    }

    #[test]
    fn audit_15_step_that_was_put_off_is_not_logged() {
        let mut log = FailureLog::default();
        let now = Instant::now();
        let put_off = report(&[], &["seal", "flush", "compact"]);
        assert_eq!(log.tick_ended("ann", &put_off, now), []);
        assert!(log.ongoing.is_empty());
        log.tick_ended("ann", &report(&[("flush", "bad_request")], &[]), now);
        assert_eq!(log.tick_ended("ann", &put_off, now + TICK), []);
        assert_eq!(log.ongoing.len(), 1);
    }

    #[test]
    fn audit_15_tick_that_never_ran_is_logged_the_same_way() {
        let mut log = FailureLog::default();
        let now = Instant::now();
        log.tick_ended("ann", &report(&[("gc", "service_unavailable")], &[]), now);
        let stopped = |code: &str, count| FailureLogLine::Failing {
            step: "tick".to_owned(),
            code: code.to_owned(),
            count,
            message: "no tick".to_owned(),
        };
        let mut stop = |code: &str, at: Instant| log.tick_stopped("ann", code, "no tick".to_owned(), at);
        assert_eq!(stop("open", now), [stopped("open", 1)]);
        assert_eq!(stop("open", now + TICK), []);
        assert_eq!(stop("open", now + FAILURE_LOG_INTERVAL), [stopped("open", 2)]);
        // It got further this time, but says nothing about the steps.
        let later = now + FAILURE_LOG_INTERVAL + AWAY;
        assert_eq!(stop("panic", later), [stopped("panic", 1), recovered("tick", "open")]);
        assert_eq!(
            log.tick_ended("ann", &report(&[], &[]), later + AWAY),
            [recovered("gc", "service_unavailable"), recovered("tick", "panic")]
        );
        assert!(log.ongoing.is_empty());
    }

    /// Any sequence of ticks against a model of what the log has to say.
    #[test]
    fn audit_15_any_sequence_of_ticks_is_logged_as_specified() {
        const STEPS: [&str; 3] = ["seal", "flush", "gc"];
        const CODES: [&str; 2] = ["bad_request", "quarantined"];
        let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
        let mut random = |below: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % below
        };
        let mut warnings = 0;
        let mut recoveries = 0;
        for _ in 0..100 {
            let mut log = FailureLog::default();
            let mut now = Instant::now();
            // `(uid, step, code)` of what goes on: when it was last logged, failures since then, and when
            // it failed last.
            let mut ongoing: BTreeMap<(&str, &str, &str), (Instant, usize, Instant)> = BTreeMap::new();
            for _ in 0..200 {
                now += Duration::from_secs(random(240));
                let uid = ["ann", "bob"][random(2) as usize];
                let mut counts: BTreeMap<(&str, &str), usize> = BTreeMap::new();
                let (ran, mut lines): (Vec<&str>, _) = if random(8) == 0 {
                    let code = ["open", "panic"][random(2) as usize];
                    counts.insert((STEP_TICK, code), 1);
                    (vec![STEP_TICK], log.tick_stopped(uid, code, format!("{STEP_TICK} broke"), now))
                } else {
                    let mut failures = Vec::new();
                    for step in STEPS {
                        for code in CODES {
                            let failed = random(6).saturating_sub(3) as usize;
                            if failed > 0 {
                                counts.insert((step, code), failed);
                                failures.extend(vec![(step, code); failed]);
                            }
                        }
                    }
                    let put_off: Vec<&str> = STEPS.into_iter().filter(|_| random(4) == 0).collect();
                    let mut ran: Vec<&str> = STEPS.into_iter().filter(|s| !put_off.contains(s)).collect();
                    ran.push(STEP_TICK);
                    (ran, log.tick_ended(uid, &report(&failures, &put_off), now))
                };

                let mut expected = Vec::new();
                for (&(step, code), &failed) in &counts {
                    let first = !ongoing.contains_key(&(uid, step, code));
                    let (logged_at, since, failed_at) = ongoing.entry((uid, step, code)).or_insert((now, 0, now));
                    *since += failed;
                    *failed_at = now;
                    if first || now.duration_since(*logged_at) >= Duration::from_secs(600) {
                        expected.push(failing(step, code, *since));
                        (*logged_at, *since) = (now, 0);
                    }
                }
                let held: Vec<&str> =
                    ongoing.keys().filter(|k| k.0 == uid && k.2 == "quarantined").map(|k| k.1).collect();
                ongoing.retain(|&(owner, step, code), &mut (_, _, failed_at)| {
                    // An hour, or the five minutes of a deletion, and half a minute more.
                    let away = Duration::from_secs(if held.contains(&step) { 3_630 } else { 330 });
                    let ends = owner == uid && ran.contains(&step) && now.duration_since(failed_at) > away;
                    if ends {
                        expected.push(recovered(step, code));
                    }
                    !ends
                });
                warnings += expected.iter().filter(|l| matches!(l, FailureLogLine::Failing { .. })).count();
                recoveries += expected.iter().filter(|l| matches!(l, FailureLogLine::Recovered { .. })).count();

                lines.sort_by_key(|line| format!("{line:?}"));
                expected.sort_by_key(|line| format!("{line:?}"));
                assert_eq!(lines, expected);
                assert_eq!(log.ongoing.len(), ongoing.len());
            }
        }
        assert!(warnings > 1_000 && recoveries > 1_000, "{warnings} warnings, {recoveries} recoveries");
    }

    struct TestClock(AtomicI64);

    impl Clock for TestClock {
        fn now_ms(&self) -> i64 {
            self.0.load(Ordering::SeqCst)
        }
    }

    /// The maintenance of one user at simulated times: each tick runs when the loop would run it, and
    /// all of them go through the log.
    struct Simulation {
        dir: tempfile::TempDir,
        user: Arc<UserHandle>,
        objects: LocalObjects,
        clock: TestClock,
        log: FailureLog,
        start: Instant,
    }

    impl Simulation {
        /// A user with `streams` tails that are due, and no other work.
        async fn new(streams: usize) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let user = UserRegistry::new(dir.path()).get_or_open("ann").unwrap();
            let objects = LocalObjects::new(dir.path().join("objects")).unwrap();
            let clock = TestClock(AtomicI64::new(NOW));
            let cfg = EngineConfig::default();
            let header = |n| serde_json::json!({ "type": "session", "id": format!("s{n}"), "cwd": "/w" }).to_string();
            let batch = Batch {
                client: None,
                streams: (0..streams)
                    .map(|n| StreamBatch {
                        key: format!("session:s{n}"),
                        kind: "session".to_owned(),
                        lines: vec![header(n)],
                        ..Default::default()
                    })
                    .collect(),
            };
            let meta = user.meta.as_ref();
            let prepared = prepare_batch(&cfg, "ann", meta, &objects, &RealZstd, &clock, &UlidIdGen, batch).await.unwrap();
            let PrepareOutcome::Prepared(prepared) = prepared else { panic!("{prepared:?}") };
            let done = commit_batch_tx(meta, &cfg, "ann", "node", NOW, &PriceTable::default(), &RealZstd, &prepared);
            assert!(matches!(done.unwrap(), CommitOutcome::Committed(_)));
            meta.tx(|tx| tx.execute("UPDATE streams SET seal_due_ms = ?1", &[SqlVal::Int(NOW)])).unwrap();
            Self { dir, user, objects, clock, log: FailureLog::default(), start: Instant::now() }
        }

        /// While the store is down no object of the user can be written, read, or listed.
        fn set_store_down(&self, down: bool) {
            let user_dir = self.dir.path().join("objects").join("u").join("ann");
            if down {
                std::fs::create_dir_all(user_dir.parent().unwrap()).unwrap();
                std::fs::write(user_dir, b"not a directory").unwrap();
            } else {
                std::fs::remove_file(user_dir).unwrap();
            }
        }

        fn unsealed(&self) -> i64 {
            self.user.meta.read(|r| r.query_count("SELECT COUNT(*) FROM streams WHERE length > sealed_len", &[])).unwrap()
        }

        fn now(&self) -> Instant {
            self.start + Duration::from_millis(u64::try_from(self.clock.now_ms() - NOW).unwrap())
        }

        /// Runs the loop for `time` and returns what it logs.
        async fn run_for(&mut self, time: Duration) -> Vec<FailureLogLine> {
            let end = self.now() + time;
            let mut lines = Vec::new();
            while self.now() < end {
                let report = run_alarm_tick(
                    &EngineConfig::default(), self.user.meta.as_ref(), &self.objects, &RealZstd, &self.clock, &UlidIdGen,
                    &self.user.job_caps, &PriceTable::default(), "ann",
                )
                .await
                .unwrap();
                lines.extend(self.log.tick_ended("ann", &report, self.now()));
                let wait = until_next_tick(self.clock.now_ms(), Duration::ZERO, None, report.next_alarm_ms) + REQUEST_BURST;
                self.clock.0.fetch_add(i64::try_from(wait.as_millis()).unwrap(), Ordering::SeqCst);
            }
            lines
        }
    }

    /// How many failures each warning counts; the lines may only be about seals during the outage.
    fn warned(lines: &[FailureLogLine]) -> Vec<usize> {
        let count = |line: &FailureLogLine| match line {
            FailureLogLine::Failing { step, code, count, .. } if step == "seal" && code == "service_unavailable" => *count,
            other => panic!("{other:?}"),
        };
        lines.iter().map(count).collect()
    }

    /// Between two tries of the streams a tick has nothing to seal, which is no recovery.
    #[tokio::test]
    async fn audit_15_outage_of_the_store_is_one_failure_until_it_ends() {
        let mut sim = Simulation::new(2).await;
        // Reconciliation is not due, so that only the seals need the store.
        let reconciled = u64::try_from(NOW).unwrap();
        sim.user.meta.tx(|tx| catalog::set_u64_setting(tx, SETTING_LAST_RECONCILE_MS, reconciled)).unwrap();
        sim.set_store_down(true);
        let warnings = warned(&sim.run_for(Duration::from_secs(25 * 60)).await);
        assert!((2..=3).contains(&warnings.len()), "{warnings:?}");
        // Both streams are tried about once a minute, and each failure is in one of the counts.
        assert_eq!(warnings[0], 2);
        assert!((16..=22).contains(&warnings[1]), "{warnings:?}");
        assert_eq!(sim.unsealed(), 2);

        // Nothing is left to seal after the first try, and only later ticks tell that it is over.
        sim.set_store_down(false);
        let lines = sim.run_for(Duration::from_secs(3 * 3_600)).await;
        assert_eq!(lines, [recovered("seal", "service_unavailable")]);
        assert_eq!(sim.unsealed(), 0);
        assert!(sim.log.ongoing.is_empty());
    }

    const NOW: i64 = 1_700_000_000_000;

    fn secs(n: u64) -> Duration {
        Duration::from_secs(n)
    }

    #[test]
    fn audit_16_next_tick_is_at_the_earliest_of_request_report_and_interval() {
        let at = |s: i64| Some(NOW + s * 1_000);
        // (since the last tick, requested, reported) -> how long the loop still sleeps
        let cases = [
            ((0, None, None), 30),
            ((12, None, None), 18),
            ((30, None, None), 0),
            ((95, None, None), 0),
            // A request for later does not start a tick before its time, nor put the interval off.
            ((0, at(10), None), 10),
            ((0, at(60), None), 30),
            ((25, at(60), None), 5),
            // Work that is due now, or was before.
            ((0, at(0), None), 0),
            ((0, at(-100), None), 0),
            ((0, Some(i64::MIN), None), 0),
            // What the last tick named.
            ((0, None, at(1)), 1),
            ((0, None, at(1_800)), 30),
            ((0, at(7), at(3)), 3),
            ((0, at(3), at(7)), 3),
            ((0, Some(i64::MAX), Some(i64::MAX)), 30),
        ];
        for ((since, requested, reported), sleep) in cases {
            assert_eq!(
                until_next_tick(NOW, secs(since), requested, reported),
                secs(sleep),
                "{since} s after a tick, requested {requested:?}, reported {reported:?}"
            );
        }
        // A clock that was set back by a day holds nothing up for longer than the interval.
        assert_eq!(until_next_tick(NOW - 86_400_000, secs(4), at(0), at(1)), secs(26));
    }

    #[test]
    fn audit_16_request_is_kept_until_a_tick_serves_it() {
        let mut wakeups = Wakeups::default();
        wakeups.request(NOW + 60_000);
        wakeups.request(NOW + 5_000);
        wakeups.request(NOW + 90_000);
        assert_eq!(wakeups.requested_ms, Some(NOW + 5_000));
        // A tick for another reason serves no request for later.
        wakeups.take_due(NOW + 4_999);
        assert_eq!(wakeups.requested_ms, Some(NOW + 5_000));
        wakeups.take_due(NOW + 5_000);
        assert_eq!(wakeups.requested_ms, None);

        // This one arrives while the tick runs.
        wakeups.tick_began("ann");
        wakeups.request(NOW + 5_100);
        wakeups.tick_ended("ann", false, NOW + 6_000);
        assert_eq!(wakeups.requested_ms, Some(NOW + 5_100));
    }

    #[test]
    fn audit_16_end_of_a_job_requests_a_tick_only_for_a_step_that_was_put_off() {
        let mut wakeups = Wakeups::default();
        let tick = |wakeups: &mut Wakeups, uid: &str, put_off: bool| {
            wakeups.tick_began(uid);
            wakeups.tick_ended(uid, put_off, NOW);
        };
        tick(&mut wakeups, "ann", true);
        tick(&mut wakeups, "bob", false);
        assert_eq!(wakeups.requested_ms, None, "nobody polls while a job runs");
        assert!(!wakeups.job_ended("bob", NOW + 1));
        assert_eq!(wakeups.requested_ms, None);
        assert!(wakeups.job_ended("ann", NOW + 2));
        assert_eq!(wakeups.requested_ms, Some(NOW + 2));
        // Once: the tick that follows looks again.
        wakeups.take_due(NOW + 3);
        assert!(!wakeups.job_ended("ann", NOW + 4));
        assert_eq!(wakeups.requested_ms, None);

        // The job can end while the tick that found the pool busy still runs its other steps.
        wakeups.tick_began("ann");
        assert!(!wakeups.job_ended("ann", NOW + 5));
        wakeups.tick_ended("ann", true, NOW + 6);
        assert_eq!(wakeups.requested_ms, Some(NOW + 6));

        // A job that had ended before the tick began held nothing.
        let mut wakeups = Wakeups::default();
        wakeups.job_ended("ann", NOW);
        tick(&mut wakeups, "ann", true);
        assert_eq!(wakeups.requested_ms, None);
    }

    #[derive(Clone, Default)]
    struct LogBuffer(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for LogBuffer {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl LogBuffer {
        /// Lines of `level` about `uid`.
        fn lines(&self, level: &str, uid: &str) -> Vec<String> {
            let text = String::from_utf8(self.0.lock().unwrap().clone()).unwrap();
            text.lines()
                .filter(|l| l.trim_start().starts_with(level) && l.contains(&format!("({uid})")))
                .map(str::to_owned)
                .collect()
        }
    }

    /// Wakes the maintenance loop and waits until it has deleted an expired session of every user.
    async fn run_loop_once(runtime: &crate::ServerRuntime, uids: &[&str]) {
        let open = |uid: &str| runtime.users.get_or_open(uid).unwrap();
        for uid in uids {
            open(uid)
                .meta
                .tx(|tx| {
                    tx.execute(
                        "INSERT INTO auth_sessions (id_hash, created_at, last_seen_at, expires_at) VALUES ('expired', 0, 0, 1)",
                        &[],
                    )
                })
                .unwrap();
        }
        runtime.jobs.enqueue_effects(DispatchEffects { schedule_alarm_ms: Some(0), ..Default::default() });
        let deadline = Instant::now() + Duration::from_secs(20);
        for uid in uids {
            while open(uid).meta.read(|r| r.exists("SELECT 1 FROM auth_sessions", &[])).unwrap() {
                assert!(Instant::now() < deadline, "no maintenance of {uid}");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
    }

    /// The loop itself, at the default log level: every user whose maintenance fails is named once
    /// over several ticks, whether a step failed, the tick, or the opening of the database.
    #[tokio::test]
    async fn audit_15_loop_warns_once_about_every_failing_user() {
        let log = LogBuffer::default();
        let writer = log.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::INFO)
            .with_ansi(false)
            .without_time()
            .with_writer(move || writer.clone())
            .finish();
        // The loop runs on the thread of this test.
        let _guard = tracing::subscriber::set_default(subscriber);

        let dir = tempfile::tempdir().unwrap();
        let mut config = ServerConfig::new(dir.path()).unwrap();
        config.auth = crate::config::AuthMode::None;
        config.prices = None;
        let runtime = crate::ServerRuntime::open(config).unwrap();
        let ticking = ["step", "stuck", "healthy"];
        let tx = |uid: &str, sql: &str| {
            runtime.users.get_or_open(uid).unwrap().meta.tx(|tx| tx.execute_batch(sql)).unwrap();
        };
        // Repricing fails, and nothing else.
        runtime
            .users
            .get_or_open("step")
            .unwrap()
            .meta
            .tx(|tx| catalog::set_u64_setting(tx, SETTING_PRICE_GEN, u64::MAX))
            .unwrap();
        // The next deadline cannot be read, so the tick has no report.
        tx("stuck", "INSERT INTO settings (key, value) VALUES ('worker_last_hot_write_ms', x'00');");
        std::fs::write(runtime.users.db_path("unreadable"), b"no database ".repeat(400)).unwrap();

        for _ in 0..3 {
            run_loop_once(&runtime, &ticking).await;
        }
        for uid in ["step", "stuck", "unreadable"] {
            let warnings = log.lines("WARN", uid);
            assert_eq!(warnings.len(), 1, "{uid}: {warnings:?}");
        }
        assert!(log.lines("WARN", "step")[0].contains("reprice"), "{:?}", log.lines("WARN", "step"));
        assert!(log.lines("WARN", "healthy").is_empty());

        tx("step", "DELETE FROM settings WHERE key = 'price_gen';");
        tx("stuck", "DELETE FROM settings WHERE key = 'worker_last_hot_write_ms';");
        for _ in 0..3 {
            run_loop_once(&runtime, &ticking).await;
        }
        // A few seconds are too short for a recovery, and nobody is named again.
        for (uid, warnings) in [("step", 1), ("stuck", 1), ("unreadable", 1), ("healthy", 0)] {
            assert_eq!(log.lines("INFO", uid), [""; 0], "{uid}");
            assert_eq!(log.lines("WARN", uid).len(), warnings, "{uid}");
        }
        runtime.jobs.shutdown().await;
    }
}
