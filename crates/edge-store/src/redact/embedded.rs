//! JSON embedded in a text that is read in windows.
//!
//! [`discover`](super::rules::discover) has all of a text: it parses the JSON in it, and the JSON written inside that
//! JSON's strings, and treats each string by its key. A window has a part. [`Embedded`] is what the text before the
//! window leaves open: for the text, and for each string inside a string that goes on, the containers around it, what
//! they expect next and the keys that count. Its size depends on the length of neither the text nor a value.
//! [`Embedded::read`] then finds in a window what `discover` finds in the text.
//!
//! Whether JSON is valid is known only at its end. Until a window has that, a string in it is read both ways, as the
//! value of its field and as plain text, and what either way redacts is redacted.

use std::borrow::Cow;
use std::ops::Range;
use std::sync::Arc;

use serde_json::Value;

use super::guards::{contextual_identifier, data_url, field_reference, image_url_end, secret_field, secret_name};
use super::json::json_leaves;
use super::keys::{AHEAD_CHUNK_BYTES, EndLine, Fill, KeyWindow, may_start_key, open_headers, stray_end};
use super::strings::string_end;
use super::rules::{
    KEEP_SPAN, Known, MAX_JSON_DEPTH, MAX_JSON_HEIGHT, RuleSet, Span, append_known_echoes, find_plain_spans,
    find_plain_spans_with, first_and_longest, is_marker, name_byte, secret_byte,
};
use super::STREAM_STRING_WINDOW_BYTES;
use super::window::{DecodedSource, floor_char_boundary};
use crate::{StoreError, StoreResult};

/// The longest key a value is treated by.
const MAX_KEY_BYTES: usize = 4 * 1024;
/// The longest start of a number that is carried; what goes on after a longer one is taken for a number.
const MAX_SCALAR_BYTES: usize = 512;
/// How far apart the places are where [`Level::scan`] leaves a [`Mark`].
const MARK_BYTES: usize = 4 * 1024;
/// The most that is carried from one window to the next, keys and unfinished escapes together.
const MAX_CARRIED_BYTES: usize = 64 * 1024;

fn limit(what: &str) -> StoreError {
    StoreError::ScopeLimitExceeded(format!("streaming redaction: {what}"))
}

// ---- a string's content -----------------------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Stop {
    /// The text ends here, or in an escape that starts here.
    End,
    /// The string's closing quote is here.
    Quote,
    /// What is here is in no JSON string.
    Bad,
}

/// The character that the escape at `b`'s start stands for and its width; `None` when `b` ends in it.
pub(super) fn escape(b: &[u8]) -> Result<Option<(char, usize)>, ()> {
    let hex = |at: usize| {
        let digits = &b[at.min(b.len())..(at + 4).min(b.len())];
        let mut unit = 0u16;
        for &c in digits {
            unit = unit << 4 | (c as char).to_digit(16).ok_or(())? as u16;
        }
        Ok((digits.len() == 4).then_some(unit))
    };
    let c = match b.get(1) {
        None => return Ok(None),
        Some(b'"') => '"',
        Some(b'\\') => '\\',
        Some(b'/') => '/',
        Some(b'b') => '\u{8}',
        Some(b'f') => '\u{c}',
        Some(b'n') => '\n',
        Some(b'r') => '\r',
        Some(b't') => '\t',
        Some(b'u') => {
            let Some(unit) = hex(2)? else { return Ok(None) };
            if let Some(c) = char::from_u32(unit.into()) {
                return Ok(Some((c, 6)));
            }
            // half of a pair counts only with the other half after it
            if !b"\\u".starts_with(&b[6..b.len().min(8)]) {
                return Err(());
            }
            let Some(low) = hex(8)? else { return Ok(None) };
            return match char::decode_utf16([unit, low]).next() {
                Some(Ok(c)) => Ok(Some((c, 12))),
                _ => Err(()),
            };
        }
        Some(_) => return Err(()),
    };
    Ok(Some((c, 2)))
}

/// Decodes a JSON string's content from `raw`'s start until something stops it, and says where. `push` gets each
/// piece and where it is in `raw`.
pub(super) fn unescape(raw: &str, mut push: impl FnMut(&str, usize)) -> (usize, Stop) {
    let b = raw.as_bytes();
    let mut at = 0;
    loop {
        let run = b[at..].iter().take_while(|&&c| c != b'"' && c != b'\\' && c >= 0x20).count();
        if run > 0 {
            push(&raw[at..at + run], at);
            at += run;
        }
        match b.get(at) {
            None => return (at, Stop::End),
            Some(b'"') => return (at, Stop::Quote),
            Some(b'\\') => match escape(&b[at..]) {
                Ok(Some((c, width))) => {
                    push(c.encode_utf8(&mut [0; 4]), at);
                    at += width;
                }
                Ok(None) => return (at, Stop::End),
                Err(()) => return (at, Stop::Bad),
            },
            Some(_) => return (at, Stop::Bad),
        }
    }
}

/// Where a quoted token that is no JSON string goes on to from `at`: its closing quote and `true`, or the text's end,
/// before a backslash that takes the next byte with it.
fn quoted_end(text: &str, mut at: usize) -> (usize, bool) {
    let b = text.as_bytes();
    while at < b.len() {
        match b[at] {
            b'"' => return (at, true),
            b'\\' => match text[at + 1..].chars().next() {
                Some(c) => at += 1 + c.len_utf8(),
                None => return (at, false),
            },
            _ => at += 1,
        }
    }
    (at, false)
}

/// Where each character of a decoded text is in the text around it. Only an escape moves the characters after it, so
/// that is all this keeps: with one place for each byte, text inside many strings would take many times its size.
#[derive(Clone, Default)]
struct Places {
    /// The place of the first character.
    start: usize,
    /// After an escape, the next character's index and its place.
    moved: Vec<(usize, usize)>,
    /// How long the decoded text is, and the place of its end.
    len: usize,
    end: usize,
}

impl Places {
    /// The place of the character at `at`, or of the end.
    fn outer(&self, at: usize) -> usize {
        if at == self.len {
            return self.end;
        }
        let (from, place) = self.run(self.moved.partition_point(|&(i, _)| i <= at));
        place + (at - from)
    }

    /// The last index whose place is not after `outer`.
    fn inner(&self, outer: usize) -> usize {
        if outer >= self.end {
            return self.len;
        }
        let run = self.moved.partition_point(|&(_, place)| place <= outer);
        let (from, place) = self.run(run);
        let next = self.moved.get(run).map_or(self.len, |&(i, _)| i);
        (from + outer.saturating_sub(place)).min(next.saturating_sub(1))
    }

    /// The first index and its place of the characters after `moved[..run]`.
    fn run(&self, run: usize) -> (usize, usize) {
        if run == 0 { (0, self.start) } else { self.moved[run - 1] }
    }

    /// Makes these the places in the text around the text they are in.
    fn lift(&mut self, around: &Self) {
        let mut moved = Vec::with_capacity(self.moved.len());
        // both go from left to right, so what is around one run comes after what was around the run before it
        let mut first = 0;
        for run in 0..=self.moved.len() {
            let (from, place) = self.run(run);
            let next = self.moved.get(run).map_or(self.len, |&(i, _)| i);
            first += around.moved[first..].iter().take_while(|&&(i, _)| i <= place).count();
            if run > 0 {
                let (i, outer) = around.run(first);
                moved.push((from, if place == around.len { around.end } else { outer + (place - i) }));
            }
            let inside = around.moved[first..].iter().take_while(|&&(i, _)| i < place + (next - from));
            moved.extend(inside.map(|&(i, outer)| (from + (i - place), outer)));
        }
        (self.start, self.end, self.moved) = (around.outer(self.start), around.outer(self.end), moved);
    }
}

/// A part of a string's content, decoded, or as it is in the text when there are no escapes in it.
#[derive(Clone, Default)]
struct Fragment<'t> {
    text: Cow<'t, str>,
    places: Places,
}

