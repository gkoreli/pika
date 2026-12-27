//! The strings of the JSON in a text, found in one pass over it.
//!
//! [`discover`](super::rules::discover) parses each container and each quoted token of a text into a `Value` and walks
//! the ones that parse. [`Strings`] finds the same strings with the same keys, and is as strict as that parser, but
//! builds nothing: it keeps only places. Only JSON with a field in it that makes an object an image is parsed, for the
//! places of the image data. What serde_json reads in its own way it does not decide: see [`Strings::run`].

use std::borrow::Cow;

use serde_json::Value;

use super::json::{JsonLeaf, json_leaves};
use super::rules::MAX_JSON_HEIGHT;

/// Stands for no string or no container.
const NONE: usize = usize::MAX;
/// The start of the names that serde_json keeps for itself: it reads an object that starts with one as something else.
const PRIVATE_NAMES: &str = "$serde_json::private::";
/// The fields that make an object an image when what they say starts with [`IMAGE_TYPE`]. A `type` says [`IMAGE`].
const MEDIA_TYPES: [&str; 3] = ["mimeType", "mime_type", "media_type"];
const IMAGE_TYPE: &str = "image/";
const IMAGE: &str = "image";
/// The longest escape of one character of these.
const ESCAPE: usize = 6;

/// A JSON string, by its place in the text.
#[derive(Clone, Copy)]
pub(super) struct JsonString {
    /// Its opening quote, and the end after its closing one.
    pub(super) start: usize,
    pub(super) end: usize,
    pub(super) escaped: bool,
    /// The innermost container that it is in.
    parent: usize,
    /// For a value, the innermost object that it is in, and the string that names it there, through any arrays.
    object: usize,
    name: usize,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Wants {
    /// The first item, or the container's end.
    First,
    /// An item, after a comma.
    Item,
    Colon,
    Value,
    /// A comma, or the container's end.
    Next,
    /// Anything, as nothing is known of what was before.
    Any,
}

/// A container that is JSON as far as it was read.
struct Frame {
    id: usize,
    object: bool,
    wants: Wants,
    /// The last name read in an object.
    name: usize,
}

/// A container, by its place in the text.
struct Container {
    /// [`NONE`] for one that started before the text.
    start: usize,
    /// Its end if it is JSON, and no higher than [`MAX_JSON_HEIGHT`]. One that is open is not.
    end: Option<usize>,
    /// The container it is an item of, or [`NONE`].
    parent: usize,
}

pub(super) struct Strings<'s> {
    s: &'s str,
    /// How much of the text was read.
    at: usize,
    frames: Vec<Frame>,
    containers: Vec<Container>,
    found: Vec<JsonString>,
    /// The string that is open where the text ends.
    open: Option<JsonString>,
    /// The last container that started before the text, and how many strings were found before it.
    outer: Option<(usize, usize)>,
    /// The objects with a field that makes one an image, until the containers around them have ended.
    typed: Vec<usize>,
    /// Where the strings start that are the data of an image, in the order of the text.
    images: Vec<usize>,
}

impl<'s> Strings<'s> {
    pub(super) fn new(s: &'s str) -> Self {
        Self {
            s,
            at: 0,
            frames: Vec::new(),
            containers: Vec::new(),
            found: Vec::new(),
            open: None,
            outer: None,
            typed: Vec::new(),
            images: Vec::new(),
        }
    }

    /// The strings from `at` on in a text that is only a part of one. What is around its start may be JSON that started
    /// earlier. How many containers there are is not known, nor of what kind: a name is a string with a colon after it.
    pub(super) fn within(s: &'s str, at: usize) -> Self {
        let mut strings = Self { at, ..Self::new(s) };
        if at == 0 {
            // the rest of a number, or of a word like `true`
            strings.at = s.bytes().take_while(|c| c.is_ascii_alphanumeric() || b"+-.".contains(c)).count();
        }
        strings.start_outer(Wants::Any);
        strings
    }

    /// Goes on in a container that started before the text. It takes the place of the last one if that has no strings.
    fn start_outer(&mut self, wants: Wants) {
        let id = match self.outer {
            Some((id, found)) if found == self.found.len() => id,
            _ => {
                self.containers.push(Container { start: NONE, end: None, parent: NONE });
                self.containers.len() - 1
            }
        };
        self.outer = Some((id, self.found.len()));
        self.containers[id].end = None;
        self.frames.push(Frame { id, object: true, wants, name: NONE });
    }

    fn is_outer(&self, frame: &Frame) -> bool {
        self.containers[frame.id].start == NONE
    }

