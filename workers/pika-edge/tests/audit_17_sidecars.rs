//! Opening a session reads its sidecars up to six at a time. The answer is that of a sequential read, and a memory pool
//! without room for the additional sidecars makes the read sequential instead of failing it.

mod common;

use common::{WorkerHarness, body_str, json_body, session_hdr, user_msg};
use pika_core::catalog::{self, SegmentRow};
use pika_core::mem_cap::IsolateRole;
use pika_core::pdx::{PdxTurn, decode_pdx, encode_pdx};
use pika_core::traits::{Meta, SqlVal};
use pika_core::util::{base64url_encode, local_project_key};
use pika_edge::platform::IsolateCaps;
use serde_json::{Value, json};

const SID: &str = "s-sidecars";
const CWD: &str = "/w/sidecars";
const MIB: usize = 1024 * 1024;
/// The largest sidecar that is read as a whole.
const WHOLE_READ_LIMIT: usize = 512 * 1024;
const IN_FLIGHT: usize = 6;

const OWNER_TURNS: &str = "/api/v1/sessions/s-sidecars/turns";
/// Starts from a permit of 24 MiB, which has room for six sidecars, and so is never sequential.
const OWNER_TRACE: &str = "/api/v1/sessions/s-sidecars/trace";
/// The other reads that open sidecars, with the permit each starts from.
const READS: [(&str, usize); 7] = [
    (OWNER_TURNS, 8 * MIB),
    ("/api/v1/sessions/s-sidecars/updates?since=4", 8 * MIB),
    ("/api/public/sessions/s-sidecars/turns", 16 * MIB),
    ("/api/public/sessions/s-sidecars/updates?since=4", 16 * MIB),
    ("/api/public/sessions/s-sidecars/trace", 16 * MIB),
    ("/api/node/agent/sessions/s-sidecars/turns", 16 * MIB),
    ("/api/node/agent/sessions/s-sidecars/trace", 16 * MIB),
];

/// What a request answered, and how it read the objects.
struct Answer {
    status: u16,
    body: Vec<u8>,
    /// Sidecars read as a whole, in the order in which the reads started.
    whole: Vec<String>,
    /// Sidecars of which the header was read alone.
    headers: Vec<String>,
    peak: usize,
    shed: u64,
}

struct Session {
    h: WorkerHarness,
    auth: String,
    stream_id: i64,
    offset: usize,
}

impl Session {
    /// A public session that has no line yet.
    async fn new() -> Self {
        let mut h = WorkerHarness::none_auth();
        let (node, token) = h.create_node("dev", true, None).await;
        let publish = json!({ "projectKey": local_project_key(&node, CWD), "published": true });
        assert_eq!(h.patch_json("/api/v1/settings/publishing", vec![], publish).await.status, 200);
        Self { h, auth: format!("Bearer {token}"), stream_id: 0, offset: 0 }
    }

    /// One segment for each of `segments`.
    async fn sealed(segments: impl IntoIterator<Item = Vec<String>>) -> Self {
        let mut s = Self::new().await;
        for lines in segments {
            s.seal(lines).await;
        }
        s
    }

    /// Appends a batch and leaves it unsealed.
    async fn append(&mut self, lines: Vec<String>) {
        let bytes: usize = lines.iter().map(|line| line.len() + 1).sum();
        let batch = json!({
            "streams": [{ "key": format!("session:{SID}"), "kind": "session", "offset": self.offset, "lines": lines }]
        });
        let resp = self.h.ingest_batch(&self.auth, batch).await;
        assert_eq!(resp.status, 200, "{}", body_str(&resp));
        self.offset += bytes;
        let stream = self.h.meta.read(|r| catalog::get_stream_by_key(r, &format!("session:{SID}"))).unwrap().unwrap();
        assert_eq!(stream.length, self.offset as i64);
        self.stream_id = stream.id;
    }

    /// Appends a batch and seals it as a segment of its own.
    async fn seal(&mut self, lines: Vec<String>) {
        let before = self.segments().len();
        let tail_limit = std::mem::replace(&mut self.h.engine_cfg.max_inline_tail_bytes, 1);
        self.append(lines).await;
        self.h.drain_immediate_jobs().await;
        self.h.engine_cfg.max_inline_tail_bytes = tail_limit;
        let segments = self.segments();
        assert_eq!(segments.len(), before + 1);
        assert_eq!(segments[before].end_off, self.offset as i64);
    }

