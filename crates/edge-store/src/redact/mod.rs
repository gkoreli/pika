//! Generic, domain-blind credential scrubbing engine shared across Edge and native runtimes.
//!
//! A credential becomes `[REDACTED:<KIND>]` (`PRIVATE_KEY`, `API_KEY`, `TOKEN`, `PASSWORD` or `SECRET`), and the whole
//! string value of a content field named for a secret (`password`, `api_key`, `authorization`, `key`…) becomes
//! `[REDACTED]`. Nothing is kept to put a value back: no hash of it, no mapping. Personal data (emails, phone numbers,
//! ID and card numbers) is left alone.
//!
//! A credential found once in a response is replaced wherever else it occurs among that response's texts, before the
//! place it was found as well as after: [`Scope`] runs the rules over every string first, then replaces.
//!
//! The rules, their markers, bounds and guards, and the false positives they leave alone are ported from magpie's
//! `internal/redact` (`redact.go`, `fieldvalue.go`, `ids.go`, `known.go`, `json.go` and `scrub.go`) at
//! https://github.com/yetone/magpie, commit `c30d3b7b63e818d3b7d9c3eb6fcdada4c7d8c5e0` (MIT License, Copyright (c) 2026
//! yetone), extended with `Authorization: Bearer|Basic`, open private keys without an `END` line, product-specific
//! [`TokenRule`]s via [`RuleSet::with_extra_token_rules`], cut-tail scrubbing ([`scrub_cut_text_with`]), and an `O(N)`
//! zero-DOM streaming JSON scanner driven by [`JsonStreamHook`].

pub mod cursor;
mod embedded;
pub mod guards;
pub mod json;
mod keys;
mod prefix;
pub mod rules;
mod strings;
mod tokens;
mod window;

use std::borrow::Cow;
use std::io::Write;

use serde_json::Value;

pub use cursor::{JsonScrubCursor, PlainTextJsonEscapeCursor};
pub use guards::{field_reference, secret_field, secret_name};
pub use json::{
    ArrayElementAction, FieldAction, JsonStreamHook, MAX_KEY_RENAME_BYTES, NoopHook,
    decode_json_string_chunk, is_secret_field_value, json_string_decoded_len,
};
pub use rules::{CutGuard, RuleSet, TokenRule};

use json::{
    Treat, stream_discover_json_line_with_hook, stream_scrub_json_line_with_hook, visit,
};
use rules::{
    Discovery, Known, apply, discover, discover_text_windowed, find, scrub_large_plain_text_into,
};
use crate::{StoreError, StoreResult};

/// Bumped whenever the rules change what they find, so text scrubbed and stored under older rules (the search
/// index) is known to need scrubbing again.
pub const RULES_VERSION: u32 = 16;

/// Fail-closed cap on learned secret-set bytes inside [`Scope::discover`].
pub const MAX_SCOPE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum JSON line byte length eligible for lone-surrogate sanitization.
/// Streaming scanners operate on all line sizes in `<= 4 MiB` flat RAM without DOM parsing.
pub const MAX_DOM_JSON_BYTES: usize = 2 * 1024 * 1024;

pub(super) const STREAM_STRING_WINDOW_BYTES: usize = 64 * 1024;
pub(super) const STREAM_SMALL_STRING_BYTES: usize = 256 * 1024;

/// What the whole string value of a field named for a secret becomes.
pub const REDACTED: &str = "[REDACTED]";

/// The shortest value replaced wherever else it occurs in a response. Shorter ones (a three-letter password in a URL)
/// would turn up all over ordinary text; 8 is what the assignment rule asks of a value.
pub const MIN_KNOWN: usize = 8;

/// Fails closed: a text whose own learned values overflow [`MAX_SCOPE_BYTES`] becomes [`REDACTED`] whole.
fn scrub_text_inner<'s>(rules: &'static RuleSet, s: &'s str, cut: bool) -> Cow<'s, str> {
    let mut known = Known::new(rules);
    let spans = discover(s, &mut known, 0, cut, false);
    if known.check_limit().is_err() {
        return Cow::Borrowed(REDACTED);
    }
    match apply(s, &spans, &known) {
        Some(out) => Cow::Owned(out),
        None => Cow::Borrowed(s),
    }
}

/// Scrubs one text on its own with `rules`: borrowed back unchanged, with nothing allocated, when nothing is found.
pub fn scrub_text_with<'s>(rules: &'static RuleSet, s: &'s str) -> Cow<'s, str> {
    scrub_text_inner(rules, s, false)
}

