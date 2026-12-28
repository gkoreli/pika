//! Unified JSON traversal and zero-DOM streaming scanner (`RFC-007`).

use std::borrow::Cow;
use std::io::Write;
use std::sync::LazyLock;

use serde_json::{Map, Value};

pub use super::guards::{field_reference, secret_field};

use super::guards::{contextual_identifier, data_url, judged_by_value, secret_name};
use super::rules::{End, Known, RuleSet, discover, find, floor_char_boundary, is_marker};
use super::text::{MAX_TEXT_BYTES, Text};
use crate::{StoreError, StoreResult};

// ---- In-memory Value helpers (for Scope::content / Scope::strings / Scope::apply_value) ----------------------

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Treat {
    Text,
    Secret,
    Keep,
}

/// Calls `f` with content names and values in their original order. Names are rebuilt only after their values
/// have been classified and their saved discoveries consumed, so sorting renamed keys cannot reorder discovery.
pub(super) fn visit(
    value: &mut Value,
    content: bool,
    replace_names: bool,
    f: &mut impl FnMut(&str, &mut String, Treat),
) {
    visit_in(value, "", false, content, replace_names, f)
}

fn visit_in(
    value: &mut Value,
    key: &str,
    image: bool,
    content: bool,
    replace_names: bool,
    f: &mut impl FnMut(&str, &mut String, Treat),
) {
    match value {
        Value::String(s) => {
            let treat = if data_url(s)
                || image && key == "data"
                || is_marker(s)
                || content && contextual_identifier(key, s)
            {
                Treat::Keep
            } else if content && secret_field(key, s) {
                Treat::Secret
            } else {
                Treat::Text
            };
            f(key, s, treat)
        }
        Value::Array(items) => items
            .iter_mut()
            .for_each(|item| visit_in(item, key, image, content, replace_names, f)),
        Value::Object(map) => {
            let image = image_object(map);
            if content && replace_names {
                let entries: Vec<(String, Value)> = std::mem::take(map)
                    .into_iter()
                    .map(|(key, mut item)| {
                        let mut name = key.clone();
                        f("", &mut name, Treat::Text);
                        visit_in(&mut item, &key, image, content, replace_names, f);
                        (name, item)
                    })
                    .collect();
                *map = entries.into_iter().collect();
            } else {
                for (k, item) in map.iter_mut() {
                    if content {
                        f("", &mut k.clone(), Treat::Text);
                    }
                    visit_in(item, k, image, content, replace_names, f);
                }
            }
        }
        _ => {}
    }
}

/// An image block: pi's `{"type":"image","data":…,"mimeType":"image/png"}`, a provider's base64 `source`.
fn image_object(map: &Map<String, Value>) -> bool {
    map.get("type").and_then(Value::as_str) == Some("image")
        || ["mimeType", "mime_type", "media_type"]
            .iter()
            .any(|k| {
                map.get(*k)
                    .and_then(Value::as_str)
                    .is_some_and(|t| t.starts_with("image/"))
            })
}

// ---- JSON token scanning helpers (used by Walk and streaming helpers) ---------------------------------------

/// The end of a quoted token, or of a balanced object/array, even if its contents are not valid JSON.
pub fn json_end(s: &str, start: usize) -> usize {
    let b = s.as_bytes();
    if b[start] == b'"' {
        return closing_quote(s, start + 1).map_or(b.len(), |quote| quote + 1);
    }
    let mut nesting = 1;
    let mut i = start + 1;
    while i < b.len() {
        match b[i] {
            b'"' => {
                i = json_end(s, i);
                continue;
            }
            b'{' | b'[' => nesting += 1,
            b'}' | b']' => {
                nesting -= 1;
                if nesting == 0 {
                    return i + 1;
                }
            }
            _ => {}
        }
        i += 1;
    }
    b.len()
}

/// Where the quoted token ends whose content goes on at `at`, before its closing quote.
fn closing_quote(s: &str, mut at: usize) -> Option<usize> {
    loop {
        match s.as_bytes().get(at)? {
            b'\\' => at += 2,
            b'"' => return Some(at),
            _ => at += 1,
        }
    }
}

pub fn json_blanks(s: &str, at: &mut usize) {
    while s.as_bytes().get(*at).is_some_and(u8::is_ascii_whitespace) {
        *at += 1;
    }
}

// ---- Streaming JSON String Codec ----------------------------------------------------------------------------

fn parse_u16_hex(bytes: &[u8]) -> Option<u16> {
    std::str::from_utf8(bytes)
        .ok()
        .and_then(|h| u16::from_str_radix(h, 16).ok())
}

fn decode_surrogate_char(raw_inner: &[u8], pos: &mut usize, code: u16) -> char {
    if (0xD800..=0xDBFF).contains(&code)
        && *pos + 6 <= raw_inner.len()
        && raw_inner[*pos] == b'\\'
        && raw_inner[*pos + 1] == b'u'
        && let Some(low) = parse_u16_hex(&raw_inner[*pos + 2..*pos + 6])
        && (0xDC00..=0xDFFF).contains(&low)
    {
        *pos += 6;
        let combined = 0x10000 + ((u32::from(code) - 0xD800) << 10) + (u32::from(low) - 0xDC00);
        char::from_u32(combined).unwrap_or('\u{FFFD}')
    } else {
        char::from_u32(u32::from(code)).unwrap_or('\u{FFFD}')
    }
}

pub(super) fn has_lone_surrogate(raw_inner: &[u8]) -> bool {
    let mut i = 0usize;
    while i < raw_inner.len() {
        if raw_inner[i] != b'\\' {
            i += 1;
            continue;
        }
        if raw_inner.get(i + 1) == Some(&b'u')
            && i + 6 <= raw_inner.len()
            && let Some(code) = parse_u16_hex(&raw_inner[i + 2..i + 6])
        {
            if (0xD800..=0xDBFF).contains(&code) {
                if i + 12 <= raw_inner.len()
                    && raw_inner[i + 6] == b'\\'
                    && raw_inner[i + 7] == b'u'
                    && parse_u16_hex(&raw_inner[i + 8..i + 12])
                        .is_some_and(|low| (0xDC00..=0xDFFF).contains(&low))
                {
                    i += 12;
                    continue;
                }
                return true;
            }
            if (0xDC00..=0xDFFF).contains(&code) {
                return true;
            }
            i += 6;
            continue;
        }
        i = (i + 2).min(raw_inner.len());
    }
    false
}