    fn segments(&self) -> Vec<SegmentRow> {
        self.h.meta.read(|r| catalog::list_segments(r, self.stream_id)).unwrap()
    }

    fn sidecars(&self) -> Vec<String> {
        self.segments().into_iter().map(|seg| seg.sidecar).collect()
    }

    /// Removes what each model call was priced at. Only without it do turns keep the permit they start from; they then
    /// take the recorded costs, which are the same here.
    fn forget_priced_calls(&self) {
        self.h.exec("DELETE FROM session_priced_calls WHERE sid = ?1", &[SqlVal::Int(self.stream_id)]);
    }

    fn remove_sidecar(&self, index: usize) {
        self.h.objs.state.lock().unwrap().objects.remove(&self.sidecars()[index]).unwrap();
    }

    /// Reads `path` with the whole memory pool of a Worker.
    async fn read(&mut self, path: &str) -> Answer {
        self.read_in(path, IsolateCaps::default()).await
    }

    async fn read_with_pool(&mut self, path: &str, pool_bytes: usize) -> Answer {
        self.read_in(path, IsolateCaps::with_capacity(IsolateRole::EdgeWorker, pool_bytes)).await
    }

    async fn read_in(&mut self, path: &str, caps: IsolateCaps) -> Answer {
        self.h.sems = caps;
        {
            let mut st = self.h.objs.state.lock().unwrap();
            st.stream_get_calls.clear();
            st.range_get_calls.clear();
            st.peak_reads_in_flight = 0;
            st.yield_reads = true;
        }
        let resp = if path.starts_with("/api/node/agent/") {
            self.h.get_auth(path, &self.auth.clone()).await
        } else {
            self.h.get(path).await
        };
        let mut st = self.h.objs.state.lock().unwrap();
        st.yield_reads = false;
        assert_eq!(st.reads_in_flight, 0);
        let is_sidecar = |key: &String| key.ends_with(".pdx");
        Answer {
            status: resp.status,
            body: resp.body,
            whole: st.stream_get_calls.iter().filter(|key| is_sidecar(key)).cloned().collect(),
            headers: st
                .range_get_calls
                .iter()
                .filter(|(key, start, _)| *start == 0 && is_sidecar(key))
                .map(|(key, ..)| key.clone())
                .collect(),
            peak: st.peak_reads_in_flight,
            shed: self.h.sems.mem_pool.shed_count(),
        }
    }
}

fn at(segment: usize, second: usize) -> String {
    format!("2026-06-01T{segment:02}:{:02}:{:02}Z", second / 60, second % 60)
}

fn assistant_msg(id: &str, ts: &str, text: &str, call_id: Option<&str>) -> String {
    let mut content = vec![json!({ "type": "text", "text": text })];
    if let Some(call_id) = call_id {
        let arguments = json!({ "command": format!("echo {call_id}") });
        content.push(json!({ "type": "toolCall", "id": call_id, "name": "bash", "arguments": arguments }));
    }
    json!({
        "type": "message", "id": id, "timestamp": ts,
        "message": {
            "role": "assistant", "provider": "anthropic", "model": "claude-sonnet-4", "stopReason": "stop",
            "content": content,
            "usage": { "input": 100, "output": 50, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.001 } },
        },
    })
    .to_string()
}

fn tool_result(id: &str, ts: &str, call_id: &str) -> String {
    json!({
        "type": "message", "id": id, "timestamp": ts,
        "message": {
            "role": "toolResult", "toolCallId": call_id, "toolName": "bash", "isError": false,
            "content": [{ "type": "text", "text": "ok" }],
        },
    })
    .to_string()
}

fn rewrite(id: &str, ts: &str, target: &str, text: &str) -> String {
    json!({
        "type": "custom", "id": id, "timestamp": ts, "customType": "spokesman-rewrite",
        "data": {
            "targetEntryId": target, "originalText": "as it was", "rewrittenText": text,
            "originalModel": "claude-sonnet-4", "spokesmanModel": "gpt-4o-mini",
        },
    })
    .to_string()
}