/// Scrubs text stored cut at its end: a title cut from a prompt, a reply, or a search document at its cap. The cut may
/// have left only the start of a credential, which no rule recognises without its end, so that start becomes the marker
/// of its kind too. Everything else is scrubbed as [`scrub_text_with`] does; ordinary text at the end is kept.
pub fn scrub_cut_text_with<'s>(rules: &'static RuleSet, s: &'s str) -> Cow<'s, str> {
    scrub_text_inner(rules, s, true)
}

/// One response's scrubbing. Each string given to it is read by the rules once, when it is given; [`Scope::finish`]
/// then replaces what they found, and every value of [`MIN_KNOWN`] characters or more found anywhere in the scope, in
/// every string. Strings are changed only by `finish`, apart from secret-named fields, which become [`REDACTED`]
/// at once.
pub struct Scope<'a> {
    targets: Vec<Target<'a>>,
    /// The rules' finds, one list per string scrubbed as text, in the order the strings were read.
    spans: Vec<Discovery>,
    known: Known,
}

enum Target<'a> {
    Text(&'a mut String),
    Json(&'a mut Value, bool),
}

impl<'a> Scope<'a> {
    /// A scope finding credentials with `rules`.
    pub fn with_rules(rules: &'static RuleSet) -> Self {
        Self {
            targets: Vec::new(),
            spans: Vec::new(),
            known: Known::new(rules),
        }
    }

    /// The rules this scope finds credentials with.
    pub fn rules(&self) -> &'static RuleSet {
        self.known.rules
    }

    /// A text of the response: a title, a snippet, a command, a log line.
    pub fn text(&mut self, s: &'a mut String) {
        let spans = find(s, &mut self.known);
        self.spans.push(spans);
        self.targets.push(Target::Text(s));
    }

    /// A text stored cut to `max` characters: as [`Scope::text`], and when it is that long, also the start of a
    /// credential the cut may have left at its end, as [`scrub_cut_text_with`] finds it. That start is not learned: a
    /// piece of a value is no value to look for elsewhere.
    pub fn cut_text(&mut self, s: &'a mut String, max: usize) {
        let cut = s.chars().nth(max.saturating_sub(1)).is_some();
        self.maybe_cut_text(s, cut);
    }

    /// Like [`Scope::cut_text`], but takes an explicit `cut` flag (for byte-capped texts such as
    /// `.pdc` search documents where truncation is detected via `text.len() + 3 >= cap`).
    pub fn maybe_cut_text(&mut self, s: &'a mut String, cut: bool) {
        let spans = discover(s, &mut self.known, 0, cut, false);
        self.spans.push(spans);
        self.targets.push(Target::Text(s));
    }

    /// Structured content: every property name and string value scrubbed as text, the whole string value of a field
    /// named for a secret ([`secret_name`]) replaced by [`REDACTED`], image data left alone.
    pub fn content(&mut self, value: &'a mut Value) {
        self.read(value, true);
        self.targets.push(Target::Json(value, true));
    }

    /// JSON that is not structured content: every string scrubbed as text, whatever its field is called, an image's
    /// base64 `data` and image data URLs left alone.
    pub fn strings(&mut self, value: &'a mut Value) {
        self.read(value, false);
        self.targets.push(Target::Json(value, false));
    }

    fn read(&mut self, value: &mut Value, content: bool) {
        visit(value, content, false, &mut |key, s, treat| match treat {
            Treat::Text => {
                let spans = find(s, &mut self.known);
                self.spans.push(spans);
            }
            Treat::Secret => {
                // Discover credentials before applying reference heuristics: a vendor token can also look
                // like a snake-case identifier. Keep only references with no recognized credential in them.
                let found = find(s, &mut self.known);
                if field_reference(s) && !found.redacts() {
                    return;
                }
                self.known.learn_field(key, s);
                if s != REDACTED {
                    *s = REDACTED.to_owned();
                }
            }
            Treat::Keep => {}
        });
    }

    /// Replaces what was found, in every string given. Fails closed with [`StoreError::ScopeLimitExceeded`], before
    /// any string is changed, when the values learned in the scope overflowed [`MAX_SCOPE_BYTES`]; the caller must
    /// then serve none of them.
    pub fn finish(self) -> StoreResult<()> {
        self.known.check_limit()?;
        let Scope {
            targets,
            spans,
            known,
        } = self;
        let mut spans = spans.into_iter();
        for target in targets {
            match target {
                Target::Text(s) => {
                    let found = spans.next().unwrap_or_default();
                    if let Some(out) = apply(s, &found, &known) {
                        *s = out;
                    }
                }
                Target::Json(value, content) => visit(value, content, true, &mut |_, s, treat| {
                    if treat == Treat::Text {
                        let found = spans.next().unwrap_or_default();
                        if let Some(out) = apply(s, &found, &known) {
                            *s = out;
                        }
                    }
                }),
            }
        }
        Ok(())
    }

    /// Tracked byte size of the learned cross-session secret set.
    #[inline]
    pub fn known_bytes(&self) -> usize {
        self.known.total_bytes
    }

    /// Fails closed with [`StoreError::ScopeLimitExceeded`] if learned secret bytes exceeded
    /// [`MAX_SCOPE_BYTES`].
    pub fn check_limit(&self) -> StoreResult<()> {
        self.known.check_limit()
    }

    /// Streaming Pass-1 discovery over plain text with fail-closed [`MAX_SCOPE_BYTES`] enforcement.
    /// Processes strings `> 256 KiB` in `64 KiB` overlapping windows so peak scanner RAM stays flat.
    pub fn discover_text(&mut self, s: &str) -> StoreResult<()> {
        discover_text_windowed(s, &mut self.known)?;
        self.known.check_limit()
    }

    /// Unified zero-DOM streaming Pass-1 discovery over one raw JSONL line using [`NoopHook`].
    /// Fails closed with [`StoreError::ScopeLimitExceeded`] if learned secret bytes exceed
    /// [`MAX_SCOPE_BYTES`].
    pub fn discover(&mut self, line: &str) -> StoreResult<()> {
        self.discover_with_hook(line, &NoopHook)
    }

    /// Unified zero-DOM streaming Pass-1 discovery over one raw JSONL line with a custom
    /// [`JsonStreamHook`] (controlling `content_mode` and field/element skipping).
    pub fn discover_with_hook<H: JsonStreamHook>(
        &mut self,
        line: &str,
        hook: &H,
    ) -> StoreResult<()> {
        stream_discover_json_line_with_hook(line, hook, &mut self.known)?;
        self.known.check_limit()
    }

    /// Pass-2 application of rules + learned secrets to a single plain text string. Fails closed when the scope's
    /// learned set overflowed or a large text cannot be scrubbed: the caller must not fall back to `s`.
    pub fn apply_text<'b>(&self, s: &'b str) -> StoreResult<Cow<'b, str>> {
        self.known.check_limit()?;
        if s.len() <= STREAM_SMALL_STRING_BYTES {
            let mut scratch = self.known.scratch();
            let found = find(s, &mut scratch);
            Ok(match apply(s, &found, &self.known) {
                Some(out) => Cow::Owned(out),
                None => Cow::Borrowed(s),
            })
        } else {
            let mut out = Vec::new();
            scrub_large_plain_text_into(s, &self.known, &mut out)?;
            let res = String::from_utf8(out).map_err(|e| StoreError::Io(e.into()))?;
            Ok(if res == s { Cow::Borrowed(s) } else { Cow::Owned(res) })
        }
    }

    /// Pass-2 counterpart of [`Scope::maybe_cut_text`]: the rules and the scope's learned values applied to `s`, and
    /// when `cut`, the start of a credential the cut may have left at its end too.
    pub fn apply_maybe_cut_text<'b>(&self, s: &'b str, cut: bool) -> StoreResult<Cow<'b, str>> {
        if !cut {
            return self.apply_text(s);
        }
        self.known.check_limit()?;
        let mut scratch = self.known.scratch();
        let found = discover(s, &mut scratch, 0, true, false);
        Ok(match apply(s, &found, &self.known) {
            Some(out) => Cow::Owned(out),
            None => Cow::Borrowed(s),
        })
    }

    /// Pass-2 application of rules + learned secrets to an in-memory parsed JSON value.
    pub fn apply_value(&self, value: &mut Value) -> StoreResult<()> {
        self.known.check_limit()?;
        let mut scratch = self.known.scratch();
        let mut per_str = Vec::new();
        visit(value, true, false, &mut |key, s, treat| match treat {
            Treat::Text => {
                per_str.push(find(s, &mut scratch));
            }
            Treat::Secret => {
                let found = find(s, &mut scratch);
                if field_reference(s) && !found.redacts() {
                    return;
                }
                let _ = key;
                if s != REDACTED {
                    *s = REDACTED.to_owned();
                }
            }
            Treat::Keep => {}
        });
        let mut iter = per_str.into_iter();
        visit(value, true, true, &mut |_, s, treat| {
            if treat == Treat::Text {
                let found = iter.next().unwrap_or_default();
                if let Some(out) = apply(s, &found, &self.known) {
                    *s = out;
                }
            }
        });
        Ok(())
    }

    /// Unified zero-DOM Pass-2 streaming redaction of one raw JSONL line into `out` with a pure
    /// [`JsonStreamHook`], applying secret-field redaction, collision-free key renaming, and
    /// cross-session echo scrubbing in strictly `O(N)` time and flat RAM.
    pub fn scrub_line_streaming_with_hook<H: JsonStreamHook, W: Write>(
        &self,
        line: &str,
        hook: &H,
        out: &mut W,
    ) -> StoreResult<()> {
        self.known.check_limit()?;
        stream_scrub_json_line_with_hook(line, hook, Some(&self.known), out)
    }

    /// Pass-2 convenience redaction with a pure [`JsonStreamHook`] returning an owned `String`.
    pub fn scrub_line_with_hook<H: JsonStreamHook>(
        &self,
        line: &str,
        hook: &H,
    ) -> StoreResult<String> {
        let mut buf = Vec::with_capacity(line.len().min(STREAM_SMALL_STRING_BYTES));
        self.scrub_line_streaming_with_hook(line, hook, &mut buf)?;
        String::from_utf8(buf).map_err(|e| StoreError::Io(e.into()))
    }

    /// Prefix redactor in bounded RAM with zero mid-secret pre-cut: checks `known.check_limit()?`
    /// upfront and strips `strip_marker` once at byte 0 if present. What is left is read up to `256 KiB` as
    /// [`Scope::apply_text`] reads it, with the same result, but the rules stop where nothing that comes later
    /// can change the characters that are asked for, and above that by the `64 KiB`
    /// overlapping-window redactor (dynamic `4..=32 KiB` overlap, embedded JSON carried from window to
    /// window, private keys read ahead for their `END` line up to `256 KiB` after the header, JSON Web
    /// Tokens of any length, `keep_data_url_skip`, `> 32 KiB` byte-sliced verification). A key without
    /// an `END` line ends with its base64 lines, or inside a JSON string with that string. Either way
    /// `one_line` drops blanks at both ends and turns control chars into spaces, and the result ends
    /// after `max_chars` redacted UTF-8 scalar values, where the windows stop reading too.
    pub fn scrub_text_windowed_prefix(
        &self,
        full: &str,
        max_chars: usize,
        strip_marker: Option<&str>,
        one_line: bool,
    ) -> StoreResult<String> {
        window::scrub_text_windowed_prefix_inner(full, &self.known, max_chars, strip_marker, one_line)
    }

    /// Creates a pull-based [`PlainTextJsonEscapeCursor`] (quoted JSON string `"..."`).
    /// Fails closed with [`StoreError::ScopeLimitExceeded`] before emitting byte 0 when
    /// `scrub_secrets == true` and this scope overflowed.
    pub fn new_plain_text_escape_cursor(
        &self,
        scrub_secrets: bool,
    ) -> StoreResult<PlainTextJsonEscapeCursor> {
        if scrub_secrets {
            self.known.check_limit()?;
        }
        Ok(PlainTextJsonEscapeCursor::new(scrub_secrets))
    }

    /// Creates a pull-based [`JsonScrubCursor`] bound to `hook` and `line`, enforcing key-rename
    /// caps and scope limits before emitting byte 0.
    pub fn new_json_scrub_cursor<H: JsonStreamHook>(
        &self,
        line: &str,
        hook: &H,
        scrub_secrets: bool,
    ) -> StoreResult<JsonScrubCursor<H>> {
        JsonScrubCursor::new(line, self, hook, scrub_secrets)
    }
}

