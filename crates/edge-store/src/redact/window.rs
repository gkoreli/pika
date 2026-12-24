//! Streaming 64 KiB overlapping-window discovery and scrubbing engine.
//!
//! Shared by plain-text streaming (`discover_text_windowed`, `scrub_large_plain_text_into`) and
//! JSON string/key streaming (`json.rs`).

use std::cell::Cell;
use std::io::Write;

use super::json::{decode_json_string_chunk, write_bytes};
use super::rules::{
    KEEP_SPAN, KEY_END_ANCHORED, Known, RuleSet, Span, Stage, append_known_echoes, blanks_end,
    find_plain_spans, first_and_longest, is_pgp_crc, is_protected, key_base64_tail, line_break,
    open_key_clamp_start,
};
use super::{REDACTED, STREAM_STRING_WINDOW_BYTES};
use crate::{StoreError, StoreResult};

const WINDOW_BYTES: usize = STREAM_STRING_WINDOW_BYTES; // 64 KiB
const MIN_OVERLAP_BYTES: usize = 4 * 1024; // 4 KiB (covers 2048/4096-bit RSA PEM)
const MAX_DYNAMIC_OVERLAP_BYTES: usize = 32 * 1024; // 32 KiB == WINDOW_BYTES / 2 (>= 32 KiB forward progress)
const OPEN_KEY_LOOKAHEAD: usize = 128; // minimum retained tail inside open_key_skip for split -----END
const OPEN_KEY_REFILL_FLOOR: usize = 4 * 1024; // refill floor inside open_key_skip (>> OPEN_KEY_LOOKAHEAD)
const VERIFY_CHUNK_BYTES: usize = 4 * 1024; // 4 KiB look-ahead chunks for >32 KiB learned-secret verification
const OPEN_MATCH_CHUNK_BYTES: usize = 4 * 1024; // 4 KiB look-ahead chunks for a match longer than a window

/// Forward-only decoded-UTF-8 source, cheap to Clone for look-ahead (verification of >32 KiB learned secrets peeks a clone).
pub(super) trait DecodedSource: Clone {
    /// Appends up to ~`max` decoded bytes (whole chars only) to `out`; Ok(false) once exhausted and nothing was appended.
    fn fill(&mut self, out: &mut String, max: usize) -> StoreResult<bool>;
}

#[derive(Clone)]
pub(super) struct PlainSource<'s> {
    s: &'s str,
    pos: usize,
}

impl<'s> PlainSource<'s> {
    pub(super) fn new(s: &'s str) -> Self {
        Self { s, pos: 0 }
    }
}

impl DecodedSource for PlainSource<'_> {
    fn fill(&mut self, out: &mut String, max: usize) -> StoreResult<bool> {
        if self.pos >= self.s.len() || max == 0 {
            return Ok(false);
        }
        let mut end = self.pos.saturating_add(max).min(self.s.len());
        while end < self.s.len() && !self.s.is_char_boundary(end) {
            end += 1;
        }
        out.push_str(&self.s[self.pos..end]);
        self.pos = end;
        Ok(true)
    }
}

#[allow(dead_code)]
#[derive(Clone)]
pub(super) struct JsonInnerSource<'s> {
    raw_inner: &'s [u8],
    pos: usize,
}

#[allow(dead_code)]
impl<'s> JsonInnerSource<'s> {
    pub(super) fn new(raw_inner: &'s [u8]) -> Self {
        Self { raw_inner, pos: 0 }
    }
}

impl DecodedSource for JsonInnerSource<'_> {
    fn fill(&mut self, out: &mut String, max: usize) -> StoreResult<bool> {
        if self.pos >= self.raw_inner.len() || max == 0 {
            return Ok(false);
        }
        let before = out.len();
        // Keep target delta >= 4 bytes so multi-byte UTF-8 sequences are always decoded cleanly.
        let target = before.saturating_add(max.max(4));
        decode_json_string_chunk(self.raw_inner, &mut self.pos, out, target);
        Ok(out.len() > before)
    }
}

/// A source and how many decoded bytes it has given.
#[derive(Clone)]
struct Counted<S> {
    src: S,
    read: usize,
}

impl<S> Counted<S> {
    fn new(src: S) -> Self {
        Self { src, read: 0 }
    }
}

impl<S: DecodedSource> DecodedSource for Counted<S> {
    fn fill(&mut self, out: &mut String, max: usize) -> StoreResult<bool> {
        let before = out.len();
        let more = self.src.fill(out, max)?;
        self.read += out.len() - before;
        Ok(more)
    }
}

#[allow(dead_code)]
#[derive(Clone, Copy)]
pub(super) enum Sink {
    Raw,
    JsonEscaped,
}

impl Sink {
    fn write(self, s: &str, out: &mut impl Write) -> StoreResult<()> {
        match self {
            Sink::Raw => write_bytes(out, s.as_bytes()),
            Sink::JsonEscaped => write_json_escaped(s, out),
        }
    }
}

pub(super) fn write_json_escaped(s: &str, out: &mut impl Write) -> StoreResult<()> {
    let bytes = s.as_bytes();
    let mut last = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: Option<&[u8]> = match b {
            b'"' => Some(b"\\\""),
            b'\\' => Some(b"\\\\"),
            0x08 => Some(b"\\b"),
            0x0C => Some(b"\\f"),
            b'\n' => Some(b"\\n"),
            b'\r' => Some(b"\\r"),
            b'\t' => Some(b"\\t"),
            0x00..=0x1F => None,
            _ => continue,
        };
        if i > last {
            write_bytes(out, &bytes[last..i])?;
        }
        if let Some(e) = esc {
            write_bytes(out, e)?;
        } else {
            write_bytes(out, format!("\\u{b:04x}").as_bytes())?;
        }
        last = i + 1;
    }
    if last < bytes.len() {
        write_bytes(out, &bytes[last..])?;
    }
    Ok(())
}

pub(super) struct VerifyBudget {
    remaining: Cell<usize>,
}

impl VerifyBudget {
    pub(super) fn new(limit: usize) -> Self {
        Self { remaining: Cell::new(limit) }
    }

    pub(super) fn remaining(&self) -> usize {
        self.remaining.get()
    }

    pub(super) fn spend(&self, n: usize) -> StoreResult<()> {
        let rem = self.remaining.get();
        if n > rem {
            self.remaining.set(0);
            return Err(StoreError::ScopeLimitExceeded(
                "streaming redaction verification budget exceeded".into(),
            ));
        }
        self.remaining.set(rem - n);
        Ok(())
    }
}

fn fill_to<S: DecodedSource>(src: &mut S, buf: &mut String, target: usize) -> StoreResult<bool> {
    while buf.len() < target {
        let need = target - buf.len();
        if !src.fill(buf, need)? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn emit_marker(kind: &str, sink: Sink, out: &mut impl Write) -> StoreResult<()> {
    if kind.is_empty() {
        sink.write(REDACTED, out)
    } else {
        sink.write("[REDACTED:", out)?;
        sink.write(kind, out)?;
        sink.write("]", out)
    }
}

/// Consumes the remainder of a `> 64 KiB` PEM/PGP private key after its first window was emitted/skipped.
/// Keeps at least `OPEN_KEY_LOOKAHEAD` (128 B) of look-ahead before EOF so a split `-----END ...-----`
/// line is never leaked across chunk boundaries.
fn open_key_skip<S: DecodedSource>(
    src: &mut S,
    buf: &mut String,
    eof: &mut bool,
    was_mid_line: bool,
    last_committed_byte: &mut Option<u8>,
) -> StoreResult<()> {
    if !*eof && buf.len() < WINDOW_BYTES && !fill_to(src, buf, WINDOW_BYTES)? {
        *eof = true;
    }
    if buf.is_empty() {
        return Ok(());
    }

    let mut pos = 0usize;

    // If Window 1 drained right at buf.len() in the middle of a base64 line, consume the remainder
    // of that split line before switching to line-by-line scanning.
    if was_mid_line {
        let b = buf.as_bytes();
        let mut j = 0usize;
        while j < b.len() && j < 256 && (b[j].is_ascii_alphanumeric() || b"+/=".contains(&b[j])) {
            j += 1;
        }
        if j > 0 {
            let k = blanks_end(b, j);
            let valid_end =
                k == b.len() || line_break(b, k).is_some() || b"\"'`".contains(&b[k]);
            if valid_end {
                pos = j;
            }
        }
    }

    let mut full = 0usize;
    let mut saw_short_tail = false;
    let mut expect_only_end = false;

    loop {
        if !*eof && buf.len().saturating_sub(pos) < OPEN_KEY_REFILL_FLOOR.max(OPEN_KEY_LOOKAHEAD) {
            if pos > 0 {
                *last_committed_byte = Some(buf.as_bytes()[pos - 1]);
                buf.drain(..pos);
                pos = 0;
            }
            if !fill_to(src, buf, WINDOW_BYTES)? {
                *eof = true;
            }
        }

        let b = buf.as_bytes();
        let after_blanks = blanks_end(b, pos);
        let Some(after_brk) = line_break(b, after_blanks) else {
            break;
        };
        let line_start = blanks_end(b, after_brk);
        if line_start >= b.len() {
            break;
        }

        if b[line_start..].starts_with(b"-----END ") {
            if let Some(m) = KEY_END_ANCHORED.find(&buf[line_start..]) {
                pos = line_start + m.end();
                *last_committed_byte = Some(buf.as_bytes()[pos - 1]);
                buf.drain(..pos);
                return Ok(());
            }
            break;
        }

        if expect_only_end {
            break;
        }

        let mut j = line_start;
        while j < b.len() && (b[j].is_ascii_alphanumeric() || b"+/=".contains(&b[j])) {
            j += 1;
        }
        let line = &b[line_start..j];
        let k = blanks_end(b, j);
        let valid_end = k == b.len() || line_break(b, k).is_some() || b"\"'`".contains(&b[k]);
        if line.is_empty() || !valid_end {
            break;
        }

        if is_pgp_crc(line) {
            pos = j;
            expect_only_end = true;
            continue;
        }

        if saw_short_tail {
            break;
        }

        if full == 0 {
            if line.len() >= 16 {
                full = line.len();
                pos = j;
            } else if key_base64_tail(line) {
                pos = j;
                saw_short_tail = true;
            } else {
                break;
            }
        } else if line.len() > full {
            break;
        } else if line.len() < full {
            if !key_base64_tail(line) {
                break;
            }
            pos = j;
            saw_short_tail = true;
        } else {
            pos = j;
        }
    }

    if pos > 0 {
        *last_committed_byte = Some(buf.as_bytes()[pos - 1]);
        buf.drain(..pos);
    }
    Ok(())
}

/// Passes through the remainder of a `> 64 KiB` `data:image/...` `KEEP_SPAN` URL until the first
/// `image_url_end` delimiter (`c.is_whitespace() || "\"'<>`\\".contains(c)`), then resumes normal
/// window redaction starting at that delimiter.
fn keep_data_url_skip<S: DecodedSource, W: Write>(
    src: &mut S,
    buf: &mut String,
    eof: &mut bool,
    mut emit: Option<(Sink, &mut W)>,
    last_committed_byte: &mut Option<u8>,
) -> StoreResult<()> {
    loop {
        if buf.is_empty() {
            if *eof {
                break;
            }
            if !fill_to(src, buf, WINDOW_BYTES)? {
                *eof = true;
            }
            if buf.is_empty() {
                break;
            }
        }
        if let Some(delim) = buf.find(|c: char| c.is_whitespace() || "\"'<>`\\".contains(c)) {
            if delim > 0 {
                if let Some((sink, ref mut out)) = emit {
                    sink.write(&buf[..delim], *out)?;
                }
                *last_committed_byte = Some(buf.as_bytes()[delim - 1]);
                buf.drain(..delim);
            }
            break;
        }
        if let Some((sink, ref mut out)) = emit {
            sink.write(buf, *out)?;
        }
        *last_committed_byte = buf.as_bytes().last().copied();
        buf.clear();
    }
    Ok(())
}

/// Moves `cut` back until every span it leaves uncommitted, in whole or in part, keeps its context too: a value whose
/// name was drained is no credential to the next window. `spans` are sorted and disjoint, so once one of them is
/// committed all before it are. `0` when nothing can be committed without separating the two.
fn settle_on_spans(mut cut: usize, spans: &[Span]) -> usize {
    for f in spans.iter().rev() {
        if f.end <= cut {
            break;
        }
        cut = cut.min(f.context);
    }
    cut
}

/// Finds where a stream's windows may be cut without separating a credential's value from what names it.
#[derive(Default)]
struct Cuts {
    /// For a stage of a match, by its index: how far into the source its run is known to go on, in a match that then
    /// comes to nothing. A run over many windows is read ahead once.
    idle: Vec<(usize, usize)>,
}

impl Cuts {
    /// Moves `planned`, the end of what the window `buf` is to commit, back before the context of every credential
    /// whose value goes on after it: one of `spans`, sorted and disjoint, or one that only the text after `buf` ends.
    /// `long` is a verified value that ends at `planned`, past `buf` or not. `0` when nothing can be committed.
    ///
    /// `read` is how much of the source has been read, through the end of `buf`; `ahead` reads on from there.
    #[allow(clippy::too_many_arguments)]
    fn settle<A: DecodedSource>(
        &mut self,
        buf: &str,
        spans: &[Span],
        rules: &RuleSet,
        planned: usize,
        long: Option<&str>,
        read: usize,
        ahead: impl Fn() -> A,
    ) -> StoreResult<usize> {
        let mut cut = planned;
        // the rules read the text after an image by itself
        let from = spans
            .iter()
            .rev()
            .find(|f| f.kind == KEEP_SPAN && buf[f.start..].starts_with("data:image/"))
            .map_or(0, |f| f.end);
        let text = &buf[from..];
        let any = rules.first_open(text).is_some_and(|context| from + context <= cut);
        for (id, (rule, stage)) in rules.open_stages().iter().enumerate().filter(|_| any) {
            let Some(found) = stage.text.find(text) else { continue };
            let context = from + found.start();
            if context > cut {
                continue;
            }
            // a guard reads the character before a name (a path's / turns it away), so that stays too
            let start = if context == from || spans.iter().any(|f| f.end == context) {
                context
            } else {
                floor_char_boundary(buf, context - 1)
            };
            if start >= cut {
                continue;
            }
            // the next window starts here, and has room for more of the match
            if start > 0 && long.is_none() {
                cut = start;
                continue;
            }
            if self.idle.iter().any(|&(i, to)| i == id && read < to) {
                continue;
            }
            let open = OpenMatch::new(*rule, stage, text, from, 0);
            match open.idle_run(rules, planned, long, ahead())? {
                None => cut = start,
                Some(run) if long.is_none() => {
                    self.idle.retain(|&(i, _)| i != id);
                    self.idle.push((id, read + run));
                }
                Some(_) => {}
            }
        }
        // a name may also start in the part of a long value that is past the window
        if let Some(v) = long
            && planned > buf.len()
        {
            let start = planned - v.len();
            for (rule, stage) in rules.open_stages() {
                if start < cut && !stage.value && stage.text.is_match(v) {
                    let open = OpenMatch::new(*rule, stage, v, start, planned - buf.len());
                    if open.idle_run(rules, planned, long, ahead())?.is_none() {
                        cut = start;
                    }
                }
            }
        }
        Ok(settle_on_spans(cut, spans))
    }
}

/// A match that a text ends in, at one of its rule's [`Stage`]s.
struct OpenMatch<'t> {
    rule: usize,
    stage: &'t Stage,
    /// Where the text ends. This and every other place counts from the window's start.
    end: usize,
    /// Where the value starts, once it has.
    value: Option<usize>,
    /// What the text has after the run.
    rest: &'t str,
    /// How much of what is read ahead comes before `end`.
    skip: usize,
}

impl<'t> OpenMatch<'t> {
    /// The match that `text`, which starts at `from`, leaves at `stage`.
    fn new(rule: usize, stage: &'t Stage, text: &'t str, from: usize, skip: usize) -> Self {
        let last = stage.text.captures(text).and_then(|caps| caps.get(1)).expect("a stage's text matches, with its group");
        let (value, rest) = if stage.value { (Some(from + last.start()), "") } else { (None, last.as_str()) };
        Self { rule, stage, end: from + text.len(), value, rest, skip }
    }

    /// Reads on until the match ends. `None` when its value goes on after `cut` and would be lost with its context
    /// gone, else how many bytes the run it is in goes on for at the least.
    ///
    /// Holds a few KiB however long the match is: a run is counted, and [`Stage::like`] stands for the text before it.
    fn idle_run<A: DecodedSource>(
        self,
        rules: &'t RuleSet,
        cut: usize,
        long: Option<&str>,
        mut src: A,
    ) -> StoreResult<Option<usize>> {
        let Self { rule, mut stage, end, mut value, rest, mut skip } = self;
        let pattern = &rules.rules[rule].re;
        let mut probe = [&stage.like, rest].concat();
        let mut at = end - rest.len(); // where the text that `probe` has after `like` starts
        let mut in_run = rest.is_empty();
        let (mut idle, mut in_first_run) = (0usize, true);
        let mut chunk = String::with_capacity(OPEN_MATCH_CHUNK_BYTES + 64);
        loop {
            chunk.clear();
            let more = src.fill(&mut chunk, OPEN_MATCH_CHUNK_BYTES)?;
            let before = skip.min(chunk.len());
            chunk.drain(..before);
            skip -= before;
            if in_run {
                let run = chunk.bytes().take_while(|&c| (stage.run)(c)).count();
                at += run;
                if more && run == chunk.len() {
                    if in_first_run {
                        idle += run;
                    }
                    continue;
                }
                chunk.drain(..run);
            }
            in_first_run = false;
            probe.push_str(&chunk);

            let like = stage.like.len();
            let place = |i: usize| at + i - like;
            for caps in pattern.captures_iter(&probe) {
                let v = caps.get(1).expect("a rule with stages has a group");
                if caps.get(0).unwrap().start() >= like {
                    break;
                }
                let starts = if v.start() < like { value } else { Some(place(v.start())) };
                // where a long value covers the start of another, the other is not replaced
                let covered = long.is_some_and(|v| starts.is_some_and(|at| cut - v.len() < at && at < cut));
                // a name nearer to the value names it too
                let named_again = || {
                    pattern
                        .captures_iter(&probe[like..])
                        .any(|c| c.get(1).is_some_and(|w| w.start() + like == v.start() && w.end() + like == v.end()))
                };
                if place(v.end().max(like)) > end.max(cut) && !covered && !named_again() {
                    return Ok(None);
                }
            }
            if !more {
                return Ok(Some(idle));
            }

            let next = rules.open_stages().iter().filter(|(r, _)| *r == rule).find_map(|(_, s)| {
                let caps = s.text.captures(&probe)?;
                (caps.get(0).unwrap().start() < like).then(|| (s, caps.get(1).unwrap().range()))
            });
            let Some((next, last)) = next else { return Ok(Some(idle)) };
            let rest = if next.value {
                if last.start >= like {
                    value = Some(place(last.start));
                }
                String::new()
            } else {
                probe[last].to_owned()
            };
            at = place(probe.len()) - rest.len();
            in_run = rest.is_empty();
            stage = next;
            probe = [&stage.like, rest.as_str()].concat();
        }
    }
}

/// Pass 1: discover over the whole source in 64 KiB windows, 4 KiB overlap, learning only spans
/// that end at/before the committed point (deferred learning, PEM clamp, `open_key_skip`, `keep_data_url_skip`).
pub(super) fn discover_stream<S: DecodedSource>(src: S, known: &mut Known) -> StoreResult<()> {
    let mut src = Counted::new(src);
    let mut cuts = Cuts::default();
    let mut buf = String::with_capacity(WINDOW_BYTES + 64);
    let mut eof = false;
    let mut dummy_last: Option<u8> = None;

    loop {
        if !eof && buf.len() < WINDOW_BYTES && !fill_to(&mut src, &mut buf, WINDOW_BYTES)? {
            eof = true;
        }
        if buf.is_empty() {
            break;
        }
        let spans = find_plain_spans(&buf, known.rules);
        if eof {
            for f in &spans {
                if f.kind != KEEP_SPAN {
                    known.learn(&buf[f.start..f.end], f.kind);
                }
            }
            known.check_limit()?;
            buf.clear();
            break;
        }

        if let Some(first) = spans.first()
            && first.start == 0
            && (first.end == buf.len() || first.reached_eof)
        {
            if first.kind == "PRIVATE_KEY" {
                let was_mid_line = first.end == buf.len();
                buf.drain(..first.end);
                open_key_skip(&mut src, &mut buf, &mut eof, was_mid_line, &mut dummy_last)?;
                continue;
            }
            if first.kind == KEEP_SPAN {
                buf.clear();
                keep_data_url_skip::<_, Vec<u8>>(&mut src, &mut buf, &mut eof, None, &mut dummy_last)?;
                continue;
            }
            return Err(StoreError::ScopeLimitExceeded(
                "streaming discovery span filled entire 64 KiB window".into(),
            ));
        }

        let mut commit_end = floor_char_boundary(&buf, buf.len().saturating_sub(MIN_OVERLAP_BYTES));
        if let Some(hdr_start) = open_key_clamp_start(&buf, &spans) {
            commit_end = commit_end.min(hdr_start);
        }
        for f in &spans {
            if f.start >= commit_end {
                break;
            }
            if f.end == buf.len() || f.reached_eof {
                commit_end = commit_end.min(f.start);
                break;
            }
            if f.end > commit_end {
                commit_end = f.end;
            }
        }
        commit_end = cuts.settle(&buf, &spans, known.rules, commit_end, None, src.read, || src.src.clone())?;

        for f in &spans {
            if f.end > commit_end {
                break;
            }
            if f.kind != KEEP_SPAN {
                known.learn(&buf[f.start..f.end], f.kind);
            }
        }
        known.check_limit()?;

        if commit_end == 0 {
            return Err(StoreError::ScopeLimitExceeded(
                "streaming discovery made zero forward progress".into(),
            ));
        }
        buf.drain(..commit_end);
    }

    Ok(())
}

#[derive(Clone, Copy, Debug)]
struct WindowSpan<'k> {
    span: Span,
    /// `Some(value)` marks a fully-verified `> 32 KiB` learned secret match, which may go on past the window.
    verified_long: Option<&'k str>,
}

