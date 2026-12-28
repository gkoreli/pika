//! Texts that are too long to be read whole, and the starts of texts, through each way to redact them.

use std::sync::LazyLock;

use super::json::learn_plain;
use super::rules::{End, Known, all_spans, discover, floor_char_boundary, render_redacted_spans};
use super::text::{LOOK_AHEAD_BYTES, MAX_TEXT_BYTES, Text};
use super::{NoopHook, RuleSet, Scope, TokenRule};
use crate::StoreResult;

static STD_RULES: LazyLock<RuleSet> = LazyLock::new(RuleSet::standard);

/// How much is shown of a text that is not read whole.
const CUT: usize = MAX_TEXT_BYTES - LOOK_AHEAD_BYTES;

// ---- what becomes of a text ---------------------------------------------------------------------------------

/// Fails with the place where the two part: the texts are too long to print.
fn assert_same(out: &str, expected: &str, at: &str) {
    if out != expected {
        let same = out.bytes().zip(expected.bytes()).take_while(|(a, b)| a == b).count();
        let near = |s: &str| {
            let from = floor_char_boundary(s, same.saturating_sub(60));
            s[from..floor_char_boundary(s, same + 100)].to_owned()
        };
        panic!("{at}: from byte {same} on\n     {:?}\nnot  {:?}", near(out), near(expected));
    }
}

/// What is shown of a long text, and how many bytes the note after it says are missing.
pub(super) fn split_note(out: &str) -> Option<(&str, usize)> {
    let (shown, note) = out.rsplit_once("[… ")?;
    Some((shown, note.strip_suffix(" more bytes not shown]")?.parse().ok()?))
}

/// `out` has all of `scrubbed`, or of a text that is too long its start and how much of `text` comes after that.
pub(super) fn assert_shown(out: &str, text: &str, scrubbed: &str, at: &str) {
    if text.len() <= MAX_TEXT_BYTES {
        return assert_same(out, scrubbed, at);
    }
    let (shown, missing) = split_note(out).unwrap_or_else(|| panic!("{at}: nothing says that the text is cut"));
    assert_same(shown, &scrubbed[..floor_char_boundary(scrubbed, shown.len())], at);
    let read = text.len() - missing;
    assert!((CUT - 3..=MAX_TEXT_BYTES).contains(&read), "{at}: {read} bytes are shown");
    // up to the next marker the rest is that of the text
    let rest = &scrubbed[shown.len()..];
    let same = rest.find("[REDACTED").unwrap_or(rest.len());
    assert!(text[read..].starts_with(&rest[..same]), "{at}: another number of bytes is missing");
    assert!(same < rest.len() || same == missing, "{at}: another number of bytes is missing");
}

/// What one pass over all of `text` makes of it, however long it is.
fn whole(text: &str, known: &Known) -> String {
    let found = discover(text, &mut known.scratch(), End::Whole);
    let spans = all_spans(text, &found, known, false);
    render_redacted_spans(text, text.len(), &spans).0
}

fn known(values: &[&str]) -> Known {
    let mut known = Known::new(&STD_RULES);
    values.iter().for_each(|value| known.learn(value, "SECRET"));
    known
}

/// What `text` becomes: the same as a text, in chunks, as a prefix, and as a string in a JSON line, in chunks too.
fn redacted(text: &str, known: Known, at: &str) -> String {
    let scope = Scope { known, ..Scope::with_rules(&STD_RULES) };
    let out = scope.apply_text(text).into_owned();
    let mut cursor = scope.new_plain_text_escape_cursor(true);
    let mut pulled = Vec::new();
    while let Some(chunk) = cursor.next_chunk(text, &scope, 10_007) {
        pulled.extend_from_slice(&chunk);
    }
    assert_same(&serde_json::from_slice::<String>(&pulled).unwrap(), &out, &format!("pull, {at}"));
    assert_same(&scope.scrub_text_windowed_prefix(text, usize::MAX, None, false), &out, &format!("prefix, {at}"));

    let line = |text: &str| serde_json::json!({ "content": [{ "text": text }] }).to_string();
    let (line, expected) = (line(text), line(&out));
    assert_same(&scope.scrub_line_with_hook(&line, &NoopHook).unwrap(), &expected, &format!("line, {at}"));
    let mut cursor = scope.new_json_scrub_cursor(&line, &NoopHook, true);
    let mut pulled = Vec::new();
    while let Some(chunk) = cursor.next_chunk(&line, &scope, &NoopHook, 4_099) {
        pulled.extend_from_slice(&chunk);
    }
    assert_same(std::str::from_utf8(&pulled).unwrap(), &expected, &format!("line in chunks, {at}"));
    out
}

/// Every way shows the start of what one pass over the whole text makes of it.
fn assert_head(text: &str, values: &[&str], at: &str) {
    let known = known(values);
    assert_shown(&redacted(text, self::known(values), at), text, &whole(text, &known), at);
}

/// The same where only the rest of the text would tell that something in the head is no credential.
fn assert_head_at_least(text: &str, values: &[&str], at: &str) -> String {
    let out = redacted(text, known(values), at);
    let (shown, _) = split_note(&out).unwrap_or_else(|| panic!("{at}: nothing says that the text is cut"));
    let whole = whole(text, &known(values));
    if !redacts_at_least(shown, &whole) {
        let same = shown.bytes().zip(whole.bytes()).take_while(|(a, b)| a == b).count();
        let near = |s: &str| s[floor_char_boundary(s, same.saturating_sub(200))..floor_char_boundary(s, same + 400)].to_owned();
        panic!("{at}: more is shown than of the whole text, which from byte {same} on is\n     {:?}\nnot  {:?}", near(&whole), near(shown));
    }
    out
}

/// Runs `test` for each of the cases, some at a time.
fn in_parallel<T: Send + Sync>(cases: Vec<T>, test: impl Fn(&T) + Sync) {
    let (cases, test) = (&cases, &test);
    std::thread::scope(|scope| {
        for thread in 0..8 {
            scope.spawn(move || cases.iter().skip(thread).step_by(8).for_each(test));
        }
    });
}

/// A long text with `text` in it so that the end of what is shown is `cut` bytes into it.
fn around_cut(text: &str, cut: usize) -> String {
    [&plain_lines(CUT.saturating_sub(cut).max(1)), text, "\n", &plain_lines(MAX_TEXT_BYTES)].concat()
}

// ---- texts --------------------------------------------------------------------------------------------------

fn make_b64_lines(num_lines: usize, line_len: usize, seed: usize) -> String {
    const ALPHA: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(num_lines * (line_len + 1));
    for row in 0..num_lines {
        for col in 0..line_len {
            let idx = (row.wrapping_mul(31) + col.wrapping_mul(7) + seed) % ALPHA.len();
            s.push(ALPHA[idx] as char);
        }
        s.push('\n');
    }
    s
}

/// A credential as text writes it, put together at run time: what names it, its value, and what follows.
struct Named {
    before: String,
    value: String,
    after: &'static str,
}

impl Named {
    fn text(&self) -> String {
        [self.before.as_str(), &self.value, self.after].concat()
    }
}

/// At least one credential for every rule with a capture group, some too short to be learned.
fn named_credentials() -> Vec<Named> {
    use base64ct::{Base64, Encoding};
    let named = |before: &str, value: &str, after| Named { before: before.into(), value: value.into(), after };
    let long = ["q7Rt", "Zk29", "Lm4x", "Vb8n"].concat();
    let short = ["a7", "b2c"].concat();
    let digest = ["a1b2", "c3d4"].concat().repeat(3);
    let samples = vec![
        named("postgres://svc:", &long, "@db.internal/app\n"),
        named("https://svc:", &short, "@db.internal/app\n"),
        named("", &token([20, 24, 22]), "\n"),
        named("Authorization: Bearer ", &long, "\n"),
        named("Authorization: Basic ", &Base64::encode_string(format!("svc:{long}").as_bytes()), "\n"),
        named("MY_CLIENT_SECRET=", &long, "\n"),
        named("client_secret \t=  '", &long, "'\n"),
        named("key = ", &long, "\n"),
        // a digest is a credential here only for the word before `key`, which the rule's match leaves out
        named("api key: ", &digest, "\n"),
        named("密码：", &short, "\n"),
        named("密钥为 ", &long, "\n"),
        named("token 是 ", &short, "\n"),
        named("Authorization: Token ", &long, "\n"),
        named("Cookie: sid=", &long, "\n"),
        named("password=", &["$q7#", &long].concat(), "\n"),
        named("db_pass=", &long, "\n"),
        named("tool --password ", &long, " -v\n"),
        named("sshpass -p ", &long, " ssh a\n"),
        named("curl -u svc:", &long, " https://db.internal/app\n"),
        named("machine db.internal login svc password ", &long, "\n"),
        named("https://a.example/pair/n1#", &[&long[..8], ".", &long, &long[..6], ".", &long.repeat(3)[..43]].concat(), "\n"),
    ];
    for rule in STD_RULES.rules.iter().filter(|r| r.re.captures_len() > 1) {
        assert!(
            samples.iter().any(|s| rule.re.captures(&s.text()).is_some_and(|c| c[1] == s.value)),
            "no credential for {}",
            rule.re
        );
    }
    samples
}

