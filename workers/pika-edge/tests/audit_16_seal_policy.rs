//! A tail is sealed when it is long, when it has many chunks, or half an hour after its last line, and
//! not whenever maintenance happens to run. Streams that are due are sealed in the order in which they
//! waited. Every rule is tested with both configurations and both kinds of maintenance: the tick of
//! the native server, and the plan of the Durable Object with the jobs that it sends.

mod common;

use std::collections::BTreeMap;
use std::sync::Mutex;

use anyhow::{Result, bail};
use common::{SqliteTestMeta, WorkerHarness, body_str, session_hdr, user_msg};
use pika_backend::handlers::{
    DispatchEffects, HandlerContext, HttpRequest, handle_http_request_with_ctx,
};
use pika_backend::jobs::{JobMessage, JobRunOutcome};
use pika_backend::maintenance::{
    MAX_SEALS_PER_TICK, SETTING_SEARCH_BUSY_FLUSH, job_outcome_needs_followup_alarm, plan_alarm_jobs,
    request_search_busy_flush, run_alarm_tick,
};
use pika_backend::platform::MemOpClass;
use pika_backend::split_rpc::{
    CommitBatchRpc, CommitBatchRpcResp, IngestHeadsReq, JobBeginRpcResp, JobCommitRpcReq,
    ReadTailChunkReq, ReadTailChunkResp, RegisterIntentsReq, do_commit_batch, do_ingest_heads,
    do_job_begin, do_job_commit, do_read_tail_chunk, do_register_intents, worker_execute_seal,
    worker_prepare_ingest,
};
use pika_core::catalog::{self, ObjectIntentRow, StreamRow, init_schema};
use pika_core::ingest::{
    Batch, CommitOutcome, PrepareOutcome, PreparedBatch, StagedLineRef, StreamBatch,
    commit_batch_tx, prepare_batch,
};
use pika_core::seal::{SealInlineFetcher, SealOutcome, plan_seal};
use pika_core::traits::{
    Clock, MaybeSend, Meta, MetaRead, MetaTx, MultipartUploadedPart, ObjResult, ObjectListPage,
    Objects, ObjectsError, SqlRow, SqlVal,
};
use pika_core::util::{base64_decode, sha256_hex};
use pika_core::{CoreResult, EngineConfig};
use serde_json::json;

const UID: &str = "default";
const TS: &str = "2026-06-01T10:00:00Z";
const SECOND_MS: i64 = 1_000;
const MINUTE_MS: i64 = 60 * SECOND_MS;
const IDLE_MS: i64 = 30 * MINUTE_MS;
const HANDOUT_MS: i64 = 120 * SECOND_MS;
const DAY_MS: i64 = 24 * 60 * MINUTE_MS;
const MAX_CHUNKS: usize = 128;
const COLUMN_KEY: &str = "migration:streams_seal_due_ms";

// =========================================================================
// One user on one platform
// =========================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Platform {
    Native,
    Edge,
}

struct Rig {
    h: WorkerHarness,
    platform: Platform,
    /// Platform and configuration, for messages.
    name: String,
    node_id: String,
    auth: String,
    /// Bytes sent of every stream.
    offsets: BTreeMap<String, usize>,
}

/// What one run of maintenance asked for.
struct Run {
    next_ms: Option<i64>,
    /// Seals that it started.
    seals: usize,
}

impl Rig {
    async fn new(platform: Platform, edge_config: bool) -> Self {
        let mut h = WorkerHarness::none_auth();
        h.engine_cfg = if edge_config { EngineConfig::edge_default() } else { EngineConfig::default() };
        // Only the due time decides here. What an ingest queues by itself has its own test.
        h.engine_cfg.max_inline_tail_bytes = 1 << 30;
        let (node_id, token) = h.create_node("policy", true, None).await;
        h.queued.clear();
        let name = format!("{platform:?}, {} KiB", h.engine_cfg.seal_tail_bytes / 1024);
        Self { h, platform, name, node_id, auth: format!("Bearer {token}"), offsets: BTreeMap::new() }
    }

    async fn all() -> Vec<Self> {
        let mut rigs = Vec::new();
        for platform in [Platform::Native, Platform::Edge] {
            for edge_config in [false, true] {
                rigs.push(Self::new(platform, edge_config).await);
            }
        }
        rigs
    }

    fn now(&self) -> i64 {
        self.h.clock.now_ms()
    }

    fn stream(&self, name: &str) -> StreamRow {
        self.h.meta.read(|r| catalog::get_stream_by_key(r, &key_of(name))).unwrap().unwrap()
    }

    fn segments(&self, name: &str) -> usize {
        let id = self.stream(name).id;
        self.h.meta.read(|r| catalog::list_segments(r, id)).unwrap().len()
    }

    fn sealed(&self, name: &str) -> bool {
        let row = self.stream(name);
        row.sealed_len == row.length
    }

    fn chunks(&self, name: &str) -> usize {
        let id = self.stream(name).id;
        self.h.meta.read(|r| catalog::list_tail_chunks(r, id)).unwrap().len()
    }

    async fn append(&mut self, name: &str, lines: Vec<String>) -> DispatchEffects {
        self.append_staged(name, lines, Vec::new()).await
    }

    /// Sends the next lines of a stream the way in which this platform gets them.
    async fn append_staged(&mut self, name: &str, lines: Vec<String>, staged_lines: Vec<StagedLineRef>) -> DispatchEffects {
        let offset = self.offsets.entry(name.to_owned()).or_default();
        let batch = Batch { client: None, streams: vec![stream_batch(name, *offset, lines, staged_lines)] };
        let sent = &batch.streams[0];
        *offset += sent.lines.iter().map(|l| l.len() + 1).sum::<usize>();
        *offset += sent.staged_lines.iter().map(|l| l.raw_bytes).sum::<usize>();
        let h = &self.h;
        let effects = match self.platform {
            Platform::Native => {
                let req = HttpRequest {
                    method: "POST".to_owned(),
                    rel_path: "/api/node/ingest/batch".to_owned(),
                    query: String::new(),
                    headers: vec![("authorization".to_owned(), self.auth.clone())],
                    body: serde_json::to_vec(&batch).unwrap(),
                    url_scheme: "https".to_owned(),
                    explicit_user_mount: false,
                    peer_ip: None,
                };
                let (resp, effects) = handle_http_request_with_ctx(
                    &h.worker_cfg, &h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems,
                    &h.prices, &h.ws, None, &HandlerContext::default(), UID, &req,
                )
                .await;
                assert_eq!(resp.status, 200, "{}: {}", self.name, body_str(&resp));
                effects
            }
            Platform::Edge => {
                let plan = do_ingest_heads(&h.meta, &IngestHeadsReq::from_batch(&batch)).unwrap();
                let on_intents = |rows: &[ObjectIntentRow]| {
                    do_register_intents(&h.meta, RegisterIntentsReq { intents: rows.to_vec() })
                };
                let prepared = match worker_prepare_ingest(
                    &h.engine_cfg, UID, &plan, &h.objs, &h.codec, &h.clock, &h.id_gen, batch, &on_intents, None,
                )
                .await
                .unwrap()
                {
                    PrepareOutcome::Prepared(p) => p,
                    other => panic!("{}: {other:?}", self.name),
                };
                let rpc = CommitBatchRpc::from_prepared(UID.into(), self.node_id.clone(), "Policy".into(), None, prepared);
                let body = serde_json::to_vec(&rpc).unwrap();
                let (resp, effects) =
                    do_commit_batch(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.prices, &h.sems, &body).await.unwrap();
                assert!(matches!(resp, CommitBatchRpcResp::Committed { .. }), "{}: {resp:?}", self.name);
                effects
            }
        };
        assert!(effects.warnings.is_empty(), "{}: {:?}", self.name, effects.warnings);
        assert_eq!(self.stream(name).length, self.offsets[name] as i64, "{}", self.name);
        effects
    }

    /// Prepares a batch that a test commits later, from inside a seal.
    async fn prepare(&self, name: &str, lines: Vec<String>) -> PreparedBatch {
        let h = &self.h;
        let batch = Batch { client: None, streams: vec![stream_batch(name, self.offsets[name], lines, Vec::new())] };
        match prepare_batch(&h.engine_cfg, UID, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, batch).await.unwrap() {
            PrepareOutcome::Prepared(p) => p,
            other => panic!("{}: {other:?}", self.name),
        }
    }

    fn commit(&self, meta: &impl Meta, prepared: &PreparedBatch) {
        let h = &self.h;
        let done =
            commit_batch_tx(meta, &h.engine_cfg, UID, &self.node_id, h.clock.now_ms(), &h.prices, &h.codec, prepared).unwrap();
        assert!(matches!(done, CommitOutcome::Committed(_)), "{}: {done:?}", self.name);
    }

    async fn run(&self) -> Run {
        self.run_with(&self.h.objs).await
    }

    /// One run of maintenance; on the Edge with every job that it sends.
    async fn run_with(&self, objs: &impl Objects) -> Run {
        let h = &self.h;
        match self.platform {
            Platform::Native => {
                let report = run_alarm_tick(
                    &h.engine_cfg, &h.meta, objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, UID,
                )
                .await
                .unwrap();
                Run { next_ms: report.next_alarm_ms, seals: report.seals_attempted }
            }
            Platform::Edge => {
                let (jobs, planned_ms) = self.plan();
                let mut asked = vec![planned_ms];
                let mut seals = 0;
                for job in jobs {
                    if matches!(job, JobMessage::Seal { .. }) {
                        seals += 1;
                        asked.extend(self.queue_worker_seals(&job, objs).await);
                    } else {
                        h.run_job_now(&job).await;
                    }
                }
                Run { next_ms: asked.into_iter().flatten().min(), seals }
            }
        }
    }

    /// The plan of the alarm: the jobs that it sends, and when it asks to run again.
    fn plan(&self) -> (Vec<JobMessage>, Option<i64>) {
        let plan = plan_alarm_jobs(&self.h.engine_cfg, &self.h.meta, self.now(), UID).unwrap();
        (plan.jobs, plan.next_alarm_ms)
    }

