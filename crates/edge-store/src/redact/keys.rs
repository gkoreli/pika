//! Private keys that a window does not have to their end.
//!
//! The whole text shows where a key ends: at its END line, or without one after its base64 lines. A window that has a
//! header without an END line reads on after its own end until it knows too. Of what is read only its place counts: it
//! is not kept, and the scrubbers skip what is found through its end when it is in no window as a whole. Discovery reads
//! on in it: a header may only name a key, and then a value that comes after it may come again after the END line.

use std::cmp::Reverse;
use std::collections::VecDeque;
use std::sync::LazyLock;

use regex::Regex;

use super::embedded::{Embedded, EndSearch, Find, Header, KeyText, Reading};
use super::rules::{
    KEEP_SPAN, KEY_HEADER, Known, MAX_ARMOR_HEADER_BYTES, MAX_ARMOR_HEADER_LINES, RuleSet, Span, blanks_end,
    is_partial_line_break_at_eof, is_partial_pgp_crc, is_pgp_crc, key_base64_tail, key_lines_end, line_break,
};
use super::window::floor_char_boundary;
use crate::StoreResult;

/// How far after a header its END line may be, in the text or the string that the header is in.
const KEY_REACH_BYTES: isize = 256 * 1024;
/// What is read ahead at once, or at first.
pub(super) const AHEAD_CHUNK_BYTES: usize = 4 * 1024;
/// How much of a line tells whether it is one of an armor header.
const ARMOR_LOOK_BYTES: usize = MAX_ARMOR_HEADER_BYTES + 128;

/// Reads on in a source that needs more than itself for it.
pub(super) type Fill<'f, S> = dyn FnMut(&mut S, &mut String, usize) -> StoreResult<bool> + 'f;

// ---- the END line -----------------------------------------------------------------------------------------------

#[derive(Clone)]
enum EndState {
    /// After as many dashes, up to five.
    Dashes(u8),
    /// After five dashes and as much of `END `.
    Tag(u8),
    /// In the words after that: the last of them, from the blank before on.
    Label(String),
    /// After the words of a private key and as many dashes.
    Close(u8),
}

/// Finds the END line of a private key, as the PRIVATE_KEY rule has it, in a text that comes in parts. It keeps no more
/// of a line that is cut than the last words, however long the line is.
#[derive(Clone)]
pub(super) struct EndLine {
    state: EndState,
    /// How much was read.
    pub(super) read: usize,
    /// Where the line starts that was found last, or that the text read so far may end in.
    start: usize,
    /// The last characters that are no dashes, and whether they were a key's when that line started.
    last: [u8; 3],
    touches: bool,
    /// How much of the start of an image's URL was read.
    image: usize,
    /// Where the comma of the last image is, and where one last had a character before it that may be a blank, so that it
    /// may be none. The rules read the text after an image by itself.
    image_at: Option<usize>,
    maybe_image: Option<usize>,
}

impl EndLine {
    const LABEL: usize = " PRIVATE KEY BLOCK".len();

    pub(super) fn new() -> Self {
        Self {
            state: EndState::Dashes(0),
            read: 0,
            start: 0,
            last: [0; 3],
            touches: false,
            image: 0,
            image_at: None,
            maybe_image: None,
        }
    }

    /// Looks for an image as [`image_url_end`](super::guards::image_url_end) has it.
    fn feed_image(&mut self, c: u8, at: usize) {
        const START: &[u8] = b"data:image/";
        if let Some(&next) = START.get(self.image) {
            self.image = if c == next { self.image + 1 } else { usize::from(c == START[0]) };
        } else if c == b',' {
            (self.image, self.image_at) = (0, Some(at));
        } else if !c.is_ascii() {
            (self.image, self.maybe_image) = (0, Some(at));
        } else if c.is_ascii_whitespace() || c == 0x0b || b"\"'<>`\\".contains(&c) {
            self.image = 0;
        }
    }

    /// Reads `b` through the end of the first END line, and says where that is.
    pub(super) fn feed(&mut self, b: &[u8]) -> Option<usize> {
        for (i, &c) in b.iter().enumerate() {
            self.feed_image(c, self.read + i);
            let last = self.last;
            if c != b'-' {
                self.last = [last[1], last[2], c];
            }
            let next = match &mut self.state {
                EndState::Dashes(5) if c == b'E' => {
                    self.start = self.read + i - 5;
                    // `PRIVATE KEY` or `PRIVATE KEY BLOCK`, then dashes
                    self.touches = matches!(&last, b"KEY" | b"OCK");
                    Some(EndState::Tag(1))
                }
                EndState::Dashes(n) if c == b'-' => Some(EndState::Dashes((*n + 1).min(5))),
                EndState::Tag(n) if c == b"END "[usize::from(*n)] => {
                    Some(if *n == 3 { EndState::Label(" ".to_owned()) } else { EndState::Tag(*n + 1) })
                }
                EndState::Label(label) if c == b'-' => {
                    let key = label.ends_with(" PRIVATE KEY") || label.ends_with(" PRIVATE KEY BLOCK");
                    key.then_some(EndState::Close(1))
                }
                EndState::Label(label) if c.is_ascii_uppercase() || c.is_ascii_digit() || c == b' ' && !label.ends_with(' ') => {
                    if label.len() == Self::LABEL {
                        label.remove(0);
                    }
                    label.push(c.into());
                    continue;
                }
                EndState::Close(4) if c == b'-' => {
                    // these dashes may start another
                    self.state = EndState::Dashes(5);
                    self.read += i + 1;
                    return Some(i + 1);
                }
                EndState::Close(n) if c == b'-' => Some(EndState::Close(*n + 1)),
                _ => None,
            };
            self.state = next.unwrap_or(EndState::Dashes(u8::from(c == b'-')));
        }
        self.read += b.len();
        None
    }