/// A turn with a tool call. From the second segment on also the result of the call in the segment before, a rewrite of
/// that segment's answer, and another rewrite of the first answer, of which the last one counts.
fn linked_segment(i: usize) -> Vec<String> {
    let mut lines = Vec::new();
    if i == 0 {
        lines.push(session_hdr(SID, &at(0, 0), CWD));
    }
    lines.push(user_msg(&format!("u{i}"), &at(i, 1), format!("question {i}")));
    lines.push(assistant_msg(&format!("a{i}"), &at(i, 2), &format!("looking {i}"), Some(&format!("c{i}"))));
    if i > 0 {
        lines.push(tool_result(&format!("r{i}"), &at(i, 3), &format!("c{}", i - 1)));
    }
    lines.push(assistant_msg(&format!("b{i}"), &at(i, 4), &format!("answer {i}"), None));
    if i > 0 {
        lines.push(rewrite(&format!("w{i}"), &at(i, 5), &format!("b{}", i - 1), &format!("rewritten in {i}")));
        lines.push(rewrite(&format!("x{i}"), &at(i, 6), "b0", &format!("first answer as of {i}")));
    }
    lines
}

/// `count` turns with nothing but a question and an answer of `text_len` bytes each. The answers are `b{segment}-{n}`.
fn plain_segment(segment: usize, count: usize, text_len: usize) -> Vec<String> {
    let mut lines = Vec::new();
    if segment == 0 {
        lines.push(session_hdr(SID, &at(0, 0), CWD));
    }
    for n in 0..count {
        let [question, answer] = plain_texts(segment, n, text_len);
        lines.push(user_msg(&format!("u{segment}-{n}"), &at(segment, 2 * n + 1), question));
        lines.push(assistant_msg(&format!("b{segment}-{n}"), &at(segment, 2 * n + 2), &answer, None));
    }
    lines
}

fn plain_texts(segment: usize, n: usize, len: usize) -> [String; 2] {
    ["question", "answer"].map(|kind| format!("{:<len$}", format!("{kind} {segment}-{n}")).replace(' ', "."))
}

#[tokio::test]
async fn audit_17_each_sidecar_is_fetched_once_with_six_reads_in_flight() {
    let mut s = Session::sealed((0..12).map(linked_segment)).await;
    let sidecars = s.sidecars();
    assert_eq!(sidecars.len(), 12);
    assert!(s.segments().iter().all(|seg| seg.pdx_bytes > 0 && seg.pdx_bytes <= WHOLE_READ_LIMIT as u64));
    for path in READS.map(|(path, _)| path).into_iter().chain([OWNER_TRACE]) {
        let answer = s.read(path).await;
        assert_eq!(answer.status, 200, "{path}");
        assert_eq!(answer.whole, sidecars, "{path}");
        assert!(answer.headers.is_empty(), "{path}");
        assert_eq!(answer.peak, IN_FLIGHT, "{path}");
    }
}

#[tokio::test]
async fn audit_17_the_answer_is_that_of_a_sequential_read() {
    for count in [1, 6, 7, 12] {
        let mut s = Session::sealed((0..count).map(linked_segment)).await;
        s.append(linked_segment(count)).await;
        let sidecars = s.sidecars();
        assert_eq!(sidecars.len(), count);
        // The owner's trace has no sequential form. The same lines answer it without any sidecar while none is sealed.
        let mut unsealed = Session::new().await;
        for i in 0..=count {
            unsealed.append(linked_segment(i)).await;
        }
        assert!(unsealed.segments().is_empty());
        let expected = unsealed.read(OWNER_TRACE).await;
        let answer = s.read_with_pool(OWNER_TRACE, 24 * MIB).await;
        assert_eq!((expected.status, answer.status), (200, 200), "of {count}");
        assert_eq!((answer.peak, answer.shed), (count.min(IN_FLIGHT), 0), "of {count}");
        assert_eq!(answer.whole, sidecars, "of {count}");
        assert_eq!(body_text(&answer), body_text(&expected), "of {count}");

        let mut priced = Vec::new();
        for (path, _) in READS {
            priced.push(s.read(path).await);
        }
        s.forget_priced_calls();
        for ((path, permit), priced) in READS.into_iter().zip(priced) {
            let sequential = s.read_with_pool(path, permit).await;
            assert_eq!((sequential.status, sequential.peak, sequential.shed), (200, 1, 0), "{path} of {count}");
            assert_eq!(sequential.whole, sidecars, "{path} of {count}");
            for answer in [priced, s.read(path).await] {
                assert_eq!((answer.status, answer.peak), (200, count.min(IN_FLIGHT)), "{path} of {count}");
                assert_eq!(answer.whole, sidecars, "{path} of {count}");
                assert_eq!(body_text(&answer), body_text(&sequential), "{path} of {count}");
            }
        }
    }
}

fn body_text(answer: &Answer) -> &str {
    std::str::from_utf8(&answer.body).unwrap()
}

