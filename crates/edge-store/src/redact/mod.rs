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
//! Every string is read whole, but only up to 256 KiB. Of a longer one the head is read, and redacted in the same way as a
//! text that was stored cut; the first 192 KiB of it are written, then a note says how many bytes are missing ([`text`]).
//! Values are collected from the shown part only, and once collected values reach [`MAX_SCOPE_BYTES`], no more are
//! collected while the response is still served. What is not scrubbed is complete at any size: all that the owner reads,
//! and image data.
//!
//! The rules, their markers, bounds and guards, and the false positives they leave alone are ported from magpie's
//! `internal/redact` (`redact.go`, `fieldvalue.go`, `ids.go`, `known.go`, `json.go` and `scrub.go`) at
//! https://github.com/yetone/magpie, commit `c30d3b7b63e818d3b7d9c3eb6fcdada4c7d8c5e0` (MIT License, Copyright (c) 2026
//! yetone). Those for header values, command lines, names that end in `_KEY` or `pass`, values that start with a sign and
//! identifiers named in Chinese, Japanese or Korean follow its commit `5376927f` (`apartvalue.go` and `marked.go` too). They
//! are extended with `Authorization: Bearer|Basic`, open private keys without an `END` line, product-specific
//! [`TokenRule`]s via [`RuleSet::with_extra_token_rules`], cut-tail scrubbing ([`scrub_cut_text_with`]), and an `O(N)`
//! zero-DOM JSON walk driven by [`JsonStreamHook`], which learning, writing and pulling have in common.

pub mod cursor;
pub mod guards;
pub mod json;
mod replace;
pub mod rules;
mod text;

use std::borrow::Cow;
use std::io::Write;

use serde_json::Value;

pub use cursor::{JsonScrubCursor, PlainTextJsonEscapeCursor};
pub use guards::{field_reference, secret_field, secret_name};
pub use json::{
    ArrayElementAction, FieldAction, JsonStreamHook, NoopHook,
    decode_json_string_chunk, is_secret_field_value, json_string_decoded_len,
};
pub use rules::{CutGuard, RuleSet, TokenRule};
pub use text::MAX_TEXT_BYTES;

use cursor::write_line;
use json::{Treat, learn_line, learn_plain, visit};
use rules::{Discovery, Known};
use text::Text;
use crate::{StoreError, StoreResult};

/// Bumped whenever the rules change what they find, so text scrubbed and stored under older rules (the search
/// index) is known to need scrubbing again.
pub const RULES_VERSION: u32 = 21;

/// Cap on learned secret-set bytes inside a [`Scope`]; once reached, no more values are collected.
pub const MAX_SCOPE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum JSON line byte length eligible for lone-surrogate sanitization.
/// Streaming scanners operate on all line sizes in `<= 4 MiB` flat RAM without DOM parsing.
pub const MAX_DOM_JSON_BYTES: usize = 2 * 1024 * 1024;

/// What the whole string value of a field named for a secret becomes.
pub const REDACTED: &str = "[REDACTED]";

/// The shortest value replaced wherever else it occurs in a response. Shorter ones (a three-letter password in a URL)
/// would turn up all over ordinary text; 8 is what the assignment rule asks of a value.
pub const MIN_KNOWN: usize = 8;

fn scrub_text_inner<'s>(rules: &'static RuleSet, s: &'s str, cut: bool) -> Cow<'s, str> {
    let mut known = Known::new(rules);
    let text = Text::new(s).stored_cut(cut);
    let found = text.discover(&mut known);
    text.redacted(&found, &known).map_or(Cow::Borrowed(s), Cow::Owned)
}

