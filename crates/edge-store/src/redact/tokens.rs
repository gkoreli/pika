//! JSON Web Tokens that are longer than a window.
//!
//! The windows are cut around a token as around every credential. One that fills a window, alone or with what names it
//! or what it names, is read to its end without being kept: it becomes one marker with all that goes with it, and is
//! skipped and not learned. If it turns out to be none, nothing is said of it.

use std::sync::LazyLock;

use regex::Regex;

use super::STREAM_STRING_WINDOW_BYTES;
use super::embedded::{After, OpenText, Reading};
use super::guards::names_pattern;
use super::keys::{Fill, KeyWindow, Long, Rest};
use super::rules::{
    KEEP_SPAN, KEY_HEADER, Known, RuleSet, Span, Stage, append_known_echoes, find_plain_spans, token_byte,
};
use super::window::{after_images, floor_char_boundary};
use crate::{StoreError, StoreResult};

/// How much of the text after a token is looked at for a value that the token is part of the name of.
const NEXT_BYTES: usize = 4 * 1024;
/// How much of a token's end is kept for that.
const TAIL_BYTES: usize = 64;
/// The start of a private key's header that reads as the end of a token right before it.
const HEADER_START: &str = "-----BEGIN";

/// The start of a token that goes on to the end of the text. A character of a token before it makes it none.
static OPEN_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    let part = "eyJ[A-Za-z0-9_-]{8,}";
    let last = r"(?:e(?:y(?:J[A-Za-z0-9_-]*)?)?)?";
    Regex::new(&format!(
        r"(?:^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]*|{part}\.{last}|{part}\.{part}\.[A-Za-z0-9_-]*)$"
    ))
    .unwrap()
});

/// What a secret's field has in its name.
static NAMES: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("(?i){}", names_pattern())).unwrap());

/// Reads a token part by part, as the rule for it does.
#[derive(Default)]
struct TokenEnd {
    /// The part that is read, and how much of it was.
    part: usize,
    len: usize,
}

impl TokenEnd {
    /// How much of `text`, which comes next, is a part of the token.
    fn feed(&mut self, text: &str) -> usize {
        let mut read = 0;
        for c in text.bytes() {
            if c == b'.' && self.part < 2 && self.len >= 11 {
                (self.part, self.len) = (self.part + 1, 0);
            } else if token_byte(c) && (self.part == 2 || b"eyJ".get(self.len).is_none_or(|&start| start == c)) {
                self.len += 1;
            } else {
                break;
            }
            read += 1;
        }
        read
    }

    /// Whether what was read is a token when nothing more of it comes.
    fn is_whole(&self) -> bool {
        self.part == 2 && self.len >= 8
    }
}

/// A text from a token's start on, read through the token's end or that of the value it is in.
struct Behind<S> {
    after: After<S>,
    /// The last [`TAIL_BYTES`] of what was read, and whether a secret's name is anywhere in it.
    tail: String,
    named: bool,
    /// The places in the source of as many last bytes as [`HEADER_START`] has.
    places: Vec<usize>,
}

impl<S: Clone> Behind<S> {
    fn new(after: After<S>) -> Self {
        Self { after, tail: String::new(), named: false, places: Vec::new() }
    }

    /// Reads on for as long as `len` takes all of the text that comes next.
    fn read(&mut self, fill: &mut Fill<'_, S>, mut len: impl FnMut(&After<S>, &str) -> usize) -> StoreResult<()> {
        loop {
            let more = self.after.text(fill)?.to_owned();
            let len = len(&self.after, &more);
            self.places.extend((len.saturating_sub(HEADER_START.len())..len).map(|at| self.after.place_of(at)));
            self.places.drain(..self.places.len().saturating_sub(HEADER_START.len()));
            self.tail.push_str(&more[..len]);
            self.named |= NAMES.is_match(&self.tail);
            self.tail.drain(..floor_char_boundary(&self.tail, self.tail.len().saturating_sub(TAIL_BYTES)));
            self.after.skip(len);
            if len < more.len() || more.is_empty() {
                return Ok(());
            }
        }
    }
}

/// A text that the window ends in: all of it, or a string inside it.
struct Tail<'w> {
    way: &'w [OpenText],
    text: &'w str,
    /// Where its last plain text starts.
    from: usize,
}

impl<'w> Tail<'w> {
    fn new(w: KeyWindow<'w>, reading: &'w Reading, depth: usize) -> Self {
        let way = &reading.open[..depth];
        let (text, from, spans) =
            way.last().map_or((w.buf, reading.from, &reading.spans), |open| (open.text(), open.from, &open.spans));
        Self { way, text, from: after_images(text, from, spans) }
    }

    fn outer(&self, at: usize) -> usize {
        self.way.last().map_or(at, |open| open.outer(at))
    }