    /// Runs a seal as the queue worker does; returns the alarms that this asks for.
    async fn queue_worker_seals(&self, job: &JobMessage, objs: &impl Objects) -> [Option<i64>; 2] {
        let h = &self.h;
        let begun = do_job_begin(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.id_gen, &h.prices, job).unwrap();
        let begin_ms = begun.followup_alarm_ms(h.clock.now_ms());
        let JobBeginRpcResp::Seal { plan, .. } = begun else {
            return [begin_ms, None];
        };
        let permit = h.sems.try_acquire(MemOpClass::QueueSealSlice).unwrap();
        let on_intents = |rows: &[ObjectIntentRow]| {
            do_register_intents(&h.meta, RegisterIntentsReq { intents: rows.to_vec() })
        };
        let lease_id = plan.lease_id.clone().unwrap();
        let done = worker_execute_seal(
            &h.engine_cfg, UID, &plan, objs, &h.codec, &h.clock, &h.id_gen, &permit, &on_intents, &DoTail(&h.meta),
        )
        .await;
        let uid = UID.to_owned();
        let commit = match done {
            Ok(Some(commit)) => commit,
            Ok(None) => JobCommitRpcReq::SealRetryConcurrent { uid, stream_id: plan.stream_id, lease_id },
            Err(_) => JobCommitRpcReq::AbortLease { uid, lease_id, job: job.clone(), transient: false },
        };
        [begin_ms, do_job_commit(&h.engine_cfg, &h.meta, &h.clock, commit).unwrap().followup_alarm_ms]
    }

    /// Runs maintenance at every time at which the run before asked for it, and at no other, starting
    /// with `next_ms`, until it asks for a time after `until_ms`. Returns that time and the seals.
    async fn run_when_asked(&self, mut next_ms: Option<i64>, until_ms: i64) -> (Option<i64>, usize) {
        let mut seals = 0;
        let mut runs = 0;
        while let Some(at_ms) = next_ms.filter(|&at| at <= until_ms) {
            assert!(at_ms >= self.now(), "{}", self.name);
            self.h.clock.set(at_ms);
            let run = self.run().await;
            (next_ms, seals) = (run.next_ms, seals + run.seals);
            runs += 1;
            assert!(runs < 200, "{}: maintenance never rests", self.name);
        }
        (next_ms, seals)
    }

    /// `n` sessions with a short tail each, the first one appended to first.
    async fn sessions(&mut self, n: usize) -> Vec<String> {
        let names: Vec<String> = (0..n).map(|i| format!("s{i}")).collect();
        for name in &names {
            self.append(name, vec![header(name), note(40)]).await;
        }
        names
    }
}

/// The inline chunks of a tail, which the queue worker fetches from the Durable Object.
struct DoTail<'a>(&'a SqliteTestMeta);

impl SealInlineFetcher for DoTail<'_> {
    async fn fetch_inline_chunk(&self, stream_id: i64, start_off: u64) -> CoreResult<Option<Vec<u8>>> {
        let req = ReadTailChunkReq {
            stream_id,
            stream_key: String::new(),
            start_off,
            end_off: None,
            c_start: None,
            c_end: None,
        };
        Ok(match do_read_tail_chunk(self.0, &req)? {
            ReadTailChunkResp::Inline { bytes_b64, .. } => base64_decode(&bytes_b64),
            _ => None,
        })
    }
}

/// `run-..` is a herder journal, everything else a session.
fn kind_of(name: &str) -> (&'static str, &'static str) {
    if name.starts_with("run-") { ("herder", "herder-journal") } else { ("session", "session") }
}

fn key_of(name: &str) -> String {
    format!("{}:{name}", kind_of(name).0)
}

fn stream_batch(name: &str, offset: usize, lines: Vec<String>, staged_lines: Vec<StagedLineRef>) -> StreamBatch {
    StreamBatch {
        key: key_of(name),
        kind: kind_of(name).1.to_owned(),
        offset: offset as u64,
        lines,
        staged_lines,
        ..Default::default()
    }
}

/// The first line of a stream.
fn header(name: &str) -> String {
    if kind_of(name).0 == "herder" {
        json!({ "t": "run.started", "at": TS, "runId": name, "title": "a run" }).to_string()
    } else {
        session_hdr(name, TS, "/work/policy")
    }
}