    /// Where the line that was found last starts, and whether another line ends right there: if that is a header this is
    /// not its END line, since there is nothing between the two.
    pub(super) fn found_at(&self) -> (usize, bool) {
        (self.start, self.touches)
    }

    /// Where the last image is, and where the last text is that may be one.
    pub(super) fn images(&self) -> (Option<usize>, Option<usize>) {
        (self.image_at, self.maybe_image)
    }

    /// Where the next line starts at the earliest.
    pub(super) fn next_at(&self) -> usize {
        match self.state {
            EndState::Dashes(n) => self.read - usize::from(n).min(self.read),
            _ => self.start,
        }
    }
}

/// Where the first END line ends in `text`, which comes right after `key`, whose END line a header may be right before:
/// then this is the header's. 0 when there is none, or for any other key none before the next header.
pub(super) fn stray_end(key: &str, text: &str) -> usize {
    static TOUCHES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"PRIVATE KEY(?: BLOCK)?(?:-----)?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----$").unwrap()
    });
    let mut line = EndLine { state: EndState::Dashes(5), ..EndLine::new() };
    // the dashes before `text` count for the line's start
    line.read = 5;
    let end = line.feed(text.as_bytes());
    end.filter(|&end| TOUCHES.is_match(key) || !KEY_HEADER.is_match(&text[..end])).unwrap_or(0)
}

/// The headers in `text` after which it has no END line, with where they end, and the search for that line so far.
pub(super) fn open_headers(text: &str) -> Option<(Vec<(usize, usize)>, EndLine)> {
    let mut from = 0;
    while let Some(header) = KEY_HEADER.find_at(text, from) {
        let mut line = EndLine::new();
        // at least one character is between the two
        let body = text[header.end()..].chars().next().map_or(text.len(), |c| header.end() + c.len_utf8());
        match line.feed(&text.as_bytes()[body..]) {
            Some(end) => from = body + end,
            None => {
                let open = KEY_HEADER.find_iter(&text[header.start()..]);
                let place = |at: usize| header.start() + at;
                return Some((open.map(|h| (place(h.start()), place(h.end()))).collect(), line));
            }
        }
    }
    None
}

// ---- key lines --------------------------------------------------------------------------------------------------

/// A run of base64 characters, of which only this is kept.
#[derive(Default)]
struct Run {
    len: usize,
    /// Whether there is a character in it that no word has.
    mark: bool,
    first: [u8; 5],
    last: [u8; 4],
}

impl Run {
    fn push(&mut self, c: u8) {
        if let Some(first) = self.first.get_mut(self.len) {
            *first = c;
        }
        self.last.rotate_left(1);
        self.last[3] = c;
        self.mark |= key_base64_tail(&[c]);
        self.len += 1;
    }

    fn short(&self) -> &[u8] {
        if self.len <= self.first.len() { &self.first[..self.len] } else { b"" }
    }

    /// [`key_base64_tail`] for the run.
    fn tail(&self) -> bool {
        self.len >= 16 || self.mark
    }
}

/// The text after a header, read once.
struct Lines<F> {
    buf: String,
    at: usize,
    /// How much came before `buf`.
    before: usize,
    more: F,
    eof: bool,
}

impl<F: FnMut(&mut String) -> StoreResult<bool>> Lines<F> {
    fn place(&self) -> usize {
        self.before + self.at
    }

    /// At least the next `n` bytes, or all that are left.
    fn peek(&mut self, n: usize) -> StoreResult<&[u8]> {
        while !self.eof && self.buf.len() - self.at < n {
            self.buf.drain(..self.at);
            self.before += self.at;
            self.at = 0;
            self.eof = !(self.more)(&mut self.buf)?;
        }
        Ok(&self.buf.as_bytes()[self.at..])
    }

    fn blanks(&mut self) -> StoreResult<()> {
        loop {
            let b = self.peek(4)?;
            let blanks = blanks_end(b, 0);
            let decided = blanks + 1 < b.len();
            self.at += blanks;
            if decided || self.eof {
                return Ok(());
            }
        }
    }

