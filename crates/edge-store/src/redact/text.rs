//! How much of a text is read, and how much of it is shown.
//!
//! The rules read a text whole, so of one that is longer than [`MAX_TEXT_BYTES`] only the head is read, and the last
//! [`LOOK_AHEAD_BYTES`] of that are not shown: a credential that starts in what is shown is seen whole, or found by its
//! start as in any text that was stored cut. A note says how much is missing.

use std::borrow::Cow;

use super::guards::data_url;
use super::json::{closing_quote, decoded};
use super::rules::{
    Discovery, End, KEEP_SPAN, KEY_END, KEY_HEADER, Known, MAX_JSON_DEPTH, Part, all_spans, discover, floor_char_boundary, learn_part, learn_text,
    render_redacted_spans,
};
use crate::StoreResult;

/// The longest text that is read whole, and shown whole to those who do not get everything.
pub const MAX_TEXT_BYTES: usize = 256 * 1024;
/// How much of the head of a longer text is read but not shown, and by how much the pieces overlap that are learned from.
pub(super) const LOOK_AHEAD_BYTES: usize = 64 * 1024;
/// How much is read at a time of what is only searched.
const PIECE_BYTES: usize = 16 * 1024;
/// More than the END line of a private key has in any spelling, so that one is found where two pieces meet.
const KEY_END_BYTES: usize = 128;
/// How much more is read each time when a prefix is not long enough.
const GROWTH: usize = 8;

/// What is read of a text.
pub(super) struct Text<'a> {
    pub(super) read: Cow<'a, str>,
    end: End,
    /// How many bytes come after it.
    rest: usize,
}

impl<'a> Text<'a> {
    pub(super) fn new(s: &'a str) -> Self {
        if s.len() <= MAX_TEXT_BYTES || data_url(s) {
            return Self { read: s.into(), end: End::Whole, rest: 0 };
        }
        let cut = floor_char_boundary(s, MAX_TEXT_BYTES);
        let key_ends = KEY_END.is_match(&s[floor_char_boundary(s, cut - KEY_END_BYTES)..]);
        Self { read: s[..cut].into(), end: End::Head { key_ends }, rest: s.len() - cut }
    }

    pub(super) fn whole(read: String) -> Text<'static> {
        Text { read: read.into(), end: End::Whole, rest: 0 }
    }

    /// A text that `fill` appends to a string piece by piece: until that has about as many bytes as it is asked for, and
    /// nothing, which it says with `false`, at the end. `buffer` is used for it.
    pub(super) fn from_pieces(mut buffer: String, mut fill: impl FnMut(&mut String, usize) -> bool) -> Text<'static> {
        buffer.clear();
        while buffer.len() <= MAX_TEXT_BYTES && fill(&mut buffer, MAX_TEXT_BYTES + 1) {}
        if buffer.len() <= MAX_TEXT_BYTES {
            return Self::whole(buffer);
        }
        let cut = floor_char_boundary(&buffer, MAX_TEXT_BYTES);
        let mut piece = buffer[floor_char_boundary(&buffer, cut - KEY_END_BYTES)..].to_owned();
        let mut rest = buffer.len() - cut;
        buffer.truncate(cut);
        let mut key_ends = false;
        loop {
            key_ends = key_ends || KEY_END.is_match(&piece);
            piece.drain(..floor_char_boundary(&piece, piece.len().saturating_sub(KEY_END_BYTES)));
            let before = piece.len();
            if !fill(&mut piece, PIECE_BYTES) {
                return Text { read: buffer.into(), end: End::Head { key_ends }, rest };
            }
            rest += piece.len() - before;
        }
    }

    /// The same text, which was stored cut at its end if it `is_cut`.
    pub(super) fn stored_cut(mut self, is_cut: bool) -> Self {
        if is_cut && self.end == End::Whole {
            self.end = End::Cut;
        }
        self
    }

    /// Whether this is all of the text.
    pub(super) fn is_whole(&self) -> bool {
        self.rest == 0
    }

    pub(super) fn discover(&self, known: &mut Known) -> Discovery {
        discover(&self.read, known, 0, self.end, false, usize::MAX)
    }

    /// The text with what was `found` in it and every known value replaced, or `None` when that changes nothing.
    pub(super) fn redacted(mut self, found: &Discovery, known: &Known) -> Option<String> {
        self.redacted_until(found, known, usize::MAX)
    }

    /// What the rules and the known values make of the text by itself.
    pub(super) fn scrubbed(&mut self, known: &Known) -> Option<String> {
        let found = self.discover(&mut known.scratch());
        self.redacted_until(&found, known, usize::MAX)
    }

    fn redacted_until(&mut self, found: &Discovery, known: &Known, until: usize) -> Option<String> {
        let (spans, sure) = all_spans(&self.read, found, known, !self.is_whole());
        let until = until.min(sure);
        if self.is_whole() && until == self.read.len() && spans.iter().all(|f| f.kind == KEEP_SPAN) {
            return None;
        }
        if self.is_whole() || until < self.read.len() - LOOK_AHEAD_BYTES {
            return Some(render_redacted_spans(&self.read, until, &spans).0);
        }
        // The look-ahead has done its part, and with the text that is written this is when most memory is taken.
        let len = self.read.len() + self.rest;
        let most = floor_char_boundary(&self.read, self.read.len() - LOOK_AHEAD_BYTES);
        match &mut self.read {
            Cow::Borrowed(read) => *read = &read[..most],
            Cow::Owned(read) => {
                read.truncate(most);
                read.shrink_to_fit();
            }
        }
        self.rest = len - most;
        let (mut out, shown) = render_redacted_spans(&self.read, most, &spans);
        out.push_str(&format!("[… {} more bytes not shown]", len - shown));
        Some(out)
    }

    /// The first `max_chars` characters of [`Text::scrubbed`]. For `one_line` the blanks at both ends are dropped first,
    /// and control characters are spaces.
    pub(super) fn prefix(mut self, known: &Known, max_chars: usize, one_line: bool) -> String {
        // no character has more than four bytes, so this is enough unless much is blank or redacted
        let mut until = max_chars.saturating_mul(4).saturating_add(256);
        loop {
            let read = self.read.len();
            let found = discover(&self.read, &mut known.scratch(), 0, self.end, false, until);
            let shown = self.redacted_until(&found, known, until);
            // all there is, or the head up to where it is cut
            let all = until >= read || self.read.len() < read;
            let shown = shown.as_deref().unwrap_or(&self.read);
            if let Some(chars) = first_chars(shown, all, max_chars, one_line) {
                return chars;
            }
            until = until.saturating_mul(GROWTH);
        }
    }
}