    /// Reads on until all is decided about what starts before `until`: to the end of the containers around it, or of the
    /// text. `false` when it cannot tell what the strings are: next to a name that serde_json keeps for itself.
    #[must_use]
    pub(super) fn run(&mut self, until: usize) -> bool {
        self.read(until) && self.find_images()
    }

    /// Finds the data of the images in the JSON that was read. Of a name that comes twice the last value counts, also for
    /// what is in the first, so this is not known before the outermost container ends, and a `Value` tells it.
    fn find_images(&mut self) -> bool {
        let mut last = None;
        for object in std::mem::take(&mut self.typed) {
            let (mut id, mut outermost) = (object, None);
            while let Some(&Container { start: start @ 0..NONE, end: Some(end), parent }) = self.containers.get(id) {
                (id, outermost) = (parent, Some((start, end)));
            }
            // the objects are in the order of the text, so those of one container come one after the other
            let Some((start, end)) = outermost.filter(|_| outermost != last) else { continue };
            last = outermost;
            let Ok(value) = serde_json::from_str::<Value>(&self.s[start..end]) else { return false };
            let (mut at, mut leaves) = (start, Vec::new());
            json_leaves(self.s, &mut at, "", false, Some(&value), &mut leaves);
            self.images.extend(leaves.iter().filter(|leaf| leaf.image).map(|leaf| leaf.start));
        }
        true
    }

    fn read(&mut self, until: usize) -> bool {
        let b = self.s.as_bytes();
        while self.at < b.len() {
            if self.frames.is_empty() {
                if self.at >= until {
                    return true;
                }
                match b[self.at..].iter().position(|&c| matches!(c, b'"' | b'{' | b'[')) {
                    Some(n) => self.at += n,
                    None => {
                        self.at = b.len();
                        return true;
                    }
                }
            }
            let wants = self.frames.last().map(|f| (f.object, f.wants));
            let outer = self.frames.last().is_some_and(|f| self.is_outer(f));
            let wants_name = !outer && matches!(wants, Some((true, Wants::First | Wants::Item)));
            let wants_value = matches!(wants, Some((_, Wants::Value | Wants::Any) | (false, Wants::First | Wants::Item)))
                || outer && matches!(wants, Some((_, Wants::Item)));
            match b[self.at] {
                b' ' | b'\t' | b'\n' | b'\r' => {}
                b'"' => {
                    if !wants_name && !wants_value {
                        self.frames.clear();
                    }
                    if !self.string(wants_name) {
                        return false;
                    }
                    continue;
                }
                c @ (b'{' | b'[') => {
                    if !wants_value {
                        self.frames.clear();
                    }
                    if self.frames.len() == MAX_JSON_HEIGHT {
                        self.frames.remove(0);
                    }
                    let id = self.containers.len();
                    let parent = self.frames.last().map_or(NONE, |f| f.id);
                    self.containers.push(Container { start: self.at, end: None, parent });
                    self.frames.push(Frame { id, object: c == b'{', wants: Wants::First, name: NONE });
                }
                b'}' | b']' if outer && matches!(wants, Some((_, Wants::Any | Wants::Next))) => {
                    let id = self.frames.pop().expect("it is in one").id;
                    self.containers[id].end = Some(self.at + 1);
                    self.start_outer(Wants::Next);
                }
                c @ (b'}' | b']') => match self.frames.pop() {
                    Some(f) if f.object == (c == b'}') && matches!(f.wants, Wants::First | Wants::Next) => {
                        self.containers[f.id].end = Some(self.at + 1);
                        self.has_item();
                    }
                    _ => self.frames.clear(),
                },
                b':' if matches!(wants, Some((_, Wants::Colon | Wants::Any))) => self.set(Wants::Value),
                b',' if matches!(wants, Some((_, Wants::Next | Wants::Any))) => {
                    self.set(Wants::Item);
                    if outer { self.frames[0].name = NONE; }
                }
                c if wants_value && (c == b'-' || c.is_ascii_digit() || b"tfn".contains(&c)) => {
                    let len = b[self.at..].iter().take_while(|&&c| !b" \t\n\r,:]}[{\"".contains(&c)).count();
                    let end = self.at + len;
                    // of one that the text's end cuts nothing is wrong so far, and what is around it is open
                    if end == b.len() || is_scalar(&self.s[self.at..end]) {
                        self.has_item();
                    } else {
                        self.frames.clear();
                    }
                    self.at = end;
                    continue;
                }
                _ => {
                    self.frames.clear();
                    continue;
                }
            }
            self.at += 1;
        }
        true
    }

