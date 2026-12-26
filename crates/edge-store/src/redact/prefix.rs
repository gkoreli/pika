//! The start of a text, redacted without reading the rules over all of it.
//!
//! [`find`](super::rules::find) and [`apply`](super::rules::apply) read a text whole. [`Prefix`] stops once the
//! characters that are asked for are final: nothing that comes later can change them. What it cannot decide it leaves to
//! the two, so it writes what they do or nothing.
//!
//! Of two finds that overlap the first to start wins, so what is found further on takes nothing back. A text can
//! therefore be cut
//! - where a string of JSON starts that is read by itself, once all containers around it have ended: the text before it
//!   is read by itself too, and whether that is JSON, and which object is an image, is known;
//! - after the end of a line, since no rule goes on through it but the one for private keys, and no image does. Where a
//!   line before the cut names such a key, or has a letter that only a rule takes for one of a marker's ([`FOLDED`]), the
//!   text is read on to the next string.
//!
//! A string that starts before the cut is read whole, as its value decides how it is read. Only of one whose name is no
//! secret's, and that is no image's data, the start is read in the same way.

use super::guards::{data_url, secret_name};
use super::json::{JsonLeaf, json_offsets};
use super::rules::{
    Discovery, KEEP_SPAN, Known, MAX_JSON_DEPTH, Span, append_known_echoes_until, discover_leaf, discover_plain,
    discover_quoted, first_and_longest,
};
use super::strings::{JsonString, Strings};

/// How much more is read each time when the characters are not enough.
const GROWTH: usize = 8;
/// The part of a text that is read as a start. Of a longer one all is read, so that little is read twice.
const SHARE: usize = 4;
/// What the rules that take a name in any case read as an `s` and a `k`. A marker is looked for in ASCII, so whether they
/// are asked about a name with one of these depends on all of the text that is read with it.
const FOLDED: [char; 2] = ['\u{17f}', '\u{212a}'];

/// A string's content, decoded, with the place of each of its bytes, and where the last known value may start in it.
struct Inner {
    text: String,
    offsets: Vec<usize>,
    until: usize,
}

/// What is found in the start of a text.
struct Start {
    /// All that starts before `sure`, sorted and disjoint.
    spans: Vec<Span>,
    inner: Vec<Inner>,
    sure: usize,
}

pub(super) struct Prefix<'a> {
    s: &'a str,
    known: &'a Known,
    strings: Strings<'a>,
    through: usize,
}

impl<'a> Prefix<'a> {
    /// Reads `s`, at first a little more than its first `len` bytes.
    pub(super) fn new(s: &'a str, known: &'a Known, len: usize) -> Self {
        Self { s, known, strings: Strings::new(s), through: len.max(1) }
    }

    /// Passes the redacted start of the text to `push`, piece by piece, and says whether that was enough, as `push` does.
    /// A next call starts again and goes further. `None` when only all of the text tells what its start is.
    pub(super) fn read(&mut self, mut push: impl FnMut(&str) -> bool) -> Option<bool> {
        if self.through > self.s.len() / SHARE {
            return None;
        }
        let Start { spans, inner, mut sure } = read_start(self.s, &mut self.strings, self.known, 0, self.through)?;
        // a long string may have taken it much further already
        self.through = self.through.max(sure).saturating_mul(GROWTH);

        let mut found = spans.clone();
        append_known_echoes_until(self.s, sure, &spans, self.known, None, &mut found);
        for Inner { text, offsets, until } in &inner {
            append_known_echoes_until(text, *until, &spans, self.known, Some(&|at| offsets[at]), &mut found);
        }
        // An image or a reference after `sure` may keep a known value that goes on into it.
        let echoes = &found[spans.len()..];
        sure = echoes.iter().filter(|f| f.end > sure).map(|f| f.start).min().unwrap_or(sure);

        let mut last = 0;
        for f in first_and_longest(found).iter().take_while(|f| f.start < sure) {
            let kept = f.kind == KEEP_SPAN;
            if push(&self.s[last..if kept { f.end } else { f.start }]) || !kept && push(&f.marker()) {
                return Some(true);
            }
            last = f.end;
        }
        Some(last < sure && push(&self.s[last..sure]))
    }
}