/// Decodes JSON string escapes from `raw_inner[*pos..]` (the bytes inside `"..."`) into `out`
/// until `out.len() >= target_len` or `*pos == raw_inner.len()`, stopping on a clean escape /
/// UTF-8 scalar boundary with zero extra heap allocation.
pub fn decode_json_string_chunk(
    raw_inner: &[u8],
    pos: &mut usize,
    out: &mut String,
    target_len: usize,
) {
    let len = raw_inner.len();
    while *pos < len && out.len() < target_len {
        let start = *pos;
        let mut scan = start;
        let scan_limit = len.min(start.saturating_add(target_len.saturating_sub(out.len())));
        while scan < scan_limit && raw_inner[scan] != b'\\' {
            scan += 1;
        }
        if scan > start {
            let mut end = scan;
            while end > start && (raw_inner[end - 1] & 0xC0) == 0x80 && end < len {
                end -= 1;
            }
            if end > start && end < len && (raw_inner[end] & 0xC0) == 0x80 {
                end -= 1;
            }
            if end > start {
                match std::str::from_utf8(&raw_inner[start..end]) {
                    Ok(s) => out.push_str(s),
                    Err(_) => out.push_str(&String::from_utf8_lossy(&raw_inner[start..end])),
                }
                *pos = end;
                continue;
            }
            // the four bytes may end in the next character
            let rest = raw_inner[start..len.min(start + 4)].utf8_chunks().next();
            if let Some(ch) = rest.and_then(|rest| rest.valid().chars().next())
            {
                out.push(ch);
                *pos = start + ch.len_utf8();
                continue;
            }
            out.push('\u{FFFD}');
            *pos += 1;
            continue;
        }

        if *pos + 1 >= len {
            *pos = len;
            break;
        }
        let esc = raw_inner[*pos + 1];
        if esc == b'u' && *pos + 6 <= len {
            if let Some(code) = parse_u16_hex(&raw_inner[*pos + 2..*pos + 6]) {
                *pos += 6;
                out.push(decode_surrogate_char(raw_inner, pos, code));
            } else {
                out.push('\u{FFFD}');
                *pos += 2;
            }
        } else {
            let ch = match esc {
                b'"' => '"',
                b'\\' => '\\',
                b'/' => '/',
                b'b' => '\u{0008}',
                b'f' => '\u{000C}',
                b'n' => '\n',
                b'r' => '\r',
                b't' => '\t',
                other => other as char,
            };
            out.push(ch);
            *pos += 2;
        }
    }
}

/// Counts the exact decoded UTF-8 byte length of a JSON string (inside quotes) in `O(1)` RAM.
pub fn json_string_decoded_len(raw_inner: &[u8]) -> usize {
    let (mut pos, len, mut total) = (0usize, raw_inner.len(), 0usize);
    while pos < len {
        let start = pos;
        while pos < len && raw_inner[pos] != b'\\' {
            pos += 1;
        }
        total += pos - start;
        if pos + 1 >= len {
            break;
        }
        if raw_inner[pos + 1] == b'u' && pos + 6 <= len {
            let code = parse_u16_hex(&raw_inner[pos + 2..pos + 6]);
            pos += 6;
            total += match code {
                Some(c) => decode_surrogate_char(raw_inner, &mut pos, c).len_utf8(),
                None => 3,
            };
        } else {
            total += 1;
            pos += 2;
        }
    }
    total
}

const MAX_STACK: usize = 1024;
const MAX_IMAGE_OBJS: usize = 65_536;
const SMALL_KEY_LIMIT: usize = 4096;

static STANDARD_RULES: LazyLock<RuleSet> = LazyLock::new(RuleSet::standard);

/// Returns `true` when `key`/`val` would be redacted as a secret-named JSON field value,
/// matching the Pass-2 secret-field predicate (secret field name, excluding non-redacting references).
pub fn is_secret_field_value(key: &str, val: &str) -> bool {
    is_secret_field_value_with(&STANDARD_RULES, key, val)
}

/// Like [`is_secret_field_value`], using a caller-supplied [`RuleSet`].
pub fn is_secret_field_value_with(rules: &'static RuleSet, key: &str, val: &str) -> bool {
    if !secret_field(key, val) {
        return false;
    }
    if !field_reference(val) {
        return true;
    }
    let mut scratch = Known::new(rules);
    find(val, &mut scratch).redacts()
}

#[inline]
pub(super) fn write_bytes(out: &mut impl Write, bytes: &[u8]) -> StoreResult<()> {
    out.write_all(bytes)
        .map_err(|e| StoreError::Io(e.into()))
}

/// Writes `s` as a quoted, RFC 8259 JSON-escaped string (`"..."`) into `out`.
pub fn write_json_quoted(s: &str, out: &mut impl Write) -> StoreResult<()> {
    write_bytes(out, b"\"")?;
    write_json_escaped(s, out)?;
    write_bytes(out, b"\"")
}

pub(super) fn write_json_escaped(s: &str, out: &mut impl Write) -> StoreResult<()> {
    let bytes = s.as_bytes();
    let mut last = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: Option<&[u8]> = match b {
            b'"' => Some(b"\\\""),
            b'\\' => Some(b"\\\\"),
            0x08 => Some(b"\\b"),
            0x0C => Some(b"\\f"),
            b'\n' => Some(b"\\n"),
            b'\r' => Some(b"\\r"),
            b'\t' => Some(b"\\t"),
            0x00..=0x1F => None,
            _ => continue,
        };
        if i > last {
            write_bytes(out, &bytes[last..i])?;
        }
        if let Some(e) = esc {
            write_bytes(out, e)?;
        } else {
            write_bytes(out, format!("\\u{b:04x}").as_bytes())?;
        }
        last = i + 1;
    }
    if last < bytes.len() {
        write_bytes(out, &bytes[last..])?;
    }
    Ok(())
}

/// Exact serialized JSON byte length of `s` as a quoted string (`"..."`), matching
/// [`write_json_quoted`] and `serde_json::to_string(s).len()`.
pub fn escaped_json_len(s: &str) -> usize {
    let mut len = 2usize;
    for &b in s.as_bytes() {
        len += match b {
            b'"' | b'\\' | 0x08 | 0x0C | b'\n' | b'\r' | b'\t' => 2,
            0x00..=0x1F => 6,
            _ => 1,
        };
    }
    len
}

// ---- Pure, zero-Write JsonStreamHook trait ------------------------------------------------------------------