fn json_of(answer: &Answer) -> Value {
    serde_json::from_slice(&answer.body).unwrap()
}

#[tokio::test]
async fn audit_17_the_permit_grows_only_when_the_pool_has_room_for_six_sidecars() {
    let mut s = Session::sealed((0..12).map(linked_segment)).await;
    s.forget_priced_calls();
    let extra = IN_FLIGHT * WHOLE_READ_LIMIT;
    for (path, permit) in READS {
        for (pool, peak) in [(permit + extra, IN_FLIGHT), (permit + extra - 1, 1), (permit, 1)] {
            let answer = s.read_with_pool(path, pool).await;
            assert_eq!((answer.status, answer.peak, answer.shed), (200, peak, 0), "{path} in {pool}");
        }
    }

    // A page of more than 64 turns grows its permit to 24 MiB afterwards, which includes what it already holds.
    let mut s = Session::sealed((0..12).map(|i| plain_segment(i, 6, 20))).await;
    s.forget_priced_calls();
    let answer = s.read_with_pool(OWNER_TURNS, 24 * MIB).await;
    assert_eq!((answer.status, answer.peak, answer.shed), (200, IN_FLIGHT, 0));
    assert_eq!(json_of(&answer)["items"].as_array().unwrap().len(), 72);
}

/// Text that does not compress below three quarters of its length.
fn noise(len: usize) -> String {
    let mut x = 0x9e37_79b9_7f4a_7c15_u64;
    let mut bytes = Vec::with_capacity(len);
    while bytes.len() < len / 4 * 3 {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        bytes.extend_from_slice(&x.to_le_bytes());
    }
    base64url_encode(&bytes)
}

impl Session {
    /// Gives a sidecar a tool call with `len` bytes of arguments, which older versions stored in full.
    fn enlarge_sidecar(&self, index: usize, len: usize) {
        let key = &self.sidecars()[index];
        let mut pdx = decode_pdx(&self.h.codec, &self.h.objs.get_bytes(key).unwrap()).unwrap();
        pdx.tool_calls[0].arguments = Some(json!({ "command": noise(len) }).to_string());
        let bytes = encode_pdx(&self.h.codec, &pdx).unwrap();
        assert!(bytes.len() > WHOLE_READ_LIMIT);
        let size = SqlVal::Int(bytes.len() as i64);
        self.h.exec("UPDATE segments SET pdx_bytes = ?1 WHERE sidecar = ?2", &[size, SqlVal::Text(key.clone())]);
        self.h.objs.insert(key.clone(), bytes);
    }
}

#[tokio::test]
async fn audit_17_sidecars_over_the_whole_read_limit_are_read_by_section() {
    const COUNT: usize = 8;
    for large in [vec![3], (0..COUNT).collect::<Vec<_>>()] {
        let mut s = Session::sealed((0..COUNT).map(linked_segment)).await;
        s.forget_priced_calls();
        let trace_of_small = s.read(OWNER_TRACE).await;
        for &index in &large {
            // sections up to 2 MiB are decoded as a whole, larger ones as a stream
            s.enlarge_sidecar(index, if index % 2 == 0 { MIB } else { 3 * MIB });
        }
        let (mut large_keys, mut small_keys) = (Vec::new(), Vec::new());
        for (index, key) in s.sidecars().into_iter().enumerate() {
            if large.contains(&index) { large_keys.push(key) } else { small_keys.push(key) }
        }
        for (path, permit) in READS {
            let sequential = s.read_with_pool(path, permit).await;
            assert_eq!((sequential.status, sequential.peak, sequential.shed), (200, 1, 0), "{path}");
            let answer = s.read(path).await;
            assert_eq!((answer.status, answer.peak), (200, IN_FLIGHT), "{path}");
            assert_eq!(body_text(&answer), body_text(&sequential), "{path}");
            for read in [sequential, answer] {
                assert_eq!((read.whole, read.headers), (small_keys.clone(), large_keys.clone()), "{path}");
            }
        }
        let answer = s.read(OWNER_TRACE).await;
        assert_eq!((answer.status, answer.peak), (200, IN_FLIGHT));
        assert_eq!((&answer.whole, &answer.headers), (&small_keys, &large_keys));
        assert_eq!(body_text(&answer), body_text(&trace_of_small));
    }
}