/// Finds what is replaced in `s`, and collects values from its shown part only.
fn learn_and_find(s: &str, cut: bool, known: &mut Known) -> Discovery {
    Text::new(s).stored_cut(cut).discover(known)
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
        let spans = learn_and_find(s, false, &mut self.known);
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
        let spans = learn_and_find(s, cut, &mut self.known);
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
                let spans = learn_and_find(s, false, &mut self.known);
                self.spans.push(spans);
            }
            Treat::Secret => {
                // Discover credentials before applying reference heuristics: a vendor token can also look
                // like a snake-case identifier. Keep only references with no recognized credential in them.
                let found = learn_and_find(s, false, &mut self.known);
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

    /// Replaces what was found, in every string given.
    pub fn finish(self) {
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
                    if let Some(out) = Text::new(s).redacted(&found, &known) {
                        *s = out;
                    }
                }
                Target::Json(value, content) => visit(value, content, true, &mut |_, s, treat| {
                    if treat == Treat::Text {
                        let found = spans.next().unwrap_or_default();
                        if let Some(out) = Text::new(s).redacted(&found, &known) {
                            *s = out;
                        }
                    }
                }),
            }
        }
    }

    /// Tracked byte size of the learned cross-session secret set.
    #[inline]
    pub fn known_bytes(&self) -> usize {
        self.known.total_bytes
    }

    /// Pass-1 discovery over plain text (values are collected from the shown part only, up to [`MAX_SCOPE_BYTES`]).
    pub fn discover_text(&mut self, s: &str) {
        learn_plain(s, &mut self.known);
    }

    /// Unified zero-DOM streaming Pass-1 discovery over one raw JSONL line using [`NoopHook`].
    pub fn discover(&mut self, line: &str) {
        self.discover_with_hook(line, &NoopHook);
    }

    /// Unified zero-DOM streaming Pass-1 discovery over one raw JSONL line with a custom
    /// [`JsonStreamHook`] (controlling `content_mode` and field/element skipping).
    pub fn discover_with_hook<H: JsonStreamHook>(
        &mut self,
        line: &str,
        hook: &H,
    ) {
        learn_line(line, hook, &mut self.known);
    }

    /// Pass-2 application of rules + learned secrets to a single plain text string. Of one that is too long to be read
    /// whole, the head and how much is missing.
    pub fn apply_text<'b>(&self, s: &'b str) -> Cow<'b, str> {
        self.apply_maybe_cut_text(s, false)
    }

    /// Pass-2 counterpart of [`Scope::maybe_cut_text`]: the rules and the scope's learned values applied to `s`, and
    /// when `cut`, the start of a credential the cut may have left at its end too.
    pub fn apply_maybe_cut_text<'b>(&self, s: &'b str, cut: bool) -> Cow<'b, str> {
        Text::new(s).stored_cut(cut).scrubbed(&self.known).map_or(Cow::Borrowed(s), Cow::Owned)
    }

    /// Pass-2 application of rules + learned secrets to an in-memory parsed JSON value.
    pub fn apply_value(&self, value: &mut Value) {
        let mut scratch = self.known.scratch();
        let mut per_str = Vec::new();
        visit(value, true, false, &mut |key, s, treat| match treat {
            Treat::Text => {
                per_str.push(Text::new(s).discover(&mut scratch));
            }
            Treat::Secret => {
                let found = Text::new(s).discover(&mut scratch);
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
                if let Some(out) = Text::new(s).redacted(&found, &self.known) {
                    *s = out;
                }
            }
        });
    }

    /// Unified zero-DOM Pass-2 streaming redaction of one raw JSONL line into `out` with a pure
    /// [`JsonStreamHook`], applying secret-field redaction and cross-session echo scrubbing in
    /// strictly `O(N)` time and flat RAM.
    pub fn scrub_line_streaming_with_hook<H: JsonStreamHook, W: Write>(
        &self,
        line: &str,
        hook: &H,
        out: &mut W,
    ) -> StoreResult<()> {
        write_line(line, hook, Some(&self.known), out)
    }

    /// Pass-2 convenience redaction with a pure [`JsonStreamHook`] returning an owned `String`.
    pub fn scrub_line_with_hook<H: JsonStreamHook>(
        &self,
        line: &str,
        hook: &H,
    ) -> StoreResult<String> {
        let mut buf = Vec::with_capacity(line.len().min(MAX_TEXT_BYTES));
        self.scrub_line_streaming_with_hook(line, hook, &mut buf)?;
        String::from_utf8(buf).map_err(|e| StoreError::Io(e.into()))
    }

    /// The first `max_chars` characters of what [`Scope::apply_text`] makes of `full` without the `strip_marker` that it
    /// may start with. The rules read only what starts in them. `one_line` drops blanks at both ends and turns control
    /// chars into spaces.
    pub fn scrub_text_windowed_prefix(
        &self,
        full: &str,
        max_chars: usize,
        strip_marker: Option<&str>,
        one_line: bool,
    ) -> String {
        let text = strip_marker.and_then(|marker| full.strip_prefix(marker)).unwrap_or(full);
        Text::new(text).prefix(&self.known, max_chars, one_line)
    }

    /// Creates a pull-based [`PlainTextJsonEscapeCursor`] (quoted JSON string `"..."`).
    pub fn new_plain_text_escape_cursor(&self, scrub_secrets: bool) -> PlainTextJsonEscapeCursor {
        PlainTextJsonEscapeCursor::new(scrub_secrets)
    }

    /// Creates a pull-based [`JsonScrubCursor`] bound to `hook` and `line`.
    pub fn new_json_scrub_cursor<H: JsonStreamHook>(
        &self,
        line: &str,
        hook: &H,
        scrub_secrets: bool,
    ) -> JsonScrubCursor<H> {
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
    write_line(line, hook, None, out)
}

#[cfg(test)]
mod long_tests;

#[cfg(test)]
mod tests {
    use std::sync::LazyLock;