/// Action returned by [`JsonStreamHook::on_field`] for each JSON object field.
pub enum FieldAction<S> {
    /// Drop this field (do not emit key/value; driver skips value via [`skip_json_value`] and
    /// still advances `key_idx` for `renamed_keys`).
    OmitField,
    /// Replace field value with a small literal JSON token, skipping the original value.
    ReplaceLiteral(Cow<'static, [u8]>),
    /// Continue driver discovery & scrubbing of the field value with optional zero-copy raw JSON
    /// string slice `(raw_start, raw_end, replacement)` into `s` (e.g. a section string's `"..."`
    /// token `(svs, sve)`), `content_mode` (`true` = full `secret_field`/`contextual_identifier`/
    /// key-rename rules; `false` = `strings`-only mode), and child state.
    Recurse {
        replace_sub: Option<(usize, usize, &'static str)>,
        content_mode: bool,
        child_state: S,
    },
}

/// Action returned by [`JsonStreamHook::on_array_element`] for each JSON array element.
pub enum ArrayElementAction<S> {
    Skip,
    Recurse(S),
}

/// Pure, zero-`Write`, pull-compatible state-machine hook wired into BOTH Pass 1 and Pass 2 through [`Walk`].
pub trait JsonStreamHook {
    type ObjState: Default;

    /// Content mode for non-object JSON roots (bare arrays/strings) and root objects:
    /// default `true` (full session-content rules); `false` for `strings`-only mode.
    fn root_content_mode(&self) -> bool {
        true
    }

    /// Initial state for a root JSON object starting at `obj_start` (`'{'`).
    fn root_state(&self, s: &str, obj_start: usize) -> Self::ObjState;

    /// Optional small literal JSON prefix emitted immediately after `{` (when `Some` and
    /// non-empty, the driver sets `first_field = false`).
    fn on_object_start(&self, _state: &Self::ObjState) -> Option<Cow<'static, [u8]>> {
        None
    }

    /// Called on each element of a JSON array (`b'['`), driving element transitions via the
    /// driver's explicit heap stack.
    fn on_array_element(
        &self,
        state: &Self::ObjState,
        s: &str,
        elem_start: usize,
    ) -> ArrayElementAction<Self::ObjState>;

    /// Called on each object field (value starts at `val_start`); pure state transition.
    fn on_field(
        &self,
        state: &mut Self::ObjState,
        key: &str,
        s: &str,
        val_start: usize,
    ) -> FieldAction<Self::ObjState>;

    /// Optional small literal JSON tail fields appended before `}`.
    fn on_object_end(
        &self,
        state: &Self::ObjState,
        first_field: bool,
    ) -> Option<Cow<'static, [u8]>>;

    /// Optional conservative replacement JSON literal emitted when the input line cannot be
    /// safely parsed as valid JSON (malformed JSON or nesting exceeding `MAX_STACK`).
    ///
    /// Defaults to `None` (domain-blind plain-text quoted-string fallback). Hooks enforcing
    /// mandatory omission (such as Pika's memory omission) override this to fail closed with a
    /// conservative omitted stub so malformed lines can never bypass omission.
    fn on_invalid_json(&self, _line: &str) -> Option<Cow<'static, [u8]>> {
        None
    }

    /// Optional conservative replacement JSON literal emitted when the input line is valid JSON
    /// whose root token is not a JSON object (`{...}`), e.g., a bare string or array.
    ///
    /// Defaults to `None` (normal domain-blind traversal).
    fn on_non_object_root(&self, _line: &str) -> Option<Cow<'static, [u8]>> {
        None
    }
}

/// Identity hook: visits every field and array element in `content_mode = true` with no omissions.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopHook;

impl JsonStreamHook for NoopHook {
    type ObjState = ();

    fn root_state(&self, _s: &str, _obj_start: usize) -> Self::ObjState {}

    fn on_array_element(
        &self,
        _state: &Self::ObjState,
        _s: &str,
        _elem_start: usize,
    ) -> ArrayElementAction<Self::ObjState> {
        ArrayElementAction::Recurse(())
    }

    fn on_field(
        &self,
        _state: &mut Self::ObjState,
        _key: &str,
        _s: &str,
        _val_start: usize,
    ) -> FieldAction<Self::ObjState> {
        FieldAction::Recurse {
            replace_sub: None,
            content_mode: true,
            child_state: (),
        }
    }

    fn on_object_end(
        &self,
        _state: &Self::ObjState,
        _first_field: bool,
    ) -> Option<Cow<'static, [u8]>> {
        None
    }
}

// ---- Zero-DOM Linear JSON Validator + Single-Pass Image Object Collector ------------------------------------

fn validate_json_string(b: &[u8], pos: &mut usize) -> bool {
    if b.get(*pos) != Some(&b'"') {
        return false;
    }
    *pos += 1;
    while *pos < b.len() {
        match b[*pos] {
            b'"' => {
                *pos += 1;
                return true;
            }
            b'\\' => {
                *pos += 1;
                let Some(&esc) = b.get(*pos) else {
                    return false;
                };
                match esc {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => *pos += 1,
                    b'u' => {
                        if *pos + 4 >= b.len()
                            || !b[*pos + 1..*pos + 5].iter().all(u8::is_ascii_hexdigit)
                        {
                            return false;
                        }
                        *pos += 5;
                    }
                    _ => return false,
                }
            }
            0x00..=0x1F => return false,
            _ => *pos += 1,
        }
    }
    false
}

