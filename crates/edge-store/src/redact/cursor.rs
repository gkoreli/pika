//! Pull-based redaction of a text or a JSON line, in chunks.
//!
//! Both [`PlainTextJsonEscapeCursor`] and [`JsonScrubCursor`] hold ZERO borrowed lifetimes (`&str`
//! or `&Scope`), storing only byte offsets, an explicit heap stack (`MAX_STACK = 1024`), and
//! the head of one string so async pull streams (`try_unfold`, `Body::from_stream`) can
//! own them `'static` and yield `<= max_bytes` (e.g. `64 KiB`) chunks in flat RAM. [`write_line`] writes what the
//! latter yields.

use std::borrow::Cow;
use std::collections::VecDeque;
use std::io::Write;

use super::guards::data_url;
use super::json::{
    Event, FieldValue, JsonStreamHook, Names, StringValue, Walk, Written, decode_json_string_chunk, escaped_data_url,
    fill_from_json, has_lone_surrogate, json_blanks, json_text, renamed_names, scan_names, scrub_name, scrub_value,
    validate_and_collect_image_objs, write_bytes, write_json_escaped, write_json_quoted,
};
use super::replace::Replaced;
use super::rules::{Known, floor_char_boundary};
use super::text::{MAX_TEXT_BYTES, Text};
use super::Scope;
use crate::{StoreError, StoreResult};

const SMALL_PENDING_TOKEN_LIMIT: usize = 256;
/// How much of a string is held that is written as it is.
const STREAM_PIECE_BYTES: usize = 16 * 1024;

// ---- Strings ------------------------------------------------------------------------------------------------

/// Where the text of a string comes from.
enum Source {
    /// The input itself, from here on.
    Input(usize),
    /// The JSON string whose content is at `start..end` of the input, read up to `pos` in it.
    Json { start: usize, end: usize, pos: usize },
    Replaced(Box<Replaced>),
}

impl Source {
    /// Appends more of the text to `out`, or says that there is no more.
    fn fill(&mut self, input: &str, out: &mut String) -> bool {
        match self {
            Self::Input(pos) => {
                let end = floor_char_boundary(input, *pos + STREAM_PIECE_BYTES);
                out.push_str(&input[*pos..end]);
                std::mem::replace(pos, end) < end
            }
            Self::Json { start, end, pos } => fill_from_json(&input[*start..*end], pos, out, STREAM_PIECE_BYTES),
            Self::Replaced(text) => text.fill(input, out, STREAM_PIECE_BYTES),
        }
    }
}

/// A string that is written as JSON.
struct StringStream {
    text: String,
    at: usize,
    /// What comes after `text`.
    more: Option<Source>,
    quoted: bool,
    /// A quote or an escape that is written next.
    due: Vec<u8>,
    done: bool,
}

impl StringStream {
    fn new(text: String, more: Option<Source>, quoted: bool) -> Self {
        let due = if quoted { b"\"".to_vec() } else { Vec::new() };
        Self { text, at: 0, more, quoted, due, done: false }
    }

    /// Writes on until `out` has `max_bytes`, and says whether that is all.
    fn pull(&mut self, input: &str, out: &mut Vec<u8>, max_bytes: usize) -> bool {
        while out.len() < max_bytes {
            let left = max_bytes - out.len();
            if !self.due.is_empty() {
                out.extend(self.due.drain(..left.min(self.due.len())));
            } else if self.at < self.text.len() {
                let bytes = &self.text.as_bytes()[self.at..];
                let bytes = &bytes[..bytes.len().min(left)];
                let same = bytes.iter().position(|&b| b == b'"' || b == b'\\' || b < 0x20).unwrap_or(bytes.len());
                out.extend_from_slice(&bytes[..same]);
                self.at += same;
                if same < bytes.len() {
                    write_json_escaped(&self.text[self.at..=self.at], &mut self.due).expect("a Vec takes all");
                    self.at += 1;
                }
            } else if self.done {
                return true;
            } else {
                self.text.clear();
                self.at = 0;
                if !self.more.as_mut().is_some_and(|more| more.fill(input, &mut self.text)) {
                    self.done = true;
                    self.due.extend(self.quoted.then_some(b'"'));
                }
            }
        }
        self.done && self.due.is_empty()
    }
}

// ---- PlainTextJsonEscapeCursor ------------------------------------------------------------------------------

/// Non-self-referential pull state machine emitting a JSON-escaped (and optionally quoted and
/// secret-redacted) plain text string in bounded `<= max_bytes` chunks.
pub struct PlainTextJsonEscapeCursor {
    scrub_secrets: bool,
    wrap_quotes: bool,
    /// None before the first chunk and after the last.
    stream: Option<StringStream>,
    done: bool,
}

impl PlainTextJsonEscapeCursor {
    /// Creates a cursor emitting a quoted JSON string (`"..."`).
    ///
    /// Pass `scrub_secrets = false` for Owner mode (direct incremental JSON escaping) or `true`
    /// for non-Owner secret scrubbing.
    pub fn new(scrub_secrets: bool) -> Self {
        Self { scrub_secrets, wrap_quotes: true, stream: None, done: false }
    }

    /// Constructor for emitting only the escaped interior of a JSON string (no surrounding `"`).
    pub fn for_json_string_inner(scrub_secrets: bool) -> Self {
        Self { wrap_quotes: false, ..Self::new(scrub_secrets) }
    }

    /// Constructor for invalid-JSON raw-line fallback (emits a quoted JSON string `"..."`).
    pub fn for_raw_line(scrub_secrets: bool) -> Self {
        Self::new(scrub_secrets)
    }

