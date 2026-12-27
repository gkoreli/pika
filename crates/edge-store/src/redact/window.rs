//! Streaming 64 KiB overlapping-window discovery and scrubbing engine.
//!
//! Shared by plain-text streaming (`discover_text_windowed`, `scrub_large_plain_text_into`) and
//! JSON string/key streaming (`json.rs`).

use std::cell::Cell;
use std::io::Write;

use super::embedded::{Ahead, Embedded, Find, Open, OpenText, Reading, join};
use super::json::{decode_json_string_chunk, write_bytes};
use super::keys::{KeyRange, KeyWindow, Keys, Long, Rest, learn_inside};
use super::prefix::Prefix;
use super::rules::{
    KEEP_SPAN, Known, RuleSet, Span, Stage, append_known_echoes, apply, cut_header, find, first_and_longest,
    is_protected,
};
use super::tokens::{LongToken, long_token};
use super::{REDACTED, STREAM_SMALL_STRING_BYTES, STREAM_STRING_WINDOW_BYTES};
use crate::{StoreError, StoreResult};

const WINDOW_BYTES: usize = STREAM_STRING_WINDOW_BYTES; // 64 KiB
const MIN_OVERLAP_BYTES: usize = 4 * 1024; // 4 KiB
const MAX_DYNAMIC_OVERLAP_BYTES: usize = 32 * 1024; // 32 KiB == WINDOW_BYTES / 2 (>= 32 KiB forward progress)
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
    /// What the text through the last cut leaves open, and where the window starts in the source that was cut there.
    open: Option<(usize, Open)>,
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

/// Where the last plain text of `text` starts, which has none of its images from `from` on: the rules read the text
/// after an image by itself.
pub(super) fn after_images(text: &str, from: usize, spans: &[Span]) -> usize {
    let mut images = spans.iter().rev().filter(|f| f.kind == KEEP_SPAN && text[f.start..].starts_with("data:image/"));
    images.next().map_or(from, |f| f.end.max(from))
}

