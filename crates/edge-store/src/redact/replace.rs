//! The content of a JSON string with every place of another string's content in it replaced, for strings of any length.
//! The omission of memory sections needs it: the text of a section, which is one string of a line, is taken out of others.

use super::json::fill_from_json;

const PIECE_BYTES: usize = 4 * 1024;
/// For a polynomial hash of the characters: a prime that is quick to reduce by, and the base.
const PRIME: u64 = (1 << 61) - 1;
const BASE: u64 = 1_315_423_911;

fn mul_add(a: u64, b: u64, c: u64) -> u64 {
    let product = u128::from(a) * u128::from(b) + u128::from(c);
    let sum = (product as u64 & PRIME) + (product >> 61) as u64;
    if sum >= PRIME { sum - PRIME } else { sum }
}

/// Reads the characters of the string at `line[start..end]`, without its quotes.
#[derive(Clone)]
struct Chars {
    start: usize,
    end: usize,
    pos: usize,
    piece: String,
    at: usize,
}

impl Chars {
    fn new(start: usize, end: usize) -> Self {
        Self { start, end, pos: 0, piece: String::new(), at: 0 }
    }

    fn next(&mut self, line: &str) -> Option<char> {
        if self.at == self.piece.len() {
            self.piece.clear();
            self.at = 0;
            fill_from_json(&line[self.start..self.end], &mut self.pos, &mut self.piece, PIECE_BYTES);
        }
        let c = self.piece[self.at..].chars().next()?;
        self.at += c.len_utf8();
        Some(c)
    }
}

pub(super) struct Replaced {
    needle: Chars,
    /// Of the needle: how many characters it has, their hash, and the base to the power of all of them but one.
    len: usize,
    hash: u64,
    power: u64,
    with: &'static str,
    /// Up to where the text is written, and how far it is read: so many characters, which have this hash.
    written: Chars,
    read: Chars,
    ahead: usize,
    ahead_hash: u64,
}

impl Replaced {
    /// Of the string whose content is at `text` in `line`, with the content of the one at `needle` replaced `with` another.
    pub(super) fn new(line: &str, text: (usize, usize), needle: (usize, usize), with: &'static str) -> Self {
        let needle = Chars::new(needle.0, needle.1);
        let (mut len, mut hash, mut power) = (0, 0, 1);
        let mut chars = needle.clone();
        while let Some(c) = chars.next(line) {
            hash = mul_add(hash, BASE, u64::from(c));
            power = if len == 0 { 1 } else { mul_add(power, BASE, 0) };
            len += 1;
        }
        let text = Chars::new(text.0, text.1);
        Self { needle, len, hash, power, with, written: text.clone(), read: text, ahead: 0, ahead_hash: 0 }
    }

    /// Appends more of the text until `out` has about `len` bytes. `false` at its end.
    pub(super) fn fill(&mut self, line: &str, out: &mut String, len: usize) -> bool {
        let before = out.len();
        while out.len() < len {
            // behind the last place where the needle fits this reads nothing any more
            while self.ahead < self.len && let Some(c) = self.read.next(line) {
                self.ahead_hash = mul_add(self.ahead_hash, BASE, u64::from(c));
                self.ahead += 1;
            }
            if self.ahead == self.len && self.ahead_hash == self.hash && self.is_needle(line) {
                out.push_str(self.with);
                self.written = self.read.clone();
                (self.ahead, self.ahead_hash) = (0, 0);
                continue;
            }
            let Some(c) = self.written.next(line) else { break };
            out.push(c);
            if self.ahead == self.len {
                self.ahead_hash = mul_add(PRIME - mul_add(u64::from(c), self.power, 0), 1, self.ahead_hash);
            }
            self.ahead = self.ahead.saturating_sub(1);
        }
        out.len() > before
    }

    fn is_needle(&self, line: &str) -> bool {
        let (mut text, mut needle) = (self.written.clone(), self.needle.clone());
        (0..self.len).all(|_| text.next(line) == needle.next(line))
    }
}