    /// Pulls the next `<= max_bytes` chunk of UTF-8 JSON bytes, or `Ok(None)` when exhausted.
    ///
    /// When `scrub_secrets == true`, validates `scope.known.check_limit()?` before emitting byte 0.
    pub fn next_chunk(
        &mut self,
        input: &str,
        scope: &Scope<'_>,
        max_bytes: usize,
    ) -> StoreResult<Option<Vec<u8>>> {
        if self.done {
            return Ok(None);
        }
        if self.stream.is_none() {
            // nothing more comes after an error
            self.done = true;
            let known = self.scrub_secrets.then_some(&scope.known);
            known.map_or(Ok(()), Known::check_limit)?;
            self.stream = Some(plain_text(input, known, self.wrap_quotes));
            self.done = false;
        }
        let mut out = Vec::with_capacity(max_bytes.min(input.len().saturating_add(64)));
        self.done = self.stream.as_mut().is_some_and(|stream| stream.pull(input, &mut out, max_bytes.max(1)));
        if self.done {
            self.stream = None;
        }
        Ok(Some(out).filter(|out| !out.is_empty()))
    }
}

/// `input` as a string, scrubbed unless nothing is `known`.
fn plain_text(input: &str, known: Option<&Known>, quoted: bool) -> StringStream {
    match known.and_then(|known| Text::new(input).scrubbed(known)) {
        Some(text) => StringStream::new(text, None, quoted),
        None => StringStream::new(String::new(), Some(Source::Input(0)), quoted),
    }
}

// ---- JsonScrubCursor<H> -------------------------------------------------------------------------------------

/// What is written after the bytes that are ready.
enum Piece {
    Bytes(Vec<u8>),
    /// A part of the line as it is.
    Slice { start: usize, end: usize },
    String(StringStream),
}

/// Non-self-referential pull-based JSON streaming redactor driving a pure zero-`Write`
/// [`JsonStreamHook`] element-by-element in bounded `<= max_bytes` chunks.
///
/// A line that is not valid JSON is written as one string.
pub struct JsonScrubCursor<H: JsonStreamHook> {
    scrub_secrets: bool,
    /// None once all of the line is read.
    walk: Option<Box<Walk<H::ObjState>>>,
    names: Names,
    /// For each object around, the names of its fields if two of them would become the same.
    renamed: Vec<Option<Vec<String>>>,
    ready: Vec<u8>,
    ready_at: usize,
    then: VecDeque<Piece>,
    scratch: String,
}

impl<H: JsonStreamHook> JsonScrubCursor<H> {
    /// Initializes a pull-based JSON scrub cursor for `line`.
    ///
    /// When `scrub_secrets == true`:
    /// - Validates `scope.known.check_limit()?` immediately.
    /// - Runs single-pass JSON validation + `image_objs` collection (`MAX_STACK = 1024`).
    /// - Runs [`scan_names`] enforcing `MAX_KEY_RENAME_BYTES (2 MiB)`,
    ///   `collision_objs.len() <= 65_536`, and `planned_rename_scan <= 8 * line.len() + 1 MiB`
    ///   **before byte 0 is emitted**, failing closed with [`StoreError::ScopeLimitExceeded`].
    pub fn new(
        line: &str,
        scope: &Scope<'_>,
        hook: &H,
        scrub_secrets: bool,
    ) -> StoreResult<Self> {
        Self::start(line, scrub_secrets.then_some(&scope.known), hook)
    }

    /// Initializes a `hook_only` (`scrub_secrets = false`) cursor requiring no [`Scope`].
    pub fn new_hook_only(line: &str, hook: &H) -> StoreResult<Self> {
        Self::start(line, None, hook)
    }

    fn start(line: &str, known: Option<&Known>, hook: &H) -> StoreResult<Self> {
        known.map_or(Ok(()), Known::check_limit)?;
        let mut cursor = Self {
            scrub_secrets: known.is_some(),
            walk: None,
            names: Names::default(),
            renamed: Vec::new(),
            ready: Vec::new(),
            ready_at: 0,
            then: VecDeque::new(),
            scratch: String::new(),
        };
        let mut pos = 0;
        json_blanks(line, &mut pos);
        match validate_and_collect_image_objs(line) {
            None => match hook.on_invalid_json(line) {
                Some(replacement) => cursor.ready = replacement.into_owned(),
                None => cursor.then.push_back(Piece::String(plain_text(line, known, true))),
            },
            Some(image_objs) => match hook.on_non_object_root(line).filter(|_| line.as_bytes().get(pos) != Some(&b'{')) {
                Some(replacement) => cursor.ready = replacement.into_owned(),
                None => {
                    if let Some(known) = known {
                        cursor.names = scan_names(line, hook, known)?;
                    }
                    cursor.walk = Some(Box::new(Walk::new(line, hook, image_objs)));
                }
            },
        }
        Ok(cursor)
    }

    /// Pulls the next `<= max_bytes` chunk of redacted JSON bytes, or `Ok(None)` once exhausted.
    pub fn next_chunk(
        &mut self,
        line: &str,
        scope: &Scope<'_>,
        hook: &H,
        max_bytes: usize,
    ) -> StoreResult<Option<Vec<u8>>> {
        self.chunk(line, self.scrub_secrets.then_some(&scope.known), hook, max_bytes)
    }