    fn run(&mut self) -> StoreResult<Run> {
        let mut run = Run::default();
        loop {
            let b = self.peek(1)?;
            let len = b.iter().take_while(|c| c.is_ascii_alphanumeric() || b"+/=".contains(c)).count();
            b[..len].iter().for_each(|&c| run.push(c));
            let ended = len < b.len();
            self.at += len;
            if ended || self.eof && self.at == self.buf.len() {
                return Ok(run);
            }
        }
    }

    /// Whether the text ends here. An image's URL, which the rules do not read, ends it as well.
    fn cut(&mut self) -> StoreResult<bool> {
        let b = self.peek(16)?;
        Ok(b.is_empty() || b.starts_with(b"data:image/"))
    }

    /// Whether the text ends here, but for a line break that is cut.
    fn ended(&mut self) -> StoreResult<bool> {
        Ok(self.cut()? || is_partial_line_break_at_eof(self.peek(4)?, 0))
    }

    fn line_break(&mut self) -> StoreResult<bool> {
        let Some(len) = line_break(self.peek(4)?, 0) else { return Ok(false) };
        self.at += len;
        Ok(true)
    }

    /// The length of the line of an armor header that starts here after `blanks`, `bytes` of such lines being before
    /// it; `None` for a line that is none, or that the text ends in.
    fn armor_line(&mut self, blanks: usize, bytes: usize) -> StoreResult<Option<usize>> {
        let b = self.peek(ARMOR_LOOK_BYTES)?;
        let name = b.iter().take_while(|c| c.is_ascii_alphanumeric() || **c == b'-').count();
        if name == 0 || !b[0].is_ascii_alphabetic() || b.get(name) != Some(&b':') {
            return Ok(None);
        }
        let rest = &b[name + 1..];
        if !(rest.is_empty() || b" \t".contains(&rest[0]) || line_break(rest, 0).is_some()) {
            return Ok(None);
        }
        let mut at = name + 1;
        while at < b.len() && line_break(b, at).is_none() && !b"\r\n".contains(&b[at]) {
            at += 1;
        }
        let end = line_break(b, at.min(b.len()));
        Ok(end.filter(|end| bytes + blanks + at.max(*end) <= MAX_ARMOR_HEADER_BYTES))
    }
}

/// How far after its header a key without an END line goes: [`key_lines_end`] for a text that `more` reads on, with
/// lines of any length. `None` when there are no key lines, so that the header only names a key.
fn key_lines_ahead(text: &str, more: impl FnMut(&mut String) -> StoreResult<bool>) -> StoreResult<Option<usize>> {
    let mut r = Lines { buf: text.to_owned(), at: 0, before: 0, more, eof: false };
    r.blanks()?;
    if r.ended()? || !r.line_break()? {
        return Ok(None);
    }
    let (mut lines, mut bytes) = (0, 0);
    loop {
        let line = r.place();
        r.blanks()?;
        if r.ended()? {
            return Ok(None);
        }
        // one empty line may be before the key's
        if r.line_break()? || lines == MAX_ARMOR_HEADER_LINES {
            break;
        }
        let blanks = r.place() - line;
        let Some(len) = r.armor_line(blanks, bytes)? else { break };
        r.at += len;
        bytes += blanks + len;
        lines += 1;
    }

    let (mut full, mut end, mut last) = (0, None, false);
    loop {
        r.blanks()?;
        if r.ended()? {
            return Ok(end);
        }
        let mut line = r.run()?;
        let mut stop = r.place();
        // the first letters of an image's URL are no part of the line
        let image = line.last == *b"data" && r.peek(8)?.starts_with(b":image/");
        if image {
            line.len -= 4;
            stop -= 4;
        }
        r.blanks()?;
        let cut = image || r.cut()?;
        let cut_here = image || cut && r.place() == stop;
        let ended = cut || r.ended()?;
        let quote = r.peek(1)?.first().copied().filter(|c| b"\"'`".contains(c));
        let goes_on = !ended && r.line_break()?;
        if line.len == 0 || !ended && !goes_on && quote.is_none() {
            return Ok(end);
        }
        let checksum = is_pgp_crc(line.short());
        if last || full > 0 && checksum {
            return Ok(if checksum { Some(stop) } else { end });
        }
        if full > 0 && cut_here && is_partial_pgp_crc(line.short()) {
            return Ok(end);
        }
        if full == 0 && line.len < 16 {
            // a string may start at the quote that is read by itself, and the text before it ends there
            return Ok((line.tail() && (cut || quote == Some(b'"'))).then_some(stop));
        }
        if full > 0 && (line.len > full || line.len < full && !line.tail()) {
            return Ok(end);
        }
        last = line.len < full;
        full = full.max(line.len);
        end = Some(stop);
        if !goes_on {
            return Ok(end);
        }
    }
}