impl<'t> Fragment<'t> {
    fn into_owned(self) -> Fragment<'static> {
        Fragment { text: self.text.into_owned().into(), places: self.places }
    }

    /// This after `rest`, which has no places of its own.
    fn after(self, rest: &str) -> Self {
        if rest.is_empty() {
            return self;
        }
        let Places { start, moved, len, end } = self.places;
        let moved = (1..=rest.len()).map(|at| (at, start)).chain(moved.into_iter().map(|(at, place)| (at + rest.len(), place)));
        let places = Places { start, moved: moved.collect(), len: len + rest.len(), end };
        Self { text: [rest, &self.text].concat().into(), places }
    }

    /// Decodes the content that starts at `from` in `text`, and says where it stops and why.
    fn decode(text: &'t str, from: usize) -> (Self, usize, Stop) {
        let b = text.as_bytes();
        let run = b[from..].iter().take_while(|&&c| c != b'"' && c != b'\\' && c >= 0x20).count();
        if b.get(from + run).is_none_or(|&c| c != b'\\') {
            let end = from + run;
            let places = Places { start: from, moved: Vec::new(), len: run, end };
            let stop = b.get(end).map_or(Stop::End, |&c| if c == b'"' { Stop::Quote } else { Stop::Bad });
            return (Self { text: text[from..end].into(), places }, end, stop);
        }
        let (mut out, mut moved) = (String::new(), Vec::new());
        let mut run = (0, from);
        let (used, stop) = unescape(&text[from..], |piece, at| {
            if run.1 + (out.len() - run.0) != from + at {
                run = (out.len(), from + at);
                moved.push(run);
            }
            out.push_str(piece);
        });
        let end = from + used;
        let places = Places { start: from, moved, len: out.len(), end };
        (Self { text: out.into(), places }, end, stop)
    }
}

// ---- what is open -----------------------------------------------------------------------------------------------

/// What a key says about its value.
#[derive(Clone, Default)]
enum Name {
    #[default]
    Other,
    /// An image's content, when its object is one.
    Data,
    /// A [`secret_name`].
    Secret(Arc<str>),
    /// Over [`MAX_KEY_BYTES`], so not known.
    TooLong,
}

impl Name {
    fn of(key: &str) -> Self {
        match key {
            _ if key.len() > MAX_KEY_BYTES => Self::TooLong,
            "data" => Self::Data,
            _ if secret_name(key) => Self::Secret(key.into()),
            _ => Self::Other,
        }
    }

    fn secret(&self) -> Option<&Arc<str>> {
        if let Self::Secret(key) = self { Some(key) } else { None }
    }
}

/// Says a value that starts with `start` can be one that [`secret_field`] takes under `key`. Only a bare `key` asks
/// for more than its name.
fn may_be_secret(key: &str, start: &str) -> bool {
    !key.eq_ignore_ascii_case("key") || start.bytes().all(secret_byte)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Wants {
    /// The first item, or the container's end.
    First,
    /// An item, after a comma.
    Item,
    Colon,
    Value,
    /// A comma, or the container's end.
    Next,
}

/// A container that is JSON as far as it was read.
#[derive(Clone)]
struct Frame {
    object: bool,
    wants: Wants,
    name: Name,
    /// The container's height so far, as `json_candidates` counts it.
    height: usize,
}

impl Frame {
    fn wants_key(&self) -> bool {
        self.object && matches!(self.wants, Wants::First | Wants::Item)
    }

    fn wants_value(&self) -> bool {
        self.wants == Wants::Value || !self.object && matches!(self.wants, Wants::First | Wants::Item)
    }
}

/// A string whose closing quote was not read yet.
#[derive(Clone)]
struct OpenString {
    key: bool,
    /// Whether it is a JSON string so far.
    valid: bool,
    /// Whether there is a bracket in it: then it is not read as plain text.
    nested: bool,
    /// Whether it is a secret that was redacted before its end.
    skip: bool,
    /// Whether a private key without an END line is in it: the scrubbers drop what comes after that.
    gone: bool,
    /// A key so far, up to [`MAX_KEY_BYTES`] and a little.
    head: String,
}

#[derive(Clone, Default)]
enum Token {
    #[default]
    None,
    /// A number, `true`, `false` or `null`: its text so far, or none of one longer than [`MAX_SCALAR_BYTES`].
    Scalar(Option<String>),
    String(OpenString),
}

/// What is open in one text: the whole text, or the content of a string that is open in the level above.
///
/// `json_candidates` skips a container over [`MAX_JSON_HEIGHT`], and one that is no JSON makes those around it none
/// either. So the containers that still count are the innermost, and no more than that many.
#[derive(Clone, Default)]
struct Level {
    frames: Vec<Frame>,
    token: Token,
    /// The last byte of the text.
    last: Option<u8>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Fate {
    Open,
    Valid,
    Dead,
}

struct Container {
    /// `None` when it starts before the text at hand.
    start: Option<usize>,
    /// Where it ends, once it is valid.
    end: usize,
    fate: Fate,
    parent: Option<usize>,
}

/// A JSON string, or the part of one that is in the text at hand.
struct Part<'t> {
    /// Its opening quote, when it is in the text.
    quote: Option<usize>,
    /// Where its content starts, and where it ends after the closing quote.
    from: usize,
    end: Option<usize>,
    inner: Fragment<'t>,
    /// Whether it may read otherwise than the text it is in.
    escaped: bool,
    nested: bool,
    /// The key it is the value of, through any arrays.
    name: Name,
    parent: Option<usize>,
    object: Option<usize>,
}

/// A place between two tokens, and what the text before it leaves open there.
pub(super) struct Mark {
    at: usize,
    level: Level,
}

/// What [`Level::scan`] saw.
#[derive(Default)]
struct Scan<'t> {
    containers: Vec<Container>,
    /// The places of the level's frames in `containers`.
    ids: Vec<usize>,
    parts: Vec<Part<'t>>,
    /// What was read of strings before the place where they turn out to be none, when there are escapes in it, and whether
    /// they start before the text.
    broken: Vec<(Fragment<'t>, bool)>,
    /// How much of the text was read: all, but for an unfinished escape at its end.
    used: usize,
    /// Where the last quoted token ends that ends in the text, whether it is a JSON string or not.
    closed: Option<usize>,
    /// One about every [`MARK_BYTES`], if [`Keep`] asks for them.
    marks: Vec<Mark>,
}

#[cfg(test)]
thread_local! {
    /// How many bytes [`Level::scan`] has read.
    pub(super) static SCANNED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Which strings [`Level::scan`] keeps.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Keep {
    /// Only the one that is open at the end.
    Open,
    All,
    /// All, and it leaves marks.
    Marked,
}

impl Level {
    /// Reads on through `text`, splitting it into tokens as `json_candidates` does and checking them as a parser does.
    fn scan<'t>(&mut self, text: &'t str, keep: Keep) -> Scan<'t> {
        #[cfg(test)]
        SCANNED.set(SCANNED.get() + text.len());
        let mut scan = Scan {
            containers: (0..self.frames.len())
                .map(|id| Container { start: None, end: 0, fate: Fate::Open, parent: id.checked_sub(1) })
                .collect(),
            ids: (0..self.frames.len()).collect(),
            parts: Vec::new(),
            broken: Vec::new(),
            used: text.len(),
            closed: None,
            marks: Vec::new(),
        };
        let b = text.as_bytes();
        let mut next_mark = if keep == Keep::Marked { MARK_BYTES } else { usize::MAX };
        let mut at = 0;
        if let Token::String(open) = &self.token {
            let open = open.clone();
            at = self.string(open, text, None, 0, keep, &mut scan);
        }
        while at < b.len() {
            if self.frames.is_empty() {
                match b[at..].iter().position(|&c| c == b'"' || c == b'{' || c == b'[') {
                    Some(n) => at += n,
                    None => break,
                }
            }
            // a number may go on where it is cut, so only what ends by itself is before a mark
            if at >= next_mark && matches!(self.token, Token::None) && b"\"{}[],:".contains(&b[at - 1]) {
                scan.marks.push(Mark { at, level: Self { last: Some(b[at - 1]), ..self.clone() } });
                next_mark = at + MARK_BYTES;
            }
            if let Token::Scalar(scalar) = &mut self.token {
                let scalar = scalar.take();
                at = self.scalar(scalar, text, at, &mut scan);
                continue;
            }
            let frame = self.frames.last_mut();
            match (b[at], frame) {
                (b' ' | b'\t' | b'\n' | b'\r', _) => {}
                (b'"', frame) => {
                    let key = frame.as_ref().is_some_and(|f| f.wants_key());
                    if !key && !frame.is_some_and(|f| f.wants_value()) {
                        self.kill(&mut scan);
                    }
                    let open = OpenString { key, valid: true, nested: false, skip: false, gone: false, head: String::new() };
                    at = self.string(open, text, Some(at), at + 1, keep, &mut scan);
                    continue;
                }
                (c @ (b'{' | b'['), _) => self.open(c == b'{', at, &mut scan),
                (c @ (b'}' | b']'), _) => self.close(c == b'}', at + 1, &mut scan),
                (b':', Some(f)) if f.wants == Wants::Colon => f.wants = Wants::Value,
                (b',', Some(f)) if f.wants == Wants::Next => f.wants = Wants::Item,
                (c, Some(f)) if f.wants_value() && (c == b'-' || c.is_ascii_digit() || b"tfn".contains(&c)) => {
                    self.token = Token::Scalar(Some(String::new()));
                    continue;
                }
                _ => {
                    self.kill(&mut scan);
                    continue;
                }
            }
            at += 1;
        }
        scan
    }

    /// The containers around this place are no JSON.
    fn kill(&mut self, scan: &mut Scan<'_>) {
        self.frames.clear();
        for id in scan.ids.drain(..) {
            scan.containers[id].fate = Fate::Dead;
        }
    }

    fn open(&mut self, object: bool, at: usize, scan: &mut Scan<'_>) {
        if !self.frames.last().is_some_and(Frame::wants_value) {
            self.kill(scan);
        }
        if self.frames.len() == MAX_JSON_HEIGHT {
            self.frames.remove(0);
            scan.containers[scan.ids.remove(0)].fate = Fate::Dead;
        }
        self.frames.push(Frame { object, wants: Wants::First, name: Name::Other, height: 1 });
        let parent = scan.ids.last().copied();
        scan.ids.push(scan.containers.len());
        scan.containers.push(Container { start: Some(at), end: 0, fate: Fate::Open, parent });
    }

    fn close(&mut self, object: bool, end: usize, scan: &mut Scan<'_>) {
        let Some(frame) = self.frames.last() else { return };
        if frame.object != object || !matches!(frame.wants, Wants::First | Wants::Next) {
            return self.kill(scan);
        }
        let height = frame.height;
        self.frames.pop();
        let id = scan.ids.pop().expect("a frame has its container");
        (scan.containers[id].fate, scan.containers[id].end) = (Fate::Valid, end);
        if let Some(parent) = self.frames.last_mut() {
            parent.wants = Wants::Next;
            parent.height = parent.height.max(height + 1);
            if parent.height > MAX_JSON_HEIGHT {
                self.kill(scan);
            }
        }
    }

    /// Reads the number or the word at `at`, or the rest of one. Returns where to go on.
    fn scalar(&mut self, scalar: Option<String>, text: &str, at: usize, scan: &mut Scan<'_>) -> usize {
        self.token = Token::None;
        let len = text.as_bytes()[at..]
            .iter()
            .take_while(|&&c| !b" \t\n\r,:]}[{\"".contains(&c))
            .count();
        let end = at + len;
        let more = &text[at..end];
        let numeric = |s: &str| s.bytes().all(|c| c.is_ascii_digit() || b"+-.eE".contains(&c));
        let scalar = match scalar {
            Some(start) => Some(start + more),
            None if numeric(more) => None,
            None => {
                self.kill(scan);
                return end;
            }
        };
        if end < text.len() {
            if scalar.is_none_or(|s| serde_json::from_str::<Value>(&s).is_ok()) {
                self.frames.last_mut().expect("a scalar is an item of a container").wants = Wants::Next;
            } else {
                self.kill(scan);
            }
        } else if scalar.as_ref().is_none_or(|s| s.len() <= MAX_SCALAR_BYTES) {
            self.token = Token::Scalar(scalar);
        } else if scalar.as_deref().is_some_and(numeric) {
            self.token = Token::Scalar(None);
        } else {
            self.kill(scan);
        }
        end
    }

    /// Reads a string's content from `from`. Returns where to go on: the text's end when the string is still open.
    fn string<'t>(
        &mut self,
        mut open: OpenString,
        text: &'t str,
        quote: Option<usize>,
        from: usize,
        keep: Keep,
        scan: &mut Scan<'t>,
    ) -> usize {
        self.token = Token::None;
        let mut inner = Fragment::default();
        let (mut at, mut stop) = (from, Stop::Bad);
        if open.valid {
            // nobody asks what a value says that ends here, unless it is kept
            match string_end(text.as_bytes(), from).ok().filter(|_| keep == Keep::Open && !open.key) {
                Some((end, _)) => (at, stop) = (end - 1, Stop::Quote),
                None => {
                    (inner, at, stop) = Fragment::decode(text, from);
                    open.nested |= inner.text.contains(['{', '[']);
                }
            }
        }
        if stop == Stop::Bad {
            if open.valid && !open.skip && keep != Keep::Open && inner.text.len() != at - from {
                scan.broken.push((std::mem::take(&mut inner), quote.is_none()));
            }
            open.valid = false;
            self.kill(scan);
            let closed;
            (at, closed) = quoted_end(text, at);
            stop = if closed { Stop::Quote } else { Stop::End };
        }
        let closed = stop == Stop::Quote;

        let object = self.frames.iter().rposition(|f| f.object);
        let name = match object {
            Some(i) if !open.key => self.frames[i].name.clone(),
            _ => Name::Other,
        };
        if let Some(frame) = self.frames.last_mut() {
            if closed && open.key {
                frame.name = if open.head.is_empty() {
                    Name::of(&inner.text)
                } else {
                    Name::of(&[open.head.as_str(), &inner.text].concat())
                };
                frame.wants = Wants::Colon;
            } else if closed {
                frame.wants = Wants::Next;
            } else if open.key && open.head.len() <= MAX_KEY_BYTES {
                let room = MAX_KEY_BYTES + 4 - open.head.len();
                open.head.push_str(&inner.text[..floor_char_boundary(&inner.text, room)]);
            }
        }
        if open.valid && !open.skip && (keep != Keep::Open || !closed) {
            scan.parts.push(Part {
                quote,
                from,
                end: closed.then_some(at + 1),
                // the byte before a part may have been one, and decides whether a known value starts with the part
                escaped: quote.is_none() || inner.text.len() != at - from,
                nested: open.nested,
                inner,
                name,
                parent: scan.ids.last().copied(),
                object: object.map(|i| scan.ids[i]),
            });
        }
        if closed {
            scan.closed = Some(at + 1);
            return at + 1;
        }
        self.token = Token::String(open);
        scan.used = at;
        text.len()
    }

    fn carried_bytes(&self) -> usize {
        let names = self.frames.iter().filter_map(|f| f.name.secret()).map(|key| key.len()).sum::<usize>();
        names + if let Token::String(open) = &self.token { open.head.len() } else { 0 }
    }
}