impl Cuts {
    /// What the text leaves open through the last cut, that of the window that starts at `from` in the source.
    fn open(&mut self, from: usize) -> Option<Open> {
        self.open.take().filter(|&(at, _)| at == from).map(|(_, open)| open)
    }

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
            self.open = None;
            if cut <= buf.len() {
                let open;
                (cut, open) = w.json.whole_escapes_from(&buf[..cut], &reading.marks);
                self.open = open.map(|open| (read - buf.len(), open));
            }
            if cut == settled {
                return Ok(cut);
            }
        }
    }

    /// For a window in which [`Cuts::settle`] finds no place because of a token or a key in it: where to cut it after that
    /// and all that goes with it, when the window has them to their end, or else what to redact as one with the token. `0`
    /// and nothing when there is none, or something else goes on after the window. `prev` is the byte before the window.
    fn settle_token<A: DecodedSource>(
        &mut self,
        w: Window<'_>,
        known: &Known,
        prev: Option<u8>,
        ahead: impl Fn() -> A,
    ) -> StoreResult<(usize, Option<LongToken>)> {
        let Window { buf, json, reading, spans, finds, rules, read, .. } = w;
        let split = |cut: usize| {
            let values = spans.iter().map(|f| (f.context, f.end)).chain(finds.iter().copied());
            let mut ends = values.chain(reading.whole_at(cut)).filter(|&(context, end)| context < cut && cut < end);
            ends.next().map(|(_, end)| end)
        };
        let mut cut = w.planned;
        while let Some(end) = split(cut) {
            cut = end;
        }
        // less than the overlap is left, so a known value may go on after the window
        let echoes = [known.open_echo(buf, prev, |_| Ok(()))?, reading.open_echo(known, |_| Ok(()))?];
        if cut < buf.len()
            && spans.iter().any(|f| matches!(f.kind, "TOKEN" | "PRIVATE_KEY") && f.start < cut)
            && echoes.into_iter().flatten().all(|at| at >= cut)
            && self.settle_from(cut, Window { planned: cut, long: None, ..w }, true, &ahead)? == cut
        {
            return Ok((cut, None));
        }
        let fill = &mut |src: &mut A, out: &mut String, max: usize| src.fill(out, max);
        let mut token = long_token(KeyWindow { buf, json, rules, read }, known, reading, &ahead(), fill)?;
        // one in a secret field's value is not why nothing can be committed, and what is before it there is secret
        if token.as_ref().is_some_and(|token| reading.secret.is_some_and(|(quote, _)| quote < token.long.start)) {
            return Ok((0, None));
        }
        if let Some(LongToken { long, .. }) = &mut token {
            // it may be in something longer, which goes with it; a header that its last letters start is read by itself
            let (from, header) = (read - buf.len(), long.through < long.sure);
            while let Some(f) = spans.iter().find(|f| {
                (from + f.start..from + f.end).contains(&long.through)
                    && from + f.start < long.through
                    && !(header && f.kind == "TOKEN")
            }) {
                if f.is_open(buf.len()) {
                    return Ok((0, None));
                }
                long.through = from + f.end;
            }
        }
        Ok((0, token))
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
        let from = after_images(buf, from, spans);
        let text = &buf[from..];
        // What ends in the first letters of a header may be no value, and then that is where a key starts.
        if let Some(start) = cut_header(text).map(|at| from + at).filter(|&at| at < cut && long.is_none()) {
            cut = start;
        }
        let any = rules.first_open(text).is_some_and(|context| from + context <= cut);
        for (id, (rule, stage)) in rules.open_stages().iter().enumerate().filter(|_| any) {
            let Some(found) = stage.text.find(text) else { continue };
            let context = from + found.start();
            // with one of these bytes before it the rule turns the match away
            let bound = rules.rules[*rule].bound;
            if context > cut || context > 0 && bound.contains(&buf.as_bytes()[context - 1]) {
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
        let caps = stage.text.captures(text).expect("a stage's text matches");
        let (value, rest) = stage.open(&caps);
        Self { rule, stage, end: from + text.len(), value: value.map(|at| from + at), rest, skip }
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
                // also one that ends with the window, when only what comes next makes it a value
                if place(v.end().max(like)) > cut && !covered && !named_again() {
                    return Ok(None);
                }
            }
            if !more {
                return Ok(Some(idle));
            }

            let next = rules.open_stages().iter().filter(|(r, _)| *r == rule).find_map(|(_, s)| {
                let caps = s.text.captures(&probe)?;
                (caps.get(0).unwrap().start() < like).then(|| (s, s.open(&caps)))
            });
            let Some((next, (starts, rest))) = next else { return Ok(Some(idle)) };
            if let Some(at) = starts.filter(|&at| at >= like) {
                value = Some(place(at));
            }
            let rest = rest.to_owned();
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

/// Feeds `json` the start of `buf` that a stream skips to have `through` of its source behind it, `read` being how much it
/// has read through the end of `buf`. Returns how long that is.
fn skip_through(buf: &str, read: usize, through: usize, json: &mut Embedded) -> StoreResult<usize> {
    let used = buf.len().min(through - (read - buf.len()));
    json.feed(&buf[..used])?;
    Ok(used)
}

/// Learns those of `finds`, what the window `buf` that starts at `from` in the source has, that `wanted` takes. A piece of
/// a key in `ranges` is not learned, and what is in a key besides its body is.
fn learn_finds(
    finds: &[Find],
    (buf, from): (&str, usize),
    ranges: &[KeyRange],
    known: &mut Known,
    wanted: impl Fn(&Find) -> bool,
) -> StoreResult<()> {
    for f in finds.iter().filter(|f| wanted(f)) {
        if !ranges.iter().any(|range| range.holds(f, buf, from)) {
            f.learn(known);
        }
        if f.kind == "PRIVATE_KEY" {
            learn_inside(&f.value, known)?;
        }
    }
    known.check_limit()
}

/// Whether the window starts with something to redact.
fn starts_redacted(reading: &Reading, long: Option<Long>) -> bool {
    long.is_some_and(|long| long.start == 0) || reading.spans.first().is_some_and(|f| f.start == 0)
}

/// Pass 1: discover over the whole source in 64 KiB windows, 4 KiB overlap, learning only spans
/// that end at/before the committed point (deferred learning, [`Keys`], `keep_data_url_skip`).
pub(super) fn discover_stream<S: DecodedSource>(src: S, known: &mut Known) -> StoreResult<()> {
    let mut src = Counted::new(src);
    let mut cuts = Cuts::default();
    let mut keys = Keys::new();
    let mut json = Embedded::new();
    let mut buf = String::with_capacity(WINDOW_BYTES + 64);
    let mut eof = false;
    let mut dummy_last: Option<u8> = None;
    // how much of the source is behind something that goes on after its window
    let mut through = 0;
    // How much of it the scrubbers drop for a key; `json` knows it of the rest of a string. What a key has besides its
    // body may come again after it, so it is read as any other text, but it is no reason to refuse the text.
    let mut gone = 0;
    // the keys in that whose ends are known
    let mut ranges: Vec<KeyRange> = Vec::new();

    loop {
        if !eof && buf.len() < WINDOW_BYTES && !fill_to(&mut src, &mut buf, WINDOW_BYTES)? {
            eof = true;
        }
        if buf.is_empty() {
            break;
        }
        if json.skipping() {
            let used = json.skip(&buf, eof, known, MIN_OVERLAP_BYTES)?;
            buf.drain(..used);
            continue;
        }
        let from = src.read - buf.len();
        if through > from {
            let used = skip_through(&buf, src.read, through, &mut json)?;
            buf.drain(..used);
            continue;
        }
        ranges.retain(|range| from < range.through);
        ranges.iter_mut().for_each(|range| range.read(&buf, src.read));
        let dropped = json.dropped();
        let reading = match json.read(&buf, known.rules, !eof) {
            Err(StoreError::ScopeLimitExceeded(_)) if dropped.is_some() || from < gone => {
                json.skip_dropped();
                through = gone;
                continue;
            }
            reading => reading?,
        };
        let key_window = KeyWindow { buf: &buf, json: &json, rules: known.rules, read: src.read };
        let (mut reading, mut long) =
            keys.find(key_window, reading, &src.src, &mut |src, out, max| src.fill(out, max))?;
        // A value that goes on into the header hides the key from the rules, and they find what is in it.
        if let Some(long) = &mut long
            && reading.spans.iter().any(|f| f.start < long.start && long.start < f.end)
        {
            long.sure = 0;
        }
        if long.is_some_and(|long| {
            let rest = |depth| dropped.is_some_and(|outer| outer <= depth);
            let known = long.sure == 0 || ranges.iter().any(|range| range.sure && long.sure <= range.through);
            known && long.through <= gone && !matches!(long.rest, Rest::Of(depth) if !rest(depth))
        }) {
            long = None;
            reading.forget_open_keys();
        }
        let spans = &reading.spans;
        if eof {
            learn_finds(&reading.finds, (&buf, from), &ranges, known, |_| true)?;
            buf.clear();
            break;
        }

        if let Some(first) = spans.first()
            && first.start == 0
            && (first.end == buf.len() || first.reached_eof)
            && first.kind == KEEP_SPAN
        {
            json.feed(&buf)?;
            buf.clear();
            keep_data_url_skip::<_, Vec<u8>>(&mut src, &mut buf, &mut eof, None, &mut dummy_last, &mut json)?;
            continue;
        }

        let long_start = long.map_or(buf.len(), |long| long.start);
        let mut commit_end = target_commit(&buf, &reading, MIN_OVERLAP_BYTES).min(long_start);
        for f in spans {
            if f.start >= commit_end {
                break;
            }
            if f.is_open(buf.len()) {
                commit_end = commit_end.min(f.start);
                break;
            }
            if f.end > commit_end {
                commit_end = f.end;
            }
        }
        let planned = reading.whole_at(commit_end).map_or(commit_end, |(_, end)| end).min(long_start);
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

        // A window that starts later would have no more of it. The key itself is not learned.
        if let Some(long) = long.filter(|_| commit_end == 0) {
            gone = gone.max(long.through);
            if long.through > 0 {
                ranges.push(KeyRange::new(&long, from));
            }
            if let Rest::Of(depth) = long.rest {
                // what is between two keys that may be none is read here for the last time
                let read = |f: &Find| f.context < long.start || f.end <= long.head;
                learn_finds(&reading.finds, (&buf, from), &ranges, known, read)?;
                json.feed(&buf[..long.head])?;
                json.drop_rest(depth);
                buf.drain(..long.head);
            }
            continue;
        }

        // A secret field's value longer than the window is redacted and not learned, as `json.rs` has it for one over
        // `STREAM_SMALL_STRING_BYTES`: only the credentials that are found in it as text are.
        if let Some((quote, content)) = oversized_secret(&reading, planned, commit_end) {
            learn_finds(&reading.finds, (&buf, from), &ranges, known, |f| f.context < content)?;
            // without what is before it the window may have it all
            let read = if quote > 0 { quote } else { content };
            json.feed(&buf[..read])?;
            buf.drain(..read);
            continue;
        }

        if commit_end == 0 {
            // nothing is replaced here, so no known value is in the way
            let settled = cuts.settle_token(window, &known.scratch(), None, || src.src.clone());
            let stuck = matches!(settled, Ok((0, None)) | Err(StoreError::ScopeLimitExceeded(_)));
            if stuck && (dropped.is_some() || from < gone) {
                // What does not fit into the window here is not learned, but what comes after it is.
                let used = json.whole_escapes(&buf[..floor_char_boundary(&buf, buf.len() - MIN_OVERLAP_BYTES)]);
                if used > 0 && (from + used <= gone || json.drops(&buf[..used])) {
                    learn_finds(&reading.finds, (&buf, from), &ranges, known, |f| f.end <= used)?;
                    json.feed(&buf[..used])?;
                    buf.drain(..used);
                } else {
                    json.skip_dropped();
                    through = gone;
                }
                continue;
            }
            let (cut, token) = settled?;
            if let Some(LongToken { long, named }) = token {
                // As with a secret field: without what is before it the window may have all of the token. It has when what
                // goes on after the window is something that the token hides.
                let behind = if long.start > 0 { long.start } else { long.sure - from };
                learn_finds(&reading.finds, (&buf, from), &ranges, known, |f| f.end <= behind)?;
                named.iter().for_each(|(value, kind)| known.learn(value, kind));
                known.check_limit()?;
                if long.start == 0 {
                    through = long.sure.min(long.through);
                }
                json.feed(&buf[..long.start])?;
                buf.drain(..long.start);
                continue;
            }
            if cut == 0 {
                return Err(StoreError::ScopeLimitExceeded(
                    "streaming discovery made zero forward progress".into(),
                ));
            }
            commit_end = cut;
        }
        learn_finds(&reading.finds, (&buf, from), &ranges, known, |f| f.end <= commit_end)?;
        json.feed_open(&buf[..commit_end], cuts.open(from))?;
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

/// `found`, what the rules found in a window and the known values in it, sorted and disjoint. A known value may end in
/// something that the rules found: the rest of that goes too.
fn merge_echoes(rule_spans: &[Span], found: Vec<Span>) -> Vec<Span> {
    let merged = first_and_longest(found);
    let whole = |f: &Span| {
        let at = merged.partition_point(|m| m.start <= f.start);
        at > 0 && merged[at - 1].end >= f.end
    };
    let cut: Vec<Span> = rule_spans.iter().copied().filter(|f| f.kind != KEEP_SPAN && !whole(f)).collect();
    if cut.is_empty() { merged } else { join(merged, cut) }
}

/// `found` with the verified values in it, sorted and disjoint. One that ends in something else goes on through the end of
/// that, which is in the window, and then it is as any other.
fn merge_window_spans(mut found: Vec<WindowSpan<'_>>) -> Vec<WindowSpan<'_>> {
    found.sort_by(|x, y| x.span.start.cmp(&y.span.start).then(y.span.end.cmp(&x.span.end)));
    let mut merged: Vec<WindowSpan<'_>> = Vec::with_capacity(found.len());
    for w in found {
        match merged.last_mut().filter(|last| w.span.start < last.span.end) {
            Some(last) => {
                let goes_on = last.verified_long.is_some() && w.verified_long.is_none() && w.span.end > last.span.end;
                if goes_on && w.span.kind != KEEP_SPAN {
                    (last.span.end, last.span.reached_eof, last.verified_long) = (w.span.end, w.span.reached_eof, None);
                }
            }
            None => merged.push(w),
        }
    }
    merged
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
    let mut keys = Keys::new();
    let mut json = Embedded::new();
    let mut buf = String::with_capacity(WINDOW_BYTES + 64);
    let mut eof = false;
    let mut last_committed_byte: Option<u8> = None;
    // how much of the source is behind a key that goes on after its window
    let mut through = 0;
    // the same for a token, which the last letters of go with it even when they start no key
    let mut token_end = 0;

    loop {
        if !eof && buf.len() < WINDOW_BYTES && !fill_to(&mut src, &mut buf, WINDOW_BYTES)? {
            eof = true;
        }
        if buf.is_empty() {
            break;
        }

        if json.skipping() {
            let key_window = KeyWindow { buf: &buf, json: &json, rules: known.rules, read: src.read };
            let passed = keys.passed(key_window, !eof, &src.src, &mut |src, out, max| src.fill(out, max))?;
            through = through.max(passed);
            let used = json.skip(&buf, eof, known, overlap)?;
            last_committed_byte = buf.as_bytes()[..used].last().copied().or(last_committed_byte);
            buf.drain(..used);
            continue;
        }
        if through > src.read - buf.len() {
            let used = skip_through(&buf, src.read, through, &mut json)?;
            last_committed_byte = buf.as_bytes()[..used].last().copied();
            buf.drain(..used);
            if through == src.read - buf.len() {
                json.skip_open_secret();
            }
            continue;
        }
        let reading = json.read(&buf, known.rules, !eof)?;
        let key_window = KeyWindow { buf: &buf, json: &json, rules: known.rules, read: src.read };
        let (reading, long) = keys.find(key_window, reading, &src.src, &mut |src, out, max| src.fill(out, max))?;
        if token_end > src.read - buf.len() && !starts_redacted(&reading, long) {
            through = token_end;
            continue;
        }
        let rule_spans = &reading.spans;

        if eof {
            let mut found = rule_spans.clone();
            append_known_echoes(&buf, rule_spans, known, None, last_committed_byte, None, &mut found);
            reading.append_echoes(known, &mut found);
            let merged: Vec<WindowSpan<'_>> = merge_echoes(rule_spans, found)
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
        let pre_merged = merge_echoes(rule_spans, base_found);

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

        // Full-window KEEP_SPAN starting at byte 0 -> keep_data_url_skip. Any other such span leaves nothing to commit.
        if let Some(first) = merged.first()
            && first.verified_long.is_none()
            && first.span.start == 0
            && (first.span.end == buf.len() || first.span.reached_eof)
            && first.span.kind == KEEP_SPAN
        {
            sink.write(&buf, out)?;
            last_committed_byte = buf.as_bytes().last().copied();
            json.feed(&buf)?;
            buf.clear();
            let emit = Some((sink, &mut *out));
            keep_data_url_skip(&mut src, &mut buf, &mut eof, emit, &mut last_committed_byte, &mut json)?;
            continue;
        }

        let long_start = long.map_or(buf.len(), |long| long.start);
        let mut commit_end = target_commit.min(long_start);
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
            if f.is_open(buf.len()) {
                commit_end = commit_end.min(f.start);
                break;
            }
            if f.end > commit_end {
                commit_end = f.end;
            }
        }

        commit_end = reading.whole_at(commit_end).map_or(commit_end, |(_, end)| end).min(long_start);
        let found: Vec<Span> = merged.iter().map(|w| w.span).collect();
        let planned = winning_long.map_or(commit_end, |(_, end, ..)| end);
        let window = Window {
            buf: &buf,
            json: &json,
            reading: &reading,
            spans: &found,
            finds: &[],
            rules: known.rules,
            planned,
            long: winning_long.map(|(.., value)| value),
            read: src.read,
        };
        commit_end = cuts.settle(window, || src.src.clone())?;

        // A window that starts later would have no more of a long key. When nothing else explains it, a token that fills
        // the window, alone or with what goes with it, is why nothing can be committed.
        let mut long = long.filter(|_| commit_end == 0);
        if commit_end == 0 && long.is_none() && winning_long.is_none() && oversized_secret(&reading, planned, 0).is_none() {
            let (cut, token) = cuts.settle_token(window, known, last_committed_byte, || src.src.clone())?;
            (commit_end, long) = (cut, token.map(|token| token.long));
        }
        if let Some(long) = long {
            let (start, kind) = long.marker(found.iter().copied());
            emit_redacted_window_spans(&buf, start, &merged, sink, out)?;
            emit_marker(kind, sink, out)?;
            last_committed_byte = buf.as_bytes()[..long.head].last().copied();
            json.feed(&buf[..long.head])?;
            long.rest.skip(&mut json);
            buf.drain(..long.head);
            (through, token_end) = (long.through, long.sure);
            continue;
        }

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
            json.skip_open_secret();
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
        json.feed_open(&buf[..commit_end], cuts.open(src.read - buf.len()))?;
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
    EnterLongSkip { long: Long },
    EnterSecretSkip,
    EnterKeepDataUrlSkip,
    StayInKeepDataUrlSkip,
    /// After a long known value, of which as much is left behind the window.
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
/// (dynamic `4..=32 KiB` overlap, [`Keys`], `KEEP_SPAN` `keep_data_url_skip`, `last_committed_byte`,
/// and byte-sliced `> 32 KiB` secret verification).
pub(super) struct WindowScrubState<S> {
    src: Counted<S>,
    cuts: Cuts,
    keys: Keys<S>,
    /// How much of the source is behind a key that goes on after its window.
    through: usize,
    /// The same for a token, which the last letters of go with it even when they start no key.
    token_end: usize,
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
            keys: Keys::new(),
            through: 0,
            token_end: 0,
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
            // a window that is cut in another way has another length
            let open = self.cuts.open(self.src.read - self.buf.len());
            self.json.feed_open(&self.buf[..pending.drain_end.min(self.buf.len())], open)?;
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
            AfterWindowEmit::EnterLongSkip { long } => {
                long.rest.skip(&mut self.json);
                (self.through, self.token_end) = (long.through, long.sure);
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
                while remaining > 0 {
                    self.buf.clear();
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
                    }
                }
                self.json.skip_open_secret();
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
                        let key_window =
                            KeyWindow { buf: &self.buf, json: &self.json, rules: known.rules, read: self.src.read };
                        let passed = self.keys.passed(key_window, !self.eof, &self.src.src, &mut |src, out, max| {
                            src.fill(input, budget, out, max)
                        })?;
                        self.through = self.through.max(passed);
                        let used = self.json.skip(&self.buf, self.eof, known, overlap(known))?;
                        self.last_committed_byte =
                            self.buf.as_bytes()[..used].last().copied().or(self.last_committed_byte);
                        self.buf.drain(..used);
                        continue;
                    }
                    if self.through > self.src.read - self.buf.len() {
                        let used = skip_through(&self.buf, self.src.read, self.through, &mut self.json)?;
                        self.last_committed_byte = self.buf.as_bytes()[..used].last().copied();
                        self.buf.drain(..used);
                        if self.through == self.src.read - self.buf.len() {
                            self.json.skip_open_secret();
                        }
                        continue;
                    }
                    let reading = self.json.read(&self.buf, known.rules, !self.eof)?;
                    let key_window =
                        KeyWindow { buf: &self.buf, json: &self.json, rules: known.rules, read: self.src.read };
                    let (reading, long) = self.keys.find(key_window, reading, &self.src.src, &mut |src, out, max| {
                        src.fill(input, budget, out, max)
                    })?;
                    if self.token_end > self.src.read - self.buf.len() && !starts_redacted(&reading, long) {
                        self.through = self.token_end;
                        continue;
                    }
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
                        let merged = merge_echoes(rule_spans, found);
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
                    let pre_merged = merge_echoes(rule_spans, base_found);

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
                        && first.span.kind == KEEP_SPAN
                    {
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

                    let long_start = long.map_or(self.buf.len(), |long| long.start);
                    let mut commit_end = target_commit.min(long_start);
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
                        if f.is_open(self.buf.len()) {
                            commit_end = commit_end.min(f.start);
                            break;
                        }
                        if f.end > commit_end {
                            commit_end = f.end;
                        }
                    }

                    commit_end =
                        reading.whole_at(commit_end).map_or(commit_end, |(_, end)| end).min(long_start);
                    let found: Vec<Span> = merged.iter().map(|w| w.span).collect();
                    let planned = winning_long.map_or(commit_end, |(_, end, ..)| end);
                    let window = Window {
                        buf: &self.buf,
                        json: &self.json,
                        reading: &reading,
                        spans: &found,
                        finds: &[],
                        rules: known.rules,
                        planned,
                        long: winning_long.map(|(.., value)| value),
                        read: self.src.read,
                    };
                    commit_end =
                        self.cuts.settle(window, || PullAhead { src: self.src.src.clone(), input, budget })?;

                    let mut long = long.filter(|_| commit_end == 0);
                    if commit_end == 0
                        && long.is_none()
                        && winning_long.is_none()
                        && oversized_secret(&reading, planned, 0).is_none()
                    {
                        let ahead = || PullAhead { src: self.src.src.clone(), input, budget };
                        let (cut, token) =
                            self.cuts.settle_token(window, known, self.last_committed_byte, ahead)?;
                        (commit_end, long) = (cut, token.map(|token| token.long));
                    }
                    if let Some(long) = long {
                        let (start, kind) = long.marker(found.iter().copied());
                        self.pending = Some(PendingWindowEmit::new(
                            start,
                            long.head,
                            found.into_iter().take_while(|f| f.start < start).collect(),
                            Some(kind),
                            self.buf.as_bytes()[..long.head].last().copied(),
                            AfterWindowEmit::EnterLongSkip { long },
                        ));
                        return Ok(true);
                    }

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
                            AfterWindowEmit::SkipLongTail { remaining: skip_beyond },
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
/// [`STREAM_SMALL_STRING_BYTES`] is read as [`super::Scope::apply_text`] reads it, but only as far as those characters
/// depend on it ([`Prefix`]), and a longer one in windows.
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
    if input.len() <= STREAM_SMALL_STRING_BYTES {
        // no character has more than four bytes, so this is enough unless what comes first is redacted or blank
        let mut prefix = Prefix::new(input, known, max_chars.saturating_mul(4));
        loop {
            let mut collector = PrefixCollector::new(max_chars, one_line);
            match prefix.read(|piece| collector.push_str(piece)) {
                Some(true) => return Ok(collector.out),
                Some(false) => {}
                None => break,
            }
        }
        let mut collector = PrefixCollector::new(max_chars, one_line);
        let found = find(input, &mut known.scratch());
        collector.push_str(apply(input, &found, known).as_deref().unwrap_or(input));
        return Ok(collector.out);
    }
    let mut collector = PrefixCollector::new(max_chars, one_line);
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
    use super::super::embedded::SCANNED;
    use super::super::rules::{SEARCHED, find_plain_spans, learn_text};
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
        // Put -----END PGP PRIVATE KEY BLOCK----- straddling 131_072 (in what is read ahead!).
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
            named("", &token([20, 24, 22]), "\n"),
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

    /// The stages are asked only where [`RuleSet::first_open`] finds something, so it may miss none of their matches.
    #[test]
    fn audit_42_one_search_covers_every_stage() {
        let stages = STD_RULES.open_stages();
        let covers = |text: &str| {
            let first = STD_RULES.first_open(text);
            let mut found = 0;
            for m in stages.iter().filter_map(|(_, stage)| stage.text.find(text)) {
                assert!(first.is_some_and(|first| first <= m.start()), "{first:?} is after {} in {text:?}", m.start());
                found += 1;
            }
            found
        };
        // on both sides of the bounds that a stage counts to
        for (_, stage) in stages {
            for more in ["", "a", "e", "ey", "eyJ", "\"", "\\"] {
                for len in (0..=9).chain(62..=66) {
                    covers(&["see ", &stage.like, more, &"a".repeat(len)].concat());
                }
            }
            assert!(covers(&["see ", &stage.like].concat()) > 0, "{} is not like itself", stage.like);
        }
        let parts = [
            "eyJ", "eyJabcdefgh", ".", "a", "abcdefg", "\u{17f}", "\u{212a}", " ", "\t", "\n", ":", "=", "\"", "\\\"", "://",
            "@", "token", "to\u{212a}en", "pa\u{17f}\u{17f}word", "key", "api key", "pin code", "Authorization", "Bearer ",
            "ba\u{17f}ic ", "密码", "PIN 码", "API 키", "为", "是", "：", "は", "“", "/",
        ];
        // xorshift: the same mixes on every run
        let mut state = 0x9E37_79B9_7F4A_7C15u64;
        let mut next = |n: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % n as u64) as usize
        };
        let mut open = 0;
        for _ in 0..4_000 {
            let text: String = (0..1 + next(8)).map(|_| parts[next(parts.len())]).collect();
            open += usize::from(covers(&text) > 0);
        }
        assert!(open > 1_000, "only {open} of the mixes leave a match open");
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

        // without its END line the lines after the key could be any part of it, up to the end of the string
        let open = format!("-----BEGIN {kind}-----\n{lines}{}\n{lines}", "!".repeat(64));
        let text = ["see ", &inside_strings(&open, 2), "\n", &plain_lines(9_000)].concat();
        let (out, _) = windowed(&text, &none, "a key that breaks off").unwrap();
        let expected = ["see ", &inside_strings("[REDACTED:PRIVATE_KEY]", 2), "\n", &plain_lines(9_000)].concat();
        assert!(out == expected);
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

    fn armor(edge: &str) -> String {
        ["-----", edge, " PRIVATE ", "KEY-----"].concat()
    }

    /// Fails with the place where the two part: the texts are too long to print.
    fn assert_same(out: &str, expected: &str, at: &str) {
        if out != expected {
            let same = out.bytes().zip(expected.bytes()).take_while(|(a, b)| a == b).count();
            let near = |s: &str| {
                let from = floor_char_boundary(s, same.saturating_sub(60));
                s[from..floor_char_boundary(s, same + 100)].to_owned()
            };
            panic!("{at}: from byte {same} on\n     {:?}\nnot  {:?}", near(out), near(expected));
        }
    }

    /// A private key with `body` between its first and its last line.
    fn key(body: &str) -> String {
        [&armor("BEGIN"), "\n", body, &armor("END")].concat()
    }

    /// Keys with an END line: of about 100 KB and in every shape that the lines can have, and short ones.
    fn ended_keys() -> Vec<(&'static str, String)> {
        let lines = |n: usize, seed: usize| make_b64_lines(n, 64, seed);
        let other = format!("{}\n", "!".repeat(64));
        let escaped = |breaks: &str| key(&lines(1_550, 5)).replace('\n', breaks);
        vec![
            ("one line", key(&make_b64_lines(1, 100_000, 3))),
            ("a longer line among others", key(&[lines(700, 1), make_b64_lines(1, 76, 9), lines(850, 2)].concat())),
            ("a line of other characters", key(&[lines(700, 1), other.clone(), lines(850, 2)].concat())),
            ("line breaks escaped once", escaped("\\n")),
            ("line breaks escaped twice", escaped("\\\\n")),
            ("line breaks escaped three times", escaped("\\\\\\\\n")),
            ("an armor header and a checksum", key(&["Version: 1\nComment: none\n\n", &lines(1_550, 4), "Ab1=\n=xYz9\n"].concat())),
            ("3 KiB with an uneven line", key(&[lines(20, 1), make_b64_lines(1, 76, 9), lines(25, 2)].concat())),
            ("3 KiB with a line of other characters", key(&[lines(20, 1), other, lines(25, 2)].concat())),
        ]
    }

    /// Where a text can start so that the part of a window that is committed, or the window itself, ends `at` bytes into
    /// it: at the first boundary, and at a later one. Which of the two it is alternates with `i`, to save time.
    fn some_starts(at: usize, i: usize) -> [usize; 2] {
        let step = WINDOW_BYTES - MIN_OVERLAP_BYTES;
        let (first, later) = if i.is_multiple_of(2) { (step, step + WINDOW_BYTES) } else { (WINDOW_BYTES, 2 * step) };
        [first.saturating_sub(at).max(1), later - at.min(later - 1)]
    }

    /// The places in `key` that a boundary is put at: in and after its header, in its lines and in its END line.
    fn key_cuts(key: &str) -> Vec<usize> {
        let header = armor("BEGIN").len();
        let after = [0, 1, 64, 4_095, 4_097, 30_000].map(|n| header + n);
        let mut cuts = vec![header / 2];
        cuts.extend(after.into_iter().filter(|&at| at < key.len()));
        cuts.push(key.len() - header / 2);
        cuts
    }

    /// Discovery, push and pull redact what the buffered path does. A value that is longer than a window is not learned,
    /// and nothing that is inside one is.
    fn assert_long_as_buffered(text: &str, known: &Known, at: &str) {
        let (expected, learned) = buffered(text, known);
        let (out, found) = windowed(text, known, at).unwrap_or_else(|e| panic!("{at}: {e}"));
        assert_same(&out, &expected, at);
        let short = |v: &&str| v.len() < WINDOW_BYTES / 2;
        assert!(values(&learned).into_iter().filter(short).all(|v| values(&found).contains(v)), "a value is missed: {at}");
        // in strings the text around them is read too, where the same value has its escapes
        let inside = |v: &&str| !learned.entries().iter().any(|(w, _)| w == v || w.len() < WINDOW_BYTES / 2 && v.contains("\\"));
        let more: Vec<_> = values(&found).into_iter().filter(inside).map(|v| v.len()).collect();
        assert!(more.is_empty(), "values of {more:?} bytes are learned: {at}");
    }

    #[test]
    fn audit_42_a_key_with_an_end_line_is_one_marker_wherever_a_window_ends() {
        let none = Known::new(&STD_RULES);
        for (case, key) in ended_keys() {
            for (i, cut) in key_cuts(&key).into_iter().enumerate() {
                for start in some_starts(cut, i) {
                    let text = [&plain_lines(start), &key, "\nclient_secret=", &mixed(), "\n", &plain_lines(9_000)].concat();
                    assert_long_as_buffered(&text, &none, &format!("{case}, cut {cut} bytes in, at {start}"));
                }
            }
        }
    }

    #[test]
    fn audit_42_a_key_with_an_end_line_in_strings_is_one_marker_wherever_a_window_ends() {
        let none = Known::new(&STD_RULES);
        for (n, (case, key)) in ended_keys().into_iter().enumerate() {
            for levels in 1..=3 {
                // every cut is made at one of the depths, and in one of the fields
                for (i, cut) in key_cuts(&key).into_iter().enumerate().filter(|(i, _)| (i + n + levels) % 3 == 0) {
                    let name = ["note", "private_key"][(i / 3 + levels) % 2];
                    let object = serde_json::json!({ name: format!("{key}\nthen"), "next": format!("client_secret={}", mixed()) });
                    let text = inside_strings(&object.to_string(), levels - 1);
                    let header = text.find(&armor("BEGIN")).unwrap();
                    let start = some_starts(header + cut, i)[(n + i) % 2];
                    let text = [&plain_lines(start), &text, "\n", &plain_lines(9_000)].concat();
                    let at = format!("{case} in {name:?}, {levels} strings deep, cut {cut} bytes in, at {start}");
                    assert_long_as_buffered(&text, &none, &at);
                }
            }
        }
    }

    #[test]
    fn audit_42_an_end_line_is_found_wherever_a_chunk_ends() {
        let none = Known::new(&STD_RULES);
        // what is read ahead comes in chunks, and each of these ends in another place of the END line
        for more in 0..armor("END").len() + 4 {
            let body = format!("{}{}\n", make_b64_lines(1_100, 64, 5), "Ab1+".repeat(20).split_at(more).0);
            let text = [&plain_lines(20_000), &key(&body), " tail\n", &plain_lines(9_000)].concat();
            assert_long_as_buffered(&text, &none, &format!("{more} bytes more"));
            let note = inside_strings(&key(&body), 2);
            let text = [&plain_lines(20_000), &note, "\n", &plain_lines(9_000)].concat();
            assert_long_as_buffered(&text, &none, &format!("{more} bytes more in strings"));
        }
    }

    #[test]
    fn audit_42_an_end_line_counts_up_to_256_kib_after_the_header() {
        const FAR: usize = super::super::STREAM_SMALL_STRING_BYTES;
        let none = Known::new(&STD_RULES);
        let text = |len: usize| {
            let body = format!("\n{}\n", "MIIE some words, ".repeat(len / 17 + 1));
            let body = format!("{}\n", &body[..len - 1]);
            [&armor("BEGIN"), &body, &armor("END"), "\nclient_secret=", &mixed(), "\n"].concat()
        };
        for before in [1, 40_000, WINDOW_BYTES - 10] {
            for len in [FAR - 1, FAR] {
                let whole = [plain_lines(before), text(len), plain_lines(9_000)].concat();
                assert_long_as_buffered(&whole, &none, &format!("{len} bytes, {before} before"));
                let object = serde_json::json!({ "note": text(len), "ok": 1 }).to_string();
                let whole = [&plain_lines(before), &object, "\n", &plain_lines(9_000)].concat();
                assert_long_as_buffered(&whole, &none, &format!("{len} bytes in a string, {before} before"));
            }
            // Further away it is no key's end: the header has no key lines after it, and in a string its rest goes.
            let far = text(FAR + 1);
            let whole = [plain_lines(before), far.clone(), plain_lines(9_000)].concat();
            let (out, _) = windowed(&whole, &none, "an END line too far away").unwrap();
            assert!(out == whole.replace(&mixed(), "[REDACTED:SECRET]"), "{before} before");
            let object = |note: &str| serde_json::json!({ "note": note, "ok": 1 }).to_string();
            let whole = [&plain_lines(before), &object(&far), "\n", &plain_lines(9_000)].concat();
            let (out, _) = windowed(&whole, &none, "an END line too far away in a string").unwrap();
            let expected = [&plain_lines(before), &object("[REDACTED:PRIVATE_KEY]"), "\n", &plain_lines(9_000)].concat();
            assert!(out == expected, "in a string, {before} before");
        }
    }

    #[test]
    fn audit_42_an_end_line_belongs_to_the_first_header_before_it() {
        let none = Known::new(&STD_RULES);
        let (short, long) = (make_b64_lines(30, 64, 1), make_b64_lines(1_550, 64, 2));
        let begin = armor("BEGIN");
        for (case, text) in [
            ("a second header before the END line", key(&[&short, "\n", &begin, "\n", &long].concat())),
            ("a second header far from the first", key(&[&long, "\n", &begin, "\n", &short].concat())),
            ("two long keys", [&key(&long), "\n", &key(&long)].concat()),
            ("two long keys with nothing between", [key(&long), key(&long)].concat()),
            ("a long key and two short ones", [&key(&long), " and ", &key(&short), "\n", &key(&short)].concat()),
            ("an END line and a key", [&armor("END"), "\n", &key(&long)].concat()),
            ("a header with the END line right after it", [&begin, &armor("END"), "\n", &long, &armor("END")].concat()),
        ] {
            for start in [1, 61_430, WINDOW_BYTES - 20] {
                for levels in 0..3 {
                    let text = inside_strings(&format!("{text}\nclient_secret={}\n", mixed()), levels);
                    let text = [&plain_lines(start), &text, "\n", &plain_lines(9_000)].concat();
                    assert_long_as_buffered(&text, &none, &format!("{case}, {levels} strings deep, at {start}"));
                }
            }
        }
    }

    #[test]
    fn audit_42_an_end_line_of_another_string_ends_no_key_that_is_read_by_itself() {
        let none = Known::new(&STD_RULES);
        let open = [&armor("BEGIN"), "\n", &make_b64_lines(1_550, 64, 2)].concat();
        let end = format!("it says {} there", armor("END"));
        for start in [1, 40_000, WINDOW_BYTES - 30] {
            // the object with the header ends before the END line, so its string is one
            for levels in 0..2 {
                let object = |note: &str| inside_strings(&serde_json::json!({ "note": note, "n": 1 }).to_string(), levels);
                let text = |note: &str| [&plain_lines(start), &object(note), "\n", &object(&end), "\n", &plain_lines(9_000)].concat();
                let (out, _) = windowed(&text(&open), &none, "another document").unwrap();
                assert_same(&out, &text("[REDACTED:PRIVATE_KEY]"), &format!("{levels} strings deep, at {start}"));
            }
            // a string that is read by itself between the two
            let text = [&plain_lines(start), &open, "{\"note\":\"x\"}\n", &end, "\n", &plain_lines(9_000)].concat();
            assert_long_as_buffered(&text, &none, &format!("a document in between, at {start}"));
        }
    }

    /// Whether an object is one is known at its end. Where the END line comes first, its string may turn out to be plain
    /// text, and a key that goes on through it: all of that is redacted, though the buffered path keeps some of it.
    #[test]
    fn audit_42_what_a_window_cannot_know_about_a_key_is_redacted() {
        let none = Known::new(&STD_RULES);
        let open = [&armor("BEGIN"), "\n", &make_b64_lines(1_550, 64, 2)].concat();
        let end = format!("it says {} there", armor("END"));
        let words = plain_lines(80_000).replace('\n', " ");
        for start in [1, 40_000, WINDOW_BYTES - 30] {
            for (case, text, kept) in [
                ("an END line in another field", serde_json::json!({ "note": open, "next": end, "n": 1 }).to_string(), "it says"),
                ("text after a key without an end", serde_json::json!({ "note": format!("{open}\n!!\n{words}") }).to_string(), "plain words"),
            ] {
                let text = [&plain_lines(start), &text, " end\n", &plain_lines(20).replace("plain", "other")].concat();
                let expected = buffered(&text, &none).0;
                assert!(expected[start..].contains(kept), "the buffered path keeps {case}");
                let (out, _) = windowed(&text, &none, case).unwrap();
                assert!(redacts_at_least(&out, &expected), "{case} leaves more, at {start}");
                assert!(!out[start..].contains(kept), "{case} is kept, at {start}");
                assert_eq!(out.matches("[REDACTED").count(), 1, "{case}, at {start}");
            }
            // what comes right after a header tells that it is only named
            let text = serde_json::json!({ "note": format!("{} is how one starts. {words}", armor("BEGIN")) }).to_string();
            let text = [&plain_lines(start), &text, " end\n", &plain_lines(20)].concat();
            assert_reads_as_buffered(&text, &none, &format!("a header that is only named, at {start}"));
            // the object is none, and what the buffered path reads as one key has no string in it
            let text = format!("{{\"note\":{},\"next\":\"{end}\",}}", serde_json::to_string(&open).unwrap());
            let text = [&plain_lines(start), &text, "\n", &plain_lines(9_000)].concat();
            let (out, _) = windowed(&text, &none, "no object").unwrap();
            assert!(out == buffered(&text, &none).0, "at {start}");
        }
    }

    #[test]
    fn audit_42_a_key_without_an_end_line_ends_with_its_lines() {
        let none = Known::new(&STD_RULES);
        let begin = armor("BEGIN");
        let (lines, line) = (make_b64_lines(1_550, 64, 2), |n: usize| make_b64_lines(1, n, 3));
        for (case, text) in [
            ("lines", format!("{begin}\n{lines}and then words\n")),
            ("lines and a short one", format!("{begin}\n{lines}Ab1=\nand then words\n")),
            ("lines and a word", format!("{begin}\n{lines}Done\nand then words\n")),
            ("lines and a longer one", format!("{begin}\n{lines}{}{lines}", line(76))),
            ("lines and other characters", format!("{begin}\n{lines}{}\n{lines}", "!".repeat(64))),
            ("lines and a checksum", format!("{begin}\nVersion: 1\n\n{lines}Ab1=\n=xYz9\nand then words\n")),
            ("escaped line breaks", format!("{begin}\\n{} and then words\n", lines.replace('\n', "\\n"))),
            ("one line", format!("{begin}\n{}and then words\n", line(100_000))),
            ("one line that a quote ends", format!("{begin}\n{}' and then words\n", line(100_000).trim_end())),
            ("one line that is none", format!("{begin}\n{}! and then words\n", line(100_000).trim_end())),
            ("long lines", format!("{begin}\n{}{}{}and then words\n", line(100_000), line(100_000), line(70_000))),
            ("a long line and a longer one", format!("{begin}\n{}{}and then words\n", line(100_000), line(100_001))),
            ("a long line and an image", format!("{begin}\n{} data:image/png;base64,QUJD and words\n", line(100_000).trim_end())),
            ("many blanks before the lines", format!("{begin}{}\n{}\n{lines}words\n", " ".repeat(70_000), " ".repeat(70_000))),
            ("many blanks after a line", format!("{begin}\n{}{}\n{}words\n", line(64).trim_end(), "\t".repeat(70_000), line(64))),
            ("words", format!("{begin} is how one starts, and this is how it goes on\n")),
        ] {
            for (i, more) in [0, 1, 64, 4_097, 30_000].into_iter().enumerate() {
                let start = some_starts(begin.len() + more, i)[i / 2 % 2];
                let text = [&plain_lines(start), &text, "client_secret=", &mixed(), "\n", &plain_lines(9_000)].concat();
                assert_long_as_buffered(&text, &none, &format!("{case}, cut {more} bytes after the header, at {start}"));
            }
        }
        // through the end of the text
        for end in ["", "\n", "Ab", "\\", "-----EN"] {
            let text = [&plain_lines(40_000), &begin, "\n", &lines, end].concat();
            assert_long_as_buffered(&text, &none, &format!("{end:?} at the end"));
        }
    }

    #[test]
    fn audit_42_a_key_without_an_end_line_takes_the_rest_of_its_string() {
        let none = Known::new(&STD_RULES);
        let (begin, lines) = (armor("BEGIN"), make_b64_lines(1_550, 64, 2));
        for (case, key) in [
            ("lines", format!("{begin}\n{lines}")),
            ("one line", format!("{begin}\n{}", make_b64_lines(1, 100_000, 2))),
            ("lines that break off", format!("{begin}\n{lines}!!\n{lines}")),
            ("line breaks escaped twice", format!("{begin}\n{lines}").replace('\n', "\\\\n")),
            ("lines for longer than 256 KiB", format!("{begin}\n{}", make_b64_lines(4_200, 64, 2))),
        ] {
            for levels in 1..=3 {
                let object = |note: &str, secret: &str| {
                    let object = serde_json::json!({ "note": note, "next": format!("client_secret={secret}"), "password": secret });
                    inside_strings(&object.to_string(), levels - 1)
                };
                for start in [1, 40_000, WINDOW_BYTES - 60, 2 * WINDOW_BYTES] {
                    let text = |object: String| [&plain_lines(start), &object, "\n", &plain_lines(9_000)].concat();
                    let at = format!("{case}, {levels} strings deep, at {start}");
                    let (out, learned) = windowed(&text(object(&format!("see {key}"), &mixed())), &none, &at)
                        .unwrap_or_else(|e| panic!("{at}: {e}"));
                    let expected = text(object("see [REDACTED:PRIVATE_KEY]", &mixed()))
                        .replace(&format!("client_secret={}", mixed()), "client_secret=[REDACTED:SECRET]")
                        .replace(&mixed(), REDACTED);
                    assert_same(&out, &expected, &at);
                    assert_eq!(values(&learned).into_iter().collect::<Vec<_>>(), [mixed()], "{at}");
                }
            }
        }
    }

    /// A JSON Web Token whose parts have this many characters, put together from ones that make no secret's name.
    fn token(parts: [usize; 3]) -> String {
        let chars = |n: usize| ["q7Rt", "Zk29", "_Lm4", "x-Vb"].concat().chars().cycle().take(n).collect::<String>();
        let start = ["ey", "J"].concat();
        [&start, &chars(parts[0] - 3), ".", &start, &chars(parts[1] - 3), ".", &chars(parts[2])].concat()
    }

    #[test]
    fn audit_42_a_token_longer_than_the_overlap_is_redacted_wherever_a_window_ends() {
        let none = Known::new(&STD_RULES);
        for parts in [[6_144, 40, 43], [40, 6_144, 43]] {
            let token = token(parts);
            assert_eq!(buffered(&token, &none).0, "[REDACTED:TOKEN]");
            for boundary in [WINDOW_BYTES - MIN_OVERLAP_BYTES, WINDOW_BYTES] {
                sweep_text(&format!("see {token}, and"), boundary, 64, &none);
            }
            // each stage of a token has places of its own, at the dots
            let dots: Vec<usize> = token.match_indices('.').map(|(at, _)| at).collect();
            for cut in dots.iter().flat_map(|dot| dot - 1..dot + 13) {
                let text = [&plain_lines(WINDOW_BYTES - cut), &token, " end\n", &plain_lines(9_000)].concat();
                assert_long_as_buffered(&text, &none, &format!("{parts:?}, {cut} bytes in the window"));
            }
        }
        let token = token([6_144, 6_144, 342]);
        for levels in 1..=3 {
            let text = inside_strings(&format!("Authorization: Bearer {token}\nthen"), levels);
            sweep_text(&text, WINDOW_BYTES - MIN_OVERLAP_BYTES, 977, &none);
        }
    }

    #[test]
    fn audit_42_a_token_longer_than_a_window_is_one_marker() {
        let none = Known::new(&STD_RULES);
        let sizes = [[70_000, 40, 43], [40, 70_000, 43], [40, 300, 70_000], [70_000, 70_000, 342], [65_500, 40, 43]];
        let starts = [1, 40_000, 61_400, WINDOW_BYTES - 40, WINDOW_BYTES - 3];
        for (i, (before, after)) in [
            ("see ", " there"),
            ("", ""),
            ("Authorization: Bearer ", ""),
            ("Authorization: Bearer ", ", then"),
            ("client_secret=", ""),
            ("client_secret = '", "', then"),
            ("https://svc:", "@db.internal/app"),
            ("https://svc:", "/app and"),
            ("see ", ".word there"),
            ("client_secret=", "/more there"),
            ("密钥为 ", " there"),
        ]
        .into_iter()
        .enumerate()
        {
            // not all together, which takes minutes: each with some sizes, depths and places
            for j in 0..3 {
                let (parts, start, levels) = (sizes[(i + 2 * j) % 5], starts[(i + j) % 5], (i + j) % 4);
                let text = inside_strings(&format!("{before}{}{after}\nclient_secret={}\n", token(parts), mixed()), levels);
                let text = [&plain_lines(start), &text, "\n", &plain_lines(9_000)].concat();
                let at = format!("{parts:?} after {before:?} and before {after:?}, {levels} strings deep, at {start}");
                assert_eq!(buffered(&text, &none).0.matches("[REDACTED").count(), 2, "{at}");
                assert_long_as_buffered(&text, &none, &at);
            }
        }
        for (i, parts) in sizes.into_iter().enumerate() {
            let token = token(parts);
            let object = serde_json::json!({ "access_token": token, "note": token, "n": format!("client_secret={}", mixed()) });
            let text = [&plain_lines(40_000), &inside_strings(&object.to_string(), i % 3), "\n", &plain_lines(9_000)].concat();
            assert_long_as_buffered(&text, &none, &format!("{parts:?} in fields, {} strings deep", i % 3));
        }
    }

    #[test]
    fn audit_42_what_only_starts_like_a_token_passes_unchanged() {
        let none = Known::new(&STD_RULES);
        let start = ["ey", "J"].concat();
        let long = &token([70_000, 40, 43])[..70_000];
        for (case, text) in [
            ("one part", format!("{long} end")),
            ("one part and a dot", format!("{long}. end")),
            ("a second part that is none", format!("{long}.{}. end", &long[3..])),
            ("a second part of a few letters", format!("{long}.{start}abc.{} end", &long[3..200])),
            ("no third part", format!("{long}.{long} end")),
            ("a short third part", format!("{long}.{long}.abc12 end")),
            ("a token inside a word", format!("x{}", token([70_000, 70_000, 43]))),
            ("another case", token([70_000, 70_000, 43]).replacen(&start, &start.to_uppercase(), 1).replace(&format!(".{start}"), ".")),
        ] {
            for start in [1, 40_000, WINDOW_BYTES - 10] {
                for levels in 0..3 {
                    let text = [&plain_lines(start), &inside_strings(&format!(" {text}\n"), levels), "\n", &plain_lines(9_000)].concat();
                    assert!(buffered(&text, &none).0 == text, "{case}");
                    assert_long_as_buffered(&text, &none, &format!("{case}, {levels} strings deep, at {start}"));
                }
            }
        }
    }

    #[test]
    fn audit_42_what_a_long_token_names_is_redacted_too() {
        let none = Known::new(&STD_RULES);
        let secret = ["a7", "b2c"].concat();
        let named = token([70_000, 70_000, 43]);
        // a secret's name in the last part, or in one that no window has together with the token's end
        let far = [&named[..66_000], "Token", &named[66_000..]].concat();
        let near = [&named, "Token"].concat();
        for (case, text) in [
            ("a URL's user", format!("https://{named}:{secret}@db.internal/app there")),
            ("a field", format!("{near}: {} there", mixed())),
            ("a field with a long name", format!("{far} = {} there", mixed())),
            ("a scheme", format!("{named}://svc:{secret}@db.internal/app there")),
        ] {
            for start in [1, 40_000] {
                let text = [&plain_lines(start), &text, "\n", &plain_lines(9_000)].concat();
                let expected = buffered(&text, &none).0;
                assert!(!expected.contains(&secret) && !expected.contains(&mixed()), "{case}");
                let (out, _) = windowed(&text, &none, case).unwrap();
                assert!(redacts_at_least(&out, &expected), "{case} leaves more, at {start}");
                assert!(out.contains(" there\n"), "{case}, at {start}");
            }
        }
        // the name and the value too far from each other to see both
        let text = [&near, &" ".repeat(9_000), "= ", &mixed(), "\n", &plain_lines(80_000)].concat();
        let (pushed, out) = push_scrub(&text, &none);
        assert!(matches!(pushed, Err(StoreError::ScopeLimitExceeded(_))) && !out.contains(&mixed()));
    }

    /// `text` over 256 KiB as push, pull and prefix write it, after discovery of the same text when they are to `learn`.
    fn through_scope(text: &str, learn: bool, at: &str) -> Vec<(&'static str, String)> {
        use super::super::Scope;
        assert!(text.len() > super::super::STREAM_SMALL_STRING_BYTES, "{at}: the text is read whole");
        let mut scope = Scope::with_rules(&STD_RULES);
        if learn {
            scope.discover_text(text).unwrap_or_else(|e| panic!("discovery, {at}: {e}"));
        }
        let pushed = scope.apply_text(text).unwrap_or_else(|e| panic!("push, {at}: {e}")).into_owned();
        let mut cursor = scope.new_plain_text_escape_cursor(true).unwrap();
        let mut pulled = Vec::new();
        while let Some(chunk) = cursor.next_chunk(text, &scope, 10_007).unwrap_or_else(|e| panic!("pull, {at}: {e}")) {
            pulled.extend_from_slice(&chunk);
        }
        let prefix = scope.scrub_text_windowed_prefix(text, usize::MAX, None, false);
        vec![
            ("push", pushed),
            ("pull", serde_json::from_slice(&pulled).unwrap()),
            ("prefix", prefix.unwrap_or_else(|e| panic!("prefix, {at}: {e}"))),
        ]
    }

    /// What a header and the next END line have between them is replaced as a whole, but may be prose: a value that is
    /// named there is known in the rest of the text.
    #[test]
    fn audit_42_values_between_a_named_header_and_an_end_line_are_learned() {
        let (begin, end) = (armor("BEGIN"), armor("END"));
        let bare = |place: &str| format!("bare {place} {} here\n", mixed());
        // the field `gap` bytes after the header, at places that put the header, the field and the END line at a boundary
        let step = WINDOW_BYTES - MIN_OVERLAP_BYTES;
        let shapes = [(1, 100_000), (step - 20, 100_000), (WINDOW_BYTES - 20, 100_000), (3_000, step - 3_050), (3_000, 2 * step - 3_060)];
        for (start, gap) in shapes.into_iter().chain([(130_000, 200_000), (40_000, 40_000), (1, 2_000)]) {
            let range = [&begin, " as the manual says.\n", &plain_lines(gap), "client_secret=", &mixed(), "\n", &plain_lines(500), &end];
            let text = |range: &str, bare: [&str; 2]| {
                [&plain_lines(start), bare[0], "The file starts with ", range, "\n", &plain_lines(3_000), bare[1], &plain_lines(260_000)].concat()
            };
            let (before, after) = (bare("before"), bare("after"));
            let gone = |bare: &str| bare.replace(&mixed(), "[REDACTED:SECRET]");
            let expected = text("[REDACTED:PRIVATE_KEY]", [&gone(&before), &gone(&after)]);
            let at = format!("a field {gap} bytes after a header, at {start}");
            for (path, out) in through_scope(&text(&range.concat(), [&before, &after]), true, &at) {
                assert_same(&out, &expected, &format!("{path}, {at}"));
            }
        }
    }

    /// No line of a key's body is a known value, nor is any value with one in it but the whole key, wherever the key is.
    #[test]
    fn audit_42_no_line_of_a_key_body_is_learned() {
        let (begin, end) = (armor("BEGIN"), armor("END"));
        // a line that a rule takes for a credential, as any line of a key may happen to be
        let access = ["AK", "IA", &"Q7R2".repeat(4), "\n"].concat();
        let body = |n: usize| [&make_b64_lines(n, 64, 5), &access, &make_b64_lines(n, 64, 9), "Ab1=\n"].concat();
        let named = format!("{begin} is how one starts.\n{}client_secret={}\n", plain_lines(70_000), mixed());
        for (case, before) in [("a key", String::new()), ("a key after a header that is only named", named)] {
            for lines in [5, 700] {
                for levels in 0..=2 {
                    for start in [1, WINDOW_BYTES - 90, 100_000] {
                        let body = body(lines);
                        let text = inside_strings(&format!("{before}{begin}\n{body}{end}\nthen"), levels);
                        let text = [&plain_lines(start), &text, "\n", &plain_lines(200_000)].concat();
                        let at = format!("{case} of {lines} lines, {levels} strings deep, at {start}");
                        let (out, learned) = windowed(&text, &Known::new(&STD_RULES), &at).unwrap_or_else(|e| panic!("{at}: {e}"));
                        let piece = |v: &str| body.lines().any(|line| v.contains(line) && v != key_of(&begin, &body, &end));
                        let pieces = learned.entries().iter().filter(|(v, _)| piece(&v.replace("\\\\n", "\n").replace("\\n", "\n")));
                        assert_eq!(pieces.count(), 0, "{at}");
                        assert_eq!(values(&learned).contains(mixed().as_str()), !before.is_empty(), "{at}");
                        assert!(body.lines().filter(|line| line.len() > 10).all(|line| !out.contains(line)), "{at}");
                    }
                }
            }
        }
    }

    fn key_of(begin: &str, body: &str, end: &str) -> String {
        [begin, "\n", body, end].concat()
    }

    /// A key is one however a text lays its lines out: quoted, commented, numbered, in a diff, or all in one line. There is
    /// nothing but the key to learn here.
    #[test]
    fn audit_42_no_piece_of_a_key_is_learned_however_its_lines_are_laid_out() {
        // what a rule takes for a credential, as a line of a key or as a part of one
        let access = ["AK", "IA", &"Q7R2".repeat(4)].concat();
        let mut wrong = Vec::new();
        for (layout, before, after, end) in [
            ("as it is", "", "", "\n"),
            ("indented", "    ", "", "\n"),
            ("quoted", "> ", "", "\n"),
            ("commented", "# ", "", "\n"),
            ("numbered", "12: ", "", "\n"),
            ("removed in a diff", "-", "", "\n"),
            ("continued", "", " \\", "\n"),
            ("in one line", "", "", " "),
        ] {
            // a key that a window has as a whole, and a longer one
            for lines in [5, 700] {
                for line in [access.clone(), format!("Zk29/{access}+q7Rt")] {
                    let body = [&make_b64_lines(lines, 64, 5), &line, "\n", &make_b64_lines(lines, 64, 9)].concat();
                    let laid_out: Vec<_> = key(&body).lines().map(|line| [before, line, after].concat()).collect();
                    let text = [&plain_lines(40_000), &laid_out.join(end), "\n", &plain_lines(230_000)].concat();
                    let at = format!("{layout}, {} lines, {} characters in the one", 2 * lines + 1, line.len());
                    let (out, learned) = windowed(&text, &Known::new(&STD_RULES), &at).unwrap_or_else(|e| panic!("{at}: {e}"));
                    assert!(!out.contains(&access), "{at}: the key is written");
                    let pieces = learned.entries().iter().filter(|(_, kind)| *kind != "PRIVATE_KEY").count();
                    if pieces > 0 {
                        wrong.push(at);
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "a piece of the key is learned in {}:\n{}", wrong.len(), wrong.join("\n"));
    }

    /// Whatever tells that a value between a header and an END line is one, it is known in the rest of the text.
    #[test]
    fn audit_42_values_of_every_kind_after_a_named_header_are_learned() {
        let (begin, end) = (armor("BEGIN"), armor("END"));
        let value = mixed();
        for (i, (case, named, value)) in [
            ("a field", format!("client_secret={value}"), value.clone()),
            ("a URL", format!("https://svc:{value}@db.internal/app"), value.clone()),
            ("a header of a request", format!("Authorization: Bearer {value}xY12"), format!("{value}xY12")),
            ("a name in Chinese", format!("\u{5bc6}\u{7801}\u{ff1a}{value}"), value.clone()),
            ("a secret field of an object", serde_json::json!({ "password": phrase(), "n": 1 }).to_string(), phrase()),
        ]
        .into_iter()
        .enumerate()
        {
            for levels in 0..=2 {
                let gap = [70_000, 100_000, 200_000][(i + levels) % 3];
                let start = [1, 40_000, WINDOW_BYTES - 40][(i + 2 * levels) % 3];
                // key lines on both sides, which are none of it
                let lines = make_b64_lines(20, 64, 3);
                let range = ["It starts with ", &begin, " there.\n", &plain_lines(gap), &lines, &named, "\n", &lines, &end].concat();
                let bare = format!("bare {value} here\n");
                let text = [&plain_lines(start), &bare, &inside_strings(&range, levels), "\n", &bare, &plain_lines(200_000)].concat();
                let at = format!("{case} {gap} bytes after the header, {levels} strings deep, at {start}");
                for (path, out) in through_scope(&text, true, &at) {
                    assert!(!out.contains(&value), "{path}, {at}: the value is written");
                    assert!(out.starts_with(&plain_lines(start)) && out.ends_with(&plain_lines(200_000)), "{path}, {at}");
                }
            }
        }
    }

    /// A record in the string of another that is cut off is no JSON, so no window can tell what its string would say. With
    /// the cut about a window after its header a key there has always been redacted.
    #[test]
    fn audit_42_a_key_in_a_record_that_breaks_off_is_still_redacted() {
        let begin = armor("BEGIN");
        let lines = make_b64_lines(25, 64, 3);
        let mut wrong = Vec::new();
        for levels in 2..=3 {
            for (start, after) in [(7_600, 58_000), (7_600, 64_000), (20_000, 50_000), (20_000, 62_000), (130_000, 60_000), (130_000, 64_000)] {
                let record = inside_strings(&format!("{begin}\n{lines}{}", "and then words ".repeat(after / 15 + 300)), levels);
                let record = &record[..record.find(&begin).unwrap() + after];
                let text = [&plain_lines(start), record, "\n", &plain_lines(230_000)].concat();
                let at = format!("{levels} strings deep, at {start}, cut {after} bytes after the header");
                for (path, out) in through_scope(&text, false, &at) {
                    let left = lines.lines().filter(|line| out.contains(line)).count();
                    if left > 0 {
                        wrong.push(format!("{path}, {at}: {left} of 25 lines of the key are written"));
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{} outputs have lines of the key:\n{}", wrong.len(), wrong.join("\n"));
    }

    /// Where the windows end does not matter for that: a record is read as far as it goes, whether the text goes on after it
    /// or only the string that it is in.
    #[test]
    fn audit_42_a_record_that_breaks_off_is_redacted_wherever_that_is() {
        let begin = armor("BEGIN");
        let lines = make_b64_lines(25, 64, 3);
        let mut wrong = Vec::new();
        for (i, after) in [3_000, 9_000, 30_000, 61_000, 90_000, 140_000].into_iter().enumerate() {
            for levels in 2..=3 {
                let words = "and then words ".repeat(after / 15 + 300);
                let object = serde_json::json!({ "password": phrase(), "note": format!("{begin}\n{lines}{words}") }).to_string();
                let broken = |levels: usize| {
                    let record = inside_strings(&object, levels - 1);
                    record[..record.find(&begin).unwrap() + after].to_owned()
                };
                // with the text around it, and in a string that ends as it should
                for (case, record, field) in [("in the text", broken(levels), true), ("in a string", inside_strings(&broken(levels - 1), 1), false)] {
                    for start in [1, 40_000, WINDOW_BYTES - 700].into_iter().skip((i + levels) % 2).step_by(2) {
                        let text = [&plain_lines(start), &record, "\n", &plain_lines(270_000)].concat();
                        let at = format!("cut {after} bytes after the header, {case}, {levels} strings deep, at {start}");
                        for (path, out) in through_scope(&text, false, &at) {
                            if lines.lines().any(|line| out.contains(line)) || field && out.contains(&phrase()) {
                                wrong.push(format!("{path}, {at}"));
                            }
                            assert!(out.starts_with(&plain_lines(start)) && out.ends_with(&plain_lines(270_000)), "{path}, {at}");
                        }
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{} outputs have some of the record:\n{}", wrong.len(), wrong.join("\n"));
    }

    /// The lines of a key may each come after the same words, as a tool writes them. With other words around it, a credential
    /// is one of its own, also between two of them.
    #[test]
    fn audit_42_a_credential_in_a_range_is_learned_unless_it_is_laid_out_like_the_key() {
        let access = ["AK", "IA", &"Q7R2".repeat(4)].concat();
        let other = ["AK", "IA", &"T5W8".repeat(4)].concat();
        type Layout = fn(usize, &str) -> String;
        let layouts: [(&str, Layout); 4] = [
            ("a search", |n, line| format!("certs/key.pem:{n}:{line}\n")),
            ("a log", |n, line| format!("2026-01-02T03:{:02}:{:02}Z app INFO {line}\n", n / 60 % 60, n % 60)),
            ("a table", |n, line| format!("\u{2502} {n:>4} \u{2502} {line} \u{2502}\n")),
            ("code", |_, line| format!("    b\"{line}\",\n")),
        ];
        for (layout, laid_out) in layouts {
            for lines in [5, 700] {
                let body = [&make_b64_lines(lines, 64, 5), &access, "\n", &make_b64_lines(lines, 64, 9)].concat();
                let named = format!("use {other} for it\n");
                for (with, values) in [("", vec![]), (named.as_str(), vec![(other.clone(), "API_KEY")])] {
                    let mut key: Vec<_> = key(&body).lines().enumerate().map(|(n, line)| laid_out(n + 1, line)).collect();
                    key.insert(lines + 4, with.to_owned());
                    let text = [&plain_lines(40_000), &key.concat(), "\n", &plain_lines(230_000)].concat();
                    let at = format!("{layout}, {lines} lines before the one, {} values", values.len());
                    let (out, learned) = windowed(&text, &Known::new(&STD_RULES), &at).unwrap_or_else(|e| panic!("{at}: {e}"));
                    assert!(!out.contains(&access) && !out.contains(&other), "{at}: the key is written");
                    let learned: Vec<_> = learned.entries().iter().filter(|(_, kind)| *kind != "PRIVATE_KEY").cloned().collect();
                    assert!(learned == values, "{at}: {} values are learned", learned.len());
                }
            }
        }
    }

    /// What comes after a header that is only named may look like a line break, a quote or a word of a key.
    #[test]
    fn audit_42_a_named_header_keeps_the_rest_of_its_string_at_any_depth() {
        let begin = armor("BEGIN");
        let words = plain_lines(80_000);
        for (i, after) in [
            "`\n", "\" is it. ", "\n```\nwords ", "\nC:\\new\\path ", "\\n is how a break is written. ", "\ninternationalisation is a word\n",
            "\nProc-Type: 4,ENCRYPTED\n\nwords here now\n", "\r\nand more.\r\n",
        ]
        .into_iter()
        .enumerate()
        {
            for levels in [1 + i % 2, 3 + i % 2] {
                let object = inside_strings(&format!("It starts with {begin}{after}{words}"), levels);
                let past = object.find(&begin).unwrap() + begin.len();
                // the end of a window right after the header, in what comes then, and later
                let start = WINDOW_BYTES - past - [0, 1, 3, 20][(i + levels) % 4];
                let text = [&plain_lines(start), &object, "\n", &plain_lines(200_000)].concat();
                let at = format!("{after:?}, {levels} strings deep, at {start}");
                assert!(buffered(&text, &Known::new(&STD_RULES)).0 == text, "the buffered path redacts something: {at}");
                for (path, out) in through_scope(&text, true, &at) {
                    assert_same(&out, &text, &format!("{path}, {at}"));
                }
            }
        }
    }

    /// A header with no key lines after it only names a key, also in a string that no window has as a whole.
    #[test]
    fn audit_42_a_string_that_only_names_a_header_keeps_its_rest() {
        let begin = armor("BEGIN");
        let words = plain_lines(80_000);
        for (i, (case, note)) in [
            ("a sentence", format!("The file starts with {begin} as the manual says. {}", words.replace('\n', " "))),
            ("a sentence, then lines", format!("The file starts with {begin} as the manual says.\n{words}")),
            ("the header on a line", format!("{begin}\nis the first line.\n{words}")),
            ("lines like those of an encrypted key", format!("{begin}\nProc-Type: 4,ENCRYPTED\nDEK-Info: none\n\nand so on.\n{words}")),
            ("many headers", format!("{begin} or {begin}\n\n{begin} {words}{begin}\n")),
            ("more than 256 KiB of words", format!("It is {begin} {}", plain_lines(300_000))),
        ]
        .into_iter()
        .enumerate()
        {
            for levels in 1..=2 {
                let object = |note: &str| {
                    let field = format!("client_secret={}", mixed());
                    inside_strings(&serde_json::json!({ "note": note, "next": field }).to_string(), levels - 1)
                };
                let header = object(&note).find(&begin).unwrap();
                let places = [header + 1, 40_000, WINDOW_BYTES - MIN_OVERLAP_BYTES, WINDOW_BYTES - 40, WINDOW_BYTES, WINDOW_BYTES + 20];
                for at in places.into_iter().skip((i + levels) % 2).step_by(2) {
                    let start = at - header;
                    let text = [&plain_lines(start), &object(&note), "\n", &plain_lines(200_000)].concat();
                    let expected = text.replace(&mixed(), "[REDACTED:SECRET]");
                    assert!(buffered(&text, &Known::new(&STD_RULES)).0 == expected, "{case}");
                    let at = format!("{case}, {levels} strings deep, the header at {at}");
                    for (path, out) in through_scope(&text, true, &at) {
                        assert_same(&out, &expected, &format!("{path}, {at}"));
                    }
                }
            }
        }
        // a string that is just under 256 KiB, and longer than that with its escapes
        let note = format!("The file starts with {begin} as the manual says.\n{}", plain_lines(260_000));
        let line = serde_json::json!({ "note": note, "n": 1 }).to_string();
        assert!(note.len() < super::super::STREAM_SMALL_STRING_BYTES && line.len() > super::super::STREAM_SMALL_STRING_BYTES);
        let scope = super::super::Scope::with_rules(&STD_RULES);
        assert_same(&scope.scrub_line_with_hook(&line, &super::super::NoopHook).unwrap(), &line, "a JSON line");
    }

    /// With the first line of a key after it, a header starts one, and what comes after its lines goes too.
    #[test]
    fn audit_42_a_key_without_an_end_line_goes_to_the_end_of_its_string_wherever_its_header_is() {
        let begin = armor("BEGIN");
        let encrypted = "Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,0A1B2C3D4E5F60718293A4B5C6D7E8F9\n\n";
        for (i, (case, before)) in
            [("a key", ""), ("an encrypted key", encrypted), ("a key after an empty line", "\n")].into_iter().enumerate()
        {
            for (j, lines) in [1, 25, 1_100].into_iter().enumerate() {
                let key = format!("{begin}\n{before}{}", make_b64_lines(lines, 64, 3));
                for levels in 1..=2 {
                    let object = |note: &str| {
                        let object = serde_json::json!({ "note": note, "next": "words" }).to_string();
                        inside_strings(&object, levels - 1)
                    };
                    let whole = object(&format!("see {key}and then\n{}", plain_lines(80_000)));
                    let header = whole.find(&begin).unwrap();
                    let past = header + begin.len();
                    // through the header, its line break, and some of what is after it: each of these with two of the keys
                    for more in [0, 1, 2, 3, 5, 12, 30, 90].into_iter().skip((i + j + 2 * levels) % 4).step_by(4) {
                        let start = WINDOW_BYTES - past - more;
                        let text = |object: &str| [&plain_lines(start), object, "\n", &plain_lines(200_000)].concat();
                        let expected = text(&object("see [REDACTED:PRIVATE_KEY]"));
                        let at = format!("{case} of {lines} lines, {levels} strings deep, {more} bytes after it in the window");
                        for (path, out) in through_scope(&text(&whole), true, &at) {
                            assert_same(&out, &expected, &format!("{path}, {at}"));
                        }
                    }
                }
            }
        }
    }

    /// Where a text can start so that a window ends in the header that is `header` bytes into it, right after it, in what
    /// comes before the first line of its key, and in that line; and two places far from a window's end.
    fn starts_about(header: usize) -> [usize; 8] {
        let past = header + armor("BEGIN").len();
        let [cut, end, one, three, six, forty] = [header + 9, past, past + 1, past + 3, past + 6, past + 40].map(|at| WINDOW_BYTES - at);
        [end, three, 1, one, cut, six, 40_000, forty]
    }

    /// A tool or a person may lay the lines of a key out in any way: without an END line it still goes to the end of its
    /// string.
    #[test]
    fn audit_42_a_key_without_an_end_line_takes_the_rest_of_its_string_however_its_lines_are_laid_out() {
        let begin = armor("BEGIN");
        let encrypted = "\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,0A1B2C3D4E5F60718293A4B5C6D7E8F9\n\n";
        type Layout = fn(usize, &str) -> String;
        let layouts: [(&str, &str, Layout); 15] = [
            ("quoted", "", |_, line| format!("> {line}\n")),
            ("commented", "", |_, line| format!("# {line}\n")),
            ("commented in code", "", |_, line| format!("  // {line}\n")),
            ("removed in a diff", "", |_, line| format!("-{line}\n")),
            ("numbered", "", |n, line| format!("{n}: {line}\n")),
            ("numbered in a column", "", |n, line| format!("{n:>6}\t{line}\n")),
            ("found by a search", "", |n, line| format!("certs/key.pem:{n}:{line}\n")),
            ("continued", "", |_, line| format!("{line}\\\n")),
            ("in one line", "", |_, line| format!("{line} ")),
            ("literals with a plus sign", "", |_, line| format!("    \"{line}\\n\" +\n")),
            ("literals with a comma", "", |_, line| format!("  \"{line}\",\n")),
            ("literals in single quotes", "", |_, line| format!("'{line}' +\n")),
            ("after two empty lines", "\n\n", |_, line| format!("{line}\n")),
            ("after an empty line and those of an encrypted key", encrypted, |_, line| format!("{line}\n")),
            ("quoted, in short lines", "", |_, line| format!("> {}\n> {}\n", &line[..line.len() / 2], &line[line.len() / 2..])),
        ];
        let mut wrong = Vec::new();
        for (i, (layout, before, laid_out)) in layouts.into_iter().enumerate() {
            let lines = make_b64_lines(25, 64, 3 + i);
            let laid: String = lines.lines().enumerate().map(|(n, line)| laid_out(n + 2, line)).collect();
            // only the lines of a key are cut into shorter ones
            let first = if layout.ends_with("short lines") { format!("> {begin}\n") } else { laid_out(1, &begin) };
            let (indent, rest) = first.split_once(&begin).unwrap();
            for levels in 1..=3 {
                let object = |note: &str| {
                    let object = serde_json::json!({ "note": note, "next": "words" }).to_string();
                    inside_strings(&object, levels - 1)
                };
                let whole = object(&format!("see\n{indent}{begin}{rest}{before}{laid}and then\n{}", plain_lines(80_000)));
                let starts = starts_about(whole.find(&begin).unwrap());
                for start in starts.into_iter().skip((i + levels) % 4).step_by(4) {
                    let text = |object: &str| [&plain_lines(start), object, "\n", &plain_lines(200_000)].concat();
                    let expected = text(&object(&format!("see\n{indent}[REDACTED:PRIVATE_KEY]")));
                    let at = format!("{layout}, {levels} strings deep, at {start}");
                    for (path, out) in through_scope(&text(&whole), true, &at) {
                        let left = lines.lines().filter(|line| out.contains(&line[..line.len() / 2])).count();
                        if left > 0 {
                            wrong.push(format!("{path}, {at}: {left} of 25 lines of the key are written"));
                        } else if out != expected {
                            wrong.push(format!("{path}, {at}: something else is written"));
                        }
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{} outputs are wrong:\n{}", wrong.len(), wrong.join("\n"));
    }

    /// How long the string is that such a key is in does not matter: a window may have all of it.
    #[test]
    fn audit_42_a_key_without_an_end_line_is_not_written_from_a_string_of_any_length() {
        let begin = armor("BEGIN");
        let encrypted = "\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,0A1B2C3D4E5F60718293A4B5C6D7E8F9\n\n";
        type Layout = fn(usize, &str) -> String;
        let layouts: [(&str, &str, Layout); 10] = [
            ("quoted", "", |_, line| format!("> {line}\n")),
            ("commented", "", |_, line| format!("# {line}\n")),
            ("removed in a diff", "", |_, line| format!("-{line}\n")),
            ("numbered", "", |n, line| format!("{n}: {line}\n")),
            ("continued", "", |_, line| format!("{line}\\\n")),
            ("in one line", "", |_, line| format!("{line} ")),
            ("literals with a plus sign", "", |_, line| format!("\"{line}\\n\" +\n")),
            ("literals with a comma", "", |_, line| format!("  \"{line}\",\n")),
            ("after two empty lines", "\n\n", |_, line| format!("{line}\n")),
            ("after an empty line and those of an encrypted key", encrypted, |_, line| format!("{line}\n")),
        ];
        let mut wrong = Vec::new();
        for (i, (layout, before, laid_out)) in layouts.into_iter().enumerate() {
            let lines = make_b64_lines(25, 64, 3 + i);
            let laid: String = lines.lines().enumerate().map(|(n, line)| laid_out(n + 2, line)).collect();
            for levels in 1..=3 {
                let after = [10, 3_000, 40_000][(i + levels) % 3];
                let note = format!("see\n{}{before}{laid}and then\n{}", laid_out(1, &begin), plain_lines(after));
                let object = inside_strings(&note, levels);
                let start = [1, 40_000, WINDOW_BYTES - object.find(&begin).unwrap() - begin.len()][(i + 2 * levels) % 3];
                let text = [&plain_lines(start), &object, "\n", &plain_lines(270_000)].concat();
                let at = format!("{layout}, {after} bytes after it, {levels} strings deep, at {start}");
                for (path, out) in through_scope(&text, true, &at) {
                    let left = lines.lines().filter(|line| out.contains(line)).count();
                    if left > 0 {
                        wrong.push(format!("{path}, {at}: {left} of 25 lines of the key are written"));
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{} outputs have lines of the key:\n{}", wrong.len(), wrong.join("\n"));
    }

    /// Tools and languages have more ways to lay the lines out, and may put two of them together.
    #[test]
    fn audit_42_a_key_without_an_end_line_is_not_written_in_other_layouts() {
        let begin = armor("BEGIN");
        let info = ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-256-CBC,0A1B2C3D4E5F60718293A4B5C6D7E8F9", ""];
        type Layout = fn(usize, &str) -> String;
        // what is before the key, whether it is an encrypted one, and its lines
        let layouts: [(&str, &str, bool, Layout); 10] = [
            ("an array of literals", "const KEY = [\n", false, |_, line| format!("  \"{line}\",\n")),
            ("an array of literals in one line", "const KEY = [", false, |_, line| format!("\"{line}\", ")),
            ("literals after a plus sign", "key = \"\"\n", false, |_, line| format!("  + \"{line}\\n\"\n")),
            ("literals one after the other", "key = (\n", false, |_, line| format!("  \"{line}\\n\"\n")),
            ("quoted with other line ends", "", false, |_, line| format!("> {line}\r\n")),
            ("quoted twice", "", false, |_, line| format!("> > {line}\n")),
            ("numbered with a bar", "", false, |n, line| format!("{n:>4} | {line}\n")),
            ("numbered with an arrow", "", false, |n, line| format!("{n:>6}\u{2192}{line}\n")),
            ("an encrypted key that is quoted", "", true, |_, line| format!("> {line}\n")),
            ("an encrypted key in a comment", "/*\n", true, |_, line| format!(" * {line}\n")),
        ];
        for (i, (layout, before, is_encrypted, laid_out)) in layouts.into_iter().enumerate() {
            let lines = make_b64_lines(25, 64, 3 + i);
            let all = std::iter::once(begin.as_str()).chain(info.into_iter().filter(|_| is_encrypted)).chain(lines.lines());
            let laid: String = all.enumerate().map(|(n, line)| laid_out(n + 1, line)).collect();
            for levels in 1..=3 {
                let object = inside_strings(&format!("see\n{before}{laid}and then\n{}", plain_lines(80_000)), levels);
                let starts = starts_about(object.find(&begin).unwrap());
                let start = starts[(3 * i + levels) % starts.len()];
                let text = [&plain_lines(start), &object, "\n", &plain_lines(200_000)].concat();
                let at = format!("{layout}, {levels} strings deep, at {start}");
                for (path, out) in through_scope(&text, true, &at) {
                    assert!(lines.lines().all(|line| !out.contains(&line[..32])), "{path}, {at}: a line of the key is written");
                    assert!(out.starts_with(&plain_lines(start)) && out.ends_with(&plain_lines(200_000)), "{path}, {at}");
                }
            }
        }
    }

    /// Such a key goes to the end of its string also when JSON or an image comes after it there, when the record breaks off,
    /// and when all that it has is one line behind other words.
    #[test]
    fn audit_42_a_key_without_an_end_line_is_not_written_whatever_comes_after_it() {
        let begin = armor("BEGIN");
        type Layout = fn(usize, &str) -> String;
        let layouts: [(&str, usize, Layout); 4] = [
            ("quoted", 25, |_, line| format!("> {line}\n")),
            ("literals with a plus sign", 25, |_, line| format!("\"{line}\\n\" +\n")),
            ("numbered", 1, |n, line| format!("{n}: {line}\n")),
            ("found by a search", 1, |n, line| format!("certs/key.pem:{n}:{line}\n")),
        ];
        let mut wrong = Vec::new();
        for (i, (layout, count, laid_out)) in layouts.into_iter().enumerate() {
            let lines = make_b64_lines(count, 64, 3 + i);
            let laid: String = std::iter::once(begin.as_str()).chain(lines.lines()).enumerate().map(|(n, l)| laid_out(n + 1, l)).collect();
            for (j, next) in ["see {\"a\":\"b\",\"n\":1}", "one of [\"a\",\"b\"]", "data:image/png;base64,QUJD", "words"].into_iter().enumerate() {
                for levels in 1..=3 {
                    let after = [10, 3_000, 80_000][(i + j + levels) % 3];
                    let whole = inside_strings(&format!("see\n{laid}{next} there\n{}", plain_lines(after)), levels);
                    let start = [1, 40_000, WINDOW_BYTES - whole.find(&begin).unwrap() - begin.len()][(i + j) % 3];
                    // what breaks off is in a string of the text itself or of another string
                    for (case, object) in [("whole", &whole[..]), ("broken off", &whole[..whole.len() - 2 * levels - 3])] {
                        let text = [&plain_lines(start), object, "\n", &plain_lines(270_000)].concat();
                        let at = format!("{layout}, before {next:?}, {case}, {after} bytes after it, {levels} strings deep, at {start}");
                        for (path, out) in through_scope(&text, true, &at) {
                            if lines.lines().any(|line| out.contains(line)) {
                                wrong.push(format!("{path}, {at}"));
                            }
                            // one that breaks off may go on through the next quote sign
                            let after = case != "whole" || out.ends_with(&plain_lines(270_000));
                            assert!(out.starts_with(&plain_lines(start)) && after, "{path}, {at}");
                        }
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{} outputs have lines of the key:\n{}", wrong.len(), wrong.join("\n"));
    }

    /// What is redacted to the end of a string hides no key that starts in it and has its END line after it.
    #[test]
    fn audit_42_a_key_that_goes_on_after_the_string_of_another_is_redacted_to_its_end() {
        let (first, second) = (make_b64_lines(25, 64, 3), make_b64_lines(25, 64, 11));
        let quoted: String = first.lines().map(|line| format!("> {line}\\n")).collect();
        let (begin, end) = (armor("BEGIN"), armor("END"));
        let note = format!("it said \"> {begin}\\n{quoted}data:image/png;base64,QUJD {begin}\"\n{second}{end}\nand so on\n");
        for levels in 0..=2 {
            let object = if levels == 0 { note.clone() } else { inside_strings(&note, levels) };
            for start in [1, 40_000, WINDOW_BYTES - object.find(&begin).unwrap() - 700, 2 * WINDOW_BYTES] {
                let text = [&plain_lines(start), &object, "\n", &plain_lines(270_000)].concat();
                let at = format!("{levels} strings deep, at {start}");
                for (path, out) in through_scope(&text, true, &at) {
                    let left = first.lines().chain(second.lines()).filter(|line| out.contains(line)).count();
                    assert_eq!(left, 0, "{path}, {at}: lines of a key are written");
                    assert!(out.starts_with(&plain_lines(start)) && out.ends_with(&plain_lines(270_000)), "{path}, {at}");
                }
            }
        }
    }

    /// Whether a window has all of the string makes no difference for a header that is only named either.
    #[test]
    fn audit_42_a_named_header_keeps_a_string_of_any_length() {
        let begin = armor("BEGIN");
        let hex = |n: usize| "4f9a1c0e7b".chars().cycle().take(n).collect::<String>();
        let uuid = [&hex(8), &hex(4), &hex(4), &hex(4), &hex(12)].map(String::as_str).join("-");
        let hashes = format!("pick {}\npick {}\n", hex(40), hex(40));
        let names = ["CloudConvMetaRpcReq", "CloudConvSealRpcResp", "CloudCronListPage", "CloudDoRpcError"].map(|name| format!("    {name},\n"));
        for (i, (case, after)) in [
            ("nothing", String::new()),
            ("prose", format!(" there.\n{}See commit {} and {uuid}.\n", plain_lines(2_000), hex(40))),
            ("hashes", format!(" there.\n{hashes}")),
            ("names", format!(" there.\nuse cloud::{{\n{}}};\n", names.concat())),
            ("code", format!("\";\nif (!pem.startsWith(START)) {{\n  throw new Error(\"/usr/share/doc/openssl/examples\");\n}}\n{hashes}")),
            ("JSON", format!(" in {} there.\n", serde_json::json!({ "id": uuid, "tree": hex(64), "files": [{ "blob": hex(40), "n": 1 }] }))),
        ]
        .into_iter()
        .enumerate()
        {
            for levels in 1..=3 {
                let object = inside_strings(&format!("const START = \"{begin}{after}{}", plain_lines([2, 3_000, 40_000][(i + levels) % 3])), levels);
                for start in [1, 40_000] {
                    let text = [&plain_lines(start), &object, "\n", &plain_lines(270_000)].concat();
                    let at = format!("{case}, {levels} strings deep, at {start}");
                    assert!(buffered(&text, &Known::new(&STD_RULES)).0 == text, "the buffered path redacts something: {at}");
                    for (path, out) in through_scope(&text, true, &at) {
                        assert_same(&out, &text, &format!("{path}, {at}"));
                    }
                }
            }
        }
    }

    /// Links, paths and names have the characters of base64, but are none, also when two lines of them start alike.
    #[test]
    fn audit_42_a_named_header_keeps_links_paths_and_names_after_it() {
        let begin = armor("BEGIN");
        let words = plain_lines(80_000);
        let mut wrong = Vec::new();
        for (i, (case, after)) in [
            (
                "two links",
                "See also\n- https://example.com/docs/security/keys/formats/encoding/of/private/keys\n\
                 - https://example.com/docs/security/keys/formats/encoding/of/public/keys\n",
            ),
            (
                "directories",
                "It is looked for in\n/usr/local/share/applications/openssl/private\n/usr/local/share/applications/openssl/public\n",
            ),
            (
                "changed files",
                "These use it:\n M crates/store/src/redact/embedded/reading/keys\n M crates/store/src/redact/embedded/reading/tokens\n",
            ),
            (
                "names in code",
                "enum Kind {\n    PrivateKeyInfoVersion1,\n    PrivateKeyInfoVersion2,\n    EncryptedPrivateKeyInfo1,\n    \
                 EncryptedPrivateKeyInfo2,\n}\n",
            ),
        ]
        .into_iter()
        .enumerate()
        {
            for levels in 1..=3 {
                let object = inside_strings(&format!("A key starts with {begin} there.\n{after}{words}"), levels);
                let starts = starts_about(object.find(&begin).unwrap());
                for start in [starts[(i + levels) % starts.len()], 40_000] {
                    let text = [&plain_lines(start), &object, "\n", &plain_lines(200_000)].concat();
                    let at = format!("{case}, {levels} strings deep, at {start}");
                    assert!(buffered(&text, &Known::new(&STD_RULES)).0 == text, "the buffered path redacts something: {at}");
                    for (path, out) in through_scope(&text, true, &at) {
                        if out != text {
                            wrong.push(format!("{path}, {at}: {} bytes are gone", text.len().saturating_sub(out.len())));
                        }
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{} outputs are not the text:\n{}", wrong.len(), wrong.join("\n"));
    }

    /// Prose, code and JSON have hashes, ids, paths and long names, which are no key's lines.
    #[test]
    fn audit_42_a_named_header_keeps_prose_code_and_json_after_it() {
        let begin = armor("BEGIN");
        let hex = |n: usize| "4f9a1c0e7b".chars().cycle().take(n).collect::<String>();
        let uuid = [&hex(8), &hex(4), &hex(4), &hex(4), &hex(12)].map(String::as_str).join("-");
        let words = plain_lines(2_000);
        let code = format!(
            "const START = \"{begin}\";\nif (!pem.startsWith(START)) {{\n  throwPrivateKeyError(\n    describePrivateKeyError(pem),\n  );\n}}\n\
             // see /usr/share/doc/openssl/examples\n// and /usr/share/doc/libressl/examples\n{}\n",
            "=".repeat(200)
        );
        let json = serde_json::json!({
            "starts": begin, "id": uuid, "commit": hex(40), "words": words, "tree": hex(64), "files": [{ "blob": hex(40), "n": 1 }],
        });
        let mut wrong = Vec::new();
        for (i, (case, note)) in [
            ("a hash and an id", format!("A key starts with {begin} there.\n{words}See commit {} and {uuid}.\n", hex(40))),
            ("a hash and an id on lines", format!("A key starts with\n{begin}\nand so on.\n{words}{}\nis one\n{uuid}\n{words}", hex(64))),
            ("code", format!("{code}{words}const COMMIT = \"{}\";\n", hex(40))),
            ("a certificate", format!("Not {begin} but\n{}\n", key(&make_b64_lines(20, 64, 1)).replace("PRIVATE KEY", "CERTIFICATE"))),
            ("JSON", format!("It is {json} there.\n")),
            ("JSON on lines", format!("It is\n{}\n", serde_json::to_string_pretty(&json).unwrap())),
        ]
        .into_iter()
        .enumerate()
        {
            for levels in 1..=3 {
                let object = inside_strings(&[&note, &plain_lines(80_000)].map(String::as_str).concat(), levels);
                let starts = starts_about(object.find(&begin).unwrap());
                for start in starts.into_iter().skip((i + levels) % 3).step_by(3) {
                    let text = [&plain_lines(start), &object, "\n", &plain_lines(200_000)].concat();
                    let at = format!("{case}, {levels} strings deep, at {start}");
                    assert!(buffered(&text, &Known::new(&STD_RULES)).0 == text, "the buffered path redacts something: {at}");
                    let outs = through_scope(&text, true, &at);
                    wrong.extend(outs.iter().filter(|(_, out)| *out != text).map(|(path, _)| format!("{path}, {at}")));
                }
            }
        }
        assert!(wrong.is_empty(), "{} outputs are not the text:\n{}", wrong.len(), wrong.join("\n"));
    }

    /// A string that turns out to be none is read as far as it goes, but that is no reason to refuse the text: what a key
    /// that is too long to judge a value by names is redacted there.
    #[test]
    fn audit_42_a_long_key_in_a_record_that_breaks_off_is_not_refused() {
        let long = "wordy ".repeat(900);
        let other = ["lan", "tern ", "mea", "dow ", "riv", "er"].concat();
        // the long key has to come first
        let object = format!("{{\"{long}\":\"{other}\",\"password\":\"{}\",\"note\":\"and so on\"}}", phrase());
        for levels in 1..=3 {
            let whole = inside_strings(&object, levels);
            let from = whole.find("wordy").unwrap();
            // cut in the last field's value, or in the one that the long key names
            let ends = ["so on", "tern"].map(|word| whole.find(word).unwrap());
            for (i, end) in ends.into_iter().enumerate() {
                // the break is right after the start of the text, in the middle of a window, and next to its end
                for start in [1, 40_000, WINDOW_BYTES - end - 60, 2 * WINDOW_BYTES - MIN_OVERLAP_BYTES - from + 20] {
                    let text = |record: &str| [&plain_lines(start), record, "\n", &plain_lines(270_000)].concat();
                    let at = format!("cut in {}, {levels} strings deep, at {start}", ["the last value", "the value"][i]);
                    for (path, out) in through_scope(&text(&whole[..end]), true, &at) {
                        assert!(!out.contains(&phrase()) && !out.contains("lantern") && !out.contains("lan\n"), "{path}, {at}");
                        assert!(out.starts_with(&plain_lines(start)) && out.ends_with(&plain_lines(270_000)), "{path}, {at}");
                    }
                }
            }
        }
        // What a key has inside is replaced with it. By itself it has an object that the text does not, as a quote sign comes
        // before the key.
        let inside = format!("see \"{}\n{{\"{long}\":\"{other}\"}}\n{}\n", armor("BEGIN"), armor("END"));
        let text = |inside: &str| [&plain_lines(3_000), inside, &plain_lines(270_000)].concat();
        for (path, out) in through_scope(&text(&inside), true, "in a key") {
            assert_same(&out, &text("see \"[REDACTED:PRIVATE_KEY]\n"), path);
        }
    }

    /// All that such a key names is redacted, in whatever it is, and what other keys name too.
    #[test]
    fn audit_42_whatever_a_long_key_names_in_a_record_that_breaks_off_is_redacted() {
        let long = "wordy ".repeat(900);
        let other = ["lan", "tern ", "mea", "dow ", "riv", "er"].concat();
        let password = format!("\"password\":\"{}\"", phrase());
        let inner = serde_json::json!(format!("{{{password}}}"));
        for (i, (case, fields)) in [
            ("an array", format!("\"{long}\":[\"{other}\",[\"{other}\"]],{password}")),
            ("an object", format!("\"{long}\":{{{password}}}")),
            ("an object in a string", format!("\"{long}\":{inner},{password}")),
            ("a value after a secret", format!("{password},\"{long}\":\"{other}\"")),
            ("a secret", format!("\"{long}password\":\"{other}\",{password}")),
            ("values of two long keys", format!("\"{long}\":\"{other}\",\"a {long}\":\"{other}\",{password}")),
        ]
        .into_iter()
        .enumerate()
        {
            for levels in 1..=3 {
                let whole = inside_strings(&format!("{{{fields},\"note\":\"and so on\"}}"), levels);
                let record = &whole[..whole.find("so on").unwrap()];
                // the break is in the window that has the key, here and in the next one
                let start = [1, 30_000, WINDOW_BYTES][(i + levels) % 3];
                let text = [&plain_lines(start), record, "\n", &plain_lines(270_000)].concat();
                let at = format!("{case}, {levels} strings deep, at {start}");
                for (path, out) in through_scope(&text, i % 2 == 0, &at) {
                    assert!(!out.contains(&phrase()) && !out.contains("lantern"), "{path}, {at}: a value is written");
                    assert!(out.starts_with(&plain_lines(start)) && out.ends_with(&plain_lines(270_000)), "{path}, {at}");
                }
            }
        }
    }

    /// Only the length of a key is no reason to refuse a record that breaks off: the limit of what a scope learns is one.
    #[test]
    fn audit_42_a_record_that_breaks_off_does_not_lift_the_limit_of_the_scope() {
        let value = |n: usize| format!("{n} {}", "lantern meadow ".repeat(250));
        let count = super::super::MAX_SCOPE_BYTES / value(0).len() + 20;
        let record: String = (0..count).map(|n| serde_json::json!({ "password": value(n), "n": 1 }).to_string() + "\n").collect();
        let record = inside_strings(&record, 1);
        let text = [&plain_lines(1_000), &record[..record.len() - 40], "\n", &plain_lines(9_000)].concat();
        let learned = super::super::Scope::with_rules(&STD_RULES).discover_text(&text);
        assert!(matches!(learned, Err(StoreError::ScopeLimitExceeded(_))), "{learned:?}");
    }

    /// A token's rule is in ASCII. A letter that only folds into it ends a token's start, and a long token right after it
    /// is one, whatever the start of a word before it looks like.
    #[test]
    fn audit_42_a_token_after_a_letter_that_folds_into_ascii_is_redacted_wherever_a_window_ends() {
        let start = ["ey", "J"].concat();
        for parts in [[6_144, 40, 43], [40, 6_144, 43], [40, 40, 6_144]] {
            let token = token(parts);
            for other in ["\u{212a}", "\u{17f}", " "] {
                for before in [format!("x{start}abcdefgh"), format!("x{start}abcdefgh.{start}abcdefgh"), start.clone()] {
                    // the boundary in the token's first bytes, in the middle and at the dots
                    let dot = token.find('.').unwrap();
                    for cut in [1, 40, dot, dot + 5, 3_000, 5_000, token.len() - 10] {
                        for boundary in [WINDOW_BYTES - MIN_OVERLAP_BYTES, WINDOW_BYTES] {
                            let place = boundary - cut - before.len() - other.len();
                            let text = |token: &str| {
                                [&plain_lines(place), &before, other, token, " end\n", &plain_lines(260_000)].concat()
                            };
                            let at = format!("{parts:?} after {} bytes and {other:?}, cut {cut} bytes in at {boundary}", before.len());
                            for (path, out) in through_scope(&text(&token), false, &at) {
                                assert_same(&out, &text("[REDACTED:TOKEN]"), &format!("{path}, {at}"));
                            }
                        }
                    }
                }
            }
        }
    }

    /// The rules that take a name in any case take such letters in the value too, which goes on through them.
    #[test]
    fn audit_42_a_value_with_a_long_token_goes_on_through_letters_that_fold_into_ascii() {
        let none = Known::new(&STD_RULES);
        for (i, before) in ["Authorization: Bearer ", "client_secret=", "key = "].into_iter().enumerate() {
            for (j, other) in ["\u{212a}", "\u{17f}", ".\u{17f}"].into_iter().enumerate() {
                for (first, second) in [(70_000, 70_000), (6_144, 70_000), (70_000, 200)].into_iter().skip((i + j) % 3).take(1) {
                    let start = [1, 40_000, WINDOW_BYTES - 40][(2 * i + j) % 3];
                    let value = [&token_of(first), other, &token_of(second), other, &token_of(6_144)].concat();
                    let text = [&plain_lines(start), before, &value, " there\n", &plain_lines(9_000)].concat();
                    let at = format!("{before:?}, tokens of {first} and {second} bytes with {other:?} after each, at {start}");
                    assert_eq!(refused_or_kept(&text, &none, true), None, "{at}");
                }
            }
        }
    }

    /// A key that ends in a secret field's value may be known as the text has it. What comes after it in the value goes with
    /// the field.
    #[test]
    fn audit_42_a_known_value_that_ends_in_a_secret_value_hides_no_rest_of_it() {
        let (begin, end) = (armor("BEGIN"), armor("END"));
        let line = make_b64_lines(1, 64, 1);
        for long in [500, 20_000, 34_000, 70_000] {
            let secret = format!("{}{end} {}", plain_lines(long), phrase());
            let object = serde_json::json!({ "note": format!("{begin}\n{line}"), "password": secret, "n": 1 }).to_string();
            let mut known = Known::new(&STD_RULES);
            let raw = &object[object.find(&begin).unwrap()..object.find(&end).unwrap() + end.len()];
            known.learn(raw, "PRIVATE_KEY");
            for start in [1, 30_000, 61_000, WINDOW_BYTES - 20] {
                for levels in 0..=1 {
                    // in a string the value is spelled with other escapes, and is no known one
                    let text = [&plain_lines(start), &inside_strings(&object, levels), "\n", &plain_lines(70_000)].concat();
                    let at = format!("a value of {long} bytes, {levels} strings deep, at {start}");
                    let (out, _) = windowed(&text, &known, &at).unwrap_or_else(|e| panic!("{at}: {e}"));
                    assert!(!out.contains(&phrase()), "{at}: the rest of the value is written");
                }
            }
        }
    }

    /// The lines of a key end at an image, wherever the window does. Else nothing could be committed for them, and a token
    /// in the secret after the image would count as the reason.
    #[test]
    fn audit_42_a_secret_after_a_key_that_ends_at_an_image_is_redacted() {
        let none = Known::new(&STD_RULES);
        let key = format!("{}\n{} data:image/png;base64,iVBORw0KGgo= ", armor("BEGIN"), make_b64_lines(12, 64, 1).trim_end());
        let words = plain_lines(35_000);
        let secret = format!("{} client_secret={}\n{words} {} {words}", phrase(), mixed(), token_of(200));
        let object = serde_json::json!({ "password": secret, "n": 1 }).to_string();
        for start in [1, 40_000, 61_000, WINDOW_BYTES - 20] {
            for levels in 0..=2 {
                let text = inside_strings(&format!("{key}{object}\nthen"), levels);
                let text = [&plain_lines(start), &text, "\n", &mixed(), "\n", &plain_lines(9_000)].concat();
                let at = format!("{levels} strings deep, at {start}");
                let (out, learned) = windowed(&text, &none, &at).unwrap_or_else(|e| panic!("{at}: {e}"));
                assert!(!out.contains(&phrase()), "{at}: the start of the value is written");
                assert!(redacts_at_least(&out, &buffered(&text, &none).0), "{at}: windows keep more");
                assert!(values(&learned).contains(mixed().as_str()), "{at}: the field in the value is not learned");
            }
        }
    }

    /// A stage is asked for its leftmost match alone. All that starts later in the same text is in the same part of a
    /// token, so what turns the first away turns away the others.
    #[test]
    fn audit_42_a_match_of_a_token_that_is_turned_away_hides_no_other() {
        let start = ["ey", "J"].concat();
        let parts = [start.as_str(), "ey", "e", "abcdefgh", "a", "x", "-", "_", ".", ".", " ", "\"", "/", "\n", "\u{17f}", "\u{212a}"];
        let stages: Vec<_> = STD_RULES.open_stages().iter().filter(|(rule, _)| !STD_RULES.rules[*rule].bound.is_empty()).collect();
        assert_eq!(stages.len(), 4);
        let (mut mixer, mut away) = (Mixer(0x9E37_79B9_7F4A_7C15), 0);
        for _ in 0..20_000 {
            let text: String = (0..1 + mixer.next(12)).map(|_| parts[mixer.next(parts.len())]).collect();
            for (rule, stage) in &stages {
                let alone = |at: usize| at == 0 || !STD_RULES.rules[*rule].bound.contains(&text.as_bytes()[at - 1]);
                let Some(first) = stage.text.find(&text).filter(|m| !alone(m.start())) else { continue };
                away += 1;
                let mut later = text.char_indices().map(|(at, _)| at).filter(|&at| at > first.start() && alone(at));
                let hidden = later.find(|&at| stage.text.find_at(&text, at).is_some_and(|m| m.start() == at));
                assert_eq!(hidden, None, "{} hides one in {text:?}", stage.text);
            }
        }
        assert!(away > 500, "only {away} matches are turned away");
    }

    /// A source for each of the passes that counts the bytes it gives, those of its clones too.
    #[cfg(not(target_arch = "wasm32"))]
    #[derive(Clone)]
    struct Metered<S> {
        inner: S,
        read: std::rc::Rc<Cell<usize>>,
    }

    #[cfg(not(target_arch = "wasm32"))]
    impl<S: DecodedSource> DecodedSource for Metered<S> {
        fn fill(&mut self, out: &mut String, max: usize) -> StoreResult<bool> {
            let before = out.len();
            let more = self.inner.fill(out, max)?;
            self.read.set(self.read.get() + out.len() - before);
            Ok(more)
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    impl<S: PullSource> PullSource for Metered<S> {
        fn fill(&mut self, input: &str, budget: &VerifyBudget, out: &mut String, max: usize) -> StoreResult<bool> {
            let before = out.len();
            let more = self.inner.fill(input, budget, out, max)?;
            self.read.set(self.read.get() + out.len() - before);
            Ok(more)
        }
    }

    /// How many bytes discovery, push and pull read of `text`, for each byte that it has.
    #[cfg(not(target_arch = "wasm32"))]
    fn work(text: &str) -> [f64; 3] {
        let none = Known::new(&STD_RULES);
        let budget = VerifyBudget::new(text.len() * 4 + 65_536);
        let read = std::rc::Rc::new(Cell::new(0));
        let share = || read.replace(0) as f64 / text.len() as f64;
        let source = || Metered { inner: PlainSource::new(text), read: read.clone() };
        discover_stream(source(), &mut Known::new(&STD_RULES)).unwrap();
        let discovered = share();
        scrub_stream(source(), &none, Sink::Raw, &budget, &mut std::io::sink()).unwrap();
        let pushed = share();
        let mut state = WindowScrubState::new(Metered { inner: PlainPullSource::new(0, text.len()), read: read.clone() });
        assert!(state.pull_json_escaped(text, &none, &budget, &mut Vec::new(), usize::MAX).unwrap());
        [discovered, pushed, share()]
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn audit_42_reading_ahead_is_linear_in_the_text_and_only_for_what_needs_it() {
        const LEN: usize = 1024 * 1024;
        let fill = |unit: &str| unit.repeat(LEN / unit.len() + 1);
        // nothing here starts a key or a token
        for (case, text) in [
            ("words", plain_lines(LEN)),
            ("base64", format!("{}\n", fill("q7RtZk29Lm4xVb8n"))),
            ("the words of a header", fill("a PRIVATE KEY and an END, ")),
            ("END lines", fill(&format!("{}\n", armor("END")))),
        ] {
            assert_eq!(work(&text), [1.0; 3], "{case}");
        }
        let begin = armor("BEGIN");
        let words = "some words on a line that is no key\n";
        let header = format!("{begin}\n{words}{words}");
        assert_eq!(header.len(), 100);
        // a string of 4 MiB with a header every so often, and what is at its end
        let apart = |kib: usize, end: &str| {
            let unit = format!("It starts with {begin} there.\n{}", plain_lines(kib * 1024));
            inside_strings(&(unit.repeat(4 * LEN / unit.len()) + end), 1)
        };
        let start = ["ey", "J"].concat();
        for (case, text, most) in [
            ("headers", fill(&header).repeat(4), 2.2),
            ("headers alone", fill(&format!("{begin}\n")), 2.2),
            ("headers with key lines", fill(&format!("{begin}\n{}", make_b64_lines(2, 64, 1))), 2.2),
            ("headers before a longer line each", fill(&format!("{begin}\n{}!\n", make_b64_lines(1, 200_000, 1).trim_end())), 5.0),
            // these are read ahead for in the text and in the string around them
            ("strings with headers", format!("[{}1]", fill(&format!("\"{begin} is one\", "))), 2.2),
            ("a string of headers", inside_strings(&fill(&header), 1), 3.3),
            ("a string of headers in a string", inside_strings(&fill(&header), 2), 4.4),
            ("a string of headers with an END line far away", inside_strings(&(fill(&header).repeat(4) + &armor("END")), 1), 5.0),
            ("objects with headers in a string", inside_strings(&fill(&format!("{{\"note\":\"{begin} is one\"}}\n")), 1), 3.3),
            ("headers 100 KiB apart before an END line", apart(100, &armor("END")), 5.0),
            ("headers 330 KiB apart before an END line", apart(330, &armor("END")), 5.0),
            ("headers 400 KiB apart before an END line", apart(400, &armor("END")), 5.0),
            ("headers 100 KiB apart", apart(100, ""), 5.0),
            ("headers 330 KiB apart", apart(330, ""), 5.0),
            ("headers 400 KiB apart", apart(400, ""), 5.0),
            ("keys", fill(&format!("{}\n", key(&make_b64_lines(1_550, 64, 1)))), 4.0),
            ("an END line far away", [&fill(&header), &armor("END"), "\n"].concat(), 2.4),
            ("a text that starts like a token", format!("{} end", token([LEN, 40, 43]).rsplit_once('.').unwrap().0), 4.0),
            ("many of them", fill(&format!("{start}{} ", "q7RtZk29".repeat(9_000))), 4.0),
            ("tokens", fill(&format!("{} ", token([70_000, 70_000, 43]))), 5.0),
        ] {
            let work = work(&text);
            assert!(work.iter().all(|&n| n < most), "{case}: {work:?} bytes read for each, not {most}");
        }
    }

    /// What is read for each byte does not grow with the text, however deep the headers are and whatever they are in.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn audit_42_reading_ahead_does_not_grow_with_the_text() {
        const MIB: usize = 1024 * 1024;
        let begin = armor("BEGIN");
        let open_key = format!("{begin}\n{}\n", make_b64_lines(25, 64, 3));
        for (i, kib) in [70, 262, 400, 700].into_iter().enumerate() {
            let named = format!("It starts with {begin} there.\n{}", plain_lines(kib * 1024));
            let headers = |len: usize| named.repeat(len / named.len()) + &armor("END");
            type Shape<'a> = Box<dyn Fn(usize) -> String + 'a>;
            let shapes: [(&str, Shape); 4] = [
                ("in a string in a string", Box::new(|len| inside_strings(&headers(len), 2))),
                ("three strings deep", Box::new(|len| inside_strings(&headers(len), 3))),
                ("in a secret", Box::new(|len| serde_json::json!({ "password": headers(len) }).to_string())),
                ("after a key without an END line", Box::new(|len| inside_strings(&(open_key.clone() + &headers(len)), 1))),
            ];
            // each distance with two of them
            for (shape, text) in shapes.into_iter().skip(i % 2).step_by(2) {
                let (short, long) = (work(&text(2 * MIB)), work(&text(8 * MIB)));
                for (short, long) in short.into_iter().zip(long) {
                    assert!(long < 7.0 && long < 1.25 * short, "{kib} KiB apart, {shape}: {short} bytes read for each, then {long}");
                }
            }
        }
    }

    /// Where a key's end is not certain, the readings of a text overlap: what any of them redacts has to go.
    #[test]
    fn audit_42_readings_that_overlap_are_all_redacted() {
        let none = Known::new(&STD_RULES);
        let (begin, end) = (armor("BEGIN"), armor("END"));
        let words = |n: usize| plain_lines(n).replace('\n', " ");
        let long = words(WINDOW_BYTES + 5_000);
        for (case, text) in [
            // the END line is in a secret's value, which starts after the header
            ("a secret with the END line in it", format!("{begin} {{\"password\":\"{long}{end} {}\"}}", phrase())),
            // the header is in a secret's value, which turns out to be no JSON string, or not in time
            ("a secret with the header in it", format!("{{\"password\":\"{long}{begin} {long}\\!\" {} {end}", phrase())),
            ("a secret in a string that never ends", format!("\"{{\\\"password\\\":\\\"{long}{begin} {long}\\\" {} {end}\n", phrase())),
            // a string that is read by itself has a header of its own, with the END line after the next
            ("a header right before the END line", format!("{begin}\"{{{long}{begin}{end} {} {end}\"", phrase())),
            ("the same with shared dashes", format!("{begin}\"{{{long}{begin}{} {} {end}\"", &end[5..], phrase())),
            // what looks like a header before the END line is none, and a string comes after it
            ("a word before the END line", format!("{begin} {long} KEY{end} {{\"a\":\"b\"}}")),
            ("a word and a string before it", format!("{begin} \"{}\" {long} KEY{end} {{\"a\":\"b\"}}", word())),
        ] {
            for start in [1, 40_000, WINDOW_BYTES - 30] {
                let text = [&plain_lines(start), &text, "\n", &plain_lines(9_000)].concat();
                let expected = buffered(&text, &none).0;
                let (out, _) = windowed(&text, &none, case).unwrap_or_else(|e| panic!("{case}, at {start}: {e}"));
                assert!(redacts_at_least(&out, &expected), "{case} leaves more, at {start}");
                assert!(!out.contains(&phrase()) && !out.contains(&begin), "{case} is kept, at {start}");
            }
        }
    }

    #[test]
    fn audit_42_a_header_at_the_end_of_the_window_counts_with_one_before_it() {
        let none = Known::new(&STD_RULES);
        let (begin, end) = (armor("BEGIN"), armor("END"));
        // The string with an opening bracket is read by itself, so the first header has no END line and the second has
        // the last. In the text around it all the first one has is the line right after the second.
        for len in (0..80).step_by(7).map(|n| WINDOW_BYTES - 120 + n) {
            let filler = plain_lines(len).replace('\n', " ");
            let note = format!("{begin}\"{{\"{filler}{begin}{end} {} {end}, then", phrase());
            let text = [&serde_json::to_string(&note).unwrap(), "\n", &plain_lines(9_000)].concat();
            let expected = buffered(&text, &none).0;
            let (out, _) = windowed(&text, &none, "two headers").unwrap();
            assert!(!expected.contains(&phrase()) && !out.contains(&phrase()), "{len} bytes between");
            assert!(redacts_at_least(&out, &expected), "{len} bytes between");
        }
    }

    /// Writes texts that mix headers, END lines, key lines, tokens and credentials, in JSON, in JSON inside its strings,
    /// and in what is no JSON.
    struct Mixer(u64);

    impl Mixer {
        /// xorshift: the same texts on every run
        fn next(&mut self, n: usize) -> usize {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            ((self.0 >> 11) % n as u64) as usize
        }

        fn piece(&mut self) -> String {
            let long = [700, 5_000, 30_000, 70_000][self.next(4)] + self.next(200);
            let part = [20, 40, 6_144, long][self.next(4)];
            match self.next(20) {
                0..=3 => armor("BEGIN"),
                4..=6 => armor("END"),
                7 | 8 => format!("\n{}", make_b64_lines(1 + long / 65, 64, long)),
                9 => format!("\n{}", make_b64_lines(1, long, long)),
                10 => format!("\n{}", make_b64_lines(1 + self.next(4), 16 + self.next(60), long)),
                11 => token([part, 24, 30]),
                12 => token([24, part, 30]),
                13 => token([24, 30, part])[..60 + self.next(16)].to_owned(),
                14 => format!("client_secret={}", mixed()),
                15 => "Authorization: Bearer ".to_owned(),
                16 => ["\"", "\\", "{", "}", "[", "]", ":", ",", "\\n", "\\\"", "\\u002d", "!"][self.next(12)].to_owned(),
                17 => "Version: 1\n\n".to_owned(),
                18 => plain_lines(long),
                _ => ["\n", " ", ".", "-", "=", "\r\n"][self.next(6)].to_owned(),
            }
        }

        fn text(&mut self, depth: usize) -> String {
            (0..1 + self.next(5))
                .map(|_| match self.next(if depth == 0 { 2 } else { 4 }) {
                    0 => self.piece() + "\n",
                    1 => self.piece(),
                    _ => self.document(depth - 1),
                })
                .collect()
        }

        fn document(&mut self, depth: usize) -> String {
            let text = serde_json::Value::from(self.text(depth));
            let value = match self.next(4) {
                0 => text,
                1 => serde_json::json!([text, self.text(depth), 1]),
                _ => {
                    let name = ["note", "text", "password", "key", "data"][self.next(5)];
                    serde_json::json!({ name: text, "next": self.text(depth), "n": { "about": self.piece() } })
                }
            };
            let mut json = value.to_string();
            if self.next(4) == 0 {
                // the same characters in another spelling
                json = json.replacen(["-", "e", "P"][self.next(3)], ["\\u002d", "\\u0065", "\\u0050"][self.next(3)], 3);
            }
            if self.next(4) == 0 {
                let at = floor_char_boundary(&json, self.next(json.len()));
                match self.next(3) {
                    0 => drop(json.remove(at)),
                    1 => json.insert(at, ['"', '\\', '{', ']', '\n'][self.next(5)]),
                    _ => json.truncate(at),
                }
            }
            json
        }
    }

    #[test]
    fn audit_42_windows_keep_nothing_that_the_buffered_path_redacts() {
        let none = Known::new(&STD_RULES);
        let (mut refused, mut wrong) = (Vec::new(), Vec::new());
        for round in 1..=60u64 {
            let mut mixer = Mixer(round.wrapping_mul(0x9E37_79B9_7F4A_7C15));
            let mut text = plain_lines(WINDOW_BYTES - mixer.next(9_000));
            while text.len() < WINDOW_BYTES + 60_000 {
                // with more than this an END line may be too far from its header to count
                let more = mixer.text(3);
                if more.len() < 180_000 {
                    text += &more;
                    text += ["\n", " ", ""][mixer.next(3)];
                }
            }
            text += &plain_lines(9_000);
            let at = format!("round {round}, {} bytes", text.len());
            let (expected, learned) = buffered(&text, &none);
            let (out, found) = match windowed(&text, &none, &at) {
                Ok(done) => done,
                Err(StoreError::ScopeLimitExceeded(e)) => {
                    refused.push(format!("{at}: {e}"));
                    continue;
                }
                Err(e) => panic!("{at}: {e}"),
            };
            if !redacts_at_least(&out, &expected) {
                wrong.push(format!("{at}: windows keep more"));
            }
            // What is learned makes the scrubbers redact it everywhere: alone, or in a longer
            // value. A key is found wherever its header is.
            let short = learned.entries().iter().filter(|(v, kind)| v.len() < WINDOW_BYTES / 2 && *kind != "PRIVATE_KEY");
            for (value, kind) in short {
                if !found.entries().iter().any(|(v, _)| v.contains(value.as_str())) {
                    wrong.push(format!("{at}: a {kind} of {} bytes is not learned", value.len()));
                }
            }
        }
        assert!(wrong.is_empty(), "{} are wrong:\n{}", wrong.len(), wrong.join("\n"));
        assert!(refused.is_empty(), "{} are refused:\n{}", refused.len(), refused.join("\n"));
    }

    /// Writes texts of headers, key lines, END lines, fields, tokens and prose, in JSON and in JSON inside its strings, with
    /// values that come again after all of that. A key never comes right after another credential.
    struct Writer {
        mixer: Mixer,
        /// The values of the fields and one in seven lines of the keys.
        secrets: Vec<String>,
        values: Vec<String>,
    }

    impl Writer {
        fn chars(&mut self, len: usize, alphabet: &[u8]) -> String {
            (0..len).map(|_| alphabet[self.mixer.next(alphabet.len())] as char).collect()
        }

        fn value(&mut self) -> String {
            let value = (0..8).map(|_| self.chars(1, b"abcdefghkmnp") + &self.chars(1, b"23456789")).collect::<String>();
            self.values.push(value.clone());
            self.secrets.push(value.clone());
            value
        }

        fn long(&mut self) -> usize {
            [30, 700, 4_000, 20_000, 66_000][self.mixer.next(5)] + self.mixer.next(300)
        }

        fn key_lines(&mut self) -> String {
            let (all, len) = (self.long(), [64, 64, 76, 20][self.mixer.next(4)]);
            let mut lines = String::new();
            for n in 0..=all / len {
                let line = self.chars(len, b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
                lines += &format!("{line}\n");
                if n % 7 == 0 {
                    self.secrets.push(line);
                }
                if self.mixer.next(150) == 0 {
                    lines += &format!("client_secret={}\n", self.value());
                }
            }
            lines
        }

        fn token(&mut self) -> String {
            let long = self.long() + 40;
            token([[long, 40, 40], [40, long, 40], [40, 40, long]][self.mixer.next(3)])
        }

        fn piece(&mut self) -> String {
            let (begin, end) = (armor("BEGIN"), armor("END"));
            match self.mixer.next(14) {
                0 => format!(" {begin} "),
                1 | 2 => format!("\nThe file starts with {begin} as page {} says.\n", self.mixer.next(90_000)),
                3 | 4 => format!("\n{begin}\n{}{end}\n", self.key_lines()),
                5 => format!("\n{begin}\n{}", self.key_lines()),
                6 => format!("\n{begin}\nProc-Type: 4,ENCRYPTED\nDEK-Info: none\n\n{}", self.key_lines()),
                7 => format!("\n{end}\n"),
                8 | 9 => format!("\nclient_secret={}\n", self.value()),
                10 => format!(" https://svc:{}@db.internal/app ", self.value()),
                11 => format!(" {} ", self.token()),
                12 => {
                    let before = ["x", ""][self.mixer.next(2)].to_owned() + &["ey", "Jabcdefgh"].concat();
                    format!(" {before}{}{} ", ["\u{212a}", "\u{17f}"][self.mixer.next(2)], self.token())
                }
                _ => {
                    let len = self.long();
                    self.chars(len, b"abcdefghijlmno    \n")
                }
            }
        }

        fn text(&mut self, depth: usize) -> String {
            (0..1 + self.mixer.next(4))
                .map(|_| if depth == 0 || self.mixer.next(5) < 3 { self.piece() } else { self.document(depth - 1) })
                .collect()
        }

        fn document(&mut self, depth: usize) -> String {
            let name = ["note", "text", "password"][self.mixer.next(3)];
            // an END line alone would be a secret's value like any other
            let object = serde_json::json!({ name: self.text(depth) + "and more", "next": self.text(depth.min(1)), "n": [1, null] });
            format!(" {object}\n")
        }
    }

    #[test]
    fn audit_42_generated_texts_keep_nothing_that_the_whole_text_path_removes() {
        let none = Known::new(&STD_RULES);
        let (mut wrong, mut removed) = (Vec::new(), 0);
        for round in 1..=12u64 {
            let mixer = Mixer(round.wrapping_mul(0xA24B_AED4_963E_E407));
            let mut writer = Writer { mixer, secrets: Vec::new(), values: Vec::new() };
            let boundary = WINDOW_BYTES - MIN_OVERLAP_BYTES * writer.mixer.next(2);
            let mut text = plain_lines(boundary - [10, 100, 5_000, 50_000][writer.mixer.next(4)]);
            while text.len() < boundary + 30_000 {
                text += &writer.text(3);
                text += "\n";
            }
            for value in writer.values.clone() {
                text += &format!("again {value}\n");
            }
            text += &plain_lines(9_000);

            let at = format!("round {round}, {} bytes", text.len());
            let expected = buffered(&text, &buffered(&text, &none).1).0;
            let mut learned = Known::new(&STD_RULES);
            discover_stream(PlainSource::new(&text), &mut learned).unwrap_or_else(|e| panic!("{at}: {e}"));
            let (out, _) = windowed(&text, &learned, &at).unwrap_or_else(|e| panic!("{at}: {e}"));
            if !redacts_at_least(&out, &expected) {
                wrong.push(format!("{at}: windows keep more"));
            }
            let gone: Vec<_> = writer.secrets.iter().filter(|secret| !expected.contains(secret.as_str())).collect();
            let left = gone.iter().filter(|secret| out.contains(secret.as_str())).count();
            if left > 0 {
                wrong.push(format!("{at}: windows keep {left} of {} secrets", gone.len()));
            }
            removed += gone.len();
        }
        assert!(wrong.is_empty(), "{} are wrong:\n{}", wrong.len(), wrong.join("\n"));
        assert!(removed > 500, "only {removed} secrets are removed");
    }

    /// What is wrong in `text` when all passes have to take it, and leave nothing that the buffered path redacts.
    fn refused_or_kept(text: &str, known: &Known, exact: bool) -> Option<String> {
        let expected = buffered(text, known).0;
        match windowed(text, known, "a text that no pass may refuse") {
            Err(e) => Some(format!("refused: {e}")),
            Ok((out, _)) if !redacts_at_least(&out, &expected) => Some("keeps what the buffered path redacts".into()),
            Ok((out, _)) => (exact && out != expected).then(|| "redacts more than the buffered path".into()),
        }
    }

    /// Lengths of a token with which it almost fills a window: together with `before`, all but a few bytes, and less.
    fn lengths_of_almost_a_window(before: &str, levels: usize) -> Vec<usize> {
        let whole = WINDOW_BYTES - before.len();
        // the same in a string, with fewer of them
        let near = (0..=12).step_by(1 + 6 * levels).map(|less| whole - less);
        [61_800, 63_600].into_iter().chain(near).collect()
    }

    fn token_of(len: usize) -> String {
        let token = token([len - 72, 40, 30]);
        assert_eq!(token.len(), len);
        token
    }

    #[test]
    fn audit_42_a_named_token_that_almost_fills_a_window_is_redacted_with_what_follows_it() {
        let none = Known::new(&STD_RULES);
        let mut wrong = Vec::new();
        for (before, after) in [
            ("Authorization: Bearer ", ".word there"),
            ("Authorization: Bearer ", " there"),
            ("client_secret=", ".word there"),
            ("client_secret=", "/more==/words there"),
            ("https://svc:", "@db.internal/app there"),
        ] {
            for levels in 0..2 {
                for len in lengths_of_almost_a_window(before, levels) {
                    let text = inside_strings(&format!("{before}{}{after}", token_of(len)), levels);
                    let text = [&plain_lines(3_000), &text, "\n", &plain_lines(9_000)].concat();
                    if let Some(e) = refused_or_kept(&text, &none, true) {
                        wrong.push(format!("{len} bytes between {before:?} and {after:?}, {levels} strings deep: {e}"));
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn audit_42_the_password_after_a_token_that_almost_fills_a_window_is_redacted() {
        let none = Known::new(&STD_RULES);
        let secret = ["a7", "b2c"].concat();
        let mut wrong = Vec::new();
        for levels in 0..2 {
            for len in lengths_of_almost_a_window("https://", levels) {
                let url = format!("https://{}:{secret}@db.internal/app there", token_of(len));
                let text = [&plain_lines(3_000), &inside_strings(&url, levels), "\n", &plain_lines(9_000)].concat();
                assert!(!buffered(&text, &none).0.contains(&secret));
                let at = format!("a URL's user of {len} bytes, {levels} strings deep");
                if push_scrub(&text, &none).1.contains(&secret) {
                    wrong.push(format!("{at}: the password is written"));
                } else if let Some(e) = refused_or_kept(&text, &none, false) {
                    wrong.push(format!("{at}: {e}"));
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// What comes after the header in the string is gone, so it is no reason to refuse the text, in any of the passes.
    #[test]
    fn audit_42_a_key_without_an_end_line_is_not_refused_for_what_comes_after_it() {
        let none = Known::new(&STD_RULES);
        let long = ["q7Rt", "Zk29"].concat().repeat(9_000);
        let short = ["b8Tn", "c3d1", "Kp5y"].concat();
        let mut wrong = Vec::new();
        for (case, after) in [
            ("a field with a long value", format!("client_secret={long}")),
            ("a long value in a header", format!("Authorization: Bearer {long}")),
            ("a long API key", format!("sk-{long}")),
            ("a long password in a URL", format!("https://svc:{long}@db.internal/app")),
            ("a name far from its value", format!("client_secret{}= {short}", " ".repeat(70_000))),
        ] {
            let key = [&armor("BEGIN"), "\n", &make_b64_lines(5, 64, 1), &after, "\n"].concat();
            for levels in 1..=2 {
                for start in [1, 40_000, WINDOW_BYTES - 500] {
                    let text = |note: &str, next: &str| {
                        let object = serde_json::json!({ "note": note, "next": format!("client_secret={next}") }).to_string();
                        [&plain_lines(start), &inside_strings(&object, levels - 1), "\n", &plain_lines(9_000)].concat()
                    };
                    let (plain, at) = (text(&key, &mixed()), format!("{case}, {levels} strings deep, at {start}"));
                    let (out, learned) = match windowed(&plain, &none, &at) {
                        Ok(done) => done,
                        Err(e) => {
                            wrong.push(format!("{at}: {e}"));
                            continue;
                        }
                    };
                    assert_same(&out, &text("[REDACTED:PRIVATE_KEY]", "[REDACTED:SECRET]"), &at);
                    assert_eq!(values(&learned).into_iter().collect::<Vec<_>>(), [mixed()], "{at}");
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// The rules read the text after an image by itself, so a header before the image has no part in the key after it.
    #[test]
    fn audit_42_a_key_after_an_image_is_redacted_whatever_header_is_before_the_image() {
        let none = Known::new(&STD_RULES);
        let (begin, end) = (armor("BEGIN"), armor("END"));
        let image = "data:image/png;base64,iVBORw0KGgo=";
        let lines = make_b64_lines(20, 64, 1);
        let line = lines.lines().next().unwrap();
        let mut wrong = Vec::new();
        for (case, after) in [
            ("a key", key(&lines)),
            // something has to be between the two, so the key goes on to the second END line
            ("a key with an END line right after its header", format!("{begin}{end}\n{lines}{end}")),
        ] {
            for gap in [3_000, 70_000] {
                for start in [1, 30_000, 61_000, WINDOW_BYTES - 20] {
                    let text = format!("{begin} {} {image} {after} there\n", plain_lines(gap));
                    let text = [plain_lines(start), text, plain_lines(9_000)].concat();
                    assert!(!buffered(&text, &none).0.contains(line));
                    let at = format!("{case}, {gap} bytes after a header, at {start}");
                    if push_scrub(&text, &none).1.contains(line) {
                        wrong.push(format!("{at}: lines of the key are written"));
                    } else if let Some(e) = refused_or_kept(&text, &none, false) {
                        wrong.push(format!("{at}: {e}"));
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// In a string that never ends the escape before a token is text, and its last letter makes the token none. What
    /// looks like the token's last part has the start of the header in it.
    #[test]
    fn audit_42_a_key_right_after_a_long_token_is_redacted_when_the_string_never_ends() {
        let none = Known::new(&STD_RULES);
        let lines = make_b64_lines(1_100, 64, 1);
        let line = lines.lines().next().unwrap();
        let mut wrong = Vec::new();
        for len in [6_144, 30_000, 70_000] {
            for start in [1, 30_000, 61_000, WINDOW_BYTES - 20] {
                let body = format!("\n{}{}\n", token([40, len, 30]), key(&lines));
                let quoted = serde_json::to_string(&body).unwrap();
                let text = [&plain_lines(start), "{\"note\":", &quoted[..quoted.len() - 1], "\n", &plain_lines(9_000)].concat();
                assert!(!buffered(&text, &none).0.contains(line));
                let at = format!("a token of {len} characters, at {start}");
                if push_scrub(&text, &none).1.contains(line) {
                    wrong.push(format!("{at}: lines of the key are written"));
                } else if let Some(e) = refused_or_kept(&text, &none, false) {
                    wrong.push(format!("{at}: {e}"));
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// An END line ends a key wherever the window does, so there is no more to wait for.
    #[test]
    fn audit_42_a_key_may_end_with_the_window() {
        let none = Known::new(&STD_RULES);
        for levels in 0..=2 {
            let text = |more: usize| {
                let body = format!("{}{}\n", make_b64_lines(900, 64, 1), make_b64_lines(1, more, 2).trim_end());
                inside_strings(&format!("{}\nthen client_secret={}\n", key(&body), mixed()), levels)
            };
            let len = |text: &str| text.find(&armor("END")).unwrap() + armor("END").len() - text.find(&armor("BEGIN")).unwrap();
            let less = WINDOW_BYTES - len(&text(1));
            for more in less - 1..=less + 3 {
                for start in [1, 40_000, 61_000] {
                    let text = [&plain_lines(start), &text(more), "\n", &plain_lines(9_000)].concat();
                    let at = format!("{} bytes, {levels} strings deep, at {start}", len(&text));
                    assert_long_as_buffered(&text, &none, &at);
                }
            }
        }
    }

    /// A key's END line may run into the name of a value, with a token inside the key.
    #[test]
    fn audit_42_a_key_that_runs_into_a_name_is_redacted_to_its_end() {
        let none = Known::new(&STD_RULES);
        let lines = make_b64_lines(200, 64, 1);
        let line = lines.lines().next().unwrap();
        for len in [45_000, 61_600, 62_500, 64_000, 65_300, 70_000] {
            let body = format!("{}\n{lines}", token([len - 13_000, 40, 43]));
            for (case, after) in [
                ("a value", format!("client_secret={} there", mixed())),
                ("a long value", format!("client_secret={} there", token_of(30_000))),
                ("a URL", format!("https://svc:{}@db.internal/app there", mixed())),
            ] {
                for levels in 0..=2 {
                    for start in [1, 40_000] {
                        let text = inside_strings(&format!("{}{after}\nthen", key(&body)), levels);
                        let text = [&plain_lines(start), &text, "\n", &plain_lines(9_000)].concat();
                        let at = format!("{case} after {len} bytes, {levels} strings deep, at {start}");
                        assert!(!push_scrub(&text, &none).1.contains(line), "{at}: lines of the key are written");
                        assert_eq!(refused_or_kept(&text, &none, true), None, "{at}");
                    }
                }
            }
        }
    }

    /// While an object is open its strings are a part of the text around it, and a key may go on into one of them.
    #[test]
    fn audit_42_a_token_after_a_header_is_redacted_when_an_object_comes_next() {
        let none = Known::new(&STD_RULES);
        let (begin, end) = (armor("BEGIN"), armor("END"));
        let (first, second) = (token_of(6_144), token([24, 32, 20]));
        let quoted = format!("\"\\n{first}{begin}\"");
        for start in [1, 30_000, 40_000, 55_000] {
            for long in [100, 60_000, 100_000] {
                let object = format!("{{\"a\":\"{end}\",\"password\":\"{}\"}}", plain_lines(long).trim_end().replace('\n', " "));
                let text = [&plain_lines(start), &quoted, &second, "\n", &object, "\n", &plain_lines(9_000)].concat();
                let at = format!("a password of {long} bytes, at {start}");
                assert!(!buffered(&text, &none).0.contains(&second), "{at}");
                assert!(!push_scrub(&text, &none).1.contains(&second), "{at}: the token is written");
                assert_eq!(refused_or_kept(&text, &none, false), None, "{at}");
            }
        }
    }

    /// The buffered path finds no key where a token goes on into the header, and learns what is after it.
    #[test]
    fn audit_42_what_is_in_a_key_that_a_token_hides_is_learned() {
        let none = Known::new(&STD_RULES);
        let lines = make_b64_lines(1_100, 64, 1);
        for start in [1, 40_000, 61_400] {
            let body = format!("{lines}client_secret={}\n{lines}", mixed());
            let text = [&plain_lines(start), &token([24, 32, 20]), &key(&body), "\n", &mixed(), "\n", &plain_lines(9_000)].concat();
            assert!(!buffered(&text, &buffered(&text, &none).1).0.contains(&mixed()), "at {start}");
            let (_, learned) = windowed(&text, &none, "a hidden key").unwrap();
            assert!(!push_scrub(&text, &learned).1.contains(&mixed()), "at {start}: it is written after the key");
        }
    }

    /// A header right before an END line has the next one, whatever is between the two, also when a value that is skipped
    /// ends in a header that has the first of them.
    #[test]
    fn audit_42_a_header_right_before_an_end_line_has_the_next_after_a_skipped_value() {
        let none = Known::new(&STD_RULES);
        let (begin, end) = (armor("BEGIN"), armor("END"));
        let lines = make_b64_lines(5, 64, 1);
        for start in [1, 40_000] {
            for long in [60_000, 100_000] {
                let secret = format!("{} {begin}", plain_lines(long).trim_end());
                let next = format!("{begin}{end}\n{lines}{begin}{end} there");
                let object = serde_json::json!({ "a": { "password": secret, "next": next }, "n": 1 }).to_string();
                let text = [&plain_lines(start), &object, "\n", &plain_lines(9_000)].concat();
                let at = format!("a password of {long} bytes, at {start}");
                let line = lines.lines().next().unwrap();
                assert!(!buffered(&text, &none).0.contains(line), "{at}");
                assert!(!push_scrub(&text, &none).1.contains(line), "{at}: lines of the key are written");
                assert_eq!(refused_or_kept(&text, &none, false), None, "{at}");
            }
        }
    }

    /// A window that starts with a name does not have what was before it, which may turn the match away. A key that starts
    /// in the value is redacted then, and so is the value.
    #[test]
    fn audit_42_a_key_in_a_value_is_redacted_when_the_window_starts_with_its_name() {
        let none = Known::new(&STD_RULES);
        let lines = make_b64_lines(1_100, 64, 1);
        let line = lines.lines().next().unwrap();
        let named = format!("client_secret={}{}", mixed(), key(&lines));
        for before in ["", "x", "\\n", "\n", "/", "./"] {
            for levels in 0..=2 {
                for start in [1, 40_000, 61_430, WINDOW_BYTES - 30] {
                    let whole = inside_strings(&format!("{before}{named}\nthen"), levels);
                    for text in [whole.as_str(), &whole[..whole.len() - 3 * levels]] {
                        let text = [&plain_lines(start), text, "\n", &plain_lines(9_000)].concat();
                        let at = format!("after {before:?}, {levels} strings deep, at {start}");
                        assert_eq!(refused_or_kept(&text, &none, false), None, "{at}");
                        let kept = buffered(&text, &none).0.contains(line);
                        assert!(kept || !push_scrub(&text, &none).1.contains(line), "{at}: lines of the key are written");
                    }
                }
            }
        }
    }

    /// A token that is a part of a name starts with it, and both may start with a window after a letter that counts.
    #[test]
    fn audit_42_a_token_and_the_value_it_names_are_both_redacted_at_the_start_of_a_window() {
        let none = Known::new(&STD_RULES);
        for len in [200, 6_144, 30_000, 61_000] {
            let named = format!("{}Token: {} there", token_of(len), mixed());
            for before in ["\n", "\\n", "x"] {
                for levels in 0..=2 {
                    let whole = inside_strings(&format!("{before}{named}\nthen"), levels);
                    let at = whole.find(&["ey", "J"].concat()).unwrap();
                    for text in [whole.as_str(), &whole[..whole.len() - 3 * levels]] {
                        for start in some_starts(at, levels) {
                            let text = [&plain_lines(start), text, "\n", &plain_lines(9_000)].concat();
                            let at = format!("{len} bytes after {before:?}, {levels} strings deep, at {start}");
                            assert_eq!(refused_or_kept(&text, &none, false), None, "{at}");
                        }
                    }
                }
            }
        }
    }

    /// What names a value, or is a part of one, is still there when a token leaves no place to cut the window.
    #[test]
    fn audit_42_a_value_that_a_token_is_a_part_of_goes_with_it() {
        let none = Known::new(&STD_RULES);
        let start = ["ab7", "c9."].concat();
        for (before, after) in [("https://svc:", ".x@db.internal/app"), ("client_secret=", "/more there"), ("Authorization: Bearer ", " there")] {
            for len in [30_000, 61_800, 65_500, 70_000] {
                for levels in 0..=2 {
                    let text = inside_strings(&format!("{before}{start}{}{after}\nthen", token_of(len)), levels);
                    let text = [&plain_lines(3_000), &text, "\n", &plain_lines(9_000)].concat();
                    let at = format!("{len} bytes after {before:?}, {levels} strings deep");
                    let (out, _) = windowed(&text, &none, &at).unwrap_or_else(|e| panic!("{at}: {e}"));
                    assert!(!out.contains(&start), "{at}: the start of the value is written");
                    assert_same(&out, &buffered(&text, &none).0, &at);
                }
            }
        }
    }

    /// The first letters of a header right after a token are the token's last, so that the buffered path keeps the lines of
    /// the key. It redacts them in a string that never ends, where the token is none. A window that cannot know which it is
    /// redacts both.
    #[test]
    fn audit_42_a_header_right_after_a_token_is_seen_wherever_a_window_ends() {
        let none = Known::new(&STD_RULES);
        let lines = make_b64_lines(300, 64, 1);
        for (len, levels) in [(6_144, 1), (30_000, 2), (65_400, 1), (70_000, 2)] {
            let token = token_of(len);
            for (case, after) in [("a key", key(&lines)), ("a header that is only named", format!("{} is one ", armor("BEGIN")))] {
                let whole = inside_strings(&format!("\n{token}{after}"), levels);
                let header = whole.find(&armor("BEGIN")).unwrap();
                for (i, more) in [0, 1, 10, 11, 20, 27, 28].into_iter().enumerate() {
                    // as a whole string, and as one that never ends, where the letter before the token makes it none
                    for text in [whole.as_str(), &whole[..whole.len() - 3 * levels]] {
                        let start = some_starts(header + more, i)[i % 2];
                        let text = [&plain_lines(start), text, "\n", &plain_lines(9_000)].concat();
                        let at = format!("{case} after {len} bytes, {levels} strings deep, {more} bytes of it in the window");
                        let expected = buffered(&text, &none).0;
                        let (out, _) = windowed(&text, &none, &at).unwrap_or_else(|e| panic!("{at}: {e}"));
                        assert!(redacts_at_least(&out, &expected), "{at}: windows keep more");
                    }
                }
            }
        }
    }

    /// The scrubbers drop the rest of a string for a key that may be none in the buffered path, which learns what is
    /// there. It may come again after the string.
    #[test]
    fn audit_42_what_is_dropped_after_a_key_is_still_learned() {
        let none = Known::new(&STD_RULES);
        let begin = armor("BEGIN");
        let long = ["q7Rt", "Zk29"].concat().repeat(9_000);
        for (case, between) in [
            ("nothing", String::new()),
            ("another header", format!("{begin} is one, {} ", plain_lines(30_000))),
            ("a long value", format!("client_secret={long} ")),
            ("a long token", format!("see {} ", token_of(70_000))),
            ("JSON with a key too long to judge", format!("{{\"{}\":1}} ", "a".repeat(70_000))),
        ] {
            for levels in 1..=2 {
                for start in [1, 40_000, WINDOW_BYTES - 500] {
                    let after = if between.contains('{') { String::new() } else { format!("{between}client_secret={} there", mixed()) };
                    let line = make_b64_lines(1, 64, 1);
                    let note = format!("{begin}\n{line}!! client_secret={} {between}{after}{}", mixed(), " and words".repeat(7_000));
                    let text = [&plain_lines(start), &inside_strings(&note, levels), "\n", &mixed(), "\n", &plain_lines(9_000)].concat();
                    let at = format!("{case}, {levels} strings deep, at {start}");
                    let (out, learned) = windowed(&text, &none, &at).unwrap_or_else(|e| panic!("{at}: {e}"));
                    assert!(values(&learned).contains(mixed().as_str()), "{at}: not learned");
                    assert!(out.contains("[REDACTED:PRIVATE_KEY]") && !out.contains("!!"), "{at}");
                    let (_, out) = push_scrub(&text, &learned);
                    assert!(!out.contains(&mixed()), "{at}: it is written after the string");
                }
            }
        }
    }

    /// An image ends the text that a header is in, so the header has no part in what comes after it. Where another letter
    /// than an ASCII one leaves open whether this is an image, all through the next END line is redacted.
    #[test]
    fn audit_42_an_image_ends_the_text_of_a_header() {
        let none = Known::new(&STD_RULES);
        let begin = armor("BEGIN");
        for (case, image) in [
            ("an image", "data:image/png;base64,iVBORw0KGgo=".to_owned()),
            ("a long image", format!("data:image/png;base64,{}", "QUJD".repeat(30_000))),
            ("an END line in an image", format!("data:image/png;base64,QUJD{}", armor("END"))),
            ("what is no image", "data:image/png and more".to_owned()),
            ("an image with other letters", "data:image/é,QUJD".to_owned()),
            ("what is no image for a blank of another kind", "data:image/\u{3000},QUJD".to_owned()),
            ("an image after a word", "xdata:image/data:image/png;base64,QUJD".to_owned()),
        ] {
            for gap in [100, 70_000] {
                for start in [1, 30_000, WINDOW_BYTES - 20] {
                    let text = format!("{begin} {} {image} {} there\n", plain_lines(gap), key(&make_b64_lines(20, 64, 1)));
                    let text = [&plain_lines(start), &text, "client_secret=", &mixed(), "\n", &plain_lines(9_000)].concat();
                    let at = format!("{case}, {gap} bytes after a header, at {start}");
                    if !image.is_ascii() {
                        assert_eq!(refused_or_kept(&text, &none, false), None, "{at}");
                    } else {
                        assert_long_as_buffered(&text, &none, &at);
                    }
                }
            }
        }
    }

    #[test]
    fn audit_42_keys_of_every_label_and_line_end_are_one_marker() {
        let none = Known::new(&STD_RULES);
        let edge = |edge: &str, label: &str, rest: &str| ["-----", edge, " ", label, "PRIVATE ", "KEY", rest, "-----"].concat();
        for (i, (label, end, rest)) in [
            ("RSA ", "RSA ", ""),
            ("OPENSSH ", "OPENSSH ", ""),
            ("ENCRYPTED ", "ENCRYPTED ", ""),
            ("PGP ", "PGP ", " BLOCK"),
            ("EC ", "", ""),
            ("A1 B2 C3 ", "D4 E5 ", ""),
        ]
        .into_iter()
        .enumerate()
        {
            let (begin, end) = (edge("BEGIN", label, rest), edge("END", end, rest));
            for (j, brk) in ["\r\n", "\\r\\n", "\\\\r\\\\n", "\r"].into_iter().enumerate() {
                let lines = make_b64_lines(1_500, 64, 7).replace('\n', brk);
                for ended in [true, false] {
                    // without an END line the rest of a string goes, which has a test of its own
                    let levels = if ended { (i + j) % 3 } else { 0 };
                    let key = [begin.as_str(), brk, &lines, if ended { &end } else { "" }].concat();
                    let text = inside_strings(&format!("{key}{brk}then client_secret={}\n", mixed()), levels);
                    let more = [0, 1, 2, 64, 65, 4_096][(i + 2 * j) % 6];
                    let start = WINDOW_BYTES - begin.len() - more - 10 * levels;
                    let text = [&plain_lines(start), &text, "\n", &plain_lines(9_000)].concat();
                    let at = format!("{label:?} with {brk:?}, ended: {ended}, {levels} strings deep, {more} bytes in the window");
                    assert_long_as_buffered(&text, &none, &at);
                }
            }
        }
    }

    #[test]
    fn audit_42_keys_behind_a_name_are_one_marker_with_it() {
        let none = Known::new(&STD_RULES);
        for (i, (before, after)) in
            [("PRIVATE_KEY=\"", "\""), ("PRIVATE_KEY='", "'"), ("private_key: ", ""), ("key = ", ""), ("https://svc:", "@db.internal/app")]
                .into_iter()
                .enumerate()
        {
            for brk in ["\n", "\\n"] {
                let key = key(&make_b64_lines(1_500, 64, 7)).replace('\n', brk);
                for levels in 0..=2 {
                    let text = inside_strings(&format!("{before}{key}{after}\nthen client_secret={}\n", mixed()), levels);
                    let start = [1, 61_440, WINDOW_BYTES - 15, WINDOW_BYTES - 40, WINDOW_BYTES - 60][(i + levels) % 5];
                    let text = [&plain_lines(start), &text, "\n", &plain_lines(9_000)].concat();
                    assert_long_as_buffered(&text, &none, &format!("{before:?} with {brk:?}, {levels} strings deep, at {start}"));
                }
            }
        }
    }

    #[test]
    fn audit_42_keys_and_tokens_are_one_marker_at_any_depth() {
        let none = Known::new(&STD_RULES);
        for levels in 4..=8 {
            for (case, long) in [("a key", key(&make_b64_lines(1_000, 64, 1))), ("a token", token([70_000, 40, 43]))] {
                let start = [1, 40_000, WINDOW_BYTES - 40, WINDOW_BYTES - 200][levels % 4];
                let text = inside_strings(&format!("see {long}\nthen client_secret={}\n", mixed()), levels);
                let text = [&plain_lines(start), &text, "\n", &plain_lines(9_000)].concat();
                assert_long_as_buffered(&text, &none, &format!("{case}, {levels} strings deep, at {start}"));
            }
        }
    }

    /// The distance to the END line counts in the string that has the key, not in the text, where the escapes are longer.
    #[test]
    fn audit_42_escapes_do_not_make_an_end_line_too_far_away() {
        const FAR: usize = super::super::STREAM_SMALL_STRING_BYTES;
        let none = Known::new(&STD_RULES);
        let key = key(&make_b64_lines(4_030, 64, 1));
        assert!(key.len() < FAR);
        for levels in 1..=3 {
            let text = inside_strings(&format!("{key}\nthen client_secret={}\n", mixed()), levels);
            assert!(text.len() > FAR);
            let text = [&plain_lines(40_000), &text, "\n", &plain_lines(9_000)].concat();
            assert_long_as_buffered(&text, &none, &format!("{levels} strings deep"));
        }
    }

    #[test]
    fn audit_42_edges_spelled_with_escapes_are_found_wherever_a_window_ends() {
        let none = Known::new(&STD_RULES);
        let key: String = key(&make_b64_lines(1_100, 64, 1))
            .chars()
            .map(|c| if c == '\n' || c == '-' || c == 'E' { format!("\\u{:04x}", u32::from(c)) } else { c.to_string() })
            .collect();
        let object = format!("{{\"note\":\"{key} then client_secret={}\",\"n\":1}}", mixed());
        for levels in 0..=2 {
            let text = inside_strings(&object, levels);
            for more in [3, 30, 100, 150, 200, 300, 1_000, 5_000] {
                let text = [&plain_lines(WINDOW_BYTES - more), &text, "\n", &plain_lines(9_000)].concat();
                assert_long_as_buffered(&text, &none, &format!("{} strings deep, {more} bytes in the window", levels + 1));
            }
        }
    }

    /// Of what a key has between its first and its last line only a credential that is no piece of it is learned.
    #[test]
    fn audit_42_nothing_inside_a_key_is_learned() {
        let none = Known::new(&STD_RULES);
        let long = ["q7Rt", "Zk29"].concat().repeat(9_000);
        let token = token([6_144, 40, 43]);
        for (case, inside, value) in [
            ("a field", format!("client_secret={}", mixed()), Some(mixed())),
            ("a URL", format!("https://svc:{}@db.internal/app", mixed()), Some(mixed())),
            ("a token", token.clone(), Some(token)),
            ("a field with a value over a window long", format!("client_secret={long}"), None),
            ("an API key over a window long", format!("sk-{long}"), None),
        ] {
            for (i, (before, after)) in [(5, 1_100), (600, 600), (1_100, 5)].into_iter().enumerate() {
                let key = key(&[&make_b64_lines(before, 64, 1), inside.as_str(), "\n", &make_b64_lines(after, 64, 1)].concat());
                for levels in 0..=2 {
                    let start = [1, 30_000, WINDOW_BYTES - 100][(i + levels) % 3];
                    let text = |key: &str| {
                        [&plain_lines(start), &inside_strings(&format!("{key}\nthen"), levels), "\n", &plain_lines(9_000)].concat()
                    };
                    let at = format!("{case} after {before} lines, {levels} strings deep, at {start}");
                    let (out, learned) = windowed(&text(&key), &none, &at).unwrap_or_else(|e| panic!("{at}: {e}"));
                    assert_same(&out, &text("[REDACTED:PRIVATE_KEY]"), &at);
                    let lengths: Vec<_> = learned.entries().iter().map(|(v, kind)| (v.len(), *kind)).collect();
                    assert!(values(&learned) == value.as_deref().into_iter().collect(), "{at}: {lengths:?}");
                }
            }
        }
    }

    /// Long known values make the overlap wider, and one over 32 KiB is found by reading ahead as well.
    #[test]
    fn audit_42_keys_and_tokens_next_to_long_known_values_are_redacted() {
        let value = |len: usize| ["w5Xy", "9-Zq"].concat().repeat(len / 8);
        let (key, token) = (key(&make_b64_lines(1_100, 64, 2)), token([70_000, 40, 43]));
        for (n, len) in [10_000, 20_000, 40_000].into_iter().enumerate() {
            let mut known = Known::new(&STD_RULES);
            known.learn(&value(len), "SECRET");
            let value = value(len);
            for (i, (case, text)) in [
                ("a key before one", format!("{key} {value}\n")),
                ("a key after one", format!("{value} {key}\n")),
                ("a token before one", format!("see {token} {value} there\n")),
                ("a token after one", format!("see {value} Authorization: Bearer {token} there\n")),
            ]
            .into_iter()
            .enumerate()
            {
                for levels in 0..=2 {
                    let start = [1, 20_000, 33_000, 45_000, 61_000, 65_500][(n + i + 2 * levels) % 6];
                    let text = inside_strings(&format!("{text}client_secret={}\n", mixed()), levels);
                    let text = [&plain_lines(start), &text, "\n", &plain_lines(70_000)].concat();
                    assert_long_as_buffered(&text, &known, &format!("{case} of {len} bytes, {levels} strings deep, at {start}"));
                }
            }
        }
    }

    /// The value of a JSON line comes from another source, which decodes it, and is pulled in parts of any size.
    #[test]
    fn audit_42_json_lines_and_small_pulls_redact_what_the_text_does() {
        let none = Known::new(&STD_RULES);
        let (key, token) = (key(&make_b64_lines(1_100, 64, 1)), token([70_000, 40, 43]));
        for (i, start) in [1, 40_000, WINDOW_BYTES - 40, WINDOW_BYTES - 15].into_iter().enumerate() {
            let object = serde_json::json!({ "note": format!("{key}\nthen {token} there"), "n": 1 });
            let text = format!("{}é {key}\n{object}\nsee {token} 🦀\n{}", plain_lines(start), plain_lines(9_000));
            let expected = buffered(&text, &none).0;
            let line = serde_json::to_string(&text).unwrap();
            let raw = &line.as_bytes()[1..line.len() - 1];
            let budget = VerifyBudget::new(raw.len() * 4 + 65_536);
            let mut learned = Known::new(&STD_RULES);
            discover_stream(JsonInnerSource::new(raw), &mut learned).unwrap();
            assert!(learned.entries().is_empty(), "at {start}");
            let mut out = Vec::new();
            scrub_stream(JsonInnerSource::new(raw), &none, Sink::Raw, &budget, &mut out).unwrap();
            assert_same(&String::from_utf8(out).unwrap(), &expected, &format!("push at {start}"));

            let step = [1, 13, 997, 65_536][i];
            let mut state = WindowScrubState::new(JsonInnerPullSource::new(1, line.len() - 1));
            let (mut pulled, mut done) = (vec![b'"'], false);
            while !done {
                let mut chunk = Vec::new();
                done = state.pull_json_escaped(&line, &none, &budget, &mut chunk, step).unwrap();
                pulled.extend_from_slice(&chunk);
            }
            pulled.push(b'"');
            let pulled: String = serde_json::from_slice(&pulled).unwrap();
            assert_same(&pulled, &expected, &format!("pulls of {step} bytes at {start}"));
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn audit_42_reading_ahead_for_tokens_in_strings_is_linear_in_the_text() {
        let start = ["ey", "J"].concat();
        for (case, unit) in [
            ("starts of tokens", start.clone()),
            ("long starts of tokens", format!("{start}{} ", "q7RtZk29".repeat(9_000))),
            ("tokens without a last part", format!("{} ", token([70_000, 70_000, 43]).rsplit_once('.').unwrap().0)),
            ("starts of tokens after headers", format!("{}\n{start}aaaa ", armor("BEGIN"))),
        ] {
            for levels in 1..=3 {
                let work = |len: usize| work(&inside_strings(&unit.repeat(len / unit.len() + 1), levels));
                let (short, long) = (work(300_000), work(1_200_000));
                // the text and each string in it is read ahead by itself
                let most = 2.5 + levels as f64;
                assert!(long.iter().all(|&n| n < most), "{case}, {levels} strings deep: {long:?} bytes read for each, not {most}");
                let grows = short.iter().zip(&long).any(|(short, long)| *long > 1.4 * short);
                assert!(!grows, "{case}, {levels} strings deep: {short:?}, then {long:?} bytes read for each");
            }
        }
    }

    /// Writes the JSON of tool calls: records in a list, as an API returns them.
    struct Records(u64);

    impl Records {
        /// splitmix64: the same records on every run
        fn below(&mut self, n: usize) -> usize {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            ((z ^ (z >> 31)) % n as u64) as usize
        }

        fn word(&mut self) -> &'static str {
            const WORDS: [&str; 16] = [
                "file", "change", "server", "client", "request", "index", "segment", "window", "buffer", "cursor", "record",
                "column", "handler", "module", "release", "the",
            ];
            WORDS[self.below(WORDS.len())]
        }

        fn record(&mut self) -> serde_json::Value {
            serde_json::json!({
                "id": self.below(1_000_000),
                "name": format!("{} {}", self.word(), self.word()),
                "path": format!("src/{}/{}.rs", self.word(), self.word()),
                "status": self.word(),
                "tags": [self.word(), self.word(), self.word()],
                "metrics": { "count": self.below(10_000), "ratio": self.below(1000) as f64 / 1000.0 },
                "owner": { "login": self.word(), "team": { "members": [{ "id": self.below(99), "role": self.word() }] } },
                "active": self.below(2) == 0,
                "parent": null,
            })
        }

        /// Valid nested JSON of about `len` bytes.
        fn dense(&mut self, len: usize) -> serde_json::Value {
            let (mut items, mut size) = (Vec::new(), 40);
            while size < len {
                let item = self.record();
                size += item.to_string().len() + 1;
                items.push(item);
            }
            serde_json::json!({ "total": items.len(), "items": items })
        }

        /// JSON of about `len` bytes whose strings are JSON, whose strings are JSON again.
        fn stringified(&mut self, len: usize) -> String {
            let (mut items, mut size) = (Vec::new(), 40);
            while size < len {
                let inner = self.dense(900).to_string();
                let middle = serde_json::json!({ "event": self.word(), "attempt": self.below(9), "payload": inner });
                let item = serde_json::json!({ "id": self.below(1_000_000), "body": middle.to_string() });
                size += item.to_string().len() + 1;
                items.push(item);
            }
            serde_json::json!({ "messages": items }).to_string()
        }
    }

    /// The first `max_chars` characters of the whole text, scrubbed.
    fn cut_after_all(text: &str, known: &Known, max_chars: usize, one_line: bool) -> String {
        let found = find(text, &mut known.scratch());
        let mut collector = PrefixCollector::new(max_chars, one_line);
        collector.push_str(apply(text, &found, known).as_deref().unwrap_or(text));
        collector.out
    }

    #[test]
    fn audit_43_a_prefix_searches_a_quarter_of_json_in_json_strings_at_most() {
        let none = Known::new(&STD_RULES);
        let text = Records(43).stringified(200 * 1024);
        let command = format!("curl https://api.example.org/v1 -d '{}' | jq .", Records(43).dense(200 * 1024));
        for (case, text) in [
            ("strings in a list", text.clone()),
            ("all of it in one string", serde_json::json!({ "result": Records(43).stringified(120 * 1024) }).to_string()),
            ("a shell command", command),
        ] {
            assert!((120 * 1024..=STREAM_SMALL_STRING_BYTES).contains(&text.len()), "{case}: {} bytes", text.len());
            for one_line in [false, true] {
                let expected = cut_after_all(&text, &none, 160, one_line);
                SEARCHED.set(0);
                assert_eq!(scrub_text_windowed_prefix_inner(&text, &none, 160, None, one_line).unwrap(), expected);
                let searched = SEARCHED.get();
                assert!(4 * searched <= text.len(), "{case}: the rules searched {searched} bytes of {}", text.len());
            }
        }
    }

    /// Every `step`th way to ask for the start of `text` gives the start of what the whole text becomes.
    fn assert_prefixes(text: &str, known: &Known, step: usize, at: &str) {
        let marker = "<!-- rewritten -->\n";
        let marked = [marker, text].concat();
        let found = find(text, &mut known.scratch());
        let scrubbed = apply(text, &found, known).unwrap_or_else(|| text.to_owned());
        let some = [555, 1_000, 2_345, text.len() / 17, text.len() / 9, text.len() / 3, text.len(), usize::MAX];
        let ways = (0..=400).flat_map(|n| [(n, false), (n, true)]).skip(text.len() % step).step_by(step);
        for (i, (max_chars, one_line)) in ways.chain(some.map(|n| (n, true))).chain(some.map(|n| (n, false))).enumerate() {
            let mut expected = PrefixCollector::new(max_chars, one_line);
            expected.push_str(&scrubbed);
            let (strip, full) = if i % 5 == 2 { (Some(marker), marked.as_str()) } else { (None, text) };
            let out = scrub_text_windowed_prefix_inner(full, known, max_chars, strip, one_line).unwrap();
            assert_same(&out, &expected.out, &format!("{at}: {max_chars} chars, {strip:?}, one line: {one_line}"));
        }
    }

    /// Values learned before: words that rules find nothing in, one over a line's end, one with an escape in JSON.
    fn learned_before() -> Known {
        let mut known = Known::new(&STD_RULES);
        for value in ["plain words\nsome plain", "handler module", "a \"quoted\" word", "é中🦀 pass", &phrase()] {
            known.learn(value, "SECRET");
        }
        known
    }

    /// Texts whose start is redacted in one way or another, all long enough that the first 400 characters are a small part.
    fn texts_to_cut() -> Vec<(String, String)> {
        let mut records = Records(46);
        let (tail, mixed, kind) = (plain_lines(9_000), mixed(), ["PRIVATE", "KEY"].join(" "));
        let log = format!("client_secret={mixed} and more");
        let object = serde_json::json!({
            "id": 7, "password": phrase(), "log": log, "api_key": ["${TOKEN}", word()], "é中": "a \"quoted\" word\n",
            "items": records.dense(7_000), "last": "é中🦀 pass",
        });
        let object = object.to_string();
        let mut texts: Vec<(String, String)> = Vec::new();
        for levels in 0..=4 {
            texts.push((format!("{levels} strings deep"), inside_strings(&object, levels)));
            texts.push((format!("{levels} strings deep, among lines"), format!("see {}\n{tail}", inside_strings(&object, levels))));
        }
        let mut add = |case: &str, text: String| texts.push((case.to_owned(), text));
        add("strings in a list", records.stringified(9_000));
        add("a command", format!("curl -H 'Authorization: Bearer {mixed}{mixed}' -d '{object}' https://api.example.org"));
        add("a command in JSON", serde_json::json!({ "command": format!("curl -d '{object}'"), "n": object }).to_string());
        add("broken at its end", format!("{},}}\n{tail}", &object[..object.len() - 1]));
        add("cut", object[..object.len() * 9 / 10].to_owned());
        add("cut in a string", inside_strings(&object, 1)[..object.len()].to_owned());
        add("the wrong bracket", format!("[{object}}} {tail}"));
        add("a bracket too many", format!("}}]{object}\n{tail}"));
        add("quotes that do not match", format!("don't say \"{}\" \"{object}\n{tail}", word()));
        let image = |field: &str| format!(r#"{{"data":"{log}",{field},"n":{object}}}"#);
        add("an image", image(r#""type":"image""#));
        add("an image by its type", image(r#""media_type":"image\/png""#));
        add("no image", image(r#""type":"text""#));
        let url = format!("data:image/png;base64,{}", make_b64_lines(1, 900, 3).trim());
        add("a data URL", format!("see {url} and {log}\n{tail}"));
        add("a data URL in JSON", serde_json::json!({ "url": url, "note": format!("{url} {log}"), "n": tail }).to_string());
        add("only a data URL", ["data:image/png,", &"q7RtZk29".repeat(1_200)].concat());
        for value in ["${TOKEN}", "process.env.TOKEN", "src/a.rs:12", "[REDACTED:TOKEN]", "****", "8421 7", &mixed.repeat(2), &"0a".repeat(20)] {
            let fields = serde_json::json!({ "password": value, "key": value, "secret_id": value, "token": [value, { "n": value }], "to": object });
            add(&format!("fields with {value}"), fields.to_string());
        }
        add("a name twice", format!(r#"{{"password":"{}","password":"${{P}}","n":{object}}}"#, word()));
        add("an escaped name", format!(r#"{{"pass\u0077ord":"{}","n":{object}}}"#, word()));
        add("a name of serde_json", format!(r#"{{"$serde_json::private::RawValue":"{{\"password\":\"{}\"}}"}} {object}"#, word()));
        add("words in quotes", format!("say \"client\\u005fsecret={mixed}\" or \"client_secret={mixed}\"\n{tail}"));
        for key in [key(&tail[..3_000]), key(&make_b64_lines(30, 64, 1)), format!("-----BEGIN {kind}-----\n{tail}")] {
            add("a key", format!("see {key}\n{tail}"));
            add("a key in JSON", format!("{}\n{tail}", serde_json::json!({ "note": key, "log": log })));
        }
        for before in (100..=170).step_by(14) {
            let filler = &plain_lines(before).replace('\n', ", ")[..before];
            add("a credential over the 160th character", format!("{filler} {log}\n{tail}"));
            add("a field over the 160th character", serde_json::json!({ "a": filler, "password": phrase(), "n": tail }).to_string());
            add("a known value over the 160th character", format!("{filler} handler module \"{}\"\n{tail}", phrase()));
        }
        add("blanks", format!("  \n\t {} x {}\n{tail}", " \n".repeat(1_500), " ".repeat(700)));
        texts
    }

    #[test]
    fn audit_43_prefixes_of_every_length_are_those_of_the_whole_text() {
        let (none, known) = (Known::new(&STD_RULES), learned_before());
        let texts = texts_to_cut();
        // every length for each text, and some with the other values learned
        std::thread::scope(|scope| {
            for thread in 0..4 {
                let (texts, none, known) = (&texts, &none, &known);
                scope.spawn(move || {
                    for (i, (case, text)) in texts.iter().enumerate().skip(thread).step_by(4) {
                        assert!(text.len() > 6_400 && text.len() <= STREAM_SMALL_STRING_BYTES, "{case}: {} bytes", text.len());
                        let [first, second] = if i / 4 % 2 == 0 { [none, known] } else { [known, none] };
                        assert_prefixes(text, first, 1, case);
                        assert_prefixes(text, second, 9, case);
                    }
                });
            }
        });
        let whole = texts.iter().filter(|(_, text)| {
            SEARCHED.set(0);
            scrub_text_windowed_prefix_inner(text, &none, 160, None, false).unwrap();
            SEARCHED.get() > text.len() / 2
        });
        let whole: Vec<&str> = whole.map(|(case, _)| case.as_str()).collect();
        println!("read whole: {whole:?}");
        assert!(whole.len() < texts.len() / 4, "{} of {} texts are read whole: {whole:?}", whole.len(), texts.len());
    }

    /// Two texts that are the same for some thousand bytes, but do not start in the same way when they are scrubbed.
    fn assert_the_end_counts(case: &str, start: &str, ends: [&str; 2], known: &Known) {
        assert!(start.len() > 4_000, "{case}: {} bytes", start.len());
        let tail = plain_lines(30_000);
        let [a, b] = ends.map(|end| [start, end, "\n", &tail].concat());
        assert_ne!(cut_after_all(&a, known, 160, false), cut_after_all(&b, known, 160, false), "{case}: the end changes nothing");
        assert_prefixes(&a, known, 19, case);
        assert_prefixes(&b, known, 19, case);
    }

    #[test]
    fn audit_43_a_prefix_waits_for_the_end_of_a_container() {
        let none = Known::new(&STD_RULES);
        let items = Records(47).dense(5_000).to_string();
        let object = format!(r#"{{"password":"{}","items":{items}"#, word());
        assert_the_end_counts("an object", &object, ["}", ",}"], &none);
        assert_the_end_counts("one that never ends", &object, ["}", ""], &none);
        assert_the_end_counts("a number out of range", &format!(r#"{object},"n":1e9"#), ["}", "99}"], &none);
        let string = |end: &str| inside_strings(&format!("{object}{end}"), 1);
        let (a, b) = (string("}"), string("]"));
        let same = object.len();
        assert_eq!(a[..same], b[..same]);
        assert_the_end_counts("an object in a string", &a[..same], [&a[same..], &b[same..]], &none);
    }

    #[test]
    fn audit_43_a_prefix_waits_for_the_siblings_that_make_an_image() {
        let none = Known::new(&STD_RULES);
        let items = Records(48).dense(5_000).to_string();
        let data = format!(r#""data":"client_secret={}","items":{items}"#, mixed());
        for (case, start, ends) in [
            ("a type", format!("{{{data}"), [r#","type":"image"}"#, r#","type":"text"}"#]),
            ("an escaped type", format!("{{{data}"), [r#","t\u0079pe":"im\u0061ge"}"#, r#","type":"text"}"#]),
            ("a media type", format!("{{{data}"), [r#","mimeType":"image/png"}"#, r#","mimeType":"text/plain"}"#]),
            ("a name twice", format!(r#"{{"type":"image",{data}"#), ["}", r#","type":"text"}"#]),
            ("an object twice", format!(r#"{{"a":{{{data}}}"#), [r#","a":{"type":"image"}}"#, r#","a":{"type":"text"}}"#]),
        ] {
            assert_the_end_counts(case, &start, ends, &none);
        }
    }

    #[test]
    fn audit_43_a_prefix_waits_for_the_end_of_a_string_that_its_name_decides() {
        let none = Known::new(&STD_RULES);
        let value = |name: &str, value: &str| format!(r#"{{"{name}":"{value}"#);
        let (long, hex) = ("a7Rk".repeat(1_250), "0a".repeat(2_500));
        for (case, start, ends) in [
            ("a reference", value("password", &format!("process.env.{long}")), ["\"}", "!\"}"]),
            ("a placeholder", value("password", &format!("${{{long}")), ["}\"}", "\"}"]),
            ("masking", value("password", &"*".repeat(5_000)), ["\"}", "a\"}"]),
            ("a bare key", value("key", &long), ["\"}", " \"}"]),
            ("an identifier", value("secret_id", &hex), ["\"}", "z\"}"]),
            ("a string that never ends", value("password", &long.replace('7', " ")), ["\"}", "\n\"}"]),
        ] {
            assert_the_end_counts(case, &start, ends, &none);
        }
    }

    #[test]
    fn audit_43_a_prefix_waits_for_the_end_of_what_starts_in_it() {
        let none = Known::new(&STD_RULES);
        let words = format!("{}-", word()).repeat(900);
        for (case, start, ends) in [
            ("a key that may be a slug", format!("see {}-{words}", "sk"), ["X", "x"]),
            ("a password in a URL", format!("see https://user:{words}"), ["@example.org", " example.org"]),
            ("a password that is the host", format!("see https://user:{words}x@{words}"), ["y", "x"]),
            ("code after a name", format!("token: {}", "ab1".repeat(1_500)), ["", "("]),
        ] {
            assert_the_end_counts(case, &start, ends, &none);
        }
        let mut known = Known::new(&STD_RULES);
        known.learn(&plain_lines(5_000), "SECRET");
        known.learn(&words, "SECRET");
        let lines = plain_lines(5_000);
        assert_the_end_counts("a known value of many lines", &format!("see:{}", &lines[..4_990]), [&lines[4_990..], "x"], &known);
        let mut two = Known::new(&STD_RULES);
        two.learn(words.trim_end_matches('-'), "SECRET");
        two.learn(&format!("{words}x"), "TOKEN");
        assert_the_end_counts("the longer of two known values", &format!("see {words}"), ["", "x"], &two);
        // in a string, where the value has escapes in the text
        let quoted = serde_json::json!({ "note": format!("see:{lines}"), "n": 1 }).to_string();
        let at = quoted.len() - 20;
        assert_the_end_counts("a known value in a string", &quoted[..at], [&quoted[at..], &quoted[at..].replacen('w', "v", 1)], &known);
    }

    #[test]
    fn audit_43_a_prefix_waits_for_the_end_line_of_a_key() {
        let none = Known::new(&STD_RULES);
        let (start, end) = (format!("see {}\n{}", armor("BEGIN"), plain_lines(5_000)), armor("END"));
        assert_the_end_counts("a key of other lines", &start, [&end, "-----"], &none);
        // what comes between the two is in quotes, but no JSON
        assert_the_end_counts("a key with quotes in it", &start.replace("plain", "\"plain\""), [&end, "-----"], &none);
        let quoted = serde_json::to_string(&start).unwrap();
        let quoted = format!("{{\"note\":{}", &quoted[..quoted.len() - 1]);
        assert_the_end_counts("a key in a string", &quoted, [&format!("{end}\"}}"), "\"}"], &none);
    }

    #[test]
    fn audit_43_a_prefix_waits_for_the_end_of_a_data_url() {
        let none = Known::new(&STD_RULES);
        let url = format!("data:image/png;https://user:{}@example.org/{}", mixed(), "q7RtZk29".repeat(700));
        assert_the_end_counts("a data URL", &format!("see {url}"), [",", ";"], &none);
        assert_the_end_counts("only a data URL", &url, [",", ";"], &none);
        assert_the_end_counts("one in a string", &format!("{{\"url\":\"{url}"), [",\"}", ";\"}"], &none);
    }

    /// Writes documents of all kinds: fields, references, images, credentials, keys and JSON in strings, spelled with and
    /// without escapes, and broken.
    struct Documents(Records);

    impl Documents {
        fn next(&mut self, n: usize) -> usize {
            self.0.below(n)
        }

        fn piece(&mut self) -> String {
            let url = format!("data:image/png;base64,{}", mixed());
            let pieces = [
                word(), phrase(), mixed(), format!("client_secret={}", mixed()), format!("token: \"{}\"", mixed().repeat(2)),
                format!("https://user:{}@example.org", mixed()), "${TOKEN}".into(), "process.env.TOKEN".into(), "src/a.rs:12".into(),
                "[REDACTED:TOKEN]".into(), url, "image".into(), "image/png".into(), "0a".repeat(20), "é中🦀 pass".into(),
                "handler module".into(), armor("BEGIN"), format!("\n{}\n", armor("END")), make_b64_lines(2, 64, 1), "\n \n".into(),
                "{ [ \"".into(), "a \"quoted\" word".into(), plain_lines(200), format!("password {}", mixed()), "key".into(),
                format!("to\u{212a}en={}", mixed()), format!("pa\u{17f}\u{17f}word: {}\n", mixed()), "image_uploaded".into(),
            ];
            pieces[self.next(pieces.len())].clone()
        }

        fn string(&mut self, text: &str) -> String {
            let quoted = serde_json::to_string(text).unwrap();
            match self.next(6) {
                0 => quoted.replace(['e', '='], "\\u0065").replace('a', "\\u0061"),
                _ => quoted,
            }
        }

        fn json(&mut self, depth: usize) -> String {
            const NAMES: [&str; 14] = [
                "password", "api_key", "key", "max_tokens", "data", "type", "mimeType", "secret_id", "note", "text", "n", "a", "é中", "body",
            ];
            match self.next(if depth == 0 { 4 } else { 12 }) {
                0..=2 => {
                    let text = self.piece();
                    self.string(&text)
                }
                3 => ["0", "-1.5e3", "true", "null", "12345678901234567890", "0.25"][self.next(6)].into(),
                4 | 5 => format!("[{}]", (0..self.next(4)).map(|_| self.json(depth - 1)).collect::<Vec<_>>().join(", ")),
                6 | 7 => {
                    let text = self.json(depth - 1);
                    self.string(&text)
                }
                8 => {
                    let text = self.text(depth - 1, 200);
                    self.string(&text)
                }
                _ => {
                    let field = |_| format!("\"{}\":{}", NAMES[self.next(NAMES.len())], self.json(depth - 1));
                    format!("{{{}}}", (0..4).map(field).collect::<Vec<_>>().join(","))
                }
            }
        }

        fn text(&mut self, depth: usize, len: usize) -> String {
            let mut text = String::new();
            while text.len() < len {
                text += &if self.next(3) == 0 { self.piece() } else { self.json(depth) };
                text += [" ", "\n", ", ", "", " -d '"][self.next(5)];
            }
            text
        }

        /// A document of `len` bytes or more: all of it JSON, or only parts of it, and sometimes with an error.
        fn document(&mut self, len: usize) -> String {
            let depth = 1 + self.next(4);
            let mut text = match self.next(3) {
                0 => {
                    let mut items = self.json(depth);
                    while items.len() < len {
                        items = [items, self.json(depth)].join(",");
                    }
                    format!("{{\"items\":[{items}]}}")
                }
                1 => format!("{}\n{}", self.text(depth, len / 4), plain_lines(len)),
                _ => self.text(depth, len),
            };
            for _ in 0..self.next(4) / 2 {
                text = self.string(&text);
            }
            if self.next(3) == 0 {
                let at = floor_char_boundary(&text, self.next(text.len()));
                match self.next(3) {
                    0 => drop(text.remove(at)),
                    1 => text.insert(at, ['"', '\\', '{', ']', '\n'][self.next(5)]),
                    _ => text.truncate(at.max(len / 2)),
                }
            }
            text
        }
    }

    #[test]
    fn audit_43_prefixes_of_generated_documents_are_those_of_the_whole_text() {
        let (none, known) = (Known::new(&STD_RULES), learned_before());
        let mut documents = Documents(Records(43));
        for round in 0..400 {
            let text = documents.document([1_000, 3_000, 8_000][round % 3]);
            let known = if documents.next(2) == 0 { &none } else { &known };
            let found = find(&text, &mut known.scratch());
            let scrubbed = apply(&text, &found, known).unwrap_or_else(|| text.clone());
            for _ in 0..30 {
                let most = [40, 170, text.len() / 16 + 1][documents.next(3)];
                let max_chars = documents.next(most);
                let one_line = documents.next(2) == 0;
                let mut expected = PrefixCollector::new(max_chars, one_line);
                expected.push_str(&scrubbed);
                let out = scrub_text_windowed_prefix_inner(&text, known, max_chars, None, one_line).unwrap();
                assert_same(&out, &expected.out, &format!("round {round}: {max_chars} chars, one line: {one_line}"));
            }
        }
    }

    #[test]
    fn audit_43_a_prefix_is_right_with_rules_that_are_not_about_one_line() {
        use super::super::TokenRule;
        // one that goes on over a line's end, and one whose marker is somewhere else in the text
        static OTHER: LazyLock<RuleSet> = LazyLock::new(|| {
            let rule = |pattern, markers| TokenRule { kind: "API_KEY", pattern, markers };
            RuleSet::with_extra_token_rules(&[rule(r"zz_\s*[0-9]{8}", &["zz_"]), rule("qq[0-9]{8}", &["there"])], &[], None)
        });
        let known = Known::new(&OTHER);
        let lines = "\n".repeat(5_000);
        let tail = plain_lines(30_000);
        for text in [format!("see zz_{lines}12345678\n{tail}"), format!("see qq12345678\n{tail}there")] {
            assert!(cut_after_all(&text, &known, 60, false).contains("[REDACTED:API_KEY]"));
            assert_prefixes(&text, &known, 19, "other rules");
        }
        for (pattern, markers, expected) in [
            ("pika_[0-9a-f]{64}", ["pika_"], true),
            (r"pkt_[A-Za-z0-9_-]+(?:\.[0-9a-f]{64})?", ["pkt_"], true),
            (r"zz_\s*[0-9]{8}", ["zz_"], false),
            ("zz_[^a]{8}", ["zz_"], false),
            ("zz_a|b[0-9]{8}", ["zz_"], false),
            ("(?s)zz_.{8}", ["zz_"], false),
            ("zz_(?s:.){8}", ["zz_"], false),
            ("zz_[[:space:]]", ["zz_"], false),
            (r"zz_\x0a", ["zz_"], false),
            ("zz_\n", ["zz_"], false),
            ("zz_?[0-9]{8}", ["zz_"], false),
            ("[0-9]{8}zz_", ["zz_"], false),
            ("z[0-9]", ["z"], false),
        ] {
            let markers: &'static [&'static str] = Box::leak(Box::new(markers));
            let rules = RuleSet::with_extra_token_rules(&[TokenRule { kind: "TOKEN", pattern, markers }], &[], None);
            assert_eq!(rules.in_lines, expected, "{pattern}");
        }
        assert!(STD_RULES.in_lines);
    }

    #[test]
    fn audit_43_learning_alone_learns_the_same_in_the_same_order() {
        let mut documents = Documents(Records(44));
        let mut texts: Vec<String> = texts_to_cut().into_iter().map(|(_, text)| text).collect();
        texts.extend((0..300).map(|round| documents.document([300, 2_000, 6_000][round % 3])));
        let (mut found, mut learned) = (0, Known::new(&STD_RULES));
        let mut whole = Known::new(&STD_RULES);
        for (i, text) in texts.iter().enumerate() {
            // the one scope by itself, and one over all of them, where the kind of a value is that of the first
            let (mut by_find, mut alone) = (Known::new(&STD_RULES), Known::new(&STD_RULES));
            find(text, &mut by_find);
            learn_text(text, &mut alone);
            assert_eq!(alone.entries(), by_find.entries(), "text {i}");
            found += alone.entries().len();
            find(text, &mut whole);
            learn_text(text, &mut learned);
        }
        assert!(found > 500, "{found} values");
        assert_eq!((learned.entries(), learned.total_bytes), (whole.entries(), whole.total_bytes));

        // a scope takes no more values at the same place
        let value = |i: usize| format!("{} {i} {}", phrase(), "wordy ".repeat(i % 700));
        let mut last = 0;
        for text in (0..80).map(|n| (0..20).map(|i| serde_json::json!({ "password": value(20 * n + i) })).collect::<Vec<_>>()) {
            let text = serde_json::json!({ "note": serde_json::Value::from(text).to_string() }).to_string();
            find(&text, &mut whole);
            learn_text(&text, &mut learned);
            assert_eq!(learned.check_limit().is_ok(), whole.check_limit().is_ok());
            last = text.len();
        }
        assert!(learned.check_limit().is_err() && last < STREAM_SMALL_STRING_BYTES);
        assert_eq!((learned.entries(), learned.total_bytes), (whole.entries(), whole.total_bytes));
    }

    #[test]
    fn audit_43_a_window_that_goes_on_from_a_mark_reads_what_one_from_its_start_does() {
        let mut documents = Documents(Records(45));
        for round in 0..60 {
            let text = documents.document(30_000);
            let mut json = Embedded::new();
            json.feed(&text[..floor_char_boundary(&text, documents.next(2_000))]).unwrap();
            let rest = &text[floor_char_boundary(&text, 2_000)..];
            let mut json = if documents.next(2) == 0 { Embedded::new() } else { json };
            let reading = json.read(rest, &STD_RULES, true).unwrap();
            for _ in 0..8 {
                let cut = floor_char_boundary(rest, documents.next(rest.len() + 1));
                let (whole, open) = json.whole_escapes_from(&rest[..cut], &reading.marks);
                assert_eq!(whole, json.whole_escapes(&rest[..cut]), "round {round}, {cut} bytes");
                // the start of an escape that is dropped may need more than nothing to end
                assert!(open.is_some() == (whole == cut) || cut == 0, "round {round}, {cut} bytes");
            }
            let cut = json.whole_escapes(&rest[..floor_char_boundary(rest, rest.len() * 2 / 3)]);
            let (_, open) = json.whole_escapes_from(&rest[..cut], &reading.marks);
            let mut again = Embedded::new();
            std::mem::swap(&mut again, &mut json);
            let states = [open, None].map(|open| {
                let mut json = again.copy();
                json.feed_open(&rest[..cut], open).unwrap();
                let next = json.read(&rest[cut..], &STD_RULES, false).unwrap();
                let spans: Vec<_> = next.spans.iter().map(|f| (f.context, f.start, f.end, f.kind)).collect();
                (json.size(), spans)
            });
            assert_eq!(states[0], states[1], "round {round}");
        }
    }

    #[test]
    #[ignore = "measures time: for a release build and one thread"]
    fn audit_43_bench_a_prefix_takes_half_of_the_time_of_the_whole_text_at_most() {
        const ROUNDS: usize = 25;
        let none = Known::new(&STD_RULES);
        let command = format!("curl https://api.example.org/v1 -d '{}'", Records(49).dense(200 * 1024));
        for (case, text) in [("JSON in JSON strings", Records(49).stringified(200 * 1024)), ("a shell command", command)] {
            let prefix = || scrub_text_windowed_prefix_inner(&text, &none, 160, None, true).unwrap();
            let whole = || cut_after_all(&text, &none, 160, true);
            let time = |times: usize, run: &dyn Fn() -> String| {
                let started = std::time::Instant::now();
                (0..times).for_each(|_| drop(std::hint::black_box(run())));
                started.elapsed().as_secs_f64() * 1e3 / times as f64
            };
            // each sample is long enough that other load hits both alike
            let samples = |run: &dyn Fn() -> String| (8.0 / time(3, run)).ceil() as usize;
            assert_eq!(prefix(), whole());
            let (prefixes, wholes) = (samples(&prefix), samples(&whole));
            let mut times = [Vec::new(), Vec::new()];
            for _ in 0..ROUNDS {
                times[0].push(time(prefixes, &prefix));
                times[1].push(time(wholes, &whole));
            }
            let [prefix, whole] = times.map(|mut times| {
                times.sort_by(f64::total_cmp);
                times[ROUNDS / 2]
            });
            println!("{case}: {prefix:.3} ms for the prefix, {whole:.3} ms for the whole text, {:.3} of it", prefix / whole);
            assert!(prefix <= whole / 2.0, "{case}: {prefix:.3} ms of {whole:.3} ms");
        }
    }

    #[test]
    fn audit_43_windows_scan_each_byte_of_dense_json_two_and_a_half_times_at_most() {
        let secret = |i: usize| format!("client_{}={}{i}", "secret", mixed());
        let mut records = Records(44);
        let mut value = records.dense(1024 * 1024);
        for (i, item) in value["items"].as_array_mut().unwrap().iter_mut().enumerate().step_by(97) {
            item["name"] = secret(i).into();
            item["password"] = format!("{} {i}", phrase()).into();
        }
        let text = value.to_string();
        let share = || SCANNED.replace(0) as f64 / text.len() as f64;

        let mut learned = Known::new(&STD_RULES);
        SCANNED.set(0);
        discover_stream(PlainSource::new(&text), &mut learned).unwrap();
        let discovered = share();
        let mut whole = Known::new(&STD_RULES);
        find(&text, &mut whole);
        assert!(whole.entries().len() > 20);
        assert_eq!(learned.entries(), whole.entries());

        let none = Known::new(&STD_RULES);
        SCANNED.set(0);
        let expected = buffered(&text, &none).0;
        assert_eq!(share(), 0.0, "the whole text is not read in windows");
        assert!(push_scrub(&text, &none).1 == expected);
        let pushed = share();
        assert!(pull_scrub(&text, &none).1 == expected);
        let pulled = share();
        println!("bytes scanned for each byte of text: discovery {discovered:.3}, push {pushed:.3}, pull {pulled:.3}");
        assert!(discovered <= 2.5, "{discovered:.3} bytes scanned for each byte of text");
    }

    /// The names of a rule match `ſ` for `s` and the Kelvin sign for `k`, but the rule is asked only where one of its
    /// markers is in the text in ASCII, and that one may be anywhere in it.
    #[test]
    fn audit_43_a_prefix_waits_for_the_marker_that_lets_a_rule_read_a_name() {
        let none = Known::new(&STD_RULES);
        let (secret, tail) = (mixed().repeat(2), plain_lines(9_000));
        let mut wrong = Vec::new();
        for name in ["pa\u{17f}\u{17f}word", "client_\u{17f}ecret", "to\u{212a}en", "api_\u{212a}ey", "\u{212a}ey"] {
            let text = format!("see {name}={secret} here\n{tail}a password, a secret, a token and a key\n{tail}");
            let command = format!("curl -d '{}' https://api.example.org\n{text}", serde_json::json!({ "n": 1 }));
            for (case, text) in [
                ("lines", text.clone()),
                ("a string", inside_strings(&text, 1)),
                ("a string in a string", inside_strings(&text, 2)),
                ("a command before it", command),
            ] {
                for (max_chars, one_line) in [(100, false), (160, true)] {
                    let expected = cut_after_all(&text, &none, max_chars, one_line);
                    assert!(!expected.contains(&secret) && expected.contains("[REDACTED:SECRET]"), "{name}, {case}");
                    let out = scrub_text_windowed_prefix_inner(&text, &none, max_chars, None, one_line).unwrap();
                    if out != expected {
                        let shown = if out.contains(&secret) { "shows the secret" } else { "is not that of the whole text" };
                        wrong.push(format!("{name:?}, {case}: the start of {max_chars} characters {shown}"));
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// How much of `text` the rules search for its first 160 characters, which are those of the whole text.
    fn searched_share(case: &str, text: &str, known: &Known) -> f64 {
        assert!((175 * 1024..=230 * 1024).contains(&text.len()), "{case}: {} bytes", text.len());
        let expected = cut_after_all(text, known, 160, true);
        SEARCHED.set(0);
        assert_eq!(scrub_text_windowed_prefix_inner(text, known, 160, None, true).unwrap(), expected, "{case}");
        SEARCHED.get() as f64 / text.len() as f64
    }

    #[test]
    fn audit_43_a_prefix_searches_a_quarter_at_most_however_deep_the_strings_are() {
        let none = Known::new(&STD_RULES);
        let mut texts: Vec<(String, String)> = Vec::new();
        // each level doubles the escapes, so the innermost JSON is shorter
        for (levels, len) in [(1, 160), (2, 125), (3, 85), (4, 52)] {
            texts.push((format!("{levels} strings deep"), inside_strings(&Records(50).dense(len * 1024).to_string(), levels)));
        }
        let strings: Vec<String> = (50..205).map(|seed| Records(seed).dense(900).to_string()).collect();
        let literal = serde_json::to_string(&Records(51).dense(155 * 1024).to_string()).unwrap();
        texts.push(("all of it a string".into(), literal));
        texts.push(("only strings".into(), serde_json::json!(strings).to_string()));
        texts.push(("on many lines".into(), serde_json::to_string_pretty(&serde_json::json!({ "items": strings })).unwrap()));
        // what comes first is redacted, so the characters are further on in the text
        let messages: serde_json::Value = serde_json::from_str(&Records(53).stringified(185 * 1024)).unwrap();
        let key = format!("{}\n{}", armor("BEGIN"), make_b64_lines(20, 64, 1));
        for (case, note) in [("a long credential", format!("client_secret={}", mixed().repeat(300))), ("a key without an end", key)] {
            let mut messages = messages.clone();
            messages["messages"][0]["body"] = serde_json::json!({ "note": note, "n": 1 }).to_string().into();
            texts.push((case.into(), messages.to_string()));
        }
        for (case, text) in &texts {
            for known in [&none, &learned_before()] {
                let share = searched_share(case, text, known);
                assert!(share <= 0.25, "{case}: the rules searched {share:.3} of the text");
            }
        }
    }

    /// Whether an object is an image is known at its end, and what the names of the ones around it stand for at theirs.
    /// Neither takes a search by the rules, and here the first record is no image in any case.
    #[test]
    fn audit_43_a_prefix_searches_a_quarter_at_most_when_another_record_is_an_image_or_is_named_like_one() {
        let none = Known::new(&STD_RULES);
        let messages: serde_json::Value = serde_json::from_str(&Records(53).stringified(185 * 1024)).unwrap();
        let with = |change: &dyn Fn(&mut Vec<serde_json::Value>)| {
            let mut messages = messages.clone();
            change(messages["messages"].as_array_mut().unwrap());
            messages.to_string()
        };
        // no image at all: the type of one is `image` and nothing more
        let events = with(&|items| items.iter_mut().for_each(|item| item["type"] = "image_uploaded".into()));
        let block = serde_json::json!({ "type": "image", "mimeType": "image/png", "data": make_b64_lines(1, 900, 3).trim() });
        let image = with(&|items| items.push(block.clone()));
        let mut wrong = Vec::new();
        for (case, text) in [("records of type image_uploaded", events), ("an image as the last record", image)] {
            let share = searched_share(case, &text, &none);
            if share > 0.25 {
                wrong.push(format!("{case}: the rules searched {share:.3} of the text for 160 characters"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn audit_43_windows_scan_dense_json_of_other_shapes_two_and_a_half_times_at_most() {
        const LEN: usize = 1024 * 1024;
        let mut secrets = Records(54).dense(LEN);
        for (i, item) in secrets["items"].as_array_mut().unwrap().iter_mut().enumerate() {
            item["name"] = format!("client_{}={}{i}", "secret", mixed()).into();
            item["password"] = format!("{} {i}", phrase()).into();
        }
        // strings with escapes and brackets in them, some of them longer than what is between two marks
        let mut code = Records(55).dense(LEN / 16);
        for (i, item) in code["items"].as_array_mut().unwrap().iter_mut().enumerate() {
            item["text"] = "let a = f(\"x\", {\"b\": [1, \"c\"]});\n".repeat(i % 300).into();
        }
        let numbers: Vec<usize> = (0..LEN / 7).map(|i| i * 7).collect();
        for (case, text) in [
            ("on many lines", serde_json::to_string_pretty(&Records(56).dense(LEN / 2)).unwrap()),
            ("a credential in every record", secrets.to_string()),
            ("code in strings", code.to_string()),
            ("numbers", serde_json::json!({ "n": numbers }).to_string()),
        ] {
            assert!(text.len() > LEN * 9 / 10, "{case}: {} bytes", text.len());
            let (mut learned, mut whole) = (Known::new(&STD_RULES), Known::new(&STD_RULES));
            SCANNED.set(0);
            discover_stream(PlainSource::new(&text), &mut learned).unwrap();
            let share = SCANNED.get() as f64 / text.len() as f64;
            find(&text, &mut whole);
            assert_eq!(learned.entries().len(), whole.entries().len(), "{case}");
            assert!(learned.entries() == whole.entries(), "{case}: other values");
            assert_eq!(!whole.entries().is_empty(), case.starts_with("a credential"), "{case}");
            assert!(share <= 2.5, "{case}: {share:.3} bytes scanned for each byte of text");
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