/// Applies ONLY `hook` + lone-surrogate normalization to `line` (`hook_only` / `scrub_secrets: false`),
/// skipping all secret scrubbing (`secret_field`, `secret_name`, rules, learned echoes, key renames).
pub fn apply_json_hook_only_streaming<H: JsonStreamHook, W: Write>(
    line: &str,
    hook: &H,
    out: &mut W,
) -> StoreResult<()> {
    stream_scrub_json_line_with_hook(line, hook, None, out)
}

#[cfg(test)]
mod tests {
    use std::sync::LazyLock;

    use super::*;

    static STD_RULES: LazyLock<RuleSet> = LazyLock::new(RuleSet::standard);

    /// Every rule is skipped by a plain substring check unless one of its markers is in the text.
    #[test]
    fn every_rule_has_a_marker() {
        for rule in STD_RULES.rules.iter() {
            assert!(
                !rule.markers.is_empty() || !rule.fold.is_empty(),
                "{} has no marker",
                rule.re
            );
            assert!(
                rule.fold.iter().all(|m| *m == m.to_ascii_lowercase()),
                "{} folds an upper-case marker",
                rule.re
            );
        }
    }

    /// Values that only a field's name gives away, put together at run time.
    fn hidden() -> [String; 3] {
        let word = ["hor", "se"].concat();
        [["correct", &word].concat(), ["correct", &word, "battery"].join(" "), word]
    }