fn merge_window_spans(mut found: Vec<WindowSpan<'_>>) -> Vec<WindowSpan<'_>> {
    found.sort_by(|x, y| x.span.start.cmp(&y.span.start).then(y.span.end.cmp(&x.span.end)));
    let mut next = 0usize;
    found.retain(|w| {
        if w.span.start < next {
            return false;
        }
        next = w.span.end;
        true
    });
    found
}

fn emit_redacted_window_spans(
    s: &str,
    end: usize,
    spans: &[WindowSpan<'_>],
    sink: Sink,
    out: &mut impl Write,
) -> StoreResult<()> {
    let mut last = 0usize;
    for w in spans {
        let f = w.span;
        if f.start >= end {
            break;
        }
        if f.start > last {
            sink.write(&s[last..f.start], out)?;
        }
        if f.kind == KEEP_SPAN {
            sink.write(&s[f.start..f.end], out)?;
        } else {
            emit_marker(f.kind, sink, out)?;
        }
        last = f.end;
    }
    if last < end {
        sink.write(&s[last..end], out)?;
    }
    Ok(())
}

fn is_shadowed_by_earlier(pre_merged: &[Span], idx: usize) -> bool {
    let pos = pre_merged.partition_point(|f| f.end <= idx);
    pre_merged.get(pos).is_some_and(|f| f.start < idx && idx < f.end)
}

fn build_kmp_lps(pat: &[u8]) -> Vec<u16> {
    let mut lps = vec![0u16; pat.len()];
    let mut len = 0usize;
    let mut i = 1usize;
    while i < pat.len() {
        if pat[i] == pat[len] {
            len += 1;
            lps[i] = len as u16;
            i += 1;
        } else if len != 0 {
            len = lps[len - 1] as usize;
        } else {
            lps[i] = 0;
            i += 1;
        }
    }
    lps
}

/// Verifies a `> 32 KiB` learned secret `vb` whose first `32_768` raw bytes already matched `bb[idx..idx + 32_768]`.
/// Checks in-`buf` bytes FIRST, then peeks a clone of `src` in 4 KiB chunks ONLY for bytes beyond `buf.len()`,
/// plus 1 right-boundary byte for `stands_alone`, charging `budget`.
#[allow(clippy::too_many_arguments)]
fn verify_long_secret_at<S: DecodedSource>(
    bb: &[u8],
    idx: usize,
    vb: &[u8],
    rule_spans: &[Span],
    pre_merged: &[Span],
    last_committed_byte: Option<u8>,
    src: &S,
    budget: &VerifyBudget,
) -> StoreResult<bool> {
    if is_shadowed_by_earlier(pre_merged, idx) {
        return Ok(false);
    }
    let left_byte = if idx > 0 { Some(bb[idx - 1]) } else { last_committed_byte };
    if left_byte.is_some_and(|lb| lb.is_ascii_alphanumeric() && vb[0].is_ascii_alphanumeric()) {
        return Ok(false);
    }
    let end = idx + vb.len();
    if is_protected(rule_spans, idx, end) {
        return Ok(false);
    }

    let in_buf_start = idx + MAX_DYNAMIC_OVERLAP_BYTES;
    let in_buf_avail = bb.len() - in_buf_start;
    let tail_len = vb.len() - MAX_DYNAMIC_OVERLAP_BYTES;
    let in_buf_rem = in_buf_avail.min(tail_len);
    budget.spend(in_buf_rem.max(1))?;
    if bb[in_buf_start..in_buf_start + in_buf_rem]
        != vb[MAX_DYNAMIC_OVERLAP_BYTES..MAX_DYNAMIC_OVERLAP_BYTES + in_buf_rem]
    {
        return Ok(false);
    }

    let verified_so_far = MAX_DYNAMIC_OVERLAP_BYTES + in_buf_rem;
    let need_right_byte = vb[vb.len() - 1].is_ascii_alphanumeric();

    if verified_so_far == vb.len() {
        if need_right_byte {
            if end < bb.len() {
                if bb[end].is_ascii_alphanumeric() {
                    return Ok(false);
                }
            } else {
                let mut peek_src = src.clone();
                let mut peek_buf = String::with_capacity(16);
                let got = peek_src.fill(&mut peek_buf, 4)?;
                budget.spend(peek_buf.len())?;
                if got && peek_buf.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric) {
                    return Ok(false);
                }
            }
        }
        return Ok(true);
    }

    let mut peek_src = src.clone();
    let mut peek_buf = String::with_capacity(VERIFY_CHUNK_BYTES + 64);
    let mut v_pos = verified_so_far;
    let mut peek_pos = 0usize;

    while v_pos < vb.len() {
        if peek_pos >= peek_buf.len() {
            peek_buf.clear();
            peek_pos = 0;
            let want = (vb.len() - v_pos + usize::from(need_right_byte)).min(VERIFY_CHUNK_BYTES);
            let got = peek_src.fill(&mut peek_buf, want)?;
            budget.spend(peek_buf.len())?;
            if !got || peek_buf.is_empty() {
                return Ok(false);
            }
        }
        let avail = peek_buf.len() - peek_pos;
        let cmp_len = avail.min(vb.len() - v_pos);
        if peek_buf.as_bytes()[peek_pos..peek_pos + cmp_len] != vb[v_pos..v_pos + cmp_len] {
            return Ok(false);
        }
        v_pos += cmp_len;
        peek_pos += cmp_len;
    }

    if need_right_byte {
        if peek_pos < peek_buf.len() {
            if peek_buf.as_bytes()[peek_pos].is_ascii_alphanumeric() {
                return Ok(false);
            }
        } else {
            peek_buf.clear();
            let got = peek_src.fill(&mut peek_buf, 4)?;
            budget.spend(peek_buf.len())?;
            if got && peek_buf.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric) {
                return Ok(false);
            }
        }
    }

    Ok(true)
}

#[allow(clippy::too_many_arguments)]
fn append_long_known_echoes<'k, S: DecodedSource>(
    buf: &str,
    target_commit: usize,
    rule_spans: &[Span],
    pre_merged: &[Span],
    known: &'k Known,
    last_committed_byte: Option<u8>,
    src: &S,
    budget: &VerifyBudget,
    out_spans: &mut Vec<WindowSpan<'k>>,
) -> StoreResult<()> {
    if target_commit == 0 {
        return Ok(());
    }
    let bb = buf.as_bytes();
    for (v, kind) in known.entries() {
        if v.len() <= MAX_DYNAMIC_OVERLAP_BYTES {
            continue;
        }
        let vb = v.as_bytes();
        let prefix = &vb[..MAX_DYNAMIC_OVERLAP_BYTES];
        // Fast zero-allocation pre-check using the longest valid UTF-8 prefix <= 32 KiB.
        let p_utf8 = floor_char_boundary(v, MAX_DYNAMIC_OVERLAP_BYTES);
        let Some(first_idx) = buf.find(&v[..p_utf8]) else {
            continue;
        };
        if first_idx >= target_commit {
            continue;
        }
        if first_idx + MAX_DYNAMIC_OVERLAP_BYTES <= bb.len()
            && &bb[first_idx..first_idx + MAX_DYNAMIC_OVERLAP_BYTES] == prefix
            && verify_long_secret_at(
                bb,
                first_idx,
                vb,
                rule_spans,
                pre_merged,
                last_committed_byte,
                src,
                budget,
            )?
        {
            out_spans.push(WindowSpan {
                span: Span::new(first_idx, first_idx + vb.len(), kind),
                verified_long: Some(v),
            });
            continue;
        }

        // First candidate did not verify (or was shadowed/non-standalone); scan overlapping positions
        // strictly in O(|buf| + |prefix|) via KMP over raw bytes `vb[..32_768]`.
        let hay_start = first_idx + 1;
        let hay_end = (target_commit - 1 + MAX_DYNAMIC_OVERLAP_BYTES).min(bb.len());
        if hay_end.saturating_sub(hay_start) < MAX_DYNAMIC_OVERLAP_BYTES {
            continue;
        }
        let lps = build_kmp_lps(prefix);
        let mut i = hay_start;
        let mut j = 0usize;
        while i < hay_end {
            if bb[i] == prefix[j] {
                i += 1;
                j += 1;
                if j == MAX_DYNAMIC_OVERLAP_BYTES {
                    let idx = i - MAX_DYNAMIC_OVERLAP_BYTES;
                    if idx < target_commit
                        && verify_long_secret_at(
                            bb,
                            idx,
                            vb,
                            rule_spans,
                            pre_merged,
                            last_committed_byte,
                            src,
                            budget,
                        )?
                    {
                        out_spans.push(WindowSpan {
                            span: Span::new(idx, idx + vb.len(), kind),
                            verified_long: Some(v),
                        });
                        break;
                    }
                    j = lps[j - 1] as usize;
                }
            } else if j != 0 {
                j = lps[j - 1] as usize;
            } else {
                i += 1;
            }
        }
    }
    Ok(())
}