    use super::long_tests::assert_shown;
    use super::text::LOOK_AHEAD_BYTES;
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
            let object = serde_json::json!({ "api_key": a, "body": inner, "nested": { "token": c, "token_ref": "${TOKEN}" } });
            format!("cfg {object} end\n")
        };
        let [a, b, c] = hidden();
        let (plain, scrubbed) = (fields([&a, &b, &c]), fields([REDACTED; 3]));
        let lines = |n: usize| {
            let mut lines = "some plain words\n".repeat(n / 17 + 1);
            lines.truncate(n - 1);
            lines + "\n"
        };
        let middle = LOOK_AHEAD_BYTES - 4 * 1024 - 2 * plain.len() + 50;
        let (first, second) = if len > 2 * LOOK_AHEAD_BYTES {
            (lines(middle), lines(len - middle - 3 * plain.len()))
        } else {
            (lines(1_000), lines(len - 1_000 - 3 * plain.len()))
        };
        let text = |fields: &str| [fields, &first, fields, &second, fields].concat();
        let (plain, scrubbed) = (text(&plain), text(&scrubbed));
        assert_eq!(plain.len(), len);
        assert_shown(&scrub_text_with(&STD_RULES, &plain), &plain, &scrubbed, "whole");
        (plain, scrubbed)
    }

    #[test]
    fn audit_21_every_scope_entry_point_redacts_fields_on_both_sides_of_256_kib() {
        const LIMIT: usize = MAX_TEXT_BYTES;
        for len in [LIMIT - 1, LIMIT, LIMIT + 1, LIMIT + 70_000] {
            let (text, scrubbed) = text_with_fields(len);
            let mut scope = Scope::with_rules(&STD_RULES);
            scope.discover_text(&text);
            assert!(scope.known.entries().is_empty(), "letters-only field values are not collected ({len} bytes)");

            // Nothing is learned here, so that no echo stands in for a field.
            let scope = Scope::with_rules(&STD_RULES);
            let shown = scope.apply_text(&text).into_owned();
            assert_shown(&shown, &text, &scrubbed, &format!("apply_text of {len} bytes"));
            let prefix = scope.scrub_text_windowed_prefix(&text, usize::MAX, None, false);
            assert!(prefix == shown, "scrub_text_windowed_prefix of {len} bytes");
            let mut cursor = scope.new_plain_text_escape_cursor(true);
            let mut pulled = Vec::new();
            while let Some(chunk) = cursor.next_chunk(&text, &scope, 10_007) {
                pulled.extend_from_slice(&chunk);
            }
            assert!(pulled == serde_json::to_vec(&shown).unwrap(), "PlainTextJsonEscapeCursor of {len} bytes");

            // The text as a string value in a JSON line, and as a line that is no JSON.
            let line = |text: &str| serde_json::json!({ "content": [{ "text": text }] }).to_string();
            let broken = format!("{text}{{");
            let shown_broken = scope.apply_text(&broken).into_owned();
            assert_shown(&shown_broken, &broken, &format!("{scrubbed}{{"), &format!("a line of {len} bytes that is no JSON"));
            for (line, expected) in [(line(&text), line(&shown)), (broken, serde_json::to_string(&shown_broken).unwrap())] {
                let mut learning = Scope::with_rules(&STD_RULES);
                learning.discover(&line);
                assert!(learning.known.entries().is_empty(), "discover of {len} bytes");
                assert!(scope.scrub_line_with_hook(&line, &NoopHook).unwrap() == expected, "scrub of {len} bytes");
                let mut cursor = scope.new_json_scrub_cursor(&line, &NoopHook, true);
                let mut pulled = Vec::new();
                while let Some(chunk) = cursor.next_chunk(&line, &scope, &NoopHook, 10_007) {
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
        for len in [4 * 1024 - 1, 4 * 1024 + 1, MAX_TEXT_BYTES - 1, MAX_TEXT_BYTES + 1] {
            let (text, _) = text_with_fields(len);
            let scrubbed = scope.apply_text(&text).into_owned();
            let first = scrubbed.find(REDACTED).unwrap();
            // before the first field's marker, inside it, right after it, inside the last one and past the end
            let last = scrubbed.rfind(REDACTED).unwrap();
            for max_chars in [first - 3, first, first + 4, first + REDACTED.len(), first + 60, last + 4, usize::MAX] {
                for one_line in [false, true] {
                    let line: String = scrubbed.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
                    let whole = if one_line { line.trim() } else { &scrubbed };
                    let cut = &whole[..rules::floor_char_boundary(whole, max_chars)];
                    let expected = if one_line { cut.trim_end() } else { cut };
                    for (strip, full) in [(None, text.clone()), (Some(marker), format!("{marker}{text}"))] {
                        let got = scope.scrub_text_windowed_prefix(&full, max_chars, strip, one_line);
                        assert!(got == expected, "{len} bytes, {max_chars} chars, {strip:?}, one line: {one_line}");
                    }
                }
            }
            // a marker that is not stripped, or not there, is text
            let marked = format!("{marker}{text}");
            let kept = scope.scrub_text_windowed_prefix(&marked, usize::MAX, None, false);
            assert!(kept.starts_with(marker) && kept == scope.apply_text(&marked), "{len} bytes with the marker");
            let without = scope.scrub_text_windowed_prefix(&text, 40, Some(marker), false);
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
        for len in [3_000, 9_000, MAX_TEXT_BYTES + 9_000] {
            let (plain, whole) = (text(&phrase, &word, len), text(REDACTED, REDACTED, len));
            assert_eq!(plain.len() > MAX_TEXT_BYTES, len > MAX_TEXT_BYTES);
            let scrubbed = scope.apply_text(&plain).into_owned();
            assert_shown(&scrubbed, &plain, &whole, "apply_text");
            let line: String = scrubbed.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
            for (one_line, whole) in [(false, scrubbed.as_str()), (true, line.trim())] {
                for max_chars in (0..150).chain([len / 11, usize::MAX]) {
                    let expected: String = whole.chars().take(max_chars).collect();
                    for (strip, full) in [(None, plain.clone()), (Some(marker), format!("{marker}{plain}"))] {
                        let got = scope.scrub_text_windowed_prefix(&full, max_chars, strip, one_line);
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
            assert_eq!(scope.scrub_text_windowed_prefix(&full, usize::MAX, Some(marker), false), expected);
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
        let plain = text(&key, &token);
        assert!(plain.len() > MAX_TEXT_BYTES);

        let scope = Scope::with_rules(&STD_RULES);
        let scrubbed = scope.apply_text(&plain).into_owned();
        assert_shown(&scrubbed, &plain, &text(KEY, TOKEN), "apply_text");
        assert!(scrub_text_with(&STD_RULES, &plain) == scrubbed);
        let mut cursor = scope.new_plain_text_escape_cursor(true);
        let mut pulled = Vec::new();
        while let Some(chunk) = cursor.next_chunk(&plain, &scope, 10_007) {
            pulled.extend_from_slice(&chunk);
        }
        assert!(pulled == serde_json::to_vec(&scrubbed).unwrap(), "PlainTextJsonEscapeCursor");

        let line = |text: &str| serde_json::json!({ "content": [{ "text": text }] }).to_string();
        let (line, expected) = (line(&plain), line(&scrubbed));
        assert!(scope.scrub_line_with_hook(&line, &NoopHook).unwrap() == expected, "scrub_line_with_hook");
        let mut cursor = scope.new_json_scrub_cursor(&line, &NoopHook, true);
        let mut pulled = Vec::new();
        while let Some(chunk) = cursor.next_chunk(&line, &scope, &NoopHook, 10_007) {
            pulled.extend_from_slice(&chunk);
        }
        assert!(pulled == expected.as_bytes(), "JsonScrubCursor");

        // a prefix that ends before, in, right after and past each kind of marker
        for place in [scrubbed.find(KEY).unwrap(), scrubbed.find(TOKEN).unwrap()] {
            let len = scrubbed[place..].find(']').unwrap() + 1;
            for max_chars in [place - 1, place, place + 1, place + len - 1, place + len, place + len + 1] {
                for (strip, full) in [(None, plain.clone()), (Some(marker), format!("{marker}{plain}"))] {
                    let got = scope.scrub_text_windowed_prefix(&full, max_chars, strip, false);
                    assert!(got == scrubbed[..max_chars], "{max_chars} chars, {strip:?}");
                }
            }
        }
        let whole = scope.scrub_text_windowed_prefix(&plain, usize::MAX, None, true);
        assert!(whole == scrubbed.replace('\n', " ").trim());
    }

    /// `text` through each entry point: what it learns, if it is taken, and what the others write.
    fn through_every_entry_point(text: &str) -> Vec<(&'static str, StoreResult<String>)> {
        let scope = Scope::with_rules(&STD_RULES);
        let mut learning = Scope::with_rules(&STD_RULES);
        learning.discover_text(text);
        let mut cursor = scope.new_plain_text_escape_cursor(true);
        let mut pulled = Vec::new();
        while let Some(chunk) = cursor.next_chunk(text, &scope, 10_007) {
            pulled.extend_from_slice(&chunk);
        }
        let pulled: String = serde_json::from_slice(&pulled).unwrap();
        vec![
            ("discover_text", Ok(String::new())),
            ("apply_text", Ok(scope.apply_text(text).into_owned())),
            ("PlainTextJsonEscapeCursor", Ok(pulled)),
            ("scrub_text_windowed_prefix", Ok(scope.scrub_text_windowed_prefix(text, usize::MAX, None, false))),
        ]
    }

    #[test]
    fn audit_42_every_scope_entry_point_hides_the_password_after_a_long_token() {
        let secret = ["a7", "b2c"].concat();
        let lines = "some plain words\n".repeat(9_000);
        let mut wrong = Vec::new();
        // the token starts in what is shown of the text, and the password comes after that
        for len in [63_000, 65_521] {
            let (_, token) = key_and_token(1, len / 8 * 8 - 120);
            let token = [&token, "a".repeat(len - token.len()).as_str()].concat();
            assert_eq!(token.len(), len);
            let text = format!("{lines}https://{token}:{secret}@db.internal/app there\n{lines}");
            assert!(text.len() > MAX_TEXT_BYTES);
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
        // more lines than are read after what is shown, so that the string's end is not known
        let (key, _) = key_and_token(1_600, 40);
        let open = &key[..key.rfind("-----END").unwrap()];
        let lines = "some plain words\n".repeat(10_000);
        for (case, more) in [("nothing", String::new()), ("a long value", format!("client_secret={}", "q7RtZk29".repeat(9_000)))] {
            let text = |note: &str| format!("{lines}{}\n{lines}", serde_json::json!({ "note": note, "n": 1 }));
            let plain = text(&format!("{open}{more}"));
            assert!(plain.len() > MAX_TEXT_BYTES);
            let body = open.lines().nth(1).unwrap();
            for (name, result) in through_every_entry_point(&plain) {
                let out = result.unwrap();
                assert!(!out.contains(body), "{name} writes lines of a key with {case} after it");
                if name != "discover_text" {
                    assert!(out.starts_with(&format!("{lines}{{\"note\":\"{KEY}")), "{name}, {case} after the key");
                }
            }
        }
    }

    #[test]
    fn json_strings_and_escaped_breaks_at_depth_0_to_3() {
        let pw = ["correct", "horse"].concat();
        let pw_cred = ["c0rrect", "horse"].concat();
        let tok = ["gh", "p_", "0123456789abcdef0123456789abcdef"].concat();
        let wrap = |text: &str, depth: usize| {
            (0..depth).fold(text.to_owned(), |t, _| serde_json::json!({ "note": t, "n": 1 }).to_string())
        };
        let pw_json = |v: &str| serde_json::json!({ "password": v }).to_string();
        let tok_json = |v: &str| format!("\"ok\\n{v}\"");
        let stdout_json = |v: &str| serde_json::json!({ "stdout": format!("ok\n{v}") }).to_string();

        for depth in 0..=3 {
            // 1. {"password":"correcthorse"} (field only), {"password":"c0rrecthorse"} (field + echoes),
            //    and "ok\nghp_…" as bare text, tool stdout, read file, and arguments
            for (plain, expected, secret, echo_repl) in [
                (wrap(&pw_json(&pw), depth), wrap(&pw_json(REDACTED), depth), pw.as_str(), pw.as_str()),
                (wrap(&pw_json(&pw_cred), depth), wrap(&pw_json(REDACTED), depth), pw_cred.as_str(), "[REDACTED:SECRET]"),
                (wrap(&tok_json(&tok), depth), wrap(&tok_json("[REDACTED:API_KEY]"), depth), tok.as_str(), "[REDACTED:API_KEY]"),
                (wrap(&stdout_json(&tok), depth), wrap(&stdout_json("[REDACTED:API_KEY]"), depth), tok.as_str(), "[REDACTED:API_KEY]"),
            ] {
                assert_eq!(scrub_text_with(&STD_RULES, &plain), expected, "bare depth {depth}");
                let echo_line = serde_json::json!({ "echo": format!("seen {secret} later") }).to_string();
                let echo_expected = serde_json::json!({ "echo": format!("seen {echo_repl} later") }).to_string();
                let places = [
                    // tool stdout
                    serde_json::json!({ "type": "message", "message": { "role": "toolResult", "toolName": "bash", "content": [{ "type": "text", "text": plain }] } }).to_string(),
                    // file that was read
                    serde_json::json!({ "type": "message", "message": { "role": "toolResult", "toolName": "read", "content": [{ "type": "text", "text": plain }] } }).to_string(),
                    // tool arguments
                    serde_json::json!({ "type": "message", "message": { "role": "assistant", "content": [{ "type": "toolCall", "id": "c1", "name": "write", "arguments": { "content": plain } }] } }).to_string(),
                ];
                let expected_places = [
                    serde_json::json!({ "type": "message", "message": { "role": "toolResult", "toolName": "bash", "content": [{ "type": "text", "text": expected }] } }).to_string(),
                    serde_json::json!({ "type": "message", "message": { "role": "toolResult", "toolName": "read", "content": [{ "type": "text", "text": expected }] } }).to_string(),
                    serde_json::json!({ "type": "message", "message": { "role": "assistant", "content": [{ "type": "toolCall", "id": "c1", "name": "write", "arguments": { "content": expected } }] } }).to_string(),
                ];
                for (line, exp_line) in places.into_iter().zip(expected_places) {
                    let mut scope = Scope::with_rules(&STD_RULES);
                    scope.discover(&line);
                    scope.discover(&echo_line);
                    assert_eq!(scope.scrub_line_with_hook(&line, &NoopHook).unwrap(), exp_line, "line depth {depth}");
                    assert_eq!(scope.scrub_line_with_hook(&echo_line, &NoopHook).unwrap(), echo_expected, "echo depth {depth}");
                }
            }

            // 2. Images and references ($TOKEN, process.env.X, a path) stay intact at depth 0 to 3
            let kept_cases = [
                r#"{"password":"$TOKEN","api_key":"process.env.API_KEY","secret":"/etc/ssl/private/app.key","db_pass":"${DB_PASS}"}"#,
                r#"{"token":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==","url":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="}"#,
                r#"{"note":"ok\ndata:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="}"#,
            ];
            for kept in kept_cases {
                let text = wrap(kept, depth);
                assert_eq!(scrub_text_with(&STD_RULES, &text), text, "kept depth {depth}: {kept}");
            }
        }
    }

    #[test]
    fn collected_values_stop_at_shown_head_and_cap_without_503() {
        // 1. A value named only in the unshown tail of a > 256 KiB string is not collected.
        let tail_secret = ["Tail", "Only", "Sec998877"].concat();
        let long = format!("{}client_secret={tail_secret}\n", "some plain words\n".repeat(16_500));
        assert!(long.len() > MAX_TEXT_BYTES);
        let mut scope = Scope::with_rules(&STD_RULES);
        scope.discover_text(&long);
        assert_eq!(scope.apply_text(&format!("echo {tail_secret}")), format!("echo {tail_secret}"));

        // 2. Reaching MAX_SCOPE_BYTES stops collecting new values and serves the response without error.
        let mut scope = Scope::with_rules(&STD_RULES);
        let first_secret = format!("sk-proj-00000000{}", "A".repeat(48));
        scope.discover_text(&first_secret);
        let pad = "B".repeat(48);
        for i in 1..30_000u32 {
            scope.discover_text(&format!("sk-proj-{i:08}{pad}"));
        }
        assert!(scope.known_bytes() <= MAX_SCOPE_BYTES);
        // Earlier collected value still echoes, and rule-matched credentials are still redacted.
        let later_secret = format!("sk-proj-99999999{pad}");
        let probe = format!("first={first_secret} later={later_secret}");
        let out = scope.apply_text(&probe);
        assert_eq!(out, "first=[REDACTED:API_KEY] later=[REDACTED:API_KEY]");
    }

    #[test]
    fn ternary_expressions_are_not_quoted_fields() {
        let kept = [
            r#"{row.clearAuthToken ? "Keep token" : "Clear token"}"#,
            r#"type={login.prompt.spec.type === "secret" ? "password" : "text"}"#,
            r#"const mode: AuthMode = authMode ?? (password !== undefined ? "password" : "none");"#,
            "cond ?\n\t\"Keep token\" : \"Clear token\"",
            r#"{"code":"cond ?\n\"Keep token\" : \"Clear token\""}"#,
        ];
        for line in kept {
            assert_eq!(scrub_text_with(&STD_RULES, line), line, "ternary should stay: {line}");
        }
        let obj = r#"{"a?":1,"password":"correcthorse"}"#;
        assert_eq!(
            scrub_text_with(&STD_RULES, obj),
            r#"{"a?":1,"password":"[REDACTED]"}"#,
        );
    }

    #[test]
    fn netrc_kubeconfig_and_docker_config_auth() {
        let tool_line = |text: &str| {
            serde_json::json!({
                "type": "message",
                "message": {
                    "role": "toolResult",
                    "toolName": "read",
                    "content": [{ "type": "text", "text": text }]
                }
            })
            .to_string()
        };
        let scrub_tool = |text: &str| {
            let line = tool_line(text);
            let mut scope = Scope::with_rules(&STD_RULES);
            scope.discover(&line);
            scope.scrub_line_with_hook(&line, &NoopHook).unwrap()
        };

        // 1. .netrc: one-line and multi-line entries, plain text and tool output
        let pw1 = ["correct", "horse1"].concat();
        let pw2 = ["battery", "staple2"].concat();
        for (plain, expected) in [
            (
                format!("machine api.github.com login alice password {pw1}"),
                "machine api.github.com login alice password [REDACTED:PASSWORD]".to_owned(),
            ),
            (
                format!("machine api.github.com\n  login alice\n  password {pw1}\n"),
                "machine api.github.com\n  login alice\n  password [REDACTED:PASSWORD]\n".to_owned(),
            ),
            (
                format!("default login alice password {pw1}"),
                "default login alice password [REDACTED:PASSWORD]".to_owned(),
            ),
            (
                format!("default\n  login alice\n  password {pw1}\n"),
                "default\n  login alice\n  password [REDACTED:PASSWORD]\n".to_owned(),
            ),
            (
                format!("machine api.github.com\n  login alice password {pw1}\n"),
                "machine api.github.com\n  login alice password [REDACTED:PASSWORD]\n".to_owned(),
            ),
            (
                format!("machine api.github.com login alice\n  password {pw1}\n"),
                "machine api.github.com login alice\n  password [REDACTED:PASSWORD]\n".to_owned(),
            ),
            (
                format!(
                    "machine a.example.com\n  login u1\n  account acct\n  password {pw1}\nmachine b.example.com\n  login u2\n  password {pw2}\n"
                ),
                "machine a.example.com\n  login u1\n  account acct\n  password [REDACTED:PASSWORD]\nmachine b.example.com\n  login u2\n  password [REDACTED:PASSWORD]\n"
                    .to_owned(),
            ),
        ] {
            assert_eq!(scrub_text_with(&STD_RULES, &plain), expected, "netrc plain: {plain}");
            assert_eq!(scrub_tool(&plain), tool_line(&expected), "netrc tool: {plain}");
        }
        for kept in [
            "the password is wrong",
            "password must have 8 characters",
            "default password is wrong",
            "default password must have 8 characters",
            "login bob password reset",
            "default password policy",
            "CREATE TABLE users (\n  login text,\n  password text,\n);",
            "type Creds struct {\n\tlogin string\n\tpassword string\n}",
            "machine example.com\n\nthe password is wrong",
            "machine example.com login alice password $NETRC_PASS",
        ] {
            assert_eq!(scrub_text_with(&STD_RULES, kept), kept, "netrc kept plain: {kept}");
            assert_eq!(scrub_tool(kept), tool_line(kept), "netrc kept tool: {kept}");
        }

        // 2. kubeconfig: client-key-data is redacted; client-certificate-data and certificate-authority-data stay
        let cert_b64 = "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCg==";
        let key_b64 = "LS0tLS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLQo=";
        let kube_yaml = format!(
            "clusters:\n- cluster:\n    certificate-authority-data: {cert_b64}\nusers:\n- user:\n    client-certificate-data: {cert_b64}\n    client-key-data: {key_b64}\n"
        );
        let kube_yaml_exp = format!(
            "clusters:\n- cluster:\n    certificate-authority-data: {cert_b64}\nusers:\n- user:\n    client-certificate-data: {cert_b64}\n    client-key-data: [REDACTED:SECRET]\n"
        );
        assert_eq!(scrub_text_with(&STD_RULES, &kube_yaml), kube_yaml_exp);
        assert_eq!(scrub_tool(&kube_yaml), tool_line(&kube_yaml_exp));
        let kube_json = format!(
            r#"{{"certificate-authority-data":"{cert_b64}","client-certificate-data":"{cert_b64}","client-key-data":"{key_b64}"}}"#
        );
        let kube_json_exp = format!(
            r#"{{"certificate-authority-data":"{cert_b64}","client-certificate-data":"{cert_b64}","client-key-data":"[REDACTED]"}}"#
        );
        assert_eq!(scrub_text_with(&STD_RULES, &kube_json), kube_json_exp);
        assert_eq!(scrub_tool(&kube_json), tool_line(&kube_json_exp));
        let kube_path = "client-key: /etc/kubernetes/pki/apiserver-kubelet-client.key";
        assert_eq!(scrub_text_with(&STD_RULES, kube_path), kube_path);

        // 3. Docker config.json: quoted JSON "auth": "<base64>" is redacted; ordinary values and unquoted auth stay
        let docker_b64 = "YWxpY2U6c2VjcmV0cGFzcw=="; // alice:secretpass
        let docker_cfg = format!(
            r#"{{"auths":{{"https://index.docker.io/v1/":{{"auth":"{docker_b64}"}}}}}}"#
        );
        let docker_cfg_exp =
            r#"{"auths":{"https://index.docker.io/v1/":{"auth":"[REDACTED]"}}}"#;
        assert_eq!(scrub_text_with(&STD_RULES, &docker_cfg), docker_cfg_exp);
        assert_eq!(scrub_tool(&docker_cfg), tool_line(docker_cfg_exp));
        let mut scope = Scope::with_rules(&STD_RULES);
        scope.discover(&docker_cfg);
        assert_eq!(
            scope.scrub_line_with_hook(&docker_cfg, &NoopHook).unwrap(),
            docker_cfg_exp,
            "top-level JSON Docker config"
        );
        for kept in [
            r#"{"auth": "none"}"#,
            r#"{"auth": "oauth"}"#,
            r#"{"auth": "jwt"}"#,
            "auth: jwt",
            &format!("auth: {docker_b64}"),
            &format!("auth={docker_b64}"),
        ] {
            assert_eq!(scrub_text_with(&STD_RULES, kept), kept, "docker kept plain: {kept}");
            assert_eq!(scrub_tool(kept), tool_line(kept), "docker kept tool: {kept}");
            let mut sc = Scope::with_rules(&STD_RULES);
            sc.discover(kept);
            if kept.starts_with('{') {
                assert_eq!(
                    serde_json::from_str::<Value>(&sc.scrub_line_with_hook(kept, &NoopHook).unwrap()).unwrap(),
                    serde_json::from_str::<Value>(kept).unwrap(),
                    "docker kept top-level JSON: {kept}"
                );
            }
        }
    }

    #[test]
    fn secret_fields_collect_only_credential_shaped_values() {
        // 1. Python and JavaScript code with `"password": "password",`, `"required"`, `"CharField"`:
        //    hidden inside the field and nowhere else.
        for word in ["password", "required", "CharField"] {
            let py = format!(
                "def test_wrong_password():\n    payload = {{\n        \"password\": \"{word}\",\n    }}\n    # {word} in a sentence after it\n"
            );
            let py_exp = format!(
                "def test_wrong_password():\n    payload = {{\n        \"password\": \"{REDACTED}\",\n    }}\n    # {word} in a sentence after it\n"
            );
            assert_eq!(scrub_text_with(&STD_RULES, &py), py_exp, "python {word}");

            let js = format!(
                "function testWrongPassword() {{\n  const payload = {{\n    \"password\": \"{word}\",\n  }};\n  // {word} in a sentence after it\n}}\n"
            );
            let js_exp = format!(
                "function testWrongPassword() {{\n  const payload = {{\n    \"password\": \"{REDACTED}\",\n  }};\n  // {word} in a sentence after it\n}}\n"
            );
            assert_eq!(scrub_text_with(&STD_RULES, &js), js_exp, "js {word}");
        }

        // 2. Real JSON line `{"password":"required"}`: hidden in its field, repeat in another line stays.
        let line1 = r#"{"password":"required"}"#;
        let line2 = r#"{"note":"a required field stays required"}"#;
        let mut scope = Scope::with_rules(&STD_RULES);
        scope.discover(line1);
        scope.discover(line2);
        assert_eq!(
            scope.scrub_line_with_hook(line1, &NoopHook).unwrap(),
            r#"{"password":"[REDACTED]"}"#
        );
        assert_eq!(scope.scrub_line_with_hook(line2, &NoopHook).unwrap(), line2);

        // 3. Letters-only `"password": "correcthorse"` is hidden in its field; its repeat elsewhere stays.
        let plain_word = ["correct", "horse"].concat();
        let text_letters = format!(
            "{{\"password\": \"{plain_word}\"}}\nmentioned {plain_word} later"
        );
        assert_eq!(
            scrub_text_with(&STD_RULES, &text_letters),
            format!("{{\"password\": \"{REDACTED}\"}}\nmentioned {plain_word} later")
        );
        let json_letters = format!(r#"{{"password":"{plain_word}","note":"repeat {plain_word}"}}"#);
        let mut sc_letters = Scope::with_rules(&STD_RULES);
        sc_letters.discover(&json_letters);
        assert_eq!(
            sc_letters.scrub_line_with_hook(&json_letters, &NoopHook).unwrap(),
            format!(r#"{{"password":"{REDACTED}","note":"repeat {plain_word}"}}"#)
        );

        // 4. Letters + digits `"password": "c0rrecthorse"` is hidden in its field AND everywhere else.
        let cred_word = ["c0rrect", "horse"].concat();
        let text_cred = format!(
            "{{\"password\": \"{cred_word}\"}}\nmentioned {cred_word} later"
        );
        assert_eq!(
            scrub_text_with(&STD_RULES, &text_cred),
            format!("{{\"password\": \"{REDACTED}\"}}\nmentioned [REDACTED:SECRET] later")
        );
        let json_cred = format!(r#"{{"password":"{cred_word}","note":"repeat {cred_word}"}}"#);
        let mut sc_cred = Scope::with_rules(&STD_RULES);
        sc_cred.discover(&json_cred);
        assert_eq!(
            sc_cred.scrub_line_with_hook(&json_cred, &NoopHook).unwrap(),
            format!(r#"{{"password":"{REDACTED}","note":"repeat [REDACTED:SECRET]"}}"#)
        );

        // 5. Non-field rules (e.g. .netrc, URL, prefix) still collect and scrub echoes as before.
        let netrc_pw = ["correct", "horse"].concat();
        let netrc = format!("machine api.example.com login alice password {netrc_pw}\necho {netrc_pw}");
        assert_eq!(
            scrub_text_with(&STD_RULES, &netrc),
            "machine api.example.com login alice password [REDACTED:PASSWORD]\necho [REDACTED:PASSWORD]"
        );
    }

    #[test]
    fn nothing_found_borrows() {
        assert!(matches!(
            scrub_text_with(&STD_RULES, "cargo test --locked"),
            Cow::Borrowed(_)
        ));
    }
}
