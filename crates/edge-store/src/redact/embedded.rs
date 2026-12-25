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

use std::sync::Arc;

use serde_json::Value;

use super::guards::{contextual_identifier, data_url, field_reference, secret_field, secret_name};
use super::json::json_leaves;
use super::rules::{
    KEEP_SPAN, Known, MAX_JSON_DEPTH, MAX_JSON_HEIGHT, RuleSet, Span, append_known_echoes, find_plain_spans,
    first_and_longest, is_marker, secret_byte,
};
use super::window::{DecodedSource, floor_char_boundary};
use crate::{StoreError, StoreResult};

/// The longest key a value is treated by.
const MAX_KEY_BYTES: usize = 4 * 1024;
/// The longest start of a number that is carried; what goes on after a longer one is taken for a number.
const MAX_SCALAR_BYTES: usize = 512;
/// The most that is carried from one window to the next, keys and unfinished escapes together.
const MAX_CARRIED_BYTES: usize = 64 * 1024;

fn limit(what: &str) -> StoreError {
    StoreError::ScopeLimitExceeded(format!("streaming redaction: {what}"))
}

// ---- a string's content -----------------------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stop {
    /// The text ends here, or in an escape that starts here.
    End,
    /// The string's closing quote is here.
    Quote,
    /// What is here is in no JSON string.
    Bad,
}

/// The character that the escape at `b`'s start stands for and its width; `None` when `b` ends in it.
fn escape(b: &[u8]) -> Result<Option<(char, usize)>, ()> {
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
fn unescape(raw: &str, mut push: impl FnMut(&str, usize)) -> (usize, Stop) {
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
        for run in 0..=self.moved.len() {
            let (from, place) = self.run(run);
            let next = self.moved.get(run).map_or(self.len, |&(i, _)| i);
            if run > 0 {
                moved.push((from, around.outer(place)));
            }
            let first = around.moved.partition_point(|&(i, _)| i <= place);
            let inside = around.moved[first..].iter().take_while(|&&(i, _)| i < place + (next - from));
            moved.extend(inside.map(|&(i, outer)| (from + (i - place), outer)));
        }
        (self.start, self.end, self.moved) = (around.outer(self.start), around.outer(self.end), moved);
    }
}

/// A part of a string's content, decoded.
#[derive(Clone, Default)]
struct Fragment {
    text: String,
    places: Places,
}