    /// `len` bytes of lines with fields at the start, over the first window's end and at the end: JSON, JSON in a JSON
    /// string, and references that stay. The second text is the first as it should be scrubbed.
    fn text_with_fields(len: usize) -> (String, String) {
        let fields = |values: [&str; 3]| {
            let [a, b, c] = values;
            let inner = serde_json::json!({ "password": b, "max_tokens": "plain words" }).to_string();
            let object = serde_json::json!({ "api_key": a, "body": inner, "list": { "token": [c, "${TOKEN}"] } });
            format!("cfg {object} end\n")
        };
        let [a, b, c] = hidden();
        let (plain, scrubbed) = (fields([&a, &b, &c]), fields([REDACTED; 3]));
        let lines = |n: usize| {
            let mut lines = "some plain words\n".repeat(n / 17 + 1);
            lines.truncate(n - 1);
            lines + "\n"
        };
        let middle = STREAM_STRING_WINDOW_BYTES - 4 * 1024 - 2 * plain.len() + 50;
        let (first, second) = if len > 2 * STREAM_STRING_WINDOW_BYTES {
            (lines(middle), lines(len - middle - 3 * plain.len()))
        } else {
            (lines(1_000), lines(len - 1_000 - 3 * plain.len()))
        };
        let text = |fields: &str| [fields, &first, fields, &second, fields].concat();
        let (plain, scrubbed) = (text(&plain), text(&scrubbed));
        assert_eq!(plain.len(), len);
        assert!(scrub_text_with(&STD_RULES, &plain) == scrubbed);
        (plain, scrubbed)
    }