    fn inner(&self, outer: usize) -> usize {
        self.way.last().map_or(outer, |open| open.inner(outer)).min(self.text.len())
    }

    /// Where the token starts that the text goes on with after the window, if it does, and the last one that ends in it.
    fn tokens(&self, rules: &RuleSet) -> impl Iterator<Item = usize> {
        let text = &self.text[self.from..];
        let open = OPEN_TOKEN.captures(text).map(|caps| caps.get(1).unwrap().start());
        // the token's own rule is the one with stages and a bound
        let rule = rules.open_stages().iter().map(|(rule, _)| &rules.rules[*rule]).find(|rule| !rule.bound.is_empty());
        let whole = rule.and_then(|rule| {
            let alone = |at: usize| at == 0 || !rule.bound.contains(&text.as_bytes()[at - 1]);
            rule.re.find_iter(text).map(|m| m.start()).filter(|&at| alone(at)).last()
        });
        let from = self.from;
        open.into_iter().chain(whole).map(move |at| from + at)
    }
}

/// A token for which nothing of a window can be committed, with everything that goes with it, in the window or after it.
pub(super) struct LongToken {
    pub(super) long: Long,
    /// The values after the token that it names, each with its kind.
    pub(super) named: Vec<(String, &'static str)>,
}

/// The last token that starts in the window, in the text or in a string inside it. `None` when there is none.
pub(super) fn long_token<S: Clone>(
    w: KeyWindow<'_>,
    known: &Known,
    reading: &Reading,
    src: &S,
    fill: &mut Fill<'_, S>,
) -> StoreResult<Option<LongToken>> {
    let from = w.read - w.buf.len();
    let texts: Vec<Tail<'_>> = (0..=reading.open.len()).map(|depth| Tail::new(w, reading, depth)).collect();
    // where it starts in the window and ends in the source, and the texts that were read that far
    let mut found: Option<(usize, usize)> = None;
    let mut read = Vec::new();
    for text in &texts {
        let mut whole = None;
        for at in text.tokens(w.rules) {
            let mut token = TokenEnd::default();
            let mut behind = Behind::new(After::within(w, text.way, src.clone(), at));
            behind.read(fill, |_, more| token.feed(more))?;
            if token.is_whole() {
                whole = Some((text.outer(at), behind));
                break;
            }
        }
        if let Some((start, behind)) = &whole {
            let (start, end) = (*start, behind.after.place());
            found = Some(match found {
                // one token, as the text and a string in it have it
                Some((first, last)) if from + start < last && from + first < end => (first.min(start), last.max(end)),
                // all of the first is in the window
                Some(later) if later.0 > start => later,
                _ => (start, end),
            });
        }
        read.push(whole.map(|(_, behind)| behind));
    }
    let Some((start, end)) = found else { return Ok(None) };

    let mut long = Long { start, head: start, rest: Rest::None, through: end, sure: end, kind: "TOKEN" };
    let mut named = Vec::new();
    // each of the texts may turn out to be what counts, whether or not the token is one in it
    for (text, behind) in texts.iter().zip(read) {
        if text.outer(0) > start {
            continue; // a string that starts after it
        }
        let start = text.inner(start).max(text.from);
        let mut behind = match behind.filter(|behind| behind.after.place() == end) {
            Some(behind) => behind,
            None => {
                let mut behind = Behind::new(After::within(w, text.way, src.clone(), start));
                behind.read(fill, |after, more| after.len_to(end).min(more.len()))?;
                behind
            }
        };
        let cut = if end < w.read { text.inner(end - from) } else { text.text.len() };
        if behind.after.place() < end || cut <= start {
            continue; // the string ends before
        }
        let before = &text.text[text.from..cut];
        if let Some(value) = take_values(w.rules, before, start - text.from, &mut behind, &mut long, fill)? {
            long.start = long.start.min(text.outer(text.from + value));
            long.head = long.start;
        }
        if let Some(header) = take_named(w.rules, known, before, start - text.from, &behind, &mut long, &mut named, fill)? {
            // The rules take the header's first letters for the token's last, but what follows may be a key.
            long.through = header;
            return Ok(Some(LongToken { long, named: Vec::new() }));
        }
    }
    Ok(Some(LongToken { long, named }))
}

/// The token at `start` may be the value that something before it names, or a part of that: then `behind` and `long` go
/// on through the value's end. Returns where the value starts, if that is before the token.
fn take_values<S: Clone>(
    rules: &RuleSet,
    text: &str,
    start: usize,
    behind: &mut Behind<S>,
    long: &mut Long,
    fill: &mut Fill<'_, S>,
) -> StoreResult<Option<usize>> {
    let (mut end, mut first) = (behind.after.place(), None);
    // the token's own rule is the one with a bound
    let named = |(rule, stage): &&(usize, Stage)| stage.value && rules.rules[*rule].bound.is_empty();
    for (rule, stage) in rules.open_stages().iter().filter(named) {
        let value = stage.text.captures(text).and_then(|caps| caps.get(1)).map(|value| value.start());
        let Some(value) = value.filter(|&at| at <= start) else { continue };
        let rule = &rules.rules[*rule];
        let mut after = behind.after.clone();
        loop {
            let more = after.text(fill)?;
            let run = more.bytes().take_while(|&c| (stage.run)(c)).count();
            if run > 0 && run == more.len() {
                after.skip(run);
                continue;
            }
            // `like` has the value's start, so this is where the rule sees it end, if it is one
            let probe = [&stage.like, more].concat();
            let value_end = rule.re.captures(&probe).and_then(|caps| caps.get(1)).map(|v| v.end());
            if let Some(len) = value_end.and_then(|end| end.checked_sub(stage.like.len())) {
                // a rule that takes letters in any case takes some that are none of the run's bytes, and goes on after them
                if len > 0 && len == more.len() {
                    after.skip(len);
                    continue;
                }
                after.skip(len);
                end = end.max(after.place());
                if value < start && first.is_none_or(|first| value < first) {
                    (first, long.kind) = (Some(value), rule.kind);
                } else if first.is_none() && after.place() > long.through {
                    long.kind = rule.kind;
                }
                long.through = long.through.max(after.place());
            }
            break;
        }
    }
    behind.read(fill, |after, more| after.len_to(end).min(more.len()))?;
    Ok(first)
}

/// The token may be a part of what names a value after it, as a URL's user is and a field's name: that value goes with
/// it, since nothing says what it is once the token is gone, and so does what goes on from there. Returns where a
/// private key's header starts that the token goes into.
#[allow(clippy::too_many_arguments)]
fn take_named<S: Clone>(
    rules: &RuleSet,
    known: &Known,
    text: &str,
    start: usize,
    behind: &Behind<S>,
    long: &mut Long,
    values: &mut Vec<(String, &'static str)>,
    fill: &mut Fill<'_, S>,
) -> StoreResult<Option<usize>> {
    // texts that leave each match that may go on where all of the text through the token leaves it
    let before = |stage: &Stage| !stage.value && stage.text.find(text).is_some_and(|m| m.start() < start);
    let mut names: Vec<&str> =
        rules.open_stages().iter().filter(|(_, s)| before(s)).map(|(_, s)| s.like.as_str()).collect();
    names.push(if behind.named { "token" } else { "" });

    let mut after = behind.after.clone();
    let (mut next, mut places) = (String::new(), Vec::new());
    while next.len() < NEXT_BYTES {
        let more = after.text(fill)?;
        if more.is_empty() {
            break;
        }
        let more = &more[..floor_char_boundary(more, NEXT_BYTES + 4)];
        let len = more.len();
        next.push_str(more);
        places.extend((0..len).map(|at| after.place_of(at)));
        after.skip(len);
    }
    let goes_on = next.len() >= NEXT_BYTES;
    places.push(after.place());
    if behind.tail.ends_with(HEADER_START)
        && KEY_HEADER.find(&[HEADER_START, &next].concat()).is_some_and(|header| header.start() == 0)
    {
        return Ok(Some(behind.places[0]));
    }
    for name in names {
        let name = [name, &behind.tail].concat();
        let all = [&name, next.as_str()].concat();
        let mut spans = find_plain_spans(&all, rules);
        spans.retain(|f| f.kind != KEEP_SPAN && f.start >= name.len());
        let mut echoes: Vec<Span> = Vec::new();
        append_known_echoes(&all, &[], known, None, None, None, &mut echoes);
        echoes.retain(|f| f.start >= name.len());
        let mut end = name.len();
        while let Some(f) = spans.iter().chain(&echoes).find(|f| f.context < end && end < f.end) {
            end = f.end;
        }
        values.extend(spans.iter().filter(|f| f.start < end).map(|f| (all[f.start..f.end].to_owned(), f.kind)));
        let open = |(rule, stage): &(usize, Stage)| {
            rules.rules[*rule].bound.is_empty() && stage.text.find(&all).is_some_and(|m| m.start() < end)
        };
        let echo = known.open_echo(&all, None, |_| Ok(()))?.is_some_and(|at| name.len() <= at && at < end);
        if goes_on && (end == all.len() || echo || rules.open_stages().iter().any(open)) {
            return Err(StoreError::ScopeLimitExceeded(format!(
                "streaming redaction: a token over {STREAM_STRING_WINDOW_BYTES} bytes long is part of a long name"
            )));
        }
        long.through = long.through.max(places[end - name.len()]);
    }
    Ok(None)
}