/// Reads on through `text`, the text of `levels[depth]`. Returns how much of it there is without an escape, in any of
/// the strings that are open at its end, that ends after it.
fn advance(levels: &mut Vec<Level>, depth: usize, text: &str) -> usize {
    if levels.len() == depth {
        levels.push(Level::default());
    }
    let mut used = text.len();
    if depth < MAX_JSON_DEPTH {
        let mut scan = levels[depth].scan(text, Keep::Open);
        used = scan.used;
        let open = scan.parts.pop();
        if open.as_ref().is_none_or(|part| part.quote.is_some()) {
            levels.truncate(depth + 1);
        }
        if let Some(part) = open {
            used = part.inner.places.outer(advance(levels, depth + 1, &part.inner.text));
        }
    }
    if let Some(&c) = text.as_bytes()[..used].last() {
        levels[depth].last = Some(c);
    }
    used
}

/// What the text before a window leaves open: the text's own level, then one for each string that is open inside it.
pub(super) struct Embedded {
    levels: Vec<Level>,
    /// The start of an escape, when the text read so far ends in one.
    pending: String,
}

/// What a part of the text that comes next leaves open: [`Embedded::feed_open`] does not read it again.
pub(super) struct Open {
    len: usize,
    levels: Vec<Level>,
}

impl Embedded {
    pub(super) fn new() -> Self {
        Self { levels: vec![Level::default()], pending: String::new() }
    }