fn validate_json_number(b: &[u8], pos: &mut usize) -> bool {
    let start = *pos;
    if b.get(*pos) == Some(&b'-') {
        *pos += 1;
    }
    match b.get(*pos) {
        Some(b'0') => *pos += 1,
        Some(b'1'..=b'9') => {
            *pos += 1;
            while b.get(*pos).is_some_and(u8::is_ascii_digit) {
                *pos += 1;
            }
        }
        _ => return false,
    }
    if b.get(*pos) == Some(&b'.') {
        *pos += 1;
        if !b.get(*pos).is_some_and(u8::is_ascii_digit) {
            return false;
        }
        while b.get(*pos).is_some_and(u8::is_ascii_digit) {
            *pos += 1;
        }
    }
    if matches!(b.get(*pos), Some(b'e' | b'E')) {
        *pos += 1;
        if matches!(b.get(*pos), Some(b'+' | b'-')) {
            *pos += 1;
        }
        if !b.get(*pos).is_some_and(u8::is_ascii_digit) {
            return false;
        }
        while b.get(*pos).is_some_and(u8::is_ascii_digit) {
            *pos += 1;
        }
    }
    *pos > start
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ImgKey {
    None,
    Type,
    Mime,
}

#[derive(Clone, Copy)]
enum ValFrame {
    Array,
    Object {
        obj_start: usize,
        is_image: bool,
        pending_img_key: ImgKey,
    },
}

fn classify_img_key(s: &str, k_start: usize, k_end: usize) -> ImgKey {
    let raw = &s.as_bytes()[k_start + 1..k_end - 1];
    if !raw.contains(&b'\\') {
        return match raw {
            b"type" => ImgKey::Type,
            b"mimeType" | b"mime_type" | b"media_type" => ImgKey::Mime,
            _ => ImgKey::None,
        };
    }
    if raw.len() > 60 {
        return ImgKey::None;
    }
    match decode_small_json_string(s, k_start, k_end, 16).as_deref() {
        Some("type") => ImgKey::Type,
        Some("mimeType" | "mime_type" | "media_type") => ImgKey::Mime,
        _ => ImgKey::None,
    }
}

fn matches_img_value(s: &str, v_start: usize, v_end: usize, kind: ImgKey) -> bool {
    let raw = &s.as_bytes()[v_start + 1..v_end - 1];
    match kind {
        ImgKey::None => false,
        ImgKey::Type => {
            if !raw.contains(&b'\\') {
                raw == b"image"
            } else {
                decode_small_json_string(s, v_start, v_end, 32).as_deref() == Some("image")
            }
        }
        ImgKey::Mime => {
            if raw.len() >= 6 && !raw[..6].contains(&b'\\') {
                raw.starts_with(b"image/")
            } else {
                let mut tmp = String::new();
                let mut p = 0usize;
                decode_json_string_chunk(raw, &mut p, &mut tmp, 6);
                tmp.starts_with("image/")
            }
        }
    }
}

/// Validates that `s` is a single well-formed JSON value (allowing lone surrogate `\uXXXX`
/// escapes to match `parse_json_lenient`) in `O(depth)` stack RAM up to `MAX_STACK = 1024`,
/// and in the same single `O(N)` pass collects sorted, deduplicated `obj_start` offsets of image
/// objects (`"type":"image"` or `"mimeType"|"mime_type"|"media_type":"image/..."`), capped at
/// `MAX_IMAGE_OBJS` (`65_536`).
pub(super) fn validate_and_collect_image_objs(s: &str) -> Option<Vec<usize>> {
    let b = s.as_bytes();
    let mut pos = 0usize;
    let mut stack: Vec<ValFrame> = Vec::new();
    let mut image_objs: Vec<usize> = Vec::new();
    let mut expect_value = true;

    loop {
        while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
            pos += 1;
        }
        if expect_value {
            let parent_img_key = match stack.last_mut() {
                Some(ValFrame::Object { pending_img_key, .. }) => {
                    std::mem::replace(pending_img_key, ImgKey::None)
                }
                _ => ImgKey::None,
            };
            let &ch = b.get(pos)?;
            match ch {
                b'{' => {
                    if stack.len() >= MAX_STACK {
                        return None;
                    }
                    let obj_start = pos;
                    pos += 1;
                    while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                        pos += 1;
                    }
                    if b.get(pos) == Some(&b'}') {
                        pos += 1;
                        expect_value = false;
                    } else {
                        let k_start = pos;
                        if !validate_json_string(b, &mut pos) {
                            return None;
                        }
                        let k_end = pos;
                        let pending_img_key = classify_img_key(s, k_start, k_end);
                        while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                            pos += 1;
                        }
                        if b.get(pos) != Some(&b':') {
                            return None;
                        }
                        pos += 1;
                        stack.push(ValFrame::Object {
                            obj_start,
                            is_image: false,
                            pending_img_key,
                        });
                    }
                }
                b'[' => {
                    if stack.len() >= MAX_STACK {
                        return None;
                    }
                    pos += 1;
                    while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                        pos += 1;
                    }
                    if b.get(pos) == Some(&b']') {
                        pos += 1;
                        expect_value = false;
                    } else {
                        stack.push(ValFrame::Array);
                    }
                }
                b'"' => {
                    let v_start = pos;
                    if !validate_json_string(b, &mut pos) {
                        return None;
                    }
                    let v_end = pos;
                    if parent_img_key != ImgKey::None
                        && let Some(ValFrame::Object { is_image, .. }) = stack.last_mut()
                        && !*is_image
                        && matches_img_value(s, v_start, v_end, parent_img_key)
                    {
                        *is_image = true;
                    }
                    expect_value = false;
                }
                b't' => {
                    if !b[pos..].starts_with(b"true") {
                        return None;
                    }
                    pos += 4;
                    expect_value = false;
                }
                b'f' => {
                    if !b[pos..].starts_with(b"false") {
                        return None;
                    }
                    pos += 5;
                    expect_value = false;
                }
                b'n' => {
                    if !b[pos..].starts_with(b"null") {
                        return None;
                    }
                    pos += 4;
                    expect_value = false;
                }
                b'-' | b'0'..=b'9' => {
                    if !validate_json_number(b, &mut pos) {
                        return None;
                    }
                    expect_value = false;
                }
                _ => return None,
            }
        } else {
            let Some(&container) = stack.last() else {
                if pos != b.len() {
                    return None;
                }
                image_objs.sort_unstable();
                image_objs.dedup();
                return Some(image_objs);
            };
            match (container, b.get(pos)) {
                (ValFrame::Object { obj_start, is_image, .. }, Some(&b'}')) => {
                    stack.pop();
                    pos += 1;
                    if is_image && image_objs.len() < MAX_IMAGE_OBJS {
                        image_objs.push(obj_start);
                    }
                }
                (ValFrame::Array, Some(&b']')) => {
                    stack.pop();
                    pos += 1;
                }
                (ValFrame::Object { .. }, Some(&b',')) => {
                    pos += 1;
                    while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                        pos += 1;
                    }
                    let k_start = pos;
                    if !validate_json_string(b, &mut pos) {
                        return None;
                    }
                    let k_end = pos;
                    if let Some(ValFrame::Object { pending_img_key, .. }) = stack.last_mut() {
                        *pending_img_key = classify_img_key(s, k_start, k_end);
                    }
                    while b.get(pos).is_some_and(u8::is_ascii_whitespace) {
                        pos += 1;
                    }
                    if b.get(pos) != Some(&b':') {
                        return None;
                    }
                    pos += 1;
                    expect_value = true;
                }
                (ValFrame::Array, Some(&b',')) => {
                    pos += 1;
                    expect_value = true;
                }
                _ => return None,
            }
        }
    }
}

// ---- Generic JSON Slice Helpers -----------------------------------------------------------------------------

/// Walks top-level `(key_decoded, val_start, val_end)` of the JSON object starting at `obj_start`
/// (`'{'`) in `O(1)` RAM per value (`json_end` skips nested containers/strings).
pub fn for_each_obj_field(
    s: &str,
    obj_start: usize,
    mut on_field: impl FnMut(&str, usize, usize) -> bool,
) {
    let bytes = s.as_bytes();
    if bytes.get(obj_start) != Some(&b'{') {
        return;
    }
    let mut i = obj_start + 1;
    let mut kbuf = String::new();
    loop {
        json_blanks(s, &mut i);
        match bytes.get(i) {
            Some(&b'}') | None => return,
            Some(&b'"') => {
                let k_end = json_end(s, i);
                kbuf.clear();
                let mut kp = 0usize;
                decode_json_string_chunk(
                    &bytes[i + 1..k_end.saturating_sub(1)],
                    &mut kp,
                    &mut kbuf,
                    256,
                );
                i = k_end;
                json_blanks(s, &mut i);
                if bytes.get(i) != Some(&b':') {
                    return;
                }
                i += 1;
                json_blanks(s, &mut i);
                let val_start = i;
                let Some(&vb) = bytes.get(val_start) else {
                    return;
                };
                let val_end = if matches!(vb, b'"' | b'{' | b'[') {
                    json_end(s, val_start)
                } else {
                    let mut j = val_start;
                    while bytes.get(j).is_some_and(|c| !b",]} \t\r\n".contains(c)) {
                        j += 1;
                    }
                    j
                };
                if !on_field(&kbuf, val_start, val_end) {
                    return;
                }
                i = val_end;
                json_blanks(s, &mut i);
                if bytes.get(i) == Some(&b',') {
                    i += 1;
                }
            }
            _ => return,
        }
    }
}

/// Decodes a small quoted JSON string `s[start..end]` if its decoded length fits in `max_bytes`.
pub fn decode_small_json_string(
    s: &str,
    start: usize,
    end: usize,
    max_bytes: usize,
) -> Option<String> {
    let bytes = s.as_bytes();
    if bytes.get(start) != Some(&b'"') || end <= start + 1 || end - start - 2 > max_bytes * 6 {
        return None;
    }
    let inner = &bytes[start + 1..end - 1];
    let mut out = String::new();
    let mut p = 0usize;
    decode_json_string_chunk(inner, &mut p, &mut out, max_bytes);
    (p >= inner.len()).then_some(out)
}

/// Advances `pos` past one complete JSON value starting at/after `pos`.
pub fn skip_json_value(s: &str, pos: &mut usize) {
    json_blanks(s, pos);
    match s.as_bytes().get(*pos) {
        Some(b'"' | b'{' | b'[') => *pos = json_end(s, *pos),
        Some(_) => {
            while s
                .as_bytes()
                .get(*pos)
                .is_some_and(|c| !b",]} \t\r\n".contains(c))
            {
                *pos += 1;
            }
        }
        None => {}
    }
}