#[tokio::test]
async fn audit_17_a_rewrite_in_the_last_segment_changes_a_page_closed_in_the_first() {
    let mut segments: Vec<_> = (0..8).map(|i| plain_segment(i, 3, 20)).collect();
    segments[7].push(rewrite("w", &at(7, 30), "b0-0", "rewritten at last"));
    let mut s = Session::sealed(segments).await;
    s.forget_priced_calls();
    let sidecars = s.sidecars();
    let path = format!("{OWNER_TURNS}?limit=1");
    let sequential = s.read_with_pool(&path, 8 * MIB).await;
    assert_eq!((sequential.status, sequential.peak, sequential.shed), (200, 1, 0));
    let answer = s.read(&path).await;
    assert_eq!((answer.status, answer.peak), (200, IN_FLIGHT));
    assert_eq!(answer.whole, sidecars);
    assert_eq!(body_text(&answer), body_text(&sequential));
    let page = json_of(&answer);
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert_eq!(page["items"][0]["spokesman"]["rewrittenText"], "rewritten at last");
}

/// A session of `count` segments with `turns` turns each, for which a trace estimates 1020 bytes per turn.
async fn session_with_long_trace(count: usize, turns: usize) -> Session {
    let s = Session::sealed([linked_segment(0)]).await;
    let base = s.segments().remove(0);
    let base_pdx = decode_pdx(&s.h.codec, &s.h.objs.get_bytes(&base.sidecar).unwrap()).unwrap();
    s.h.exec("DELETE FROM segments WHERE stream_id = ?1", &[SqlVal::Int(s.stream_id)]);
    for i in 0..count {
        let mut pdx = base_pdx.clone();
        (pdx.start_seq, pdx.end_seq) = ((i * turns) as u32, ((i + 1) * turns) as u32);
        pdx.turns = (i * turns..(i + 1) * turns)
            .map(|idx| PdxTurn {
                idx: idx as u32,
                start_seq: idx as u32,
                end_seq: idx as u32,
                user_text: "😀".repeat(200),
                ..base_pdx.turns[0].clone()
            })
            .collect();
        let bytes = encode_pdx(&s.h.codec, &pdx).unwrap();
        assert!(bytes.len() <= WHOLE_READ_LIMIT);
        let sidecar = base.sidecar.replace(".pdx", &format!("-{i}.pdx"));
        s.h.exec(
            "INSERT INTO segments (stream_id, start_off, end_off, start_seq, end_seq, object, sidecar, pjl_bytes, pdx_bytes)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            &[
                SqlVal::Int(s.stream_id),
                SqlVal::Int(i as i64 * 100),
                SqlVal::Int((i as i64 + 1) * 100),
                SqlVal::Int(i64::from(pdx.start_seq)),
                SqlVal::Int(i64::from(pdx.end_seq)),
                SqlVal::Text(base.object.clone()),
                SqlVal::Text(sidecar.clone()),
                SqlVal::Int(base.pjl_bytes as i64),
                SqlVal::Int(bytes.len() as i64),
            ],
        );
        s.h.objs.insert(sidecar, bytes);
    }
    let (len, lines) = (SqlVal::Int(count as i64 * 100), SqlVal::Int((count * turns) as i64));
    s.h.exec(
        "UPDATE streams SET length = ?1, sealed_len = ?1, sealed_seq = ?2, line_count = ?2 WHERE id = ?3",
        &[len, lines, SqlVal::Int(s.stream_id)],
    );
    s
}

#[tokio::test]
async fn audit_17_a_truncated_trace_does_not_need_the_sidecars_after_its_end() {
    // 16 MiB are reached in the fourth segment. The sixth is fetched together with it, the last is not.
    for missing in [5, 7] {
        let mut s = session_with_long_trace(8, 4_200).await;
        s.remove_sidecar(missing);
        let answer = s.read(OWNER_TRACE).await;
        assert_eq!(answer.status, 200, "without sidecar {missing}");
        assert_eq!(json_of(&answer)["truncated"], true);
        assert_eq!(answer.whole, s.sidecars()[..6]);
        assert_eq!(answer.peak, IN_FLIGHT);
    }

    // They are reached in the eighth. Half of them are in the first window, and from then on none is fetched ahead.
    let mut s = session_with_long_trace(12, 2_100).await;
    s.remove_sidecar(11);
    let answer = s.read(OWNER_TRACE).await;
    assert_eq!(answer.status, 200);
    assert_eq!(json_of(&answer)["truncated"], true);
    assert_eq!(answer.whole, s.sidecars()[..8]);
}