    /// `buf`, the text that comes next, after the start of an escape that was dropped before it ended. The places are
    /// those in `buf`, where that start has none.
    fn next_text(&self, buf: &str) -> Fragment<'static> {
        let dropped = self.pending.len();
        let text = [self.pending.as_str(), buf].concat();
        let moved = (1..=dropped).map(|at| (at, 0)).collect();
        let places = Places { start: 0, moved, len: text.len(), end: buf.len() };
        Fragment { text: text.into(), places }
    }

    /// The longest part of `text`, which comes next, that ends in no escape: what is in a string is not cut inside a
    /// character.
    pub(super) fn whole_escapes(&self, text: &str) -> usize {
        self.whole_escapes_from(text, &[]).0
    }

    /// [`Embedded::whole_escapes`], with what `text` leaves open if it is all of it. `marks` are those of a [`Reading`]
    /// of the same text, or of one that goes on after it: only what comes after the last of them is read again.
    pub(super) fn whole_escapes_from(&self, text: &str, marks: &[Mark]) -> (usize, Option<Open>) {
        let (dropped, mut levels) = (self.pending.len(), self.levels.clone());
        let used = if dropped > 0 {
            advance(&mut levels, 0, &[self.pending.as_str(), text].concat())
        } else if let Some(Mark { at, level }) = marks.iter().rfind(|mark| mark.at <= text.len()) {
            levels = vec![level.clone()];
            at + advance(&mut levels, 0, &text[*at..])
        } else {
            advance(&mut levels, 0, text)
        };
        let open = (used == dropped + text.len()).then_some(Open { len: text.len(), levels });
        (used.saturating_sub(dropped), open)
    }

    /// `buf`, the text that comes next, and what it is in each of the `depth` strings around the window's start. Each
    /// has its places in `buf`. With them, where the innermost of those strings ends that end in `buf`.
    fn texts(&self, buf: &str, depth: usize) -> (Vec<Fragment<'static>>, Option<usize>) {
        let mut texts = vec![self.next_text(buf)];
        let mut ends = None;
        for outer in 0..depth {
            let outer = &texts[outer];
            let (mut inner, _, stop) = Fragment::decode(&outer.text, 0);
            inner.places.lift(&outer.places);
            if stop != Stop::End {
                ends = Some(inner.places.end);
            }
            let inner = inner.into_owned();
            texts.push(inner);
        }
        (texts, ends)
    }

    /// Reads on through `text`, which leaves the window.
    pub(super) fn feed(&mut self, text: &str) -> StoreResult<()> {
        self.feed_open(text, None)
    }

    /// [`Embedded::feed`], `open` being what `text` leaves open, if that is known.
    pub(super) fn feed_open(&mut self, text: &str, open: Option<Open>) -> StoreResult<()> {
        if let Some(open) = open.filter(|open| open.len == text.len()) {
            self.levels = open.levels;
            self.pending.clear();
            return self.check_carried();
        }
        self.pending.push_str(text);
        let mut levels = self.levels.clone();
        let used = advance(&mut levels, 0, &self.pending);
        if used < self.pending.len() {
            // the levels inside the unfinished escape have not read all that the ones around it have
            levels.clone_from(&self.levels);
            advance(&mut levels, 0, &self.pending[..used]);
        }
        self.levels = levels;
        self.pending.drain(..used);
        self.check_carried()
    }

    fn check_carried(&self) -> StoreResult<()> {
        if self.carried_bytes() > MAX_CARRIED_BYTES {
            return Err(limit("the keys around embedded JSON are too long to carry"));
        }
        Ok(())
    }

    /// From here to its end, the string that is `depth` strings deep in the text is redacted already.
    pub(super) fn skip_rest(&mut self, depth: usize) {
        self.levels.truncate(depth);
        self.set_skip(true);
    }

    /// The scrubbers drop what comes from here to the end of the string that is `depth` strings deep in the text.
    pub(super) fn drop_rest(&mut self, depth: usize) {
        if let Some(Level { token: Token::String(open), .. }) = self.levels.get_mut(depth - 1) {
            open.gone = true;
        }
    }

    /// How deep the string is whose rest is dropped, if this is in one.
    pub(super) fn dropped(&self) -> Option<usize> {
        let gone = |level: &Level| matches!(&level.token, Token::String(open) if open.gone);
        self.levels.iter().position(gone).map(|outer| outer + 1)
    }

    /// Whether all of `text`, which comes next, is in the string whose rest is dropped.
    pub(super) fn drops(&self, text: &str) -> bool {
        let mut levels = self.levels.clone();
        advance(&mut levels, 0, &[self.pending.as_str(), text].concat());
        Self { levels, pending: String::new() }.dropped().is_some()
    }

    /// Skips what [`Embedded::dropped`] tells of. A second time there is nothing left to skip.
    pub(super) fn skip_dropped(&mut self) {
        if let Some(depth) = self.dropped() {
            self.skip_rest(depth);
            if let Some(Level { token: Token::String(open), .. }) = self.levels.last_mut() {
                open.gone = false;
            }
        }
    }

    /// What was read last is redacted, and may have the start of a secret field's value: then the rest of it goes too,
    /// since no window sees its quote.
    pub(super) fn skip_open_secret(&mut self) {
        let secret = |level: &Level| {
            matches!(&level.token, Token::String(open) if open.valid && !open.key)
                && level.frames.iter().rfind(|f| f.object).is_some_and(|f| f.name.secret().is_some())
        };
        if let Some(outer) = self.levels.iter().position(secret) {
            self.skip_rest(outer + 1);
        }
    }

    /// From here to its end, the innermost open string is a secret that is redacted already.
    pub(super) fn skip_value(&mut self) {
        // the level inside the string has no text yet
        while self.levels.last().is_some_and(|l| !matches!(l.token, Token::String(_))) {
            self.levels.pop();
        }
        self.set_skip(true);
    }

    fn set_skip(&mut self, on: bool) {
        if let Some(Level { token: Token::String(open), .. }) = self.levels.last_mut() {
            open.skip = on;
        }
    }

    pub(super) fn skipping(&self) -> bool {
        matches!(&self.levels[self.levels.len() - 1].token, Token::String(open) if open.skip)
    }

    /// Reads on through the part of `buf` that belongs to the value being skipped, but for the last `overlap` bytes
    /// while its end is not there, and returns its length. The value ends with its string, or with the text that string
    /// is in; one that is no JSON string after all is skipped to its closing quote too, since what was read of it is
    /// gone. A credential or a known value that starts in it and ends after it goes with it.
    pub(super) fn skip(&mut self, buf: &str, eof: bool, known: &Known, overlap: usize) -> StoreResult<usize> {
        let (texts, around) = self.texts(buf, self.levels.len() - 1);
        let value = &texts[self.levels.len() - 1];
        let (at, closed) = quoted_end(&value.text, 0);
        let at = value.places.outer(at);
        let end = if closed { Some(at) } else { around };
        let Some(end) = end else {
            if eof {
                return Ok(buf.len());
            }
            let used = self.whole_escapes(&buf[..floor_char_boundary(buf, at.saturating_sub(overlap))]);
            if used == 0 {
                return Err(limit("an escape fills the window"));
            }
            self.feed(&buf[..used])?;
            return Ok(used);
        };

        let mut used = end;
        for Fragment { text, places } in &texts {
            let mut found = find_plain_spans(text, known.rules);
            append_known_echoes(text, &[], known, None, None, None, &mut found);
            for f in found.iter().filter(|f| f.kind != KEEP_SPAN && places.outer(f.start) < end) {
                // a header right before the END line has the next one, when the text after the value is read by itself
                let stray = if f.kind == "PRIVATE_KEY" { stray_end(&text[..f.end], &text[f.end..]) } else { 0 };
                used = used.max(places.outer(f.end + stray));
            }
        }
        self.feed(&buf[..used])?;
        if used == end {
            self.set_skip(false);
        } else {
            self.skip_open_secret();
        }
        Ok(used)
    }

    /// How many levels there are, the most containers that are open in one, and how many bytes are carried in them.
    #[cfg(test)]
    pub(super) fn size(&self) -> (usize, usize, usize) {
        let containers = self.levels.iter().map(|l| l.frames.len()).max().unwrap_or(0);
        (self.levels.len(), containers, self.carried_bytes())
    }

    #[cfg(test)]
    pub(super) fn copy(&self) -> Self {
        Self { levels: self.levels.clone(), pending: self.pending.clone() }
    }

    fn carried_bytes(&self) -> usize {
        self.pending.len() + self.levels.iter().map(Level::carried_bytes).sum::<usize>()
    }

    /// Finds the credentials in `buf`, the text that comes next. `more` says that the text goes on after it.
    pub(super) fn read(&self, buf: &str, rules: &RuleSet, more: bool) -> StoreResult<Reading> {
        self.read_with(buf, rules, more, &[])
    }

    /// What is in `text`, a whole one that is redacted already: a key that is too long to judge a value by is no reason to
    /// refuse it.
    pub(super) fn read_redacted(text: &str, rules: &RuleSet) -> StoreResult<Reading> {
        read_text(rules, &[], 0, text, false, &[], true)
    }

    /// [`Embedded::read`], `decided` being where headers of private keys start in the text whose key lines go on after
    /// `buf`, and where those lines end, if there are any.
    pub(super) fn read_with(
        &self,
        buf: &str,
        rules: &RuleSet,
        more: bool,
        decided: &[(usize, Option<usize>)],
    ) -> StoreResult<Reading> {
        if self.pending.is_empty() {
            return read_text(rules, &self.levels, 0, buf, more, decided, false);
        }
        // The text before the window ends in an escape: a value that was redacted to its end broke off there.
        let Fragment { text, places } = self.next_text(buf);
        let dropped = self.pending.len();
        let decided: Vec<_> = decided.iter().map(|&(at, end)| (at + dropped, end.map(|end| end + dropped))).collect();
        let mut reading = read_text(rules, &self.levels, 0, &text, more, &decided, false)?;
        reading.marks.clear();
        reading.lift(&places);
        reading.from = places.outer(reading.from);
        reading.spans.retain(|f| f.end > 0);
        Ok(reading)
    }
}