    fn set(&mut self, wants: Wants) {
        if let Some(frame) = self.frames.last_mut() {
            frame.wants = wants;
        }
    }

    fn has_item(&mut self) {
        self.set(Wants::Next);
    }

    /// Reads the quoted token that starts here, a name or not. `false` as in [`Strings::run`].
    fn string(&mut self, is_name: bool) -> bool {
        let start = self.at;
        let b = self.s.as_bytes();
        let (end, escaped) = match string_end(b, start + 1) {
            Ok(string) => string,
            Err(at) if at < b.len() => return self.no_string(at),
            // of one that only the text's end cuts nothing is wrong so far
            Err(_) => (b.len() + 1, true),
        };
        self.at = end;
        let last = self.frames.last();
        let is_name = is_name
            || last.is_some_and(|f| self.is_outer(f) && matches!(f.wants, Wants::Any | Wants::Item))
                && b.get(end..).is_some_and(|rest| rest.trim_ascii_start().starts_with(b":"));

        let place = self.found.len();
        let object = self.frames.iter().rfind(|f| f.object).filter(|_| !is_name);
        let string = JsonString {
            start,
            end,
            escaped,
            parent: self.frames.last().map_or(NONE, |f| f.id),
            object: object.map_or(NONE, |f| f.id),
            name: object.map_or(NONE, |f| f.name),
        };
        if end > b.len() {
            self.open = Some(string);
            return true;
        }
        self.found.push(string);
        if is_name {
            if self.starts_with(&string, PRIVATE_NAMES) {
                return false;
            }
            let frame = self.frames.last_mut().expect("a name is in an object");
            (frame.name, frame.wants) = (place, Wants::Colon);
            return true;
        }
        if string.parent == string.object && string.name != NONE && self.is_image_type(&string) {
            self.typed.push(string.object);
        }
        self.has_item();
        true
    }

    /// Whether a value makes the object that it is a field of an image, if no later field has the same name.
    fn is_image_type(&self, string: &JsonString) -> bool {
        if !self.starts_with(string, IMAGE) {
            return false;
        }
        let name = self.text(&self.found[string.name]);
        let short = string.end - string.start - 2 <= ESCAPE * IMAGE.len();
        name == "type" && short && self.text(string) == IMAGE
            || MEDIA_TYPES.contains(&&*name) && self.starts_with(string, IMAGE_TYPE)
    }

    /// The token that is read is no JSON string because of what is at `at`. It ends at the next quote that no backslash
    /// is before, as [`json_end`](super::json::json_end) has it, and the containers around it are no JSON.
    fn no_string(&mut self, mut at: usize) -> bool {
        let b = self.s.as_bytes();
        self.frames.clear();
        while at < b.len() {
            match b[at] {
                b'"' => {
                    self.at = at + 1;
                    return true;
                }
                b'\\' => at += 2,
                _ => at += 1,
            }
        }
        self.at = b.len();
        true
    }

    fn starts_with(&self, string: &JsonString, start: &str) -> bool {
        let raw = &self.s[string.start + 1..string.end - 1];
        if !string.escaped {
            return raw.starts_with(start);
        }
        let mut rest = start;
        let mut same = true;
        // an escape is up to 12 bytes long, and what comes after so many of them does not count
        let from = raw.char_indices().map(|(i, c)| i + c.len_utf8()).find(|&i| i >= 12 * start.len());
        unescape(&raw[..from.unwrap_or(raw.len())], |piece| {
            let len = piece.len().min(rest.len());
            same &= piece.as_bytes()[..len] == rest.as_bytes()[..len];
            rest = if same { &rest[len..] } else { rest };
        });
        same && rest.is_empty()
    }

    /// The strings read so far, in the order of the text. A container that is still open is no JSON.
    pub(super) fn found(&self) -> &[JsonString] {
        &self.found
    }