fn plain_lines(len: usize) -> String {
    let mut s = "plain words and nothing more\n".repeat(len / 29 + 1);
    s.truncate(len.saturating_sub(1));
    s.push('\n');
    s
}

/// Says `out` leaves nothing that `expected` has redacted: its text between markers is all in `expected`, in order.
/// A window that starts inside a name may redact more, where what turns a match away was before it.
fn redacts_at_least(out: &str, expected: &str) -> bool {
    static MARKER: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"\[REDACTED(?::[A-Z_]+)?\]").unwrap());
    let mut rest = expected;
    MARKER.split(out).all(|piece| match rest.find(piece) {
        Some(at) => {
            rest = &rest[at + piece.len()..];
            true
        }
        None => false,
    })
}

/// `text` as the string value of a field, `levels` times over.
fn inside_strings(text: &str, levels: usize) -> String {
    (0..levels).fold(text.to_owned(), |text, _| serde_json::json!({ "note": text }).to_string())
}

/// Letters only, five of them, and a phrase of them: no rule takes either for a secret.
fn word() -> String {
    ["hor", "se"].concat()
}

fn phrase() -> String {
    ["correct", &word(), "battery"].join(" ")
}

/// Text that the rules do take for one, after a name.
fn mixed() -> String {
    ["a7Rk", "b2c9", "Lm4x"].concat()
}