// ---- what is found ----------------------------------------------------------------------------------------------

/// A value to learn, once the window it is in is committed through `end`.
pub(super) struct Find {
    /// Where the match starts, as [`Span::context`] has it.
    pub(super) context: usize,
    pub(super) end: usize,
    pub(super) value: String,
    pub(super) kind: &'static str,
    /// The key, when it is a field's whole value.
    key: Option<Arc<str>>,
}

impl Find {
    pub(super) fn learn(&self, known: &mut Known) {
        match &self.key {
            Some(key) => known.learn_field(key, &self.value),
            None => known.learn(&self.value, self.kind),
        }
    }
}

/// A string's content as it is in the window, decoded, for the known values in it.
struct Decoded {
    inner: Fragment<'static>,
    /// The byte before it.
    before: Option<u8>,
}

/// The header of a private key that has no END line after it in the window.
#[derive(Clone, Copy)]
pub(super) struct Header {
    /// Its place in the window.
    pub(super) start: usize,
    pub(super) end: usize,
    /// How much of the text it was found in the window has after it.
    pub(super) left: usize,
    /// Whether it is that text's own, and in no string inside it.
    pub(super) direct: bool,
    /// Whether a string that is read by itself or an image comes after it: then no END line does.
    pub(super) apart: bool,
}

/// The text, or the content of a string that goes on after the window, when there are such headers in it.
pub(super) struct KeyText {
    /// How many strings it is inside.
    pub(super) depth: usize,
    pub(super) headers: Vec<Header>,
    strings: Strings,
    /// The search for the END line after the first of them that is not apart.
    line: EndLine,
}

impl KeyText {
    /// What `text[from..]` has, if anything, and in a string what is before that too: a key without an END line takes the
    /// rest of a string. `parts` are the contents of the strings in it, and `strings` is how they leave it.
    fn read(text: &str, from: usize, depth: usize, parts: &[(usize, usize)], strings: Strings) -> Option<Self> {
        // the rules read the text after an image by itself
        let mut start = from;
        for (at, _) in text[from..].match_indices("data:image/") {
            if from + at >= start
                && let Some(len) = image_url_end(&text[from + at..])
            {
                start = from + at + len;
            }
        }
        let header = |(a, b): (usize, usize), apart: bool| Header {
            start: a,
            end: b,
            left: text.len() - b,
            direct: parts[..parts.partition_point(|&(start, _)| start <= a)].last().is_none_or(|&(_, end)| end <= a),
            apart,
        };
        let before = open_headers(&text[..if depth > 0 { start } else { 0 }]);
        let mut headers: Vec<_> = before.into_iter().flat_map(|(found, _)| found).map(|h| header(h, true)).collect();
        let (found, line) = open_headers(&text[start..]).unwrap_or((Vec::new(), EndLine::new()));
        headers.extend(found.into_iter().map(|(a, b)| header((start + a, start + b), false)));
        (!headers.is_empty()).then_some(Self { depth, headers, strings, line })
    }

    /// The place of the first header in `text`, all that there is of a string, that may start a key.
    fn key_start(&self, text: &str) -> StoreResult<Option<usize>> {
        for header in &self.headers {
            if may_start_key(&text[text.len() - header.left..], header.direct, true)? {
                return Ok(Some(header.start));
            }
        }
        Ok(None)
    }

    fn lift(&mut self, places: &Places) {
        self.headers.iter_mut().for_each(|h| (h.start, h.end) = (places.outer(h.start), places.outer(h.end)));
        self.strings.each_place(|at| places.outer(at));
    }
}

/// The content of a string that goes on after the window.
pub(super) struct OpenText {
    decoded: Decoded,
    escaped: bool,
    /// What was found in it, by its own places, and where its last plain text starts.
    pub(super) spans: Vec<Span>,
    pub(super) from: usize,
    /// The start of an escape at the end of the text around it.
    rest: String,
}

impl OpenText {
    pub(super) fn text(&self) -> &str {
        &self.decoded.inner.text
    }

    /// The place in the window of the text's byte `at`, or of its end.
    pub(super) fn outer(&self, at: usize) -> usize {
        self.decoded.inner.places.outer(at)
    }

    /// Where the text starts and ends in the window.
    pub(super) fn range(&self) -> (usize, usize) {
        (self.outer(0), self.outer(self.text().len()))
    }

    /// The last place in the text that is not after `outer` in the window, `outer` being after its start.
    pub(super) fn inner(&self, outer: usize) -> usize {
        floor_char_boundary(self.text(), self.decoded.inner.places.inner(outer))
    }
}

/// What is in a window.
#[derive(Default)]
pub(super) struct Reading {
    /// Sorted and disjoint. One that ends with the window, in text that goes on, has `reached_eof`.
    pub(super) spans: Vec<Span>,
    /// What starts with the window and may be a credential only without the text before it, in a string that ends in the
    /// window. It was one in another reading, or the window would not start there, so it is redacted, but it hides
    /// nothing that goes on after it. Nor does a private key without an END line that takes the rest of such a string.
    alone: Vec<Span>,
    pub(super) finds: Vec<Find>,
    encoded: Vec<Decoded>,
    /// The strings inside strings that go on after the window, the outermost first.
    pub(super) open: Vec<OpenText>,
    /// Where the plain text at the end of the window starts: what is before it is JSON.
    pub(super) from: usize,
    /// The secret-named value that goes on after the window: its opening quote and the start of its content.
    pub(super) secret: Option<(usize, usize)>,
    /// Where a window may not start: inside a value that was treated by its key, with both its quotes, inside an image,
    /// and inside JSON that has an image in it.
    whole: Vec<(usize, usize)>,
    /// Where the containers and strings start that the window leaves open.
    pub(super) starts: Vec<usize>,
    /// The texts that go on after the window with headers of private keys in them that have no END line yet.
    pub(super) keys: Vec<KeyText>,
    /// Those in the text itself, not in the strings inside it.
    pub(super) marks: Vec<Mark>,
}

impl Reading {
    /// What a cut at `at` would split that has to stay whole.
    pub(super) fn whole_at(&self, at: usize) -> Option<(usize, usize)> {
        self.whole.iter().copied().filter(|&(start, end)| start < at && at < end).min_by_key(|&(start, _)| start)
    }

    fn redacts(&self) -> bool {
        self.spans.iter().any(|f| f.kind != KEEP_SPAN)
    }

    /// Leaves out the private keys that go on after the window.
    pub(super) fn forget_open_keys(&mut self) {
        let strings = self.open.iter_mut().map(|open| &mut open.spans);
        strings.chain([&mut self.spans]).for_each(|spans| spans.retain(|f| f.kind != "PRIVATE_KEY" || !f.reached_eof));
    }

    /// Reads `text[from..to]` as plain text, `open` when it goes on after `to`. `prev` is the byte before `text`.
    #[allow(clippy::too_many_arguments)]
    fn plain(
        &mut self,
        rules: &RuleSet,
        text: &str,
        Range { start: from, end: to }: Range<usize>,
        open: bool,
        decided: &[(usize, Option<usize>)],
        prev: Option<u8>,
        found: &mut Vec<Span>,
    ) {
        let decided: Vec<_> = decided
            .iter()
            .filter(|(at, _)| (from..to).contains(at))
            .map(|&(at, end)| (at - from, end.map(|end| end - from)))
            .collect();
        let mut spans = find_plain_spans_with(&text[from..to], rules, &decided, None);
        let mut alone = Vec::new();
        // a byte that a name or a token may have, or one before a name that makes it a path's last part
        let prev = prev.filter(|&c| from == 0 && (name_byte(c) || b"/\\".contains(&c)));
        if prev.is_some() && spans.iter().any(|f| f.context == 0 && f.kind != KEEP_SPAN) {
            let rest = find_plain_spans_with(&text[from..to], rules, &decided, prev);
            let same = |f: &Span| rest.iter().any(|r| (r.start, r.end) == (f.start, f.end));
            alone.extend(spans.into_iter().filter(|f| f.context == 0 && !same(f)));
            spans = rest;
        }
        let doubts = alone.len();
        for (i, f) in alone.into_iter().chain(spans).enumerate() {
            let reached_eof = open && f.is_open(to - from);
            let f = Span { reached_eof, ..f.offset(from) };
            if f.kind != KEEP_SPAN && !reached_eof {
                let value = text[f.start..f.end].to_owned();
                self.finds.push(Find { context: f.context, end: f.end, value, kind: f.kind, key: None });
            }
            if i < doubts { &mut self.alone } else { &mut *found }.push(f);
        }
    }