    #[test]
    fn audit_21_every_scope_entry_point_redacts_fields_on_both_sides_of_256_kib() {
        const LIMIT: usize = STREAM_SMALL_STRING_BYTES;
        for len in [LIMIT - 1, LIMIT, LIMIT + 1, LIMIT + 70_000] {
            let (text, scrubbed) = text_with_fields(len);
            let mut scope = Scope::with_rules(&STD_RULES);
            scope.discover_text(&text).unwrap();
            let learned: Vec<&str> = scope.known.entries().iter().map(|(v, _)| v.as_str()).collect();
            let [a, b, _] = hidden();
            assert_eq!(learned, [a.as_str(), &b], "discover_text of {len} bytes");

            // Nothing is learned here, so that no echo stands in for a field.
            let scope = Scope::with_rules(&STD_RULES);
            assert!(scope.apply_text(&text).unwrap() == scrubbed, "apply_text of {len} bytes");
            let prefix = scope.scrub_text_windowed_prefix(&text, usize::MAX, None, false).unwrap();
            assert!(prefix == scrubbed, "scrub_text_windowed_prefix of {len} bytes");
            let mut cursor = scope.new_plain_text_escape_cursor(true).unwrap();
            let mut pulled = Vec::new();
            while let Some(chunk) = cursor.next_chunk(&text, &scope, 10_007).unwrap() {
                pulled.extend_from_slice(&chunk);
            }
            assert!(pulled == serde_json::to_vec(&scrubbed).unwrap(), "PlainTextJsonEscapeCursor of {len} bytes");

            // The text as a string value in a JSON line, and as a line that is no JSON.
            let line = |text: &str| serde_json::json!({ "content": [{ "text": text }] }).to_string();
            for (line, expected) in [(line(&text), line(&scrubbed)), (format!("{text}{{"), format!("{scrubbed}{{"))] {
                let mut learning = Scope::with_rules(&STD_RULES);
                learning.discover(&line).unwrap();
                assert_eq!(learning.known.entries().len(), 2, "discover of {len} bytes");
                let expected = if expected.ends_with('}') { expected } else { serde_json::to_string(&expected).unwrap() };
                assert!(scope.scrub_line_with_hook(&line, &NoopHook).unwrap() == expected, "scrub of {len} bytes");
                let mut cursor = scope.new_json_scrub_cursor(&line, &NoopHook, true).unwrap();
                let mut pulled = Vec::new();
                while let Some(chunk) = cursor.next_chunk(&line, &scope, &NoopHook, 10_007).unwrap() {
                    pulled.extend_from_slice(&chunk);
                }
                assert!(pulled == expected.as_bytes(), "JsonScrubCursor of {len} bytes");
            }
        }
    }

