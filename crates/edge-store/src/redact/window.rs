//! Streaming 64 KiB overlapping-window discovery and scrubbing engine.
//!
//! Shared by plain-text streaming (`discover_text_windowed`, `scrub_large_plain_text_into`) and
//! JSON string/key streaming (`json.rs`).

use std::cell::Cell;
use std::io::Write;

use super::embedded::{Ahead, Embedded, OpenKey, OpenText, Reading};
use super::json::{decode_json_string_chunk, write_bytes};
use super::rules::{
    KEEP_SPAN, KEY_END_ANCHORED, Known, RuleSet, Span, Stage, append_known_echoes, apply, blanks_end, find,
    first_and_longest, is_pgp_crc, is_protected, key_base64_tail, line_break, open_key_clamp_start,
};
use super::{REDACTED, STREAM_SMALL_STRING_BYTES, STREAM_STRING_WINDOW_BYTES};
use crate::{StoreError, StoreResult};

const WINDOW_BYTES: usize = STREAM_STRING_WINDOW_BYTES; // 64 KiB
const MIN_OVERLAP_BYTES: usize = 4 * 1024; // 4 KiB (covers 2048/4096-bit RSA PEM)
const MAX_DYNAMIC_OVERLAP_BYTES: usize = 32 * 1024; // 32 KiB == WINDOW_BYTES / 2 (>= 32 KiB forward progress)
const OPEN_KEY_LOOKAHEAD: usize = 128; // minimum retained tail inside open_key_skip for split -----END
const OPEN_KEY_REFILL_FLOOR: usize = 4 * 1024; // refill floor inside open_key_skip (>> OPEN_KEY_LOOKAHEAD)
const VERIFY_CHUNK_BYTES: usize = 4 * 1024; // 4 KiB look-ahead chunks for >32 KiB learned-secret verification
const OPEN_MATCH_CHUNK_BYTES: usize = 4 * 1024; // 4 KiB look-ahead chunks for a match longer than a window
const WHOLE_JSON_BYTES: usize = WINDOW_BYTES / 2; // embedded JSON up to this long is in one window from start to end
const MIN_STRING_OVERLAP_BYTES: usize = 256; // decoded overlap of a string's content, however many escapes are in it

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

pub(super) fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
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

/// Consumes the remainder of a `> 64 KiB` PEM/PGP private key after its first window was emitted/skipped, in the text
/// or in the string inside it that has the `key`. `refill` reads on until `buf` is a window long.
/// Keeps at least `OPEN_KEY_LOOKAHEAD` (128 B) of look-ahead before EOF so a split `-----END ...-----`
/// line is never leaked across chunk boundaries.
///
/// Says whether the key ended as one does, with its END line or with the text it is in.
fn open_key_skip(
    mut refill: impl FnMut(&mut String) -> StoreResult<bool>,
    buf: &mut String,
    eof: &mut bool,
    key: OpenKey,
    last_committed_byte: &mut Option<u8>,
    json: &mut Embedded,
) -> StoreResult<bool> {
    let mut commit = |buf: &mut String, json: &mut Embedded, end: usize| {
        if end > 0 {
            *last_committed_byte = Some(buf.as_bytes()[end - 1]);
            json.feed(&buf[..end])?;
            buf.drain(..end);
        }
        StoreResult::Ok(())
    };
    if !*eof && buf.len() < WINDOW_BYTES && !refill(buf)? {
        *eof = true;
    }

    // `pos` and the lines are in the text that the key is in
    let mut inside = json.inside(buf, key.depth);
    let mut pos = 0usize;

    // If Window 1 drained right at buf.len() in the middle of a base64 line, consume the remainder
    // of that split line before switching to line-by-line scanning.
    if key.mid_line {
        let b = inside.text().as_bytes();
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

    let ended = loop {
        // escapes can make a window's part of a string much shorter than the window
        let floor = OPEN_KEY_REFILL_FLOOR.min(inside.text().len() / 2).max(OPEN_KEY_LOOKAHEAD);
        if !*eof && !inside.ended && inside.text().len() - pos < floor {
            commit(buf, json, inside.outer(pos))?;
            pos = 0;
            if !refill(buf)? {
                *eof = true;
            }
            inside = json.inside(buf, key.depth);
        }

        let b = inside.text().as_bytes();
        let after_blanks = blanks_end(b, pos);
        let Some(after_brk) = line_break(b, after_blanks) else {
            break after_blanks == b.len() && (*eof || inside.ended);
        };
        let line_start = blanks_end(b, after_brk);
        if line_start >= b.len() {
            break *eof || inside.ended;
        }

        if b[line_start..].starts_with(b"-----END ") {
            if let Some(m) = KEY_END_ANCHORED.find(&inside.text()[line_start..]) {
                pos = line_start + m.end();
                break true;
            }
            break false;
        }

        if expect_only_end {
            break false;
        }

        let mut j = line_start;
        while j < b.len() && (b[j].is_ascii_alphanumeric() || b"+/=".contains(&b[j])) {
            j += 1;
        }
        let line = &b[line_start..j];
        let k = blanks_end(b, j);
        let valid_end = k == b.len() || line_break(b, k).is_some() || b"\"'`".contains(&b[k]);
        if line.is_empty() || !valid_end {
            break false;
        }

        if is_pgp_crc(line) {
            pos = j;
            expect_only_end = true;
            continue;
        }

        if saw_short_tail {
            break false;
        }

        if full == 0 {
            if line.len() >= 16 {
                full = line.len();
                pos = j;
            } else if key_base64_tail(line) {
                pos = j;
                saw_short_tail = true;
            } else {
                break false;
            }
        } else if line.len() > full {
            break false;
        } else if line.len() < full {
            if !key_base64_tail(line) {
                break false;
            }
            pos = j;
            saw_short_tail = true;
        } else {
            pos = j;
        }
    };

    commit(buf, json, inside.outer(pos))?;
    Ok(ended)
}

/// [`open_key_skip`] for the scrubbers, which write what comes after the key. In a string inside the text a key that
/// breaks off before its END line is refused, since what comes then may be more of it.
fn skip_open_key(
    refill: impl FnMut(&mut String) -> StoreResult<bool>,
    buf: &mut String,
    eof: &mut bool,
    key: OpenKey,
    last_committed_byte: &mut Option<u8>,
    json: &mut Embedded,
) -> StoreResult<()> {
    if !open_key_skip(refill, buf, eof, key, last_committed_byte, json)? && key.depth > 0 {
        return Err(StoreError::ScopeLimitExceeded(
            "streaming redaction: a private key longer than the window breaks off in a string".into(),
        ));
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
    json: &mut Embedded,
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
                json.feed(&buf[..delim])?;
                buf.drain(..delim);
            }
            break;
        }
        if let Some((sink, ref mut out)) = emit {
            sink.write(buf, *out)?;
        }
        *last_committed_byte = buf.as_bytes().last().copied();
        json.feed(buf)?;
        buf.clear();
    }
    Ok(())
}

/// Moves `cut` back until every match it leaves uncommitted, in whole or in part, keeps its context too: a value whose
/// name was drained is no credential to the next window. `matches` are where each context starts and its value ends,
/// sorted by the ends, so once one of them is committed all before it are. `0` when nothing can be committed without
/// separating the two.
fn settle_on(mut cut: usize, matches: impl DoubleEndedIterator<Item = (usize, usize)>) -> usize {
    for (context, end) in matches.rev() {
        if end <= cut {
            break;
        }
        cut = cut.min(context);
    }
    cut
}

fn settle_on_spans(cut: usize, spans: &[Span]) -> usize {
    settle_on(cut, spans.iter().map(|f| (f.context, f.end)))
}

/// Finds where a stream's windows may be cut without separating a credential's value from what names it.
#[derive(Default)]
struct Cuts {
    /// For a stage of a match, by how many strings the text is inside and the stage's index: how far into the source
    /// its run is known to go on, in a match that then comes to nothing. A run over many windows is read ahead once.
    idle: Vec<(usize, usize, usize)>,
}

/// A window, and how much of it is to be committed.
#[derive(Clone, Copy)]
struct Window<'w> {
    buf: &'w str,
    /// What came before it, and what is in it.
    json: &'w Embedded,
    reading: &'w Reading,
    /// Its spans, sorted and disjoint, with the known values in it.
    spans: &'w [Span],
    /// Where the context of each value to learn starts and the value ends, sorted by the ends. A longer span hides the
    /// value of a shorter one, but discovery learns both. The scrubbers learn nothing and have none.
    finds: &'w [(usize, usize)],
    rules: &'w RuleSet,
    /// Where the part to commit ends, and the verified value that ends there, in the window or after it.
    planned: usize,
    long: Option<&'w str>,
    /// How much of the source has been read, through the end of `buf`.
    read: usize,
}

/// A text, or the content of a string inside it, that goes on after the window.
#[derive(Clone, Copy)]
struct Tail<'t> {
    /// How many strings it is inside.
    depth: usize,
    /// Its part in the window.
    text: &'t str,
    /// Where its last plain text starts: what is before that is JSON, and no match goes on from it.
    from: usize,
    spans: &'t [Span],
    /// How much of the source has been read, through the end of `text`.
    read: usize,
}