    /// Moves what was read in a string's content to its place in the text the string is in.
    fn lift(&mut self, places: &Places) {
        let outer = |at: usize| places.outer(at);
        for f in self.spans.iter_mut().chain(&mut self.alone) {
            (f.context, f.start, f.end) = (outer(f.context), outer(f.start), outer(f.end));
        }
        self.finds.iter_mut().for_each(|f| (f.context, f.end) = (outer(f.context), outer(f.end)));
        self.encoded.iter_mut().for_each(|e| e.inner.places.lift(places));
        self.open.iter_mut().for_each(|o| o.decoded.inner.places.lift(places));
        self.whole.iter_mut().for_each(|(a, b)| (*a, *b) = (outer(*a), outer(*b)));
        self.starts.iter_mut().for_each(|s| *s = outer(*s));
        self.keys.iter_mut().for_each(|k| k.lift(places));
        self.secret = self.secret.map(|(quote, content)| (outer(quote), outer(content)));
    }

    /// Adds the known values in the decoded strings to `found`, at their places in the window.
    pub(super) fn append_echoes(&self, known: &Known, found: &mut Vec<Span>) {
        let mut add = |d: &Decoded, open: bool| {
            let first = found.len();
            let place = |at| d.inner.places.outer(at);
            append_known_echoes(&d.inner.text, &self.spans, known, Some(&place), d.before, None, found);
            for f in &mut found[first..] {
                f.reached_eof = open && f.end == d.inner.places.end;
            }
        };
        self.encoded.iter().for_each(|d| add(d, false));
        self.open.iter().filter(|o| o.escaped).for_each(|o| add(&o.decoded, true));
    }

    /// Where the first known value starts that an escaped string may go on with after the window. Escapes make a value
    /// longer than the overlap that is kept for it.
    pub(super) fn open_echo(
        &self,
        known: &Known,
        spend: impl Fn(usize) -> StoreResult<()>,
    ) -> StoreResult<Option<usize>> {
        let mut first: Option<usize> = None;
        for open in self.open.iter().filter(|o| o.escaped) {
            if let Some(at) = known.open_echo(open.text(), open.decoded.before, &spend)? {
                first = Some(first.map_or(open.outer(at), |f| f.min(open.outer(at))));
            }
        }
        Ok(first)
    }
}

/// The JSON around container `id`, if all of it is in `text`, and where the image data starts in it. A key that comes
/// twice can take that name from an image, so this is not known before the outermost container ends.
fn image_data(text: &str, containers: &[Container], mut id: usize) -> Option<((usize, usize), Vec<usize>)> {
    while let Some(parent) = containers[id].parent.filter(|&p| containers[p].fate != Fate::Dead) {
        id = parent;
    }
    let Container { start: Some(start), end, fate: Fate::Valid, .. } = containers[id] else { return None };
    let value = serde_json::from_str::<Value>(&text[start..end]).ok()?;
    let mut at = start;
    let mut leaves = Vec::new();
    json_leaves(text, &mut at, "", false, Some(&value), &mut leaves);
    Some(((start, end), leaves.iter().filter(|leaf| leaf.image).map(|leaf| leaf.start).collect()))
}

/// Finds what is in `text`, that is `depth` strings deep. A value whose key is too long to judge it by is an error, or is
/// redacted where the text is `lenient`: one that is read by its keys only in case, and must not be refused for them.
fn read_text(
    rules: &RuleSet,
    levels: &[Level],
    depth: usize,
    text: &str,
    more: bool,
    decided: &[(usize, Option<usize>)],
    lenient: bool,
) -> StoreResult<Reading> {
    let mut out = Reading::default();
    let mut level = levels.first().cloned().unwrap_or_default();
    let prev = level.last;
    let key_strings = ((more || depth > 0) && text.contains("PRIVATE KEY")).then(|| {
        let mut strings = Strings::new(depth, level.clone());
        (strings.read(text, |at| at), strings)
    });
    let strings = matches!(level.token, Token::String(_)) || text.contains('"');
    let keep = if depth == 0 && more { Keep::Marked } else { Keep::All };
    let Scan { containers, parts, mut broken, marks, .. } =
        if depth < MAX_JSON_DEPTH && strings { level.scan(text, keep) } else { Scan::default() };
    out.marks = marks;
    let fate = |id: Option<usize>| match id.map(|id| containers[id].fate) {
        Some(Fate::Open) if !more => Fate::Dead,
        Some(fate) => fate,
        None => Fate::Dead,
    };
    if more {
        out.starts.extend(containers.iter().filter(|c| c.fate == Fate::Open).filter_map(|c| c.start));
    }

    // One search for all the strings and the text between them. In what is spelled with escapes it would miss something.
    let hits = rules.hits(text, !parts.is_empty());
    let mut found = Vec::new();
    // what depends on the end of a container or a string that the window does not have
    let mut doubtful = Vec::new();
    // `discover` reads these after the text they are in
    let mut quoted = Reading::default();
    let mut images = ((0, 0), Vec::new());
    let mut last = 0;
    for part in parts {
        let closed = part.end.is_some();
        if !closed && !more {
            // it never ends, so it is no string
            if part.escaped {
                broken.push((part.inner, part.quote.is_none()));
            }
            break;
        }
        let (parent, object) = (fate(part.parent), fate(part.object));
        if closed && parent == Fate::Dead && !part.nested && !part.escaped {
            continue; // a quoted word, read with the text around it
        }
        let name = if object == Fate::Dead { &Name::Other } else { &part.name };
        if matches!(name, Name::TooLong) {
            if !lenient {
                return Err(limit("a key in embedded JSON is too long"));
            }
            let end = part.end.map_or(part.inner.places.end, |end| end - 1);
            if part.from < end {
                doubtful.push(Span::new(part.from, end, "").with_context(part.quote.unwrap_or(part.from)));
            }
            continue;
        }
        let (key, value) = (name.secret(), &*part.inner.text);
        if let (Some(quote), Some(key), false) = (part.quote, key, closed)
            && may_be_secret(key, value)
        {
            // its content is not looked at: no window that starts after the quote sees it
            out.secret = Some((quote, part.from));
            break;
        }

        // a string that starts before the window has its own level; its key was seen not to matter
        let inside = if part.quote.is_none() { levels.get(1..).unwrap_or_default() } else { &[] };
        let before = inside.first().and_then(|l| l.last);
        let mut child = if closed && !part.escaped && !hits.within(part.from, part.from + value.len()) {
            Reading::default()
        } else {
            read_text(rules, inside, depth + 1, value, more && !closed, &[], lenient)?
        };
        // an image that goes on is not waited for: what is read of the rest is no name and no value
        let goes_on = |f: &&Span| f.kind != KEEP_SPAN || !f.reached_eof;
        let child_spans = if closed { Vec::new() } else { child.spans.iter().filter(goes_on).copied().collect() };
        let redacts = child.redacts();
        child.lift(&part.inner.places);

        // a string in JSON, or with JSON in it, is read by itself
        let leaf = closed && (parent == Fate::Valid || part.nested);
        let end = part.end.unwrap_or(text.len());
        if leaf {
            if let Some(quote) = part.quote.filter(|&quote| hits.within(last, quote)) {
                out.plain(rules, text, last..quote, false, decided, prev, &mut found);
            }
            last = end;
        }
        if let (Some(quote), true) = (part.quote, closed) {
            let certain = leaf && object != Fate::Open;
            if let (Fate::Valid, Name::Data, Some(id)) = (object, name, part.object)
                && images.0.1 < end
            {
                images = image_data(text, &containers, id).unwrap_or_default();
                if !images.1.is_empty() {
                    out.whole.push(images.0);
                }
            }
            let kept = images.1.binary_search(&quote).is_ok()
                || data_url(value)
                || is_marker(value)
                || key.is_some_and(|key| contextual_identifier(key, value) || field_reference(value) && !redacts);
            let whole = |kind| Span::new(part.from, end - 1, kind).with_context(quote);
            if key.is_some() {
                // The closing quote belongs to it. The marker of an empty value is there, and what the value leaves
                // open ends there: a string in it, or an escape in that.
                out.whole.push((quote, end));
            }
            if kept && certain {
                found.push(whole(KEEP_SPAN));
                continue;
            }
            if let Some(key) = key.filter(|key| !kept && secret_field(key, value)) {
                out.finds.append(&mut child.finds);
                let (value, key) = (value.to_owned(), Some(key.clone()));
                out.finds.push(Find { context: quote, end: end - 1, value, kind: "SECRET", key });
                if certain { &mut found } else { &mut doubtful }.push(whole(""));
                continue;
            }
        }

        out.alone.append(&mut child.alone);
        out.whole.append(&mut child.whole);
        out.starts.append(&mut child.starts);
        out.secret = child.secret;
        out.keys.append(&mut child.keys);
        if closed {
            if part.escaped {
                out.encoded.push(Decoded { inner: part.inner.into_owned(), before });
            }
        } else {
            out.starts.extend(part.quote);
            let decoded = Decoded { inner: part.inner.into_owned(), before };
            let rest = text[decoded.inner.places.end..].to_owned();
            out.open.push(OpenText { decoded, escaped: part.escaped, spans: child_spans, from: child.from, rest });
        }
        out.encoded.append(&mut child.encoded);
        out.open.append(&mut child.open);
        if leaf {
            found.append(&mut child.spans);
            out.finds.append(&mut child.finds);
        } else if closed && parent == Fate::Dead {
            quoted.spans.append(&mut child.spans);
            quoted.finds.append(&mut child.finds);
        } else {
            let (kept, redacted): (Vec<_>, Vec<_>) = child.spans.into_iter().partition(|f| f.kind == KEEP_SPAN);
            out.whole.extend(kept.iter().filter(|f| !f.reached_eof).map(|f| (f.start, f.end)));
            doubtful.extend(redacted);
            out.finds.append(&mut child.finds);
        }
    }

    // A record that breaks off leaves strings that are none. A window that ends before that reads them as strings, and
    // what is redacted may not depend on where the windows end: they are read as strings as far as they go. The text is not
    // refused for what they would say. A private key without an END line in one goes as far too.
    for (inner, starts_before) in broken {
        let inside = if starts_before { levels.get(1..).unwrap_or_default() } else { &[] };
        let before = inside.first().and_then(|l| l.last);
        let mut child = read_text(rules, inside, depth + 1, &inner.text, true, &[], true)?;
        child.lift(&inner.places);
        for keys in &child.keys {
            let text = keys.depth.checked_sub(depth + 2).map_or(&*inner.text, |at| child.open[at].text());
            let key = keys.key_start(text)?.map(|start| Span::new(start, inner.places.end, "PRIVATE_KEY"));
            out.alone.extend(key);
        }
        let secret = child.secret.map(|(quote, content)| Span::new(content, inner.places.end, "").with_context(quote));
        let redacted = child.spans.into_iter().chain(secret).filter(|f| f.kind != KEEP_SPAN && f.start < f.end);
        doubtful.extend(redacted.map(|f| Span { reached_eof: false, ..f }));
        out.finds.append(&mut child.finds);
        out.encoded.push(Decoded { inner: inner.into_owned(), before });
        out.encoded.append(&mut child.encoded);
        out.encoded.extend(child.open.into_iter().map(|open| open.decoded));
    }

    if hits.within(last, text.len()) {
        out.plain(rules, text, last..text.len(), more, decided, prev, &mut found);
    }
    out.from = last;
    let keys = key_strings.and_then(|(parts, strings)| KeyText::read(text, last, depth, &parts, strings));
    if more {
        out.keys.extend(keys);
    } else if let Some(start) = keys.map(|keys| keys.key_start(text)).transpose()?.flatten() {
        out.alone.push(Span::new(start, text.len(), "PRIVATE_KEY"));
    }
    if more && containers.iter().any(|c| c.fate == Fate::Open) {
        // The text may end where the open container starts, and then what is found there and goes on into it is none: it
        // may not give way to one of these, since it hides others.
        let (kept, redacted): (Vec<_>, Vec<_>) = quoted.spans.into_iter().partition(|f| f.kind == KEEP_SPAN);
        found.extend(kept);
        doubtful.extend(redacted);
    } else {
        found.append(&mut quoted.spans);
    }
    out.finds.append(&mut quoted.finds);
    if more || depth == 0 {
        doubtful.append(&mut out.alone);
    }
    out.spans = join(first_and_longest(found), doubtful);
    Ok(out)
}