pub(super) fn decode_key_prefix<'a>(
    s: &'a str,
    span: Option<(usize, usize)>,
    buf: &'a mut String,
) -> (&'a str, bool) {
    let Some((k_start, k_end)) = span else {
        return ("", false);
    };
    let k_raw = &s.as_bytes()[k_start + 1..k_end.saturating_sub(1)];
    if !k_raw.contains(&b'\\') {
        if k_raw.len() <= SMALL_KEY_LIMIT {
            return (&s[k_start + 1..k_end.saturating_sub(1)], false);
        }
        let mut end = k_start + 1 + SMALL_KEY_LIMIT;
        while end > k_start + 1 && !s.is_char_boundary(end) {
            end -= 1;
        }
        return (&s[k_start + 1..end], true);
    }
    buf.clear();
    let mut kp = 0usize;
    decode_json_string_chunk(k_raw, &mut kp, buf, SMALL_KEY_LIMIT);
    (buf.as_str(), kp < k_raw.len())
}

// ---- One walk over a line, for learning, for the plan of its names, and for writing it ------------------------

/// A string that is a value of a line, by its place there with its quotes.
#[derive(Clone, Copy)]
pub(super) struct StringValue {
    pub(super) start: usize,
    pub(super) end: usize,
    /// The name of the field it is the value of, through any lists.
    pub(super) name: Option<(usize, usize)>,
    pub(super) is_image: bool,
    pub(super) content_mode: bool,
    pub(super) replace_sub: Option<(usize, usize, &'static str)>,
}

impl StringValue {
    /// The name of its field, or nothing for one that is too long to say anything.
    pub(super) fn field<'a>(&self, line: &'a str, buffer: &'a mut String) -> &'a str {
        match decode_key_prefix(line, self.name, buffer) {
            (name, false) => name,
            _ => "",
        }
    }
}

pub(super) enum FieldValue {
    Omitted,
    Literal(Cow<'static, [u8]>),
    /// The next event is about it.
    Next,
}

/// What comes next in a line. Commas are said where they are due after what the hook leaves out.
pub(super) enum Event {
    Object { prefix: Cow<'static, [u8]> },
    ObjectEnd { comma: bool, tail: Cow<'static, [u8]> },
    Field { start: usize, end: usize, comma: bool, content_mode: bool, value: FieldValue },
    Array,
    ArrayEnd,
    Comma,
    String(StringValue),
    /// A number, `true`, `false` or `null`.
    Scalar { start: usize, end: usize },
}

struct Pending<S> {
    name: Option<(usize, usize)>,
    is_image: bool,
    content_mode: bool,
    replace_sub: Option<(usize, usize, &'static str)>,
    state: S,
}

struct Container<S> {
    is_object: bool,
    first: bool,
    value: Pending<S>,
}

/// Goes through a valid JSON line and asks the hook about each field and each element. It has only places of the line, so
/// that a cursor can own it.
pub(super) struct Walk<S> {
    pos: usize,
    image_objs: Vec<usize>,
    stack: Vec<Container<S>>,
    next: Option<Pending<S>>,
}

impl<S: Default> Walk<S> {
    /// `image_objs` are those of [`validate_and_collect_image_objs`], which has to have taken the line.
    pub(super) fn new<H: JsonStreamHook<ObjState = S>>(line: &str, hook: &H, image_objs: Vec<usize>) -> Self {
        let mut pos = 0;
        json_blanks(line, &mut pos);
        let is_object = line.as_bytes().get(pos) == Some(&b'{');
        let state = if is_object { hook.root_state(line, pos) } else { S::default() };
        let next = Pending { name: None, is_image: false, content_mode: hook.root_content_mode(), replace_sub: None, state };
        Self { pos, image_objs, stack: Vec::new(), next: Some(next) }
    }

    pub(super) fn next<H: JsonStreamHook<ObjState = S>>(&mut self, line: &str, hook: &H) -> Option<Event> {
        let bytes = line.as_bytes();
        if let Some(value) = self.next.take() {
            json_blanks(line, &mut self.pos);
            let start = self.pos;
            return Some(match bytes.get(start)? {
                b'"' => {
                    self.pos = json_end(line, start);
                    let Pending { name, is_image, content_mode, replace_sub, .. } = value;
                    Event::String(StringValue { start, end: self.pos, name, is_image, content_mode, replace_sub })
                }
                b'{' => {
                    self.pos += 1;
                    let prefix = hook.on_object_start(&value.state).unwrap_or_default();
                    let value = Pending { is_image: self.image_objs.binary_search(&start).is_ok(), ..value };
                    self.stack.push(Container { is_object: true, first: prefix.is_empty(), value });
                    Event::Object { prefix }
                }
                b'[' => {
                    self.pos += 1;
                    self.stack.push(Container { is_object: false, first: true, value });
                    Event::Array
                }
                _ => {
                    skip_json_value(line, &mut self.pos);
                    Event::Scalar { start, end: self.pos }
                }
            });
        }
        loop {
            let container = self.stack.last_mut()?;
            json_blanks(line, &mut self.pos);
            let start = self.pos;
            match (bytes.get(start)?, container.is_object) {
                (b',', _) => self.pos += 1,
                (b'}', true) => {
                    self.pos += 1;
                    let tail = hook.on_object_end(&container.value.state, container.first).unwrap_or_default();
                    let comma = !container.first && !tail.is_empty() && !tail.starts_with(b",");
                    self.stack.pop();
                    return Some(Event::ObjectEnd { comma, tail });
                }
                (b']', false) => {
                    self.pos += 1;
                    self.stack.pop();
                    return Some(Event::ArrayEnd);
                }
                (_, true) => {
                    let end = json_end(line, start);
                    self.pos = end;
                    json_blanks(line, &mut self.pos);
                    self.pos += 1; // colon
                    json_blanks(line, &mut self.pos);
                    let mut buffer = String::new();
                    let (name, _) = decode_key_prefix(line, Some((start, end)), &mut buffer);
                    let content_mode = container.value.content_mode;
                    let is_image = container.value.is_image;
                    let value = match hook.on_field(&mut container.value.state, name, line, self.pos) {
                        FieldAction::OmitField => FieldValue::Omitted,
                        FieldAction::ReplaceLiteral(literal) => FieldValue::Literal(literal),
                        FieldAction::Recurse { replace_sub, content_mode, child_state: state } => {
                            self.next = Some(Pending { name: Some((start, end)), is_image, content_mode, replace_sub, state });
                            FieldValue::Next
                        }
                    };
                    if self.next.is_none() {
                        skip_json_value(line, &mut self.pos);
                    }
                    let comma = !container.first;
                    container.first &= matches!(value, FieldValue::Omitted);
                    return Some(Event::Field { start, end, comma, content_mode, value });
                }
                (_, false) => match hook.on_array_element(&container.value.state, line, start) {
                    ArrayElementAction::Skip => skip_json_value(line, &mut self.pos),
                    ArrayElementAction::Recurse(state) => {
                        let Pending { name, is_image, content_mode, replace_sub, .. } = container.value;
                        self.next = Some(Pending { name, is_image, content_mode, replace_sub, state });
                        if !std::mem::take(&mut container.first) {
                            return Some(Event::Comma);
                        }
                        return self.next(line, hook);
                    }
                },
            }
        }
    }
}

/// Appends more of the string `raw`, which is read from `pos` on, until `out` has about `len` bytes. `false` at its end.
pub(super) fn fill_from_json(raw: &str, pos: &mut usize, out: &mut String, len: usize) -> bool {
    let before = out.len();
    decode_json_string_chunk(raw.as_bytes(), pos, out, len);
    out.len() > before
}

/// Whether a string over [`MAX_TEXT_BYTES`] is the URL of an image with escapes in it.
pub(super) fn escaped_data_url(raw: &str) -> bool {
    let (mut pos, mut piece, mut start) = (0, String::new(), true);
    let mut comma = false;
    while fill_from_json(raw, &mut pos, &mut piece, 16 * 1024) {
        // each piece by itself is the start of such a URL, or could go on after one
        if start && !piece.starts_with("data:image/") || piece.contains(|c: char| c.is_whitespace() || "\"'<>`\\".contains(c)) {
            return false;
        }
        comma |= piece.contains(',');
        start = false;
        piece.clear();
    }
    comma
}

// ---- Pass 1 ---------------------------------------------------------------------------------------------------

pub(super) fn learn_line<H: JsonStreamHook>(line: &str, hook: &H, known: &mut Known) {
    let Some(image_objs) = validate_and_collect_image_objs(line) else {
        return learn_plain(line, known);
    };
    let mut walk = Walk::new(line, hook, image_objs);
    let (mut buffer, mut name) = (String::new(), String::new());
    while let Some(event) = walk.next(line, hook) {
        match event {
            Event::Field { start, end, content_mode: true, value, .. } if !matches!(value, FieldValue::Omitted) => {
                learn_string(&line[start + 1..end - 1], &mut buffer, known);
            }
            Event::String(value) => learn_value(line, value, &mut buffer, &mut name, known),
            _ => {}
        }
    }
}

/// Learns from the shown part of `s` (at most [`MAX_TEXT_BYTES`]).
pub(super) fn learn_plain(s: &str, known: &mut Known) {
    if data_url(s) {
        return;
    }
    if s.len() <= MAX_TEXT_BYTES {
        find(s, known);
    } else {
        let cut = floor_char_boundary(s, MAX_TEXT_BYTES);
        discover(&s[..cut], known, End::Head { key_ends: false });
    }
}

/// [`learn_plain`] for the content of a JSON string (decodes at most [`MAX_TEXT_BYTES`] + 1 bytes).
fn learn_string(raw: &str, buffer: &mut String, known: &mut Known) {
    if !raw.contains('\\') {
        return learn_plain(raw, known);
    }
    buffer.clear();
    buffer.reserve_exact(raw.len().min(MAX_TEXT_BYTES + 8));
    decode_json_string_chunk(raw.as_bytes(), &mut 0, buffer, MAX_TEXT_BYTES + 1);
    learn_plain(buffer, known);
}

fn learn_value(line: &str, value: StringValue, buffer: &mut String, name: &mut String, known: &mut Known) {
    let raw = &line[value.start + 1..value.end - 1];
    let name = value.field(line, name);
    if value.is_image && name == "data" || data_url(raw) {
        return;
    }
    let text = if raw.contains('\\') {
        if raw.len() > MAX_TEXT_BYTES && escaped_data_url(raw) {
            return;
        }
        buffer.clear();
        buffer.reserve_exact(raw.len().min(MAX_TEXT_BYTES + 8));
        decode_json_string_chunk(raw.as_bytes(), &mut 0, buffer, MAX_TEXT_BYTES + 1);
        buffer.as_str()
    } else {
        raw
    };
    if text.len() > MAX_TEXT_BYTES {
        return learn_plain(text, known);
    }
    if data_url(text) || is_marker(text) || value.content_mode && contextual_identifier(name, text) {
        return;
    }
    if value.content_mode && secret_field(name, text) {
        let kept = field_reference(text) && !find(text, known).redacts();
        if !field_reference(text) {
            find(text, known);
        }
        if !kept {
            known.learn_field(name, text);
        }
    } else {
        find(text, known);
    }
}

// ---- Pass 2 ---------------------------------------------------------------------------------------------------

/// What a string of a line becomes.
pub(super) enum Written {
    /// What it is.
    Same,
    Redacted,
    Text(String),
}

/// What the rules make of `text`, the value of the field `name`. Without a name nothing but its content counts.
pub(super) fn scrub_value(text: &mut Text<'_>, name: &str, content_mode: bool, known: &Known) -> Written {
    let secret = content_mode && if text.is_whole() { secret_field(name, &text.read) } else { secret_name(name) && !judged_by_value(name) };
    if text.is_whole() {
        if data_url(&text.read) || is_marker(&text.read) || content_mode && contextual_identifier(name, &text.read) {
            return Written::Same;
        }
        if secret && field_reference(&text.read) && !text.discover(&mut known.scratch()).redacts() {
            return Written::Same;
        }
    }
    if secret {
        return Written::Redacted;
    }
    text.scrubbed(known).map_or(Written::Same, Written::Text)
}

/// The name of a field with what is found in it replaced; `None` when that changes nothing.
pub(super) fn scrub_name(raw: &str, known: &Known) -> Option<String> {
    let mut text = json_text(raw, String::new());
    if text.is_whole() && (text.read.len() < 3 || !known.may_change(&text.read)) {
        return None;
    }
    text.scrubbed(known)
}

/// What is read of the string `raw`.
pub(super) fn json_text(raw: &str, mut buffer: String) -> Text<'_> {
    if !raw.contains('\\') {
        return Text::new(raw);
    }
    buffer.clear();
    buffer.reserve_exact(raw.len().min(MAX_TEXT_BYTES + 8));
    let mut pos = 0;
    Text::from_pieces(buffer, |out, len| fill_from_json(raw, &mut pos, out, len))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::redact::Scope;

    fn std_scope() -> Scope<'static> {
        Scope::with_rules(&STANDARD_RULES)
    }

    #[test]
    fn escaped_json_len_matches_serde_json_and_secret_field_helper() {
        for s in [
            "",
            "plain ascii",
            "\"quotes\" \\ backslash / slash",
            "\x00\x01\x08\x0c\n\r\t\x1f",
            "UTF-8 中文 🚀 emoji",
        ] {
            let expected = serde_json::to_string(s).unwrap().len();
            assert_eq!(escaped_json_len(s), expected, "mismatch on {s:?}");
            let mut buf = Vec::new();
            write_json_quoted(s, &mut buf).unwrap();
            assert_eq!(buf.len(), expected);
        }

        assert!(is_secret_field_value("password", "pw123"));
        assert!(!is_secret_field_value("password", "process.env.DB_PASSWORD"));
        assert!(is_secret_field_value(
            "password",
            "sk-proj-AAAABBBBCCCCDDDDEEEE1111"
        ));
        assert!(!is_secret_field_value("title", "hello world"));
    }

    #[test]
    fn nested_image_objects_sorted_and_both_preserved() {
        let secret = "sk-proj-IMAGEBASE640123456789ABCDEF";
        let line = format!(
            r#"{{"meta":{{"type":"image","data":"{secret}"}},"type":"image","data":"{secret}","other":"{secret}"}}"#
        );
        let mut scope = std_scope();
        scope.discover(&line);
        let out = scope.scrub_line_with_hook(&line, &NoopHook).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["meta"]["data"], secret);
        assert_eq!(v["data"], secret);
        assert_eq!(v["other"], "[REDACTED:API_KEY]");
    }