    /// Hook-only convenience poll (`scrub_secrets == false`) requiring no [`Scope`].
    pub fn next_chunk_hook_only(
        &mut self,
        line: &str,
        hook: &H,
        max_bytes: usize,
    ) -> StoreResult<Option<Vec<u8>>> {
        if self.scrub_secrets {
            return Err(StoreError::InvalidInput(
                "JsonScrubCursor requires Scope when scrub_secrets is true".into(),
            ));
        }
        self.chunk(line, None, hook, max_bytes)
    }

    fn chunk(&mut self, line: &str, known: Option<&Known>, hook: &H, max_bytes: usize) -> StoreResult<Option<Vec<u8>>> {
        let mut out = Vec::with_capacity(max_bytes.min(line.len().saturating_add(64)));
        self.fill(line, known, hook, &mut out, max_bytes.max(1));
        Ok(Some(out).filter(|out| !out.is_empty()))
    }

    /// Writes on until `out` has `max_bytes` or all of the line.
    fn fill(&mut self, line: &str, known: Option<&Known>, hook: &H, out: &mut Vec<u8>, max_bytes: usize) {
        while out.len() < max_bytes {
            let left = max_bytes - out.len();
            if self.ready_at < self.ready.len() {
                let end = self.ready.len().min(self.ready_at + left);
                out.extend_from_slice(&self.ready[self.ready_at..end]);
                self.ready_at = end;
                continue;
            }
            self.ready.clear();
            self.ready_at = 0;
            let done = match self.then.front_mut() {
                Some(Piece::Bytes(bytes)) => {
                    self.ready.append(bytes);
                    true
                }
                Some(Piece::Slice { start, end }) => {
                    let to = (*end).min(*start + left);
                    out.extend_from_slice(&line.as_bytes()[*start..to]);
                    *start = to;
                    start == end
                }
                Some(Piece::String(stream)) => stream.pull(line, out, max_bytes),
                None => match self.walk.as_mut().and_then(|walk| walk.next(line, hook)) {
                    Some(event) => {
                        self.write(event, line, known);
                        false
                    }
                    None => {
                        self.walk = None;
                        return;
                    }
                },
            };
            if done {
                self.then.pop_front();
            }
        }
    }

    fn write(&mut self, event: Event, line: &str, known: Option<&Known>) {
        match event {
            Event::Object { start, content_mode, prefix } => {
                let collides = content_mode && self.names.collision_objs.binary_search(&start).is_ok();
                self.renamed.push(known.filter(|_| collides).map(|known| renamed_names(line, start, known)));
                self.put(b"{");
                self.put(&prefix);
            }
            Event::ObjectEnd { comma, tail, .. } => {
                self.renamed.pop();
                self.put(if comma { b"," } else { b"" });
                self.put(&tail);
                self.put(b"}");
            }
            Event::Field { value: FieldValue::Omitted, .. } => {}
            Event::Field { start, end, index, comma, content_mode, value } => {
                self.put(if comma { b"," } else { b"" });
                let renamed = self.renamed.last_mut().and_then(Option::as_mut).map(|names| std::mem::take(&mut names[index]));
                let known = known.filter(|_| self.names.any_redacted && content_mode);
                match renamed.or_else(|| scrub_name(&line[start + 1..end - 1], known?)) {
                    Some(name) => self.put_string(name),
                    None => self.put_same(line, start, end),
                }
                self.put(b":");
                if let FieldValue::Literal(literal) = value {
                    self.put(&literal);
                }
            }
            Event::Array => self.put(b"["),
            Event::ArrayEnd => self.put(b"]"),
            Event::Comma => self.put(b","),
            Event::Scalar { start, end } => self.put_slice(line, start, end),
            Event::String(value) => self.put_value(line, value, known),
        }
    }

    fn put(&mut self, bytes: &[u8]) {
        if self.then.is_empty() {
            self.ready.extend_from_slice(bytes);
        } else if !bytes.is_empty() {
            self.then.push_back(Piece::Bytes(bytes.to_vec()));
        }
    }

    fn put_slice(&mut self, line: &str, start: usize, end: usize) {
        if end - start <= SMALL_PENDING_TOKEN_LIMIT {
            self.put(&line.as_bytes()[start..end]);
        } else {
            self.then.push_back(Piece::Slice { start, end });
        }
    }

    fn put_string(&mut self, text: String) {
        if text.len() <= SMALL_PENDING_TOKEN_LIMIT && self.then.is_empty() {
            write_json_quoted(&text, &mut self.ready).expect("a Vec takes all");
        } else {
            self.then.push_back(Piece::String(StringStream::new(text, None, true)));
        }
    }

    fn put_source(&mut self, source: Source) {
        self.then.push_back(Piece::String(StringStream::new(String::new(), Some(source), true)));
    }

    /// The string at `start..end` as it is, but for halves of characters, which not every reader takes.
    fn put_same(&mut self, line: &str, start: usize, end: usize) {
        if has_lone_surrogate(&line.as_bytes()[start + 1..end - 1]) {
            self.put_source(Source::Json { start: start + 1, end: end - 1, pos: 0 });
        } else {
            self.put_slice(line, start, end);
        }
    }