/// Whether a header that `rest` comes after may start a key without an END line, `rest` being what a window has of its
/// text. It does when the rules take the lines there for a key's, when only more of the text tells, and in two readings
/// that the rules do not have here: a string that is read by itself may end the text before it, and line breaks may be
/// escaped more than once. Else the header only names a key.
fn may_have_lines(mut rest: &str) -> StoreResult<bool> {
    const PART_BYTES: usize = 256;
    let taken = |text: &str| {
        let (end, open) = key_lines_end(text.as_bytes(), 0);
        end.is_some() || open
    };
    if taken(rest) {
        return Ok(true);
    }
    // more than what comes before the first line of a key
    let start = &rest[..floor_char_boundary(rest, 2 * ARMOR_LOOK_BYTES)];
    if start.contains("\\\\") {
        let mut once = start.to_owned();
        let mut last = '\0';
        once.retain(|c| std::mem::replace(&mut last, c) != '\\' || c != '\\');
        if taken(&once) {
            return Ok(true);
        }
    }
    let more = |out: &mut String| {
        let part = floor_char_boundary(rest, PART_BYTES);
        out.push_str(&rest[..part]);
        rest = &rest[part..];
        Ok(part > 0)
    };
    Ok(key_lines_ahead("", more)?.is_some())
}

/// How many characters that are no blanks a window has to have after a header to tell that no key starts there: more than
/// come before the first lines of a key.
const LOOK_CHARS: usize = 2 * ARMOR_LOOK_BYTES;
/// How many characters the shortest key has.
const KEY_CHARS: usize = 64;
/// How many no hash has.
const LONG_CHARS: usize = 129;

/// Whether a header that `rest` comes after may start a key whose lines are laid out in some way, `rest` being what a
/// window has of its text. It does when base64 of a key's length is near it that is a part of a [`Body`], comes right after
/// the header, or is longer than any hash, and when `rest` ends before that is known, unless the text has `ended` there.
fn may_have_body(rest: &str, ended: bool) -> bool {
    // the header is an edge
    let mut body = Body { used: true, near: true, ..Body::new(0) };
    let mut seen = 0;
    for (at, c) in rest.char_indices() {
        body.push(c, at);
        let Chars { start, len, mixed, .. } = body.run;
        // a tool may write a few words before the only line of a key
        let first = body.last.is_none() && (body.near || seen < 2 * WIDE_CHARS);
        let look = len > 0 && len % LONG_CHARS == 0 || first && (WIDE_CHARS..LONG_CHARS).contains(&len) && len % 8 == 0;
        if look && !mixed && !is_words(&rest[start..=at]) {
            return true;
        }
        seen += usize::from(!c.is_whitespace());
        // what comes after another edge is not this header's
        if seen == LOOK_CHARS || body.edge {
            return body.has_key(rest);
        }
    }
    body.put('\n', rest.len());
    !ended || body.has_key(rest)
}

/// Whether `run`, characters that base64 has too, is a path, a hash or a long name. A line of a key hardly ever has no
/// digit, no capital letter, or a third of it in rows of five small letters and more.
fn is_words(run: &str) -> bool {
    let has = |of: fn(&u8) -> bool| run.as_bytes().iter().any(of);
    let rows = run.split(|c: char| !c.is_ascii_lowercase()).map(str::len).filter(|&len| len >= 5);
    !has(u8::is_ascii_digit) || !has(u8::is_ascii_uppercase) || 3 * rows.sum::<usize>() >= run.len()
}

/// Whether a header with `rest` after it may start a key without an END line, which then takes the rest of its string.
/// `direct` says that it is in no string inside that one. Else it is all that a literal in double quotes has, as in source
/// code: then those after it may have the lines of its key.
pub(super) fn may_start_key(rest: &str, direct: bool, ended: bool) -> StoreResult<bool> {
    let literal = || rest.trim_start_matches(['\\', 'n', 'r', ' ']).starts_with('"');
    Ok((direct || literal()) && may_have_body(rest, ended) || direct && !ended && may_have_lines(rest)?)
}

// ---- the body of a key ------------------------------------------------------------------------------------------

/// How many characters of base64 one after the other are no word: the first line of a key has as many.
const PIECE_CHARS: usize = 16;
/// How many a line has at the least to show how the lines of a key are laid out.
const WIDE_CHARS: usize = 40;

/// Characters that base64 has too, one after the other, as far as they were read.
#[derive(Default)]
struct Chars {
    start: usize,
    len: usize,
    first: [u8; 5],
    /// Of all but its digits.
    hash: u64,
    letters: bool,
    /// Whether there is a `=` in it, and whether something comes after that.
    padded: bool,
    mixed: bool,
    /// Whether it comes right after the dashes that an edge starts with.
    dashed: bool,
}

/// Base64 that is long enough to be a line of a key.
#[derive(Clone, Copy)]
struct Piece {
    start: usize,
    end: usize,
    wide: bool,
    /// What the line has before it, when there are words in that.
    layout: Option<u64>,
    /// Whether another piece or an edge comes before it with no word between them.
    near: bool,
    /// Whether it was found to be a part of a body.
    found: bool,
}