/// A line of `bytes` bytes with its newline that no search finds, so that only seals ask for
/// maintenance.
fn note(bytes: usize) -> String {
    let empty = r#"{"type":"note","pad":""}"#;
    format!(r#"{{"type":"note","pad":"{}"}}"#, "x".repeat(bytes - 1 - empty.len()))
}

/// Lines of together `bytes` bytes, none longer than 64 KiB.
fn notes(bytes: usize) -> Vec<String> {
    let full = 64 * 1024;
    let mut sizes = vec![full; bytes / full];
    match bytes % full {
        0 => {}
        rest if rest < 64 => {
            *sizes.last_mut().unwrap() -= 64;
            sizes.push(rest + 64);
        }
        rest => sizes.push(rest),
    }
    sizes.into_iter().map(note).collect()
}

// =========================================================================
// AC-5: when a tail is sealed
// =========================================================================

#[tokio::test]
async fn audit_16_active_session_becomes_one_segment_when_it_is_idle() {
    for mut rig in Rig::all().await {
        let mut last = None;
        for n in 0..20 {
            let mut lines = vec![user_msg(&format!("m{n}"), TS, "x".repeat(900))];
            if n == 0 {
                lines.insert(0, header("s"));
            }
            rig.h.clock.advance(7 * SECOND_MS);
            rig.append("s", lines).await;
            last = rig.run().await.next_ms;
            assert_eq!(rig.segments("s"), 0, "{}: after batch {n}", rig.name);
        }
        // Nothing happens from here on but what the last run asked for.
        let written = rig.now();
        let (next, _) = rig.run_when_asked(last, written + IDLE_MS - 1).await;
        assert_eq!(rig.segments("s"), 0, "{}: still in use", rig.name);
        let (next, _) = rig.run_when_asked(next, written + IDLE_MS + MINUTE_MS).await;
        assert_eq!((rig.segments("s"), rig.sealed("s")), (1, true), "{}", rig.name);
        rig.run_when_asked(next, written + 6 * IDLE_MS).await;
        assert_eq!(rig.segments("s"), 1, "{}", rig.name);
    }
}

/// Without the search backlog of a session, whose flush asks for maintenance too.
#[tokio::test]
async fn audit_16_ingest_asks_for_the_time_at_which_its_tail_is_due() {
    for name in ["s", "run-1"] {
        for mut rig in Rig::all().await {
            let case = format!("{}: {name}", rig.name);
            // Not at a full minute, to which the due time is rounded up.
            rig.h.clock.advance(12_345);
            let effects = rig.append(name, vec![header(name), note(100)]).await;
            let due = rig.stream(name).seal_due_ms.unwrap();
            assert!((IDLE_MS..IDLE_MS + MINUTE_MS).contains(&(due - rig.now())) && due % MINUTE_MS == 0, "{case}");
            assert_eq!(effects.schedule_alarm_ms, Some(due), "{case}");
            assert!(effects.queued_jobs.is_empty(), "{case}");

            // A run in between seals nothing, and asks for the same time.
            rig.h.clock.advance(MINUTE_MS);
            let run = rig.run().await;
            assert_eq!((run.seals, run.next_ms.is_some_and(|t| t <= due)), (0, true), "{case}");
            let (_, seals) = rig.run_when_asked(Some(due), due).await;
            assert_eq!((seals, rig.segments(name), rig.sealed(name)), (1, 1, true), "{case}");
            assert_eq!(rig.stream(name).seal_due_ms, None, "{case}");
        }
    }
}

#[tokio::test]
async fn audit_16_tail_is_sealed_at_its_limit_in_bytes_and_not_a_byte_before() {
    for staged in [false, true] {
        for missing in [1, 0] {
            for mut rig in Rig::all().await {
                let case = format!("{}: {missing} bytes missing, staged: {staged}", rig.name);
                if staged {
                    rig.h.engine_cfg.max_stream_inline_bytes = 32;
                }
                let limit = rig.h.engine_cfg.seal_tail_bytes - missing;
                rig.append("s", vec![header("s")]).await;
                let left = limit - rig.offsets["s"];
                rig.append("s", notes(left / 2)).await;
                rig.h.clock.advance(SECOND_MS);
                let effects = rig.append("s", notes(left - left / 2)).await;
                assert_eq!(rig.offsets["s"], limit);
                let at_limit = missing == 0;
                assert_eq!(effects.schedule_alarm_ms == Some(rig.now()), at_limit, "{case}");
                let run = rig.run().await;
                assert_eq!((run.seals, rig.sealed("s")), (usize::from(at_limit), at_limit), "{case}");
            }
        }
    }
}

/// The object of a line that was sent on its own is compressed, but a read has to deliver the line.
#[tokio::test]
async fn audit_16_staged_line_counts_with_its_raw_size() {
    for missing in [1, 0] {
        for mut rig in Rig::all().await {
            let case = format!("{}: {missing} bytes missing", rig.name);
            rig.append("s", vec![header("s")]).await;
            let mut line = note(rig.h.engine_cfg.seal_tail_bytes - missing - rig.offsets["s"]).into_bytes();
            line.push(b'\n');
            let staged = StagedLineRef {
                staged_key: format!("u/{UID}/staging/line"),
                raw_bytes: line.len(),
                sha256: sha256_hex(&line),
            };
            rig.h.objs.insert(staged.staged_key.clone(), line);
            let effects = rig.append_staged("s", Vec::new(), vec![staged]).await;
            let stored = rig.h.query_i64("SELECT MAX(staged_bytes) FROM tail_chunks", &[]);
            assert!((1..1_024).contains(&stored), "{case}: {stored} bytes stored");
            let at_limit = missing == 0;
            assert_eq!(effects.schedule_alarm_ms == Some(rig.now()), at_limit, "{case}");
            rig.run().await;
            assert_eq!(rig.sealed("s"), at_limit, "{case}");
        }
    }
}

#[tokio::test]
async fn audit_16_tail_is_sealed_at_its_128th_chunk() {
    for name in ["s", "run-1"] {
        for mut rig in Rig::all().await {
            let case = format!("{}: {name}", rig.name);
            // The second round starts after a seal, where the chunks count from the beginning again.
            for round in 0..2 {
                for n in 1..=MAX_CHUNKS {
                    let line = if n == 1 && round == 0 { header(name) } else { note(60) };
                    let effects = rig.append(name, vec![line]).await;
                    assert_eq!(rig.chunks(name), n);
                    assert_eq!(effects.schedule_alarm_ms == Some(rig.now()), n == MAX_CHUNKS, "{case}: chunk {n}");
                    if n == MAX_CHUNKS - 1 {
                        assert_eq!(rig.run().await.seals, 0, "{case}");
                    }
                    rig.h.clock.advance(20);
                }
                assert_eq!(rig.run().await.seals, 1, "{case}");
                assert_eq!((rig.segments(name), rig.sealed(name)), (round + 1, true), "{case}");
            }
        }
    }
}

/// A client that got no answer sends its batch again. Only lines that are new were written now.
#[tokio::test]
async fn audit_16_batch_that_is_sent_again_does_not_postpone_the_seal() {
    for name in ["s", "run-1"] {
        for mut rig in Rig::all().await {
            let case = format!("{}: {name}", rig.name);
            let lines = vec![header(name), note(100), note(200)];
            rig.append(name, lines.clone()).await;
            let due = rig.stream(name).seal_due_ms.unwrap();

            rig.h.clock.advance(20 * MINUTE_MS);
            rig.offsets.insert(name.to_owned(), 0);
            let effects = rig.append(name, lines.clone()).await;
            assert_eq!(rig.stream(name).seal_due_ms, Some(due), "{case}");
            assert_eq!(effects.schedule_alarm_ms, Some(due), "{case}");

            // The same lines and one more.
            rig.offsets.insert(name.to_owned(), 0);
            rig.append(name, [lines, vec![note(300)]].concat()).await;
            let written = rig.now();
            let (next, seals) = rig.run_when_asked(Some(due), written + IDLE_MS - 1).await;
            assert_eq!((seals, rig.segments(name)), (0, 0), "{case}");
            rig.run_when_asked(next, written + IDLE_MS + MINUTE_MS).await;
            assert_eq!((rig.segments(name), rig.sealed(name)), (1, true), "{case}");
        }
    }
}

/// Sessions whose last lines came within one minute need as few runs as their number allows.
#[tokio::test]
async fn audit_16_sessions_of_one_minute_fall_due_together() {
    for mut rig in Rig::all().await {
        rig.h.clock.advance(MINUTE_MS - rig.now() % MINUTE_MS + 1);
        let names: Vec<String> = (0..30).map(|i| format!("s{i}")).collect();
        let mut asked = Vec::new();
        for name in &names {
            asked.extend(rig.append(name, vec![header(name), note(40)]).await.schedule_alarm_ms);
            rig.h.clock.advance(1_900);
        }
        let written = rig.now();
        let mut next = asked.into_iter().min();
        let mut seals_per_run = Vec::new();
        while let Some(at) = next.filter(|&at| at <= written + IDLE_MS + 2 * MINUTE_MS) {
            rig.h.clock.set(at);
            let run = rig.run().await;
            seals_per_run.push(run.seals);
            next = run.next_ms;
            assert!(seals_per_run.len() < 50, "{}: {seals_per_run:?}", rig.name);
        }
        seals_per_run.retain(|&n| n > 0);
        assert_eq!(seals_per_run, [8, 8, 8, 6], "{}", rig.name);
        assert!(names.iter().all(|n| rig.sealed(n)), "{}", rig.name);
    }
}

#[tokio::test]
async fn audit_16_change_of_metadata_does_not_postpone_the_seal() {
    for mut rig in Rig::all().await {
        rig.append("s", vec![header("s"), note(100)]).await;
        let due = rig.stream("s").seal_due_ms;
        rig.h.clock.advance(20 * MINUTE_MS);
        let mut batch = stream_batch("s", rig.offsets["s"], Vec::new(), Vec::new());
        batch.meta = Some(json!({ "project": "renamed" }));
        let h = &rig.h;
        let batch = Batch { client: None, streams: vec![batch] };
        let prepared =
            match prepare_batch(&h.engine_cfg, UID, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, batch).await.unwrap() {
                PrepareOutcome::Prepared(p) => p,
                other => panic!("{other:?}"),
            };
        rig.commit(&h.meta, &prepared);
        let row = rig.stream("s");
        assert!(row.meta.is_some_and(|m| m.contains("renamed")), "{}", rig.name);
        assert_eq!(row.seal_due_ms, due, "{}", rig.name);
    }
}

/// An ingest that queues the seal of a very long tail itself hands the stream out like the plan does.
#[tokio::test]
async fn audit_16_seal_that_an_ingest_queued_is_not_started_twice() {
    for mut rig in Rig::all().await {
        rig.h.engine_cfg.max_inline_tail_bytes = rig.h.engine_cfg.seal_tail_bytes;
        rig.append("s", vec![header("s")]).await;
        let effects = rig.append("s", notes(rig.h.engine_cfg.seal_tail_bytes)).await;
        let [(job @ JobMessage::Seal { .. }, None)] = effects.queued_jobs.as_slice() else {
            panic!("{}: {:?}", rig.name, effects.queued_jobs);
        };
        let handed_out = rig.now() + HANDOUT_MS;
        assert_eq!(effects.schedule_alarm_ms, Some(handed_out), "{}", rig.name);
        assert_eq!(rig.run().await.seals, 0, "{}", rig.name);
        if rig.platform == Platform::Edge {
            rig.queue_worker_seals(job, &rig.h.objs).await;
        } else {
            rig.h.run_job_now(job).await;
        }
        assert!(rig.sealed("s"), "{}", rig.name);
        let (_, seals) = rig.run_when_asked(Some(handed_out), handed_out).await;
        assert_eq!((seals, rig.segments("s")), (0, 1), "{}", rig.name);
    }
}

#[test]
fn audit_16_configuration_of_the_edge_differs_only_in_the_length_of_a_tail() {
    let (native, edge) = (EngineConfig::default(), EngineConfig::edge_default());
    assert_eq!((native.seal_tail_bytes, edge.seal_tail_bytes), (512 * 1024, 128 * 1024));
    assert_eq!(EngineConfig { seal_tail_bytes: native.seal_tail_bytes, ..edge.clone() }, native);

    let mut stored = serde_json::to_value(&edge).unwrap();
    assert_eq!(serde_json::from_value::<EngineConfig>(stored.clone()).unwrap(), edge);
    stored.as_object_mut().unwrap().remove("seal_tail_bytes").unwrap();
    assert_eq!(serde_json::from_value::<EngineConfig>(stored).unwrap(), native);

    // The code around it is compiled only for wasm32.
    let durable_object = include_str!("../src/durable_object.rs");
    assert_eq!(durable_object.matches("EngineConfig::edge_default()").count(), 3);
    assert!(!durable_object.contains("EngineConfig::default()"));
}

// =========================================================================
// AC-6: which streams are sealed, and when the next ones are
// =========================================================================

#[tokio::test]
async fn audit_16_due_streams_are_sealed_in_the_order_in_which_they_waited() {
    for mut rig in Rig::all().await {
        let names = rig.sessions(20).await;
        // The order of the last lines is the reverse of that of the ids.
        for name in names.iter().rev() {
            rig.h.clock.advance(2 * MINUTE_MS);
            rig.append(name, vec![note(40)]).await;
        }
        // Two were last written by a build that does not know the due time.
        for name in ["s1", "s4"] {
            rig.h.exec("UPDATE streams SET seal_due_ms = NULL WHERE key = ?1", &[SqlVal::Text(key_of(name))]);
        }
        let mut waiting: Vec<String> = ["s1", "s4"].map(str::to_owned).to_vec();
        waiting.extend(names.iter().rev().filter(|n| !["s1", "s4"].contains(&n.as_str())).cloned());

        rig.h.clock.advance(IDLE_MS + MINUTE_MS);
        for (n, expected) in [(0, 8), (1, 8), (2, 4)] {
            let run = rig.run().await;
            assert_eq!(run.seals, expected, "{}: run {n}", rig.name);
            let (sealed, left) = waiting.split_at(expected);
            assert!(sealed.iter().all(|s| rig.sealed(s)), "{}: run {n}", rig.name);
            assert!(!left.iter().any(|s| rig.sealed(s)), "{}: run {n}", rig.name);
            waiting = left.to_vec();
            let soon = rig.now() + SECOND_MS;
            assert_eq!(run.next_ms.is_some_and(|t| t <= soon), !waiting.is_empty(), "{}: {:?}", rig.name, run.next_ms);
            rig.h.clock.set(soon);
        }
    }
}

#[tokio::test]
async fn audit_16_streams_that_cannot_be_sealed_do_not_hold_up_the_others() {
    for mut rig in Rig::all().await {
        let names = rig.sessions(16).await;
        let (broken, healthy) = names.split_at(MAX_SEALS_PER_TICK);
        for name in broken {
            rig.h.exec(
                "UPDATE tail_chunks SET inline_bytes = zeroblob(length(inline_bytes)) WHERE stream_id = ?1",
                &[SqlVal::Int(rig.stream(name).id)],
            );
        }
        rig.h.clock.advance(IDLE_MS + MINUTE_MS);
        let run = rig.run().await;
        assert_eq!(run.seals, 8, "{}", rig.name);
        assert!(!names.iter().any(|n| rig.sealed(n)), "{}", rig.name);
        let soon = rig.now() + SECOND_MS;
        assert_eq!(run.next_ms, Some(soon), "{}", rig.name);
        rig.h.clock.set(soon);
        let run = rig.run().await;
        assert!(healthy.iter().all(|n| rig.sealed(n)), "{}", rig.name);
        assert!(run.next_ms.is_some_and(|t| t > soon + 20 * SECOND_MS), "{}: {:?}", rig.name, run.next_ms);

        // The broken ones are tried again until their third attempt, and then left alone.
        let (_, seals) = rig.run_when_asked(run.next_ms, soon + 60 * MINUTE_MS).await;
        assert_eq!(seals, 2 * broken.len(), "{}", rig.name);
        let quarantined = rig.h.query_i64("SELECT COUNT(*) FROM streams WHERE quarantined_at IS NOT NULL", &[]);
        assert_eq!(quarantined, 8, "{}", rig.name);
    }
}

#[tokio::test]
async fn audit_16_tail_of_several_slices_is_sealed_completely() {
    for mut rig in Rig::all().await {
        rig.append("s", vec![header("s")]).await;
        for _ in 0..5 {
            // A slice takes 1024 lines.
            rig.append("s", (0..500).map(|_| note(40)).collect()).await;
        }
        rig.h.clock.advance(IDLE_MS + MINUTE_MS);
        let start = rig.now();
        let (_, seals) = rig.run_when_asked(Some(start), start + 5 * SECOND_MS).await;
        assert_eq!((seals, rig.segments("s"), rig.sealed("s")), (3, 3, true), "{}", rig.name);
        assert_eq!(rig.stream("s").seal_due_ms, None, "{}", rig.name);
    }
}

/// The job loop of the native server queues a job again while its outcome says so.
#[tokio::test]
async fn audit_16_seal_job_goes_on_with_the_next_slice() {
    let mut rig = Rig::new(Platform::Native, false).await;
    rig.append("s", vec![header("s")]).await;
    for _ in 0..5 {
        rig.append("s", (0..500).map(|_| note(40)).collect()).await;
    }
    let job = JobMessage::Seal { uid: UID.to_owned(), stream_id: rig.stream("s").id, req_id: None };
    let mut slices = 0;
    loop {
        let outcome = rig.h.run_job_now(&job).await;
        assert!(matches!(outcome, JobRunOutcome::Seal(SealOutcome::Sealed { .. })), "{outcome:?}");
        slices += 1;
        if !job_outcome_needs_followup_alarm(&outcome) {
            break;
        }
    }
    assert_eq!((slices, rig.sealed("s")), (3, true));
}

#[tokio::test]
async fn audit_16_dispatched_seal_that_never_comes_back_is_handed_out_again() {
    for edge_config in [false, true] {
        let mut rig = Rig::new(Platform::Edge, edge_config).await;
        rig.sessions(1).await;
        rig.h.clock.advance(IDLE_MS + MINUTE_MS);
        let handed_out = rig.now();
        let seals = |jobs: Vec<JobMessage>| jobs.iter().filter(|j| matches!(j, JobMessage::Seal { .. })).count();
        let (jobs, mut next) = rig.plan();
        assert_eq!(seals(jobs), 1);
        // The message is lost. Every alarm that a plan asks for is served.
        loop {
            let at = next.expect("the stream still waits");
            assert!(at <= handed_out + HANDOUT_MS, "asked for {at}");
            rig.h.clock.set(at);
            let (jobs, asked) = rig.plan();
            let again = seals(jobs);
            assert_eq!(again, usize::from(at == handed_out + HANDOUT_MS), "{} ms later", at - handed_out);
            if again == 1 {
                break;
            }
            next = asked;
        }
    }
}

type Hook<'a> = Box<dyn FnOnce() + Send + 'a>;

/// Runs a hook at the first write, which is in the middle of a seal.
struct HookedObjects<'a> {
    inner: &'a common::MemoryTestObjects,
    on_put: Mutex<Option<Hook<'a>>>,
}