#[tokio::test]
async fn audit_17_errors_of_used_sidecars_keep_their_status_and_order() {
    let mut s = Session::sealed((0..12).map(linked_segment)).await;
    let error_of = |answer: &Answer| (answer.status, json_of(answer)["error"].as_str().unwrap().to_owned());
    let unavailable = (503, "read_unavailable".to_owned());
    let corrupt = (400, "bad_request".to_owned());
    let paths = READS.map(|(path, _)| path).into_iter().chain([OWNER_TRACE]);

    s.remove_sidecar(11);
    for path in paths.clone() {
        assert_eq!(error_of(&s.read(path).await), unavailable, "{path}");
    }
    // a corrupt sidecar comes before a missing one of the same window
    s.remove_sidecar(3);
    let second = s.sidecars()[2].clone();
    let intact = s.h.objs.get_bytes(&second).unwrap();
    s.h.objs.insert(second.clone(), vec![0; 64]);
    for path in paths.clone() {
        assert_eq!(error_of(&s.read(path).await), corrupt, "{path}");
    }
    s.h.objs.insert(second, intact);
    for path in paths {
        let answer = s.read(path).await;
        assert_eq!(error_of(&answer), unavailable, "{path}");
        assert_eq!(answer.whole, s.sidecars()[..6], "{path}");
    }
}

#[tokio::test]
async fn audit_17_updates_reload_evicted_text_from_more_than_six_segments() {
    const TEXT: usize = 2_000;
    // Older turns keep 2 MiB of text, which is that of 524 turns. The first six segments have more.
    const FILLERS: usize = 6;
    const RELOADED: usize = 8;
    let mut segments: Vec<_> = (0..FILLERS).map(|i| plain_segment(i, 90, TEXT)).collect();
    segments.extend((FILLERS..FILLERS + RELOADED).map(|i| plain_segment(i, 2, TEXT)));
    let since = segments.iter().map(Vec::len).sum::<usize>() - 1;
    let last = FILLERS + RELOADED;
    let mut late = plain_segment(last, 1, TEXT);
    late.extend((FILLERS..last).map(|i| {
        rewrite(&format!("w{i}"), &at(last, i + 10), &format!("b{i}-1"), &format!("rewritten {i}"))
    }));
    segments.push(late);
    let mut s = Session::sealed(segments).await;
    s.forget_priced_calls();
    let sidecars = s.sidecars();
    let reads: Vec<String> = sidecars.iter().chain(&sidecars[FILLERS..last]).cloned().collect();

    for (reader, permit) in [("v1", 8 * MIB), ("public", 16 * MIB)] {
        let path = format!("/api/{reader}/sessions/{SID}/updates?since={since}");
        let sequential = s.read_with_pool(&path, permit).await;
        assert_eq!((sequential.status, sequential.peak, sequential.shed), (200, 1, 0), "{reader}");
        assert_eq!(sequential.whole, reads, "{reader}");
        let answer = s.read(&path).await;
        assert_eq!((answer.status, answer.peak), (200, IN_FLIGHT), "{reader}");
        assert_eq!(answer.whole, reads, "{reader}");
        assert_eq!(body_text(&answer), body_text(&sequential), "{reader}");

        let updates = json_of(&answer);
        let turns = updates["turns"].as_array().unwrap();
        assert_eq!(turns.len(), RELOADED + 1, "{reader}");
        for i in FILLERS..last {
            let index = FILLERS * 90 + (i - FILLERS) * 2 + 1;
            let turn = turns.iter().find(|turn| turn["index"] == index).unwrap();
            let [question, reply] = plain_texts(i, 1, TEXT);
            assert_eq!((&turn["userText"], &turn["finalText"]), (&json!(question), &json!(reply)), "{reader}");
            assert_eq!(turn["spokesman"]["rewrittenText"], format!("rewritten {i}"), "{reader}");
        }
    }
}

#[tokio::test]
async fn audit_17_the_last_rewrite_of_an_answer_counts_across_windows() {
    let mut s = Session::sealed((0..12).map(linked_segment)).await;
    let resp = s.h.get(OWNER_TURNS).await;
    let turns = json_body(&resp);
    let rewritten: Vec<_> = (0..12).map(|i| turns["items"][i]["spokesman"]["rewrittenText"].clone()).collect();
    let mut expected = vec![json!("first answer as of 11")];
    expected.extend((2..12).map(|i| json!(format!("rewritten in {i}"))));
    expected.push(Value::Null);
    assert_eq!(rewritten, expected);
}