    fn put_value(&mut self, line: &str, value: StringValue, known: Option<&Known>) {
        let (start, end) = (value.start, value.end);
        let raw = &line[start + 1..end - 1];
        let mut name = String::new();
        let name = value.field(line, &mut name);
        // a section without text is nothing to look for
        let omitted = value.replace_sub.filter(|&(from, to, _)| line.as_bytes().get(from) == Some(&b'"') && to > from + 2);
        let is_long = raw.len() > MAX_TEXT_BYTES;
        if omitted.is_none()
            && (known.is_none() || value.is_image && name == "data" || data_url(raw) || is_long && escaped_data_url(raw))
        {
            return self.put_same(line, start, end);
        }

        let mut buffer = std::mem::take(&mut self.scratch);
        let mut replaced = false;
        let mut text = match omitted {
            None => json_text(raw, buffer),
            Some((from, to, with)) if !is_long => {
                buffer.clear();
                decode_json_string_chunk(raw.as_bytes(), &mut 0, &mut buffer, usize::MAX);
                let mut needle = String::new();
                decode_json_string_chunk(&line.as_bytes()[from + 1..to - 1], &mut 0, &mut needle, usize::MAX);
                if buffer.contains(&needle) {
                    buffer = buffer.replace(&needle, with);
                    replaced = true;
                }
                Text::whole(buffer)
            }
            Some((from, to, with)) => {
                let mut source = Replaced::new(line, (start + 1, end - 1), (from + 1, to - 1), with);
                if known.is_none() {
                    return self.put_source(Source::Replaced(Box::new(source)));
                }
                replaced = true;
                Text::from_pieces(buffer, |out, len| source.fill(line, out, len))
            }
        };
        match known.map_or(Written::Same, |known| scrub_value(&mut text, name, value.content_mode, known)) {
            Written::Same if replaced => return self.put_string(text.read.into_owned()),
            Written::Same => self.put_same(line, start, end),
            Written::Redacted => self.put(b"\"[REDACTED]\""),
            Written::Text(text) => self.put_string(text),
        }
        if let Cow::Owned(buffer) = text.read {
            self.scratch = buffer;
        }
    }
}

/// Writes `line` as [`JsonScrubCursor`] yields it: scrubbed, or only changed by the hook if nothing is `known`.
pub(super) fn write_line<H: JsonStreamHook>(
    line: &str,
    hook: &H,
    known: Option<&Known>,
    out: &mut impl Write,
) -> StoreResult<()> {
    let mut cursor = JsonScrubCursor::start(line, known, hook)?;
    let most = STREAM_PIECE_BYTES.min(line.len() + 64);
    let mut chunk = Vec::with_capacity(most);
    loop {
        chunk.clear();
        cursor.fill(line, known, hook, &mut chunk, most);
        if chunk.is_empty() {
            return Ok(());
        }
        write_bytes(out, &chunk)?;
    }
}

#[cfg(test)]
mod tests {
    use std::sync::LazyLock;

    use super::*;
    use crate::redact::{ArrayElementAction, FieldAction, MAX_SCOPE_BYTES, NoopHook, RuleSet, apply_json_hook_only_streaming};

    static STD_RULES: LazyLock<RuleSet> = LazyLock::new(RuleSet::standard);