impl Objects for HookedObjects<'_> {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        self.inner.head_size(key).await
    }

    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        let hook = self.on_put.lock().unwrap().take();
        if let Some(hook) = hook {
            hook();
        }
        self.inner.put(key, data).await
    }

    async fn create_multipart(&self, _key: &str) -> ObjResult<String> {
        Err(ObjectsError::InvalidInput("no upload is that large here".to_owned()))
    }

    async fn upload_multipart_part(&self, key: &str, _: &str, _: u16, _: &[u8]) -> ObjResult<MultipartUploadedPart> {
        Err(ObjectsError::NotFound(key.to_owned()))
    }

    async fn complete_multipart(&self, key: &str, _: &str, _: &[MultipartUploadedPart]) -> ObjResult<()> {
        Err(ObjectsError::NotFound(key.to_owned()))
    }

    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        self.inner.abort_multipart(key, upload_id).await
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        self.inner.get_range(key, start, end_exclusive).await
    }

    async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> Result<()> + MaybeSend,
    {
        self.inner.get_stream(key, on_chunk).await
    }

    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        self.inner.delete_batch(keys).await
    }

    async fn list_page(&self, prefix: &str, cursor: Option<&str>, limit: usize) -> ObjResult<ObjectListPage> {
        self.inner.list_page(prefix, cursor, limit).await
    }
}

/// One slice takes the whole tail, whose seal then loses against the new line; or it takes a part, and
/// the new line belongs to the rest. Both ways the stream was written to a moment ago.
#[tokio::test]
async fn audit_16_line_that_arrives_during_a_seal_starts_the_idle_time_again() {
    for slices in [1, 2] {
        for mut rig in Rig::all().await {
            let case = format!("{}: {slices} slices", rig.name);
            rig.append("s", vec![header("s")]).await;
            for _ in 0..slices {
                rig.append("s", (0..600).map(|_| note(40)).collect()).await;
            }
            rig.h.clock.advance(IDLE_MS + MINUTE_MS);
            let late = rig.prepare("s", vec![note(40)]).await;
            let objs = HookedObjects {
                inner: &rig.h.objs,
                on_put: Mutex::new(Some(Box::new(|| rig.commit(&rig.h.meta, &late)))),
            };
            let run = rig.run_with(&objs).await;
            assert!(objs.on_put.lock().unwrap().is_none(), "{case}: nothing was written");
            assert_eq!((run.seals, rig.segments("s")), (1, slices - 1), "{case}");
            drop(objs);

            let written = rig.now();
            let (next, seals) = rig.run_when_asked(run.next_ms, written + IDLE_MS - 1).await;
            assert_eq!((seals, rig.sealed("s")), (0, false), "{case}");
            rig.run_when_asked(next, written + IDLE_MS + MINUTE_MS).await;
            assert_eq!((rig.segments("s"), rig.sealed("s")), (slices, true), "{case}");
        }
    }
}

/// As above, but the seal fails. The time of its next try must not replace that of the new line.
#[tokio::test]
async fn audit_16_line_that_arrives_during_a_failing_seal_starts_the_idle_time_again() {
    for for_good in [false, true] {
        for with_line in [false, true] {
            for mut rig in Rig::all().await {
                let case = format!("{}: for good: {for_good}, with a line: {with_line}", rig.name);
                rig.append("s", vec![header("s"), note(40)]).await;
                rig.h.clock.advance(IDLE_MS + MINUTE_MS);
                let late = rig.prepare("s", vec![note(40)]).await;
                {
                    let mut store = rig.h.objs.state.lock().unwrap();
                    (store.fail_next_put, store.fail_put_for_good) = (true, for_good);
                }
                let on_put: Hook = if with_line { Box::new(|| rig.commit(&rig.h.meta, &late)) } else { Box::new(|| ()) };
                let objs = HookedObjects { inner: &rig.h.objs, on_put: Mutex::new(Some(on_put)) };
                let run = rig.run_with(&objs).await;
                assert!(objs.on_put.lock().unwrap().is_none(), "{case}: nothing was written");
                assert!(!rig.h.objs.state.lock().unwrap().fail_next_put, "{case}: nothing failed");
                assert_eq!((run.seals, rig.segments("s")), (1, 0), "{case}");
                drop(objs);

                let failed = rig.now();
                let retry = match (with_line, rig.platform) {
                    (true, _) => IDLE_MS,
                    (false, Platform::Native) => MINUTE_MS,
                    (false, Platform::Edge) => HANDOUT_MS,
                };
                let (next, seals) = rig.run_when_asked(run.next_ms, failed + retry - 1).await;
                assert_eq!(seals, 0, "{case}");
                rig.run_when_asked(next, failed + retry + MINUTE_MS).await;
                assert_eq!((rig.segments("s"), rig.sealed("s")), (1, true), "{case}");
            }
        }
    }
}

/// The message arrives two seconds after the alarm that sent it, and then the queue worker dies: its
/// lease outlives the hand-out by these two seconds.
#[tokio::test]
async fn audit_16_seal_whose_worker_died_is_made_up_for() {
    for edge_config in [false, true] {
        let mut rig = Rig::new(Platform::Edge, edge_config).await;
        rig.sessions(1).await;
        rig.h.clock.advance(IDLE_MS + MINUTE_MS);
        let handed_out = rig.now();
        let (jobs, planned_ms) = rig.plan();
        let job = jobs.iter().find(|j| matches!(j, JobMessage::Seal { .. })).unwrap();
        rig.h.clock.advance(2 * SECOND_MS);
        let h = &rig.h;
        let begun = do_job_begin(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.id_gen, &h.prices, job).unwrap();
        assert!(matches!(begun, JobBeginRpcResp::Seal { .. }), "{begun:?}");
        let asked = [planned_ms, begun.followup_alarm_ms(rig.now())].into_iter().flatten().min();

        let (next, _) = rig.run_when_asked(asked, handed_out + HANDOUT_MS - 1).await;
        assert_eq!(rig.segments("s0"), 0, "{}: the worker may still live", rig.name);
        rig.run_when_asked(next, handed_out + 2 * HANDOUT_MS + 5 * SECOND_MS).await;
        assert_eq!((rig.segments("s0"), rig.sealed("s0")), (1, true), "{}", rig.name);
    }
}