#[derive(Clone, Copy)]
enum Escape {
    None,
    /// After any number of backslashes, and where the first of them is.
    Slash(usize),
    /// After `\u` and as many digits.
    Hex(usize, u8, u32),
}

/// Where a text with a private key in it has the base64 of the key's body, whether the lines are as they were, quoted,
/// commented, numbered, or all in one. It has more of it or an edge next to it and no word in between, or its line
/// starts with the same words as the one before or after it. Line breaks may be spelled with escapes: at any depth of
/// strings they are where the text has them. The text is read once, and what comes before the window is forgotten.
struct Body {
    /// How much of the source was read.
    read: usize,
    escape: Escape,
    run: Chars,
    dashes: usize,
    /// Whether this is in an edge: a header or an END line.
    edge: bool,
    /// What the line has so far, but for digits: they count the lines.
    line: u64,
    /// Whether there is a word in the line, or something else, and a word after the last piece or edge in it.
    used: bool,
    word: bool,
    /// Whether no word came after the last piece or edge.
    near: bool,
    last: Option<Piece>,
    /// The piece that the last line with something in it ended with.
    row: Option<Piece>,
    /// The pieces of a body, sorted and disjoint.
    found: VecDeque<(usize, usize)>,
}

impl Body {
    /// Starts with a line at `at` in the source.
    fn new(at: usize) -> Self {
        Self {
            read: at,
            escape: Escape::None,
            run: Chars::default(),
            dashes: 0,
            edge: false,
            line: 0,
            used: false,
            word: false,
            near: false,
            last: None,
            row: None,
            found: VecDeque::new(),
        }
    }

    /// Reads on through `buf`, a window that ends where `read` has been read of the source.
    fn read(&mut self, buf: &str, read: usize) {
        let from = read - buf.len();
        if self.read < from {
            *self = Self::new(from);
        }
        while self.found.front().is_some_and(|&(_, end)| end <= from) {
            self.found.pop_front();
        }
        let start = self.read;
        for (at, c) in buf[start - from..].char_indices() {
            self.push(c, start + at);
        }
        self.read = read;
    }

    fn push(&mut self, c: char, at: usize) {
        match std::mem::replace(&mut self.escape, Escape::None) {
            Escape::None if c == '\\' => self.escape = Escape::Slash(at),
            Escape::None => self.put(c, at),
            Escape::Slash(from) => match c {
                '\\' => self.escape = Escape::Slash(from),
                'n' | 'r' => self.put('\n', from),
                't' | 'b' | 'f' => self.put('\t', from),
                'u' => self.escape = Escape::Hex(from, 0, 0),
                _ => self.put(c, from),
            },
            Escape::Hex(from, digits, code) => match c.to_digit(16) {
                Some(digit) if digits == 3 => self.put(char::from_u32(code << 4 | digit).unwrap_or(' '), from),
                Some(digit) => self.escape = Escape::Hex(from, digits + 1, code << 4 | digit),
                None => self.put(c, at),
            },
        }
    }