    fn std_scope() -> Scope<'static> {
        Scope::with_rules(&STD_RULES)
    }

    fn drain_plain(
        cursor: &mut PlainTextJsonEscapeCursor,
        input: &str,
        scope: &Scope<'_>,
        max_bytes: usize,
    ) -> StoreResult<Vec<u8>> {
        let mut out = Vec::new();
        while let Some(chunk) = cursor.next_chunk(input, scope, max_bytes)? {
            assert!(!chunk.is_empty(), "cursor must never yield an empty chunk");
            assert!(
                chunk.len() <= max_bytes,
                "chunk len {} exceeded max_bytes {max_bytes}",
                chunk.len()
            );
            out.extend_from_slice(&chunk);
        }
        assert!(cursor.next_chunk(input, scope, max_bytes)?.is_none());
        Ok(out)
    }

    fn drain_json<H: JsonStreamHook>(
        line: &str,
        scope: &Scope<'_>,
        hook: &H,
        scrub_secrets: bool,
        max_bytes: usize,
    ) -> StoreResult<Vec<u8>> {
        let mut cursor = JsonScrubCursor::new(line, scope, hook, scrub_secrets)?;
        let mut out = Vec::new();
        while let Some(chunk) = cursor.next_chunk(line, scope, hook, max_bytes)? {
            assert!(!chunk.is_empty(), "cursor must never yield an empty chunk");
            assert!(
                chunk.len() <= max_bytes,
                "chunk len {} exceeded max_bytes {max_bytes}",
                chunk.len()
            );
            out.extend_from_slice(&chunk);
        }
        assert!(cursor.next_chunk(line, scope, hook, max_bytes)?.is_none());
        Ok(out)
    }

    fn overflow_scope() -> Scope<'static> {
        let mut scope = std_scope();
        let mut i = 0usize;
        while scope.known_bytes() <= MAX_SCOPE_BYTES {
            let secret = format!("sk-proj-OVERFLOW{i:06}ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
            let line = format!(r#"{{"msg":"{secret}"}}"#);
            let _ = scope.discover(&line);
            i += 1;
            if i > 60_000 {
                break;
            }
        }
        scope
    }

    /// Domain-blind `root_content_mode() -> false` hook: only top-level `"data"` and `"args"`
    /// enter `content_mode: true`; all other fields and nested sub-objects stay `content_mode: false`.
    #[derive(Clone, Copy, Default)]
    enum SelectiveContentState {
        #[default]
        Root,
        InContent,
        InStrings,
    }

    struct SelectiveContentHook;

    impl JsonStreamHook for SelectiveContentHook {
        type ObjState = SelectiveContentState;

        fn root_content_mode(&self) -> bool {
            false
        }

        fn root_state(&self, _s: &str, _obj_start: usize) -> Self::ObjState {
            SelectiveContentState::Root
        }

        fn on_array_element(
            &self,
            state: &Self::ObjState,
            _s: &str,
            _elem_start: usize,
        ) -> ArrayElementAction<Self::ObjState> {
            ArrayElementAction::Recurse(*state)
        }

        fn on_field(
            &self,
            state: &mut Self::ObjState,
            key: &str,
            _s: &str,
            _val_start: usize,
        ) -> FieldAction<Self::ObjState> {
            match state {
                SelectiveContentState::Root if key == "data" || key == "args" => {
                    FieldAction::Recurse {
                        replace_sub: None,
                        content_mode: true,
                        child_state: SelectiveContentState::InContent,
                    }
                }
                SelectiveContentState::InContent => FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: true,
                    child_state: SelectiveContentState::InContent,
                },
                _ => FieldAction::Recurse {
                    replace_sub: None,
                    content_mode: false,
                    child_state: SelectiveContentState::InStrings,
                },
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

    #[test]
    fn cursors_are_send_sync_static() {
        fn assert_send_sync_static<T: Send + Sync + 'static>() {}
        assert_send_sync_static::<PlainTextJsonEscapeCursor>();
        assert_send_sync_static::<JsonScrubCursor<NoopHook>>();
    }

    #[test]
    fn plain_text_escape_cursor_parity_and_chunk_boundaries() {
        let mut scope = std_scope();
        let secret = "sk-proj-ABCDEF0123456789ABCDEF0123456789";
        scope.discover_text(secret).unwrap();

        let input = format!("hello \"world\" \\ \x00\x01\n\t\r 🦀 {secret} end");
        let expected_owner = serde_json::to_string(&input).unwrap();
        let expected_redacted =
            serde_json::to_string(&input.replace(secret, "[REDACTED:API_KEY]")).unwrap();

        for max_bytes in [1usize, 3, 17, 256, 64 * 1024] {
            let mut c_owner = PlainTextJsonEscapeCursor::new(false);
            let out_owner = drain_plain(&mut c_owner, &input, &scope, max_bytes).unwrap();
            assert_eq!(String::from_utf8(out_owner).unwrap(), expected_owner);

            let mut c_scrub = PlainTextJsonEscapeCursor::new(true);
            let out_scrub = drain_plain(&mut c_scrub, &input, &scope, max_bytes).unwrap();
            assert_eq!(String::from_utf8(out_scrub).unwrap(), expected_redacted);

            let mut c_inner = PlainTextJsonEscapeCursor::for_json_string_inner(true);
            let out_inner = drain_plain(&mut c_inner, &input, &scope, max_bytes).unwrap();
            assert_eq!(
                String::from_utf8(out_inner).unwrap(),
                expected_redacted[1..expected_redacted.len() - 1]
            );
        }

        // Empty string
        for max_bytes in [1usize, 17] {
            let mut c = PlainTextJsonEscapeCursor::new(true);
            let out = drain_plain(&mut c, "", &scope, max_bytes).unwrap();
            assert_eq!(out, b"\"\"");

            let mut c_inner = PlainTextJsonEscapeCursor::for_json_string_inner(true);
            assert!(c_inner.next_chunk("", &scope, max_bytes).unwrap().is_none());
        }

        // Overflowed scope fails closed BEFORE byte 0 (even opening quote)
        let bad_scope = overflow_scope();
        let mut c = PlainTextJsonEscapeCursor::new(true);
        let err = c
            .next_chunk("safe text", &bad_scope, 64)
            .expect_err("overflowed scope must fail closed before byte 0");
        assert!(matches!(err, StoreError::ScopeLimitExceeded(_)));
        assert!(c.next_chunk("safe text", &bad_scope, 64).unwrap().is_none());
    }

    #[test]
    fn json_scrub_cursor_parity_across_chunk_sizes_and_modes() {
        let secret = "sk-ant-api03-TESTSECRET0123456789ABCDEF";
        let cases = [
            // Normal JSON with secret field, echoed secret, and lone surrogate
            format!(
                r#"{{"password":"mySuperSecretPass99","echo":"saw mySuperSecretPass99 and {secret}","surrogate":"bad\uD800pair","num":12345,"ok":true,"nil":null}}"#
            ),
            // Single-key object with secret key (key_count == 1 inline scrubbing)
            format!(r#"{{"{secret}":"val"}}"#),
            // Colliding keys object (#2 suffix)
            format!(r#"{{"{secret}":"a","{secret}":"b","[REDACTED:API_KEY]":"c"}}"#),
            // Image block + data URL
            format!(
                r#"{{"type":"image","mimeType":"image/png","data":"iVBORw0KGgoAAAANSUhEUg==","url":"data:image/png;base64,AAAA{secret}"}}"#
            ),
            // Invalid JSON fallback
            format!("not json at all \x00 {secret} \n tail"),
            // Empty line (invalid JSON)
            String::new(),
            // Bare array
            format!(r#"["plain","{secret}",42]"#),
        ];

        for line in &cases {
            let mut scope = std_scope();
            scope.discover(line).unwrap();

            let mut expected_scrub = Vec::new();
            scope
                .scrub_line_streaming_with_hook(line, &NoopHook, &mut expected_scrub)
                .unwrap();

            let mut expected_hook_only = Vec::new();
            apply_json_hook_only_streaming(line, &NoopHook, &mut expected_hook_only).unwrap();

            for max_bytes in [17usize, 256, 64 * 1024] {
                let got_scrub = drain_json(line, &scope, &NoopHook, true, max_bytes).unwrap();
                assert_eq!(
                    got_scrub, expected_scrub,
                    "scrub parity mismatch at max_bytes={max_bytes} on {line:?}"
                );

                let got_hook_only = drain_json(line, &scope, &NoopHook, false, max_bytes).unwrap();
                assert_eq!(
                    got_hook_only, expected_hook_only,
                    "hook_only parity mismatch at max_bytes={max_bytes} on {line:?}"
                );
            }
        }
    }

    #[test]
    fn json_scrub_cursor_selective_content_mode_hook_parity() {
        // Mirrors root_content_mode() -> false: top-level "key" with 16-char alnum is NOT treated
        // as a secret field, and nested non-data objects do NOT rename keys or redact `secret_name`,
        // while "data" and "args" DO apply full content_mode rules.
        let line = r#"{"key":"step_identifier_01234567","meta":{"password":"notContentMode!99","sk-ant-api03-ROOTKEYSECRET0123456789AB":"v"},"data":{"password":"realData!Secret99","nested":{"api_key":"realNested!Key99"}},"args":{"token":"realArgs!Token99"}}"#;
        let mut scope = std_scope();
        scope.discover_with_hook(line, &SelectiveContentHook).unwrap();

        let mut expected = Vec::new();
        scope
            .scrub_line_streaming_with_hook(line, &SelectiveContentHook, &mut expected)
            .unwrap();
        let expected_str = String::from_utf8(expected.clone()).unwrap();
        assert!(expected_str.contains(r#""key":"step_identifier_01234567""#));
        assert!(expected_str.contains(r#""password":"notContentMode!99""#));
        assert!(expected_str.contains(r#""password":"[REDACTED]""#));
        assert!(expected_str.contains(r#""api_key":"[REDACTED]""#));
        assert!(expected_str.contains(r#""token":"[REDACTED]""#));

        for max_bytes in [17usize, 256, 64 * 1024] {
            let got = drain_json(line, &scope, &SelectiveContentHook, true, max_bytes).unwrap();
            assert_eq!(got, expected, "SelectiveContentHook parity at max_bytes={max_bytes}");
        }
    }

    #[test]
    fn json_scrub_cursor_colliding_key_bomb_fails_closed_before_byte_0() {
        // Construct a single object whose total decoded key bytes exceed MAX_KEY_RENAME_BYTES (2 MiB)
        // with >= 2 keys and at least one redacted key.
        let secret = "sk-ant-api03-BOMBKEYSECRET0123456789AB";
        let big_key = "k".repeat(2 * 1024 * 1024 + 128);
        let line = format!(r#"{{"{secret}":1,"{big_key}":2}}"#);

        let mut scope = std_scope();
        scope.discover(&line).unwrap();

        let err = match JsonScrubCursor::new(&line, &scope, &NoopHook, true) {
            Ok(_) => panic!("> 2 MiB colliding-key bomb must fail closed in JsonScrubCursor::new BEFORE byte 0"),
            Err(err) => err,
        };
        assert!(
            matches!(err, StoreError::ScopeLimitExceeded(_)),
            "expected ScopeLimitExceeded, got {err:?}"
        );
    }

    #[test]
    fn json_scrub_cursor_large_key_over_4kib_scrubbed_streaming() {
        let secret = "sk-proj-LARGEKEYSECRET0123456789ABCDEF";
        let key = format!("{} {secret} end", "a".repeat(5_000));
        let line = format!(r#"{{"{key}":"val"}}"#);
        let mut scope = std_scope();
        scope.discover(&line).unwrap();

        let mut expected = Vec::new();
        scope
            .scrub_line_streaming_with_hook(&line, &NoopHook, &mut expected)
            .unwrap();
        let expected_str = String::from_utf8(expected.clone()).unwrap();
        assert!(!expected_str.contains(secret));
        assert!(expected_str.contains("[REDACTED:API_KEY]"));

        for max_bytes in [17usize, 256, 64 * 1024] {
            let got = drain_json(&line, &scope, &NoopHook, true, max_bytes).unwrap();
            assert_eq!(got, expected);
        }
    }

    #[test]
    fn scrub_text_windowed_prefix_pem_40kib_secret_utf8_marker_and_overflow() {
        // 1. 2,000 B PEM key shrinking to 22 chars ("[REDACTED:PRIVATE_KEY]") followed immediately
        //    by a 40 KiB learned secret at [2_000..42_960) + trailing text.
        const ALPHA: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut pem = String::from("-----BEGIN RSA PRIVATE KEY-----\n");
        let end_line = "-----END RSA PRIVATE KEY-----";
        let mut row = 0usize;
        while pem.len() + 65 + end_line.len() <= 2_000 {
            for col in 0..64 {
                pem.push(ALPHA[(row * 17 + col * 5) % ALPHA.len()] as char);
            }
            pem.push('\n');
            row += 1;
        }
        let rem = 2_000 - pem.len() - end_line.len();
        if rem > 1 {
            for col in 0..(rem - 1) {
                pem.push(ALPHA[(col * 3 + 1) % ALPHA.len()] as char);
            }
            pem.push('\n');
        }
        pem.push_str(end_line);
        assert_eq!(pem.len(), 2_000);

        let mut secret_40k = String::with_capacity(40_960);
        secret_40k.push_str(&"s".repeat(32_766));
        secret_40k.push('🦀'); // bytes 32_766..32_770 straddling 32_768!
        while secret_40k.len() < 40_960 {
            secret_40k.push('9');
        }
        assert_eq!(secret_40k.len(), 40_960);
        assert!(!secret_40k.is_char_boundary(32_768));

        let mut scope = std_scope();
        scope.known.learn_field("secret_blob", &secret_40k);

        let tail = format!("|VISIBLE_AFTER|{}", "z".repeat(80_000));
        let full = format!("{pem}{secret_40k}{tail}");
        assert_eq!(&full[2_000..42_960], secret_40k);

        let prefix = scope
            .scrub_text_windowed_prefix(&full, 160, None, false)
            .unwrap();
        assert_eq!(prefix.chars().count(), 160);
        assert!(
            prefix.starts_with("[REDACTED:PRIVATE_KEY][REDACTED:SECRET]|VISIBLE_AFTER|"),
            "unexpected prefix: {prefix:?}"
        );
        assert!(!prefix.contains(&secret_40k[..32]));

        // 2. 4-byte UTF-8 boundary + learned secret straddling char 200
        let secret_24 = "MyLearnedSecretToken9876";
        let mut scope2 = std_scope();
        scope2.known.learn_field("api_secret", secret_24);
        let utf8_input = format!("{}|{secret_24}|after", "🦀".repeat(190));
        let p2 = scope2
            .scrub_text_windowed_prefix(&utf8_input, 200, None, false)
            .unwrap();
        assert_eq!(p2.chars().count(), 200);
        assert!(p2.starts_with(&format!("{}|[REDAC", "🦀".repeat(190))));
        assert!(!p2.contains("MyLearned"));

        // 3. Leading marker + whitespace + control chars with one_line = true yielding full 160 chars
        let marker = "<!-- rewritten -->\n";
        let body = format!("{marker}   \n\t  hello\tworld\n{}", "a".repeat(300));
        let p3 = scope2
            .scrub_text_windowed_prefix(&body, 160, Some(marker), true)
            .unwrap();
        assert_eq!(p3.chars().count(), 160);
        assert!(p3.starts_with("hello world aaaa"));

        // Trailing blanks dropped when EOF arrives before max_chars
        let p3_short = scope2
            .scrub_text_windowed_prefix("<!-- rewritten -->\n  hi\tthere   \n ", 160, Some(marker), true)
            .unwrap();
        assert_eq!(p3_short, "hi there");

        // 4. Overflowed scope fails closed with ScopeLimitExceeded
        let bad_scope = overflow_scope();
        let err = bad_scope
            .scrub_text_windowed_prefix("plain text", 160, None, true)
            .expect_err("overflowed scope must fail closed");
        assert!(matches!(err, StoreError::ScopeLimitExceeded(_)));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn plain_text_escape_cursor_long_text_with_long_secret_key_and_image() {
        use super::super::long_tests::assert_shown;
        // 1. > 256 KiB plain text combining:
        //    - 40 KiB learned secret with 4-byte emoji straddling byte 32_768
        //    - 100 KiB PEM private key 
        //    - 120 KiB embedded data:image/png;base64,... URL
        //    - Trailing API key after the data URL
        let mut secret_40k = String::with_capacity(40_960);
        secret_40k.push_str(&"s".repeat(32_766));
        secret_40k.push('🦀');
        while secret_40k.len() < 40_960 {
            secret_40k.push('9');
        }
        const ALPHA: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut pem_100k = String::from("-----BEGIN PRIVATE KEY-----\n");
        for row in 0..1_600usize {
            for col in 0..64usize {
                pem_100k.push(ALPHA[(row * 19 + col * 7) % ALPHA.len()] as char);
            }
            pem_100k.push('\n');
        }
        pem_100k.push_str("-----END PRIVATE KEY-----");
        let data_url_120k = format!("data:image/png;base64,{}", "A".repeat(120_000));
        let trailing_key = concat!("sk_", "live_", "0123456789abcdefghijklmno");
        let pad_pre = format!("{}|", "p".repeat(29_999)); // places 40 KiB secret at [30_000..70_960)
        let input = format!(
            "{pad_pre}{secret_40k}|mid\n{pem_100k}\n![img]({data_url_120k})\nAPI_KEY={trailing_key}\ndone"
        );
        assert!(input.len() > 256 * 1024);

        let mut scope = std_scope();
        scope.known.learn_field("secret_blob", &secret_40k);
        let expected_plain = format!(
            "{pad_pre}[REDACTED:SECRET]|mid\n[REDACTED:PRIVATE_KEY]\n![img]({data_url_120k})\nAPI_KEY=[REDACTED:API_KEY]\ndone"
        );
        let expected = scope.apply_text(&input).unwrap().into_owned();
        assert_shown(&expected, &input, &expected_plain, "apply_text");
        let expected_json = serde_json::to_string(&expected).unwrap();

        for max_bytes in [256usize, 64 * 1024] {
            let mut cursor = PlainTextJsonEscapeCursor::for_raw_line(true);
            let out = drain_plain(&mut cursor, &input, &scope, max_bytes).unwrap();
            assert_eq!(
                String::from_utf8(out).unwrap(),
                expected_json,
                "PlainTextJsonEscapeCursor mismatch at max_bytes={max_bytes}"
            );
        }

        // 2. A value that nearly is there at every place costs time, but nothing is refused
        let bomb_secret = format!("{}B", "!A".repeat(20_000));
        let mut bomb_scope = std_scope();
        bomb_scope.known.learn_field("secret_blob", &bomb_secret);
        let haystack = "!A".repeat(150_000);
        let mut bomb_cursor = PlainTextJsonEscapeCursor::for_raw_line(true);
        let out = drain_plain(&mut bomb_cursor, &haystack, &bomb_scope, 64 * 1024).unwrap();
        assert_shown(&serde_json::from_slice::<String>(&out).unwrap(), &haystack, &haystack, "a repeated value");
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn huge_32mib_nul_invalid_json_streams_192mib_in_64kib_chunks() {
        let input = "\0".repeat(32 * 1024 * 1024);
        let scope = std_scope();
        let mut cursor = PlainTextJsonEscapeCursor::for_raw_line(false);
        let mut total_bytes = 0usize;
        let mut chunks = 0usize;
        let mut first_byte = None;
        let mut last_byte = None;
        while let Some(chunk) = cursor.next_chunk(&input, &scope, 64 * 1024).unwrap() {
            assert!(chunk.len() <= 64 * 1024);
            if first_byte.is_none() {
                first_byte = chunk.first().copied();
            }
            last_byte = chunk.last().copied();
            total_bytes += chunk.len();
            chunks += 1;
        }
        assert_eq!(first_byte, Some(b'"'));
        assert_eq!(last_byte, Some(b'"'));
        assert_eq!(total_bytes, 32 * 1024 * 1024 * 6 + 2);
        assert!(chunks >= 3072);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn huge_24mib_base64_image_streams_via_raw_slice_in_64kib_chunks() {
        let b64 = "A".repeat(24 * 1024 * 1024);
        let line = format!(r#"{{"type":"image","mimeType":"image/png","data":"{b64}"}}"#);
        let mut scope = std_scope();
        scope.discover(&line).unwrap();

        let mut cursor = JsonScrubCursor::new(&line, &scope, &NoopHook, true).unwrap();
        let mut total_bytes = 0usize;
        let mut max_chunk = 0usize;
        let mut chunks = 0usize;
        while let Some(chunk) = cursor.next_chunk(&line, &scope, &NoopHook, 64 * 1024).unwrap() {
            assert!(!chunk.is_empty());
            assert!(chunk.len() <= 64 * 1024);
            max_chunk = max_chunk.max(chunk.len());
            total_bytes += chunk.len();
            chunks += 1;
        }
        assert_eq!(total_bytes, line.len());
        assert!(max_chunk <= 64 * 1024);
        assert!(chunks >= 384);
    }

    #[test]
    fn json_scrub_cursor_and_stream_honor_hook_invalid_json_and_non_object_root_override() {
        struct FailClosedHook;

        impl JsonStreamHook for FailClosedHook {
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

            fn on_invalid_json(&self, _line: &str) -> Option<Cow<'static, [u8]>> {
                Some(Cow::Borrowed(br#"{"omitted":"memory"}"#))
            }

            fn on_non_object_root(&self, _line: &str) -> Option<Cow<'static, [u8]>> {
                Some(Cow::Borrowed(br#"{"omitted":"memory"}"#))
            }
        }

        let marker = "GOLDEN_SECRET_MEM_MARKER_XYZ";
        let deep_invalid = format!("{} \"{}\"", "[".repeat(1200), marker);
        let samples = [
            format!(r#"{{"type":"custom","data":"{marker}"#),
            format!("plain non-json with {marker}"),
            deep_invalid,
            format!(r#""{marker}""#),
            format!(r#"["{marker}"]"#),
        ];

        let scope = std_scope();
        for sample in &samples {
            // 1. Streaming writer (both hook_only and scrub_secrets = true)
            let mut hook_only_buf = Vec::new();
            apply_json_hook_only_streaming(sample, &FailClosedHook, &mut hook_only_buf).unwrap();
            assert_eq!(hook_only_buf, br#"{"omitted":"memory"}"#);

            let scrubbed = scope.scrub_line_with_hook(sample, &FailClosedHook).unwrap();
            assert_eq!(scrubbed, r#"{"omitted":"memory"}"#);

            // 2. Pull cursor across tiny and large chunk sizes
            for max_bytes in [1usize, 7, 17, 64 * 1024] {
                let mut cur_hook = JsonScrubCursor::new_hook_only(sample, &FailClosedHook).unwrap();
                let mut out_hook = Vec::new();
                while let Some(ch) = cur_hook
                    .next_chunk_hook_only(sample, &FailClosedHook, max_bytes)
                    .unwrap()
                {
                    assert!(!ch.is_empty() && ch.len() <= max_bytes);
                    out_hook.extend_from_slice(&ch);
                }
                assert_eq!(out_hook, br#"{"omitted":"memory"}"#);

                let mut cur_scrub =
                    JsonScrubCursor::new(sample, &scope, &FailClosedHook, true).unwrap();
                let mut out_scrub = Vec::new();
                while let Some(ch) = cur_scrub
                    .next_chunk(sample, &scope, &FailClosedHook, max_bytes)
                    .unwrap()
                {
                    assert!(!ch.is_empty() && ch.len() <= max_bytes);
                    out_scrub.extend_from_slice(&ch);
                }
                assert_eq!(out_scrub, br#"{"omitted":"memory"}"#);
            }
        }

        // 3. NoopHook preserves domain-blind plain-text fallback on invalid JSON
        let bad = format!("plain invalid {marker}");
        let mut noop_cur = JsonScrubCursor::new_hook_only(&bad, &NoopHook).unwrap();
        let mut noop_out = Vec::new();
        while let Some(ch) = noop_cur.next_chunk_hook_only(&bad, &NoopHook, 64).unwrap() {
            noop_out.extend_from_slice(&ch);
        }
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&noop_out).unwrap(),
            serde_json::Value::String(bad)
        );
    }
}