/// Streams whose rows promise a tail that is not there: a seal finds nothing and changes nothing.
#[tokio::test]
async fn audit_16_streams_without_a_tail_to_seal_do_not_hold_up_the_others() {
    for mut rig in Rig::all().await {
        for i in 0..MAX_SEALS_PER_TICK {
            let key = SqlVal::Text(format!("session:empty{i}"));
            rig.h.exec("INSERT INTO streams (key, kind, length, line_count) VALUES (?1, 'session', 10, 1)", &[key]);
        }
        rig.append("s", vec![header("s"), note(40)]).await;
        rig.h.clock.advance(IDLE_MS + MINUTE_MS);

        let run = rig.run().await;
        assert_eq!((run.seals, rig.sealed("s")), (8, false), "{}", rig.name);
        let soon = rig.now() + SECOND_MS;
        assert_eq!(run.next_ms, Some(soon), "{}", rig.name);
        rig.h.clock.set(soon);
        let run = rig.run().await;
        assert_eq!((run.seals, rig.sealed("s")), (1, true), "{}", rig.name);
        assert!(run.next_ms.is_some_and(|t| t > soon + 30 * SECOND_MS), "{}: {:?}", rig.name, run.next_ms);
    }
}

/// A database that can be read and takes no write, as with a full disk.
struct FullDisk<'a>(&'a SqliteTestMeta);

impl Meta for FullDisk<'_> {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>,
    {
        self.0.read(f)
    }

    fn tx<F, R>(&self, _: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>,
    {
        bail!("database or disk is full")
    }
}

/// Neither the attempt nor the time of the next try can be stored, so every tick finds the same.
#[tokio::test]
async fn audit_16_database_that_takes_no_write_is_not_tried_again_at_once() {
    for streams in [1, 20] {
        let mut rig = Rig::new(Platform::Native, false).await;
        rig.sessions(streams).await;
        rig.h.clock.advance(IDLE_MS + MINUTE_MS);
        let h = &rig.h;
        for _ in 0..3 {
            let report = run_alarm_tick(
                &h.engine_cfg, &FullDisk(&h.meta), &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, UID,
            )
            .await
            .unwrap();
            assert_eq!((report.seals_attempted, report.sealed_count), (streams.min(MAX_SEALS_PER_TICK), 0));
            assert!(report.failures.iter().any(|f| f.step == "seal"), "{:?}", report.failures);
            assert_eq!(report.next_alarm_ms, Some(rig.now() + 30 * SECOND_MS), "{streams} streams");
            h.clock.advance(30 * SECOND_MS);
        }
        // Once there is room again the next tick seals.
        assert_eq!(rig.run().await.seals, streams.min(MAX_SEALS_PER_TICK));
        assert!(rig.sealed("s0"));
    }
}

/// 20 streams are due and the first 8 fail for good. The others get their turn at once if the failed
/// ones were moved on, and not if that failed too.
#[tokio::test]
async fn audit_16_failed_streams_count_as_progress_only_when_they_were_moved_on() {
    for (refused, next) in [("attempt_count", SECOND_MS), ("seal_due_ms", 30 * SECOND_MS)] {
        let mut rig = Rig::new(Platform::Native, false).await;
        rig.sessions(20).await;
        rig.h.exec("UPDATE tail_chunks SET inline_bytes = zeroblob(length(inline_bytes))", &[]);
        let refuse = format!(
            "CREATE TRIGGER refuse BEFORE UPDATE OF {refused} ON streams BEGIN SELECT RAISE(ABORT, 'injected'); END;"
        );
        rig.h.meta.tx(|tx| tx.execute_batch(&refuse)).unwrap();
        rig.h.clock.advance(IDLE_MS + MINUTE_MS);
        let due = due_now(&rig).len();
        let run = rig.run().await;
        assert_eq!((due, run.seals), (20, 8), "{refused}");
        assert_eq!(due_now(&rig).len(), if refused == "attempt_count" { 12 } else { 20 }, "{refused}");
        assert_eq!(run.next_ms, Some(rig.now() + next), "{refused}");
    }
}

/// Another run has taken the objects of the tails away. That is no failure of the streams and can go on
/// for ever, so those behind them wait for the interval of the loop.
#[tokio::test]
async fn audit_16_lost_races_are_no_progress() {
    let mut rig = Rig::new(Platform::Native, false).await;
    rig.h.engine_cfg.max_stream_inline_bytes = 32;
    rig.sessions(20).await;
    rig.h.objs.state.lock().unwrap().objects.clear();
    rig.h.clock.advance(IDLE_MS + MINUTE_MS);
    let run = rig.run().await;
    assert_eq!((run.seals, due_now(&rig).len()), (8, 12));
    assert!(run.next_ms.is_none_or(|t| t >= rig.now() + 30 * SECOND_MS), "{:?}", run.next_ms);
}

// =========================================================================
// A clock that was ahead
// =========================================================================

#[tokio::test]
async fn audit_16_due_time_of_a_clock_that_was_ahead_counts_as_due() {
    for ahead_ms in [DAY_MS, 40 * MINUTE_MS] {
        for mut rig in Rig::all().await {
            let case = format!("{}: {ahead_ms} ms ahead", rig.name);
            let now = rig.now();
            rig.h.clock.set(now + ahead_ms);
            rig.append("ahead", vec![header("ahead"), note(40)]).await;
            rig.h.clock.set(now);
            rig.append("recent", vec![header("recent"), note(40)]).await;

            let run = rig.run().await;
            assert_eq!((run.seals, rig.sealed("ahead"), rig.sealed("recent")), (1, true, false), "{case}");
            // The other one keeps its own time.
            let (next, seals) = rig.run_when_asked(run.next_ms, now + IDLE_MS - 1).await;
            assert_eq!((seals, rig.sealed("recent")), (0, false), "{case}");
            rig.run_when_asked(next, now + IDLE_MS + MINUTE_MS).await;
            assert!(rig.sealed("recent"), "{case}");
        }
    }
}

#[tokio::test]
async fn audit_16_failed_seal_of_a_clock_that_was_ahead_waits_for_its_next_try() {
    for for_good in [false, true] {
        for mut rig in Rig::all().await {
            let case = format!("{}: for good: {for_good}", rig.name);
            let now = rig.now();
            rig.h.clock.set(now + DAY_MS);
            rig.append("s", vec![header("s"), note(40)]).await;
            rig.h.clock.set(now);
            {
                let mut store = rig.h.objs.state.lock().unwrap();
                (store.fail_next_put, store.fail_put_for_good) = (true, for_good);
            }
            assert_eq!((rig.run().await.seals, rig.sealed("s")), (1, false), "{case}");
            assert!(!rig.h.objs.state.lock().unwrap().fail_next_put, "{case}: nothing failed");

            let retry = if rig.platform == Platform::Native { MINUTE_MS } else { HANDOUT_MS };
            for after in [0, SECOND_MS, 30 * SECOND_MS, retry - 1] {
                rig.h.clock.set(now + after);
                assert_eq!(rig.run().await.seals, 0, "{case}: {after} ms later");
            }
            rig.h.clock.set(now + retry);
            assert_eq!((rig.run().await.seals, rig.sealed("s")), (1, true), "{case}");
        }
    }
}

/// Whatever the second of the minute, also when the value of the append before it has to change by
/// 1 ms, and also for a run that began up to two minutes before the append.
#[tokio::test]
async fn audit_16_no_due_time_of_an_append_looks_like_that_of_a_wrong_clock() {
    let mut rig = Rig::new(Platform::Native, false).await;
    let minute = (rig.now() / MINUTE_MS + 1) * MINUTE_MS;
    rig.append("s", vec![header("s")]).await;
    let mut longest = 0;
    for past_minute in [0, 1, 2, 2, 3, 3, 1, 1, 30_000, 59_999, 59_999] {
        rig.h.clock.set(minute + past_minute);
        rig.append("s", vec![note(40)]).await;
        longest = longest.max(rig.stream("s").seal_due_ms.unwrap() - rig.now());
        for began in [rig.now(), rig.now() - 1, rig.now() - HANDOUT_MS] {
            let due = rig.h.meta.read(|r| catalog::list_seal_due_streams(r, began, 8)).unwrap();
            assert!(due.is_empty(), "{past_minute} ms after a full minute, seen from {began}");
        }
    }
    assert_eq!(longest, IDLE_MS + MINUTE_MS, "the longest that an append can set");
}

/// The seal takes ten minutes and fails, and a line arrived shortly before: seen from the start of the
/// tick its due time is far away, but it is right.
#[tokio::test]
async fn audit_16_line_that_arrives_late_in_a_slow_failing_seal_keeps_its_due_time() {
    for edge_config in [false, true] {
        let mut rig = Rig::new(Platform::Native, edge_config).await;
        rig.append("s", vec![header("s"), note(40)]).await;
        rig.h.clock.advance(IDLE_MS + MINUTE_MS);
        let late = rig.prepare("s", vec![note(40)]).await;
        rig.h.objs.state.lock().unwrap().fail_next_put = true;
        let on_put: Hook = Box::new(|| {
            rig.h.clock.advance(10 * MINUTE_MS);
            rig.commit(&rig.h.meta, &late);
        });
        let objs = HookedObjects { inner: &rig.h.objs, on_put: Mutex::new(Some(on_put)) };
        let run = rig.run_with(&objs).await;
        assert!(objs.on_put.lock().unwrap().is_none(), "{}: nothing was written", rig.name);
        drop(objs);
        assert_eq!((run.seals, rig.sealed("s")), (1, false), "{}", rig.name);
        assert!(rig.stream("s").seal_due_ms.unwrap() >= rig.now() + IDLE_MS, "{}", rig.name);
    }
}