    #[test]
    fn audit_21_prefixes_of_every_length_are_cut_from_the_scrubbed_text() {
        let marker = "<!-- rewritten -->\n";
        let scope = Scope::with_rules(&STD_RULES);
        for len in [4 * 1024 - 1, 4 * 1024 + 1, STREAM_SMALL_STRING_BYTES - 1, STREAM_SMALL_STRING_BYTES + 1] {
            let (text, scrubbed) = text_with_fields(len);
            let first = scrubbed.find(REDACTED).unwrap();
            // before the first field's marker, inside it, right after it, inside the last one and past the end
            let last = scrubbed.rfind(REDACTED).unwrap();
            for max_chars in [first - 3, first, first + 4, first + REDACTED.len(), first + 60, last + 4, usize::MAX] {
                for one_line in [false, true] {
                    let line: String = scrubbed.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
                    let whole = if one_line { line.trim() } else { &scrubbed };
                    let cut = &whole[..max_chars.min(whole.len())];
                    let expected = if one_line { cut.trim_end() } else { cut };
                    for (strip, full) in [(None, text.clone()), (Some(marker), format!("{marker}{text}"))] {
                        let got = scope.scrub_text_windowed_prefix(&full, max_chars, strip, one_line).unwrap();
                        assert!(got == expected, "{len} bytes, {max_chars} chars, {strip:?}, one line: {one_line}");
                    }
                }
            }
            // a marker that is not stripped, or not there, is text
            let kept = scope.scrub_text_windowed_prefix(&format!("{marker}{text}"), usize::MAX, None, false).unwrap();
            assert!(kept == format!("{marker}{scrubbed}"), "{len} bytes with the marker");
            let without = scope.scrub_text_windowed_prefix(&text, 40, Some(marker), false).unwrap();
            assert_eq!(without, scrubbed[..40]);
        }
    }

    #[test]
    fn audit_21_prefixes_count_characters_and_keep_blanks_as_before() {
        // blanks of more than one kind and size, before the text, around a marker, in a row and at the end
        let marker = "<!-- rewritten -->\n";
        let [_, phrase, word] = hidden();
        let field = |a: &str, b: &str| {
            let inner = serde_json::json!({ "password": a, "max_tokens": "é中🦀" }).to_string();
            serde_json::json!({ "é中 password": b, "body": inner }).to_string()
        };
        let text = |a: &str, b: &str, len: usize| {
            let start = format!(" \t\u{3000}\u{85}é中 🦀 \r\n\u{a0} {} \t\n\n  \u{2028} 文", field(a, b));
            [&start, &"é中 🦀\n".repeat(len / 11), " \u{3000}\n\t"].concat()
        };
        let scope = Scope::with_rules(&STD_RULES);
        for len in [3_000, 9_000, STREAM_SMALL_STRING_BYTES + 9_000] {
            let (plain, scrubbed) = (text(&phrase, &word, len), text(REDACTED, REDACTED, len));
            assert_eq!(plain.len() > STREAM_SMALL_STRING_BYTES, len > STREAM_SMALL_STRING_BYTES);
            let line: String = scrubbed.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
            for (one_line, whole) in [(false, scrubbed.as_str()), (true, line.trim())] {
                for max_chars in (0..150).chain([len / 11, usize::MAX]) {
                    let expected: String = whole.chars().take(max_chars).collect();
                    for (strip, full) in [(None, plain.clone()), (Some(marker), format!("{marker}{plain}"))] {
                        let got = scope.scrub_text_windowed_prefix(&full, max_chars, strip, one_line).unwrap();
                        assert!(got == expected, "{len} bytes, {max_chars} chars, {strip:?}, one line: {one_line}");
                    }
                }
            }
        }
        // one marker is taken off, and only at the start
        for (full, expected) in [
            (marker.to_owned(), String::new()),
            (format!("{marker}{marker}x"), format!("{marker}x")),
            (format!(" {marker}x"), format!(" {marker}x")),
        ] {
            assert_eq!(scope.scrub_text_windowed_prefix(&full, usize::MAX, Some(marker), false).unwrap(), expected);
        }
    }

