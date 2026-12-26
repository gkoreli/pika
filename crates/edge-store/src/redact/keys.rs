//! Private keys that a window does not have to their end.
//!
//! The whole text shows where a key ends: at its END line, or without one after its base64 lines. A window that has a
//! header without an END line reads on after its own end until it knows too. Of what is read only its place counts: it
//! is not kept, and what is found is skipped through its end when it is in no window as a whole.

use std::cmp::Reverse;
use std::sync::LazyLock;

use regex::Regex;

use super::embedded::{Embedded, EndSearch, Header, KeyText, Reading};
use super::rules::{
    KEEP_SPAN, KEY_HEADER, MAX_ARMOR_HEADER_BYTES, MAX_ARMOR_HEADER_LINES, RuleSet, Span, blanks_end, is_partial_line_break_at_eof,
    is_partial_pgp_crc, is_pgp_crc, key_base64_tail, key_lines_end, line_break,
};
use crate::StoreResult;

/// How far after a header its END line may be, in the text or the string that the header is in.
pub(super) const KEY_REACH_BYTES: usize = 256 * 1024;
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

// ---- keys that go on after a window -----------------------------------------------------------------------------

/// What a key in a string takes with it when its END line is not there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Rest {
    None,
    /// The rest of the string that is this deep in the text.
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
                    None if header.direct && text.depth > 0 => found.rest = Rest::Of(text.depth),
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
        let start = || EndSearch::new(text, &reading.open[..text.depth], src.clone(), read, from);
        let at = match self.searches.iter().position(|s| s.depth == text.depth) {
            Some(at) => at,
            None => {
                self.searches.push(start());
                self.searches.len() - 1
            }
        };
        let search = &mut self.searches[at];
        if search.covers(read) {
            let end = search.end(header, read, from, fill)?;
            // The exact distance is known only in a search that starts here. It counts for a header that a string has itself,
            // when there is an END line at all.
            if end.is_none() || !header.direct || search.is_exact(read) {
                return Ok(end);
            }
        }
        *search = start();
        search.end(header, read, from, fill)
    }
}