/// One flush writes at most 4 MiB. While a rest is due the tick asks for the next one at once, and the
/// flag of a busy search stays until there is no rest.
#[tokio::test]
async fn audit_16_long_search_backlog_is_flushed_by_follow_ups() {
    for busy in [false, true] {
        let mut rig = Rig::new(Platform::Native, false).await;
        // Only the search backlog asks for maintenance here.
        rig.h.engine_cfg.seal_tail_bytes = 1 << 30;
        for batch in 0..8 {
            let name = format!("s{batch}");
            let text = |n: usize| format!("paragraph {n} of {batch} ").chars().cycle().take(33 * 1024).collect::<String>();
            let mut lines = vec![header(&name)];
            lines.extend((0..32).map(|n| user_msg(&format!("m{n}"), TS, text(n))));
            rig.append(&name, lines).await;
        }
        let left = |rig: &Rig| rig.h.query_i64("SELECT COALESCE(SUM(LENGTH(text)), 0) FROM search_hot", &[]);
        let flag = |rig: &Rig| {
            rig.h.meta.read(|r| catalog::get_u64_setting(r, SETTING_SEARCH_BUSY_FLUSH)).unwrap().unwrap_or(0) > 0
        };
        let trigger = rig.h.engine_cfg.flush_hot_bytes as i64;
        assert!(left(&rig) > 2 * trigger, "{} bytes", left(&rig));
        if busy {
            rig.h.meta.tx(|tx| Ok(request_search_busy_flush(tx)?)).unwrap();
        }

        let mut flushes = 0;
        loop {
            let before = left(&rig);
            let run = rig.run().await;
            let after = left(&rig);
            flushes += 1;
            assert!(after < before && flushes < 20, "busy: {busy}, flush {flushes}: {before} -> {after} bytes");
            assert_eq!(flag(&rig), busy && after > 0, "busy: {busy}, flush {flushes}, {after} bytes left");
            let soon = rig.now() + SECOND_MS;
            let goes_on = run.next_ms.is_some_and(|t| t <= soon);
            if after >= trigger || (busy && after > 0) {
                assert!(goes_on, "busy: {busy}, {after} bytes left, asked for {:?}", run.next_ms);
            }
            if !goes_on {
                break;
            }
            rig.h.clock.set(soon);
        }
        assert!(flushes >= 2, "busy: {busy}: {flushes} flushes");
        // Without the flag the rest is too short for a flush before the idle time.
        assert_eq!(left(&rig) == 0, busy, "{} bytes left", left(&rig));
    }
}

// =========================================================================
// Random histories
// =========================================================================

struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        // SplitMix64.
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        (z ^ (z >> 31)) % n
    }

    fn pick<T: Copy>(&mut self, of: &[T]) -> T {
        of[self.below(of.len() as u64) as usize]
    }
}

/// What the rules say about one stream.
#[derive(Clone, Debug)]
struct Expected {
    written_ms: i64,
    /// The last lines came from a build that does not know the due time.
    unknown: bool,
    /// Its last message was lost at this time.
    lost_ms: Option<i64>,
}

struct History {
    rig: Rig,
    rng: Rng,
    streams: BTreeMap<String, Expected>,
    /// The one alarm: the earliest time that anybody asked for since the last run.
    alarm_ms: Option<i64>,
    /// Counts by which rule streams were sealed: long, many chunks, idle, unknown.
    reasons: [usize; 4],
    log: Vec<String>,
}

impl History {
    fn ask(&mut self, at_ms: Option<i64>) {
        self.alarm_ms = self.alarm_ms.into_iter().chain(at_ms).min();
    }

    /// `[long, many chunks, idle, unknown]`: the reasons for which the tail may be sealed now.
    fn reasons(&self, name: &str) -> [bool; 4] {
        let (row, expected) = (self.rig.stream(name), &self.streams[name]);
        [
            (row.length - row.sealed_len) as usize >= self.rig.h.engine_cfg.seal_tail_bytes,
            self.rig.chunks(name) >= MAX_CHUNKS,
            self.rig.now() - expected.written_ms >= IDLE_MS,
            expected.unknown,
        ]
    }

    async fn write(&mut self) {
        let name = self.rng.pick(&["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "run-0", "run-1"]);
        let limit = self.rig.h.engine_cfg.seal_tail_bytes;
        let (batches, bytes) = self.rng.pick(&[(1, 100), (1, 100), (3, 1_000), (140, 60), (1, limit / 3), (2, limit / 2)]);
        let earlier = self.streams.contains_key(name) && self.rng.below(6) == 0;
        self.log.push(format!("{}: {name} gets {batches} * {bytes} bytes, earlier build: {earlier}", self.rig.now()));
        for _ in 0..batches {
            let mut lines = if bytes > 64 { notes(bytes) } else { vec![note(bytes)] };
            if !self.rig.offsets.contains_key(name) {
                lines.insert(0, header(name));
            }
            if earlier {
                self.rig.append_by_earlier_build(name, lines).await;
                // This build starts again and looks within its longest interval.
                restart(&self.rig.h);
                self.ask(Some(self.rig.now() + 30 * SECOND_MS));
            } else {
                let effects = self.rig.append(name, lines).await;
                assert!(effects.queued_jobs.is_empty());
                self.ask(effects.schedule_alarm_ms);
            }
            let written_ms = self.rig.now();
            self.streams.insert(name.to_owned(), Expected { written_ms, unknown: earlier, lost_ms: None });
            self.rig.h.clock.advance(self.rng.pick(&[0, 0, 1, 15]));
        }
    }

    /// One run at the time of the alarm. On the Edge a message is lost now and then.
    async fn run(&mut self, lossy: bool) {
        let names: Vec<String> = self.streams.keys().cloned().collect();
        let before: Vec<_> = names.iter().map(|n| (self.rig.segments(n), self.reasons(n))).collect();
        self.alarm_ms = None;
        if self.rig.platform == Platform::Edge {
            let (jobs, planned_ms) = self.rig.plan();
            self.ask(planned_ms);
            for job in jobs {
                let JobMessage::Seal { stream_id, .. } = &job else {
                    self.rig.h.run_job_now(&job).await;
                    continue;
                };
                if lossy && self.rng.below(5) == 0 {
                    let name = names.iter().find(|n| self.rig.stream(n).id == *stream_id).unwrap();
                    self.log.push(format!("{}: the message for {name} is lost", self.rig.now()));
                    self.streams.get_mut(name).unwrap().lost_ms = Some(self.rig.now());
                    continue;
                }
                for at in self.rig.queue_worker_seals(&job, &self.rig.h.objs).await {
                    self.ask(at);
                }
            }
        } else {
            let run = self.rig.run().await;
            self.ask(run.next_ms);
        }
        for (name, (segments, reasons)) in names.iter().zip(before) {
            if self.rig.segments(name) > segments {
                self.log.push(format!("{}: {name} is sealed, {reasons:?}", self.rig.now()));
                assert!(reasons.contains(&true), "{} was sealed too early: {}", name, self.story());
                assert!(self.rig.sealed(name), "{name}: these tails fit into one slice: {}", self.story());
                for (count, holds) in self.reasons.iter_mut().zip(reasons) {
                    *count += usize::from(holds);
                }
            }
        }
    }

    /// Passes `ms` during which only the alarm starts maintenance, and then looks for a stream that
    /// should have been sealed by now.
    async fn pass(&mut self, ms: i64, lossy: bool) {
        let until = self.rig.now() + ms;
        let mut runs = 0;
        while let Some(at) = self.alarm_ms.filter(|&at| at <= until) {
            self.rig.h.clock.set(at.max(self.rig.now()));
            self.run(lossy).await;
            runs += 1;
            assert!(runs < 400, "maintenance never rests: {}", self.story());
        }
        self.rig.h.clock.set(until);
        // Two runs, a second apart, take all of these streams.
        let slack = 5 * SECOND_MS;
        for name in self.streams.keys().filter(|n| !self.rig.sealed(n)) {
            let expected = &self.streams[name];
            let [long, many, _, unknown] = self.reasons(name);
            let due = expected.written_ms
                + if unknown { 30 * SECOND_MS } else if long || many { 0 } else { IDLE_MS + MINUTE_MS };
            let due = due.max(expected.lost_ms.map_or(0, |lost| lost + HANDOUT_MS));
            assert!(until <= due + slack, "{name} waits since {due}: {}", self.story());
        }
    }

    fn story(&self) -> String {
        format!("{} at {}\n{}", self.rig.name, self.rig.now(), self.log.join("\n"))
    }
}

/// Whatever is written when, and also when messages are lost: no stream is sealed before one of the
/// three limits is reached, and each is soon after, although only the times that were asked for start
/// maintenance.
#[tokio::test]
async fn audit_16_random_histories_seal_no_stream_early_and_none_late() {
    let mut reasons = [0; 4];
    for (platform, edge_config, seeds) in
        [(Platform::Native, true, 3), (Platform::Edge, true, 3), (Platform::Native, false, 1), (Platform::Edge, false, 1)]
    {
        for seed in 0..seeds {
            let mut rig = Rig::new(platform, edge_config).await;
            rig.name = format!("{}, seed {seed}", rig.name);
            let mut history = History {
                rig, rng: Rng(seed), streams: BTreeMap::new(), alarm_ms: None, reasons: [0; 4], log: Vec::new(),
            };
            for _ in 0..40 {
                history.write().await;
                let ms = history.rng.pick(&[0, 10, 700, 3_000, 20_000, 60_000, 180_000, 10 * MINUTE_MS, 31 * MINUTE_MS]);
                history.pass(ms, true).await;
            }
            history.pass(IDLE_MS + 5 * MINUTE_MS, false).await;
            for name in history.streams.keys() {
                let row = history.rig.stream(name);
                assert_eq!((row.sealed_len, row.quarantined_at), (row.length, None), "{name}: {}", history.story());
                let segments = history.rig.h.meta.read(|r| catalog::list_segments(r, row.id)).unwrap();
                let mut end = 0;
                for segment in &segments {
                    assert_eq!(segment.start_off, end, "{name}: {}", history.story());
                    end = segment.end_off;
                }
                assert_eq!(end, row.length, "{name}: {}", history.story());
            }
            for (sum, n) in reasons.iter_mut().zip(history.reasons) {
                *sum += n;
            }
        }
    }
    assert!(reasons.iter().all(|&n| n >= 10), "the histories reach every rule: {reasons:?}");
}

// =========================================================================
// Databases of this build and of earlier ones
// =========================================================================

fn restart(h: &WorkerHarness) {
    h.meta.tx(|tx| init_schema(tx)).unwrap();
}

/// Makes the database one that a build before the due time has created.
fn forget_due_times(h: &WorkerHarness) {
    h.meta
        .tx(|tx| {
            tx.execute_batch(
                "DROP TRIGGER streams_seal_due_unknown;
                 DROP INDEX streams_seal_due;
                 ALTER TABLE streams DROP COLUMN seal_due_ms;",
            )?;
            catalog::delete_setting(tx, COLUMN_KEY)
        })
        .unwrap();
}

/// `(column, key, index, trigger)`, of which each is there at most once.
fn due_time_parts(h: &WorkerHarness) -> [i64; 4] {
    let count = |sql: &str| h.query_i64(sql, &[]);
    [
        count("SELECT COUNT(*) FROM pragma_table_info('streams') WHERE name = 'seal_due_ms'"),
        count("SELECT COUNT(*) FROM settings WHERE key = 'migration:streams_seal_due_ms'"),
        count("SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'streams_seal_due'"),
        count("SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name = 'streams_seal_due_unknown'"),
    ]
}

fn assert_current(h: &WorkerHarness) {
    assert_eq!(due_time_parts(h), [1; 4]);
    let version = h.meta.read(|r| catalog::get_u64_setting(r, catalog::SETTING_SCHEMA_VERSION)).unwrap();
    assert_eq!(version, Some(1));
}

fn due_now(rig: &Rig) -> Vec<i64> {
    rig.h.meta.read(|r| catalog::list_seal_due_streams(r, rig.now(), 100)).unwrap()
}

/// A database as a build before the due time writes to it: its statements do not name the column.
struct EarlierBuild<'a>(&'a SqliteTestMeta);

struct EarlierTx<'a>(&'a mut dyn MetaTx);