    #[test]
    fn audit_21_a_prefix_is_read_whole_up_to_256_kib_without_its_marker() {
        // Only one that reads the object to its end knows that it is none, and that the field is plain text.
        let marker = "<!-- rewritten -->\n";
        let [_, phrase, _] = hidden();
        let scope = Scope::with_rules(&STD_RULES);
        for (len, whole) in [
            (STREAM_SMALL_STRING_BYTES - marker.len(), true),
            (STREAM_SMALL_STRING_BYTES, true),
            (STREAM_SMALL_STRING_BYTES + 1, false),
        ] {
            let mut text = format!("{{\"password\":\"{phrase}\",\"about\":\"");
            text.push_str(&"plain words ".repeat(len / 12 + 1));
            text.truncate(len - 3);
            text.push_str("\",}");
            assert_eq!(text.len(), len);
            assert!(scrub_text_with(&STD_RULES, &text) == text);
            for (strip, full) in [(None, text.clone()), (Some(marker), format!("{marker}{text}"))] {
                let got = scope.scrub_text_windowed_prefix(&full, usize::MAX, strip, false).unwrap();
                assert_eq!(got == text, whole, "{len} bytes, {strip:?}");
                assert!(whole || got == text.replacen(&phrase, REDACTED, 1), "{len} bytes, {strip:?}");
            }
        }
    }

    /// A private key of `lines` lines and a JSON Web Token with a first part of `len` characters, put together at run time.
    fn key_and_token(lines: usize, len: usize) -> (String, String) {
        let edge = |edge: &str| ["-----", edge, " PRIVATE ", "KEY-----"].concat();
        let line = format!("{}\n", ["q7Rt", "Zk29", "/Lm4", "x+Vb"].concat().repeat(4));
        let start = ["ey", "J"].concat();
        let part = |len: usize| ["q7Rt", "Zk29"].concat().repeat(len / 8);
        let key = [&edge("BEGIN"), "\n", &line.repeat(lines), &edge("END")].concat();
        (key, [&start, &part(len), ".", &start, &part(40), ".", &part(40)].concat())
    }

    #[test]
    fn audit_42_every_scope_entry_point_redacts_long_keys_and_tokens() {
        const KEY: &str = "[REDACTED:PRIVATE_KEY]";
        const TOKEN: &str = "[REDACTED:TOKEN]";
        let marker = "<!-- rewritten -->\n";
        let (key, token) = key_and_token(1_600, 70_000);
        let lines = "some plain words\n".repeat(3_000);
        let text = |key: &str, token: &str| {
            let object = serde_json::json!({ "note": format!("{key}\nthen {token} there"), "n": 1 });
            format!("{lines}{key}\nthen {token} there\n{object}\n{lines}")
        };
        let (plain, scrubbed) = (text(&key, &token), text(KEY, TOKEN));
        assert!(plain.len() > STREAM_SMALL_STRING_BYTES);
        assert!(scrub_text_with(&STD_RULES, &plain) == scrubbed);

        let scope = Scope::with_rules(&STD_RULES);
        let mut learning = Scope::with_rules(&STD_RULES);
        learning.discover_text(&plain).unwrap();
        assert!(learning.known.entries().is_empty(), "nothing of a key or a token over a window long is learned");
        assert!(scope.apply_text(&plain).unwrap() == scrubbed, "apply_text");
        let mut cursor = scope.new_plain_text_escape_cursor(true).unwrap();
        let mut pulled = Vec::new();
        while let Some(chunk) = cursor.next_chunk(&plain, &scope, 10_007).unwrap() {
            pulled.extend_from_slice(&chunk);
        }
        assert!(pulled == serde_json::to_vec(&scrubbed).unwrap(), "PlainTextJsonEscapeCursor");

        let line = |text: &str| serde_json::json!({ "content": [{ "text": text }] }).to_string();
        let (line, expected) = (line(&plain), line(&scrubbed));
        learning.discover(&line).unwrap();
        assert!(learning.known.entries().is_empty());
        assert!(scope.scrub_line_with_hook(&line, &NoopHook).unwrap() == expected, "scrub_line_with_hook");
        let mut cursor = scope.new_json_scrub_cursor(&line, &NoopHook, true).unwrap();
        let mut pulled = Vec::new();
        while let Some(chunk) = cursor.next_chunk(&line, &scope, &NoopHook, 10_007).unwrap() {
            pulled.extend_from_slice(&chunk);
        }
        assert!(pulled == expected.as_bytes(), "JsonScrubCursor");

        // a prefix that ends before, in, right after and past each kind of marker
        for place in [scrubbed.find(KEY).unwrap(), scrubbed.find(TOKEN).unwrap(), scrubbed.rfind(KEY).unwrap()] {
            let len = scrubbed[place..].find(']').unwrap() + 1;
            for max_chars in [place - 1, place, place + 1, place + len - 1, place + len, place + len + 1, place + 200] {
                for (strip, full) in [(None, plain.clone()), (Some(marker), format!("{marker}{plain}"))] {
                    let got = scope.scrub_text_windowed_prefix(&full, max_chars, strip, false).unwrap();
                    assert!(got == scrubbed[..max_chars], "{max_chars} chars, {strip:?}");
                }
            }
        }
        let whole = scope.scrub_text_windowed_prefix(&plain, usize::MAX, None, true).unwrap();
        assert!(whole == scrubbed.replace('\n', " ").trim());
    }

