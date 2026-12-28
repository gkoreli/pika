//! How much of a text is read, and how much of it is shown.
//!
//! The rules read a text whole, so of one that is longer than [`MAX_TEXT_BYTES`] only the head is read, and the last
//! [`LOOK_AHEAD_BYTES`] of that are not shown: a credential that starts in what is shown is seen whole, or found by its
//! start as in any text that was stored cut. A note says how much is missing.

use std::borrow::Cow;

use super::guards::data_url;
use super::rules::{
    Discovery, End, KEEP_SPAN, KEY_END, Known, all_spans, discover, floor_char_boundary,
    render_redacted_spans,
};

/// The longest text that is read whole, and shown whole to those who do not get everything.
pub const MAX_TEXT_BYTES: usize = 256 * 1024;
/// How much of the head of a longer text is read but not shown.
pub(super) const LOOK_AHEAD_BYTES: usize = 64 * 1024;
/// How much is read at a time of what is only searched.
const PIECE_BYTES: usize = 16 * 1024;
/// More than the END line of a private key has in any spelling, so that one is found where two pieces meet.
const KEY_END_BYTES: usize = 128;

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
        discover(&self.read, known, self.end)
    }

    /// The text with what was `found` in it and every known value replaced, or `None` when that changes nothing.
    pub(super) fn redacted(mut self, found: &Discovery, known: &Known) -> Option<String> {
        self.redacted_mut(found, known)
    }

    /// What the rules and the known values make of the text by itself.
    pub(super) fn scrubbed(&mut self, known: &Known) -> Option<String> {
        let found = self.discover(&mut known.scratch());
        self.redacted_mut(&found, known)
    }

    fn redacted_mut(&mut self, found: &Discovery, known: &Known) -> Option<String> {
        let spans = all_spans(&self.read, found, known, !self.is_whole());
        if self.is_whole() && spans.iter().all(|f| f.kind == KEEP_SPAN) {
            return None;
        }
        if self.is_whole() {
            return Some(render_redacted_spans(&self.read, self.read.len(), &spans).0);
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
        let shown = self.scrubbed(known);
        let shown = shown.as_deref().unwrap_or(&self.read);
        first_chars(shown, max_chars, one_line)
    }
}

/// The first `max` characters of a text.
fn first_chars(start: &str, max: usize, one_line: bool) -> String {
    let start = if one_line { start.trim_matches(|c: char| c.is_whitespace() || c.is_control()) } else { start };
    let end = start.char_indices().nth(max).map(|(end, _)| end).unwrap_or(start.len());
    let start = &start[..end];
    if one_line { start.replace(char::is_control, " ") } else { start.to_owned() }
}