/// An object with the field `name`, `value` being spelled as JSON has it.
fn field(name: &str, value: &str) -> Named {
    Named { before: format!(r#"{{"n":[3, true], "{name}" : ""#), value: value.to_owned(), after: "\", \"ok\":null}" }
}

/// Fields that only their names give away, ones that the rules read otherwise, and ones whose value stays.
fn embedded_fields() -> Vec<Named> {
    let (word, phrase, mixed) = (word(), phrase(), mixed());
    vec![
        field("api_key", &["correct", &word].concat()),
        field("password", &phrase),
        field("password", &word),
        field("pass\\u0077ord", &word),
        field("client_secret", &format!(r#"{word} \"{phrase}\" \u00e9\ud83d\ude00\\"#)),
        field("password", ""),
        field("api_key", &mixed),
        field("key", &mixed.repeat(2)),
        // a reference but for the credential in it
        field("api_key", &["sk_", "live_", &mixed.repeat(2)].concat()),
        // these stay
        field("key", &word),
        field("max_tokens", &mixed),
        field("max_tokens", &phrase),
        field("api_key", "process.env.API_KEY"),
        field("password", "<password>"),
        field("token", "src/auth/token2.ts"),
        field("next_page_token", &["a1b2", "c3d4"].concat().repeat(4)),
        field("api_key", "[REDACTED:TOKEN]"),
        field("token", "data:image/png;base64,iVBORw0KGgo="),
    ]
}

fn armor(edge: &str) -> String {
    ["-----", edge, " PRIVATE ", "KEY-----"].concat()
}

/// A private key with `body` between its first and its last line.
fn key(body: &str) -> String {
    [&armor("BEGIN"), "\n", body, &armor("END")].concat()
}

/// A JSON Web Token whose parts have this many characters, put together from ones that make no secret's name.
fn token(parts: [usize; 3]) -> String {
    let chars = |n: usize| ["q7Rt", "Zk29", "_Lm4", "x-Vb"].concat().chars().cycle().take(n).collect::<String>();
    let start = ["ey", "J"].concat();
    [&start, &chars(parts[0] - 3), ".", &start, &chars(parts[1] - 3), ".", &chars(parts[2])].concat()
}

/// Writes the JSON of tool calls: records in a list, as an API returns them.
struct Records(u64);

impl Records {
    /// splitmix64: the same records on every run
    fn below(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((z ^ (z >> 31)) % n as u64) as usize
    }

    fn word(&mut self) -> &'static str {
        const WORDS: [&str; 16] = [
            "file", "change", "server", "client", "request", "index", "segment", "window", "buffer", "cursor", "record",
            "column", "handler", "module", "release", "the",
        ];
        WORDS[self.below(WORDS.len())]
    }

    fn record(&mut self) -> serde_json::Value {
        serde_json::json!({
            "id": self.below(1_000_000),
            "name": format!("{} {}", self.word(), self.word()),
            "path": format!("src/{}/{}.rs", self.word(), self.word()),
            "status": self.word(),
            "tags": [self.word(), self.word(), self.word()],
            "metrics": { "count": self.below(10_000), "ratio": self.below(1000) as f64 / 1000.0 },
            "owner": { "login": self.word(), "team": { "members": [{ "id": self.below(99), "role": self.word() }] } },
            "active": self.below(2) == 0,
            "parent": null,
        })
    }

    /// Valid nested JSON of about `len` bytes.
    fn dense(&mut self, len: usize) -> serde_json::Value {
        let (mut items, mut size) = (Vec::new(), 40);
        while size < len {
            let item = self.record();
            size += item.to_string().len() + 1;
            items.push(item);
        }
        serde_json::json!({ "total": items.len(), "items": items })
    }

    /// JSON of about `len` bytes whose strings are JSON, whose strings are JSON again.
    fn stringified(&mut self, len: usize) -> String {
        let (mut items, mut size) = (Vec::new(), 40);
        while size < len {
            let inner = self.dense(900).to_string();
            let middle = serde_json::json!({ "event": self.word(), "attempt": self.below(9), "payload": inner });
            let item = serde_json::json!({ "id": self.below(1_000_000), "body": middle.to_string() });
            size += item.to_string().len() + 1;
            items.push(item);
        }
        serde_json::json!({ "messages": items }).to_string()
    }
}

// ---- credentials about the cut --------------------------------------------------------------------------------

#[test]
fn audit_03_named_credentials_survive_every_split_in_escaped_json_strings() {
    // JSON writes each line's end in two bytes, so raw and decoded offsets differ.
    in_parallel(named_credentials(), |named| {
        for cut in (0..named.before.len() + 6).step_by(7) {
            assert_head(&around_cut(&format!("\n\n{}", named.text()), cut + 2), &[], &format!("{:?}, cut {cut} bytes in", named.before));
        }
    });
}

#[test]
fn audit_03_a_context_inside_another_value_is_not_split_from_it() {
    // The secret's value is the URL's scheme: without its field the scheme would be left.
    let text = ["client_secret=", "abcd", "ef12", "://svc:", "a7", "b2c", "@db.internal/app\n"].concat();
    in_parallel((0..text.len()).step_by(3).collect(), |&cut| {
        assert_head(&around_cut(&text, cut), &[], &format!("cut {cut} bytes in"));
    });
}

#[test]
fn audit_03_long_strings_are_scrubbed_through_every_scope_entry_point() {
    // Too short to be learned, so nothing but the match itself redacts it.
    let (name, value) = ("密码：", ["a7", "b2c"].concat());
    let head = plain_lines(CUT - 4_000);
    let tail = plain_lines(260 * 1024);
    let text = [&head, name, &value, "\n", &tail].concat();
    let expected = [&head, name, "[REDACTED:PASSWORD]\n", &tail].concat();
    let mut scope = Scope::with_rules(&STD_RULES);
    scope.discover_text(&text);
    assert!(scope.known.entries().is_empty());
    assert_shown(&redacted(&text, scope.known, "a password"), &text, &expected, "a password");
}

#[test]
fn audit_03_values_longer_than_the_look_ahead_are_redacted() {
    use base64ct::{Base64, Encoding};
    let part = ["q7Rt", "Zk29"].concat();
    let long = part.repeat((LOOK_AHEAD_BYTES + 40_000) / part.len());
    let basic = Base64::encode_string(format!("svc:{long}").as_bytes());
    let api_key = ["see s", "k-"].concat();
    let cases = vec![
        ("a field's value", "client_secret=", long.clone(), "\n"),
        ("a Bearer credential", "Authorization: Bearer ", long.clone(), "\n"),
        ("a Basic credential", "Authorization: Basic ", basic, "\n"),
        ("a URL's password", "https://svc:", long.clone(), "@db.internal/app\n"),
        ("an API key", api_key.as_str(), long.clone(), "\n"),
    ];
    in_parallel(cases, |(case, before, value, after)| {
        // it ends in the look-ahead, or far behind it
        for cut in [0, 1, before.len(), before.len() + 1, 30_000, 60_000] {
            let at = format!("{case}, cut {cut} bytes in");
            let text = around_cut(&[before, value.as_str(), after].concat(), before.len() + cut);
            let out = assert_head_at_least(&text, &[], &at);
            assert!(!out.contains(&part), "{at}: some of the value is shown");
        }
    });
}

#[test]
fn audit_03_names_further_from_the_value_than_the_look_ahead_show_none_of_it() {
    let value = ["a7Rk", "b2c9"].concat();
    let gap = " ".repeat(LOOK_AHEAD_BYTES + 5_000);
    let user = "svc-".repeat(gap.len() / 4);
    let cases = vec![
        ("a field and blanks", format!("client_secret={gap}"), "\n"),
        ("a scheme and blanks", format!("Authorization: Bearer {gap}"), "\n"),
        ("a URL's long user", format!("https://{user}:"), "@db.internal/app\n"),
    ];
    in_parallel(cases, |(case, before, after)| {
        for cut in [0, 30, before.len() / 2, before.len() - 1, before.len() + 3] {
            let text = around_cut(&[before, &value, *after].concat(), cut);
            let out = assert_head_at_least(&text, &[], case);
            assert!(!out.contains(&value), "{case}, cut {cut} bytes in: the value is shown");
        }
    });
}

#[test]
fn audit_03_long_runs_after_a_name_with_no_value_pass_unchanged() {
    let run = |c: &str| c.repeat(300 * 1024 / c.len());
    let cases = vec![
        ("a blob with a name in it", format!("blob {}token{} end", run("Ab9_"), run("q7-Z"))),
        ("names alone", format!("{}\n", run("token"))),
        ("zeros after a letter", format!("call 0x{} end", run("0"))),
        ("a rule after a title", format!("Title{}\n", run("-"))),
        ("a name and blanks", format!("the password{}is not here\n", run(" "))),
        ("a field and blanks", format!("password:{}\nnext line\n", run(" "))),
        ("a page and prose", format!("https://example.org{}\n", run("中文"))),
        ("a CJK name and blanks", format!("密码：{}\n", run(" "))),
    ];
    in_parallel(cases, |(case, text)| {
        let mut learned = Known::new(&STD_RULES);
        learn_plain(text, &mut learned);
        assert!(learned.entries().is_empty(), "{case}");
        assert_shown(&redacted(text, learned, case), text, text, case);
    });
}

// ---- fields and strings of JSON --------------------------------------------------------------------------------

#[test]
fn audit_21_fields_survive_every_split_at_the_cut() {
    // in the text, and in strings inside strings
    let cases = embedded_fields().into_iter().flat_map(|named| [(0, 9), (1, 17), (2, 41), (3, 97)].map(|by| (named.text(), by)));
    in_parallel(cases.collect(), |(text, (levels, step))| {
        let text = inside_strings(text, *levels);
        for cut in (0..=text.len()).step_by(*step) {
            assert_head(&around_cut(&text, cut), &[], &format!("{text:.300}, cut {cut} bytes in"));
        }
    });
}

#[test]
fn audit_21_a_secret_value_longer_than_the_look_ahead_becomes_one_marker() {
    // with quotes in it, so that each level of strings writes it in another way
    let part = format!("{} \"{}\" ", phrase(), word());
    in_parallel(vec![(0, 1), (0, 5), (1, 2), (2, 2)], |&(levels, len)| {
        let secret = part.repeat(len * LOOK_AHEAD_BYTES / part.len() + 1);
        let object = serde_json::json!({ "n": 1, "password": secret, "next": { "token": word() } }).to_string();
        let object = inside_strings(&object, levels);
        for cut in [60, 40_000] {
            let at = format!("{len} times the look-ahead, {levels} strings deep, cut {cut} bytes in");
            let text = around_cut(&object, cut);
            let out = assert_head_at_least(&text, &[], &at);
            assert!(!out.contains("battery") && out.matches("[REDACTED").count() == 1, "{at}");
        }
    });
}

#[test]
fn audit_21_documents_longer_than_the_head_are_read_by_their_keys() {
    // no rule finds anything here, so that both ways to read an unfinished document agree
    let item = |i: usize| {
        serde_json::json!({
            "id": i, "password": phrase(), "about": "plain words", "auth": { "token": word() },
            "max_tokens": word(), "secret": "<secret>", "body": serde_json::json!({ "api_key": word() }).to_string(),
        })
    };
    let list = serde_json::Value::from((0..1_700).map(item).collect::<Vec<_>>());
    let map: serde_json::Map<_, _> = (0..1_700).map(|i| (format!("item {i}"), item(i))).collect();
    let flat = (0..5_000).map(|i| format!(r#""password_{i}":"{}","n{i}":"plain words""#, phrase()));
    let flat = format!("{{{}}}", flat.collect::<Vec<_>>().join(","));
    let texts = [("a list", list.to_string()), ("a map", serde_json::Value::from(map).to_string()), ("fields", flat)];
    in_parallel(texts.into_iter().flat_map(|text| (0..3).map(move |levels| (text.clone(), levels))).collect(), |((case, text), levels)| {
        let text = ["see ", &inside_strings(text, *levels), "\n", &plain_lines(9_000)].concat();
        assert!(text.len() > MAX_TEXT_BYTES);
        let at = format!("{case}, {levels} strings deep");
        assert_head(&text, &[], &at);
    });
}

#[test]
fn audit_21_hostile_text_is_read_in_bounded_time() {
    let len = MAX_TEXT_BYTES + 4_321;
    let run = |s: &str| s.repeat(len / s.len() + 1);
    let value = "a1b2c3d4".repeat(3);
    let cases = vec![
        ("quotes", run("\"")),
        ("backslashes", run("\\")),
        ("braces", run("{")),
        ("URLs with passwords", run("s://u:pw1x@h,")),
        ("cookies", run(&format!("-Hcookie:a={value}; "))),
        ("key headers", run(&format!("{}\n", armor("BEGIN")))),
    ];
    in_parallel(cases, |(case, text)| {
        let started = std::time::Instant::now();
        let mut learned = Known::new(&STD_RULES);
        learn_plain(text, &mut learned);
        let out = redacted(text, learned, case);
        assert!(split_note(&out).is_some_and(|(shown, _)| shown.len() <= CUT), "{case}");
        assert!(started.elapsed().as_secs() < 60, "{case} took {:?}", started.elapsed());
    });
}

/// 256 KiB of each ordinary credential kind, dense in finds, runs in bounded time across both passes.
#[test]
fn dense_256kib_texts_of_every_ordinary_kind_finish_in_bounded_time() {
    let fill = |unit: &str| {
        let mut s = unit.repeat(MAX_TEXT_BYTES / unit.len() + 1);
        s.truncate(floor_char_boundary(&s, MAX_TEXT_BYTES));
        s
    };
    let k = ["sk-", "proj-", "a7Rk", "b2c9", "Lm4x", "Vt8q", "Zn3w", "Hd6p"].concat();
    let ghp = ["gh", "p_", "0123456789abcdef0123456789abcdef"].concat();
    let jwt = token([24, 24, 24]);
    let val = ["a7Rk", "b2c9", "Lm4x", "Vt8q"].concat();
    let pem = format!("{}\n", key(&make_b64_lines(3, 64, 5)));
    let cases = vec![
        ("api keys", fill(&format!("key {k} {ghp}\n"))),
        ("jwts", fill(&format!("tok {jwt}\n"))),
        ("url passwords", fill(&format!("https://svc:{val}@db.internal/app\n"))),
        ("authorization headers", fill(&format!("Authorization: Bearer {val}\nAuthorization: Token {val}\n"))),
        ("cookies", fill(&format!("Cookie: sid={val}; theme=dark\n"))),
        ("env assignments", fill(&format!("DB_PASSWORD={val}\nSERVICE_X_KEY={val}\npassword=${val}!\n"))),
        ("command lines", fill(&format!("mysql --password {val} -u root\nsshpass -p {val} ssh h\ncurl -u a:{val} https://h\n"))),
        ("quoted json fields", fill(&format!("{{\"password\":\"{}\"}}\n", word()))),
        ("escaped json fields", fill(&format!("{{\\\"password\\\":\\\"{}\\\"}}\n", word()))),
        ("private keys", fill(&pem)),
        ("cjk secrets", fill(&format!("密码：{val}\n密钥：{}\n", "9f8e7d6c".repeat(4)))),
    ];
    in_parallel(cases, |(kind, text)| {
        let started = std::time::Instant::now();
        let mut scope = Scope::with_rules(&STD_RULES);
        scope.discover_text(text);
        let out = scope.apply_text(text);
        assert!(out.contains("[REDACTED"), "{kind} produced no redaction");
        assert!(started.elapsed().as_secs() < 30, "{kind} took {:?}", started.elapsed());
    });
}

#[test]
fn audit_21_a_long_secret_value_that_breaks_off_inside_an_escape_is_redacted() {
    // a log that keeps only the start of a document cuts it anywhere, so in an escape too
    let secret = format!("{} ", phrase()).repeat(70_000 / 22);
    in_parallel((0..3).collect(), |&levels| {
        for end in ["", "\\", "\\u00", "\\ud83d\\ude0"] {
            let cut = |text: String| {
                let quoted = serde_json::to_string(&text).unwrap();
                format!("{{\"note\":{}", &quoted[..quoted.len() - 1])
            };
            let object = (0..levels).fold(format!("{{\"password\":\"{secret}{end}"), |text, _| cut(text));
            // it breaks off after the head
            let at = format!("{levels} strings deep, cut after {end:?}");
            let text = [&plain_lines(CUT - 200), &object, "\n", &plain_lines(MAX_TEXT_BYTES)].concat();
            let out = redacted(&text, known(&[]), &at);
            assert!(!out.contains("battery"), "{at}: the value is left");
        }
    });
}

#[test]
fn audit_21_a_long_private_key_in_a_secret_field_becomes_one_marker_in_every_pass() {
    in_parallel((0..3).flat_map(|levels| [900, 1_600].map(|lines| (levels, lines))).collect(), |&(levels, lines)| {
        let key = key(&make_b64_lines(lines, 64, 7));
        let object = inside_strings(&serde_json::json!({ "private_key": key, "ok": 1 }).to_string(), levels);
        for cut in [30, 300, 50_000] {
            let at = format!("a key of {} bytes, {levels} strings deep, cut {cut} bytes in", key.len());
            let text = around_cut(&object, cut);
            learn_plain(&text, &mut Known::new(&STD_RULES));
            let out = assert_head_at_least(&text, &[], &at);
            assert!(make_b64_lines(lines, 64, 7).lines().all(|line| !out.contains(line)), "{at}");
        }
    });
}

#[test]
fn audit_21_long_runs_after_a_name_with_no_value_pass_unchanged_in_strings_too() {
    // there is no field here: in plain text these pass, and so they have to in nested JSON
    let run = |unit: &str| unit.repeat(2 * LOOK_AHEAD_BYTES / unit.len());
    let cases = [
        ("a blob with a name in it", format!("blob {}token{} end", run("Ab9_"), run("q7-Z"))),
        ("names alone", run("token")),
        ("a name and blanks", format!("the password{}is not here", run(" "))),
        ("a page and prose", format!("https://example.org{}", run("中文"))),
    ];
    in_parallel(cases.into_iter().flat_map(|case| (0..3).map(move |levels| (case.clone(), levels))).collect(), |((case, value), levels)| {
        let text = [&plain_lines(20_000), &inside_strings(value, *levels), "\n", &plain_lines(MAX_TEXT_BYTES)].concat();
        assert_shown(&redacted(&text, known(&[]), case), &text, &text, &format!("{case}, {levels} strings deep"));
    });
}

// ---- private keys and tokens -----------------------------------------------------------------------------------

/// Keys in the shapes that their lines can have, of about 100 KB and short ones.
fn ended_keys() -> Vec<(&'static str, String)> {
    let lines = |n: usize, seed: usize| make_b64_lines(n, 64, seed);
    let other = format!("{}\n", "!".repeat(64));
    vec![
        ("one line", key(&make_b64_lines(1, 100_000, 3))),
        ("a line of other characters", key(&[lines(700, 1), other.clone(), lines(850, 2)].concat())),
        ("line breaks escaped twice", key(&lines(1_550, 5)).replace('\n', "\\\\n")),
        ("an armor header and a checksum", key(&["Version: 1\nComment: none\n\n", &lines(1_550, 4), "Ab1=\n=xYz9\n"].concat())),
        ("3 KiB with a line of other characters", key(&[lines(20, 1), other, lines(25, 2)].concat())),
    ]
}

#[test]
fn audit_42_a_key_with_an_end_line_is_one_marker_wherever_the_head_ends() {
    in_parallel(ended_keys().into_iter().flat_map(|key| (0..=2).map(move |levels| (key.clone(), levels))).collect(), |((case, key), levels)| {
        let text = inside_strings(&format!("{key}\nthen client_secret={}\n", mixed()), *levels);
        let (begin, end) = (text.find(&armor("BEGIN")).unwrap(), text.find(&armor("END")).unwrap());
        // the end of what is shown, and that of the head, in the header, in the lines and in the END line
        for cut in [begin + 9, begin + 60, end / 2, end + 9, end + 40, (begin + 9).saturating_sub(LOOK_AHEAD_BYTES), end.saturating_sub(LOOK_AHEAD_BYTES - 9)] {
            let at = format!("{case}, {levels} strings deep, cut {cut} bytes in");
            let out = assert_head_at_least(&around_cut(&text, cut), &[], &at);
            assert!(!out.contains(&make_b64_lines(1, 64, 5)[..40]) && !out.contains(&"!".repeat(64)), "{at}: a line is shown");
            assert!(out.matches("[REDACTED").count() <= 2, "{at}");
        }
    });
}

#[test]
fn audit_42_an_end_line_belongs_to_the_first_header_before_it() {
    let (short, long) = (make_b64_lines(30, 64, 1), make_b64_lines(1_550, 64, 2));
    let begin = armor("BEGIN");
    let cases = vec![
        ("a second header before the END line", key(&[&short, "\n", &begin, "\n", &long].concat())),
        ("a second header far from the first", key(&[&long, "\n", &begin, "\n", &short].concat())),
        ("two long keys", [&key(&long), "\n", &key(&long)].concat()),
        ("two long keys with nothing between", [key(&long), key(&long)].concat()),
        ("an END line and a key", [&armor("END"), "\n", &key(&long)].concat()),
        ("a header with the END line right after it", [&begin, &armor("END"), "\n", &long, &armor("END")].concat()),
    ];
    in_parallel(cases, |(case, text)| {
        for levels in 0..=1 {
            let text = inside_strings(&format!("{text}\nclient_secret={}\n", mixed()), levels);
            for cut in [100, 5_000, 100_000] {
                assert_head_at_least(&around_cut(&text, cut), &[], &format!("{case}, {levels} strings deep, cut {cut} bytes in"));
            }
        }
    });
}

#[test]
fn audit_42_a_key_without_an_end_line_ends_with_its_lines() {
    let begin = armor("BEGIN");
    let (lines, line) = (make_b64_lines(300, 64, 2), |n: usize| make_b64_lines(1, n, 3));
    let cases = vec![
        ("lines", format!("{begin}\n{lines}and then words\n")),
        ("lines and a short one", format!("{begin}\n{lines}Ab1=\nand then words\n")),
        ("lines and a word", format!("{begin}\n{lines}Done\nand then words\n")),
        ("lines and a longer one", format!("{begin}\n{lines}{}{lines}", line(76))),
        ("lines and other characters", format!("{begin}\n{lines}{}\n{lines}", "!".repeat(64))),
        ("escaped line breaks", format!("{begin}\\n{} and then words\n", lines.replace('\n', "\\n"))),
        ("one line that a quote ends", format!("{begin}\n{}' and then words\n", line(30_000).trim_end())),
        ("one line that is none", format!("{begin}\n{}! and then words\n", line(30_000).trim_end())),
        ("words", format!("{begin} is how one starts, and this is how it goes on\n")),
    ];
    in_parallel(cases, |(case, text)| {
        let text = [text, "client_secret=", &mixed(), "\n"].concat();
        for cut in [0, 10, begin.len() + 1, 4_000, text.len() + 50] {
            assert_head(&around_cut(&text, cut), &[], &format!("{case}, cut {cut} bytes in"));
        }
    });
}

#[test]
fn audit_42_a_token_longer_than_the_look_ahead_is_one_marker() {
    let sizes = [[70_000, 40, 43], [40, 70_000, 43], [40, 300, 70_000], [70_000, 70_000, 342]];
    let cases = [
        ("see ", " there"),
        ("Authorization: Bearer ", ", then"),
        ("client_secret = '", "', then"),
        ("https://svc:", "@db.internal/app"),
        ("client_secret=", "/more there"),
        ("密钥为 ", " there"),
    ];
    in_parallel(cases.into_iter().enumerate().collect(), |&(i, (before, after))| {
        for (j, parts) in sizes.into_iter().enumerate() {
            let levels = (i + j) % 3;
            let text = inside_strings(&format!("{before}{}{after}\nthen", token(parts)), levels);
            let start = text.find(&["ey", "J"].concat()).unwrap();
            for cut in [start + 1, start + 40_000] {
                let at = format!("{parts:?} after {before:?}, {levels} strings deep, cut {cut} bytes in");
                let out = redacted(&around_cut(&text, cut), known(&[]), &at);
                assert_eq!(out.matches("[REDACTED").count(), 1, "{at}");
                assert!(!out.contains(&token(parts)[5..40]), "{at}: some of it is shown");
            }
        }
    });
}

#[test]
fn audit_42_what_only_starts_like_a_token_passes_unchanged() {
    let start = ["ey", "J"].concat();
    let long = &token([9_000, 40, 43])[..9_000];
    let cases = vec![
        ("one part", format!("{long} end")),
        ("a second part that is none", format!("{long}.{}. end", &long[3..])),
        ("no third part", format!("{long}.{long} end")),
        ("a short third part", format!("{long}.{long}.abc12 end")),
        ("a token inside a word", format!("x{}", token([9_000, 9_000, 43]))),
        ("another case", token([9_000, 9_000, 43]).replacen(&start, &start.to_uppercase(), 1).replace(&format!(".{start}"), ".")),
    ];
    in_parallel(cases, |(case, text)| {
        for levels in 0..3 {
            for cut in [0, 2_000, 9_030] {
                let text = around_cut(&inside_strings(&format!(" {text}\n"), levels), cut);
                assert!(whole(&text, &known(&[])) == text, "{case}");
                assert_head(&text, &[], &format!("{case}, {levels} strings deep, cut {cut} bytes in"));
            }
        }
    });
}

#[test]
fn audit_42_a_token_after_a_letter_that_folds_into_ascii_is_redacted_wherever_the_head_ends() {
    let start = ["ey", "J"].concat();
    let token = token([6_144, 40, 43]);
    in_parallel(vec!["\u{212a}", "\u{17f}", " "], |other| {
        for before in [format!("x{start}abcdefgh"), format!("x{start}abcdefgh.{start}abcdefgh")] {
            for cut in [0, before.len(), before.len() + 5, 3_000, 6_200] {
                assert_head(&around_cut(&format!("{before}{other}{token} end"), cut), &[], &format!("{other:?}, cut {cut} bytes in"));
            }
        }
    });
}

/// A header with no key lines after it only names a key.
#[test]
fn audit_42_a_string_that_only_names_a_header_keeps_its_rest() {
    let begin = armor("BEGIN");
    let words = plain_lines(80_000);
    let cases = vec![
        ("a sentence", format!("The file starts with {begin} as the manual says. {}", words.replace('\n', " "))),
        ("a sentence, then lines", format!("The file starts with {begin} as the manual says.\n{words}")),
        ("the header on a line", format!("{begin}\nis the first line.\n{words}")),
        ("lines like those of an encrypted key", format!("{begin}\nProc-Type: 4,ENCRYPTED\nDEK-Info: none\n\nand so on.\n{words}")),
        ("many headers", format!("{begin} or {begin}\n\n{begin} {words}{begin}\n")),
        ("links and paths", format!("Starts with {begin} there.\n- https://example.com/docs/security/keys/formats/encoding/of/private/keys\n{words}")),
        ("code", format!("const START = \"{begin}\";\nif (!pem.startsWith(START)) {{\n  return 1;\n}}\n{words}")),
    ];
    in_parallel(cases, |(case, note)| {
        for levels in 0..=2 {
            let text = inside_strings(note, levels);
            let header = text.find(&begin).unwrap();
            for cut in [header + 1, header + begin.len(), header + begin.len() + 2, header + 40_000] {
                let text = around_cut(&text, cut);
                assert!(whole(&text, &known(&[])) == text, "{case}");
                assert_head(&text, &[], &format!("{case}, {levels} strings deep, cut {cut} bytes in"));
            }
        }
    });
}

// ---- the head rule ---------------------------------------------------------------------------------------------

/// A credential for every rule and one that only its field, its place in the scope or its lines give away: what is before
/// it, the credential, what stands for it, and what comes after it.
fn every_kind() -> Vec<[String; 4]> {
    let of = |parts: [&str; 4]| parts.map(str::to_owned);
    let mut all: Vec<[String; 4]> = Vec::new();
    for named in named_credentials() {
        let text = named.text();
        let (from, to) = (named.before.len(), named.before.len() + named.value.len());
        let scrubbed = whole(&text, &known(&[]));
        let marker = &scrubbed[from..scrubbed.len() - (text.len() - to)];
        all.push(of([&named.before, &named.value, marker, named.after]));
    }
    let (upper, mixed) = ("Q7R2T5W8".repeat(2), "q7RtZk29".repeat(7));
    for start in [
        ["s", "k-"], ["or_", "sk_"], ["gh", "p_"], ["github_", "pat_"], ["gl", "pat-"], ["xox", "b-"], ["sk_", "live_"], ["h", "f_"],
        ["gs", "k_"], ["xa", "i-"], ["py", "pi-"],
    ] {
        all.push(of(["see ", &[&start.concat(), &mixed[..]].concat(), "[REDACTED:API_KEY]", " there\n"]));
    }
    for value in [
        [&["AI", "za"].concat(), &mixed[..35]].concat(),
        [&["AK", "IA"].concat(), &upper[..]].concat(),
        [&["np", "m_"].concat(), &mixed[..36]].concat(),
        [&["dop_", "v1_"].concat(), &"0a1b2c3d".repeat(8)[..]].concat(),
        [&["S", "G."].concat(), &mixed[..22], ".", &mixed[..43]].concat(),
    ] {
        all.push(of(["see ", &value, "[REDACTED:API_KEY]", " there\n"]));
    }
    for rule in &STD_RULES.rules {
        let found = all.iter().any(|[before, value, _, after]| rule.re.is_match(&[&before[..], value, after].concat()));
        assert!(found || rule.kind == "PRIVATE_KEY", "no credential for {}", rule.re);
    }
    let lines = make_b64_lines(3, 64, 5);
    all.push(of(["see\n", &key(&lines), "[REDACTED:PRIVATE_KEY]", "\nand so on\n"]));
    all.push(of(["see\n", [&armor("BEGIN"), "\n", lines.trim_end()].concat().as_str(), "[REDACTED:PRIVATE_KEY]", "\nand so on\n"]));
    all.push(of(["{\"n\":1,\"password\":\"", &phrase(), "[REDACTED]", "\"} there\n"]));
    all.push(of(["say ", "handler module", "[REDACTED:SECRET]", ", then\n"]));
    all
}

#[test]
fn audit_46_a_secret_of_every_kind_is_gone_at_every_offset_about_the_cut_and_the_end_of_the_head() {
    in_parallel(every_kind(), |[before, value, marker, after]| {
        let scope = Scope { known: known(&["handler module"]), ..Scope::with_rules(&STD_RULES) };
        let text = [&before[..], value, after].concat();
        let scrubbed = [&before[..], marker, after].concat();
        for end in [CUT, MAX_TEXT_BYTES] {
            for cut in 0..=text.len() + 1 {
                let around = |text: &str| [&plain_lines(end - cut), text, &plain_lines(MAX_TEXT_BYTES)].concat();
                let (text, scrubbed) = (around(&text), around(&scrubbed));
                let out = scope.apply_text(&text);
                assert_shown(&out, &text, &scrubbed, &format!("a value after {before:?}, {end} is {cut} bytes in"));
            }
        }
    });
}

#[test]
fn audit_46_a_key_whose_end_line_is_about_the_end_of_the_head_or_far_behind_it_shows_no_line() {
    let edge = armor("END").len() + 3;
    // laid out so that only the END line tells that it is a key
    let lines: String = make_b64_lines(40, 64, 5).lines().map(|line| format!("> {line}\n")).collect();
    let mut cases: Vec<(usize, usize)> = (0..edge).map(|more| (0, more)).collect();
    cases.extend([300_000, 1_500_000].into_iter().flat_map(|far| [(far, 0), (far, 7)]));
    in_parallel(cases, |&(far, more)| {
        // the END line starts so many bytes before the end of the head, or after it
        let body = lines.clone() + &plain_lines(LOOK_AHEAD_BYTES + 500 - armor("BEGIN").len() - 1 - more - lines.len() + far);
        let key = key(&body);
        for levels in 0..=2 {
            let text = |key: &str| {
                let object = inside_strings(key, levels);
                let start = plain_lines(CUT - 500 - object.find(['-', '[']).unwrap_or(0).min(40));
                [&start, &object, " there\n", &plain_lines(9_000)].concat()
            };
            let at = format!("{far} bytes behind the head, {more} more, {levels} strings deep");
            let out = redacted(&text(&key), known(&[]), &at);
            assert!(lines.lines().all(|line| !out.contains(&line[2..40])), "{at}: a line is shown");
            let (shown, missing) = split_note(&out).unwrap();
            assert!(shown.contains("[REDACTED:PRIVATE_KEY]"), "{at}");
            if levels == 0 {
                // the marker stands for all through the END line, or through the end of the head if that comes first
                assert!(shown.ends_with("[REDACTED:PRIVATE_KEY]"), "{at}");
                let text = text(&key);
                let end = text.find(&armor("END")).unwrap() + armor("END").len();
                assert_eq!(missing, text.len() - end.min(MAX_TEXT_BYTES), "{at}");
            }
        }
    });
}

#[test]
fn audit_46_an_end_line_with_escapes_in_the_rest_is_found_too() {
    let lines: String = make_b64_lines(40, 64, 5).lines().map(|line| format!("> {line}\n")).collect();
    let object = serde_json::json!({ "note": key(&[&lines, &plain_lines(300_000)].map(String::as_str).concat()) }).to_string();
    for text in [object.replace("-----END", "\\u002d\\u002d---END"), inside_strings(&object, 2)] {
        let out = redacted(&[&plain_lines(1_000), &text, "\n"].concat(), known(&[]), "an END line with escapes");
        assert!(lines.lines().all(|line| !out.contains(&line[2..40])) && out.contains("[REDACTED:PRIVATE_KEY]"));
    }
}

#[test]
fn audit_46_a_known_value_longer_than_the_look_ahead_is_found_by_its_start() {
    let value = plain_lines(LOOK_AHEAD_BYTES + 9_000).replace("plain", "secret").trim_end().to_owned();
    for (before, is_shown) in [("say ", false), ("say x", true)] {
        for cut in [5, 40_000] {
            let text = around_cut(&format!("{before}{value}, then"), cut);
            let out = redacted(&text, known(&[&value]), "a long known value");
            assert_eq!(out.contains("secret words"), is_shown && cut > 5, "after {before:?}, cut {cut} bytes in");
        }
    }
}

/// A credential right before the header of a private key takes the start of the header for its own end.
fn before_a_key() -> Vec<(&'static str, String, String)> {
    let (value, token) = (mixed().repeat(2), token([24, 32, 20]));
    vec![
        ("a field's value", "client_secret=".to_owned(), value.clone()),
        ("a field's value in quotes", "\"api_key\": \"".to_owned(), value.clone()),
        ("a JSON Web Token", "see ".to_owned(), token.clone()),
        ("a bearer value", "Authorization: Bearer ".to_owned(), value.clone()),
        ("a bearer token", "Authorization: Bearer ".to_owned(), token),
        ("an API key", "see ".to_owned(), ["s", "k-", &value].concat()),
        ("a name in Chinese", "密钥为 ".to_owned(), value),
    ]
}

#[test]
fn audit_46_a_private_key_right_after_another_credential_is_hidden_with_it() {
    let lines = make_b64_lines(25, 64, 5);
    let open = [&armor("BEGIN"), "\n", lines.trim_end()].concat();
    in_parallel(before_a_key(), |(case, before, value)| {
        for (key, ended) in [(key(&lines), true), (open.clone(), false)] {
            let texts = |secret: &str| {
                let text = format!("see\n{before}{secret}\nand so on\n");
                [text.clone(), inside_strings(&text, 1), inside_strings(&text, 2), serde_json::json!({ "list": ["x", { "note": text }] }).to_string()]
            };
            let (texts, scrubbed) = (texts(&[value.as_str(), &key].concat()), texts("[REDACTED:PRIVATE_KEY]"));
            for (i, (text, scrubbed)) in texts.iter().zip(&scrubbed).enumerate() {
                let at = format!("{case}, ended: {ended}, in text {i}");
                assert_same(&redacted(text, known(&[]), &at), scrubbed, &at);
                // and in a long text, with the cut in the one and in the other
                for cut in [10, text.find(&armor("BEGIN")).unwrap() + 7, text.len() - 60] {
                    let (text, scrubbed) = (around_cut(text, cut), around_cut(scrubbed, cut));
                    let out = redacted(&text, known(&[]), &at);
                    assert!(lines.lines().all(|line| !out.contains(line)) && !out.contains(value), "{at}, cut {cut} bytes in");
                    if cut > 60 {
                        assert!(split_note(&out).unwrap().0.contains("[REDACTED:PRIVATE_KEY]"), "{at}, cut {cut} bytes in");
                    }
                    assert_shown(&out, &text, &whole(&text, &known(&[])), &at);
                    assert_same(&whole(&text, &known(&[])), &[&plain_lines(CUT - cut), &scrubbed[CUT - cut..]].concat(), &at);
                }
            }
        }
    });
}

/// A text that was redacted before RULES_VERSION 18 may have a marker for a value and the start of a key's header, and the
/// rest of the header and the key after it. The marker stands for the dashes and BEGIN then.
#[test]
fn audit_46_a_key_right_after_an_image_is_hidden() {
    let lines = make_b64_lines(25, 64, 5);
    let cases = [key(&lines), [&armor("BEGIN"), "\n", lines.trim_end()].concat(), key(&lines).replace("PRIVATE KEY", "RSA PRIVATE KEY")];
    in_parallel(cases.into(), |key| {
        for image in ["data:image/png;base64,QUJD".to_owned(), "data:image/svg+xml,a--b-".to_owned(), format!("data:image/png;base64,{}", "q7Rt".repeat(20_000))] {
            for (before, after) in [("see ", "\nthere\n"), ("", ""), ("![i](", "\n)\n"), ("client_secret=", "\n")] {
                for levels in 0..=2 {
                    let text = |key: &str| inside_strings(&[before, &image, key, after].concat(), levels);
                    let at = format!("{:.30} after {before:?}, {levels} strings deep", image);
                    let (text, scrubbed) = (text(key), text("[REDACTED:PRIVATE_KEY]"));
                    if text.len() <= 20_000 || before == "see " {
                        assert_same(&redacted(&text, known(&[]), &at), &scrubbed, &at);
                        let out = redacted(&around_cut(&text, text.len() - 300), known(&[]), &at);
                        assert!(lines.lines().all(|line| !out.contains(line)), "{at}: a line is shown");
                    }
                }
            }
        }
    });
    // a certificate, and an image that only ends like that
    for text in [format!("see data:image/png;base64,QUJD-----BEGIN CERTIFICATE-----\n{lines}"), "data:image/png;base64,QUJD-----BEGIN".to_owned(), "data:image/png,-----BEGIN and more".to_owned()] {
        assert_same(&redacted(&text, known(&[]), "no key"), &text, "no key");
    }
}

#[test]
fn audit_46_overlapping_finds_have_one_marker_over_all_of_them() {
    let known = known(&["plain words and more", "and more of it, too", "more of it"]);
    let marker = "[REDACTED:SECRET]";
    let url = format!("https://svc:{}", mixed());
    for (text, expected) in [
        // known values, one that starts in another and goes on after it, and one inside
        ("see plain words and more of it, too: ok".to_owned(), format!("see {marker}: ok")),
        ("see plain words and more, or more of it".to_owned(), format!("see {marker}, or {marker}")),
        // a known value and a find of the rules
        (format!("client_secret={} and more of it, too", mixed()), format!("client_secret={marker} {marker}")),
        // of two that start together the longer names the kind, as before
        (["api_key=s", "k-", &mixed().repeat(2), "/x"].concat(), format!("api_key={marker}")),
        ([&url, "@db.internal"].concat(), "https://svc:[REDACTED:PASSWORD]@db.internal".to_owned()),
        // what is kept is kept, and what starts in it is no credential
        ("see data:image/png;base64,QUJD/plain and more".to_owned(), "see data:image/png;base64,QUJD/plain and more".to_owned()),
        (format!("[REDACTED:TOKEN]{} end", mixed()), format!("[REDACTED:TOKEN]{} end", mixed())),
    ] {
        assert_same(&whole(&text, &known), &expected, &text);
    }
    let spans = |all: &[(usize, usize, &'static str)]| all.iter().map(|&(a, b, kind)| super::rules::Span::new(a, b, kind)).collect::<Vec<_>>();
    let merged = |all: &[(usize, usize, &'static str)]| super::rules::first_and_longest(spans(all)).iter().map(|f| (f.start, f.end, f.kind)).collect::<Vec<_>>();
    // a chain of finds, in any order; adjacent ones do not overlap
    assert_eq!(merged(&[(8, 20, "TOKEN"), (0, 10, "SECRET"), (18, 30, "API_KEY"), (30, 40, "TOKEN")]), [(0, 30, "SECRET"), (30, 40, "TOKEN")]);
    assert_eq!(merged(&[(0, 10, ""), (5, 30, "PRIVATE_KEY"), (12, 20, "SECRET")]), [(0, 30, "PRIVATE_KEY")]);
    assert_eq!(merged(&[(0, 40, "SECRET"), (5, 30, "PRIVATE_KEY")]), [(0, 40, "PRIVATE_KEY")]);
    // the whole value of a secret's field says no kind, unless a key goes on after it
    assert_eq!(merged(&[(0, 40, ""), (5, 30, "PRIVATE_KEY")]), [(0, 40, "")]);
    // kept ones win or lose as a whole
    assert_eq!(merged(&[(0, 10, "KEEP"), (5, 30, "SECRET"), (30, 35, "TOKEN")]), [(0, 10, "KEEP"), (30, 35, "TOKEN")]);
    assert_eq!(merged(&[(0, 10, "SECRET"), (5, 30, "KEEP"), (12, 20, "TOKEN")]), [(0, 10, "SECRET"), (12, 20, "TOKEN")]);
}

/// A product may look for what has no marker and goes on over a line's end: no way to read a text may skip it.
#[test]
fn audit_46_a_rule_without_a_marker_that_goes_over_a_line_end_is_asked_everywhere() {
    static RULES: LazyLock<RuleSet> = LazyLock::new(|| {
        let rule = TokenRule { kind: "TOKEN", pattern: r"zq[0-9]{4}\s+[0-9]{8}(?:\s+[0-9]{8})*", markers: &[] };
        RuleSet::with_extra_token_rules(&[rule], &[], None)
    });
    let (value, marker) = ("zq1234\n12345678\n\n87654321", "[REDACTED:TOKEN]");
    let scope = Scope::with_rules(&RULES);
    let text = |value: &str| format!("see {value} there\n{}", plain_lines(9_000));
    let (plain, scrubbed) = (text(value), text(marker));
    assert_eq!(scope.apply_text(&plain), scrubbed);
    for max_chars in 0..60 {
        let prefix = scope.scrub_text_windowed_prefix(&plain, max_chars, None, false);
        assert_eq!(prefix, first(&scrubbed, max_chars, false), "{max_chars} characters");
    }
    // as a value, as a name, and in a string inside a string
    let line = |value: &str| serde_json::json!({ value: 1, "note": format!("say {value}"), "body": inside_strings(value, 1) }).to_string();
    let out = scope.scrub_line_with_hook(&line(value), &NoopHook).unwrap();
    assert_eq!(out, line(marker));
    // about the cut, and learned from a text and from a line
    for cut in (0..40).step_by(3) {
        let around = |value: &str| around_cut(&format!("see {value} there"), cut);
        assert_shown(&scope.apply_text(&around(value)), &around(value), &around(marker), &format!("cut {cut} bytes in"));
    }
    for (i, source) in [plain.clone(), line(value)].iter().enumerate() {
        let mut scope = Scope::with_rules(&RULES);
        if i == 1 { scope.discover(source) } else { scope.discover_text(source) }
        assert!(scope.known.entries().iter().any(|(v, _)| v == value), "source {i}");
    }
}

#[test]
fn audit_46_the_note_names_the_bytes_that_are_missing_and_the_line_stays_json() {
    let marker = "[REDACTED:SECRET]";
    for unit in ["a", "é", "中", "🦀", "\"", "\\", "\n", "\u{1}"] {
        for more in [1, 2, 3, 4, 100_000] {
            // the cut may be inside a character
            let text = ["x", &unit.repeat((MAX_TEXT_BYTES + more) / unit.len() + 1)].concat();
            let out = redacted(&text, known(&[]), "a note");
            let (shown, missing) = split_note(&out).unwrap();
            assert!(text.starts_with(shown) && shown.len() + missing == text.len(), "{more} bytes more of {unit:?}");
            assert!((CUT - 3..=CUT).contains(&shown.len()));
        }
    }
    // a credential over the cut is replaced to its end, so what is missing starts there
    let (value, tail) = ("q7RtZk29".repeat(20), plain_lines(MAX_TEXT_BYTES));
    for cut in [1, 14, 15, 100, 173, 174, 175] {
        let text = [&plain_lines(CUT - cut), "client_secret=", &value, " ", &tail].concat();
        let out = redacted(&text, known(&[]), "a note after a marker");
        let (shown, missing) = split_note(&out).unwrap();
        let expected = if cut <= 14 { tail.len() + 1 + 160 + 14 - cut } else if cut <= 174 { tail.len() + 1 } else { tail.len() };
        assert_eq!((missing, shown.contains(marker)), (expected, cut > 14), "cut {cut} bytes in");
    }
    let line = serde_json::json!({ "a": "é\"".repeat(200_000), "b": 1 }).to_string();
    let out: serde_json::Value = serde_json::from_str(&Scope::with_rules(&STD_RULES).scrub_line_with_hook(&line, &NoopHook).unwrap()).unwrap();
    let (shown, missing) = split_note(out["a"].as_str().unwrap()).unwrap();
    assert_eq!((shown.len() + missing, &out["b"]), (600_000, &serde_json::json!(1)));
    // a name has the same limit; without collision numbering equal truncated names keep the last value
    let name = "wordy ".repeat(50_000);
    let line = format!(r#"{{"{name}":1,"{name}":2,"n":3}}"#);
    let out: serde_json::Value = serde_json::from_str(&Scope::with_rules(&STD_RULES).scrub_line_with_hook(&line, &NoopHook).unwrap()).unwrap();
    assert_eq!(out.as_object().unwrap().len(), 2);
}

#[test]
fn audit_46_owner_output_and_images_are_complete_at_any_size() {
    let scope = Scope::with_rules(&STD_RULES);
    let text = [&plain_lines(400_000), "client_secret=", &mixed(), " é🦀\"\\\n", &plain_lines(400_000)].concat();
    let line = serde_json::json!({ "password": text, "note": text }).to_string();
    let mut out = Vec::new();
    super::apply_json_hook_only_streaming(&line, &NoopHook, &mut out).unwrap();
    assert!(out == line.as_bytes());
    let mut cursor = scope.new_plain_text_escape_cursor(false);
    let mut out = Vec::new();
    while let Some(chunk) = cursor.next_chunk(&text, &scope, 65_536) {
        out.extend_from_slice(&chunk);
    }
    assert!(serde_json::from_slice::<String>(&out).unwrap() == text);

    let data = "q7Rt/Zk2".repeat(100_000);
    let url = format!("data:image/png;base64,{data}");
    let image = serde_json::json!({ "content": [{ "type": "image", "data": data }, { "url": url }, 1] }).to_string();
    for line in [image.replace('/', "\\/"), image] {
        assert!(scope.scrub_line_with_hook(&line, &NoopHook).unwrap() == line);
    }
    assert!(scope.apply_text(&url) == url);
    let mut learned = Known::new(&STD_RULES);
    learn_plain(&url, &mut learned);
    assert!(learned.entries().is_empty());
}

#[test]
fn audit_46_strings_that_are_long_only_by_their_escapes_are_read_whole() {
    let text = ["é\n".repeat(80_000).as_str(), "client_secret=", &mixed(), "\nend"].concat();
    let line = |text: &str| format!("{{\"a\":{}}}", serde_json::to_string(text).unwrap().replace('é', "\\u00e9"));
    assert!(text.len() < MAX_TEXT_BYTES && line(&text).len() > 2 * MAX_TEXT_BYTES);
    let out = Scope::with_rules(&STD_RULES).scrub_line_with_hook(&line(&text), &NoopHook).unwrap();
    let out: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_same(out["a"].as_str().unwrap(), &text.replace(&mixed(), "[REDACTED:SECRET]"), "a string of escapes");
}

// ---- the start of a text ---------------------------------------------------------------------------------------

fn prefix(full: &str, known: &Known, max_chars: usize, strip_marker: Option<&str>, one_line: bool) -> StoreResult<String> {
    let text = strip_marker.and_then(|marker| full.strip_prefix(marker)).unwrap_or(full);
    Ok(Text::new(text).prefix(known, max_chars, one_line))
}

/// The first `max_chars` characters of a text that is scrubbed already.
fn first(scrubbed: &str, max_chars: usize, one_line: bool) -> String {
    if !one_line {
        return scrubbed.chars().take(max_chars).collect();
    }
    let line: String = scrubbed.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    line.trim().chars().take(max_chars).collect()
}

/// The first `max_chars` characters of the whole text, scrubbed.
fn cut_after_all(text: &str, known: &Known, max_chars: usize, one_line: bool) -> String {
    first(&whole(text, known), max_chars, one_line)
}

/// Every `step`th way to ask for the start of `text` gives the start of what the whole text becomes.
fn assert_prefixes(text: &str, known: &Known, step: usize, at: &str) {
    let marker = "<!-- rewritten -->\n";
    let marked = [marker, text].concat();
    let scrubbed = whole(text, known);
    let some = [555, 1_000, 2_345, text.len() / 17, text.len() / 9, text.len() / 3, text.len(), usize::MAX];
    let ways = (0..=400).flat_map(|n| [(n, false), (n, true)]).skip(text.len() % step).step_by(step);
    for (i, (max_chars, one_line)) in ways.chain(some.map(|n| (n, true))).chain(some.map(|n| (n, false))).enumerate() {
        let expected = first(&scrubbed, max_chars, one_line);
        let (strip, full) = if i % 5 == 2 { (Some(marker), marked.as_str()) } else { (None, text) };
        let out = prefix(full, known, max_chars, strip, one_line).unwrap();
        assert_same(&out, &expected, &format!("{at}: {max_chars} chars, {strip:?}, one line: {one_line}"));
    }
}

/// Values learned before: words that rules find nothing in, one over a line's end, one with an escape in JSON.
fn learned_before() -> Known {
    let mut known = Known::new(&STD_RULES);
    for value in ["plain words\nsome plain", "handler module", "a \"quoted\" word", "é中🦀 pass", &phrase()] {
        known.learn(value, "SECRET");
    }
    known
}

/// Texts whose start is redacted in one way or another, all long enough that the first 400 characters are a small part.
fn texts_to_cut() -> Vec<(String, String)> {
    let mut records = Records(46);
    let (tail, mixed, kind) = (plain_lines(9_000), mixed(), ["PRIVATE", "KEY"].join(" "));
    let log = format!("client_secret={mixed} and more");
    let object = serde_json::json!({
        "id": 7, "password": phrase(), "log": log, "api_key": ["${TOKEN}", word()], "é中": "a \"quoted\" word\n",
        "items": records.dense(7_000), "last": "é中🦀 pass",
    });
    let object = object.to_string();
    let mut texts: Vec<(String, String)> = Vec::new();
    for levels in 0..=4 {
        texts.push((format!("{levels} strings deep"), inside_strings(&object, levels)));
        texts.push((format!("{levels} strings deep, among lines"), format!("see {}\n{tail}", inside_strings(&object, levels))));
    }
    let mut add = |case: &str, text: String| texts.push((case.to_owned(), text));
    add("strings in a list", records.stringified(9_000));
    add("a command", format!("curl -H 'Authorization: Bearer {mixed}{mixed}' -d '{object}' https://api.example.org"));
    add("a command in JSON", serde_json::json!({ "command": format!("curl -d '{object}'"), "n": object }).to_string());
    add("broken at its end", format!("{},}}\n{tail}", &object[..object.len() - 1]));
    add("cut", object[..object.len() * 9 / 10].to_owned());
    add("cut in a string", inside_strings(&object, 1)[..object.len()].to_owned());
    add("the wrong bracket", format!("[{object}}} {tail}"));
    add("a bracket too many", format!("}}]{object}\n{tail}"));
    add("quotes that do not match", format!("don't say \"{}\" \"{object}\n{tail}", word()));
    let image = |field: &str| format!(r#"{{"data":"{log}",{field},"n":{object}}}"#);
    add("an image", image(r#""type":"image""#));
    add("an image by its type", image(r#""media_type":"image\/png""#));
    add("no image", image(r#""type":"text""#));
    let url = format!("data:image/png;base64,{}", make_b64_lines(1, 900, 3).trim());
    add("a data URL", format!("see {url} and {log}\n{tail}"));
    add("a data URL in JSON", serde_json::json!({ "url": url, "note": format!("{url} {log}"), "n": tail }).to_string());
    add("only a data URL", ["data:image/png,", &"q7RtZk29".repeat(1_200)].concat());
    for value in ["${TOKEN}", "process.env.TOKEN", "src/a.rs:12", "[REDACTED:TOKEN]", "****", "8421 7", &mixed.repeat(2), &"0a".repeat(20)] {
        let fields = serde_json::json!({ "password": value, "key": value, "secret_id": value, "token": [value, { "n": value }], "to": object });
        add(&format!("fields with {value}"), fields.to_string());
    }
    add("a name twice", format!(r#"{{"password":"{}","password":"${{P}}","n":{object}}}"#, word()));
    add("an escaped name", format!(r#"{{"pass\u0077ord":"{}","n":{object}}}"#, word()));
    add("a name of serde_json", format!(r#"{{"$serde_json::private::RawValue":"{{\"password\":\"{}\"}}"}} {object}"#, word()));
    add("words in quotes", format!("say \"client\\u005fsecret={mixed}\" or \"client_secret={mixed}\"\n{tail}"));
    for key in [key(&tail[..3_000]), key(&make_b64_lines(30, 64, 1)), format!("-----BEGIN {kind}-----\n{tail}")] {
        add("a key", format!("see {key}\n{tail}"));
        add("a key in JSON", format!("{}\n{tail}", serde_json::json!({ "note": key, "log": log })));
    }
    for before in (100..=170).step_by(14) {
        let filler = &plain_lines(before).replace('\n', ", ")[..before];
        add("a credential over the 160th character", format!("{filler} {log}\n{tail}"));
        add("a field over the 160th character", serde_json::json!({ "a": filler, "password": phrase(), "n": tail }).to_string());
        add("a known value over the 160th character", format!("{filler} handler module \"{}\"\n{tail}", phrase()));
    }
    add("blanks", format!("  \n\t {} x {}\n{tail}", " \n".repeat(1_500), " ".repeat(700)));
    texts
}

#[test]
fn audit_43_prefixes_of_every_length_are_those_of_the_whole_text() {
    let (none, known) = (Known::new(&STD_RULES), learned_before());
    let texts = texts_to_cut();
    // every length for each text, and some with the other values learned
    std::thread::scope(|scope| {
        for thread in 0..4 {
            let (texts, none, known) = (&texts, &none, &known);
            scope.spawn(move || {
                for (i, (case, text)) in texts.iter().enumerate().skip(thread).step_by(4) {
                    assert!(text.len() > 6_400 && text.len() <= MAX_TEXT_BYTES, "{case}: {} bytes", text.len());
                    let [first, second] = if i / 4 % 2 == 0 { [none, known] } else { [known, none] };
                    assert_prefixes(text, first, 1, case);
                    assert_prefixes(text, second, 9, case);
                }
            });
        }
    });
}

/// Two texts that are the same for some thousand bytes, but do not start in the same way when they are scrubbed.
fn assert_the_end_counts(case: &str, start: &str, ends: [&str; 2], known: &Known) {
    assert!(start.len() > 4_000, "{case}: {} bytes", start.len());
    let tail = plain_lines(30_000);
    let [a, b] = ends.map(|end| [start, end, "\n", &tail].concat());
    assert_ne!(cut_after_all(&a, known, 160, false), cut_after_all(&b, known, 160, false), "{case}: the end changes nothing");
    assert_prefixes(&a, known, 19, case);
    assert_prefixes(&b, known, 19, case);
}

#[test]
fn audit_43_a_prefix_waits_for_the_end_of_a_string_that_its_name_decides() {
    let none = Known::new(&STD_RULES);
    let value = |name: &str, value: &str| format!(r#"{{"{name}":"{value}"#);
    let (long, hex) = ("a7Rk".repeat(1_250), "0a".repeat(2_500));
    for (case, start, ends) in [
        ("a reference", value("password", &format!("process.env.{long}")), ["\"}", "!\"}"]),
        ("a placeholder", value("password", &format!("${{{long}")), ["}\"}", "\"}"]),
        ("masking", value("password", &"*".repeat(5_000)), ["\"}", "a\"}"]),
        ("a bare key", value("key", &long), ["\"}", " \"}"]),
        ("an identifier", value("secret_id", &hex), ["\"}", "z\"}"]),
        ("a string that never ends", value("password", &long.replace('7', " ")), ["\"}", "\n\"}"]),
    ] {
        assert_the_end_counts(case, &start, ends, &none);
    }
}

#[test]
fn audit_43_a_prefix_waits_for_the_end_of_what_starts_in_it() {
    let none = Known::new(&STD_RULES);
    let words = format!("{}-", word()).repeat(900);
    for (case, start, ends) in [
        ("a key that may be a slug", format!("see {}-{words}", "sk"), ["X", "x"]),
        ("a password in a URL", format!("see https://user:{words}"), ["@example.org", " example.org"]),
        ("a password that is the host", format!("see https://user:{words}x@{words}"), ["y", "x"]),
        ("code after a name", format!("token: {}", "ab1".repeat(1_500)), ["", "("]),
    ] {
        assert_the_end_counts(case, &start, ends, &none);
    }
    let mut known = Known::new(&STD_RULES);
    known.learn(&plain_lines(5_000), "SECRET");
    known.learn(&words, "SECRET");
    let lines = plain_lines(5_000);
    assert_the_end_counts("a known value of many lines", &format!("see:{}", &lines[..4_990]), [&lines[4_990..], "x"], &known);
    let mut two = Known::new(&STD_RULES);
    two.learn(words.trim_end_matches('-'), "SECRET");
    two.learn(&format!("{words}x"), "TOKEN");
    assert_the_end_counts("the longer of two known values", &format!("see {words}"), ["", "x"], &two);
}

#[test]
fn audit_43_a_prefix_waits_for_the_end_line_of_a_key() {
    let none = Known::new(&STD_RULES);
    let (start, end) = (format!("see {}\n{}", armor("BEGIN"), plain_lines(5_000)), armor("END"));
    assert_the_end_counts("a key of other lines", &start, [&end, "-----"], &none);
    // what comes between the two is in quotes, but no JSON
    assert_the_end_counts("a key with quotes in it", &start.replace("plain", "\"plain\""), [&end, "-----"], &none);
    let quoted = serde_json::to_string(&start).unwrap();
    let quoted = format!("{{\"note\":{}", &quoted[..quoted.len() - 1]);
    assert_the_end_counts("a key in a string", &quoted, [&format!("{end}\"}}"), "\"}"], &none);
}

#[test]
fn audit_43_a_prefix_is_right_with_rules_that_are_not_about_one_line() {
    // one that goes on over a line's end, and one whose marker is somewhere else in the text
    static OTHER: LazyLock<RuleSet> = LazyLock::new(|| {
        let rule = |pattern, markers| TokenRule { kind: "API_KEY", pattern, markers };
        RuleSet::with_extra_token_rules(&[rule(r"zz_\s*[0-9]{8}", &["zz_"]), rule("qq[0-9]{8}", &["there"])], &[], None)
    });
    let known = Known::new(&OTHER);
    let lines = "\n".repeat(5_000);
    let tail = plain_lines(30_000);
    for text in [format!("see zz_{lines}12345678\n{tail}"), format!("see qq12345678\n{tail}there")] {
        assert!(cut_after_all(&text, &known, 60, false).contains("[REDACTED:API_KEY]"));
        assert_prefixes(&text, &known, 19, "other rules");
    }
}

/// The names of a rule match `ſ` for `s` and the Kelvin sign for `k`, but the rule is asked only where one of its
/// markers is in the text in ASCII, and that one may be anywhere in it.
#[test]
fn audit_43_a_prefix_waits_for_the_marker_that_lets_a_rule_read_a_name() {
    let none = Known::new(&STD_RULES);
    let (secret, tail) = (mixed().repeat(2), plain_lines(9_000));
    let mut wrong = Vec::new();
    for name in ["pa\u{17f}\u{17f}word", "client_\u{17f}ecret", "to\u{212a}en", "api_\u{212a}ey", "\u{212a}ey"] {
        let text = format!("see {name}={secret} here\n{tail}a password, a secret, a token and a key\n{tail}");
        let command = format!("curl -d '{}' https://api.example.org\n{text}", serde_json::json!({ "n": 1 }));
        for (case, text) in [
            ("lines", text.clone()),
            ("a string", inside_strings(&text, 1)),
            ("a string in a string", inside_strings(&text, 2)),
            ("a command before it", command),
        ] {
            for (max_chars, one_line) in [(100, false), (160, true)] {
                let expected = cut_after_all(&text, &none, max_chars, one_line);
                assert!(!expected.contains(&secret) && expected.contains("[REDACTED:SECRET]"), "{name}, {case}");
                let out = prefix(&text, &none, max_chars, None, one_line).unwrap();
                if out != expected {
                    let shown = if out.contains(&secret) { "shows the secret" } else { "is not that of the whole text" };
                    wrong.push(format!("{name:?}, {case}: the start of {max_chars} characters {shown}"));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