    /// What a string says.
    pub(super) fn text(&self, string: &JsonString) -> Cow<'s, str> {
        let raw = &self.s[string.start + 1..string.end - 1];
        if !string.escaped {
            return Cow::Borrowed(raw);
        }
        let mut text = String::with_capacity(raw.len());
        unescape(raw, |piece| text.push_str(piece));
        Cow::Owned(text)
    }

    /// Takes what is open where the text ends for JSON, as it is up to there: the containers, and the string, which ends
    /// after the text.
    pub(super) fn end_open(&mut self) {
        for frame in &self.frames {
            self.containers[frame.id].end = Some(self.s.len());
        }
        self.found.extend(self.open.take());
    }

    pub(super) fn leaf(&self, string: &JsonString) -> JsonLeaf {
        JsonLeaf {
            start: string.start,
            end: string.end,
            key: self.key(string).into_owned(),
            text: self.text(string).into_owned(),
            image: self.is_image(string),
            complete: true,
            object: 0,
        }
    }

    /// Whether a string is read by itself: it is in JSON, or there is a bracket in it, so that it may have JSON inside.
    /// Any other quoted word is read with the text around it.
    pub(super) fn is_leaf(&self, string: &JsonString) -> bool {
        self.is_json(string.parent) || self.text(string).contains(['{', '['])
    }

    /// The name of the field that a string is the value of, or nothing.
    pub(super) fn key(&self, string: &JsonString) -> Cow<'s, str> {
        if string.name == NONE || !self.is_json(string.object) {
            return Cow::Borrowed("");
        }
        self.text(&self.found[string.name])
    }

    /// Whether a string is the data of an image, which is kept as it is.
    pub(super) fn is_image(&self, string: &JsonString) -> bool {
        self.images.binary_search(&string.start).is_ok()
    }

    fn is_json(&self, container: usize) -> bool {
        container != NONE && self.containers[container].end.is_some()
    }
}

/// Where the JSON string ends whose content starts at `at`, after its closing quote, and whether there are escapes in it.
/// For one that is none, or not all there, the place of what is no part of a string.
pub(super) fn string_end(b: &[u8], mut at: usize) -> Result<(usize, bool), usize> {
    let mut escaped = false;
    loop {
        match b.get(at) {
            Some(b'"') => return Ok((at + 1, escaped)),
            Some(b'\\') => {
                escaped = true;
                match b.get(at + 1) {
                    Some(b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't') => at += 2,
                    _ => match escape(&b[at..]) {
                        Ok(Some((_, width))) => at += width,
                        Ok(None) => return Err(b.len()),
                        Err(()) => return Err(at),
                    },
                }
            }
            None | Some(..0x20) => return Err(at),
            Some(_) => at += 1,
        }
    }
}

/// Whether `s`, which has no delimiter in it, is a number that serde_json takes, `true`, `false` or `null`.
fn is_scalar(s: &str) -> bool {
    let digits = s.strip_prefix('-').unwrap_or(s).as_bytes();
    let short = digits.len() < 19 && (digits.len() == 1 || digits.first().is_some_and(|&c| c != b'0'));
    short && digits.iter().all(u8::is_ascii_digit)
        || ["true", "false", "null"].contains(&s)
        || serde_json::from_str::<Value>(s).is_ok()
}

/// The character that the escape at `b`'s start stands for and its width; `None` when `b` ends in it.
fn escape(b: &[u8]) -> Result<Option<(char, usize)>, ()> {
    let hex = |at: usize| {
        let digits = &b[at.min(b.len())..(at + 4).min(b.len())];
        let mut unit = 0u16;
        for &c in digits {
            unit = unit << 4 | (c as char).to_digit(16).ok_or(())? as u16;
        }
        Ok((digits.len() == 4).then_some(unit))
    };
    let c = match b.get(1) {
        None => return Ok(None),
        Some(b'"') => '"',
        Some(b'\\') => '\\',
        Some(b'/') => '/',
        Some(b'b') => '\u{8}',
        Some(b'f') => '\u{c}',
        Some(b'n') => '\n',
        Some(b'r') => '\r',
        Some(b't') => '\t',
        Some(b'u') => {
            let Some(unit) = hex(2)? else { return Ok(None) };
            if let Some(c) = char::from_u32(unit.into()) {
                return Ok(Some((c, 6)));
            }
            // half of a pair counts only with the other half after it
            if !b"\\u".starts_with(&b[6..b.len().min(8)]) {
                return Err(());
            }
            let Some(low) = hex(8)? else { return Ok(None) };
            return match char::decode_utf16([unit, low]).next() {
                Some(Ok(c)) => Ok(Some((c, 12))),
                _ => Err(()),
            };
        }
        Some(_) => return Err(()),
    };
    Ok(Some((c, 2)))
}

/// Decodes a JSON string's content up to its end, or to an escape that is cut there. `push` gets each piece.
fn unescape(raw: &str, mut push: impl FnMut(&str)) {
    let mut at = 0;
    while at < raw.len() {
        let run = raw[at..].find('\\').unwrap_or(raw.len() - at);
        push(&raw[at..at + run]);
        at += run;
        if at < raw.len() {
            let Ok(Some((c, width))) = escape(&raw.as_bytes()[at..]) else { return };
            push(c.encode_utf8(&mut [0; 4]));
            at += width;
        }
    }
}