/// The first `max` characters of a text that starts with `start`, if that is enough or `all` of it.
fn first_chars(start: &str, all: bool, max: usize, one_line: bool) -> Option<String> {
    let start = if one_line { start.trim_matches(|c: char| c.is_whitespace() || c.is_control()) } else { start };
    let end = start.char_indices().nth(max).map(|(end, _)| end);
    if end.is_none() && !all {
        return None;
    }
    let start = &start[..end.unwrap_or(start.len())];
    Some(if one_line { start.replace(char::is_control, " ") } else { start.to_owned() })
}

/// Learns from a text of any length what is replaced wherever else it occurs. `fill` is that of [`Text::from_pieces`].
/// Nothing is written from what is read here, so a long text is read in pieces that overlap. Of the text before it a piece
/// only knows in how many strings it starts.
pub(super) fn learn_pieces(buffer: &mut String, known: &mut Known, mut fill: impl FnMut(&mut String, usize) -> bool) -> StoreResult<()> {
    buffer.clear();
    let mut within = None;
    loop {
        let before = buffer.len();
        while buffer.len() <= MAX_TEXT_BYTES && fill(buffer, MAX_TEXT_BYTES + 1) {}
        let goes_on = buffer.len() > MAX_TEXT_BYTES;
        if within.is_none() && !goes_on {
            learn_text(buffer, known);
        } else if buffer.len() > before {
            // An END line may be in another string than the header before it, and then what is between the two is no key.
            // The rules find a key wherever it occurs, so none has to be learned. A blank leaves JSON what it is.
            learn_part(&KEY_HEADER.replace_all(buffer, " "), Part { within, goes_on }, known);
        }
        known.check_limit()?;
        if !goes_on {
            return Ok(());
        }
        let at = outside_escapes(buffer, floor_char_boundary(buffer, buffer.len() - LOOK_AHEAD_BYTES));
        assert!(at >= MAX_TEXT_BYTES / 2, "a piece of a text has to go on by half its length at least, not by {at} bytes");
        within = Some(strings_around_end(&buffer[..at], within.unwrap_or(0)));
        buffer.drain(..at);
    }
}

/// The last place in `s` up to `at` that is in no escape, neither of the text nor of the strings inside it: an escape of the
/// n-th of these has a run of 2^n - 1 backslashes.
fn outside_escapes(s: &str, at: usize) -> usize {
    const RUN: usize = 1 << 8;
    let b = &s.as_bytes()[..at];
    // `\u00e9` without its end
    let digits = b.iter().rev().take(3).take_while(|c| c.is_ascii_hexdigit()).count();
    let at = if b[..at - digits].ends_with(b"\\u") { at - digits - 1 } else { at };
    at - b[..at].iter().rev().take_while(|&&c| c == b'\\').count() % RUN
}

/// In how many strings, one inside the other, `text` ends that starts in so many `around` it.
fn strings_around_end(text: &str, mut around: usize) -> usize {
    let mut text = Cow::Borrowed(text);
    for n in 0..MAX_JSON_DEPTH {
        // where the content of the string starts that is open at the end
        let mut at = 0;
        let mut open = around > 0;
        loop {
            if !open {
                let Some(quote) = text[at..].find('"') else { return n };
                at += quote + 1;
            }
            let Some(end) = closing_quote(&text, at) else { break };
            (at, open, around) = (end + 1, false, 0);
        }
        around = around.saturating_sub(1);
        text = Cow::Owned(decoded(&text[at..]));
    }
    MAX_JSON_DEPTH
}