/// Finds what [`discover`](super::rules::discover) does in the start of `s`, through `through` or further. `strings` has
/// what was read of its JSON. `None` when that takes all of `s`.
fn read_start(s: &str, strings: &mut Strings<'_>, known: &Known, depth: usize, through: usize) -> Option<Start> {
    if through >= s.len() || data_url(s) {
        return None;
    }
    let json = depth < MAX_JSON_DEPTH && s.contains('"');
    if json && !strings.run(through) {
        return None;
    }
    let before = strings.found().partition_point(|string| string.start < through);
    let last = strings.found()[..before].iter().rfind(|string| strings.is_leaf(string)).copied();
    let part = last.filter(|string| string.end > through).and_then(|string| {
        let (leaf, rest) = (json_leaf(strings, &string), through - string.start);
        if leaf.image || secret_name(&leaf.key) || rest > leaf.text.len() / SHARE {
            return None;
        }
        read_part(s, &leaf, known, depth, rest).map(|part| (string.start, part))
    });
    // where the strings and the text between them end that are read here, and what is known then
    let (end, sure) = match &part {
        Some((start, part)) => (*start, part.sure),
        None => cut(s, strings, known, json, through, last.map_or(0, |string| string.end))?,
    };

    let mut scratch = known.scratch();
    let mut out = Discovery::default();
    let read = &strings.found()[..strings.found().partition_point(|string| string.start < end)];
    let mut last = 0;
    for string in read.iter().filter(|string| strings.is_leaf(string)) {
        discover_plain(s, last, string.start, &mut scratch, &mut out, false);
        last = string.end;
        discover_leaf(s, json_leaf(strings, string), &mut scratch, depth, false, &mut out);
    }
    discover_plain(s, last, end, &mut scratch, &mut out, false);
    let mut inner = Vec::new();
    if let Some((_, part)) = part {
        out.spans.extend(part.spans);
        inner = part.inner;
    }
    // a quoted word without escapes says what the text around it does
    for string in read.iter().filter(|string| string.escaped && !strings.is_leaf(string)) {
        discover_quoted(s, json_leaf(strings, string), &mut scratch, depth, &mut out);
    }
    inner.extend(out.encoded.into_iter().map(|e| Inner { until: e.text.len(), text: e.text, offsets: e.offsets }));
    out.spans.retain(|f| f.start < sure);
    Some(Start { spans: first_and_longest(out.spans), inner, sure })
}

/// Where `s` can be cut at or after `through`: how much of it is read then, and how much of that is final. `last` is where
/// the last string ends that starts before `through` and is read by itself.
fn cut(
    s: &str,
    strings: &mut Strings<'_>,
    known: &Known,
    json: bool,
    through: usize,
    last: usize,
) -> Option<(usize, usize)> {
    let mut next_leaf = |until: usize| {
        if json && !strings.run(until) {
            return None;
        }
        let from = strings.found().partition_point(|string| string.start < through);
        Some(strings.found()[from..].iter().find(|string| strings.is_leaf(string)).map(|string| string.start))
    };
    let decided_later = |text: &str| text.contains("PRIVATE KEY") || text.contains(FOLDED);
    // no string goes on through a line's end, so a leaf that starts before `through` ends before this one
    let line = s.as_bytes()[through..].iter().position(|&c| c == b'\n').map(|n| through + n);
    if let Some(line) = line.filter(|_| known.rules.in_lines) {
        return match next_leaf(line)?.filter(|&leaf| leaf < line) {
            Some(leaf) => Some((leaf, leaf)),
            // the end of the line is read too, since the rules look at what comes after a value
            None if !decided_later(&s[last..line]) => Some((line + 1, line)),
            None => next_leaf(s.len())?.map(|leaf| (leaf, leaf)),
        };
    }
    next_leaf(s.len())?.map(|leaf| (leaf, leaf))
}

fn json_leaf(strings: &Strings<'_>, string: &JsonString) -> JsonLeaf {
    JsonLeaf {
        start: string.start,
        end: string.end,
        key: strings.key(string).into_owned(),
        text: strings.text(string).into_owned(),
        image: strings.is_image(string),
        complete: true,
        object: 0,
    }
}

/// [`read_start`] for the content of `leaf`, a string in `s` that is treated by nothing but its content, with the places
/// that it has in `s`.
fn read_part(s: &str, leaf: &JsonLeaf, known: &Known, depth: usize, through: usize) -> Option<Start> {
    let Start { mut spans, mut inner, sure } =
        read_start(&leaf.text, &mut Strings::new(&leaf.text), known, depth + 1, through)?;
    // through the end of all that starts before `sure`
    let ends = spans.iter().map(|f| f.end).chain(inner.iter().filter_map(|e| e.offsets.last().copied()));
    let mut end = ends.fold(sure, usize::max).max(sure + known.max_entry_len()).min(leaf.text.len());
    while !leaf.text.is_char_boundary(end) {
        end += 1;
    }
    let offsets = json_offsets(&s[leaf.start..leaf.end], &leaf.text[..end], leaf.start);
    for f in &mut spans {
        *f = Span::new(offsets[f.start], offsets[f.end], f.kind);
    }
    for place in inner.iter_mut().flat_map(|e| &mut e.offsets) {
        *place = offsets[*place];
    }
    let place = offsets[sure];
    inner.push(Inner { text: leaf.text.clone(), offsets, until: sure });
    Some(Start { spans, inner, sure: place })
}