impl MetaRead for EarlierTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        self.0.query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        self.0.query_opt(sql, params)
    }
}

impl MetaTx for EarlierTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        if sql.contains("SET length") {
            assert!(sql.contains("seal_due_ms"), "{sql}");
            let sql = "UPDATE streams
                SET length = ?2, line_count = ?3, meta = COALESCE(?4, meta), fold = ?5, fold_off = ?6
                WHERE id = ?1";
            return self.0.execute(sql, &params[..6]);
        }
        assert!(!sql.contains("seal_due_ms"), "{sql}");
        self.0.execute(sql, params)
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.0.execute_batch(sql)
    }
}

impl Meta for EarlierBuild<'_> {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>,
    {
        self.0.read(f)
    }

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>,
    {
        self.0.tx(|tx| f(&mut EarlierTx(tx)))
    }
}

impl Rig {
    async fn append_by_earlier_build(&mut self, name: &str, lines: Vec<String>) {
        self.offsets.entry(name.to_owned()).or_default();
        let sent: usize = lines.iter().map(|l| l.len() + 1).sum();
        let prepared = self.prepare(name, lines).await;
        self.commit(&EarlierBuild(&self.h.meta), &prepared);
        *self.offsets.get_mut(name).unwrap() += sent;
    }
}

#[tokio::test]
async fn audit_16_new_database_has_the_due_time() {
    let rig = Rig::new(Platform::Native, false).await;
    assert_current(&rig.h);
    restart(&rig.h);
    assert_current(&rig.h);
}

#[tokio::test]
async fn audit_16_streams_of_an_earlier_database_are_due_at_once() {
    for mut rig in Rig::all().await {
        let names = rig.sessions(3).await;
        rig.h.clock.advance(IDLE_MS + MINUTE_MS);
        rig.run().await;
        // One segment each, and a new tail for two of them.
        for name in &names[..2] {
            rig.append(name, vec![note(40)]).await;
        }
        forget_due_times(&rig.h);
        assert_eq!(due_time_parts(&rig.h), [0; 4]);

        for _ in 0..2 {
            restart(&rig.h);
            assert_current(&rig.h);
            assert_eq!(due_now(&rig), [rig.stream("s0").id, rig.stream("s1").id], "{}", rig.name);
        }
        assert_eq!(rig.run().await.seals, 2, "{}", rig.name);
        assert_eq!(names.iter().map(|n| rig.segments(n)).collect::<Vec<_>>(), [2, 2, 1], "{}", rig.name);
        assert!(names.iter().all(|n| rig.sealed(n)), "{}", rig.name);
    }
}

#[tokio::test]
async fn audit_16_append_of_an_earlier_build_is_due_at_once() {
    for mut rig in Rig::all().await {
        rig.sessions(1).await;
        rig.h.clock.advance(IDLE_MS + MINUTE_MS);
        rig.run().await;
        assert!(rig.sealed("s0"));
        rig.append("recent", vec![header("recent"), note(40)]).await;
        assert!(rig.stream("recent").seal_due_ms.is_some() && due_now(&rig).is_empty(), "{}", rig.name);

        // After a rollback: a stream that was sealed, one that has a due time, and a new one.
        rig.append_by_earlier_build("s0", vec![note(40)]).await;
        rig.append_by_earlier_build("recent", vec![note(40)]).await;
        rig.append_by_earlier_build("new", vec![header("new"), note(40)]).await;
        restart(&rig.h);
        assert_current(&rig.h);
        let names = ["s0", "recent", "new"];
        assert_eq!(due_now(&rig), names.map(|n| rig.stream(n).id), "{}", rig.name);

        // The next line that this build appends starts the idle time.
        rig.append("recent", vec![note(40)]).await;
        let due = rig.stream("recent").seal_due_ms.unwrap();
        assert!(due - rig.now() >= IDLE_MS, "{}", rig.name);
        assert_eq!(rig.run().await.seals, 2, "{}", rig.name);
        assert_eq!(names.map(|n| rig.sealed(n)), [true, false, true], "{}", rig.name);
        rig.run_when_asked(Some(due), due).await;
        assert!(rig.sealed("recent"), "{}", rig.name);
    }
}

/// Statements of a build that does not know the column, against a stream that this build gave a due
/// time. Only a longer stream was written to, and no statement counts a row more than before.
#[tokio::test]
async fn audit_16_only_an_append_of_an_earlier_build_clears_the_due_time() {
    let upsert = "INSERT INTO streams (key, kind, length, line_count) VALUES ('session:s0', 'session', 5000, 9)
                  ON CONFLICT (key) DO UPDATE SET length = excluded.length, line_count = excluded.line_count";
    let cases = [
        ("UPDATE streams SET length = length + 10, line_count = line_count + 1 WHERE key = 'session:s0'", 1, true),
        ("UPDATE streams SET length = length + 10, sealed_len = length WHERE key = 'session:s0'", 1, true),
        (upsert, 1, true),
        ("UPDATE streams SET length = length + 10", 3, true),
        ("UPDATE streams SET length = length, meta = '{}' WHERE key = 'session:s0'", 1, false),
        ("UPDATE streams SET sealed_len = 1, sealed_seq = 1 WHERE key = 'session:s0'", 1, false),
        ("UPDATE streams SET attempt_count = attempt_count + 1 WHERE key = 'session:s0'", 1, false),
        ("UPDATE streams SET quarantined_at = 1 WHERE key = 'session:s0'", 1, false),
    ];
    for (sql, rows, clears) in cases {
        let mut rig = Rig::new(Platform::Native, false).await;
        rig.sessions(3).await;
        let due = rig.stream("s0").seal_due_ms;
        assert!(due.is_some());
        assert_eq!(rig.h.meta.tx(|tx| tx.execute(sql, &[])).unwrap(), rows, "{sql}");
        assert_eq!(rig.stream("s0").seal_due_ms, if clears { None } else { due }, "{sql}");
        assert_eq!(rig.stream("s1").seal_due_ms.is_none(), rows == 3, "{sql}");
    }

    // It seals the stream and appends again: the time from before the seal is still there, and wrong.
    let mut rig = Rig::new(Platform::Native, false).await;
    rig.sessions(1).await;
    rig.h.exec("UPDATE streams SET sealed_len = length", &[]);
    assert!(rig.stream("s0").seal_due_ms.is_some() && due_now(&rig).is_empty());
    rig.h.exec("UPDATE streams SET length = length + 10", &[]);
    assert_eq!(due_now(&rig), [rig.stream("s0").id]);
}

/// Runs the `ALTER` and then reports that it failed.
struct FailingAlter<'a>(&'a mut dyn MetaTx);

impl MetaRead for FailingAlter<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        self.0.query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        self.0.query_opt(sql, params)
    }
}

impl MetaTx for FailingAlter<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        self.0.execute(sql, params)
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.0.execute_batch(sql)?;
        if sql.contains("ALTER TABLE") {
            bail!("injected failure");
        }
        Ok(())
    }
}

#[tokio::test]
async fn audit_16_failed_migration_leaves_nothing_behind() {
    let mut rig = Rig::new(Platform::Native, false).await;
    rig.sessions(1).await;
    forget_due_times(&rig.h);

    let failed = rig.h.meta.tx(|tx| init_schema(&mut FailingAlter(tx)));
    assert!(failed.unwrap_err().to_string().contains("injected failure"));
    assert_eq!(due_time_parts(&rig.h), [0; 4], "after a failed ALTER");

    let refuse_key = format!(
        "CREATE TRIGGER refuse_key BEFORE INSERT ON settings WHEN NEW.key = '{COLUMN_KEY}'
         BEGIN SELECT RAISE(ABORT, 'refused'); END;"
    );
    rig.h.meta.tx(|tx| tx.execute_batch(&refuse_key)).unwrap();
    let failed = rig.h.meta.tx(|tx| init_schema(tx));
    assert!(failed.unwrap_err().to_string().contains("refused"));
    assert_eq!(due_time_parts(&rig.h), [0; 4], "without the key");

    rig.h.exec("DROP TRIGGER refuse_key", &[]);
    restart(&rig.h);
    assert_current(&rig.h);
    assert_eq!(due_now(&rig), [rig.stream("s0").id]);
}