/// Pass 2: rules + known echoes over the whole source in 64 KiB windows with dynamic overlap
/// `(4 KiB).max(known.max_entry_len().min(32 KiB))`, writing to `out` via `sink`.
pub(super) fn scrub_stream<S: DecodedSource>(
    src: S,
    known: &Known,
    sink: Sink,
    budget: &VerifyBudget,
    out: &mut impl Write,
) -> StoreResult<()> {
    let overlap = MIN_OVERLAP_BYTES.max(known.max_entry_len().min(MAX_DYNAMIC_OVERLAP_BYTES));
    let has_long_entries = known.max_entry_len() > MAX_DYNAMIC_OVERLAP_BYTES;
    let mut src = Counted::new(src);
    let mut cuts = Cuts::default();
    let mut buf = String::with_capacity(WINDOW_BYTES + 64);
    let mut eof = false;
    let mut last_committed_byte: Option<u8> = None;

    loop {
        if !eof && buf.len() < WINDOW_BYTES && !fill_to(&mut src, &mut buf, WINDOW_BYTES)? {
            eof = true;
        }
        if buf.is_empty() {
            break;
        }

        let rule_spans = find_plain_spans(&buf, known.rules);

        if eof {
            let mut found = rule_spans.clone();
            append_known_echoes(&buf, &rule_spans, known, None, last_committed_byte, None, &mut found);
            let merged: Vec<WindowSpan<'_>> = first_and_longest(found)
                .into_iter()
                .map(|span| WindowSpan { span, verified_long: None })
                .collect();
            emit_redacted_window_spans(&buf, buf.len(), &merged, sink, out)?;
            buf.clear();
            break;
        }

        let target_commit = floor_char_boundary(&buf, buf.len().saturating_sub(overlap));

        let mut base_found = rule_spans.clone();
        append_known_echoes(
            &buf,
            &rule_spans,
            known,
            None,
            last_committed_byte,
            has_long_entries.then_some(MAX_DYNAMIC_OVERLAP_BYTES),
            &mut base_found,
        );
        let pre_merged = first_and_longest(base_found);

        let mut all_spans: Vec<WindowSpan<'_>> = pre_merged
            .iter()
            .copied()
            .map(|span| WindowSpan { span, verified_long: None })
            .collect();

        if has_long_entries {
            append_long_known_echoes(
                &buf,
                target_commit,
                &rule_spans,
                &pre_merged,
                known,
                last_committed_byte,
                &src,
                budget,
                &mut all_spans,
            )?;
        }

        let merged = merge_window_spans(all_spans);

        // Full-window unverified span starting at byte 0: PRIVATE_KEY -> open_key_skip,
        // KEEP_SPAN -> keep_data_url_skip, anything else -> fail closed with ScopeLimitExceeded.
        if let Some(first) = merged.first()
            && first.verified_long.is_none()
            && first.span.start == 0
            && (first.span.end == buf.len() || first.span.reached_eof)
        {
            let f = first.span;
            if f.kind == "PRIVATE_KEY" {
                sink.write("[REDACTED:PRIVATE_KEY]", out)?;
                last_committed_byte = buf.as_bytes()[..f.end].last().copied();
                let was_mid_line = f.end == buf.len();
                buf.drain(..f.end);
                open_key_skip(&mut src, &mut buf, &mut eof, was_mid_line, &mut last_committed_byte)?;
                continue;
            }
            if f.kind == KEEP_SPAN {
                sink.write(&buf, out)?;
                last_committed_byte = buf.as_bytes().last().copied();
                buf.clear();
                keep_data_url_skip(&mut src, &mut buf, &mut eof, Some((sink, out)), &mut last_committed_byte)?;
                continue;
            }
            return Err(StoreError::ScopeLimitExceeded(
                "streaming redaction span filled entire 64 KiB window".into(),
            ));
        }

        let mut commit_end = target_commit;
        if let Some(hdr_start) = open_key_clamp_start(&buf, &rule_spans) {
            commit_end = commit_end.min(hdr_start);
        }

        let mut winning_long: Option<(usize, usize, &'static str, &str)> = None;
        for w in &merged {
            let f = w.span;
            if f.start >= commit_end {
                break;
            }
            if let Some(value) = w.verified_long {
                winning_long = Some((f.start, f.end, f.kind, value));
                commit_end = f.start;
                break;
            }
            if f.end == buf.len() || f.reached_eof {
                commit_end = commit_end.min(f.start);
                break;
            }
            if f.end > commit_end {
                commit_end = f.end;
            }
        }

        let found: Vec<Span> = merged.iter().map(|w| w.span).collect();
        let planned = winning_long.map_or(commit_end, |(_, end, ..)| end);
        let long = winning_long.map(|(.., value)| value);
        commit_end = cuts.settle(&buf, &found, known.rules, planned, long, src.read, || src.src.clone())?;

        if let Some((start, end, kind, value)) = winning_long
            && commit_end == end
        {
            emit_redacted_window_spans(&buf, start, &merged, sink, out)?;
            emit_marker(kind, sink, out)?;
            last_committed_byte = value.as_bytes().last().copied();
            if end <= buf.len() {
                buf.drain(..end);
            } else {
                let mut skip = end - buf.len();
                buf.clear();
                while skip > 0 {
                    let want = skip.min(VERIFY_CHUNK_BYTES);
                    if !src.fill(&mut buf, want)? {
                        eof = true;
                        break;
                    }
                    if buf.len() >= skip {
                        buf.drain(..skip);
                        skip = 0;
                    } else {
                        skip -= buf.len();
                        buf.clear();
                    }
                }
            }
            continue;
        }

        if commit_end == 0 {
            return Err(StoreError::ScopeLimitExceeded(
                "streaming redaction made zero forward progress".into(),
            ));
        }

        emit_redacted_window_spans(&buf, commit_end, &merged, sink, out)?;
        last_committed_byte = Some(buf.as_bytes()[commit_end - 1]);
        buf.drain(..commit_end);
    }

    Ok(())
}

// ---- Non-self-referential pull-based window scrubber & prefix scrubber --------------------------------------

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

/// Incrementally JSON-escapes `&bytes[*pos..end]` directly into `out` up to `max_bytes`,
/// saving any split escape sequence tail (`\"`, `\\`, `\u00xx`) into `esc_buf`.
#[allow(clippy::too_many_arguments)]
pub(super) fn push_json_escaped_bytes(
    bytes: &[u8],
    pos: &mut usize,
    end: usize,
    out: &mut Vec<u8>,
    max_bytes: usize,
    esc_buf: &mut [u8; 6],
    esc_len: &mut u8,
    esc_pos: &mut u8,
) {
    if *esc_pos < *esc_len && out.len() < max_bytes {
        let avail = max_bytes - out.len();
        let rem = usize::from(*esc_len - *esc_pos);
        let take = avail.min(rem);
        let s = usize::from(*esc_pos);
        out.extend_from_slice(&esc_buf[s..s + take]);
        *esc_pos += take as u8;
        if *esc_pos >= *esc_len {
            *esc_len = 0;
            *esc_pos = 0;
        }
    }
    while *pos < end && out.len() < max_bytes {
        let avail = max_bytes - out.len();
        let scan_limit = end.min(pos.saturating_add(avail));
        let mut scan = *pos;
        while scan < scan_limit {
            let b = bytes[scan];
            if b == b'"' || b == b'\\' || b < 0x20 {
                break;
            }
            scan += 1;
        }
        if scan > *pos {
            out.extend_from_slice(&bytes[*pos..scan]);
            *pos = scan;
            continue;
        }
        let b = bytes[*pos];
        let mut tmp = [0u8; 6];
        let seq: &[u8] = match b {
            b'"' => b"\\\"",
            b'\\' => b"\\\\",
            0x08 => b"\\b",
            0x0C => b"\\f",
            b'\n' => b"\\n",
            b'\r' => b"\\r",
            b'\t' => b"\\t",
            _ => {
                tmp[0] = b'\\';
                tmp[1] = b'u';
                tmp[2] = b'0';
                tmp[3] = b'0';
                tmp[4] = HEX_LOWER[(b >> 4) as usize];
                tmp[5] = HEX_LOWER[(b & 0x0F) as usize];
                &tmp[..6]
            }
        };
        let take = avail.min(seq.len());
        out.extend_from_slice(&seq[..take]);
        if take < seq.len() {
            let tail = &seq[take..];
            esc_buf[..tail.len()].copy_from_slice(tail);
            *esc_len = tail.len() as u8;
            *esc_pos = 0;
        }
        *pos += 1;
    }
}

/// Non-self-referential forward-only decoded-UTF-8 source (`'static` + `Clone`), taking the
/// backing `input: &str` and shared `budget: &VerifyBudget` on each `fill` call.
pub(super) trait PullSource: Clone {
    fn fill(
        &mut self,
        input: &str,
        budget: &VerifyBudget,
        out: &mut String,
        max: usize,
    ) -> StoreResult<bool>;
}

impl<S: PullSource> PullSource for Counted<S> {
    fn fill(
        &mut self,
        input: &str,
        budget: &VerifyBudget,
        out: &mut String,
        max: usize,
    ) -> StoreResult<bool> {
        let before = out.len();
        let more = self.src.fill(input, budget, out, max)?;
        self.read += out.len() - before;
        Ok(more)
    }
}

/// A pull source with what it reads from, for reading ahead as a [`DecodedSource`].
#[derive(Clone)]
struct PullAhead<'a, S> {
    src: S,
    input: &'a str,
    budget: &'a VerifyBudget,
}

impl<S: PullSource> DecodedSource for PullAhead<'_, S> {
    fn fill(&mut self, out: &mut String, max: usize) -> StoreResult<bool> {
        self.src.fill(self.input, self.budget, out, max)
    }
}

#[derive(Clone)]
pub(super) struct PlainPullSource {
    pos: usize,
    end: usize,
}

impl PlainPullSource {
    pub(super) fn new(start: usize, end: usize) -> Self {
        Self { pos: start, end }
    }
}

impl PullSource for PlainPullSource {
    fn fill(
        &mut self,
        input: &str,
        _budget: &VerifyBudget,
        out: &mut String,
        max: usize,
    ) -> StoreResult<bool> {
        let limit = self.end.min(input.len());
        if self.pos >= limit || max == 0 {
            return Ok(false);
        }
        let mut end = self.pos.saturating_add(max).min(limit);
        while end < limit && !input.is_char_boundary(end) {
            end += 1;
        }
        out.push_str(&input[self.pos..end]);
        self.pos = end;
        Ok(true)
    }
}

#[derive(Clone)]
pub(super) struct JsonInnerPullSource {
    raw_start: usize,
    raw_end: usize,
    pos: usize,
}

impl JsonInnerPullSource {
    pub(super) fn new(raw_start: usize, raw_end: usize) -> Self {
        Self {
            raw_start,
            raw_end,
            pos: 0,
        }
    }
}

impl PullSource for JsonInnerPullSource {
    fn fill(
        &mut self,
        input: &str,
        _budget: &VerifyBudget,
        out: &mut String,
        max: usize,
    ) -> StoreResult<bool> {
        let raw_inner = &input.as_bytes()[self.raw_start..self.raw_end];
        if self.pos >= raw_inner.len() || max == 0 {
            return Ok(false);
        }
        let before = out.len();
        let target = before.saturating_add(max.max(4));
        decode_json_string_chunk(raw_inner, &mut self.pos, out, target);
        Ok(out.len() > before)
    }
}