impl Fragment {
    /// Decodes the content that starts at `from` in `text`, and says where it stops and why.
    fn decode(text: &str, from: usize) -> (Self, usize, Stop) {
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
        (Self { text: out, places }, end, stop)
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
struct Part {
    /// Its opening quote, when it is in the text.
    quote: Option<usize>,
    /// Where its content starts, and where it ends after the closing quote.
    from: usize,
    end: Option<usize>,
    inner: Fragment,
    /// Whether it may read otherwise than the text it is in.
    escaped: bool,
    nested: bool,
    /// The key it is the value of, through any arrays.
    name: Name,
    parent: Option<usize>,
    object: Option<usize>,
}

/// What [`Level::scan`] saw.
#[derive(Default)]
struct Scan {
    containers: Vec<Container>,
    /// The places of the level's frames in `containers`.
    ids: Vec<usize>,
    parts: Vec<Part>,
    /// How much of the text was read: all, but for an unfinished escape at its end.
    used: usize,
}

impl Level {
    /// Reads on through `text`, splitting it into tokens as `json_candidates` does and checking them as a parser does.
    /// Keeps all strings, or only the one that is open at the end.
    fn scan(&mut self, text: &str, all: bool) -> Scan {
        let mut scan = Scan {
            containers: (0..self.frames.len())
                .map(|id| Container { start: None, end: 0, fate: Fate::Open, parent: id.checked_sub(1) })
                .collect(),
            ids: (0..self.frames.len()).collect(),
            parts: Vec::new(),
            used: text.len(),
        };
        let b = text.as_bytes();
        let mut at = 0;
        if let Token::String(open) = &self.token {
            let open = open.clone();
            at = self.string(open, text, None, 0, all, &mut scan);
        }
        while at < b.len() {
            if self.frames.is_empty() {
                match b[at..].iter().position(|&c| c == b'"' || c == b'{' || c == b'[') {
                    Some(n) => at += n,
                    None => break,
                }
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
                    let open = OpenString { key, valid: true, nested: false, skip: false, head: String::new() };
                    at = self.string(open, text, Some(at), at + 1, all, &mut scan);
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
    fn kill(&mut self, scan: &mut Scan) {
        self.frames.clear();
        for id in scan.ids.drain(..) {
            scan.containers[id].fate = Fate::Dead;
        }
    }

    fn open(&mut self, object: bool, at: usize, scan: &mut Scan) {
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

    fn close(&mut self, object: bool, end: usize, scan: &mut Scan) {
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
    fn scalar(&mut self, scalar: Option<String>, text: &str, at: usize, scan: &mut Scan) -> usize {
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
    fn string(
        &mut self,
        mut open: OpenString,
        text: &str,
        quote: Option<usize>,
        from: usize,
        all: bool,
        scan: &mut Scan,
    ) -> usize {
        self.token = Token::None;
        let mut inner = Fragment::default();
        let (mut at, mut stop) = (from, Stop::Bad);
        if open.valid {
            (inner, at, stop) = Fragment::decode(text, from);
            open.nested |= inner.text.contains(['{', '[']);
        }
        if stop == Stop::Bad {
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
        if open.valid && !open.skip && (all || !closed) {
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
        let mut scan = levels[depth].scan(text, false);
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

impl Embedded {
    pub(super) fn new() -> Self {
        Self { levels: vec![Level::default()], pending: String::new() }
    }

    /// `buf`, the text that comes next, after the start of an escape that was dropped before it ended. The places are
    /// those in `buf`, where that start has none.
    fn next_text(&self, buf: &str) -> Fragment {
        let dropped = self.pending.len();
        let text = [self.pending.as_str(), buf].concat();
        let moved = (1..=dropped).map(|at| (at, 0)).collect();
        let places = Places { start: 0, moved, len: text.len(), end: buf.len() };
        Fragment { text, places }
    }

    /// The longest part of `text`, which comes next, that ends in no escape: what is in a string is not cut inside a
    /// character.
    pub(super) fn whole_escapes(&self, text: &str) -> usize {
        let mut levels = self.levels.clone();
        if self.pending.is_empty() {
            return advance(&mut levels, 0, text);
        }
        advance(&mut levels, 0, &[self.pending.as_str(), text].concat()).saturating_sub(self.pending.len())
    }

    /// `buf`, the text that comes next, and what it is in each of the `depth` strings around the window's start. Each
    /// has its places in `buf`. With them, where the innermost of those strings ends that end in `buf`.
    fn texts(&self, buf: &str, depth: usize) -> (Vec<Fragment>, Option<usize>) {
        let mut texts = vec![self.next_text(buf)];
        let mut ends = None;
        for outer in 0..depth {
            let outer = &texts[outer];
            let (mut inner, _, stop) = Fragment::decode(&outer.text, 0);
            inner.places.lift(&outer.places);
            if stop != Stop::End {
                ends = Some(inner.places.end);
            }
            texts.push(inner);
        }
        (texts, ends)
    }

    /// What `buf`, the text that comes next, is in the string that the window's start is `depth` strings deep in.
    pub(super) fn inside(&self, buf: &str, depth: usize) -> Inside {
        let (mut texts, ends) = self.texts(buf, depth);
        Inside { inner: texts.pop().expect("there is the text itself"), ended: ends.is_some() }
    }

    /// Reads on through `text`, which leaves the window.
    pub(super) fn feed(&mut self, text: &str) -> StoreResult<()> {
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
        if self.carried_bytes() > MAX_CARRIED_BYTES {
            return Err(limit("the keys around embedded JSON are too long to carry"));
        }
        Ok(())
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
            let across = found.iter().filter(|f| f.kind != KEEP_SPAN && places.outer(f.start) < end);
            let ends = across.map(|f| places.outer(f.end));
            used = ends.fold(used, usize::max);
        }
        self.feed(&buf[..used])?;
        if used == end {
            self.set_skip(false);
        } else if self.in_secret() {
            return Err(limit("a value that is known ends in a secret field"));
        }
        Ok(used)
    }

    /// How many levels there are, the most containers that are open in one, and how many bytes are carried in them.
    #[cfg(test)]
    pub(super) fn size(&self) -> (usize, usize, usize) {
        let containers = self.levels.iter().map(|l| l.frames.len()).max().unwrap_or(0);
        (self.levels.len(), containers, self.carried_bytes())
    }

    fn carried_bytes(&self) -> usize {
        self.pending.len() + self.levels.iter().map(Level::carried_bytes).sum::<usize>()
    }

    /// Whether the innermost open string is the value of a secret-named field.
    fn in_secret(&self) -> bool {
        let open = self.levels.iter().rfind(|l| matches!(l.token, Token::String(_)));
        open.is_some_and(|l| {
            let named = l.frames.iter().rfind(|f| f.object).is_some_and(|f| f.name.secret().is_some());
            named && !matches!(&l.token, Token::String(open) if open.key)
        })
    }

    /// Finds the credentials in `buf`, the text that comes next. `more` says that the text goes on after it.
    pub(super) fn read(&self, buf: &str, rules: &RuleSet, more: bool) -> StoreResult<Reading> {
        if self.pending.is_empty() {
            return read_text(rules, &self.levels, 0, buf, more);
        }
        // The text before the window ends in an escape: a value that was redacted to its end broke off there.
        let Fragment { text, places } = self.next_text(buf);
        let mut reading = read_text(rules, &self.levels, 0, &text, more)?;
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
    value: String,
    kind: &'static str,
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
    inner: Fragment,
    /// The byte before it.
    before: Option<u8>,
}

/// A part of the text as it is in a string inside it.
pub(super) struct Inside {
    inner: Fragment,
    /// Whether the string ends in this part.
    pub(super) ended: bool,
}

impl Inside {
    pub(super) fn text(&self) -> &str {
        &self.inner.text
    }

    /// The place in the window of the text's byte `at`, or of its end.
    pub(super) fn outer(&self, at: usize) -> usize {
        self.inner.places.outer(at)
    }
}

/// A private key at a window's start whose lines go on after the window.
#[derive(Clone, Copy)]
pub(super) struct OpenKey {
    /// How many strings inside the text it is in.
    pub(super) depth: usize,
    /// Whether the window ends in one of its lines.
    pub(super) mid_line: bool,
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
    /// The private key at the window's start that goes on after it, in the outermost text that has its lines as such.
    pub(super) open_key: Option<OpenKey>,
}

impl Reading {
    /// What a cut at `at` would split that has to stay whole.
    pub(super) fn whole_at(&self, at: usize) -> Option<(usize, usize)> {
        self.whole.iter().copied().filter(|&(start, end)| start < at && at < end).min_by_key(|&(start, _)| start)
    }

    fn redacts(&self) -> bool {
        self.spans.iter().any(|f| f.kind != KEEP_SPAN)
    }

    /// Reads `text[from..to]` as plain text, `open` when it goes on after `to`.
    fn plain(&mut self, rules: &RuleSet, text: &str, from: usize, to: usize, open: bool, found: &mut Vec<Span>) {
        for f in find_plain_spans(&text[from..to], rules) {
            let reached_eof = open && (f.reached_eof || f.end == to - from);
            let f = Span { reached_eof, ..f.offset(from) };
            if f.kind != KEEP_SPAN && !reached_eof {
                let value = text[f.start..f.end].to_owned();
                self.finds.push(Find { context: f.context, end: f.end, value, kind: f.kind, key: None });
            }
            found.push(f);
        }
    }

    /// Moves what was read in a string's content to its place in the text the string is in.
    fn lift(&mut self, places: &Places) {
        let outer = |at: usize| places.outer(at);
        for f in &mut self.spans {
            (f.context, f.start, f.end) = (outer(f.context), outer(f.start), outer(f.end));
        }
        self.finds.iter_mut().for_each(|f| (f.context, f.end) = (outer(f.context), outer(f.end)));
        self.encoded.iter_mut().for_each(|e| e.inner.places.lift(places));
        self.open.iter_mut().for_each(|o| o.decoded.inner.places.lift(places));
        self.whole.iter_mut().for_each(|(a, b)| (*a, *b) = (outer(*a), outer(*b)));
        self.starts.iter_mut().for_each(|s| *s = outer(*s));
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

fn read_text(rules: &RuleSet, levels: &[Level], depth: usize, text: &str, more: bool) -> StoreResult<Reading> {
    let mut out = Reading::default();
    let mut level = levels.first().cloned().unwrap_or_default();
    let strings = matches!(level.token, Token::String(_)) || text.contains('"');
    let Scan { containers, parts, .. } =
        if depth < MAX_JSON_DEPTH && strings { level.scan(text, true) } else { Scan::default() };
    let fate = |id: Option<usize>| match id.map(|id| containers[id].fate) {
        Some(Fate::Open) if !more => Fate::Dead,
        Some(fate) => fate,
        None => Fate::Dead,
    };
    if more {
        out.starts.extend(containers.iter().filter(|c| c.fate == Fate::Open).filter_map(|c| c.start));
    }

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
            break; // it never ends, so it is no string
        }
        let (parent, object) = (fate(part.parent), fate(part.object));
        if closed && parent == Fate::Dead && !part.nested && !part.escaped {
            continue; // a quoted word, read with the text around it
        }
        let name = if object == Fate::Dead { &Name::Other } else { &part.name };
        if matches!(name, Name::TooLong) {
            return Err(limit("a key in embedded JSON is too long"));
        }
        let (key, value) = (name.secret(), part.inner.text.as_str());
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
        let mut child = read_text(rules, inside, depth + 1, value, more && !closed)?;
        // an image that goes on is not waited for: what is read of the rest is no name and no value
        let goes_on = |f: &&Span| f.kind != KEEP_SPAN || !f.reached_eof;
        let child_spans = if closed { Vec::new() } else { child.spans.iter().filter(goes_on).copied().collect() };
        let redacts = child.redacts();
        child.lift(&part.inner.places);

        // a string in JSON, or with JSON in it, is read by itself
        let leaf = closed && (parent == Fate::Valid || part.nested);
        let end = part.end.unwrap_or(text.len());
        if leaf {
            if let Some(quote) = part.quote {
                out.plain(rules, text, last, quote, false, &mut found);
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

        out.whole.append(&mut child.whole);
        out.starts.append(&mut child.starts);
        out.secret = child.secret;
        if part.quote.is_none() && !closed {
            out.open_key = child.open_key.map(|key| OpenKey { depth: key.depth + 1, ..key });
        }
        let decoded = Decoded { inner: part.inner, before };
        if closed {
            if part.escaped {
                out.encoded.push(decoded);
            }
        } else {
            out.starts.extend(part.quote);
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

    out.plain(rules, text, last, text.len(), more, &mut found);
    out.from = last;
    if let Some(f) = found.iter().find(|f| f.start == 0 && f.reached_eof && f.kind == "PRIVATE_KEY") {
        out.open_key = Some(OpenKey { depth: 0, mid_line: f.end == text.len() });
    }
    found.append(&mut quoted.spans);
    out.finds.append(&mut quoted.finds);
    out.spans = join(first_and_longest(found), doubtful);
    Ok(out)
}

/// `certain`, sorted and disjoint, with all that `doubtful` redacts redacted as well: where two overlap, one marker
/// stands for both.
fn join(certain: Vec<Span>, mut doubtful: Vec<Span>) -> Vec<Span> {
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