    #[test]
    fn single_key_secret_object_scrubbed_inline_and_large_keys_streamed() {
        // Single-key JSON object (<= 4 KiB) inline scrubbing — zero key leak!
        let single_secret = "sk-ant-api03-AAAABBBBCCCCDDDDEEEE11112222";
        let single_line = format!(r#"{{"{single_secret}":"v"}}"#);
        let mut scope = std_scope();
        scope.discover(&single_line);
        let out = scope.scrub_line_with_hook(&single_line, &NoopHook).unwrap();
        assert!(!out.contains(single_secret), "single key leaked: {out}");
        assert_eq!(out, r#"{"[REDACTED:API_KEY]":"v"}"#);

        // > 4 KiB object key with secret past byte 4,096 (single-key AND multi-key)
        let pad = "a".repeat(5_000);
        let k_secret = "sk-proj-PAST4KSECRET0123456789ABCDEF";
        let single_big_key = format!(r#"{{"{pad} {k_secret}":1}}"#);
        let mut scope2 = std_scope();
        scope2.discover(&single_big_key);
        let out2 = scope2.scrub_line_with_hook(&single_big_key, &NoopHook).unwrap();
        assert!(!out2.contains(k_secret), "single >4KiB key leaked");
        assert!(out2.contains("[REDACTED:API_KEY]"));

        // Echo of secret discovered from >4KiB key must be redacted in a sibling value
        let multi_big_key = format!(r#"{{"{pad} {k_secret}":1,"echo":"saw {k_secret}"}}"#);
        let mut scope3 = std_scope();
        scope3.discover(&multi_big_key);
        let out3 = scope3.scrub_line_with_hook(&multi_big_key, &NoopHook).unwrap();
        assert!(!out3.contains(k_secret), "multi >4KiB key or echo leaked");
        let v3: Value = serde_json::from_str(&out3).unwrap();
        assert_eq!(v3["echo"], "saw [REDACTED:API_KEY]");
    }

    #[test]
    fn nested_and_large_redacted_key_objects_stream_cleanly() {
        let sec = "sk-proj-NESTEDKEY0123456789ABCDEFGHIJ";
        let pad = "x".repeat(33 * 1024);
        let benign = format!(
            r#"{{"{sec}":{{"{sec}":{{"{sec}":"{pad}","p":"{pad}"}},"p":"{pad}"}},"p":"ok"}}"#
        );
        let mut scope = std_scope();
        scope.discover(&benign);
        let out = scope.scrub_line_with_hook(&benign, &NoopHook).unwrap();
        assert!(!out.contains(sec));
        let _: Value = serde_json::from_str(&out).unwrap();

        // 2-key object with a > 2 MiB key streams cleanly without collision numbering
        let huge_key = "k".repeat(2 * 1024 * 1024 + 1024);
        let over_cap = format!(r#"{{"{sec}":1,"{huge_key}":2}}"#);
        let mut out_buf = Vec::new();
        scope
            .scrub_line_streaming_with_hook(&over_cap, &NoopHook, &mut out_buf)
            .unwrap();
        let out_str = String::from_utf8(out_buf).unwrap();
        assert!(!out_str.contains(sec));
        assert!(out_str.contains("[REDACTED:API_KEY]"));
        let _: Value = serde_json::from_str(&out_str).unwrap();
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn four_million_key_32mib_object_and_1000_level_deep_and_colliding_bomb() {
        // 1. 32 MiB 4M-key benign JSON object (fast zero-alloc path)
        let mut big = String::with_capacity(34 * 1024 * 1024);
        big.push('{');
        for i in 0..4_000_000u32 {
            if i > 0 {
                big.push(',');
            }
            use std::fmt::Write;
            let _ = write!(&mut big, "\"{i}\":1");
        }
        big.push('}');
        assert!(big.len() >= 32 * 1024 * 1024);
        let scope = std_scope();
        let mut out = Vec::with_capacity(big.len());
        scope
            .scrub_line_streaming_with_hook(&big, &NoopHook, &mut out)
            .unwrap();
        assert_eq!(out.len(), big.len());
        drop(out);
        drop(big);

        // 2. 1,000-level nested ~30 MiB JSON line (no depth>=32 raw passthrough, no stack overflow, O(N))
        let sec = "sk-proj-DEEP1000SECRET0123456789ABCDE";
        let depth = 1000usize;
        let pad_chunk = "a".repeat(31 * 1024);
        let mut deep = String::with_capacity(32 * 1024 * 1024);
        for _ in 0..depth {
            deep.push_str(r#"{"p":""#);
            deep.push_str(&pad_chunk);
            deep.push_str(r#"","c":"#);
        }
        deep.push_str(&format!(r#""{sec}""#));
        for _ in 0..depth {
            deep.push('}');
        }
        assert!(deep.len() >= 30 * 1024 * 1024);
        let mut scope2 = std_scope();
        scope2.discover(&deep);
        let mut out2 = Vec::with_capacity(deep.len());
        scope2
            .scrub_line_streaming_with_hook(&deep, &NoopHook, &mut out2)
            .unwrap();
        let out2_str = String::from_utf8(out2).unwrap();
        assert!(!out2_str.contains(sec), "depth-1000 secret must be redacted");
        assert!(out2_str.contains("[REDACTED:API_KEY]"));
        drop(out2_str);
        drop(deep);

        // 3. 1,000-level nested redacted-key object streams cleanly in O(N) without collision numbering
        let mut bomb = String::with_capacity(128 * 1024);
        for _ in 0..depth {
            bomb.push_str(&format!(r#"{{"{sec}":1,"c":"#));
        }
        bomb.push('0');
        for _ in 0..depth {
            bomb.push('}');
        }
        let mut out_bomb = Vec::new();
        scope2
            .scrub_line_streaming_with_hook(&bomb, &NoopHook, &mut out_bomb)
            .unwrap();
        let out_bomb_str = String::from_utf8(out_bomb).unwrap();
        assert!(!out_bomb_str.contains(sec));
        assert!(out_bomb_str.contains("[REDACTED:API_KEY]"));
    }

    struct ReplaceSubTestHook {
        needle_span: (usize, usize),
        repl: &'static str,
    }

    impl JsonStreamHook for ReplaceSubTestHook {
        type ObjState = bool; // true at root
        fn root_state(&self, _s: &str, _obj_start: usize) -> bool {
            true
        }
        fn on_array_element(&self, _s: &bool, _src: &str, _e: usize) -> ArrayElementAction<bool> {
            ArrayElementAction::Recurse(false)
        }
        fn on_field(
            &self,
            state: &mut bool,
            key: &str,
            _s: &str,
            _val_start: usize,
        ) -> FieldAction<bool> {
            if *state && key == "content" {
                FieldAction::Recurse {
                    replace_sub: Some((self.needle_span.0, self.needle_span.1, self.repl)),
                    content_mode: true,
                    child_state: false,
                }
            } else {
                FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: false,
                }
            }
        }
        fn on_object_end(&self, _state: &bool, _first_field: bool) -> Option<Cow<'static, [u8]>> {
            None
        }
    }

    fn run_replace_sub(needle: &str, content: &str, repl: &'static str) -> String {
        let needle_json = serde_json::to_string(needle).unwrap();
        let content_json = serde_json::to_string(content).unwrap();
        let prefix = r#"{"needle":"#;
        let svs = prefix.len();
        let sve = svs + needle_json.len();
        let line = format!(r#"{prefix}{needle_json},"content":{content_json}}}"#);
        let hook = ReplaceSubTestHook {
            needle_span: (svs, sve),
            repl,
        };
        let mut scope = std_scope();
        scope.discover(&line);
        let out = scope.scrub_line_with_hook(&line, &hook).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        v["content"].as_str().unwrap().to_owned()
    }

    #[test]
    fn replace_sub_zero_small_utf8_100kib_and_300kib() {
        let repl = "[section omitted]";
        let secret = "sk-proj-REPLSUBSECRET0123456789ABCDEF";

        // 1. 0 B needle ("") — zero underflow, no-op on both <=256 KiB and >256 KiB
        assert_eq!(run_replace_sub("", "hello world", repl), "hello world");
        let big_plain = format!("{} {secret}", "z".repeat(270 * 1024));
        let out0 = run_replace_sub("", &big_plain, repl);
        assert!(!out0.contains(secret));
        assert!(out0.ends_with(" more bytes not shown]"));

        // 2. 6 B needle ("section", substring of repl "[section omitted]") — zero double-replacement
        //    and multi-byte UTF-8 "ab中cd" straddling the 64 KiB boundary — zero panic!
        let mut utf8_hay = "x".repeat(65_530);
        utf8_hay.push_str("ab中cd");
        utf8_hay.push_str("section");
        utf8_hay.push_str(&"y".repeat(100 * 1024));
        utf8_hay.push_str("section");
        utf8_hay.push_str(secret);
        utf8_hay.push(' ');
        utf8_hay.push_str(&"y".repeat(110 * 1024));
        let out6 = run_replace_sub("section", &utf8_hay, repl);
        assert_eq!(out6.matches(repl).count(), 2);
        assert!(out6.contains("ab中cd"));
        assert!(!out6.contains(secret));
        assert!(out6.contains("[REDACTED:API_KEY]"));

        // Also test multi-byte UTF-8 needle ending "ab中cd" straddling boundary
        let mut utf8_hay2 = "q".repeat(65_532);
        utf8_hay2.push_str("ab中cd");
        utf8_hay2.push_str(&"r".repeat(210 * 1024));
        let out_utf8 = run_replace_sub("ab中cd", &utf8_hay2, repl);
        assert_eq!(out_utf8.matches(repl).count(), 1);
        assert!(!out_utf8.contains("ab中cd"));

        // 3. 100 KiB needle (64 KiB <= needle <= 256 KiB — rolling hash, zero livelock!)
        let needle_100k = format!("BEGIN_SEC_{}_中_END_SEC", "M".repeat(100 * 1024));
        let content_100k = format!(
            "head_中_{needle_100k}_mid {secret} tail_{}",
            "T".repeat(120 * 1024)
        );
        let out_100k = run_replace_sub(&needle_100k, &content_100k, repl);
        assert_eq!(out_100k.matches(repl).count(), 1);
        assert!(!out_100k.contains("BEGIN_SEC_"));
        assert!(!out_100k.contains(secret));
        assert!(out_100k.contains("[REDACTED:API_KEY]"));
        assert!(out_100k.starts_with("head_中_[section omitted]_mid "));

        // 4. 300 KiB needle (> 256 KiB — O(1) RAM, incremental EOF tail drain, zero leak!)
        let needle_300k = format!("BIG_SEC_{}_🚀_END", "B".repeat(300 * 1024));
        let tail_300k = "Z".repeat(90 * 1024);
        let content_300k = format!("pre_{needle_300k}_post {secret} {tail_300k}");
        let out_300k = run_replace_sub(&needle_300k, &content_300k, repl);
        assert_eq!(out_300k.matches(repl).count(), 1);
        assert!(!out_300k.contains("BIG_SEC_"));
        assert!(!out_300k.contains(secret));
        assert!(out_300k.starts_with("pre_[section omitted]_post [REDACTED:API_KEY] ZZZ") && out_300k.ends_with(&tail_300k));
    }

    struct StringsModeHook;

    impl JsonStreamHook for StringsModeHook {
        type ObjState = bool; // true = inside content_mode object ("data")
        fn root_content_mode(&self) -> bool {
            false
        }
        fn root_state(&self, _s: &str, _obj_start: usize) -> bool {
            false
        }
        fn on_array_element(&self, state: &bool, _s: &str, _e: usize) -> ArrayElementAction<bool> {
            ArrayElementAction::Recurse(*state)
        }
        fn on_field(
            &self,
            state: &mut bool,
            key: &str,
            _s: &str,
            _val_start: usize,
        ) -> FieldAction<bool> {
            let child_cm = *state || key == "data";
            FieldAction::Recurse {
                replace_sub: None,
                content_mode: child_cm,
                child_state: child_cm,
            }
        }
        fn on_object_end(&self, _state: &bool, _first_field: bool) -> Option<Cow<'static, [u8]>> {
            None
        }
    }

    #[test]
    fn content_mode_false_skips_secret_field_and_key_rename_but_scrubs_values() {
        let sec = "sk-proj-STRINGSMODE0123456789ABCDEF";
        let line = format!(
            r#"{{"password":"PlainPass99!","{sec}":"ok","data":{{"password":"InsideSecret99!","{sec}":1}}}}"#
        );
        let mut scope = std_scope();
        scope.discover_with_hook(&line, &StringsModeHook);
        let out = scope.scrub_line_with_hook(&line, &StringsModeHook).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        // Top-level (content_mode = false): password kept, key NOT renamed
        assert_eq!(v["password"], "PlainPass99!");
        assert_eq!(v[sec], "ok");
        // Inside "data" (content_mode = true): password redacted, key renamed
        assert_eq!(v["data"]["password"], "[REDACTED]");
        assert_eq!(v["data"]["[REDACTED:API_KEY]"], 1);
    }

    #[test]
    fn invalid_json_over_256kib_shows_its_head_escaped_and_redacted() {
        let secret = "sk-proj-INVALIDJSON0123456789ABCDEF";
        let line = format!("not json \"quoted\"\n{secret} {} {secret}", "a".repeat(270 * 1024));
        let mut scope = std_scope();
        scope.discover(&line);
        let out = scope.scrub_line_with_hook(&line, &NoopHook).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        let s = v.as_str().unwrap();
        assert!(s.starts_with("not json \"quoted\"\n[REDACTED:API_KEY] aaa"));
        assert!(!s.contains(secret));
        assert!(s.ends_with(" more bytes not shown]"));
    }
}