    fn put(&mut self, c: char, at: usize) {
        if c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=') {
            let dashes = std::mem::take(&mut self.dashes);
            let run = &mut self.run;
            if run.len == 0 {
                (run.start, run.dashed) = (at, dashes >= 5);
            }
            if let Some(first) = run.first.get_mut(run.len) {
                *first = c as u8;
            }
            run.len += 1;
            if !c.is_ascii_digit() {
                run.hash = mix(run.hash, c.into());
            }
            run.letters |= c.is_ascii_alphabetic();
            run.mixed |= run.padded && c != '=';
            run.padded |= c == '=';
            return;
        }
        self.end_run(at);
        self.dashes = if c == '-' { self.dashes + 1 } else { 0 };
        match c {
            '\n' | '\r' => self.end_line(),
            _ if self.edge => self.edge = self.dashes < 5,
            ' ' | '\t' => {}
            _ => {
                self.line = mix(self.line, c.into());
                if c.is_alphabetic() {
                    self.end_word();
                }
            }
        }
    }

    fn end_run(&mut self, end: usize) {
        let Chars { start, len, first, hash, letters, padded, mixed, dashed } = std::mem::take(&mut self.run);
        if len == 0 || self.edge {
            return;
        }
        let before = self.line;
        self.line = mix(self.line, hash);
        if dashed && [&b"BEGIN"[..], b"END"].contains(&&first[..len.min(first.len())]) {
            self.end_piece();
            (self.edge, self.used, self.word, self.near, self.last) = (true, true, false, true, None);
        } else if letters && len >= PIECE_CHARS && !mixed {
            self.end_piece();
            let layout = self.word.then_some(before);
            let piece = Piece { start, end, wide: len >= WIDE_CHARS, layout, near: self.near, found: false };
            (self.used, self.word, self.near, self.last) = (true, false, true, Some(piece));
        } else if letters && !(padded && !mixed && self.near && self.last.is_some()) {
            // numbers, the lines of a table and the last characters of a key are no words
            self.end_word();
        }
    }

    /// A word comes next: a piece right before it in the line is none of a body.
    fn end_word(&mut self) {
        (self.used, self.word, self.near) = (true, true, false);
    }

    /// Another piece or an edge comes next. The last is a part of a body with it when no word is before either.
    fn end_piece(&mut self) {
        if self.near && self.last.is_some_and(|last| last.layout.is_none()) {
            self.last = self.last.map(|last| self.add(last));
        }
    }

    fn end_line(&mut self) {
        // what the line ends with
        let last = self.last.filter(|_| self.used && !self.word);
        if let Some(mut last) = last {
            if let (Some(row), Some(_)) = (self.row, last.layout)
                && row.layout == last.layout
            {
                if last.wide {
                    self.add(row);
                }
                if row.wide {
                    last = self.add(last);
                }
            } else if last.near && last.layout.is_none() {
                last = self.add(last);
            }
            self.last = Some(last);
        }
        if self.used {
            self.row = last;
        }
        (self.edge, self.line, self.used, self.word) = (false, 0, false, false);
    }

    /// Whether what was found in `text` has the length of a key.
    fn has_key(&self, text: &str) -> bool {
        let pieces = self.found.iter().filter(|&&(start, end)| !is_words(&text[start..end])).map(|&(start, end)| end - start);
        let (longest, all) = pieces.fold((0, 0), |(longest, all), len| (len.max(longest), all + len));
        longest >= WIDE_CHARS || all >= KEY_CHARS
    }

    fn add(&mut self, piece: Piece) -> Piece {
        if !piece.found {
            let at = self.found.partition_point(|&(start, _)| start < piece.start);
            self.found.insert(at, (piece.start, piece.end));
        }
        Piece { found: true, ..piece }
    }

    /// Whether all of `start..end` in the source is in one piece of a key's body.
    fn holds(&self, start: usize, end: usize) -> bool {
        let at = self.found.partition_point(|&(_, end)| end <= start);
        // the text after the last piece has not been read, and may have more of the body
        let last = self.last.filter(|last| last.near && last.layout.is_none() && !self.word).map(|last| (last.start, last.end));
        self.found.get(at).copied().into_iter().chain(last).any(|(from, to)| from <= start && end <= to)
    }
}

fn mix(hash: u64, more: u64) -> u64 {
    (hash ^ more).wrapping_mul(0x9E37_79B9_7F4A_7C15).rotate_left(23)
}

/// What a header and an END line have between them that goes on after the window with the header. It is replaced as a
/// whole, but where the header only names a key it may be any text, and a value in it may come again elsewhere.
pub(super) struct KeyRange {
    /// Where the header starts and the END line ends in the source.
    from: usize,
    pub(super) through: usize,
    /// Whether they are the edges of one key for sure: else a string between them may be read by itself, with a key in it.
    pub(super) sure: bool,
    body: Body,
}

impl KeyRange {
    /// The range of `long`, whose end is known, in a window that starts at `from` in the source.
    pub(super) fn new(long: &Long, from: usize) -> Self {
        let from = from + long.start;
        Self { from, through: long.through, sure: long.sure > 0, body: Body::new(from) }
    }

    /// Reads on through `buf`, a window that ends where `read` has been read of the source.
    pub(super) fn read(&mut self, buf: &str, read: usize) {
        self.body.read(buf, read);
    }

    /// Whether `find`, in the window `buf` that starts at `from` in the source, is the key or a piece of it.
    pub(super) fn holds(&self, find: &Find, buf: &str, from: usize) -> bool {
        self.from <= from + find.context
            && from + find.end <= self.through
            && (self.sure && find.kind == "PRIVATE_KEY" || is_piece(find, buf, &self.body, from))
    }
}

/// Whether `find` is a part of `body` in `text`, which starts at `from` there. With a name or anything else that is no
/// base64 it is a value of its own.
fn is_piece(find: &Find, text: &str, body: &Body, from: usize) -> bool {
    let base64 = |c: &u8| c.is_ascii_alphanumeric() || b"+/".contains(c);
    text.as_bytes()[find.context..find.end].iter().all(base64) && body.holds(from + find.context, from + find.end)
}

/// Learns what is in `key`, which goes from a header through an END line, but for the pieces of its body. The buffered
/// path has all of a key and does not look into it. Of a longer text a window may start inside the key, and what comes
/// after it must not depend on where the windows are.
pub(super) fn learn_inside(key: &str, known: &mut Known) -> StoreResult<()> {
    let Some(header) = KEY_HEADER.find(key).filter(|header| header.start() == 0) else { return Ok(()) };
    // at least one character is between the two
    let from = header.end() + key[header.end()..].chars().next().map_or(0, char::len_utf8);
    let mut line = EndLine::new();
    if line.feed(&key.as_bytes()[from..]).is_none() {
        return Ok(()); // all that the rules took are the lines of a key
    }
    let inside = &key[header.end()..from + line.found_at().0];
    let finds = Embedded::read_redacted(inside, known.rules)?.finds;
    if finds.iter().all(|find| find.kind == "PRIVATE_KEY") {
        return Ok(());
    }
    let mut body = Body::new(0);
    body.read(key, key.len());
    for find in finds.iter().filter(|find| find.kind != "PRIVATE_KEY" && !is_piece(find, inside, &body, header.end())) {
        find.learn(known);
    }
    Ok(())
}