/// `certain`, sorted and disjoint, with all that `doubtful` redacts redacted as well: where two overlap, one marker
/// stands for both.
pub(super) fn join(certain: Vec<Span>, mut doubtful: Vec<Span>) -> Vec<Span> {
    if doubtful.is_empty() {
        return certain;
    }
    // of two that start together the longer comes first, then the doubtful one: a whole field before a rule's find
    doubtful.extend(certain);
    doubtful.sort_by(|x, y| x.start.cmp(&y.start).then(y.end.cmp(&x.end)));
    let mut out: Vec<Span> = Vec::with_capacity(doubtful.len());
    for f in doubtful {
        match out.last_mut() {
            Some(last) if f.start < last.end => {
                if last.kind == KEEP_SPAN {
                    *last = f;
                } else if f.kind != KEEP_SPAN {
                    last.context = last.context.min(f.context);
                    last.end = last.end.max(f.end);
                    last.reached_eof |= f.reached_eof;
                }
            }
            _ => out.push(f),
        }
    }
    out
}

// ---- reading ahead ----------------------------------------------------------------------------------------------

/// What comes after the window in a string that goes on, decoded from what comes after the window in the text.
#[derive(Clone)]
pub(super) struct Ahead<S> {
    src: S,
    /// For each string on the way in, what was read of the text around it and is not decoded yet.
    rest: Vec<String>,
    ended: bool,
}

impl<S> Ahead<S> {
    /// `open` are the strings on the way in, through the one that is read.
    pub(super) fn new(src: S, open: &[OpenText]) -> Self {
        Self { src, rest: open.iter().map(|o| o.rest.clone()).collect(), ended: false }
    }
}

impl<S: DecodedSource> DecodedSource for Ahead<S> {
    fn fill(&mut self, out: &mut String, max: usize) -> StoreResult<bool> {
        let before = out.len();
        while out.len() == before && !self.ended {
            self.ended = !self.src.fill(&mut self.rest[0], max)?;
            for i in 0..self.rest.len() {
                let mut decoded = String::new();
                let (used, stop) = unescape(&self.rest[i], |piece, _| decoded.push_str(piece));
                self.rest[i].drain(..used);
                self.ended |= stop != Stop::End;
                self.rest.get_mut(i + 1).unwrap_or(out).push_str(&decoded);
            }
        }
        Ok(out.len() > before)
    }
}

/// The strings in a text, as far as it was read. `discover` reads a string that is in JSON, or has JSON in it, by
/// itself, and the text around it in two parts: no private key goes on through it.
///
/// What is in the text comes first here, in its own places, then what is read ahead, in those of the source.
#[derive(Clone)]
struct Strings {
    /// Whether the text is too deep to be looked at for strings.
    deep: bool,
    level: Level,
    /// For each container that is open, where the last string directly in it ends: it is read by itself if the container
    /// is valid.
    ends: Vec<Option<usize>>,
    /// Where the last string ends that is read by itself.
    apart: Option<usize>,
    /// Where the last string ends, or what looked like one.
    closed: Option<usize>,
    /// The start of an escape at the end of what was read.
    rest: String,
}

impl Strings {
    fn new(depth: usize, mut level: Level) -> Self {
        // one that is redacted already is a string of the text like the others
        if let Token::String(open) = &mut level.token {
            open.skip = false;
        }
        Self { deep: depth >= MAX_JSON_DEPTH, level, ends: Vec::new(), apart: None, closed: None, rest: String::new() }
    }

    /// Whether what was read ends in a string, or in what looks like one.
    fn in_string(&self) -> bool {
        matches!(self.level.token, Token::String(_))
    }

    fn each_place(&mut self, to: impl Fn(usize) -> usize) {
        let places = self.ends.iter_mut().chain([&mut self.apart, &mut self.closed]);
        places.flatten().for_each(|at| *at = to(*at));
    }

    /// Reads on through `text`; `place` says where its bytes are. Returns where the contents of the strings in it are.
    fn read(&mut self, text: &str, place: impl Fn(usize) -> usize) -> Vec<(usize, usize)> {
        if self.deep {
            return Vec::new();
        }
        let cut = self.rest.len();
        let text = [self.rest.as_str(), text].concat();
        let place = |at: usize| place(at.saturating_sub(cut));
        let scan = self.level.scan(&text, Keep::All);
        let mut ends = std::mem::take(&mut self.ends);
        ends.resize(scan.containers.len(), None);
        for part in &scan.parts {
            match (part.end, part.parent) {
                (Some(end), _) if part.nested => self.apart = self.apart.max(Some(place(end))),
                (Some(end), Some(parent)) => ends[parent] = Some(place(end)),
                _ => {}
            }
        }
        for (_, end) in scan.containers.iter().zip(&ends).filter(|(c, _)| c.fate == Fate::Valid) {
            self.apart = self.apart.max(*end);
        }
        self.closed = scan.closed.map(place).or(self.closed);
        self.ends = scan.ids.iter().map(|&id| ends[id]).collect();
        self.rest = text[scan.used..].to_owned();
        scan.parts.iter().map(|p| (p.from, p.end.unwrap_or(text.len()))).collect()
    }
}