impl Cuts {
    /// Moves the end of what the window `w` is to commit to where the next window can start: before the context of
    /// every credential whose value goes on after it, in the text and in the strings inside it, outside all that has to
    /// stay whole, and at no escape. A secret field's value that goes on is not split from what names it in
    /// plain text either: its string may turn out to be none. `0` when nothing can be committed.
    ///
    /// `ahead` reads on from the end of the window.
    fn settle<A: DecodedSource>(&mut self, w: Window<'_>, ahead: impl Fn() -> A) -> StoreResult<usize> {
        // The next window may see the end of the JSON that starts here, but that is not worth stopping for.
        let whole = w.reading.starts.iter().copied().filter(|&s| s >= WHOLE_JSON_BYTES && s < w.planned).min();
        if let Some(start) = whole.filter(|_| w.long.is_none()) {
            let cut = self.settle_from(start, w, false, &ahead)?;
            if cut > 0 {
                return Ok(cut);
            }
        }
        let secret = w.reading.secret.filter(|(quote, _)| w.long.is_none_or(|v| quote + v.len() <= w.planned));
        let from = secret.map_or(w.planned, |(quote, _)| w.planned.min(quote));
        match self.settle_from(from, w, false, &ahead)? {
            // No window that starts later has more of what may go on, so what comes after this one has to tell.
            0 => self.settle_from(from, w, true, &ahead),
            cut => Ok(cut),
        }
    }

    /// [`Cuts::settle`], from `cut` on back: before every match that may go on after the window or, to `look` ahead,
    /// only before those that do.
    fn settle_from<A: DecodedSource>(
        &mut self,
        mut cut: usize,
        w: Window<'_>,
        look: bool,
        ahead: &impl Fn() -> A,
    ) -> StoreResult<usize> {
        let Window { buf, reading, spans, finds, rules, planned, read, .. } = w;
        let long = |cut: usize| w.long.filter(|_| cut == planned);
        loop {
            let tail = Tail { depth: 0, text: buf, from: reading.from, spans, read };
            cut = self.settle_tail(tail, rules, cut, long(cut), look, ahead)?;
            for depth in 1..=reading.open.len() {
                cut = self.settle_open(&reading.open[..depth], w, cut, long(cut), look, ahead)?;
            }
            let settled = cut;
            cut = settle_on(settle_on_spans(cut, spans), finds.iter().copied());
            if let Some((start, _)) = reading.whole_at(cut) {
                cut = start;
            }
            if cut <= buf.len() {
                cut = w.json.whole_escapes(&buf[..cut]);
            }
            if cut == settled {
                return Ok(cut);
            }
        }
    }

    /// [`Cuts::settle_tail`] for the last of `way`, the strings on the way into one that goes on after the window.
    fn settle_open<A: DecodedSource>(
        &mut self,
        way: &[OpenText],
        w: Window<'_>,
        cut: usize,
        long: Option<&str>,
        look: bool,
        ahead: &impl Fn() -> A,
    ) -> StoreResult<usize> {
        let open = &way[way.len() - 1];
        let (start, end) = open.range();
        let long_start = long.map(|v| cut - v.len());
        if long_start.unwrap_or(cut) <= start {
            return Ok(cut);
        }
        // a long value reads the same in the string, unless there are escapes in it: then it may not end a match here
        let long = long.filter(|v| !v.contains('\\'));
        let planned = match (long_start, long) {
            (Some(at), Some(v)) => open.inner(at) + v.len(),
            (Some(at), None) => open.inner(at),
            (None, _) => open.inner(cut),
        };
        let tail = Tail {
            depth: way.len(),
            text: open.text(),
            from: open.from,
            spans: &open.spans,
            read: w.read - (w.buf.len() - end),
        };
        let settled = self.settle_tail(tail, w.rules, planned, long, look, &|| Ahead::new(ahead(), way))?;
        Ok(if settled < planned { open.outer(settled) } else { cut })
    }