// ---- keys that go on after a window -----------------------------------------------------------------------------

/// What a key in a string takes with it when its END line is not there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Rest {
    None,
    /// The rest of the string that is this deep in the text, when the header in it does not only name a key.
    Of(usize),
    /// The rest of a secret field's value.
    OfSecret,
}

impl Rest {
    /// Has `json`, which was read through what tells that the rest goes, skip it.
    pub(super) fn skip(self, json: &mut Embedded) {
        match self {
            Self::None => {}
            Self::Of(depth) => json.skip_rest(depth),
            Self::OfSecret => json.skip_value(),
        }
    }
}

/// Something to redact that starts in the window and goes on after it.
#[derive(Clone, Copy, Debug)]
pub(super) struct Long {
    /// Where it starts in the window, and how much of the window is read before its `rest`.
    pub(super) start: usize,
    pub(super) head: usize,
    pub(super) rest: Rest,
    /// How much of the source comes before its end, if that is known.
    pub(super) through: usize,
    /// How much comes before the end of the one key or token that this is for sure, or 0 where the window cannot know.
    /// `through` may be more than that, or less when a token's last letters may be the first of a key's header.
    pub(super) sure: usize,
    pub(super) kind: &'static str,
}

impl Long {
    /// This with `other`, which starts later in the window.
    fn with(self, other: Self) -> Self {
        let rest = match (self.rest, other.rest) {
            // the outer string has the rest of the inner
            (Rest::Of(a), Rest::Of(b)) => Rest::Of(a.min(b)),
            (Rest::None, rest) | (rest, _) => rest,
        };
        let head = if other.rest == Rest::None { self.head } else { other.head };
        Self { head, rest, through: self.through.max(other.through), sure: 0, ..self }
    }

    /// Where the marker for it goes and which: a value that starts before it and goes on into it is one with it.
    pub(super) fn marker(&self, spans: impl Iterator<Item = Span>) -> (usize, &'static str) {
        let mut spans = spans.filter(|f| f.start <= self.start && self.start < f.end);
        match spans.next() {
            Some(f) if f.kind == KEEP_SPAN || f.start == self.start => (f.start, self.kind),
            Some(f) => (f.start, f.kind),
            None => (self.start, self.kind),
        }
    }
}

/// A window with headers in it.
#[derive(Clone, Copy)]
pub(super) struct KeyWindow<'w> {
    pub(super) buf: &'w str,
    /// What came before it.
    pub(super) json: &'w Embedded,
    pub(super) rules: &'w RuleSet,
    /// How much of the source has been read, through the end of `buf`.
    pub(super) read: usize,
}

/// Where the END lines are after a stream's windows.
pub(super) struct Keys<S> {
    /// For the text and for each depth of strings in it, the search that went furthest: a text full of headers is read
    /// ahead once.
    searches: Vec<EndSearch<S>>,
}

impl<S: Clone> Keys<S> {
    pub(super) fn new() -> Self {
        Self { searches: Vec::new() }
    }