    /// `text` through each entry point: what it learns, if it is taken, and what the others write.
    fn through_every_entry_point(text: &str) -> Vec<(&'static str, StoreResult<String>)> {
        let scope = Scope::with_rules(&STD_RULES);
        let mut learning = Scope::with_rules(&STD_RULES);
        let discovered = learning.discover_text(text).map(|_| String::new());
        let mut cursor = scope.new_plain_text_escape_cursor(true).unwrap();
        let mut pulled = Vec::new();
        let pulled = loop {
            match cursor.next_chunk(text, &scope, 10_007) {
                Ok(Some(chunk)) => pulled.extend_from_slice(&chunk),
                Ok(None) => break Ok(serde_json::from_slice(&pulled).unwrap()),
                Err(e) => break Err(e),
            }
        };
        vec![
            ("discover_text", discovered),
            ("apply_text", scope.apply_text(text).map(Cow::into_owned)),
            ("PlainTextJsonEscapeCursor", pulled),
            ("scrub_text_windowed_prefix", scope.scrub_text_windowed_prefix(text, usize::MAX, None, false)),
        ]
    }

    #[test]
    fn audit_42_every_scope_entry_point_hides_the_password_after_a_long_token() {
        let secret = ["a7", "b2c"].concat();
        let lines = "some plain words\n".repeat(12_000);
        let mut wrong = Vec::new();
        // the token fits into a window of 64 KiB, but not with all that is around it
        for len in [63_000, 65_521] {
            let (_, token) = key_and_token(1, len / 8 * 8 - 120);
            let token = [&token, "a".repeat(len - token.len()).as_str()].concat();
            assert_eq!(token.len(), len);
            let text = format!("{lines}https://{token}:{secret}@db.internal/app there\n{lines}");
            assert!(text.len() > STREAM_SMALL_STRING_BYTES && !scrub_text_with(&STD_RULES, &text).contains(&secret));
            for (name, result) in through_every_entry_point(&text) {
                match result {
                    Ok(out) if out.contains(&secret) => wrong.push(format!("{name} writes the password after {len} bytes")),
                    Ok(_) => {}
                    Err(e) => wrong.push(format!("{name} refuses a token of {len} bytes: {e}")),
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn audit_42_every_scope_entry_point_takes_a_key_without_an_end_line_in_a_string() {
        const KEY: &str = "[REDACTED:PRIVATE_KEY]";
        // longer than a window, so that the string's end is in another
        let (key, _) = key_and_token(1_600, 40);
        let open = &key[..key.rfind("-----END").unwrap()];
        let lines = "some plain words\n".repeat(12_000);
        let mut wrong = Vec::new();
        for (case, more) in [("nothing", String::new()), ("a long value", format!("client_secret={}", "q7RtZk29".repeat(9_000)))] {
            let text = |note: &str| format!("{lines}{}\n{lines}", serde_json::json!({ "note": note, "n": 1 }));
            let (plain, expected) = (text(&format!("{open}{more}")), text(KEY));
            assert!(plain.len() > STREAM_SMALL_STRING_BYTES);
            for (name, result) in through_every_entry_point(&plain) {
                match result {
                    Ok(out) => assert!(name == "discover_text" || out == expected, "{name}, {case} after the key"),
                    Err(e) => wrong.push(format!("{name} refuses a key with {case} after it: {e}")),
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn nothing_found_borrows() {
        assert!(matches!(
            scrub_text_with(&STD_RULES, "cargo test --locked"),
            Cow::Borrowed(_)
        ));
    }
}