/// What comes after the window in a text or in a string inside it, decoded, with its places in the source.
#[derive(Clone)]
struct Onward<S> {
    src: S,
    /// How much of the source has been read.
    read: usize,
    /// For each string on the way in, what was read of the text around it and is not decoded yet.
    rest: Vec<String>,
    /// Whether the string has ended, or the text.
    ended: bool,
    /// How much to read next: little at first, as most keys are short, then more, to ask the source less often.
    step: usize,
}

impl<S> Onward<S> {
    fn next(&mut self, fill: &mut Fill<'_, S>) -> StoreResult<Option<Fragment<'static>>> {
        let mut text = String::with_capacity(self.step + 64);
        if self.ended || !fill(&mut self.src, &mut text, self.step)? {
            self.ended = true;
            return Ok(None);
        }
        self.step = (2 * self.step).min(STREAM_STRING_WINDOW_BYTES);
        let places = Places { start: self.read, moved: Vec::new(), len: text.len(), end: self.read + text.len() };
        self.read += text.len();
        let mut part = Fragment { text: text.into(), places };
        for rest in &mut self.rest {
            let around = part.after(rest);
            let (mut inner, used, stop) = Fragment::decode(&around.text, 0);
            inner.places.lift(&around.places);
            self.ended |= stop != Stop::End;
            part = inner.into_owned();
            *rest = around.text[used..].to_owned();
        }
        Ok(Some(part))
    }
}

/// Reads on after the window in a text or in a string inside it.
#[derive(Clone)]
pub(super) struct After<S> {
    ahead: Onward<S>,
    /// What was read last, and how much of that is behind.
    part: Fragment<'static>,
    at: usize,
}

impl<S> After<S> {
    /// `way` are the strings on the way to the text, and `read` is how much of the source has been read.
    pub(super) fn new(way: &[OpenText], src: S, read: usize) -> Self {
        let rest = way.iter().map(|o| o.rest.clone()).collect();
        let ahead = Onward { src, read, rest, ended: false, step: AHEAD_CHUNK_BYTES };
        let places = Places { start: read, end: read, ..Places::default() };
        Self { ahead, part: Fragment { text: Cow::default(), places }, at: 0 }
    }

    /// Starts in the window, at `at` in the part of the text that the window has.
    pub(super) fn within(w: KeyWindow<'_>, way: &[OpenText], src: S, at: usize) -> Self {
        let from = w.read - w.buf.len();
        let part = match way.last() {
            Some(open) => {
                let Fragment { text, places } = open.decoded.inner.clone();
                let Places { start, moved, len, end } = places;
                let moved = moved.into_iter().map(|(at, place)| (at, from + place)).collect();
                Fragment { text, places: Places { start: from + start, moved, len, end: from + end } }
            }
            None => {
                let places = Places { start: from, moved: Vec::new(), len: w.buf.len(), end: w.read };
                Fragment { text: w.buf.to_owned().into(), places }
            }
        };
        Self { part, at, ..Self::new(way, src, w.read) }
    }

    /// Some of the text that comes next, or none at its end.
    pub(super) fn text(&mut self, fill: &mut Fill<'_, S>) -> StoreResult<&str> {
        while self.at == self.part.text.len() {
            let Some(part) = self.ahead.next(fill)? else { return Ok("") };
            (self.part, self.at) = (part, 0);
        }
        Ok(&self.part.text[self.at..])
    }

    /// Leaves the next `len` bytes behind.
    pub(super) fn skip(&mut self, len: usize) {
        self.at += len;
    }

    /// How much of what [`After::text`] gave last comes before `place` in the source.
    pub(super) fn len_to(&self, place: usize) -> usize {
        self.part.places.inner(place).saturating_sub(self.at)
    }

    /// How much of the source comes before the text that comes next.
    pub(super) fn place(&self) -> usize {
        self.place_of(0)
    }

    /// How much of the source comes before the byte `at` of the text that comes next.
    pub(super) fn place_of(&self, at: usize) -> usize {
        self.part.places.outer(self.at + at)
    }
}

/// The search for the END lines in a text that goes on after the window. It goes on from where it was for one header
/// when the next asks.
pub(super) struct EndSearch<S> {
    /// How many strings the text is inside.
    pub(super) depth: usize,
    after: After<S>,
    strings: Strings,
    line: EndLine,
    /// How much `line` had read, and how much of the source had been, at the end of the window that it started in.
    window: (usize, usize),
    /// The END line that was found last: where it starts in what `line` reads, whether another line ends there, and where
    /// it ends in the source.
    found: Option<((usize, bool), usize)>,
    /// Where the last one ends that was passed over because of such a line.
    passed: Option<usize>,
    /// Where one ends in the source that comes later in the same text, as a search before this one found.
    pub(super) later: Option<usize>,
}

impl<S> EndSearch<S> {
    /// Starts after the window that `text` is in, `way` being the strings on the way to it. The window starts at `from`
    /// in the source, of which `read` has been read.
    pub(super) fn new(text: &KeyText, way: &[OpenText], src: S, read: usize, from: usize) -> Self {
        let mut strings = text.strings.clone();
        strings.each_place(|at| from + at);
        Self {
            depth: text.depth,
            after: After::new(way, src, read),
            strings,
            line: text.line.clone(),
            window: (text.line.read, read),
            found: None,
            passed: None,
            later: None,
        }
    }

    /// Whether it is known for a header in a window through which `read` has been read of the source how far away an END
    /// line is. How much of a string is between two windows is not, where it has escapes.
    pub(super) fn is_exact(&self, read: usize) -> bool {
        self.depth == 0 || self.window.1 == read
    }

    /// Whether this is about the text at the end of such a window.
    pub(super) fn covers(&self, read: usize) -> bool {
        // a string that ended before that was another
        let After { ahead, part, .. } = &self.after;
        read <= ahead.read && (self.depth == 0 || !ahead.ended || read <= part.places.end)
    }

    /// How much of the source comes before the end of the END line that belongs to `header`, a header in the window that
    /// ends where `read` has been read, and whether a string starts or ends between the two, or what may be an image.
    /// `None` when the text ends first, the line is over `reach` bytes away, or an image is between them, or a string that is
    /// read by itself.
    pub(super) fn end(
        &mut self,
        header: Header,
        read: usize,
        from: usize,
        reach: isize,
        fill: &mut Fill<'_, S>,
    ) -> StoreResult<Option<(usize, bool)>> {
        let (start, end) = (from + header.start, from + header.end);
        // where this is not known, this is too much, and a line counts that may be too far away
        let exact = self.is_exact(read);
        // the header may end before `line` starts
        let after = (self.window.0 + (read - self.window.1)) as isize - header.left as isize;
        let too_far = |at: usize| at as isize - after > reach;
        let passed = |search: &Self| Ok(search.passed.filter(|&through| through > end).map(|through| (through, true)));
        loop {
            // one that starts right after the header is not it: something has to be between the two
            let before = |&((at, _), through): &((usize, bool), usize)| through <= end || exact && at as isize <= after;
            self.found = self.found.filter(|found| !before(found));
            // neither a string that is read by itself nor an image is a part of a key
            let (image, maybe_image) = self.line.images();
            let behind = |at: Option<usize>| at.is_some_and(|at| at as isize >= after);
            if self.strings.apart.is_some_and(|at| at > start) || behind(image) {
                return passed(self);
            }
            if let Some(((at, touches), through)) = self.found {
                if exact && too_far(at) {
                    return passed(self);
                }
                let closed = self.strings.closed.is_some_and(|at| at > start)
                    || header.direct && self.strings.in_string()
                    || behind(maybe_image);
                if !touches || header.direct && !closed {
                    return Ok(Some((through, closed)));
                }
                // read by itself, a string between the two may have a header there, whose END line is the next
                (self.found, self.passed) = (None, Some(through));
            }
            if too_far(self.line.next_at()) || self.after.text(fill)?.is_empty() {
                return passed(self);
            }
            let After { part, at, .. } = &self.after;
            let text = &part.text[*at..];
            let through = self.line.feed(text.as_bytes());
            let to = through.unwrap_or(text.len());
            self.strings.read(&text[..to], |i| part.places.outer(at + i));
            self.after.skip(to);
            if through.is_some() {
                self.found = Some((self.line.found_at(), self.after.place()));
            }
        }
    }
}