fn fill_to_pull<S: PullSource>(
    src: &mut S,
    input: &str,
    budget: &VerifyBudget,
    buf: &mut String,
    target: usize,
) -> StoreResult<bool> {
    while buf.len() < target {
        let need = target - buf.len();
        if !src.fill(input, budget, buf, need)? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn open_key_skip_pull<S: PullSource>(
    src: &mut S,
    input: &str,
    budget: &VerifyBudget,
    buf: &mut String,
    eof: &mut bool,
    was_mid_line: bool,
    last_committed_byte: &mut Option<u8>,
) -> StoreResult<()> {
    if !*eof && buf.len() < WINDOW_BYTES && !fill_to_pull(src, input, budget, buf, WINDOW_BYTES)? {
        *eof = true;
    }
    if buf.is_empty() {
        return Ok(());
    }

    let mut pos = 0usize;

    if was_mid_line {
        let b = buf.as_bytes();
        let mut j = 0usize;
        while j < b.len() && j < 256 && (b[j].is_ascii_alphanumeric() || b"+/=".contains(&b[j])) {
            j += 1;
        }
        if j > 0 {
            let k = blanks_end(b, j);
            let valid_end =
                k == b.len() || line_break(b, k).is_some() || b"\"'`".contains(&b[k]);
            if valid_end {
                pos = j;
            }
        }
    }

    let mut full = 0usize;
    let mut saw_short_tail = false;
    let mut expect_only_end = false;

    loop {
        if !*eof && buf.len().saturating_sub(pos) < OPEN_KEY_REFILL_FLOOR.max(OPEN_KEY_LOOKAHEAD) {
            if pos > 0 {
                *last_committed_byte = Some(buf.as_bytes()[pos - 1]);
                buf.drain(..pos);
                pos = 0;
            }
            if !fill_to_pull(src, input, budget, buf, WINDOW_BYTES)? {
                *eof = true;
            }
        }

        let b = buf.as_bytes();
        let after_blanks = blanks_end(b, pos);
        let Some(after_brk) = line_break(b, after_blanks) else {
            break;
        };
        let line_start = blanks_end(b, after_brk);
        if line_start >= b.len() {
            break;
        }

        if b[line_start..].starts_with(b"-----END ") {
            if let Some(m) = KEY_END_ANCHORED.find(&buf[line_start..]) {
                pos = line_start + m.end();
                *last_committed_byte = Some(buf.as_bytes()[pos - 1]);
                buf.drain(..pos);
                return Ok(());
            }
            break;
        }

        if expect_only_end {
            break;
        }

        let mut j = line_start;
        while j < b.len() && (b[j].is_ascii_alphanumeric() || b"+/=".contains(&b[j])) {
            j += 1;
        }
        let line = &b[line_start..j];
        let k = blanks_end(b, j);
        let valid_end = k == b.len() || line_break(b, k).is_some() || b"\"'`".contains(&b[k]);
        if line.is_empty() || !valid_end {
            break;
        }

        if is_pgp_crc(line) {
            pos = j;
            expect_only_end = true;
            continue;
        }

        if saw_short_tail {
            break;
        }

        if full == 0 {
            if line.len() >= 16 {
                full = line.len();
                pos = j;
            } else if key_base64_tail(line) {
                pos = j;
                saw_short_tail = true;
            } else {
                break;
            }
        } else if line.len() > full {
            break;
        } else if line.len() < full {
            if !key_base64_tail(line) {
                break;
            }
            pos = j;
            saw_short_tail = true;
        } else {
            pos = j;
        }
    }

    if pos > 0 {
        *last_committed_byte = Some(buf.as_bytes()[pos - 1]);
        buf.drain(..pos);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn verify_long_secret_at_pull<S: PullSource>(
    bb: &[u8],
    idx: usize,
    vb: &[u8],
    rule_spans: &[Span],
    pre_merged: &[Span],
    last_committed_byte: Option<u8>,
    src: &S,
    input: &str,
    budget: &VerifyBudget,
) -> StoreResult<bool> {
    if is_shadowed_by_earlier(pre_merged, idx) {
        return Ok(false);
    }
    let left_byte = if idx > 0 {
        Some(bb[idx - 1])
    } else {
        last_committed_byte
    };
    if left_byte.is_some_and(|lb| lb.is_ascii_alphanumeric() && vb[0].is_ascii_alphanumeric()) {
        return Ok(false);
    }
    let end = idx + vb.len();
    if is_protected(rule_spans, idx, end) {
        return Ok(false);
    }

    let in_buf_start = idx + MAX_DYNAMIC_OVERLAP_BYTES;
    let in_buf_avail = bb.len() - in_buf_start;
    let tail_len = vb.len() - MAX_DYNAMIC_OVERLAP_BYTES;
    let in_buf_rem = in_buf_avail.min(tail_len);
    budget.spend(in_buf_rem.max(1))?;
    if bb[in_buf_start..in_buf_start + in_buf_rem]
        != vb[MAX_DYNAMIC_OVERLAP_BYTES..MAX_DYNAMIC_OVERLAP_BYTES + in_buf_rem]
    {
        return Ok(false);
    }

    let verified_so_far = MAX_DYNAMIC_OVERLAP_BYTES + in_buf_rem;
    let need_right_byte = vb[vb.len() - 1].is_ascii_alphanumeric();

    if verified_so_far == vb.len() {
        if need_right_byte {
            if end < bb.len() {
                if bb[end].is_ascii_alphanumeric() {
                    return Ok(false);
                }
            } else {
                let mut peek_src = src.clone();
                let mut peek_buf = String::with_capacity(16);
                let got = peek_src.fill(input, budget, &mut peek_buf, 4)?;
                budget.spend(peek_buf.len())?;
                if got
                    && peek_buf
                        .as_bytes()
                        .first()
                        .is_some_and(u8::is_ascii_alphanumeric)
                {
                    return Ok(false);
                }
            }
        }
        return Ok(true);
    }

    let mut peek_src = src.clone();
    let mut peek_buf = String::with_capacity(VERIFY_CHUNK_BYTES + 64);
    let mut v_pos = verified_so_far;
    let mut peek_pos = 0usize;

    while v_pos < vb.len() {
        if peek_pos >= peek_buf.len() {
            peek_buf.clear();
            peek_pos = 0;
            let want = (vb.len() - v_pos + usize::from(need_right_byte)).min(VERIFY_CHUNK_BYTES);
            let got = peek_src.fill(input, budget, &mut peek_buf, want)?;
            budget.spend(peek_buf.len())?;
            if !got || peek_buf.is_empty() {
                return Ok(false);
            }
        }
        let avail = peek_buf.len() - peek_pos;
        let cmp_len = avail.min(vb.len() - v_pos);
        if peek_buf.as_bytes()[peek_pos..peek_pos + cmp_len] != vb[v_pos..v_pos + cmp_len] {
            return Ok(false);
        }
        v_pos += cmp_len;
        peek_pos += cmp_len;
    }

    if need_right_byte {
        if peek_pos < peek_buf.len() {
            if peek_buf.as_bytes()[peek_pos].is_ascii_alphanumeric() {
                return Ok(false);
            }
        } else {
            peek_buf.clear();
            let got = peek_src.fill(input, budget, &mut peek_buf, 4)?;
            budget.spend(peek_buf.len())?;
            if got
                && peek_buf
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphanumeric)
            {
                return Ok(false);
            }
        }
    }

    Ok(true)
}

#[allow(clippy::too_many_arguments)]
fn append_long_known_echoes_pull<'k, S: PullSource>(
    buf: &str,
    target_commit: usize,
    rule_spans: &[Span],
    pre_merged: &[Span],
    known: &'k Known,
    last_committed_byte: Option<u8>,
    src: &S,
    input: &str,
    budget: &VerifyBudget,
    out_spans: &mut Vec<WindowSpan<'k>>,
) -> StoreResult<()> {
    if target_commit == 0 {
        return Ok(());
    }
    let bb = buf.as_bytes();
    for (v, kind) in known.entries() {
        if v.len() <= MAX_DYNAMIC_OVERLAP_BYTES {
            continue;
        }
        let vb = v.as_bytes();
        let prefix = &vb[..MAX_DYNAMIC_OVERLAP_BYTES];
        let p_utf8 = floor_char_boundary(v, MAX_DYNAMIC_OVERLAP_BYTES);
        let Some(first_idx) = buf.find(&v[..p_utf8]) else {
            continue;
        };
        if first_idx >= target_commit {
            continue;
        }
        if first_idx + MAX_DYNAMIC_OVERLAP_BYTES <= bb.len()
            && &bb[first_idx..first_idx + MAX_DYNAMIC_OVERLAP_BYTES] == prefix
            && verify_long_secret_at_pull(
                bb,
                first_idx,
                vb,
                rule_spans,
                pre_merged,
                last_committed_byte,
                src,
                input,
                budget,
            )?
        {
            out_spans.push(WindowSpan {
                span: Span::new(first_idx, first_idx + vb.len(), kind),
                verified_long: Some(v),
            });
            continue;
        }

        let hay_start = first_idx + 1;
        let hay_end = (target_commit - 1 + MAX_DYNAMIC_OVERLAP_BYTES).min(bb.len());
        if hay_end.saturating_sub(hay_start) < MAX_DYNAMIC_OVERLAP_BYTES {
            continue;
        }
        let lps = build_kmp_lps(prefix);
        let mut i = hay_start;
        let mut j = 0usize;
        while i < hay_end {
            if bb[i] == prefix[j] {
                i += 1;
                j += 1;
                if j == MAX_DYNAMIC_OVERLAP_BYTES {
                    let idx = i - MAX_DYNAMIC_OVERLAP_BYTES;
                    if idx < target_commit
                        && verify_long_secret_at_pull(
                            bb,
                            idx,
                            vb,
                            rule_spans,
                            pre_merged,
                            last_committed_byte,
                            src,
                            input,
                            budget,
                        )?
                    {
                        out_spans.push(WindowSpan {
                            span: Span::new(idx, idx + vb.len(), kind),
                            verified_long: Some(v),
                        });
                        break;
                    }
                    j = lps[j - 1] as usize;
                }
            } else if j != 0 {
                j = lps[j - 1] as usize;
            } else {
                i += 1;
            }
        }
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct MarkerEmitState {
    kind: &'static str,
    stage: u8,
    pos: usize,
}

impl MarkerEmitState {
    fn new(kind: &'static str) -> Self {
        Self {
            kind,
            stage: 0,
            pos: 0,
        }
    }

    fn pull_bytes(&mut self, out: &mut Vec<u8>, max_bytes: usize) -> bool {
        while out.len() < max_bytes {
            let part: &[u8] = if self.kind.is_empty() {
                if self.stage == 0 {
                    REDACTED.as_bytes()
                } else {
                    return true;
                }
            } else {
                match self.stage {
                    0 => b"[REDACTED:",
                    1 => self.kind.as_bytes(),
                    2 => b"]",
                    _ => return true,
                }
            };
            let avail = max_bytes - out.len();
            let rem = part.len() - self.pos;
            let take = avail.min(rem);
            out.extend_from_slice(&part[self.pos..self.pos + take]);
            self.pos += take;
            if self.pos >= part.len() {
                self.stage += 1;
                self.pos = 0;
                if (self.kind.is_empty() && self.stage >= 1) || self.stage >= 3 {
                    return true;
                }
            }
        }
        false
    }
}

#[derive(Clone, Copy)]
enum AfterWindowEmit {
    Continue,
    Finish,
    EnterOpenKeySkip { was_mid_line: bool },
    EnterKeepDataUrlSkip,
    StayInKeepDataUrlSkip,
    SkipLongTail { remaining: usize },
}

struct PendingWindowEmit {
    emit_end: usize,
    drain_end: usize,
    cursor: usize,
    spans: Vec<Span>,
    span_idx: usize,
    marker_stage: Option<MarkerEmitState>,
    trailing_marker: Option<&'static str>,
    esc_buf: [u8; 6],
    esc_len: u8,
    esc_pos: u8,
    next_last_byte: Option<u8>,
    after: AfterWindowEmit,
}

impl PendingWindowEmit {
    fn new(
        emit_end: usize,
        drain_end: usize,
        spans: Vec<Span>,
        trailing_marker: Option<&'static str>,
        next_last_byte: Option<u8>,
        after: AfterWindowEmit,
    ) -> Self {
        Self {
            emit_end,
            drain_end,
            cursor: 0,
            spans,
            span_idx: 0,
            marker_stage: None,
            trailing_marker,
            esc_buf: [0; 6],
            esc_len: 0,
            esc_pos: 0,
            next_last_byte,
            after,
        }
    }

    fn is_done(&self) -> bool {
        self.esc_pos >= self.esc_len
            && self.marker_stage.is_none()
            && self.cursor >= self.emit_end
            && self.trailing_marker.is_none()
    }

    fn pull_json_escaped(&mut self, buf: &str, out: &mut Vec<u8>, max_bytes: usize) -> bool {
        let bytes = buf.as_bytes();
        while out.len() < max_bytes {
            if self.esc_pos < self.esc_len {
                let mut dummy_pos = 0usize;
                push_json_escaped_bytes(
                    &[],
                    &mut dummy_pos,
                    0,
                    out,
                    max_bytes,
                    &mut self.esc_buf,
                    &mut self.esc_len,
                    &mut self.esc_pos,
                );
                if out.len() >= max_bytes {
                    break;
                }
            }
            if let Some(mut ms) = self.marker_stage {
                let done = ms.pull_bytes(out, max_bytes);
                self.marker_stage = (!done).then_some(ms);
                if !done {
                    break;
                }
                continue;
            }
            if self.cursor < self.emit_end {
                if let Some(&f) = self.spans.get(self.span_idx) {
                    if self.cursor < f.start {
                        push_json_escaped_bytes(
                            bytes,
                            &mut self.cursor,
                            f.start,
                            out,
                            max_bytes,
                            &mut self.esc_buf,
                            &mut self.esc_len,
                            &mut self.esc_pos,
                        );
                    } else if f.kind == KEEP_SPAN {
                        push_json_escaped_bytes(
                            bytes,
                            &mut self.cursor,
                            f.end,
                            out,
                            max_bytes,
                            &mut self.esc_buf,
                            &mut self.esc_len,
                            &mut self.esc_pos,
                        );
                        if self.cursor >= f.end {
                            self.span_idx += 1;
                        }
                    } else {
                        self.cursor = f.end;
                        self.span_idx += 1;
                        self.marker_stage = Some(MarkerEmitState::new(f.kind));
                    }
                } else {
                    push_json_escaped_bytes(
                        bytes,
                        &mut self.cursor,
                        self.emit_end,
                        out,
                        max_bytes,
                        &mut self.esc_buf,
                        &mut self.esc_len,
                        &mut self.esc_pos,
                    );
                }
                continue;
            }
            if let Some(kind) = self.trailing_marker.take() {
                self.marker_stage = Some(MarkerEmitState::new(kind));
                continue;
            }
            break;
        }
        self.is_done()
    }

    fn drain_into_prefix(&self, buf: &str, collector: &mut PrefixCollector) -> bool {
        let mut last = 0usize;
        for &f in &self.spans {
            if f.start >= self.emit_end {
                break;
            }
            if f.start > last && collector.push_str(&buf[last..f.start]) {
                return true;
            }
            if f.kind == KEEP_SPAN {
                if collector.push_str(&buf[f.start..f.end]) {
                    return true;
                }
            } else if push_marker_prefix(f.kind, collector) {
                return true;
            }
            last = f.end;
        }
        if last < self.emit_end && collector.push_str(&buf[last..self.emit_end]) {
            return true;
        }
        if let Some(kind) = self.trailing_marker
            && push_marker_prefix(kind, collector)
        {
            return true;
        }
        false
    }
}

fn push_marker_prefix(kind: &str, collector: &mut PrefixCollector) -> bool {
    if kind.is_empty() {
        collector.push_str(REDACTED)
    } else {
        collector.push_str("[REDACTED:")
            || collector.push_str(kind)
            || collector.push_str("]")
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WindowMode {
    Normal,
    KeepDataUrlSkip,
    Done,
}

/// Non-self-referential pull state machine mirroring [`scrub_stream`] window-for-window
/// (dynamic `4..=32 KiB` overlap, `open_keys` `reached_eof` / `open_key_skip`, `KEEP_SPAN`
/// `keep_data_url_skip`, `last_committed_byte`, and byte-sliced `> 32 KiB` secret verification).
pub(super) struct WindowScrubState<S> {
    src: Counted<S>,
    cuts: Cuts,
    buf: String,
    eof: bool,
    last_committed_byte: Option<u8>,
    mode: WindowMode,
    pending: Option<PendingWindowEmit>,
}

impl<S: PullSource> WindowScrubState<S> {
    pub(super) fn new(src: S) -> Self {
        Self {
            src: Counted::new(src),
            cuts: Cuts::default(),
            buf: String::with_capacity(WINDOW_BYTES + 64),
            eof: false,
            last_committed_byte: None,
            mode: WindowMode::Normal,
            pending: None,
        }
    }

    pub(super) fn is_done(&self) -> bool {
        self.mode == WindowMode::Done && self.pending.is_none()
    }

    fn finish_pending(
        &mut self,
        pending: PendingWindowEmit,
        input: &str,
        budget: &VerifyBudget,
    ) -> StoreResult<()> {
        if let Some(b) = pending.next_last_byte {
            self.last_committed_byte = Some(b);
        }
        if pending.drain_end >= self.buf.len() {
            self.buf.clear();
        } else if pending.drain_end > 0 {
            self.buf.drain(..pending.drain_end);
        }
        match pending.after {
            AfterWindowEmit::Continue => {
                self.mode = WindowMode::Normal;
            }
            AfterWindowEmit::Finish => {
                self.buf.clear();
                self.mode = WindowMode::Done;
            }
            AfterWindowEmit::EnterOpenKeySkip { was_mid_line } => {
                open_key_skip_pull(
                    &mut self.src,
                    input,
                    budget,
                    &mut self.buf,
                    &mut self.eof,
                    was_mid_line,
                    &mut self.last_committed_byte,
                )?;
                self.mode = WindowMode::Normal;
            }
            AfterWindowEmit::EnterKeepDataUrlSkip | AfterWindowEmit::StayInKeepDataUrlSkip => {
                self.mode = WindowMode::KeepDataUrlSkip;
            }
            AfterWindowEmit::SkipLongTail { mut remaining } => {
                self.buf.clear();
                while remaining > 0 {
                    let want = remaining.min(VERIFY_CHUNK_BYTES);
                    if !self.src.fill(input, budget, &mut self.buf, want)? {
                        self.eof = true;
                        break;
                    }
                    if self.buf.len() >= remaining {
                        self.buf.drain(..remaining);
                        remaining = 0;
                    } else {
                        remaining -= self.buf.len();
                        self.buf.clear();
                    }
                }
                self.mode = WindowMode::Normal;
            }
        }
        Ok(())
    }

    fn advance_next_pending(
        &mut self,
        input: &str,
        known: &Known,
        budget: &VerifyBudget,
    ) -> StoreResult<bool> {
        loop {
            match self.mode {
                WindowMode::Done => return Ok(false),
                WindowMode::KeepDataUrlSkip => {
                    if self.buf.is_empty() {
                        if self.eof {
                            self.mode = WindowMode::Done;
                            return Ok(false);
                        }
                        if !fill_to_pull(&mut self.src, input, budget, &mut self.buf, WINDOW_BYTES)?
                        {
                            self.eof = true;
                        }
                        if self.buf.is_empty() {
                            self.mode = WindowMode::Done;
                            return Ok(false);
                        }
                    }
                    if let Some(delim) =
                        self.buf.find(|c: char| c.is_whitespace() || "\"'<>`\\".contains(c))
                    {
                        if delim > 0 {
                            let last_b = Some(self.buf.as_bytes()[delim - 1]);
                            self.pending = Some(PendingWindowEmit::new(
                                delim,
                                delim,
                                Vec::new(),
                                None,
                                last_b,
                                AfterWindowEmit::Continue,
                            ));
                            return Ok(true);
                        }
                        self.mode = WindowMode::Normal;
                        continue;
                    }
                    let len = self.buf.len();
                    let last_b = self.buf.as_bytes().last().copied();
                    self.pending = Some(PendingWindowEmit::new(
                        len,
                        len,
                        Vec::new(),
                        None,
                        last_b,
                        AfterWindowEmit::StayInKeepDataUrlSkip,
                    ));
                    return Ok(true);
                }
                WindowMode::Normal => {
                    if !self.eof
                        && self.buf.len() < WINDOW_BYTES
                        && !fill_to_pull(&mut self.src, input, budget, &mut self.buf, WINDOW_BYTES)?
                    {
                        self.eof = true;
                    }
                    if self.buf.is_empty() {
                        self.mode = WindowMode::Done;
                        return Ok(false);
                    }

                    let rule_spans = find_plain_spans(&self.buf, known.rules);

                    if self.eof {
                        let mut found = rule_spans.clone();
                        append_known_echoes(
                            &self.buf,
                            &rule_spans,
                            known,
                            None,
                            self.last_committed_byte,
                            None,
                            &mut found,
                        );
                        let merged = first_and_longest(found);
                        let len = self.buf.len();
                        self.pending = Some(PendingWindowEmit::new(
                            len,
                            len,
                            merged,
                            None,
                            None,
                            AfterWindowEmit::Finish,
                        ));
                        return Ok(true);
                    }

                    let overlap = MIN_OVERLAP_BYTES
                        .max(known.max_entry_len().min(MAX_DYNAMIC_OVERLAP_BYTES));
                    let has_long_entries = known.max_entry_len() > MAX_DYNAMIC_OVERLAP_BYTES;
                    let target_commit =
                        floor_char_boundary(&self.buf, self.buf.len().saturating_sub(overlap));

                    let mut base_found = rule_spans.clone();
                    append_known_echoes(
                        &self.buf,
                        &rule_spans,
                        known,
                        None,
                        self.last_committed_byte,
                        has_long_entries.then_some(MAX_DYNAMIC_OVERLAP_BYTES),
                        &mut base_found,
                    );
                    let pre_merged = first_and_longest(base_found);

                    let mut all_spans: Vec<WindowSpan<'_>> = pre_merged
                        .iter()
                        .copied()
                        .map(|span| WindowSpan {
                            span,
                            verified_long: None,
                        })
                        .collect();

                    if has_long_entries {
                        append_long_known_echoes_pull(
                            &self.buf,
                            target_commit,
                            &rule_spans,
                            &pre_merged,
                            known,
                            self.last_committed_byte,
                            &self.src,
                            input,
                            budget,
                            &mut all_spans,
                        )?;
                    }

                    let merged = merge_window_spans(all_spans);

                    if let Some(first) = merged.first()
                        && first.verified_long.is_none()
                        && first.span.start == 0
                        && (first.span.end == self.buf.len() || first.span.reached_eof)
                    {
                        let f = first.span;
                        if f.kind == "PRIVATE_KEY" {
                            let last_b = self.buf.as_bytes()[..f.end].last().copied();
                            let was_mid_line = f.end == self.buf.len();
                            self.pending = Some(PendingWindowEmit::new(
                                0,
                                f.end,
                                Vec::new(),
                                Some("PRIVATE_KEY"),
                                last_b,
                                AfterWindowEmit::EnterOpenKeySkip { was_mid_line },
                            ));
                            return Ok(true);
                        }
                        if f.kind == KEEP_SPAN {
                            let len = self.buf.len();
                            let last_b = self.buf.as_bytes().last().copied();
                            self.pending = Some(PendingWindowEmit::new(
                                len,
                                len,
                                Vec::new(),
                                None,
                                last_b,
                                AfterWindowEmit::EnterKeepDataUrlSkip,
                            ));
                            return Ok(true);
                        }
                        self.mode = WindowMode::Done;
                        return Err(StoreError::ScopeLimitExceeded(
                            "streaming redaction span filled entire 64 KiB window".into(),
                        ));
                    }

                    let mut commit_end = target_commit;
                    if let Some(hdr_start) = open_key_clamp_start(&self.buf, &rule_spans) {
                        commit_end = commit_end.min(hdr_start);
                    }

                    let mut winning_long: Option<(usize, usize, &'static str, &str)> = None;
                    for w in &merged {
                        let f = w.span;
                        if f.start >= commit_end {
                            break;
                        }
                        if let Some(value) = w.verified_long {
                            winning_long = Some((f.start, f.end, f.kind, value));
                            commit_end = f.start;
                            break;
                        }
                        if f.end == self.buf.len() || f.reached_eof {
                            commit_end = commit_end.min(f.start);
                            break;
                        }
                        if f.end > commit_end {
                            commit_end = f.end;
                        }
                    }

                    let found: Vec<Span> = merged.iter().map(|w| w.span).collect();
                    let planned = winning_long.map_or(commit_end, |(_, end, ..)| end);
                    let long = winning_long.map(|(.., value)| value);
                    commit_end = self.cuts.settle(
                        &self.buf,
                        &found,
                        known.rules,
                        planned,
                        long,
                        self.src.read,
                        || PullAhead { src: self.src.src.clone(), input, budget },
                    )?;

                    if let Some((start, end, kind, value)) = winning_long
                        && commit_end == end
                    {
                        let committed_spans: Vec<Span> = found
                            .into_iter()
                            .take_while(|f| f.start < start)
                            .collect();
                        let drain_end = end.min(self.buf.len());
                        let skip_beyond = end.saturating_sub(self.buf.len());
                        self.pending = Some(PendingWindowEmit::new(
                            start,
                            drain_end,
                            committed_spans,
                            Some(kind),
                            value.as_bytes().last().copied(),
                            if skip_beyond > 0 {
                                AfterWindowEmit::SkipLongTail {
                                    remaining: skip_beyond,
                                }
                            } else {
                                AfterWindowEmit::Continue
                            },
                        ));
                        return Ok(true);
                    }

                    if commit_end == 0 {
                        self.mode = WindowMode::Done;
                        return Err(StoreError::ScopeLimitExceeded(
                            "streaming redaction made zero forward progress".into(),
                        ));
                    }

                    let committed_spans: Vec<Span> = found
                        .into_iter()
                        .take_while(|f| f.start < commit_end)
                        .collect();
                    let last_b = Some(self.buf.as_bytes()[commit_end - 1]);
                    self.pending = Some(PendingWindowEmit::new(
                        commit_end,
                        commit_end,
                        committed_spans,
                        None,
                        last_b,
                        AfterWindowEmit::Continue,
                    ));
                    return Ok(true);
                }
            }
        }
    }

    /// Pulls JSON-escaped scrubbed bytes into `out` up to `max_bytes`.
    /// Returns `Ok(true)` once the entire stream is exhausted (with `pending == None`).
    pub(super) fn pull_json_escaped(
        &mut self,
        input: &str,
        known: &Known,
        budget: &VerifyBudget,
        out: &mut Vec<u8>,
        max_bytes: usize,
    ) -> StoreResult<bool> {
        while out.len() < max_bytes {
            if let Some(mut pending) = self.pending.take() {
                let done = pending.pull_json_escaped(&self.buf, out, max_bytes);
                if done {
                    self.finish_pending(pending, input, budget)?;
                } else {
                    self.pending = Some(pending);
                    return Ok(false);
                }
                continue;
            }
            if !self.advance_next_pending(input, known, budget)? {
                return Ok(true);
            }
        }
        Ok(self.is_done())
    }
}

struct PrefixCollector {
    out: String,
    out_chars: usize,
    max_chars: usize,
    one_line: bool,
    started: bool,
    pending_blanks: String,
    pending_blank_chars: usize,
}

impl PrefixCollector {
    fn new(max_chars: usize, one_line: bool) -> Self {
        Self {
            out: String::with_capacity(max_chars.min(4096)),
            out_chars: 0,
            max_chars,
            one_line,
            started: false,
            pending_blanks: String::new(),
            pending_blank_chars: 0,
        }
    }

    fn push_str(&mut self, s: &str) -> bool {
        if self.out_chars >= self.max_chars {
            return true;
        }
        if !self.one_line {
            for c in s.chars() {
                self.out.push(c);
                self.out_chars += 1;
                if self.out_chars >= self.max_chars {
                    return true;
                }
            }
            return false;
        }
        for c in s.chars() {
            if c.is_whitespace() || c.is_control() {
                if self.started && self.out_chars + self.pending_blank_chars < self.max_chars {
                    self.pending_blanks.push(if c.is_control() { ' ' } else { c });
                    self.pending_blank_chars += 1;
                }
            } else {
                self.started = true;
                if self.pending_blank_chars > 0 {
                    self.out.push_str(&self.pending_blanks);
                    self.out_chars += self.pending_blank_chars;
                    self.pending_blanks.clear();
                    self.pending_blank_chars = 0;
                    if self.out_chars >= self.max_chars {
                        return true;
                    }
                }
                self.out.push(c);
                self.out_chars += 1;
                if self.out_chars >= self.max_chars {
                    return true;
                }
            }
        }
        false
    }
}

/// Windowed streaming prefix redactor (`O(1)` RAM, zero mid-secret pre-cut).
pub(super) fn scrub_text_windowed_prefix_inner(
    full: &str,
    known: &Known,
    max_chars: usize,
    strip_marker: Option<&str>,
    one_line: bool,
) -> StoreResult<String> {
    known.check_limit()?;
    if max_chars == 0 {
        return Ok(String::new());
    }
    let input = match strip_marker {
        Some(marker) if !marker.is_empty() => full.strip_prefix(marker).unwrap_or(full),
        _ => full,
    };
    if input.is_empty() {
        return Ok(String::new());
    }
    let budget = VerifyBudget::new(input.len().saturating_mul(4).saturating_add(65_536));
    let mut state = WindowScrubState::new(PlainPullSource::new(0, input.len()));
    let mut collector = PrefixCollector::new(max_chars, one_line);

    while state.advance_next_pending(input, known, &budget)? {
        let pending = state.pending.take().unwrap();
        if pending.drain_into_prefix(&state.buf, &mut collector) {
            break;
        }
        state.finish_pending(pending, input, &budget)?;
    }

    Ok(collector.out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::LazyLock;
    use super::super::RuleSet;
    static STD_RULES: LazyLock<RuleSet> = LazyLock::new(RuleSet::standard);

    fn make_b64_lines(num_lines: usize, line_len: usize, seed: usize) -> String {
        const ALPHA: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut s = String::with_capacity(num_lines * (line_len + 1));
        for row in 0..num_lines {
            for col in 0..line_len {
                let idx = (row.wrapping_mul(31) + col.wrapping_mul(7) + seed) % ALPHA.len();
                s.push(ALPHA[idx] as char);
            }
            s.push('\n');
        }
        s
    }

    fn run_discover_and_scrub(input: &str) -> StoreResult<(Known, String)> {
        let mut known = Known::new(&STD_RULES);
        discover_stream(PlainSource::new(input), &mut known)?;
        let budget = VerifyBudget::new(input.len().saturating_mul(4).saturating_add(65_536));
        let mut out = Vec::new();
        scrub_stream(PlainSource::new(input), &known, Sink::Raw, &budget, &mut out)?;
        Ok((known, String::from_utf8(out).unwrap()))
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[derive(Clone)]
    struct CountingSource<'s> {
        inner: PlainSource<'s>,
        fills: std::rc::Rc<Cell<usize>>,
    }

    #[cfg(not(target_arch = "wasm32"))]
    impl DecodedSource for CountingSource<'_> {
        fn fill(&mut self, out: &mut String, max: usize) -> StoreResult<bool> {
            self.fills.set(self.fills.get() + 1);
            self.inner.fill(out, max)
        }
    }

    #[test]
    fn rsa_2048_and_4096_pem_straddling_window_boundary() {
        for (bits, lines) in [(2048, 25), (4096, 49)] {
            let key = format!(
                "-----BEGIN RSA PRIVATE KEY-----\n{}MIIEpAIBAAKCAQEA1234==\n-----END RSA PRIVATE KEY-----",
                make_b64_lines(lines, 64, bits)
            );
            // Place key so it straddles 65_536 (both inside [60_000..67_500) and right across 65_536).
            for offset in [60_000usize, 64_500usize] {
                let prefix = "x".repeat(offset);
                let suffix = "\nafter-key-ok";
                let input = format!("{prefix}{key}{suffix}");
                let (known, scrubbed) = run_discover_and_scrub(&input).unwrap();
                assert_eq!(
                    scrubbed,
                    format!("{prefix}[REDACTED:PRIVATE_KEY]{suffix}"),
                    "RSA-{bits} at offset {offset} leaked or corrupted surrounding bytes"
                );
                assert!(
                    known.entries().iter().any(|(v, k)| *k == "PRIVATE_KEY" && v == &key),
                    "RSA-{bits} at offset {offset} should be discovered intact in Pass 1"
                );
            }
        }
    }

    #[test]
    fn pgp_6_5kib_private_key_block_straddling_60000_to_67500() {
        let key = format!(
            "-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2\nComment: test key\n\n{}lQOYBG1234567890abcdef==\n=aBc1\n-----END PGP PRIVATE KEY BLOCK-----",
            make_b64_lines(102, 64, 4880)
        );
        assert!(key.len() > 6_500 && key.len() < 7_500, "unexpected PGP len {}", key.len());

        // Straddling [60_000..67_500), plus boundary inside armor headers / blank line.
        for offset in [60_000usize, 65_490usize, 65_460usize] {
            let prefix = "p".repeat(offset);
            let suffix = "\npost-pgp-tail";
            let input = format!("{prefix}{key}{suffix}");
            let (known, scrubbed) = run_discover_and_scrub(&input).unwrap();
            assert_eq!(
                scrubbed,
                format!("{prefix}[REDACTED:PRIVATE_KEY]{suffix}"),
                "PGP key at offset {offset} leaked"
            );
            assert!(
                known.entries().iter().any(|(v, k)| *k == "PRIVATE_KEY" && v == &key),
                "PGP key at offset {offset} not learned intact in Pass 1"
            );
        }
    }

    #[test]
    fn rfc1421_encrypted_pem_over_4kib_straddling_60000_to_67500() {
        let key = format!(
            "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF\n\n{}abcd1234EFGH5678==\n-----END RSA PRIVATE KEY-----",
            make_b64_lines(95, 64, 1421)
        );
        assert!(key.len() > 4 * 1024 && key.len() < 7_500);

        for offset in [60_000usize, 65_470usize] {
            let prefix = "e".repeat(offset);
            let suffix = "\npost-enc-pem";
            let input = format!("{prefix}{key}{suffix}");
            let (known, scrubbed) = run_discover_and_scrub(&input).unwrap();
            assert_eq!(
                scrubbed,
                format!("{prefix}[REDACTED:PRIVATE_KEY]{suffix}"),
                "RFC1421 encrypted PEM at offset {offset} leaked"
            );
            assert!(
                known.entries().iter().any(|(v, k)| *k == "PRIVATE_KEY" && v == &key),
                "RFC1421 encrypted PEM at offset {offset} not learned intact in Pass 1"
            );
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn adversarial_repeated_begin_headers_bounded_window_steps() {
        let input = "-----BEGIN PRIVATE KEY-----".repeat(100_000);
        let fills = std::rc::Rc::new(Cell::new(0usize));
        let src = CountingSource {
            inner: PlainSource::new(&input),
            fills: fills.clone(),
        };
        let mut known = Known::new(&STD_RULES);
        discover_stream(src, &mut known).unwrap();
        let discover_fills = fills.get();
        let expected_windows = input.len() / (WINDOW_BYTES - MIN_OVERLAP_BYTES) + 4;
        assert!(
            discover_fills <= expected_windows * 2,
            "discover_stream took {discover_fills} fills (expected <= {})",
            expected_windows * 2
        );

        fills.set(0);
        let src2 = CountingSource {
            inner: PlainSource::new(&input),
            fills: fills.clone(),
        };
        let budget = VerifyBudget::new(input.len() * 4 + 65_536);
        let mut out = Vec::new();
        scrub_stream(src2, &known, Sink::Raw, &budget, &mut out).unwrap();
        let scrub_fills = fills.get();
        assert!(
            scrub_fills <= expected_windows * 2,
            "scrub_stream took {scrub_fills} fills (expected <= {})",
            expected_windows * 2
        );
        assert_eq!(String::from_utf8(out).unwrap(), input);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn huge_100kib_pem_and_pgp_keys_ending_on_newline_miiep_and_partial_end() {
        // Case 1: 100 KiB PEM key where byte 65_536 lands on:
        //   (a) exact '\n' after a 64-char base64 line
        //   (b) "MIIEp" (<16 pure letters)
        //   (c) "-----E" (partial END line)
        let header = "-----BEGIN PRIVATE KEY-----\n";
        let end_line = "-----END PRIVATE KEY-----";
        let line = format!("{}\n", "MIIEpAIBAAKCAQEA0123456789abcdefghijklmnopqrstuvwxyz+/ABCDEFGHIJ");
        assert_eq!(line.len(), 65);

        // (a) Land on '\n': header(28) + 1007 * 65 + 64 + 1 = 65_548; adjust first line or prefix.
        // Start key at byte 0: construct 100 KiB key with line_len = 64 so byte 65_536 lands on '\n':
        // 65_536 - 28 = 65_508. 65_508 = 1007 * 65 + 53 (so 53 bytes into line 1008).
        // With 63-char lines (64 B/line with \n): 65_508 = 1023 * 64 + 36.
        // With 64-char lines (65 B/line) and prefix_pad so key starts at 0 in Window 2:
        // Wait: if key starts at 0 in Window 1, exact line_len = 66 (67 B/line):
        // Let's find line_len where (65_536 - header.len()) % (line_len + 1) == 0 -> lands right after '\n'!
        // 65_508 = 4 * 16377 = 12 * 5459 = 12 * 53 * 103 -> 65_508 % 53 == 0 (52-char base64 + '\n')!
        let pem_nl = format!("{header}{}{end_line}", make_b64_lines(2000, 52, 1));
        assert_eq!(pem_nl.as_bytes()[65_535], b'\n');
        let input_nl = format!("{pem_nl}\nsafe-after-nl");
        let (_, out_nl) = run_discover_and_scrub(&input_nl).unwrap();
        assert_eq!(out_nl, "[REDACTED:PRIVATE_KEY]\nsafe-after-nl");

        // (b) Land on "MIIEp" (5 pure letters right at 65_531..65_536):
        // Need 65_531 - 28 = 65_503 divisible by (line_len + 1).
        // 65_503 = 65 * 1007 + 48 -> use 64-char lines? 65_503 % 61 = 51... let's compute exact divisor:
        // 65_503 = 7 * 9357? No: 65_503 / 71 = 922 rem 41. Let's just prefix with armor header of exact length!
        // With `Comment: AAA...\n`, header_total = 65_536 - 5 - 1007 * 65 = 65_531 - 65_455 = 76!
        // header (28) + "Comment: " (9) + 38*'x' + "\n" (1) = 76 bytes!
        let hdr_miiep = format!("{header}Comment: {}\n", "x".repeat(38));
        assert_eq!(hdr_miiep.len() + 1007 * 65, 65_531);
        let miiep_line = format!("MIIEp{}\n", "A1b2C3d4E5f6G7h8I9j0+/".repeat(3).get(..59).unwrap());
        assert_eq!(miiep_line.len(), 65);
        let pem_miiep = format!(
            "{hdr_miiep}{}{miiep_line}{}{end_line}",
            make_b64_lines(1007, 64, 2),
            make_b64_lines(600, 64, 3),
        );
        assert_eq!(&pem_miiep[65_531..65_536], "MIIEp");
        let input_miiep = format!("{pem_miiep}\nsafe-after-miiep");
        let (_, out_miiep) = run_discover_and_scrub(&input_miiep).unwrap();
        assert_eq!(out_miiep, "[REDACTED:PRIVATE_KEY]\nsafe-after-miiep");

        // (c) Land on "-----E" (6 bytes at 65_530..65_536):
        // header_total = 65_530 - 1007 * 65 = 75 bytes -> "Comment: " + 37*'y' + "\n" = 47 + 28 = 75!
        let hdr_end = format!("{header}Comment: {}\n", "y".repeat(37));
        assert_eq!(hdr_end.len() + 1007 * 65, 65_530);
        let pem_end = format!("{hdr_end}{}{end_line}", make_b64_lines(1007, 64, 4));
        assert_eq!(&pem_end[65_530..65_536], "-----E");
        let input_end = format!("{pem_end}\nsafe-after-end");
        let (_, out_end) = run_discover_and_scrub(&input_end).unwrap();
        assert_eq!(out_end, "[REDACTED:PRIVATE_KEY]\nsafe-after-end");

        // (d) 100 KiB PGP key with blank line + Version header + =XXXX CRC + END split across second 64 KiB boundary!
        let pgp_hdr = "-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2\n\n";
        let pgp_end = "-----END PGP PRIVATE KEY BLOCK-----";
        // Put -----END PGP PRIVATE KEY BLOCK----- straddling 131_072 (inside open_key_skip!).
        let pgp_body = make_b64_lines(2014, 64, 5);
        let pgp_key = format!("{pgp_hdr}{pgp_body}shortTail1234==\n=xYz9\n{pgp_end}");
        assert!(pgp_key.len() > 130_000);
        let input_pgp = format!("pre\n{pgp_key}\nsafe-after-pgp");
        let (_, out_pgp) = run_discover_and_scrub(&input_pgp).unwrap();
        assert_eq!(out_pgp, "pre\n[REDACTED:PRIVATE_KEY]\nsafe-after-pgp");
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn markdown_300kib_data_image_url_kept_and_trailing_secret_redacted() {
        let prefix = format!("{}![chart](", "intro text\n".repeat(20_000));
        let data_url = format!("data:image/png;base64,{}", "A".repeat(120_000));
        let secret = concat!("sk_", "live_", "0123456789abcdefghijklmno");
        let input = format!("{prefix}{data_url})\nAPI_KEY={secret}\ndone");
        assert!(input.len() > 300_000);

        let (known, scrubbed) = run_discover_and_scrub(&input).unwrap();
        assert!(
            known.entries().iter().any(|(v, _)| v == secret),
            "secret after 120 KiB data URL must be discovered"
        );
        let expected = format!("{prefix}{data_url})\nAPI_KEY=[REDACTED:API_KEY]\ndone");
        assert_eq!(scrubbed, expected);

        // Also exercise the rewired rules.rs plain-text entrypoints directly.
        let mut known_plain = Known::new(&STD_RULES);
        super::super::rules::discover_text_windowed(&input, &mut known_plain).unwrap();
        let mut out_plain = Vec::new();
        super::super::rules::scrub_large_plain_text_into(&input, &known_plain, &mut out_plain).unwrap();
        assert_eq!(String::from_utf8(out_plain).unwrap(), expected);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn json_inner_source_data_image_with_nul_escapes_valid_json() {
        let raw_inner = format!("data:image/png;base64,\\u0000{}", "A".repeat(100_000));
        let known = Known::new(&STD_RULES);
        let budget = VerifyBudget::new(raw_inner.len() * 4 + 65_536);
        let mut out = Vec::new();
        out.push(b'"');
        scrub_stream(
            JsonInnerSource::new(raw_inner.as_bytes()),
            &known,
            Sink::JsonEscaped,
            &budget,
            &mut out,
        )
        .unwrap();
        out.push(b'"');
        let json_str = String::from_utf8(out).unwrap();
        let decoded: String = serde_json::from_str(&json_str).expect("must be valid JSON string");
        assert_eq!(decoded, format!("data:image/png;base64,\0{}", "A".repeat(100_000)));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn learned_2kib_and_40kib_secrets_with_multibyte_utf8_at_32768() {
        // 2 KiB learned secret straddling 64 KiB boundary.
        let secret_2k = format!("tok2k_{}", "Z9x8Y7w6".repeat(256));
        assert!(secret_2k.len() > 2 * 1024 && secret_2k.len() < 4 * 1024);
        let mut known_2k = Known::new(&STD_RULES);
        known_2k.learn_field("api_secret", &secret_2k);
        assert_eq!(known_2k.max_entry_len(), secret_2k.len());

        let pre_2k = format!("{}:", "a".repeat(64_000));
        let post_2k = format!(":{}", "b".repeat(10_000));
        let input_2k = format!("{pre_2k}{secret_2k}{post_2k}");
        let budget_2k = VerifyBudget::new(input_2k.len() * 4 + 65_536);
        let mut out_2k = Vec::new();
        scrub_stream(PlainSource::new(&input_2k), &known_2k, Sink::Raw, &budget_2k, &mut out_2k).unwrap();
        assert_eq!(String::from_utf8(out_2k).unwrap(), format!("{pre_2k}[REDACTED:SECRET]{post_2k}"));

        // 40 KiB learned secret with 4-byte emoji '🦀' straddling byte 32_768 AND CJK '中' near it.
        // Place '🦀' at bytes 32_766..32_770 (strictly straddling 32_768!).
        let mut secret_40k = String::with_capacity(40_960);
        secret_40k.push_str(&"s".repeat(32_763));
        secret_40k.push('中'); // bytes 32_763..32_766
        secret_40k.push('🦀'); // bytes 32_766..32_770 (straddles 32_768!)
        secret_40k.push('文'); // bytes 32_770..32_773
        while secret_40k.len() < 40_960 {
            secret_40k.push('9');
        }
        assert_eq!(secret_40k.len(), 40_960);
        assert!(!secret_40k.is_char_boundary(32_768));

        let mut known_40k = Known::new(&STD_RULES);
        known_40k.learn_field("secret_blob", &secret_40k);
        assert_eq!(known_40k.max_entry_len(), 40_960);

        // Test BOTH [2_000..42_960) (fully in buf) AND [30_000..70_960) (straddling buf / unread cursor).
        for start_off in [2_000usize, 30_000usize] {
            let prefix = format!("{}|", "p".repeat(start_off - 1));
            let suffix = format!("|TAIL_MARKER_123|{}", "q".repeat(40_000));
            let input = format!("{prefix}{secret_40k}{suffix}");
            assert_eq!(prefix.len(), start_off);
            let budget = VerifyBudget::new(input.len() * 4 + 65_536);
            let mut out = Vec::new();
            scrub_stream(PlainSource::new(&input), &known_40k, Sink::Raw, &budget, &mut out).unwrap();
            let actual = String::from_utf8(out).unwrap();
            let expected = format!("{prefix}[REDACTED:SECRET]{suffix}");
            assert_eq!(
                actual, expected,
                "40 KiB secret at [{start_off}..{}) leaked, panicked, or dropped/duplicated bytes",
                start_off + secret_40k.len()
            );

            // Right-adjacent alphanumeric beyond buf.len() must NOT over-redact!
            let joined_right = format!("{prefix}{secret_40k}z{suffix}");
            let budget_r = VerifyBudget::new(joined_right.len() * 4 + 65_536);
            let mut out_r = Vec::new();
            scrub_stream(PlainSource::new(&joined_right), &known_40k, Sink::Raw, &budget_r, &mut out_r).unwrap();
            assert_eq!(
                String::from_utf8(out_r).unwrap(),
                joined_right,
                "40 KiB secret followed by alnum 'z' at {start_off} must not over-redact"
            );
        }
    }

    #[test]
    fn stands_alone_across_window_drain_does_not_over_redact() {
        let secret = "secret1234";
        let mut known = Known::new(&STD_RULES);
        known.learn_field("token", secret);

        // overlap = 4096, window = 65536 -> first drain commits 61_440 bytes.
        // Place 'x' at byte 61_439 and "secret1234" at byte 61_440 so drain splits `x|secret1234`.
        let split_at = WINDOW_BYTES - MIN_OVERLAP_BYTES;
        let prefix_alnum = format!("{}x", " ".repeat(split_at - 1));
        let suffix = format!(" {}", "z".repeat(10_000));
        let input_joined = format!("{prefix_alnum}{secret}{suffix}");
        let budget = VerifyBudget::new(input_joined.len() * 4 + 65_536);
        let mut out_joined = Vec::new();
        scrub_stream(PlainSource::new(&input_joined), &known, Sink::Raw, &budget, &mut out_joined).unwrap();
        assert_eq!(
            String::from_utf8(out_joined).unwrap(),
            input_joined,
            "x|secret1234 split across drain must NOT over-redact"
        );

        // Non-alnum '!' at byte 61_439 -> `!|secret1234` MUST still redact!
        let prefix_punct = format!("{}!", " ".repeat(split_at - 1));
        let input_sep = format!("{prefix_punct}{secret}{suffix}");
        let mut out_sep = Vec::new();
        scrub_stream(PlainSource::new(&input_sep), &known, Sink::Raw, &budget, &mut out_sep).unwrap();
        assert_eq!(
            String::from_utf8(out_sep).unwrap(),
            format!("{prefix_punct}[REDACTED:SECRET]{suffix}")
        );
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn verification_budget_exhaustion_fails_closed() {
        // Repeating-40KiB-secret bomb: prefix starts with '!' so stands_alone is true at every '!' position.
        let secret = format!("{}B", "!A".repeat(20_000));
        let mut known = Known::new(&STD_RULES);
        known.learn_field("secret_blob", &secret);

        let haystack = "!A".repeat(100_000);
        let budget = VerifyBudget::new(haystack.len() * 4 + 65_536);
        let mut out = Vec::new();
        let err = scrub_stream(PlainSource::new(&haystack), &known, Sink::Raw, &budget, &mut out)
            .expect_err("repeating 40 KiB verification bomb must fail closed");
        assert!(
            matches!(err, StoreError::ScopeLimitExceeded(_)),
            "expected ScopeLimitExceeded, got {err:?}"
        );
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn full_window_non_pem_non_keep_span_fails_closed() {
        let huge_api_key = format!("sk-{}", "a".repeat(70_000));
        let mut known = Known::new(&STD_RULES);
        let err1 = discover_stream(PlainSource::new(&huge_api_key), &mut known)
            .expect_err("70 KiB sk- key in discover_stream must fail closed");
        assert!(matches!(err1, StoreError::ScopeLimitExceeded(_)));

        let budget = VerifyBudget::new(huge_api_key.len() * 4 + 65_536);
        let mut out = Vec::new();
        let err2 = scrub_stream(PlainSource::new(&huge_api_key), &known, Sink::Raw, &budget, &mut out)
            .expect_err("70 KiB sk- key in scrub_stream must fail closed");
        assert!(matches!(err2, StoreError::ScopeLimitExceeded(_)));
    }

    /// A credential as text writes it, put together at run time: what names it, its value, and what follows.
    struct Named {
        before: String,
        value: String,
        after: &'static str,
    }

    impl Named {
        fn text(&self) -> String {
            [self.before.as_str(), &self.value, self.after].concat()
        }
    }

    /// At least one credential for every rule with a capture group, some too short to be learned.
    fn named_credentials() -> Vec<Named> {
        use base64ct::{Base64, Encoding};
        let named = |before: &str, value: &str, after| Named { before: before.into(), value: value.into(), after };
        let long = ["q7Rt", "Zk29", "Lm4x", "Vb8n"].concat();
        let short = ["a7", "b2c"].concat();
        let digest = ["a1b2", "c3d4"].concat().repeat(3);
        let samples = vec![
            named("postgres://svc:", &long, "@db.internal/app\n"),
            named("https://svc:", &short, "@db.internal/app\n"),
            named("Authorization: Bearer ", &long, "\n"),
            named("Authorization: Basic ", &Base64::encode_string(format!("svc:{long}").as_bytes()), "\n"),
            named("MY_CLIENT_SECRET=", &long, "\n"),
            named("client_secret \t=  '", &long, "'\n"),
            named("key = ", &long, "\n"),
            // a digest is a credential here only for the word before `key`, which the rule's match leaves out
            named("api key: ", &digest, "\n"),
            named("密码：", &short, "\n"),
            named("密钥为 ", &long, "\n"),
            named("token 是 ", &short, "\n"),
        ];
        for rule in STD_RULES.rules.iter().filter(|r| r.re.captures_len() > 1) {
            assert!(
                samples.iter().any(|s| rule.re.captures(&s.text()).is_some_and(|c| c[1] == s.value)),
                "no credential for {}",
                rule.re
            );
        }
        samples
    }

    fn plain_lines(len: usize) -> String {
        let mut s = "plain words and nothing more\n".repeat(len / 29 + 1);
        s.truncate(len.saturating_sub(1));
        s.push('\n');
        s
    }

    fn push_scrub(text: &str, known: &Known) -> (StoreResult<()>, String) {
        let budget = VerifyBudget::new(text.len() * 4 + 65_536);
        let mut out = Vec::new();
        let result = scrub_stream(PlainSource::new(text), known, Sink::Raw, &budget, &mut out);
        (result, String::from_utf8(out).unwrap())
    }

    fn pull_scrub(text: &str, known: &Known) -> (StoreResult<bool>, String) {
        let budget = VerifyBudget::new(text.len() * 4 + 65_536);
        let mut state = WindowScrubState::new(PlainPullSource::new(0, text.len()));
        let mut out = vec![b'"'];
        let result = state.pull_json_escaped(text, known, &budget, &mut out, usize::MAX);
        out.push(b'"');
        (result, serde_json::from_slice(&out).unwrap())
    }

    /// Discovery, push and pull over `text` in windows find what one pass over all of it finds. `known` holds none of
    /// its values, so an echo cannot stand in for a match that a window lost.
    fn assert_same_as_buffered(text: &str, known: &Known, at: &str) {
        use super::super::rules::{apply, find};
        let mut buffered = Known::new(&STD_RULES);
        let found = find(text, &mut buffered);
        let expected = apply(text, &found, known).expect("the buffered path finds the credential");

        let mut windowed = Known::new(&STD_RULES);
        discover_stream(PlainSource::new(text), &mut windowed).unwrap();
        assert!(windowed.entries() == buffered.entries(), "discovery differs: {at}");

        let (result, pushed) = push_scrub(text, known);
        result.unwrap();
        assert!(pushed == expected, "push differs: {at}");
        let (result, pulled) = pull_scrub(text, known);
        assert!(result.unwrap(), "pull is not done: {at}");
        assert!(pulled == expected, "pull differs: {at}");
    }

    /// Puts `boundary` before `named`, then after each of its first `bytes` bytes.
    fn sweep(named: &Named, bytes: usize, boundary: usize, known: &Known) {
        let credential = named.text();
        // over an overlap long, so that the window cut at `boundary` is not the last
        let tail = plain_lines(2 * MIN_OVERLAP_BYTES.max(known.max_entry_len().min(MAX_DYNAMIC_OVERLAP_BYTES)));
        let lines = plain_lines(boundary + 1);
        for start in boundary - bytes..=boundary + 1 {
            let text = [&lines[..start - 1], "\n", &credential, &tail].concat();
            assert_same_as_buffered(&text, known, &format!("{:?} at {start}", named.before));
        }
    }

    #[test]
    fn audit_03_named_credentials_survive_every_split_at_the_first_boundary() {
        let none = Known::new(&STD_RULES);
        for named in named_credentials() {
            sweep(&named, named.text().len() + 1, WINDOW_BYTES - MIN_OVERLAP_BYTES, &none);
        }
    }

    #[test]
    fn audit_03_named_credentials_survive_every_split_at_a_later_boundary() {
        let none = Known::new(&STD_RULES);
        for named in named_credentials() {
            sweep(&named, named.before.len() + 1, 2 * (WINDOW_BYTES - MIN_OVERLAP_BYTES), &none);
        }
    }

    #[test]
    fn audit_03_named_credentials_survive_every_split_with_the_widest_overlap() {
        // A learned value over 32 KiB moves the boundary and turns the search for verified long matches on.
        let mut known = Known::new(&STD_RULES);
        known.learn(&["Zk29", "q7Rt"].concat().repeat(5_000), "SECRET");
        assert!(known.max_entry_len() > MAX_DYNAMIC_OVERLAP_BYTES);
        // Discovery's own overlap does not depend on what is known, so only the scrubbers are cut here.
        for named in named_credentials() {
            sweep(&named, named.before.len() + 1, WINDOW_BYTES - MAX_DYNAMIC_OVERLAP_BYTES, &known);
        }
    }

    #[test]
    fn audit_03_a_context_inside_another_value_is_not_split_from_it() {
        // The secret's value is the URL's scheme: a cut before the URL would leave the scheme without its field.
        let named = Named {
            before: ["client_secret=", "abcd", "ef12", "://svc:"].concat(),
            value: ["a7", "b2c"].concat(),
            after: "@db.internal/app\n",
        };
        let spans = find_plain_spans(&named.text(), &STD_RULES);
        assert_eq!(spans.iter().map(|f| f.kind).collect::<Vec<_>>(), ["SECRET", "PASSWORD"]);
        sweep(&named, named.text().len(), WINDOW_BYTES - MIN_OVERLAP_BYTES, &Known::new(&STD_RULES));
    }

    #[test]
    fn audit_03_no_progress_without_splitting_a_credential_fails_closed() {
        let part = ["q7Rt", "Zk29"].concat();
        let field = ["client_", "secret="].concat();
        let cases = [
            ("a value over a window long", format!("intro\n{field}"), part.repeat(9_000)),
            ("a scheme's value over a window long", "intro\nAuthorization: Bearer ".to_owned(), part.repeat(9_000)),
            ("a name up to the boundary", format!("{}_{field}", "x".repeat(61_430)), part.repeat(2)),
        ];
        let none = Known::new(&STD_RULES);
        for (case, before, value) in cases {
            let text = [before.as_str(), &value, "\n", &plain_lines(2 * MIN_OVERLAP_BYTES)].concat();
            let mut known = Known::new(&STD_RULES);
            let discovered = discover_stream(PlainSource::new(&text), &mut known);
            assert!(matches!(discovered, Err(StoreError::ScopeLimitExceeded(_))), "discovery of {case}");
            assert!(known.entries().is_empty(), "{case} was learned in part");

            let (pushed, out) = push_scrub(&text, &none);
            assert!(matches!(pushed, Err(StoreError::ScopeLimitExceeded(_))), "push of {case}");
            assert!(!out.contains(&part), "push of {case} wrote some of the value");
            let (pulled, out) = pull_scrub(&text, &none);
            assert!(matches!(pulled, Err(StoreError::ScopeLimitExceeded(_))), "pull of {case}");
            assert!(!out.contains(&part), "pull of {case} wrote some of the value");
        }
    }

    #[test]
    fn audit_03_long_strings_are_scrubbed_through_every_scope_entry_point() {
        use super::super::{NoopHook, Scope};
        // Too short to be learned, so nothing but the match itself redacts it.
        let (name, value) = ("密码：", ["a7", "b2c"].concat());
        let head = plain_lines(WINDOW_BYTES - MIN_OVERLAP_BYTES - name.len());
        let tail = plain_lines(260 * 1024);
        let text = [&head, name, &value, "\n", &tail].concat();
        let expected = [&head, name, "[REDACTED:PASSWORD]\n", &tail].concat();
        assert!(text.len() > super::super::STREAM_SMALL_STRING_BYTES);

        let mut scope = Scope::with_rules(&STD_RULES);
        scope.discover_text(&text).unwrap();
        assert!(scope.apply_text(&text).unwrap() == expected, "apply_text");
        let prefix = scope.scrub_text_windowed_prefix(&text, usize::MAX, None, false).unwrap();
        assert!(prefix == expected, "scrub_text_windowed_prefix");

        let line = serde_json::json!({ "text": text }).to_string();
        let expected_line = serde_json::json!({ "text": expected }).to_string();
        scope.discover(&line).unwrap();
        assert!(scope.scrub_line_with_hook(&line, &NoopHook).unwrap() == expected_line, "scrub_line_with_hook");
        let mut cursor = scope.new_json_scrub_cursor(&line, &NoopHook, true).unwrap();
        let mut pulled = Vec::new();
        while let Some(chunk) = cursor.next_chunk(&line, &scope, &NoopHook, WINDOW_BYTES).unwrap() {
            pulled.extend_from_slice(&chunk);
        }
        assert!(pulled == expected_line.as_bytes(), "JsonScrubCursor");
    }

    /// What is wrong with discovery, push and pull over `text` in windows: each must do what one pass over all of it
    /// does, or refuse with `ScopeLimitExceeded` having written no `part` of the value.
    fn not_buffered_nor_refused(text: &str, part: &str, known: &Known, at: &str) -> Vec<String> {
        use super::super::rules::{apply, find};
        let mut buffered = Known::new(&STD_RULES);
        let found = find(text, &mut buffered);
        let expected = apply(text, &found, known).expect("the buffered path finds the credential");
        assert!(!expected.contains(part), "the buffered path redacts the value: {at}");

        let mut wrong = Vec::new();
        let mut windowed = Known::new(&STD_RULES);
        match discover_stream(PlainSource::new(text), &mut windowed) {
            Ok(()) if windowed.entries() == buffered.entries() => {}
            Err(StoreError::ScopeLimitExceeded(_)) => {}
            other => wrong.push(format!("discovery of {at}: {other:?}, {} learned", windowed.entries().len())),
        }
        let (pushed, push_out) = push_scrub(text, known);
        let (pulled, pull_out) = pull_scrub(text, known);
        for (path, result, out) in [("push", pushed, push_out), ("pull", pulled.map(|_| ()), pull_out)] {
            match result {
                Ok(()) if out == expected => {}
                Err(StoreError::ScopeLimitExceeded(_)) if !out.contains(part) => {}
                other => wrong.push(format!("{path} of {at}: {other:?}, value written: {}", out.contains(part))),
            }
        }
        wrong
    }

    /// `before`, `value` and `after` with the first boundary at each of `splits` bytes into them.
    fn split_at_first_boundary(named: &Named, part: &str, case: &str, splits: &[usize]) -> Vec<String> {
        let none = Known::new(&STD_RULES);
        let lines = plain_lines(WINDOW_BYTES);
        let tail = plain_lines(3 * MIN_OVERLAP_BYTES);
        let mut wrong = Vec::new();
        for split in splits {
            let start = WINDOW_BYTES - MIN_OVERLAP_BYTES - split;
            let text = [&lines[..start - 1], "\n", &named.text(), &tail].concat();
            wrong.extend(not_buffered_nor_refused(&text, part, &none, &format!("{case}, cut {split} bytes in")));
        }
        wrong
    }

    #[test]
    fn audit_03_values_longer_than_the_overlap_are_redacted_or_refused() {
        use base64ct::{Base64, Encoding};
        let part = ["q7Rt", "Zk29"].concat();
        let long = part.repeat(5 * 1024 / part.len());
        let basic = Base64::encode_string(format!("svc:{long}").as_bytes());
        let mut wrong = Vec::new();
        for (case, before, value, after) in [
            ("a field's value", "client_secret=", &long, "\n"),
            ("a Bearer credential", "Authorization: Bearer ", &long, "\n"),
            ("a Basic credential", "Authorization: Basic ", &basic, "\n"),
            ("a URL's password", "https://svc:", &long, "@db.internal/app\n"),
        ] {
            assert!(value.len() > MIN_OVERLAP_BYTES);
            let named = Named { before: before.into(), value: value.clone(), after };
            let name = before.len();
            wrong.extend(split_at_first_boundary(
                &named, &value[64..96], case, &[0, 1, name - 1, name, name + 1, name + 2, name + 3, name + 500],
            ));
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn audit_03_names_further_from_the_value_than_the_overlap_are_redacted_or_refused() {
        let value = ["a7Rk", "b2c9"].concat();
        let gap = " ".repeat(5 * 1024);
        let user = "svc-".repeat(5 * 1024 / 4);
        let mut wrong = Vec::new();
        for (case, before, after) in [
            ("a field and blanks", format!("client_secret={gap}"), "\n"),
            ("a scheme and blanks", format!("Authorization: Bearer {gap}"), "\n"),
            ("a URL's long user", format!("https://{user}:"), "@db.internal/app\n"),
        ] {
            let middle = before.len() / 2;
            let named = Named { before, value: value.clone(), after };
            wrong.extend(split_at_first_boundary(&named, &value, case, &[0, 1, 30, 500, middle]));
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn audit_03_a_verified_long_value_does_not_split_a_name_from_its_value() {
        // The URL's user is a learned value over 32 KiB; its password is too short to be learned.
        let user = ["Zk29", "q7Rt"].concat().repeat(5_000);
        let value = ["a7", "b2c"].concat();
        let mut known = Known::new(&STD_RULES);
        known.learn(&user, "SECRET");
        assert!(known.max_entry_len() > MAX_DYNAMIC_OVERLAP_BYTES);
        let mut wrong = Vec::new();
        for start in [1, 5_000, WINDOW_BYTES - MAX_DYNAMIC_OVERLAP_BYTES - 9] {
            let text = [&plain_lines(start), "https://", &user, ":", &value, "@db.internal/app\n", &plain_lines(80_000)]
                .concat();
            // Discovery knows no long values: only the scrubbers are asked here.
            let found = not_buffered_nor_refused(&text, &format!(":{value}@"), &known, &format!("a URL at {start}"));
            wrong.extend(found.into_iter().filter(|w| !w.starts_with("discovery")));
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn audit_03_named_credentials_survive_every_split_in_escaped_json_strings() {
        use super::super::rules::{apply, find};
        let none = Known::new(&STD_RULES);
        let boundary = WINDOW_BYTES - MIN_OVERLAP_BYTES;
        // JSON writes each line's end in two bytes, so raw and decoded offsets differ.
        let (lines, tail) = (plain_lines(boundary + 1), plain_lines(2 * MIN_OVERLAP_BYTES));
        for named in named_credentials() {
            let credential = named.text();
            for start in (boundary - named.before.len() - 1..=boundary + 1).step_by(3) {
                let text = [&lines[..start - 1], "\n", &credential, &tail].concat();
                let json = serde_json::to_string(&text).unwrap();
                let raw = &json[1..json.len() - 1];
                let mut buffered = Known::new(&STD_RULES);
                let found = find(&text, &mut buffered);
                let expected = apply(&text, &found, &none).unwrap();
                let at = format!("{:?} at {start}", named.before);

                let mut windowed = Known::new(&STD_RULES);
                discover_stream(JsonInnerSource::new(raw.as_bytes()), &mut windowed).unwrap();
                assert!(windowed.entries() == buffered.entries(), "discovery differs: {at}");
                let budget = VerifyBudget::new(raw.len() * 4 + 65_536);
                let mut pushed = Vec::new();
                let source = JsonInnerSource::new(raw.as_bytes());
                scrub_stream(source, &none, Sink::JsonEscaped, &budget, &mut pushed).unwrap();
                let expected = serde_json::to_string(&expected).unwrap();
                let expected = &expected.as_bytes()[1..expected.len() - 1];
                assert!(pushed == expected, "push differs: {at}");
                let mut state = WindowScrubState::new(JsonInnerPullSource::new(1, json.len() - 1));
                let mut pulled = Vec::new();
                // Small pulls stop inside a window's output.
                let mut limit = 0;
                loop {
                    limit += 10_007;
                    if state.pull_json_escaped(&json, &none, &budget, &mut pulled, limit).unwrap() {
                        break;
                    }
                }
                assert!(pulled == expected, "pull differs: {at}");
            }
        }
    }

    /// Says `out` leaves nothing that `expected` has redacted: its text between markers is all in `expected`, in order.
    /// A window that starts inside a name may redact more, where what turns a match away was before it.
    fn redacts_at_least(out: &str, expected: &str) -> bool {
        static MARKER: LazyLock<regex::Regex> =
            LazyLock::new(|| regex::Regex::new(r"\[REDACTED(?::[A-Z_]+)?\]").unwrap());
        let mut rest = expected;
        MARKER.split(out).all(|piece| match rest.find(piece) {
            Some(at) => {
                rest = &rest[at + piece.len()..];
                true
            }
            None => false,
        })
    }

    #[test]
    fn audit_03_credentials_run_together_at_the_boundary_are_all_redacted() {
        use super::super::rules::{apply, find};
        assert!(redacts_at_least("a [REDACTED] b [REDACTED:TOKEN] d", "a [REDACTED] b c d"));
        assert!(!redacts_at_least("a x b c d", "a [REDACTED] b c d"));
        let none = Known::new(&STD_RULES);
        let mut parts: Vec<String> = named_credentials()
            .iter()
            .flat_map(|n| [n.before.clone(), n.value.clone(), n.after.trim_end().to_owned(), n.text()])
            .collect();
        // what is kept, a private key on lines of its own and a key that needs no name
        let armor = |edge: &str| ["-----", edge, " PRIVATE ", "KEY-----"].concat();
        parts.extend([
            "data:image/png;base64,iVBORw0KGgo=".to_owned(),
            "[REDACTED:TOKEN]".to_owned(),
            ["\n", &armor("BEGIN"), "\n", &make_b64_lines(4, 64, 3), &armor("END"), "\n"].concat(),
            ["sk_", "live_", &"a1B2c3D4".repeat(3)].concat(),
        ]);
        let between = ["", "", " ", "\n", ",", "; ", "/", "@", ":"];
        let boundary = WINDOW_BYTES - MIN_OVERLAP_BYTES;
        let lines = plain_lines(boundary + 1);
        let tail = plain_lines(2 * MIN_OVERLAP_BYTES);
        // xorshift: the same mixes on every run
        let mut state = 0x9E37_79B9_7F4A_7C15u64;
        let mut next = |n: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % n as u64) as usize
        };
        for round in 0..400 {
            let mut mix = String::new();
            for _ in 0..3 + next(6) {
                mix.push_str(&parts[next(parts.len())]);
                mix.push_str(between[next(between.len())]);
            }
            mix.push('\n');
            let cut = next(mix.len());
            let text = [&lines[..boundary - cut - 1], "\n", &mix, &tail].concat();
            let mut buffered = Known::new(&STD_RULES);
            let found = find(&text, &mut buffered);
            let expected = apply(&text, &found, &none).unwrap_or_else(|| text.clone());
            let mut windowed = Known::new(&STD_RULES);
            discover_stream(PlainSource::new(&text), &mut windowed).unwrap();
            // alone, or in the longer value of a match that is turned away when the text before the cut is seen
            let learned = |v: &(String, &str)| windowed.entries().iter().any(|(w, _)| w.contains(&v.0));
            assert!(buffered.entries().iter().all(learned), "discovery missed a value: {round}, cut {cut} bytes in");
            let (pushed, push_out) = push_scrub(&text, &none);
            pushed.unwrap();
            let (pulled, pull_out) = pull_scrub(&text, &none);
            assert!(pulled.unwrap(), "pull is not done: {round}");
            assert!(redacts_at_least(&push_out, &expected), "push left a value: {round}, cut {cut} bytes in");
            assert!(pull_out == push_out, "pull and push differ: {round}, cut {cut} bytes in");
        }
    }

    #[test]
    fn audit_03_every_rule_with_a_name_has_stages_that_go_on() {
        let none = Known::new(&STD_RULES);
        for (i, rule) in STD_RULES.rules.iter().enumerate() {
            let stages: Vec<&Stage> =
                STD_RULES.open_stages().iter().filter(|(r, _)| *r == i).map(|(_, s)| s).collect();
            assert_eq!(stages.is_empty(), rule.re.captures_len() == 1, "stages of {}", rule.re);
            for stage in stages {
                let caps = stage.text.captures(&stage.like).unwrap_or_else(|| panic!("{} is not like itself", stage.like));
                assert_eq!(caps.get(0).unwrap().start(), 0, "{} starts late", stage.like);
                assert_eq!(caps[1].is_empty(), !stage.value, "{} has more than its run", stage.like);
                assert!(find_plain_spans(&stage.like, none.rules).is_empty(), "{} is a credential", stage.like);
                for c in (0..0x80u8).filter(|&c| (stage.run)(c)) {
                    let on = [&stage.like, (c as char).to_string().repeat(70).as_str()].concat();
                    let found = stage.text.find(&on);
                    // an Authorization value's = ends it, and only more of them may follow
                    assert!(found.is_some_and(|m| m.start() == 0), "{on:?} leaves the stage");
                }
            }
        }
    }

    #[test]
    fn audit_03_long_runs_after_a_name_with_no_value_pass_unchanged() {
        let none = Known::new(&STD_RULES);
        let long = 5 * WINDOW_BYTES;
        let run = |c: &str| c.repeat(long / c.len());
        for (case, text) in [
            ("a blob with a name in it", format!("blob {}token{} end", run("Ab9_"), run("q7-Z"))),
            ("names alone", format!("{}\n", run("token"))),
            ("zeros after a letter", format!("call 0x{} end", run("0"))),
            ("a rule after a title", format!("Title{}\n", run("-"))),
            ("a name and blanks", format!("the password{}is not here\n", run(" "))),
            ("a field and blanks", format!("password:{}\nnext line\n", run(" "))),
            ("a scheme and blanks", format!("Authorization: Bearer{}\n", run("\t"))),
            ("a page and prose", format!("https://example.org{}\n", run("中文"))),
            ("a port and prose", format!("https://example.org:8443{}\n", run("中文"))),
            ("a CJK name and blanks", format!("密码：{}\n", run(" "))),
        ] {
            assert!(text.len() > super::super::STREAM_SMALL_STRING_BYTES);
            let mut learned = Known::new(&STD_RULES);
            discover_stream(PlainSource::new(&text), &mut learned).unwrap_or_else(|e| panic!("discovery of {case}: {e}"));
            assert!(learned.entries().is_empty(), "discovery of {case}");
            let (pushed, out) = push_scrub(&text, &none);
            pushed.unwrap_or_else(|e| panic!("push of {case}: {e}"));
            assert!(out == text, "push of {case}");
            let (pulled, out) = pull_scrub(&text, &none);
            assert!(pulled.unwrap_or_else(|e| panic!("pull of {case}: {e}")), "pull of {case} is not done");
            assert!(out == text, "pull of {case}");
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn audit_03_a_run_is_read_ahead_once() {
        #[derive(Clone)]
        struct ReadSource<'s> {
            inner: PlainSource<'s>,
            read: std::rc::Rc<Cell<usize>>,
        }
        impl DecodedSource for ReadSource<'_> {
            fn fill(&mut self, out: &mut String, max: usize) -> StoreResult<bool> {
                let before = out.len();
                let more = self.inner.fill(out, max)?;
                self.read.set(self.read.get() + out.len() - before);
                Ok(more)
            }
        }
        let text = "token".repeat(60 * WINDOW_BYTES / 5);
        let read = std::rc::Rc::new(Cell::new(0));
        let source = ReadSource { inner: PlainSource::new(&text), read: read.clone() };
        discover_stream(source, &mut Known::new(&STD_RULES)).unwrap();
        // once for each stage the names are in, and once for the windows
        assert!(read.get() < 6 * text.len(), "read {} bytes of {}", read.get(), text.len());
    }

    #[test]
    fn audit_03_a_path_far_before_its_value_is_still_a_path() {
        // the byte before the name turns the match away, so a window that starts with the name must not lose it
        let none = Known::new(&STD_RULES);
        let value = ["a7Rk", "b2c9", "Lm4x"].concat();
        let path = ["docs/", "api_key", ":", &" ".repeat(5 * 1024), &value, "\n"].concat();
        let lines = plain_lines(WINDOW_BYTES);
        for split in [0, 4, 5, 6, 12, 13, 14, 2_000] {
            let start = WINDOW_BYTES - MIN_OVERLAP_BYTES - split;
            let text = [&lines[..start - 1], "\n", &path, &plain_lines(3 * MIN_OVERLAP_BYTES)].concat();
            assert!(find_plain_spans(&text, &STD_RULES).is_empty());
            let (pushed, push_out) = push_scrub(&text, &none);
            pushed.unwrap();
            let (pulled, pull_out) = pull_scrub(&text, &none);
            pulled.unwrap();
            assert!(push_out == text, "push, cut {split} bytes in");
            assert!(pull_out == text, "pull, cut {split} bytes in");
        }
    }

    #[test]
    fn audit_03_a_name_over_a_window_from_its_value_is_refused() {
        let value = ["a7Rk", "b2c9", "Lm4x", "Vb8n"].concat();
        let long = 2 * WINDOW_BYTES + 77;
        let mut wrong = Vec::new();
        for (case, before, after) in [
            ("a field's long name", format!("intro\ntoken_{}=", "x".repeat(long)), "\n"),
            ("a field and blanks", format!("intro\nclient_secret{}= ", " ".repeat(long)), "\n"),
            ("a key and blanks", format!("intro\nkey: {}", " ".repeat(long)), "\n"),
            ("a scheme and blanks", format!("intro\nAuthorization:{}Bearer ", " ".repeat(long)), "\n"),
            ("a URL's user", format!("intro\nhttps://{}:", "svc-".repeat(long / 4)), "@db.internal/app\n"),
            ("a CJK name and blanks", format!("intro\n密码：{}", " ".repeat(long)), "\n"),
            ("a copula and blanks", format!("intro\ntoken 是{}", " ".repeat(long)), "\n"),
        ] {
            let text = [before.as_str(), &value, after, &plain_lines(3 * MIN_OVERLAP_BYTES)].concat();
            wrong.extend(not_buffered_nor_refused(&text, &value, &Known::new(&STD_RULES), case));
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn audit_03_a_long_value_past_the_window_keeps_what_depends_on_it() {
        let value = ["a7", "b2c"].concat();
        let long = ["Zk29", "q7Rt"].concat().repeat(12_000);
        assert!(long.len() > WINDOW_BYTES);
        let named = format!("{long}.token");
        let tail = plain_lines(3 * MIN_OVERLAP_BYTES);
        let scrubbed = |text: &str, known: &Known| {
            let (pushed, push_out) = push_scrub(text, known);
            let (pulled, pull_out) = pull_scrub(text, known);
            assert_eq!(pushed.is_ok(), pulled.is_ok());
            assert!(push_out == pull_out || pushed.is_err(), "pull and push differ");
            pushed.map(|()| push_out)
        };
        for at in [1usize, 5_000, 20_000] {
            let head = plain_lines(at);
            let mut known = Known::new(&STD_RULES);
            known.learn(&long, "SECRET");
            // what comes after the value depends on what is before it
            for (before, after) in [("https://", format!(":{value}@db.internal/app\n")), ("token=", format!("-{value}\n"))] {
                let text = [&head, before, &long, &after, &tail].concat();
                let refused = scrubbed(&text, &known);
                assert!(matches!(refused, Err(StoreError::ScopeLimitExceeded(_))), "{before} at {at}: {refused:?}");
            }
            // and here it does not
            for (before, after) in [("https://", "/app\n"), ("token=", "\n"), ("token = '", "', next\n"), ("", "\n")] {
                let text = [&head, before, &long, after, &tail].concat();
                let expected = [&head, before, "[REDACTED:SECRET]", after, &tail].concat();
                assert!(scrubbed(&text, &known).unwrap() == expected, "{before} at {at}");
            }
            // the value ends in a name
            let mut known = Known::new(&STD_RULES);
            known.learn(&named, "SECRET");
            let text = [&head, "", &named, "=", &value.repeat(2), "\n", &tail].concat();
            let refused = scrubbed(&text, &known);
            assert!(matches!(refused, Err(StoreError::ScopeLimitExceeded(_))), "a name at {at}: {refused:?}");
            let text = [&head, "", &named, "\n", &tail].concat();
            assert!(scrubbed(&text, &known).unwrap() == [&head, "[REDACTED:SECRET]\n", &tail].concat());
        }
    }

    #[test]
    fn known_may_change_and_max_entry_len() {
        let mut known = Known::new(&STD_RULES);
        assert_eq!(known.max_entry_len(), 0);
        assert!(!known.may_change("plain boring text 12345"));
        assert!(known.may_change("contains \"quote\""));
        assert!(known.may_change("my sk-abc"));
        assert!(known.may_change("PASSWORD=foo"));
        assert!(known.may_change("-----BEGIN PRIVATE KEY-----"));

        known.learn_field("api_secret", "super_custom_echo_val");
        assert_eq!(known.max_entry_len(), "super_custom_echo_val".len());
        assert!(known.may_change("look at super_custom_echo_val here"));
        assert!(!known.may_change("totally unrelated benign line"));
    }

    #[test]
    fn aho_corasick_rules_and_known_echoes_equivalence_and_scaling() {
        // 1. Mixed-case fold markers, exact markers, CJK markers, PEM blocks, and KEEP_SPAN images.
        let mut scope = crate::redact::Scope::with_rules(&STD_RULES);
        let mut mixed = String::from(
            "AuThOrIzAtIoN: bEaReR AbCdEfGh12345678\n\
             密码：MySecretPwd99\n\
             img=data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=\n\
             key=sk-ant-api03-abcdef1234567890ABCDEF1234567890\n",
        );
        scope.text(&mut mixed);
        scope.finish().unwrap();
        assert!(mixed.contains("[REDACTED:TOKEN]"));
        assert!(mixed.contains("[REDACTED:PASSWORD]"));
        assert!(mixed.contains("[REDACTED:API_KEY]"));
        assert!(mixed.contains("data:image/png;base64,iVBORw0KGgo"));
        assert!(!mixed.contains("AbCdEfGh12345678"));
        assert!(!mixed.contains("MySecretPwd99"));
        assert!(!mixed.contains("sk-ant-api03-abcdef1234567890ABCDEF1234567890"));

        // 2. Shared >64-byte prefix bucket verification, overlapping echo precedence, and stands_alone.
        let shared_64 = "P".repeat(64);
        let secret_a = format!("{shared_64}_suffix_alpha_9999");
        let secret_b = format!("{shared_64}_suffix_bravo_8888");
        let decoy = format!("{shared_64}_not_a_secret_0000");
        let short_ov = "tok_overlap_1234";
        let long_ov = "tok_overlap_1234_extended";

        let mut known = Known::new(&STD_RULES);
        known.learn(&secret_a, "SECRET");
        known.learn(&secret_a, "API_KEY"); // duplicate O(1) dedup preserves first kind
        known.learn(&secret_b, "TOKEN");
        known.learn(short_ov, "SECRET");
        known.learn(long_ov, "API_KEY");
        assert_eq!(known.entries().len(), 4);

        let echo_text = format!(
            "first={secret_a} second={secret_b} decoy={decoy} \
             embedded=x{short_ov}y standalone={short_ov} longer={long_ov}"
        );
        let mut found = Vec::new();
        append_known_echoes(&echo_text, &[], &known, None, None, None, &mut found);
        let merged = first_and_longest(found);
        assert_eq!(merged.len(), 4);
        assert_eq!((&echo_text[merged[0].start..merged[0].end], merged[0].kind), (secret_a.as_str(), "SECRET"));
        assert_eq!((&echo_text[merged[1].start..merged[1].end], merged[1].kind), (secret_b.as_str(), "TOKEN"));
        assert_eq!((&echo_text[merged[2].start..merged[2].end], merged[2].kind), (short_ov, "SECRET"));
        assert_eq!((&echo_text[merged[3].start..merged[3].end], merged[3].kind), (long_ov, "API_KEY"));

        // 3. Scaling: 400 learned secrets across a 128 KiB document via Pass-2 Aho-Corasick.
        let mut big_known = Known::new(&STD_RULES);
        let secrets: Vec<String> = (0..400)
            .map(|i| format!("echo_secret_val_{i:04}_xyz987"))
            .collect();
        for s in &secrets {
            big_known.learn(s, "SECRET");
        }
        let filler = "ordinary log line without credentials or markers 0123456789\n";
        let mut doc = String::with_capacity(131_072);
        let mut inserted = 0usize;
        while doc.len() < 128 * 1024 {
            doc.push_str(filler);
            if inserted < secrets.len() && doc.len() / 320 > inserted {
                doc.push_str(" seen=");
                doc.push_str(&secrets[inserted]);
                doc.push('\n');
                inserted += 1;
            }
        }
        let mut out = Vec::with_capacity(doc.len());
        let t0 = std::time::Instant::now();
        super::super::rules::scrub_large_plain_text_into(&doc, &big_known, &mut out).unwrap();
        let elapsed = t0.elapsed();
        let scrubbed = String::from_utf8(out).unwrap();
        for s in &secrets[..inserted] {
            assert!(!scrubbed.contains(s.as_str()), "echo {s} leaked");
        }
        assert!(
            elapsed.as_secs_f64() < 5.0,
            "Aho-Corasick 400-secret x 128 KiB scrub unexpectedly slow: {elapsed:?}"
        );
    }
}