    /// The first key in the window that goes on after it, `src` being what comes then. What the text after the window
    /// tells of the others is in the `reading` that comes back.
    pub(super) fn find(
        &mut self,
        w: KeyWindow<'_>,
        reading: Reading,
        src: &S,
        fill: &mut Fill<'_, S>,
    ) -> StoreResult<(Reading, Option<Long>)> {
        if reading.keys.is_empty() {
            return Ok((reading, None));
        }
        let from = w.read - w.buf.len();
        // the same header is in the text and in every string on the way to it
        let mut headers: Vec<(Header, &KeyText)> =
            reading.keys.iter().flat_map(|text| text.headers.iter().map(move |h| (*h, text))).collect();
        headers.sort_by_key(|(h, text)| (h.start, Reverse(text.depth)));
        // what the window has of a text after a header in it
        let rest_of = |header: &Header, text: &KeyText| {
            let around = text.depth.checked_sub(1).map_or(w.buf, |outer| reading.open[outer].text());
            &around[around.len() - header.left..]
        };
        let mut decided = Vec::new();
        let mut long: Option<Long> = None;
        for same in headers.chunk_by(|(a, _), (b, _)| a.start == b.start) {
            let header = same[0].0;
            let secret = reading.secret.filter(|&(quote, _)| quote < header.start);
            let mut found = Long {
                start: header.start,
                head: header.end,
                rest: Rest::None,
                through: 0,
                sure: 0,
                kind: "PRIVATE_KEY",
            };
            // whether every reading of the text has the same key here, from the string that has the header itself on out
            let mut agree = header.direct;
            for &(header, text) in same {
                match self.end(text, header, &reading, w.read, from, src, fill)? {
                    Some((through, closed)) => {
                        agree &= !closed && (found.through == 0 || found.through == through);
                        found.through = found.through.max(through);
                    }
                    None if header.direct && text.depth > 0 => {
                        // Whether its string is one is known at its end, so each reading counts.
                        let mut starts = false;
                        for (header, text) in same {
                            starts = starts || may_start_key(rest_of(header, text), true, false)?;
                        }
                        if starts || self.ends_later(text.depth, header, w.read, from, fill)? {
                            found.rest = Rest::Of(text.depth);
                        }
                        agree = false;
                    }
                    // the innermost string that goes on after the window has the header in one that does not
                    None if text.depth > 0 && std::ptr::eq(text, same[0].1) => {
                        if may_start_key(rest_of(&header, text), false, false)? {
                            found.rest = Rest::Of(text.depth);
                        }
                        agree = false;
                    }
                    None if header.direct && key_lines_end(w.buf.as_bytes(), header.end).1 => {
                        let mut ahead = src.clone();
                        let lines = key_lines_ahead(&w.buf[header.end..], |out| fill(&mut ahead, out, AHEAD_CHUNK_BYTES))?;
                        match lines.map(|len| header.end + len) {
                            Some(end) if end > w.buf.len() => found.through = from + end,
                            end => decided.push((header.start, end)),
                        }
                    }
                    None => agree = false,
                }
            }
            if found.through == 0 && found.rest == Rest::None {
                continue;
            }
            if let Some((_, content)) = secret {
                (found.start, found.head, found.rest, found.kind) = (content, content, Rest::OfSecret, "");
            }
            if agree && found.rest == Rest::None {
                found.sure = found.through;
            }
            // One that is not sure may have others in it that go on further, in strings that are read by themselves.
            let all = long.map_or(found, |first| first.with(found));
            long = Some(all);
            if all.sure > 0 || all.rest == Rest::OfSecret {
                break;
            }
        }
        if decided.is_empty() {
            return Ok((reading, long));
        }
        Ok((w.json.read_with(w.buf, w.rules, true, &decided)?, long))
    }

    /// How much of the source to skip because of a key in a window of which nothing is written: its END line may come
    /// after the string that is skipped there, if that turns out to be none.
    pub(super) fn passed(
        &mut self,
        w: KeyWindow<'_>,
        more: bool,
        src: &S,
        fill: &mut Fill<'_, S>,
    ) -> StoreResult<usize> {
        let mut through = 0;
        if more && w.buf.contains("PRIVATE KEY") {
            let reading = w.json.read(w.buf, w.rules, more)?;
            for text in &reading.keys {
                for &header in &text.headers {
                    let end = self.end(text, header, &reading, w.read, w.read - w.buf.len(), src, fill)?;
                    through = end.map_or(through, |(end, _)| through.max(end));
                }
            }
        }
        Ok(through)
    }

    /// How much of the source comes before the end of the END line that `text` has for `header`, and whether a string
    /// starts or ends between the two.
    #[allow(clippy::too_many_arguments)]
    fn end(
        &mut self,
        text: &KeyText,
        header: Header,
        reading: &Reading,
        read: usize,
        from: usize,
        src: &S,
        fill: &mut Fill<'_, S>,
    ) -> StoreResult<Option<(usize, bool)>> {
        if header.apart {
            return Ok(None);
        }
        let start = || EndSearch::new(text, &reading.open[..text.depth], src.clone(), read, from);
        let at = match self.searches.iter().position(|s| s.depth == text.depth) {
            Some(at) => at,
            None => {
                self.searches.push(start());
                self.searches.len() - 1
            }
        };
        let search = &mut self.searches[at];
        // one that is still ahead is in the same string, however far the search went since
        let mut later = search.later.filter(|&at| at > read);
        if search.covers(read) {
            let end = search.end(header, read, from, KEY_REACH_BYTES, fill)?;
            // The exact distance is known only in a search that starts here. It counts for a header that a string has itself,
            // when there is an END line at all.
            if end.is_none() || !header.direct || search.is_exact(read) {
                return Ok(end);
            }
            later = end.map(|(through, _)| through);
        }
        *search = start();
        search.later = later;
        search.end(header, read, from, KEY_REACH_BYTES, fill)
    }

    /// Whether an END line comes after `header` in its string at all, once [`Keys::end`] has found none within reach.
    fn ends_later(
        &mut self,
        depth: usize,
        header: Header,
        read: usize,
        from: usize,
        fill: &mut Fill<'_, S>,
    ) -> StoreResult<bool> {
        if header.apart {
            return Ok(false);
        }
        let search = self.searches.iter_mut().find(|search| search.depth == depth).expect("the line was looked for");
        // The search went as far already, or it goes on: a string is read ahead once.
        Ok(search.later.is_some_and(|at| at > read) || search.end(header, read, from, isize::MAX, fill)?.is_some())
    }
}