/// Every append of this build changes the due time, even to that of the append before it: were one
/// left unchanged, the trigger would take it for one of an earlier build and clear it.
#[tokio::test]
async fn audit_16_no_append_of_this_build_looks_like_one_of_an_earlier_build() {
    let mut rig = Rig::new(Platform::Native, false).await;
    let start = rig.now();
    // Both sessions stay below 128 chunks.
    rig.sessions(2).await;
    let mut unchanged_deadlines = 0;
    for n in 0..200_i64 {
        // Forward, not at all, and back again, within one minute.
        rig.h.clock.set(start + [0, 0, 7, 7, 3, 59_000][n as usize % 6] + n / 6);
        let name = format!("s{}", n % 2);
        let before = rig.stream(&name).seal_due_ms;
        rig.append(&name, vec![note(40)]).await;
        let after = rig.stream(&name).seal_due_ms;
        let wait = after.unwrap_or_else(|| panic!("append {n} cleared the due time")) - rig.now();
        assert!((IDLE_MS - 1..=IDLE_MS + MINUTE_MS + 1).contains(&wait), "append {n}: {wait} ms");
        assert_ne!(before, after, "append {n}");
        unchanged_deadlines += i64::from(before.unwrap().abs_diff(after.unwrap()) == 1);
    }
    assert!(unchanged_deadlines > 50, "only {unchanged_deadlines} appends had the deadline of the one before");
}

// =========================================================================
// What is read
// =========================================================================

/// Passes reads on and keeps their statements.
struct Recorder<'a> {
    inner: &'a dyn MetaRead,
    seen: Mutex<Vec<(String, Vec<SqlVal>)>>,
}

impl Recorder<'_> {
    fn record(&self, sql: &str, params: &[SqlVal]) {
        self.seen.lock().unwrap().push((sql.to_owned(), params.to_vec()));
    }
}

impl MetaRead for Recorder<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        self.record(sql, params);
        self.inner.query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        self.record(sql, params);
        self.inner.query_opt(sql, params)
    }
}

/// The steps of the query plan of every statement that `f` reads with.
fn query_plans(h: &WorkerHarness, f: impl Fn(&dyn MetaRead) -> Result<()>) -> Vec<(String, Vec<String>)> {
    h.meta
        .read(|r| {
            let recorder = Recorder { inner: r, seen: Mutex::default() };
            f(&recorder)?;
            let seen = recorder.seen.into_inner().unwrap();
            seen.into_iter()
                .map(|(sql, params)| {
                    let steps = r.query(&format!("EXPLAIN QUERY PLAN {sql}"), &params)?;
                    Ok((sql, steps.iter().map(|s| Ok(s.get_str(3)?.to_owned())).collect::<Result<_>>()?))
                })
                .collect()
        })
        .unwrap()
}

#[tokio::test]
async fn audit_16_choosing_and_planning_a_seal_walk_no_table() {
    let mut rig = Rig::new(Platform::Native, false).await;
    rig.sessions(1).await;
    let id = rig.stream("s0").id;
    // 1,000 segments before the tail, and 1,000 other streams of each kind.
    let length = rig.stream("s0").length;
    rig.h
        .meta
        .tx(|tx| {
            tx.execute(
                "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 999)
                 INSERT INTO segments (stream_id, start_off, end_off, start_seq, end_seq, object, sidecar)
                 SELECT ?1, i * 10, i * 10 + 10, i, i + 1, 'object' || i, 'sidecar' || i FROM n",
                &[SqlVal::Int(id)],
            )?;
            tx.execute("UPDATE tail_chunks SET start_off = start_off + 10000, end_off = end_off + 10000", &[])?;
            tx.execute(
                "UPDATE streams SET length = ?2, sealed_len = 10000, sealed_seq = 1000, line_count = 1002 WHERE id = ?1",
                &[SqlVal::Int(id), SqlVal::Int(length + 10_000)],
            )?;
            tx.execute(
                "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 2999)
                 INSERT INTO streams (key, kind, length, sealed_len, seal_due_ms)
                 SELECT 'session:x' || i, 'session', 10, 10 * (i % 3 = 0), CASE WHEN i % 3 = 1 THEN 1000 + i END FROM n",
                &[],
            )?;
            tx.execute_batch("ANALYZE;")
        })
        .unwrap();

    let plans = query_plans(&rig.h, |r| {
        assert_eq!(catalog::list_seal_due_streams(r, 2_000, 1_200)?.len(), 1_200);
        assert_eq!(catalog::next_seal_due_ms(r, 2_000)?, Some(2_003));
        assert_eq!(catalog::min_tail_chunk_seq(r, id)?, Some(0));
        assert_eq!(catalog::last_segment_before(r, id, 10_000)?.unwrap().sidecar, "sidecar999");
        Ok(())
    });
    assert_eq!(plans.len(), 5);
    for (sql, steps) in &plans {
        assert!(steps.len() == 1 && steps[0].starts_with("SEARCH"), "{sql}: {steps:?}");
    }
    for (sql, steps) in &plans[..3] {
        assert!(steps[0].contains("INDEX streams_seal_due"), "{sql}: {steps:?}");
    }

    let plans = query_plans(&rig.h, |r| {
        let plan = plan_seal(r, id, usize::MAX, usize::MAX, 500, true)?.unwrap();
        assert_eq!(plan.prev_sidecar.as_deref(), Some("sidecar999"));
        Ok(())
    });
    assert!(plans.iter().any(|(sql, _)| sql.contains("FROM segments")));
    for (sql, steps) in &plans {
        assert!(steps.iter().all(|s| s.starts_with("SEARCH")), "{sql}: {steps:?}");
    }
}

/// A checkpoint that is not that of the lines before the tail would give wrong turns.
#[tokio::test]
async fn audit_16_seal_refuses_a_gap_before_the_tail() {
    let mut rig = Rig::new(Platform::Native, false).await;
    rig.sessions(1).await;
    rig.h.clock.advance(IDLE_MS + MINUTE_MS);
    rig.run().await;
    rig.append("s0", vec![note(40)]).await;
    let id = rig.stream("s0").id;
    let plan = || rig.h.meta.read(|r| Ok(plan_seal(r, id, 1 << 20, 1_024, 500, true)?));
    assert!(plan().unwrap().unwrap().prev_sidecar.is_some());
    for broken in ["UPDATE segments SET end_off = end_off - 1", "DELETE FROM segments"] {
        rig.h.exec(broken, &[]);
        let err = plan().unwrap_err().to_string();
        assert!(err.contains("storage inconsistency") && err.contains("last segment"), "{broken}: {err}");
    }
}

fn assistant(n: usize, pad: usize) -> String {
    json!({
        "type": "message", "id": format!("a{n}"), "timestamp": TS,
        "message": {
            "role": "assistant", "provider": "anthropic", "model": "claude-sonnet-4", "stopReason": "stop",
            "content": [
                { "type": "text", "text": format!("answer {n} {}", "y".repeat(pad)) },
                { "type": "toolCall", "id": format!("call{n}"), "name": "bash", "arguments": { "command": "ls" } },
            ],
            "usage": { "input": 100, "output": 50, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.001 } },
        },
    })
    .to_string()
}

fn tool_result(n: usize) -> String {
    json!({
        "type": "message", "id": format!("r{n}"), "timestamp": TS,
        "message": {
            "role": "toolResult", "toolCallId": format!("call{n}"), "toolName": "bash", "isError": false,
            "content": [{ "type": "text", "text": "ok" }],
        },
    })
    .to_string()
}

#[tokio::test]
async fn audit_16_session_reads_the_same_before_and_after_its_tail_is_sealed() {
    for mut rig in Rig::all().await {
        rig.h.engine_cfg.max_inline_tail_bytes = EngineConfig::default().max_inline_tail_bytes;
        let limit = rig.h.engine_cfg.seal_tail_bytes;
        // A chunk for the header and 126 for turns, together just below both limits.
        rig.append("s", vec![header("s")]).await;
        let turn = |n: usize, pad: usize| {
            vec![user_msg(&format!("u{n}"), TS, format!("question {n}")), assistant(n, pad), tool_result(n)]
        };
        let chunks = MAX_CHUNKS - 2;
        let bare: usize = turn(100, 0).iter().map(|l| l.len() + 1).sum();
        let pad = (limit - rig.offsets["s"]) / chunks - bare;
        for n in 0..chunks {
            rig.append("s", turn(n, pad)).await;
        }
        let tail = rig.offsets["s"];
        assert!(tail < limit && tail > limit - limit / 50, "{}: {tail} of {limit} bytes", rig.name);
        assert_eq!((rig.chunks("s"), rig.run().await.seals), (MAX_CHUNKS - 1, 0), "{}", rig.name);

        let paths = ["turns?limit=500", "trace", "entries?limit=500"].map(|p| format!("/api/v1/sessions/s/{p}"));
        let mut before = Vec::new();
        for path in &paths {
            let resp = rig.h.get(path).await;
            assert_eq!(resp.status, 200, "{}: {}", rig.name, body_str(&resp));
            before.push(body_str(&resp));
        }
        assert!(before[0].contains("question 125"), "{}", rig.name);
        let settled = rig.now() + IDLE_MS + MINUTE_MS;
        rig.run_when_asked(Some(settled), settled + 5 * SECOND_MS).await;
        assert!(rig.sealed("s"), "{}", rig.name);
        for (path, before) in paths.iter().zip(before) {
            assert_eq!(body_str(&rig.h.get(path).await), before, "{}: {path}", rig.name);
        }
    }
}