    /// Moves `planned` back before the context of every credential in `tail` whose value goes on after it: one of its
    /// spans, or one that only the text after `tail` ends. Without a `look` at that text, any that it may end.
    fn settle_tail<A: DecodedSource>(
        &mut self,
        tail: Tail<'_>,
        rules: &RuleSet,
        planned: usize,
        long: Option<&str>,
        look: bool,
        ahead: &impl Fn() -> A,
    ) -> StoreResult<usize> {
        let Tail { depth, text: buf, from, spans, read } = tail;
        let mut cut = planned;
        // the rules read the text after an image by itself
        let from = spans
            .iter()
            .rev()
            .find(|f| f.kind == KEEP_SPAN && buf[f.start..].starts_with("data:image/"))
            .map_or(from, |f| f.end.max(from));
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
            // the next window can start here, and has room for more of the match
            if !look && long.is_none() {
                cut = start;
                continue;
            }
            if self.idle.iter().any(|&(d, i, to)| d == depth && i == id && read < to) {
                continue;
            }
            let open = OpenMatch::new(*rule, stage, text, from, 0);
            match open.idle_run(rules, planned, long, ahead())? {
                None => cut = start,
                Some(run) if long.is_none() => {
                    self.idle.retain(|&(d, i, _)| d != depth || i != id);
                    self.idle.push((depth, id, read + run));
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

/// How much of a window's text the next one reads again: enough for any known value that is not verified by itself.
fn overlap(known: &Known) -> usize {
    MIN_OVERLAP_BYTES.max(known.max_entry_len().min(MAX_DYNAMIC_OVERLAP_BYTES))
}

/// Where a window is to be cut: `overlap` before its end, and with [`MIN_OVERLAP_BYTES`] left of every string that goes
/// on after it too, or half of one that has less. Escapes can make a string's text that much shorter.
fn target_commit(buf: &str, reading: &Reading, overlap: usize) -> usize {
    let text = floor_char_boundary(buf, buf.len().saturating_sub(overlap));
    let strings = reading.open.iter().map(|open| {
        let len = open.text().len();
        let keep = MIN_OVERLAP_BYTES.min((len / 2).max(MIN_STRING_OVERLAP_BYTES));
        open.outer(floor_char_boundary(open.text(), len.saturating_sub(keep)))
    });
    strings.fold(text, usize::min)
}

/// The opening quote and the start of the content of a secret field's value that has to be redacted here, before its
/// end: with what names it, it fills the window, so that nothing was `committed` of what was `planned`.
fn oversized_secret(reading: &Reading, planned: usize, committed: usize) -> Option<(usize, usize)> {
    reading.secret.filter(|&(quote, _)| quote == 0 || planned > 0 && committed == 0)
}

/// Where the first private key starts whose lines may go on after the window, in the text or in a string inside it.
fn open_key_start(buf: &str, reading: &Reading) -> Option<usize> {
    let strings = reading.open.iter().filter_map(|open| {
        open_key_clamp_start(open.text(), open.range().0, &open.spans).map(|at| open.outer(at))
    });
    open_key_clamp_start(buf, 0, &reading.spans).into_iter().chain(strings).min()
}

/// Pass 1: discover over the whole source in 64 KiB windows, 4 KiB overlap, learning only spans
/// that end at/before the committed point (deferred learning, PEM clamp, `open_key_skip`, `keep_data_url_skip`).
pub(super) fn discover_stream<S: DecodedSource>(src: S, known: &mut Known) -> StoreResult<()> {
    let mut src = Counted::new(src);
    let mut cuts = Cuts::default();
    let mut json = Embedded::new();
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
        let reading = json.read(&buf, known.rules, !eof)?;
        let spans = &reading.spans;
        if eof {
            reading.finds.iter().for_each(|f| f.learn(known));
            known.check_limit()?;
            buf.clear();
            break;
        }

        if let Some(first) = spans.first()
            && first.start == 0
            && (first.end == buf.len() || first.reached_eof)
        {
            if first.kind == "PRIVATE_KEY"
                && let Some(key) = reading.open_key
            {
                json.feed(&buf[..first.end])?;
                buf.drain(..first.end);
                let refill = |buf: &mut String| fill_to(&mut src, buf, WINDOW_BYTES);
                open_key_skip(refill, &mut buf, &mut eof, key, &mut dummy_last, &mut json)?;
                continue;
            }
            if first.kind == KEEP_SPAN {
                json.feed(&buf)?;
                buf.clear();
                keep_data_url_skip::<_, Vec<u8>>(&mut src, &mut buf, &mut eof, None, &mut dummy_last, &mut json)?;
                continue;
            }
            return Err(StoreError::ScopeLimitExceeded(
                "streaming discovery span filled entire 64 KiB window".into(),
            ));
        }

        let mut commit_end = target_commit(&buf, &reading, MIN_OVERLAP_BYTES);
        if let Some(hdr_start) = open_key_start(&buf, &reading) {
            commit_end = commit_end.min(hdr_start);
        }
        for f in spans {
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
        let planned = reading.whole_at(commit_end).map_or(commit_end, |(_, end)| end);
        let mut finds: Vec<(usize, usize)> = reading.finds.iter().map(|f| (f.context, f.end)).collect();
        finds.sort_unstable_by_key(|&(_, end)| end);
        let window = Window {
            buf: &buf,
            json: &json,
            reading: &reading,
            spans,
            finds: &finds,
            rules: known.rules,
            planned,
            long: None,
            read: src.read,
        };
        commit_end = cuts.settle(window, || src.src.clone())?;

        // A secret field's value longer than the window is redacted and not learned, as `json.rs` has it for one over
        // `STREAM_SMALL_STRING_BYTES`: only the credentials that are found in it as text are.
        if let Some((quote, content)) = oversized_secret(&reading, planned, commit_end) {
            reading.finds.iter().filter(|f| f.context < content).for_each(|f| f.learn(known));
            known.check_limit()?;
            // without what is before it the window may have it all
            let read = if quote > 0 { quote } else { content };
            json.feed(&buf[..read])?;
            buf.drain(..read);
            continue;
        }

        reading.finds.iter().filter(|f| f.end <= commit_end).for_each(|f| f.learn(known));
        known.check_limit()?;

        if commit_end == 0 {
            return Err(StoreError::ScopeLimitExceeded(
                "streaming discovery made zero forward progress".into(),
            ));
        }
        json.feed(&buf[..commit_end])?;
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

/// Where a known value starts that a string inside the text may go on with after the window, unless it is in a value
/// of `merged` that was verified through its end.
fn open_echo_start(
    reading: &Reading,
    known: &Known,
    merged: &[WindowSpan<'_>],
    budget: &VerifyBudget,
) -> StoreResult<Option<usize>> {
    let start = reading.open_echo(known, |n| budget.spend(n))?;
    Ok(start.filter(|&at| {
        !merged.iter().any(|w| w.verified_long.is_some() && w.span.start <= at && at < w.span.end)
    }))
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
    let overlap = overlap(known);
    let has_long_entries = known.max_entry_len() > MAX_DYNAMIC_OVERLAP_BYTES;
    let mut src = Counted::new(src);
    let mut cuts = Cuts::default();
    let mut json = Embedded::new();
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

        if json.skipping() {
            let used = json.skip(&buf, eof, known, overlap)?;
            last_committed_byte = buf.as_bytes()[..used].last().copied().or(last_committed_byte);
            buf.drain(..used);
            continue;
        }
        let reading = json.read(&buf, known.rules, !eof)?;
        let rule_spans = &reading.spans;

        if eof {
            let mut found = rule_spans.clone();
            append_known_echoes(&buf, rule_spans, known, None, last_committed_byte, None, &mut found);
            reading.append_echoes(known, &mut found);
            let merged: Vec<WindowSpan<'_>> = first_and_longest(found)
                .into_iter()
                .map(|span| WindowSpan { span, verified_long: None })
                .collect();
            emit_redacted_window_spans(&buf, buf.len(), &merged, sink, out)?;
            buf.clear();
            break;
        }

        let target_commit = target_commit(&buf, &reading, overlap);

        let mut base_found = rule_spans.clone();
        append_known_echoes(
            &buf,
            rule_spans,
            known,
            None,
            last_committed_byte,
            has_long_entries.then_some(MAX_DYNAMIC_OVERLAP_BYTES),
            &mut base_found,
        );
        reading.append_echoes(known, &mut base_found);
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
                rule_spans,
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
            if f.kind == "PRIVATE_KEY"
                && let Some(key) = reading.open_key
            {
                sink.write("[REDACTED:PRIVATE_KEY]", out)?;
                last_committed_byte = buf.as_bytes()[..f.end].last().copied();
                json.feed(&buf[..f.end])?;
                buf.drain(..f.end);
                let refill = |buf: &mut String| fill_to(&mut src, buf, WINDOW_BYTES);
                skip_open_key(refill, &mut buf, &mut eof, key, &mut last_committed_byte, &mut json)?;
                continue;
            }
            if f.kind == KEEP_SPAN {
                sink.write(&buf, out)?;
                last_committed_byte = buf.as_bytes().last().copied();
                json.feed(&buf)?;
                buf.clear();
                let emit = Some((sink, &mut *out));
                keep_data_url_skip(&mut src, &mut buf, &mut eof, emit, &mut last_committed_byte, &mut json)?;
                continue;
            }
            return Err(StoreError::ScopeLimitExceeded(
                "streaming redaction span filled entire 64 KiB window".into(),
            ));
        }

        let mut commit_end = target_commit;
        if let Some(hdr_start) = open_key_start(&buf, &reading) {
            commit_end = commit_end.min(hdr_start);
        }
        if let Some(start) = open_echo_start(&reading, known, &merged, budget)? {
            commit_end = commit_end.min(start);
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

        commit_end = reading.whole_at(commit_end).map_or(commit_end, |(_, end)| end);
        let found: Vec<Span> = merged.iter().map(|w| w.span).collect();
        let planned = winning_long.map_or(commit_end, |(_, end, ..)| end);
        let long = winning_long.map(|(.., value)| value);
        let window = Window {
            buf: &buf,
            json: &json,
            reading: &reading,
            spans: &found,
            finds: &[],
            rules: known.rules,
            planned,
            long,
            read: src.read,
        };
        commit_end = cuts.settle(window, || src.src.clone())?;

        if let Some((start, end, kind, value)) = winning_long
            && commit_end == end
        {
            emit_redacted_window_spans(&buf, start, &merged, sink, out)?;
            emit_marker(kind, sink, out)?;
            last_committed_byte = value.as_bytes().last().copied();
            json.feed(&buf[..end.min(buf.len())])?;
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
                    json.feed(&buf[..skip.min(buf.len())])?;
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

        if let Some((_, content)) = oversized_secret(&reading, planned, commit_end) {
            emit_redacted_window_spans(&buf, content, &merged, sink, out)?;
            emit_marker("", sink, out)?;
            last_committed_byte = buf.as_bytes()[..content].last().copied();
            json.feed(&buf[..content])?;
            json.skip_value();
            buf.drain(..content);
            continue;
        }

        if commit_end == 0 {
            return Err(StoreError::ScopeLimitExceeded(
                "streaming redaction made zero forward progress".into(),
            ));
        }

        emit_redacted_window_spans(&buf, commit_end, &merged, sink, out)?;
        last_committed_byte = Some(buf.as_bytes()[commit_end - 1]);
        json.feed(&buf[..commit_end])?;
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
    EnterOpenKeySkip { key: OpenKey },
    EnterSecretSkip,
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
    json: Embedded,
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
            json: Embedded::new(),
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
        if !matches!(pending.after, AfterWindowEmit::Finish) {
            self.json.feed(&self.buf[..pending.drain_end.min(self.buf.len())])?;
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
            AfterWindowEmit::EnterOpenKeySkip { key } => {
                let src = &mut self.src;
                let refill = |buf: &mut String| fill_to_pull(src, input, budget, buf, WINDOW_BYTES);
                skip_open_key(
                    refill,
                    &mut self.buf,
                    &mut self.eof,
                    key,
                    &mut self.last_committed_byte,
                    &mut self.json,
                )?;
                self.mode = WindowMode::Normal;
            }
            AfterWindowEmit::EnterSecretSkip => {
                self.json.skip_value();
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
                    self.json.feed(&self.buf[..remaining.min(self.buf.len())])?;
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

                    if self.json.skipping() {
                        let used = self.json.skip(&self.buf, self.eof, known, overlap(known))?;
                        self.last_committed_byte =
                            self.buf.as_bytes()[..used].last().copied().or(self.last_committed_byte);
                        self.buf.drain(..used);
                        continue;
                    }
                    let reading = self.json.read(&self.buf, known.rules, !self.eof)?;
                    let rule_spans = &reading.spans;

                    if self.eof {
                        let mut found = rule_spans.clone();
                        append_known_echoes(
                            &self.buf,
                            rule_spans,
                            known,
                            None,
                            self.last_committed_byte,
                            None,
                            &mut found,
                        );
                        reading.append_echoes(known, &mut found);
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

                    let has_long_entries = known.max_entry_len() > MAX_DYNAMIC_OVERLAP_BYTES;
                    let target_commit = target_commit(&self.buf, &reading, overlap(known));

                    let mut base_found = rule_spans.clone();
                    append_known_echoes(
                        &self.buf,
                        rule_spans,
                        known,
                        None,
                        self.last_committed_byte,
                        has_long_entries.then_some(MAX_DYNAMIC_OVERLAP_BYTES),
                        &mut base_found,
                    );
                    reading.append_echoes(known, &mut base_found);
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
                            rule_spans,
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
                        if f.kind == "PRIVATE_KEY"
                            && let Some(key) = reading.open_key
                        {
                            let last_b = self.buf.as_bytes()[..f.end].last().copied();
                            self.pending = Some(PendingWindowEmit::new(
                                0,
                                f.end,
                                Vec::new(),
                                Some("PRIVATE_KEY"),
                                last_b,
                                AfterWindowEmit::EnterOpenKeySkip { key },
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
                    if let Some(hdr_start) = open_key_start(&self.buf, &reading) {
                        commit_end = commit_end.min(hdr_start);
                    }
                    if let Some(start) = open_echo_start(&reading, known, &merged, budget)? {
                        commit_end = commit_end.min(start);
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

                    commit_end = reading.whole_at(commit_end).map_or(commit_end, |(_, end)| end);
                    let found: Vec<Span> = merged.iter().map(|w| w.span).collect();
                    let planned = winning_long.map_or(commit_end, |(_, end, ..)| end);
                    let long = winning_long.map(|(.., value)| value);
                    let window = Window {
                        buf: &self.buf,
                        json: &self.json,
                        reading: &reading,
                        spans: &found,
                        finds: &[],
                        rules: known.rules,
                        planned,
                        long,
                        read: self.src.read,
                    };
                    commit_end =
                        self.cuts.settle(window, || PullAhead { src: self.src.src.clone(), input, budget })?;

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

                    if let Some((_, content)) = oversized_secret(&reading, planned, commit_end) {
                        let committed_spans: Vec<Span> = found
                            .into_iter()
                            .take_while(|f| f.start < content)
                            .collect();
                        self.pending = Some(PendingWindowEmit::new(
                            content,
                            content,
                            committed_spans,
                            Some(""),
                            self.buf.as_bytes()[..content].last().copied(),
                            AfterWindowEmit::EnterSecretSkip,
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

/// The first `max_chars` characters of `full` after `strip_marker`, redacted before they are counted. A text of up to
/// [`STREAM_SMALL_STRING_BYTES`] is read whole, as [`super::Scope::apply_text`] reads it, and a longer one in windows.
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
    let mut collector = PrefixCollector::new(max_chars, one_line);
    if input.len() <= STREAM_SMALL_STRING_BYTES {
        let found = find(input, &mut known.scratch());
        collector.push_str(apply(input, &found, known).as_deref().unwrap_or(input));
        return Ok(collector.out);
    }
    let budget = VerifyBudget::new(input.len().saturating_mul(4).saturating_add(65_536));
    let mut state = WindowScrubState::new(PlainPullSource::new(0, input.len()));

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
    use super::super::rules::find_plain_spans;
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

    /// What the buffered path makes of `text`: the text it writes and what it learns.
    fn buffered(text: &str, known: &Known) -> (String, Known) {
        let mut learned = Known::new(&STD_RULES);
        let found = find(text, &mut learned);
        (apply(text, &found, known).unwrap_or_else(|| text.to_owned()), learned)
    }

    fn values(known: &Known) -> std::collections::BTreeSet<&str> {
        known.entries().iter().map(|(v, _)| v.as_str()).collect()
    }

    /// What push and pull write of `text`, which has to be the same, and what discovery learns.
    fn windowed(text: &str, known: &Known, at: &str) -> StoreResult<(String, Known)> {
        let mut learned = Known::new(&STD_RULES);
        let discovered = discover_stream(PlainSource::new(text), &mut learned);
        let (pushed, push_out) = push_scrub(text, known);
        let (pulled, pull_out) = pull_scrub(text, known);
        assert!(push_out == pull_out, "push and pull differ: {at}");
        assert_eq!(pushed.is_ok(), pulled.is_ok(), "push and pull differ: {at}");
        pushed.and(discovered).map(|()| (push_out, learned))
    }

    /// Discovery, push and pull over `text` in windows do what the buffered path does, whether or not it finds anything.
    fn assert_reads_as_buffered(text: &str, known: &Known, at: &str) {
        let (expected, learned) = buffered(text, known);
        let (out, found) = windowed(text, known, at).unwrap_or_else(|e| panic!("{at}: {e}"));
        assert!(out == expected, "windows write something else: {at}");
        assert_eq!(values(&found), values(&learned), "windows learn something else: {at}");
    }

    /// `text` as the string value of a field, `levels` times over.
    fn inside_strings(text: &str, levels: usize) -> String {
        (0..levels).fold(text.to_owned(), |text, _| serde_json::json!({ "note": text }).to_string())
    }

    /// Letters only, five of them, and a phrase of them: no rule takes either for a secret.
    fn word() -> String {
        ["hor", "se"].concat()
    }

    fn phrase() -> String {
        ["correct", &word(), "battery"].join(" ")
    }

    /// Text that the rules do take for one, after a name.
    fn mixed() -> String {
        ["a7Rk", "b2c9", "Lm4x"].concat()
    }

    /// An object with the field `name`, `value` being spelled as JSON has it.
    fn field(name: &str, value: &str) -> Named {
        Named { before: format!(r#"{{"n":[3, true], "{name}" : ""#), value: value.to_owned(), after: "\", \"ok\":null}" }
    }

    /// Fields that only their names give away, ones that the rules read otherwise, and ones whose value stays.
    fn embedded_fields() -> Vec<Named> {
        let (word, phrase, mixed) = (word(), phrase(), mixed());
        vec![
            field("api_key", &["correct", &word].concat()),
            field("password", &phrase),
            field("password", &word),
            field("pass\\u0077ord", &word),
            field("client_secret", &format!(r#"{word} \"{phrase}\" \u00e9\ud83d\ude00\\"#)),
            field("password", ""),
            field("api_key", &mixed),
            field("key", &mixed.repeat(2)),
            // a reference but for the credential in it
            field("api_key", &["sk_", "live_", &mixed.repeat(2)].concat()),
            // these stay
            field("key", &word),
            field("max_tokens", &mixed),
            field("max_tokens", &phrase),
            field("api_key", "process.env.API_KEY"),
            field("password", "<password>"),
            field("token", "src/auth/token2.ts"),
            field("next_page_token", &["a1b2", "c3d4"].concat().repeat(4)),
            field("api_key", "[REDACTED:TOKEN]"),
            field("token", "data:image/png;base64,iVBORw0KGgo="),
        ]
    }

    /// Puts `boundary` before `text`, then after each `step`th of its bytes.
    fn sweep_text(text: &str, boundary: usize, step: usize, known: &Known) {
        let tail = plain_lines(2 * overlap(known));
        let lines = plain_lines(boundary + 1);
        for start in (boundary - text.len()..=boundary + 1).step_by(step) {
            let whole = [&lines[..start - 1], "\n", text, "\n", &tail].concat();
            assert_reads_as_buffered(&whole, known, &format!("{text:.300} at {start}"));
        }
    }

    #[test]
    fn audit_21_fields_survive_every_split_at_the_first_boundary() {
        let none = Known::new(&STD_RULES);
        for named in embedded_fields() {
            sweep_text(&named.text(), WINDOW_BYTES - MIN_OVERLAP_BYTES, 1, &none);
        }
    }

    #[test]
    fn audit_21_fields_survive_splits_at_a_later_boundary() {
        let none = Known::new(&STD_RULES);
        for named in embedded_fields() {
            sweep_text(&named.text(), 2 * (WINDOW_BYTES - MIN_OVERLAP_BYTES), 5, &none);
        }
    }

    #[test]
    fn audit_21_fields_survive_splits_in_json_inside_json_strings() {
        let none = Known::new(&STD_RULES);
        for named in embedded_fields() {
            for (levels, step) in [(1, 7), (2, 17), (3, 37)] {
                let text = inside_strings(&named.text(), levels);
                sweep_text(&text, WINDOW_BYTES - MIN_OVERLAP_BYTES, step, &none);
            }
        }
    }

    #[test]
    fn audit_21_an_object_with_an_image_is_not_split() {
        // the rules would take this for a key, but an image's data stays as it is
        let data = ["sk_", "live_", &mixed().repeat(2)].concat();
        let none = Known::new(&STD_RULES);
        for object in [
            serde_json::json!({ "type": "image", "data": data }),
            serde_json::json!({ "data": [data], "n": 1, "mimeType": "image/png" }),
        ] {
            let object = object.to_string();
            assert!(buffered(&object, &none).0 == object);
            sweep_text(&object, WINDOW_BYTES - MIN_OVERLAP_BYTES, 3, &none);
            // a key that comes twice takes the type from the first
            let twice = format!(r#"{{"block":{object},"block":{{}}}}"#);
            assert!(!buffered(&twice, &none).0.contains(&data));
            sweep_text(&twice, WINDOW_BYTES - MIN_OVERLAP_BYTES, 7, &none);
        }
    }

    #[test]
    fn audit_21_known_values_are_found_in_escaped_strings() {
        // in the text these are written with escapes, so that only the decoded string has them
        let quoted = format!("{} \"{}\"\n{}", word(), phrase(), word());
        let long = format!("{quoted}\\").repeat(150);
        assert!(long.len() > MIN_OVERLAP_BYTES);
        let mut known = Known::new(&STD_RULES);
        known.learn(&quoted, "SECRET");
        known.learn(&long, "SECRET");
        for (value, step) in [(&quoted, 3), (&long, 997)] {
            let text = inside_strings(&format!("see {value}, then"), 1);
            assert!(!text.contains(value.as_str()) && !buffered(&text, &known).0.contains("battery"));
            sweep_text(&text, WINDOW_BYTES - overlap(&known), step, &known);
        }
        // one that a longer word goes on from is not that value
        let text = inside_strings(&format!("see x{quoted}, then"), 1);
        sweep_text(&text, WINDOW_BYTES - overlap(&known), 3, &known);
    }

    #[test]
    fn audit_21_a_known_value_after_an_escape_is_found_wherever_the_window_is_cut() {
        // In the string a line break is before the value. In the text it is the `n` of the escape, and a value that a
        // letter is before is not that value: a window that starts right after the escape has to know which it was.
        let mut known = Known::new(&STD_RULES);
        known.learn(&phrase(), "SECRET");
        for (levels, step) in [(1, 1), (2, 1), (3, 3)] {
            for (before, found) in [("\n", true), ("x", false)] {
                let text = inside_strings(&format!("see{before}{}, then", phrase()), levels);
                assert_eq!(buffered(&text, &known).0.contains(&phrase()), !found);
                sweep_text(&text, WINDOW_BYTES - overlap(&known), step, &known);
            }
        }
    }

    #[test]
    fn audit_21_a_data_url_with_escaped_slashes_hides_nothing_after_it() {
        let none = Known::new(&STD_RULES);
        let short = ["a7", "b2c"].concat();
        // only the decoded string shows that this is an image
        for (data, len) in [("QUJD", 1_000), ("QUJD", WINDOW_BYTES - 200), ("QUJD", 2 * WINDOW_BYTES), ("QUJ/", 2 * WINDOW_BYTES)] {
            let image = format!("data:image/png;base64,{}", data.repeat(len / 4));
            for value in [&short, &mixed()] {
                for levels in 1..=3 {
                    let note = format!("![i]({image}) and client_secret={value}");
                    let object = serde_json::json!({ "note": note, "password": word() }).to_string().replace('/', "\\/");
                    let text = inside_strings(&object, levels - 1);
                    for before in [1, 40_000, WINDOW_BYTES - MIN_OVERLAP_BYTES - 20] {
                        let text = [&plain_lines(before), &text, "\n", &plain_lines(9_000)].concat();
                        let at = format!("{len} bytes of {data}, then {value}, {levels} strings deep, {before} bytes in");
                        assert_reads_as_buffered(&text, &none, &at);
                    }
                }
            }
        }
    }

    #[test]
    fn audit_21_a_value_whose_name_fills_the_window_is_learned() {
        // with the name and the blanks after it a window has only a part of the value, without them it has it all
        let none = Known::new(&STD_RULES);
        for levels in 0..2 {
            for blanks in (WINDOW_BYTES - 60..WINDOW_BYTES - 20).step_by(3) {
                let object = format!("{{\"password\":{}\"{}\", \"n\":1}}", " ".repeat(blanks), phrase());
                let text = [&plain_lines(30_000), &inside_strings(&object, levels), "\n", &plain_lines(9_000)].concat();
                assert_reads_as_buffered(&text, &none, &format!("{blanks} blanks, {levels} strings deep"));
            }
        }
        for len in [WINDOW_BYTES - 20, WINDOW_BYTES - 2] {
            let mut value = "wordy ".repeat(len / 6 + 1);
            value.truncate(len - 1);
            let text = format!("{}{{\"password\":\"{value}.\"}}\n{}", plain_lines(30_000), plain_lines(9_000));
            assert_reads_as_buffered(&text, &none, &format!("a value of {len} bytes"));
        }
    }

    #[test]
    fn audit_21_a_secret_value_longer_than_a_window_becomes_one_marker() {
        let none = Known::new(&STD_RULES);
        // with quotes in it, so that each level of strings writes it in another way
        let part = format!("{} \"{}\" ", phrase(), word());
        for (levels, len) in [(0, WINDOW_BYTES), (0, 5 * WINDOW_BYTES), (1, 2 * WINDOW_BYTES), (2, 2 * WINDOW_BYTES)] {
            let secret = part.repeat(len / part.len() + 1);
            for before in [1, 40_000, WINDOW_BYTES - MIN_OVERLAP_BYTES - 30] {
                let object = serde_json::json!({ "n": 1, "password": secret, "next": { "token": word() } }).to_string();
                let text = [&plain_lines(before), &inside_strings(&object, levels), "\n", &plain_lines(9_000)].concat();
                let at = format!("{len} bytes, {levels} strings deep, {before} bytes in");
                let (expected, learned) = buffered(&text, &none);
                let (out, found) = windowed(&text, &none, &at).unwrap();
                assert!(out == expected, "{at}");
                // as for an oversized field of a JSON line, the value itself is not learned
                assert!(values(&learned).contains(secret.trim_end()) || values(&learned).contains(secret.as_str()));
                assert!(found.entries().is_empty(), "{at}");
            }
        }
    }

    #[test]
    fn audit_21_a_value_that_just_fits_or_just_does_not_is_redacted() {
        let none = Known::new(&STD_RULES);
        let before = r#"{"password":""#;
        for len in (WINDOW_BYTES - before.len() - 3..=WINDOW_BYTES + 3).step_by(2) {
            let value = "wordy ".repeat(len / 6 + 1);
            let text = [&plain_lines(50_000), before, &value[..len], "\"}\n", &plain_lines(9_000)].concat();
            let (out, _) = windowed(&text, &none, &format!("{len} bytes")).unwrap();
            assert!(out == buffered(&text, &none).0, "{len} bytes");
        }
    }

    #[test]
    fn audit_21_documents_longer_than_a_window_are_read_by_their_keys() {
        let none = Known::new(&STD_RULES);
        // no rule finds anything here, so that both ways to read an unfinished document agree
        let item = |i: usize| {
            serde_json::json!({
                "id": i, "password": phrase(), "about": "plain words", "auth": { "token": [word(), null, word()] },
                "max_tokens": word(), "secret": "<secret>", "body": serde_json::json!({ "api_key": word() }).to_string(),
            })
        };
        let list = serde_json::Value::from((0..900).map(item).collect::<Vec<_>>());
        let map: serde_json::Map<_, _> = (0..900).map(|i| (format!("item {i}"), item(i))).collect();
        let flat = (0..3_000).map(|i| format!(r#""password_{i}":"{}","n{i}":"plain words""#, phrase()));
        let flat = format!("{{{}}}", flat.collect::<Vec<_>>().join(","));
        for (case, text) in [("a list", list.to_string()), ("a map", serde_json::Value::from(map).to_string()), ("fields", flat)] {
            for levels in 0..3 {
                let text = ["see ", &inside_strings(&text, levels), "\n", &plain_lines(9_000)].concat();
                assert!(text.len() > 2 * WINDOW_BYTES);
                assert_reads_as_buffered(&text, &none, &format!("{case}, {levels} strings deep"));
            }
        }
    }

    /// Each of these depends on something the window does not have, and is redacted where the buffered path, which has
    /// it, keeps some of it.
    #[test]
    fn audit_21_what_a_window_cannot_know_is_redacted() {
        let mut known = Known::new(&STD_RULES);
        let echo = [word(), "tail".to_owned()].concat();
        known.learn(&echo, "SECRET");
        let (secret, mixed, words) = (phrase(), mixed(), plain_lines(3 * WINDOW_BYTES).replace('\n', " "));
        let live = ["sk_", "live_", &mixed.repeat(2)].concat();
        let hex = ["a1b2", "c3d4"].concat().repeat(9_000);
        let named = ["client_", "secret", "=", &mixed].concat().repeat(110);
        let object = |field: &str, end: &str| format!(r#"{{{field},"about":"{words}"{end}"#);
        for (case, text, kept) in [
            // whether the JSON around the field is valid to its end
            ("an object that breaks off", object(&format!(r#""password":"{secret}""#), "\n"), &secret),
            ("an object with an error", object(&format!(r#""password":"{secret}""#), ",}"), &secret),
            ("a list in such an object", object(&format!(r#""password":["{secret}"]"#), ",}"), &secret),
            ("an object in a string that breaks off", format!(r#"say "{{\"password\":\"{secret}\"}} {words}"#), &secret),
            ("a credential whose name is escaped in such a string", format!(r#"say "\u0073ecret={mixed} {words}"#), &mixed),
            ("a known value that is escaped in such a string", format!(r#"say "\u0068{} {words}"#, &echo[1..]), &echo[1..].to_owned()),
            ("a number that is cut and is none", format!(r#"{{"n":{}1-2,"password":"{secret}"}}"#, "1".repeat(62_000)), &secret),
            // and so whether the text from a name to a value is a field, or plain text for the rules
            ("a name that is no secret's", object(&format!(r#""max_tokens":"{mixed}""#), "}"), &mixed),
            ("a reference", object(r#""token":"src/auth/token2.ts""#, "}"), &"src/auth/token2.ts".to_owned()),
            ("a known value in a reference", object(&format!(r#""token":"process.env.{echo}""#), "}"), &echo),
            ("an image", object(&format!(r#""type":"image","data":"{live}""#), "}"), &live),
            // what the rest of the value is
            ("an image's URL", format!(r#"{{"token":"data:image/png;base64,{}"}}"#, "QUJD".repeat(20_000)), &"QUJD".to_owned()),
            ("an identifier", format!(r#"{{"next_page_token":"{hex}"}}"#), &hex),
            ("a bare key", format!(r#"{{"key":"{} {secret}"}}"#, "wordy".repeat(15_000)), &secret),
            // what turned a rule away before the window
            ("a path that names run on from", [&plain_lines(60_000), "src/a.rs", &named, "tail"].concat(), &format!("{mixed}tail")),
            ("a string with an error", format!("{{\"password\":\"{}\n{secret}\"}}", &words[..80_000]), &secret),
        ] {
            let text = format!("intro\n{text} end\n{}", plain_lines(9_000));
            let expected = buffered(&text, &known).0;
            assert!(expected.contains(kept.as_str()), "the buffered path keeps {case}");
            let (out, _) = windowed(&text, &known, case).unwrap();
            assert!(!out.contains(kept.as_str()), "{case} is kept");
            assert!(redacts_at_least(&out, &expected), "{case} leaves more");
        }
    }

    #[test]
    fn audit_21_a_known_value_across_the_end_of_a_skipped_value_goes_with_it() {
        // the string is no JSON, so the known value that starts in it and ends after it is one
        let known_value = format!("{} \"{}\" and more", word(), phrase());
        let mut known = Known::new(&STD_RULES);
        known.learn(&known_value, "SECRET");
        for len in [WINDOW_BYTES, WINDOW_BYTES + 1_000, 3 * WINDOW_BYTES] {
            let text = format!("{{\"password\":\"{}{known_value}\nend\n{}", "wordy ".repeat(len / 6), plain_lines(9_000));
            let (out, _) = windowed(&text, &known, "a known value").unwrap();
            assert!(!out.contains("battery") && !out.contains("and more"), "{len} bytes");
            assert!(out.ends_with(&text[text.find("\nend\n").unwrap()..]), "{len} bytes");
        }
    }

    #[test]
    fn audit_21_a_value_whose_string_ends_as_none_is_read_with_its_name() {
        // Until the line ends this is a field. After it the rules read it, and need its name.
        let none = Known::new(&STD_RULES);
        for len in [100, 5_000, 40_000, WINDOW_BYTES - 100, WINDOW_BYTES + 100] {
            for before in [20_000, WINDOW_BYTES - MIN_OVERLAP_BYTES - 5] {
                let words = "wordy ".repeat(len / 6);
                let text = format!("{}{{\"api_key\":\"{} {words}\nend\"}}\n{}", plain_lines(before), mixed(), plain_lines(70_000));
                let expected = buffered(&text, &none).0;
                assert!(!expected.contains(&mixed()) && expected.contains("wordy"));
                let (out, found) = windowed(&text, &none, "a value").unwrap();
                assert!(redacts_at_least(&out, &expected), "{len} bytes, {before} in");
                assert!(values(&found).contains(mixed().as_str()), "{len} bytes, {before} in");
            }
        }
    }

    /// `text` in a JSON string in a JSON string and so on, `levels` deep. A backslash is written `\u005c`, so that a
    /// quote does not double in length with each level.
    fn deep(text: &str, levels: usize) -> String {
        (0..levels).fold(text.to_owned(), |text, _| {
            format!("[\"{}\"]", text.replace('\\', "\\u005c").replace('"', "\\u0022"))
        })
    }

    #[test]
    fn audit_21_depth_and_height_end_where_they_do_in_the_buffered_path() {
        let none = Known::new(&STD_RULES);
        let object = field("password", &word()).text();
        let long = plain_lines(2 * WINDOW_BYTES).replace('\n', " ");
        for n in 29..=34 {
            let nested = |inner: &str| [&"[".repeat(n), inner, &"]".repeat(n)].concat();
            for (case, text, last) in [
                ("strings", deep(&object, n), 31),
                ("containers around the object", nested(&object), 34),
                ("containers around the value", field("x", "").before.replace("\"x\" : \"", "\"password\":")
                    + &nested(&format!("\"{}\"", word())) + "}", 31),
            ] {
                let redacted = !buffered(&text, &none).0.contains(&word());
                assert_eq!(redacted, n <= last, "{n} {case}");
                sweep_text(&text, WINDOW_BYTES - MIN_OVERLAP_BYTES, text.len() / 3 + 1, &none);
                // with the end of the text far away
                let text = format!("{}{text} {long}", plain_lines(20_000));
                assert_reads_as_buffered(&text, &none, &format!("{n} {case}"));
            }
        }
    }

    #[test]
    fn audit_21_a_key_too_long_to_judge_is_refused() {
        let none = Known::new(&STD_RULES);
        let refused = |text: &str| {
            let mut learned = Known::new(&STD_RULES);
            let discovered = discover_stream(PlainSource::new(text), &mut learned);
            assert!(matches!(discovered, Err(StoreError::ScopeLimitExceeded(_))), "{discovered:?}");
            let (pushed, push_out) = push_scrub(text, &none);
            let (pulled, pull_out) = pull_scrub(text, &none);
            assert!(matches!(pushed, Err(StoreError::ScopeLimitExceeded(_))), "{pushed:?}");
            assert!(matches!(pulled, Err(StoreError::ScopeLimitExceeded(_))), "{pulled:?}");
            assert!(!push_out.contains(&word()) && !pull_out.contains(&word()));
        };
        let (words, tail) = ("wordy ".repeat(12_000), plain_lines(2 * WINDOW_BYTES));
        for len in [5_000, 70_000] {
            refused(&format!(r#"{{"{} password":"{}"}} {tail}"#, &words[..len], word()));
        }
        // a value that is no string has no use for it, and text that is no key is none
        for text in [
            format!(r#"{{"{} password":[1, {{"n":"plain"}}]}} {tail}"#, &words[..5_000]),
            format!(r#"{{"{} {tail}"#, &words[..5_000]),
            format!(r#"{{"password":"{}"}} {tail}"#, word()),
        ] {
            assert_reads_as_buffered(&text, &none, "a long key");
        }
    }

    #[test]
    fn audit_21_hostile_text_is_read_in_bounded_state() {
        let none = Known::new(&STD_RULES);
        let len = super::super::STREAM_SMALL_STRING_BYTES + 4_321;
        let run = |s: &str| s.repeat(len / s.len() + 1);
        // an opening quote in each of 32 strings, one inside the other
        let quote = |depth: usize| format!("\\{}u0022", "u005c".repeat(depth - 1));
        let deepest = (1..32).fold("\"".to_owned(), |open, depth| open + &quote(depth));
        for (case, text) in [
            ("quotes", run("\"")),
            ("empty strings", run("\"\",")),
            ("braces", run("{")),
            ("brackets", run("[")),
            ("closing brackets", run("]}")),
            ("backslashes", run("\\")),
            ("backslashes in a string", format!("\"{}", run("\\"))),
            ("quotes and backslashes", run("\"\\\"\\\\\\\"")),
            ("keys that never end", run("{\"")),
            ("objects that never end", run("{\"a\":")),
            ("lists that never end", run("[\"a\",")),
            ("all of these", run("{[\"\\\"}]:,")),
            ("strings in strings", deepest.clone() + &run("word ")),
            ("objects in strings in strings", deepest.clone() + &run("{[")),
            ("a string that never ends", format!("say \"{}", run("some words "))),
            ("a key that never ends", format!("{{\"{}", run("some words "))),
            ("a number that never ends", format!("[{}", run("1"))),
            ("small images", format!("[{}1]", run(r#"{"type":"image","data":"QUJD"},"#))),
        ] {
            let mut json = Embedded::new();
            let mut deepest = 0;
            for chunk in text.as_bytes().chunks(4 * 1024) {
                match json.feed(std::str::from_utf8(chunk).unwrap()) {
                    Ok(()) => {}
                    Err(StoreError::ScopeLimitExceeded(_)) => break,
                    Err(other) => panic!("{case}: {other}"),
                }
                let (levels, containers, bytes) = json.size();
                assert!(levels <= 33 && containers <= 32 && bytes <= WINDOW_BYTES, "{case}: {:?}", json.size());
                deepest = deepest.max(levels);
            }
            assert_eq!(deepest == 33, case.contains("strings in strings"), "{case}");

            let started = std::time::Instant::now();
            match windowed(&text, &none, case) {
                Ok((out, _)) => assert!(out == buffered(&text, &none).0, "{case}"),
                Err(StoreError::ScopeLimitExceeded(_)) => {}
                Err(other) => panic!("{case}: {other}"),
            }
            // Unoptimised these take a second at most, but for the ones 32 strings deep, which take a few.
            assert!(started.elapsed().as_secs() < 60, "{case} took {:?}", started.elapsed());
        }
    }

    #[test]
    fn audit_21_random_documents_are_read_as_the_buffered_path_reads_them() {
        let none = Known::new(&STD_RULES);
        let mut state = 0x9E37_79B9_7F4A_7C15u64;
        let mut next = |n: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % n as u64) as usize
        };
        fn document(next: &mut impl FnMut(usize) -> usize, depth: usize) -> serde_json::Value {
            const NAMES: [&str; 9] =
                ["password", "api_key", "key", "max_tokens", "data", "type", "next_page_token", "note", "n"];
            let texts = [word(), phrase(), mixed(), "process.env.TOKEN".into(), "image".into(), "{\"a\" [".into()];
            match next(if depth == 0 { 3 } else { 8 }) {
                0 | 1 => texts[next(texts.len())].clone().into(),
                2 => (next(1000) as f64 / 8.0).into(),
                3 => (0..next(4)).map(|_| document(next, depth - 1)).collect::<Vec<_>>().into(),
                4 | 5 => document(next, depth - 1).to_string().into(),
                _ => {
                    let fields = 1 + next(4);
                    let entry = |_| (NAMES[next(NAMES.len())].to_owned(), document(next, depth - 1));
                    serde_json::Value::Object((0..fields).map(entry).collect())
                }
            }
        }
        for round in 0..40 {
            // the first boundary is inside the documents, the rest of the text keeps the end away
            let mut text = plain_lines(WINDOW_BYTES - MIN_OVERLAP_BYTES - 600 + next(500));
            while text.len() < WINDOW_BYTES - MIN_OVERLAP_BYTES + 1_000 {
                text.push_str(&serde_json::json!({ "log": document(&mut next, 5) }).to_string());
                text.push('\n');
            }
            let tail = plain_lines(9_000);
            assert_reads_as_buffered(&[text.as_str(), &tail].concat(), &none, &format!("round {round}"));

            // with a character lost, added or doubled, windows may redact more but not less
            let mut at = WINDOW_BYTES - MIN_OVERLAP_BYTES - 600 + next(1_500);
            at = floor_char_boundary(&text, at.min(text.len() - 1));
            match next(3) {
                0 => drop(text.remove(at)),
                1 => text.insert(at, ['"', '\\', '{', ']', '\n'][next(5)]),
                _ => text.insert(at, text[at..].chars().next().unwrap()),
            }
            let text = [text.as_str(), &tail].concat();
            let (expected, learned) = buffered(&text, &none);
            let (out, found) = windowed(&text, &none, "a broken document").unwrap();
            assert!(redacts_at_least(&out, &expected), "round {round} leaves more");
            assert!(values(&found).is_superset(&values(&learned)), "round {round} learns less");
        }
    }

    #[test]
    fn audit_21_a_long_secret_value_that_breaks_off_inside_an_escape_is_redacted() {
        // a log that keeps only the start of a document cuts it anywhere, so in an escape too
        let none = Known::new(&STD_RULES);
        let secret = format!("{} ", phrase()).repeat(70_000 / 22);
        let mut wrong = Vec::new();
        for levels in 0..3 {
            for end in ["", "\\", "\\u", "\\u00", "\\ud83d", "\\ud83d\\ude0", "\\n"] {
                // the text goes on in the next line, or the string around the broken document ends as it should
                for after in ["\n", "\"\n"] {
                    let cut = |text: String| {
                        let quoted = serde_json::to_string(&text).unwrap();
                        format!("{{\"note\":{}", &quoted[..quoted.len() - 1])
                    };
                    let object = (0..levels).fold(format!("{{\"password\":\"{secret}{end}"), |text, _| cut(text));
                    let text = [&plain_lines(20_000), &object, after, &plain_lines(9_000)].concat();
                    let at = format!("{levels} strings deep, cut after {end:?}, then {after:?}");
                    match windowed(&text, &none, &at) {
                        Ok((out, _)) => assert!(!out.contains("battery"), "{at}: the value is left"),
                        Err(e) => wrong.push(format!("{at}: {e}")),
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{} texts are refused at no limit:\n{}", wrong.len(), wrong.join("\n"));
    }

    #[test]
    fn audit_21_a_secret_value_of_almost_a_window_is_redacted_whatever_is_in_it() {
        // shorter and longer ones are redacted, so there is no limit between them
        let none = Known::new(&STD_RULES);
        let mut wrong = Vec::new();
        for (start, end) in [("", ""), ("\"", ""), ("{\"a\":\"", ""), ("{\"a\":\"", "\"}"), ("\"", "\\"), ("{\"a\":\"", "\\u00")] {
            for len in (56_000..72_000).step_by(1_999) {
                let value = [start, &"wordy ".repeat(len / 6), end].concat();
                let object = serde_json::json!({ "password": value, "ok": 1 }).to_string();
                let text = [&plain_lines(20_000), &object, "\n", &plain_lines(9_000)].concat();
                let at = format!("{len} bytes from {start:?} to {end:?}");
                match windowed(&text, &none, &at) {
                    Ok((out, _)) => assert!(out == buffered(&text, &none).0, "{at}"),
                    Err(e) => wrong.push(format!("{at}: {e}")),
                }
            }
        }
        assert!(wrong.is_empty(), "{} values are refused:\n{}", wrong.len(), wrong.join("\n"));
    }

    #[test]
    fn audit_21_a_long_private_key_in_a_secret_field_becomes_one_marker_in_every_pass() {
        let none = Known::new(&STD_RULES);
        let kind = ["PRIVATE", "KEY"].join(" ");
        let mut wrong = Vec::new();
        for lines in [900, 1_600] {
            let key = format!("-----BEGIN {kind}-----\n{}-----END {kind}-----", make_b64_lines(lines, 64, 7));
            for levels in 0..3 {
                let object = serde_json::json!({ "private_key": key, "ok": 1 }).to_string();
                let text = [&plain_lines(20_000), &inside_strings(&object, levels), "\n", &plain_lines(9_000)].concat();
                let at = format!("a key of {} bytes, {levels} strings deep", key.len());
                let (pushed, out) = push_scrub(&text, &none);
                pushed.unwrap_or_else(|e| panic!("push of {at}: {e}"));
                assert!(out == buffered(&text, &none).0, "push of {at}");
                // what the scrub redacts discovery has to read too: it comes first, and refuses the text for both
                if let Err(e) = discover_stream(PlainSource::new(&text), &mut Known::new(&STD_RULES)) {
                    wrong.push(format!("discovery of {at}: {e}"));
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn audit_21_a_long_private_key_is_read_to_its_end_in_strings_inside_strings() {
        let none = Known::new(&STD_RULES);
        let kind = ["PRIVATE", "KEY"].join(" ");
        let lines = make_b64_lines(2_500, 64, 7);
        assert!(lines.len() > 2 * WINDOW_BYTES);
        let key = format!("-----BEGIN {kind}-----\n{lines}-----END {kind}-----");
        for levels in 0..4 {
            // what comes after the key is read as before, in a secret's value too
            for name in ["note", "private_key"] {
                let object = serde_json::json!({ name: format!("{key}\nclient_secret={}\n", mixed()), "password": word() });
                let object = inside_strings(&object.to_string(), levels);
                for before in [1, 40_000] {
                    let text = [&plain_lines(before), &object, "\n", &plain_lines(9_000)].concat();
                    let at = format!("{name}, {levels} strings deep, {before} bytes in");
                    let (out, learned) = windowed(&text, &none, &at).unwrap_or_else(|e| panic!("{at}: {e}"));
                    assert!(out == buffered(&text, &none).0, "{at}");
                    assert!(values(&learned).contains(mixed().as_str()), "{at}");
                }
            }
        }

        // without its END line the lines after the key could be any part of it
        let open = format!("-----BEGIN {kind}-----\n{lines}{}\n{lines}", "!".repeat(64));
        let text = ["see ", &inside_strings(&open, 2), "\n", &plain_lines(9_000)].concat();
        let ((pushed, push_out), (pulled, pull_out)) = (push_scrub(&text, &none), pull_scrub(&text, &none));
        assert!(matches!(pushed, Err(StoreError::ScopeLimitExceeded(_))), "{pushed:?}");
        assert!(matches!(pulled, Err(StoreError::ScopeLimitExceeded(_))), "{pulled:?}");
        assert!(!push_out.contains(&lines[..64]) && !pull_out.contains(&lines[..64]));
    }

    #[test]
    fn audit_21_a_known_value_may_end_inside_an_escape() {
        // it starts in a skipped value and ends in an escape of a string after that, which the next window goes on with
        let known_value = format!("{} tail\"\n{{\"note\":\"{}\\", word(), phrase());
        let mut known = Known::new(&STD_RULES);
        known.learn(&known_value, "SECRET");
        for len in [WINDOW_BYTES, WINDOW_BYTES + 777, 2 * WINDOW_BYTES] {
            let value = "wordy ".repeat(len / 6);
            let rest = format!("n\",\"password\":\"{}\"}}\n", phrase());
            let text = ["{\"password\":\"", &value, &known_value, &rest, &plain_lines(9_000)].concat();
            let (out, _) = windowed(&text, &known, "a known value").unwrap_or_else(|e| panic!("{len} bytes: {e}"));
            let expected = ["{\"password\":\"[REDACTED]", &rest.replace(&phrase(), REDACTED), &plain_lines(9_000)].concat();
            assert!(out == expected, "{len} bytes");
        }
    }

    #[test]
    fn audit_21_a_value_is_learned_as_the_text_has_it_and_as_its_string_has_it() {
        // An escape is inside the value. The name in the text gives away what is before the escape, the decoded string
        // all of it. The windows have to learn both, wherever between the name and the value one is cut.
        let mixed = mixed();
        let start = ["sk_", "live_", &mixed[..5]].concat();
        let rest = mixed.repeat(2);
        let object = format!(r#"see "password":"{start}\u00{:02x}{}" there"#, rest.as_bytes()[5], &rest[6..]);
        let echo = format!("it was {start} then");
        let boundary = WINDOW_BYTES - MIN_OVERLAP_BYTES;
        let none = Known::new(&STD_RULES);
        assert!(buffered(&echo, &none).0 == echo, "a rule finds the echo by itself");
        let mut missed = Vec::new();
        for cut in 0..object.len() {
            let text = [&plain_lines(boundary - cut), &object, "\n", &plain_lines(9_000)].concat();
            let (_, learned) = buffered(&text, &none);
            assert!(!buffered(&echo, &learned).0.contains(&start));
            let (_, found) = windowed(&text, &none, "a value with an escape").unwrap();
            if buffered(&echo, &found).0.contains(&start) {
                missed.push(cut);
            }
        }
        assert!(missed.is_empty(), "an echo is left when the window is cut at these bytes of the text: {missed:?}");
    }

    #[test]
    fn audit_21_fields_survive_splits_in_escaped_json_lines_and_small_pulls() {
        let none = Known::new(&STD_RULES);
        let boundary = WINDOW_BYTES - MIN_OVERLAP_BYTES;
        let (lines, tail) = (plain_lines(boundary + 1), plain_lines(2 * MIN_OVERLAP_BYTES));
        let long = format!("{} ", phrase()).repeat(WINDOW_BYTES / 20);
        let mut texts: Vec<(String, usize)> = embedded_fields().iter().map(|f| (f.text(), 13)).collect();
        texts.push((inside_strings(&field("password", &phrase()).text(), 2), 29));
        texts.push((field("password", &long).text(), 40_000));
        for (object, step) in texts {
            for start in (boundary - object.len().min(400)..=boundary + 1).step_by(step) {
                let text = [&lines[..start - 1], "\n", &object, "\n", &tail].concat();
                // a line of JSON has more bytes than its string, and some writers escape every character that is not ASCII
                let json = serde_json::to_string(&text).unwrap();
                let json = json.chars().fold(String::new(), |mut json, c| {
                    match c.is_ascii() {
                        true => json.push(c),
                        false => c.encode_utf16(&mut [0; 2]).iter().for_each(|u| json.push_str(&format!("\\u{u:04x}"))),
                    }
                    json
                });
                let raw = &json.as_bytes()[1..json.len() - 1];
                let (expected, learned) = buffered(&text, &none);
                let expected = serde_json::to_vec(&expected).unwrap();
                let expected = &expected[1..expected.len() - 1];
                let at = format!("{object:.100} at {start}");

                let mut found = Known::new(&STD_RULES);
                discover_stream(JsonInnerSource::new(raw), &mut found).unwrap();
                let fits = |v: &&str| v.len() < WINDOW_BYTES;
                assert!(values(&found).into_iter().eq(values(&learned).into_iter().filter(fits)), "discovery: {at}");
                let budget = VerifyBudget::new(raw.len() * 4 + 65_536);
                let mut pushed = Vec::new();
                scrub_stream(JsonInnerSource::new(raw), &none, Sink::JsonEscaped, &budget, &mut pushed).unwrap();
                assert!(pushed == expected, "push: {at}");
                for step in [97, 4_096] {
                    let mut state = WindowScrubState::new(JsonInnerPullSource::new(1, json.len() - 1));
                    let mut pulled = Vec::new();
                    let mut limit = step;
                    while !state.pull_json_escaped(&json, &none, &budget, &mut pulled, limit).unwrap() {
                        limit += step;
                    }
                    assert!(pulled == expected, "pulls of {step} bytes: {at}");
                }
            }
        }
    }

    #[test]
    fn audit_21_a_key_counts_up_to_its_longest_wherever_it_is_cut() {
        const LONGEST: usize = 4 * 1024;
        let none = Known::new(&STD_RULES);
        let boundary = WINDOW_BYTES - MIN_OVERLAP_BYTES;
        let tail = plain_lines(9_000);
        for unit in ["a ", "é ", "🦀 "] {
            for len in [LONGEST - 1, LONGEST, LONGEST + 1, LONGEST + 5] {
                for name_first in [true, false] {
                    let filler = unit.repeat(len / unit.len() + 1);
                    let filler = &filler[..floor_char_boundary(&filler, len - 8)];
                    let filler = [filler, &".".repeat(len - 8 - filler.len())].concat();
                    let key = if name_first { ["password", &filler].concat() } else { [&filler, "password"].concat() };
                    assert_eq!(key.len(), len);
                    let object = serde_json::json!({ "n": 1, key: word(), "ok": true }).to_string();
                    for cut in [0, 6, 13, 1_000, 2_047, len - 1, len + 3, len + 12, len + 40] {
                        let text = [&plain_lines(boundary - cut), &object, "\n", &tail].concat();
                        let at = format!("a key of {len} bytes of {unit:?}, name first: {name_first}, cut at {cut}");
                        match windowed(&text, &none, &at) {
                            Ok(_) => assert_reads_as_buffered(&text, &none, &at),
                            Err(StoreError::ScopeLimitExceeded(_)) if len > LONGEST => {}
                            Err(e) => panic!("{at}: {e}"),
                        }
                    }
                }
            }
        }
        // all the keys around a value together have a limit too
        for height in [2, 14, 20, 31] {
            let key = |i: usize| format!("{} password {i}", "a ".repeat(1_990));
            let object = (0..height).fold(serde_json::json!({ "token": word() }), |v, i| serde_json::json!({ key(i): v }));
            let text = [&plain_lines(boundary), &object.to_string(), "\n", &plain_lines(WINDOW_BYTES)].concat();
            let mut learned = Known::new(&STD_RULES);
            let discovered = discover_stream(PlainSource::new(&text), &mut learned);
            let (pushed, out) = push_scrub(&text, &none);
            let (pulled, pull_out) = pull_scrub(&text, &none);
            assert!(!out.contains(&word()) && !pull_out.contains(&word()), "{height} long keys");
            for result in [discovered, pushed, pulled.map(|_| ())] {
                assert!(matches!(result, Ok(()) | Err(StoreError::ScopeLimitExceeded(_))), "{height}: {result:?}");
            }
        }
    }

    #[test]
    fn audit_21_long_runs_after_a_name_with_no_value_pass_unchanged_in_strings_too() {
        // there is no field here and no limit is met: in plain text these pass, and so they have to in nested JSON
        let none = Known::new(&STD_RULES);
        let run = |unit: &str| unit.repeat(2 * WINDOW_BYTES / unit.len());
        let mut wrong = Vec::new();
        for (case, value) in [
            ("a blob with a name in it", format!("blob {}token{} end", run("Ab9_"), run("q7-Z"))),
            ("names alone", run("token")),
            ("a name and blanks", format!("the password{}is not here", run(" "))),
            ("a page and prose", format!("https://example.org{}", run("中文"))),
        ] {
            for levels in 0..3 {
                let text = [&plain_lines(20_000), &inside_strings(&value, levels), "\n", &plain_lines(9_000)].concat();
                assert!(buffered(&text, &none).0 == text, "{case}");
                match windowed(&text, &none, case) {
                    Ok((out, learned)) => assert!(out == text && learned.entries().is_empty(), "{case}, {levels} strings deep"),
                    Err(e) => wrong.push(format!("{case}, {levels} strings deep: {e}")),
                }
            }
        }
        assert!(wrong.is_empty(), "{} texts are refused:\n{}", wrong.len(), wrong.join("\n"));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn audit_21_reading_ahead_in_strings_is_linear_in_the_text() {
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
        // what a window reads ahead of itself for is a name whose value may follow, in the text and in each string
        for levels in 0..3 {
            for unit in ["token", "{\"key\":\"token", "\\\"https://"] {
                let read = |len: usize| {
                    let text = unit.repeat(len / unit.len() + 1);
                    let text = (0..levels).fold(text, |text, _| {
                        let quoted = serde_json::to_string(&text).unwrap();
                        format!("{{\"note\":{}", &quoted[..quoted.len() - 1])
                    });
                    let read = std::rc::Rc::new(Cell::new(0));
                    let source = ReadSource { inner: PlainSource::new(&text), read: read.clone() };
                    let result = discover_stream(source, &mut Known::new(&STD_RULES));
                    (result.is_ok(), read.get())
                };
                let ((short_ok, short), (long_ok, long)) = (read(3 * WINDOW_BYTES), read(12 * WINDOW_BYTES));
                // a refused text is not read to its end
                if short_ok && long_ok {
                    assert!(long < 6 * short, "{unit:?}, {levels} strings deep: {short}, then {long} bytes for four times the text");
                }
            }
        }
    }

    #[test]
    fn audit_21_every_spelling_of_a_document_is_read_as_the_buffered_path_reads_it() {
        /// The same JSON written in other ways: blanks and line ends between tokens, and characters as escapes.
        struct Writer(u64);
        impl Writer {
            fn next(&mut self, n: usize) -> usize {
                self.0 ^= self.0 << 13;
                self.0 ^= self.0 >> 7;
                self.0 ^= self.0 << 17;
                ((self.0 >> 11) % n as u64) as usize
            }
            fn string(&mut self, s: &str, rate: usize) -> String {
                let mut out = String::from("\"");
                for c in s.chars() {
                    let plain = c != '"' && c != '\\' && c >= ' ';
                    if plain && self.next(rate) > 0 {
                        out.push(c);
                    } else if c == '/' {
                        out.push_str("\\/");
                    } else if plain || self.next(2) == 0 {
                        let upper = self.next(2) == 0;
                        for unit in c.encode_utf16(&mut [0; 2]) {
                            out.push_str(&if upper { format!("\\u{unit:04X}") } else { format!("\\u{unit:04x}") });
                        }
                    } else {
                        let quoted = serde_json::to_string(&c).unwrap();
                        out.push_str(&quoted[1..quoted.len() - 1]);
                    }
                }
                out + "\""
            }
            fn blanks(&mut self) -> &'static str {
                ["", "", "", " ", "\n", "\r\n", "\t ", "   "][self.next(8)]
            }
            fn document(&mut self, depth: usize, rate: usize) -> String {
                let texts = [
                    word(), phrase(), mixed(), String::new(), "é中🦀 pass".into(), "a\"b\\c/d\n".into(), "${TOKEN}".into(),
                    "src/a.rs:12".into(), "[REDACTED:TOKEN]".into(), "{ [ \"".into(), "image/png".into(),
                    "data:image/png;base64,iVBORw0KGgo=".into(), format!("say client_secret: {}, ok", mixed()),
                ];
                const NAMES: [&str; 12] = [
                    "password", "api_key", "key", "max_tokens", "data", "mimeType", "next_page_token", "note",
                    "密码 secret", "Authorization", "a\"token\\", "access key",
                ];
                match self.next(if depth == 0 { 4 } else { 10 }) {
                    0..=2 => {
                        let text = &texts[self.next(texts.len())];
                        self.string(text, rate)
                    }
                    3 => ["0", "-1.5e3", "true", "null", "12345678901234567890"][self.next(5)].into(),
                    4 | 5 => {
                        let items: Vec<_> = (0..self.next(4)).map(|_| self.document(depth - 1, rate)).collect();
                        let blanks = self.blanks();
                        format!("[{blanks}{}{blanks}]", items.join(&format!("{blanks},")))
                    }
                    6 => {
                        let inner = self.document(depth - 1, rate);
                        self.string(&format!("say {inner}, then"), rate)
                    }
                    _ => {
                        let fields: Vec<_> = (0..1 + self.next(4))
                            .map(|_| {
                                let name = NAMES[self.next(NAMES.len())];
                                let (name, blanks) = (self.string(name, rate), self.blanks());
                                format!("{name}{blanks}:{blanks}{}", self.document(depth - 1, rate))
                            })
                            .collect();
                        let blanks = self.blanks();
                        format!("{{{blanks}{}{blanks}}}", fields.join(&format!("{blanks},{blanks}")))
                    }
                }
            }
        }
        let boundary = WINDOW_BYTES - MIN_OVERLAP_BYTES;
        let mut known = Known::new(&STD_RULES);
        [phrase(), "é中🦀 pass".into(), mixed()].iter().for_each(|v| known.learn(v, "SECRET"));
        let none = Known::new(&STD_RULES);
        for round in 0..90u64 {
            let mut writer = Writer((round + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15));
            let rate = [1_000_000, 40, 6][round as usize % 3];
            let mut documents = String::new();
            while documents.len() < 1_500 {
                documents += &writer.document(4, rate);
                documents += [" end\n", "\r\n", " "][writer.next(3)];
            }
            let start = boundary + 40 - writer.next(documents.len().min(20_000) + 80);
            let text = [&plain_lines(start), &documents, "\n", &plain_lines(9_000)].concat();
            let known = if writer.next(2) == 0 { &none } else { &known };
            assert_reads_as_buffered(&text, known, &format!("round {round}"));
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
