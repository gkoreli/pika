use std::borrow::Cow;
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::io::Write;
use std::sync::{LazyLock, OnceLock};

use aho_corasick::{AhoCorasick, AhoCorasickBuilder, AhoCorasickKind, MatchKind};
use regex::Regex;

use super::guards::{
    SNAKE_NAME, WORDS, ascii_lower, auth_payload, bare_key, basic_value, bearer_value,
    contextual_identifier, data_url, field_at, field_placeholder_prefix, field_reference,
    hidden_in_url, image_url_end, key_at, name_marker, names_fold, names_pattern, no_ids,
    not_a_slug, not_a_variable, secret_field, secret_name, secret_value,
};
use super::json::{JsonLeaf, json_candidates, json_leaves, json_offsets, json_prefix_leaves};
use super::strings::Strings;
use super::window::{PlainSource, Sink, VerifyBudget, discover_stream, scrub_stream};
use super::{MAX_SCOPE_BYTES, MIN_KNOWN, REDACTED, STREAM_SMALL_STRING_BYTES};
use crate::util::xxh3_64;
use crate::{StoreError, StoreResult};
use serde_json::Value;

// ---- finding --------------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
pub(super) struct Span {
    /// Where the text that makes `start..end` a credential starts: the whole match, from the field's name, the scheme or
    /// the URL before the value; `start` when nothing before it counts. A window may not be cut after `context` and
    /// before `end`. For a value found by its JSON key this is its opening quote: the key may be in an earlier window,
    /// since what is carried from one to the next remembers it.
    pub(super) context: usize,
    pub(super) start: usize,
    pub(super) end: usize,
    pub(super) kind: &'static str,
    pub(super) reached_eof: bool,
}

impl Span {
    pub(super) const fn new(start: usize, end: usize, kind: &'static str) -> Self {
        Self { context: start, start, end, kind, reached_eof: false }
    }

    pub(super) const fn with_context(self, context: usize) -> Self {
        Self { context, ..self }
    }

    /// Whether what comes after its text, which is `len` bytes long, may still be a part of it. A private key's END line
    /// ends it, and the other finds of one tell by themselves.
    pub(super) fn is_open(&self, len: usize) -> bool {
        self.reached_eof || self.end == len && self.kind != "PRIVATE_KEY"
    }

    /// What stands for a credential in the redacted text.
    pub(super) fn marker(&self) -> Cow<'static, str> {
        if self.kind.is_empty() { REDACTED.into() } else { format!("[REDACTED:{}]", self.kind).into() }
    }

    /// The span in the text that the one it was found in starts at `by` of.
    pub(super) const fn offset(self, by: usize) -> Self {
        Self { context: self.context + by, start: self.start + by, end: self.end + by, ..self }
    }
}

/// One kind of credential. The match is group 1 when the pattern has one, else all of it.
pub(super) struct Rule {
    pub(super) kind: &'static str,
    pub(super) re: Regex,
    /// One of these is in any text the pattern can match, as written.
    pub(super) markers: Vec<String>,
    /// Markers too, looked for in the text in lower case, for a pattern that takes its words in any case.
    pub(super) fold: Vec<String>,
    /// Bytes that may not touch the value on either side: a key inside a longer word is no key.
    pub(super) bound: &'static [u8],
    ok: Option<fn(&str) -> bool>,
    /// Checks the value at `s[a..b]` by what is around it.
    at: Option<fn(&str, usize, usize) -> bool>,
    /// Where a match can go on past any window; none for a pattern without a group, whose value is all of the match.
    open: fn() -> Vec<Stage<String>>,
}

/// A part of a rule's match that repeats without a limit: the rest of a name, the blanks around a separator, a URL's
/// user, the value. A text cut there holds the start of a match that no pattern takes yet. A rule has the pattern of
/// `text` as it is written, and [`Stage::compiled`] makes it one that can be asked.
pub(super) struct Stage<T = Regex> {
    /// The match so far, to the end of the text. Group 1 is the value so far in a stage that is the `value`; in
    /// another, what is after the repeated part: a quote, or a word too short to matter by itself. A value that has
    /// such a part has it in group 2.
    pub(super) text: T,
    /// A short text that leaves the match where `text` does, and so goes on as any text in this stage does.
    pub(super) like: String,
    /// The bytes that repeat: any number of them leaves the match in this stage.
    pub(super) run: fn(u8) -> bool,
    pub(super) value: bool,
}

impl Stage<String> {
    fn new(text: &str, like: &str, run: fn(u8) -> bool) -> Self {
        Self { text: format!("(?i){text}$"), like: like.to_owned(), run, value: false }
    }

    fn value(text: &str, like: &str, run: fn(u8) -> bool) -> Self {
        Self { value: true, ..Self::new(text, like, run) }
    }

    /// [`Stage::value`] of a rule that takes its letters as they are. In any case U+017F and U+212A are letters too, and
    /// a match that goes on through one hides the credential after it.
    fn exact_value(text: &str, like: &str, run: fn(u8) -> bool) -> Self {
        Self { text: format!("{text}$"), ..Self::value(text, like, run) }
    }

    fn compiled(self) -> Stage {
        let Self { text, like, run, value } = self;
        Stage { text: Regex::new(&text).unwrap(), like, run, value }
    }
}

impl Stage {
    /// Where the value so far starts in `text`, in a stage that has it, and what is after the repeated part.
    pub(super) fn open<'t>(&self, caps: &regex::Captures<'t>) -> (Option<usize>, &'t str) {
        let last = caps.get(1).expect("a stage has a group");
        match self.value {
            true => (Some(last.start()), caps.get(2).map_or("", |rest| rest.as_str())),
            false => (None, last.as_str()),
        }
    }
}

fn blank(c: u8) -> bool {
    b" \t".contains(&c)
}

pub(super) fn name_byte(c: u8) -> bool {
    c.is_ascii_alphanumeric() || b"_.-".contains(&c)
}

/// The bytes of [`SECRET_CH`].
pub(super) fn secret_byte(c: u8) -> bool {
    c.is_ascii_alphanumeric() || b"_-./+=~!@#%^&*".contains(&c)
}

/// The bytes of [`TOKEN_CH`].
pub(super) fn token_byte(c: u8) -> bool {
    c.is_ascii_alphanumeric() || b"_-".contains(&c)
}

/// The stages of a JSON Web Token, which is all value: its first part, the dot and the start of the second, the second,
/// and the start of the third, as long as it is too short for the rule.
fn token_stages() -> Vec<Stage<String>> {
    let (start, more) = ("eyJ", "[A-Za-z0-9_-]");
    let part = format!("{start}{more}{{8,}}");
    let second = format!("(?:e(?:y(?:J{more}{{0,7}})?)?)?");
    vec![
        Stage::exact_value(&format!("({start}{more}*)"), "eyJaaaaaaaa", token_byte),
        Stage::exact_value(&format!(r"({part}\.({second}))"), "eyJaaaaaaaa.", |_| false),
        Stage::exact_value(&format!(r"({part}\.{part})"), "eyJaaaaaaaa.eyJaaaaaaaa", token_byte),
        Stage::exact_value(&format!(r"({part}\.{part}\.({more}{{0,7}}))"), "eyJaaaaaaaa.eyJaaaaaaaa.", |_| false),
    ]
}

fn url_stages() -> Vec<Stage<String>> {
    let user = r#"[A-Z][A-Z0-9+.-]*://[^\t\n\x0C\r :@/?#"'<>]*"#;
    vec![
        // one letter is scheme enough, so only the last counts
        Stage::new(r"[A-Z][0-9+.-]*((?::/?)?)", "a", |c| c.is_ascii_digit() || b"+.-".contains(&c)),
        Stage::new(&format!("{user}()"), "a://", |c| !b"\t\n\x0C\r :@/?#\"'<>".contains(&c)),
        Stage::value(&format!(r#"{user}:([^\t\n\x0C\r @/?#"'<>]*)"#), "a://:aaa", |c| {
            !b"\t\n\x0C\r @/?#\"'<>".contains(&c)
        }),
    ]
}

fn authorization_stages(scheme: &str) -> Vec<Stage<String>> {
    let name = format!("authori[sz]ation{QUOTE}[ \\t]*");
    let sent = format!("{name}[:=][ \\t]*{QUOTE}{scheme}[ \\t]+");
    vec![
        Stage::new(&format!("{name}()"), "authorization ", blank),
        Stage::new(&format!(r#"{name}[:=][ \t]*(\\?["']?[a-z]{{0,6}})"#), "authorization:", blank),
        Stage::new(&format!("{sent}()"), &format!("authorization:{scheme} "), blank),
        Stage::value(&format!(r"{sent}([A-Z0-9_\-.~+/]+=*)"), &format!("authorization:{scheme} aaaaaaaa"), |c| {
            c.is_ascii_alphanumeric() || b"_-.~+/=".contains(&c)
        }),
    ]
}

/// The stages after a field's `name`, one text of which is `like`, up to a value of `least` characters.
fn field_stages(name: &str, like: &str, least: usize) -> Vec<Stage<String>> {
    let set = format!("{name}{QUOTE}[ \\t]*[:=][ \\t]*");
    vec![
        Stage::new(&format!(r#"{name}(?:\\?["']|[ \t])[ \t]*()"#), &format!("{like} "), blank),
        Stage::new(&format!(r#"{set}(\\?["']?)"#), &format!("{like}="), blank),
        Stage::value(&format!("{set}{QUOTE}({SECRET_CH}+)"), &format!("{like}={}", "a".repeat(least)), secret_byte),
    ]
}

fn secret_field_stages() -> Vec<Stage<String>> {
    let name = format!("[A-Z0-9_.-]*(?:{})[A-Z0-9_.-]*", names_pattern());
    let mut stages = field_stages(&name, "token", 8);
    stages.push(Stage::new(&format!(r"{name}(\\?)"), "token", name_byte));
    stages
}

fn key_field_stages() -> Vec<Stage<String>> {
    field_stages(&format!("(?:^|[^A-Z0-9_.-]){QUOTE}key"), "key", 16)
}

/// The stages of [`cjk_named`]. Its value has an end, so it is no stage of its own.
fn cjk_stages(names: &[&str]) -> Vec<Stage<String>> {
    let name = format!(r"(?:{})[ \t]*", names.join("|"));
    let value = format!(r#"((?:\\?["'“「]?)?{SECRET_CH}{{0,64}})"#);
    vec![
        Stage::new(&format!("{name}{value}"), &format!("{} ", names[0]), blank),
        Stage::new(&format!(r"{name}[为為是][ \t]*{value}"), &format!("{}为", names[0]), blank),
        Stage::new(&format!(r"{name}(?:[为為是][ \t]*)?[:：=はは는][ \t]*{value}"), &format!("{}:", names[0]), blank),
    ]
}

/// An English name before a Chinese copula.
fn copula_name() -> String {
    format!(r"(?:{}|pwd|api[ ]key|access[ ]key|secret[ ]key|key|(?-u:\b)pin(?:[ ]?code)?)", names_pattern())
}

fn copula_stages() -> Vec<Stage<String>> {
    let name = copula_name();
    let is = format!(r"{name}{QUOTE}[ \t]*(?:[为為是][ \t]*[:：]?|：)[ \t]*");
    vec![
        Stage::new(&format!(r#"{name}(?:\\?["']|[ \t])[ \t]*()"#), "key ", blank),
        Stage::new(&format!(r#"{is}((?:\\?["'“「]?)?)"#), "key为", blank),
        Stage::value(&format!(r#"{is}(?:\\?["'“「])?({SECRET_CH}+)"#), "key为aaaa", secret_byte),
    ]
}

const ALNUM: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const TOKEN_CH: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
/// A field's or a value's quote, if it has one: `"` or `'`, or `\"` in JSON written inside a string.
const QUOTE: &str = r#"(?:\\?["'])?"#;
/// The characters of a secret's value.
const SECRET_CH: &str = r"[A-Za-z0-9_\-./+=~!@#%^&*]";
/// The characters a value said in a sentence may end with: not a full stop.
const SECRET_END: &str = r"[A-Za-z0-9_\-/+=~!@#%^&*]";


/// What a password is called in Chinese, Japanese and Korean.
const CJK_PASSWORD_NAMES: &[&str] =
    &["密码", "密碼", "口令", "PIN码", "PIN碼", "PIN 码", "安全码", "安全碼", "パスワード", "暗証番号", "비밀번호", "암호", "비번"];

/// What a key, a secret or a token is called in Chinese, Simplified and Traditional, Japanese and Korean.
const CJK_KEY_NAMES: &[&str] = &[
    "密钥", "密鑰", "秘钥", "秘鑰", "私钥", "私鑰", "金钥", "金鑰", "令牌", "权杖", "權杖", "授权码", "授權碼", "秘密鍵",
    "トークン", "シークレット", "APIキー", "アクセスキー", "토큰", "비밀키", "API 키", "API키",
];

/// What stands between a name and its value in a Chinese message: 为, 為, 是, a full-width colon.
const CJK_COPULAS: &[&str] = &["为", "為", "是", "："];

fn strings(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

fn lower_all(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_ascii_lowercase()).collect()
}

/// A value after one of `names`: after ：, :, =, 为, 為, 是, は or 는, quoted or not, or after nothing but a space.
fn cjk_named(names: &[&str]) -> Regex {
    Regex::new(&format!(
        r#"(?i)(?:{})[ \t]*(?:[:：=][ \t]*|[为為是][ \t]*[:：]?[ \t]*|は[ \t]*|는[ \t]*)?(?:\\?["'“「])?({SECRET_CH}{{3,63}}{SECRET_END})"#,
        names.join("|")
    ))
    .unwrap()
}

/// The rules in precedence order, with `extra` inserted before the generic JWT, URL, `Authorization` and assignment
/// rules so [`first_and_longest`] keeps an extra token's `[REDACTED:API_KEY]` where a generic rule overlaps it.
fn build_rules(extra: Vec<Rule>) -> Vec<Rule> {
    let re = |pattern: &str| Regex::new(pattern).unwrap();
    let rule = |kind, re: Regex| Rule {
        kind,
        re,
        markers: Vec::new(),
        fold: Vec::new(),
        bound: b"",
        ok: None,
        at: None,
        open: Vec::new,
    };
    let mut rules = vec![
        Rule {
            markers: strings(&["PRIVATE KEY"]),
            ..rule("PRIVATE_KEY", re(r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----"))
        },
        Rule {
            markers: strings(&["sk-"]),
            bound: TOKEN_CH,
            ok: Some(not_a_slug),
            ..rule("API_KEY", re(r"sk-(?:ant-|proj-|or-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}"))
        },
        // a gateway's or a relay's own: oc_sk_…, or_sk_…
        Rule {
            markers: strings(&["_sk_"]),
            bound: TOKEN_CH,
            ok: Some(secret_value),
            ..rule("API_KEY", re(r"[a-z]{2,4}_sk_[A-Za-z0-9_-]{20,}"))
        },
        Rule {
            markers: strings(&["gh", "github_pat_", "glpat-"]),
            bound: TOKEN_CH,
            ..rule("API_KEY", re(r"(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,})"))
        },
        Rule { markers: strings(&["AIza"]), bound: TOKEN_CH, ..rule("API_KEY", re(r"AIza[0-9A-Za-z_-]{35}")) },
        Rule { markers: strings(&["xox"]), bound: TOKEN_CH, ..rule("API_KEY", re(r"xox[abposr]-[0-9A-Za-z-]{10,}")) },
        Rule { markers: strings(&["_live_"]), bound: TOKEN_CH, ..rule("API_KEY", re(r"(?:sk|rk)_live_[0-9A-Za-z]{20,}")) },
        Rule { markers: strings(&["AKIA", "ASIA"]), bound: ALNUM, ..rule("API_KEY", re(r"(?:AKIA|ASIA)[0-9A-Z]{16}")) },
        Rule {
            markers: strings(&["hf_", "gsk_", "xai-", "npm_", "pypi-", "dop_v1_", "SG."]),
            bound: TOKEN_CH,
            ..rule("API_KEY", re(r"(?:hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})"))
        },
    ];
    rules.extend(extra);
    rules.extend([
        Rule {
            markers: strings(&["eyJ"]),
            bound: TOKEN_CH,
            open: token_stages,
            ..rule("TOKEN", re(r"(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})"))
        },
        // the password of user:password@host, or of :password@host as a Redis URL has it with no user
        Rule {
            markers: strings(&["://"]),
            ok: Some(not_a_variable),
            at: Some(hidden_in_url),
            open: url_stages,
            ..rule("PASSWORD", re(r#"[A-Za-z][A-Za-z0-9+.-]*://[^\t\n\x0C\r :@/?#"'<>]*:([^\t\n\x0C\r @/?#"'<>]{3,})@"#))
        },
        // the credential of an Authorization header, as a log, a curl -H or a JSON body writes it (header scrubbing). Docs
        // write a name in its place (Bearer ACCESS_TOKEN, Basic username:password), which the guards turn away.
        Rule {
            fold: strings(&["authori"]),
            ok: Some(bearer_value),
            open: || authorization_stages("bearer"),
            ..rule("TOKEN", re(&format!(r"(?i)authori[sz]ation{QUOTE}[ \t]*[:=][ \t]*{QUOTE}bearer[ \t]+([A-Za-z0-9_\-.~+/]{{8,}}=*)")))
        },
        Rule {
            fold: strings(&["authori"]),
            ok: Some(basic_value),
            open: || authorization_stages("basic"),
            ..rule("TOKEN", re(&format!(r"(?i)authori[sz]ation{QUOTE}[ \t]*[:=][ \t]*{QUOTE}basic[ \t]+([A-Za-z0-9_\-.~+/]{{8,}}=*)")))
        },
        // password = …, API_KEY: "…", as .env files and configs have them
        Rule {
            fold: names_fold(),
            ok: Some(secret_value),
            at: Some(field_at),
            open: secret_field_stages,
            ..rule("SECRET", re(&format!(r"(?i)[A-Za-z0-9_.-]*(?:{})[A-Za-z0-9_.-]*{QUOTE}[ \t]*[:=][ \t]*{QUOTE}({SECRET_CH}{{8,}})", names_pattern())))
        },
        // a field called key and nothing more, as a providers file has one: "key": "oc_sk_…". Only a long value of
        // letters and digits both, since code calls anything a key: a map's "key": "value", sort_key, keyboard.
        Rule {
            fold: strings(&["key"]),
            ok: Some(secret_value),
            at: Some(field_at),
            open: key_field_stages,
            ..rule("SECRET", re(&format!(r"(?i)(?:^|[^A-Za-z0-9_.-]){QUOTE}key{QUOTE}[ \t]*[:=][ \t]*{QUOTE}({SECRET_CH}{{16,}})")))
        },
        // a password after its name in Chinese, Japanese or Korean, as people write one into a message. Nothing in
        // code is called 密码, so any value of four or more is taken; a sentence's closing stop is no part of it.
        Rule {
            fold: lower_all(CJK_PASSWORD_NAMES),
            ok: Some(not_a_variable),
            open: || cjk_stages(CJK_PASSWORD_NAMES),
            ..rule("PASSWORD", cjk_named(CJK_PASSWORD_NAMES))
        },
        // a key, a secret or a token after its name the same way: 密钥为 …, 令牌是 …
        Rule {
            fold: lower_all(CJK_KEY_NAMES),
            at: Some(key_at),
            open: || cjk_stages(CJK_KEY_NAMES),
            ..rule("SECRET", cjk_named(CJK_KEY_NAMES))
        },
        // an English name for one before 为, 為, 是 or ：, as a Chinese message has it: apikey 为 …, token 是 …
        Rule {
            fold: strings(CJK_COPULAS),
            at: Some(key_at),
            open: copula_stages,
            ..rule(
                "SECRET",
                re(&format!(
                    r#"(?i){}{QUOTE}[ \t]*(?:[为為是][ \t]*[:：]?|：)[ \t]*(?:\\?["'“「])?({SECRET_CH}{{3,}}{SECRET_END})"#,
                    copula_name()
                )))
        },
    ]);
    rules
}

/// A product's own token format, added to [`RuleSet::standard`] by [`RuleSet::with_extra_token_rules`]: found as
/// `kind` (`API_KEY` or `TOKEN`) wherever `pattern` matches with no token character (`A-Za-z0-9_-`) against either
/// end, and only looked for in a text containing one of `markers`.
#[derive(Clone, Copy, Debug)]
pub struct TokenRule {
    pub kind: &'static str,
    pub pattern: &'static str,
    pub markers: &'static [&'static str],
}

impl TokenRule {
    /// Whether each match has one of the markers in it, and none has a line's end. The spelling of the pattern has to show
    /// it: it starts with a marker, and there is nothing in it that may stand for a line's end.
    fn stays_in_line(&self) -> bool {
        let after = |marker: &&str| self.pattern.strip_prefix(regex::escape(marker).as_str());
        let marked = self.markers.iter().filter(|m| m.len() > 1).filter_map(after).any(|rest| !rest.starts_with(['*', '?', '{']));
        let pattern = self.pattern.replace("(?:", "(");
        let mut escapes = pattern.split('\\').skip(1);
        marked
            && !pattern.contains(|c: char| c.is_control() || c == '|')
            && !["(?", "[^", "[:"].iter().any(|part| pattern.contains(part))
            && escapes.all(|rest| rest.starts_with(|c: char| c.is_ascii_punctuation() || "dwb".contains(c)))
    }
}

/// Says whether the start of a token a cut left at a text's end (`all`: marker and value; `value`: after the marker)
/// is a credential's start rather than a name, for prefixes a product adds whose values have a narrower alphabet.
pub type CutGuard = fn(all: &str, value: &str) -> bool;

/// The prefixes [`RuleSet::standard`]'s token rules start with, as [`cut_tail`] looks for them at a cut's end.
const STANDARD_CUT_PREFIXES: &str =
    r"sk-|[a-z]{2,4}_sk_|gh[pousr]_|github_pat_|glpat-|AIza|xox[abposr]-|[sr]k_live_|AKIA|ASIA|hf_|gsk_|xai-|npm_|pypi-|dop_v1_|SG\.";

/// Dedicated bit in `exact_pat_masks` indicating `"PRIVATE KEY"` appeared (for `open_keys`).
const PRIVATE_KEY_BIT: u128 = 1u128 << 127;
/// Maximum rules tracked in the inline `u128` bitmask (`0..127`); any excess runs unconditionally.
const MAX_MASK_RULES: usize = 127;
/// Maximum prefix length indexed in a scope's Pass-2 `Known` Aho-Corasick automaton so very large
/// learned secrets (e.g. multi-KiB PEM blocks) stay tiny in trie RAM while still scanning in `O(|text|)`.
const KNOWN_AC_PREFIX_BYTES: usize = 64;

/// One compiled set of credential rules. Every pattern is compiled once, when the set is built; build a set once per
/// process (a `static LazyLock<RuleSet>`) and hand `&'static` references to scopes.
pub struct RuleSet {
    pub(super) rules: Vec<Rule>,
    exact_ac: Option<AhoCorasick>,
    exact_pat_masks: Vec<u128>,
    exact_required_mask: u128,
    all_exact_mask: u128,
    fold_ac: Option<AhoCorasick>,
    fold_pat_masks: Vec<u128>,
    fold_required_mask: u128,
    all_fold_mask: u128,
    valid_rules_mask: u128,
    unfiltered_rules: Vec<usize>,
    /// Finds all markers of the rules, in any case, and the starts of what is kept.
    any_ac: AhoCorasick,
    /// A token's marker, as the rules have them, and its first characters through the text's end.
    cut_token: Regex,
    cut_guard: Option<CutGuard>,
    /// Whether no rule but the one for private keys finds anything that goes on after the end of a line, or that the text
    /// after that line decides.
    pub(super) in_lines: bool,
    /// Built for the first text that is read in windows.
    open: OnceLock<OpenStages>,
}

struct OpenStages {
    /// Each rule's [`Stage`]s, after its index in [`RuleSet::rules`].
    stages: Vec<(usize, Stage)>,
    /// Any of the stages, and more: one search that tells when none of them has to be asked.
    any: Regex,
}

/// What `pattern` matches and more: with no bounds to its counted repetitions, each of which is compiled as that many
/// copies of what it repeats.
fn without_counts(pattern: &str) -> String {
    let mut parts = pattern.split('{');
    let mut out = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        let (count, rest) = part.split_once('}').expect("a stage has no brace but a count's");
        assert!(count.bytes().all(|c| c.is_ascii_digit() || c == b','), "a stage has no brace but a count's");
        out.push('*');
        out.push_str(rest);
    }
    out
}

impl RuleSet {
    /// The generic rules: vendor keys, JWTs, URL passwords, `Authorization` headers, secret assignments, private keys.
    pub fn standard() -> Self {
        Self::with_extra_token_rules(&[], &[], None)
    }

    /// [`RuleSet::standard`] plus `extra_rules`, inserted before the generic JWT, URL, `Authorization` and
    /// assignment rules so their kind wins where they overlap; `extra_cut_prefixes` are the extra tokens' literal
    /// prefixes, looked for at a cut text's end, and `cut_guard` turns away cut starts that read as names.
    pub fn with_extra_token_rules(
        extra_rules: &[TokenRule],
        extra_cut_prefixes: &[&str],
        cut_guard: Option<CutGuard>,
    ) -> Self {
        let extra = extra_rules
            .iter()
            .map(|t| Rule {
                kind: t.kind,
                re: Regex::new(t.pattern).unwrap(),
                markers: strings(t.markers),
                fold: Vec::new(),
                bound: TOKEN_CH,
                ok: None,
                at: None,
                open: Vec::new,
            })
            .collect();
        let mut prefixes = STANDARD_CUT_PREFIXES.to_owned();
        for p in extra_cut_prefixes {
            prefixes.push('|');
            prefixes.push_str(&regex::escape(p));
        }
        let cut_token = Regex::new(&format!(r"(?:{prefixes}|eyJ)([A-Za-z0-9_.\-]+)$")).unwrap();
        let rules = build_rules(extra);

        let mut exact_map: HashMap<String, usize> = HashMap::new();
        let mut exact_patterns: Vec<String> = Vec::new();
        let mut exact_pat_masks: Vec<u128> = Vec::new();
        let mut exact_required_mask = 0u128;

        let mut fold_map: HashMap<String, usize> = HashMap::new();
        let mut fold_patterns: Vec<String> = Vec::new();
        let mut fold_pat_masks: Vec<u128> = Vec::new();
        let mut fold_required_mask = 0u128;

        let mut valid_rules_mask = 0u128;
        let mut unfiltered_rules = Vec::new();

        let mut add_exact = |marker: &str, bit: u128| {
            let pat_idx = *exact_map.entry(marker.to_owned()).or_insert_with(|| {
                let idx = exact_patterns.len();
                exact_patterns.push(marker.to_owned());
                exact_pat_masks.push(0);
                idx
            });
            exact_pat_masks[pat_idx] |= bit;
        };

        // Always track `"PRIVATE KEY"` for `open_keys` in the single case-sensitive pass.
        add_exact("PRIVATE KEY", PRIVATE_KEY_BIT);

        for (idx, r) in rules.iter().enumerate() {
            if idx >= MAX_MASK_RULES || (r.markers.is_empty() && r.fold.is_empty()) {
                unfiltered_rules.push(idx);
                continue;
            }
            let bit = 1u128 << idx;
            valid_rules_mask |= bit;
            if !r.markers.is_empty() {
                exact_required_mask |= bit;
                for m in &r.markers {
                    add_exact(m, bit);
                }
            }
            if !r.fold.is_empty() {
                fold_required_mask |= bit;
                for m in &r.fold {
                    let lower_m = m.to_ascii_lowercase();
                    let pat_idx = *fold_map.entry(lower_m.clone()).or_insert_with(|| {
                        let p = fold_patterns.len();
                        fold_patterns.push(lower_m);
                        fold_pat_masks.push(0);
                        p
                    });
                    fold_pat_masks[pat_idx] |= bit;
                }
            }
        }

        let any_ac = AhoCorasickBuilder::new()
            .match_kind(MatchKind::Standard)
            .ascii_case_insensitive(true)
            .kind(Some(AhoCorasickKind::DFA))
            .build(exact_patterns.iter().chain(&fold_patterns).map(String::as_str).chain([IMAGE_URL, MARKER]))
            .unwrap();
        let all_exact_mask = exact_pat_masks.iter().fold(0u128, |acc, &m| acc | m);
        let all_fold_mask = fold_pat_masks.iter().fold(0u128, |acc, &m| acc | m);
        let exact_ac = (!exact_patterns.is_empty()).then(|| {
            AhoCorasickBuilder::new()
                .match_kind(MatchKind::Standard)
                .kind(Some(AhoCorasickKind::DFA))
                .build(&exact_patterns)
                .unwrap()
        });
        let fold_ac = (!fold_patterns.is_empty()).then(|| {
            AhoCorasickBuilder::new()
                .match_kind(MatchKind::Standard)
                .ascii_case_insensitive(true)
                .kind(Some(AhoCorasickKind::DFA))
                .build(&fold_patterns)
                .unwrap()
        });

        Self {
            rules,
            exact_ac,
            exact_pat_masks,
            exact_required_mask,
            all_exact_mask,
            fold_ac,
            fold_pat_masks,
            fold_required_mask,
            all_fold_mask,
            valid_rules_mask,
            unfiltered_rules,
            any_ac,
            cut_token,
            cut_guard,
            in_lines: extra_rules.iter().all(TokenRule::stays_in_line),
            open: OnceLock::new(),
        }
    }

    fn open(&self) -> &OpenStages {
        self.open.get_or_init(|| {
            let rules = self.rules.iter().enumerate();
            let stages: Vec<(usize, Stage<String>)> =
                rules.flat_map(|(i, rule)| (rule.open)().into_iter().map(move |stage| (i, stage))).collect();
            let any: Vec<String> =
                stages.iter().map(|(_, stage)| format!("(?:{})", without_counts(&stage.text))).collect();
            // It takes the most memory to compile, so that comes before there is anything of the stages to keep.
            let any = Regex::new(&any.join("|")).unwrap();
            OpenStages { any, stages: stages.into_iter().map(|(i, stage)| (i, stage.compiled())).collect() }
        })
    }

    /// Every stage of every rule, each after the index of its rule.
    pub(super) fn open_stages(&self) -> &[(usize, Stage)] {
        &self.open().stages
    }

    /// Where the first match starts that `s`'s end leaves at any of the stages, or a place before it. When there is none,
    /// no stage has one.
    pub(super) fn first_open(&self, s: &str) -> Option<usize> {
        self.open().any.find(s).map(|m| m.start())
    }

    /// Where there may be something to find in `s`; anywhere if it is not read in `parts`, since each rule looks for its
    /// markers itself.
    pub(super) fn hits(&self, s: &str, parts: bool) -> Hits {
        let mut places: Vec<(usize, usize)> = Vec::new();
        let all = !parts || !self.unfiltered_rules.is_empty();
        if !all {
            for m in self.any_ac.find_overlapping_iter(s) {
                // the matches are sorted by their ends, and a part of the text with this one in it has the last one too
                if places.last().is_none_or(|&(start, _)| start < m.start()) {
                    places.push((m.start(), m.end()));
                }
            }
        }
        Hits { all, places }
    }

    #[inline]
    fn may_match_any_rule(&self, s: &str) -> bool {
        if !self.unfiltered_rules.is_empty() {
            return true;
        }
        self.exact_ac.as_ref().is_some_and(|ac| ac.is_match(s))
            || self.fold_ac.as_ref().is_some_and(|ac| ac.is_match(s))
    }
}

/// The start of an image's URL, and of what stands for a credential that was replaced.
const IMAGE_URL: &str = "data:image/";
const MARKER: &str = "[REDACTED";

/// The places of the markers in a text: one search of it, instead of one for each string in it and each gap between two.
pub(super) struct Hits {
    /// Whether the places are not known, or there are rules without markers.
    all: bool,
    /// Sorted by their starts and by their ends.
    places: Vec<(usize, usize)>,
}

impl Hits {
    /// Whether a rule may match in the text from `from` to `to`, read by itself, or something in it is kept.
    pub(super) fn within(&self, from: usize, to: usize) -> bool {
        let next = self.places.partition_point(|&(start, _)| start < from);
        self.all || self.places.get(next).is_some_and(|&(_, end)| end <= to)
    }
}

/// Saved discovery, including decoded JSON strings and their source offsets for cross-text echoes.
#[derive(Default)]
pub(super) struct Discovery {
    pub(super) spans: Vec<Span>,
    pub(super) encoded: Vec<Encoded>,
}

impl Discovery {
    pub(super) fn redacts(&self) -> bool {
        self.spans.iter().any(|f| f.kind != KEEP_SPAN)
    }
}

pub(super) struct Encoded {
    pub(super) text: String,
    pub(super) offsets: Vec<usize>,
}

/// A retained span protects an image or an explicit reference from both rules and learned values.
pub(super) const KEEP_SPAN: &str = "KEEP";

/// How many strings inside strings are read as JSON, the text itself included.
pub(super) const MAX_JSON_DEPTH: usize = 32;
/// The highest container that is parsed, in containers inside containers.
pub(super) const MAX_JSON_HEIGHT: usize = 32;

/// Finds JSON source with one forward scan and bounded candidate parsing, including inside non-JSON syntax.
/// Serialized strings can contain another JSON document; the depth bound keeps even hostile nesting linear.
pub(super) fn find(s: &str, known: &mut Known) -> Discovery {
    discover(s, known, 0, false, false)
}

pub(super) fn discover(s: &str, known: &mut Known, depth: usize, cut: bool, fragment: bool) -> Discovery {
    let mut out = Discovery::default();
    if data_url(s) {
        out.spans.push(Span::new(0, s.len(), KEEP_SPAN));
        return out;
    }
    let mut leaves = Vec::new();
    let mut quoted = Vec::new();
    if depth < MAX_JSON_DEPTH && s.contains('"') {
        let mut consumed = 0;
        for (at, end, height) in json_candidates(s) {
            if at < consumed || height > MAX_JSON_HEIGHT { continue; }
            if let Ok(value) = serde_json::from_str::<Value>(&s[at..end]) {
                let mut pos = at;
                // Standalone quoted arguments still need their surrounding assignment/header context.
                // Retain their decoded offsets too, so escaped echoes can be replaced at finish.
                let target = if value.as_str().is_some_and(|v| !v.contains(['{', '['])) {
                    &mut quoted
                } else {
                    &mut leaves
                };
                json_leaves(s, &mut pos, "", false, Some(&value), target);
                consumed = end;
            } else if cut && end == s.len() {
                // A stored cut can leave valid field facts before an unfinished container or string.
                // Keep them in this discovery pass, never reparsing every prefix or scanning its leaves twice.
                let mut prefix = Vec::new();
                let mut pos = at;
                if json_prefix_leaves(s, &mut pos, "", 0, 0, &mut prefix).is_ok() && pos == end
                    && (s.as_bytes()[at] != b'"' || prefix[0].text.contains(['{', '[']))
                {
                    leaves.extend(prefix);
                    consumed = end;
                }
            }
        }
    }
    let mut last = 0;
    for leaf in leaves {
        discover_plain(s, last, leaf.start, known, &mut out, false);
        last = leaf.end;
        discover_leaf(s, leaf, known, depth, cut, &mut out);
    }
    discover_plain(s, last, s.len(), known, &mut out, fragment);
    for leaf in quoted {
        discover_quoted(s, leaf, known, depth, &mut out);
    }
    out.spans = first_and_longest(out.spans);
    // A leaf reaching EOF already handled its decoded tail (including image/reference protection).
    if cut && last != s.len() { with_cut_tail(s, known.rules, out) } else { out }
}

/// Reads a string of JSON in `s` by itself, as the value of its key.
pub(super) fn discover_leaf(s: &str, leaf: JsonLeaf, known: &mut Known, depth: usize, cut: bool, out: &mut Discovery) {
    let raw = &s[leaf.start..leaf.end];
    let mut offsets = json_offsets(raw, &leaf.text, leaf.start);
    let content_end = leaf.end - usize::from(leaf.complete);
    if !leaf.complete { *offsets.last_mut().unwrap() = content_end; }
    let secret = secret_field(&leaf.key, &leaf.text);
    if leaf.image || data_url(&leaf.text) || is_marker(&leaf.text) || contextual_identifier(&leaf.key, &leaf.text) {
        out.spans.push(Span::new(leaf.start + 1, content_end, KEEP_SPAN));
        return;
    }
    let child = discover(&leaf.text, known, depth + 1, !leaf.complete || cut && leaf.text.contains(['{', '[']), !leaf.complete);
    let reference = field_reference(&leaf.text) || !leaf.complete && field_placeholder_prefix(&leaf.text);
    if secret_name(&leaf.key) && reference && !child.redacts() {
        out.spans.push(Span::new(leaf.start + 1, content_end, KEEP_SPAN));
        return;
    }
    if secret {
        if leaf.complete { known.learn_field(&leaf.key, &leaf.text); }
        if leaf.text != REDACTED {
            out.spans.push(Span::new(leaf.start + 1, content_end, if leaf.complete { "" } else { "SECRET" }));
        }
    } else {
        append_remapped_child(out, child, &offsets);
        out.encoded.push(Encoded { text: leaf.text, offsets });
    }
}

/// Reads a quoted word of `s`, which was read with the text around it already, for what its escapes hide there.
pub(super) fn discover_quoted(s: &str, leaf: JsonLeaf, known: &mut Known, depth: usize, out: &mut Discovery) {
    let offsets = json_offsets(&s[leaf.start..leaf.end], &leaf.text, leaf.start);
    // Unescaped strings were already scanned with their original context above.
    if s[leaf.start..leaf.end].contains('\\') {
        let child = discover(&leaf.text, known, depth + 1, false, false);
        append_remapped_child(out, child, &offsets);
    }
    out.encoded.push(Encoded { text: leaf.text, offsets });
}

/// Learns from `s` what [`find`] does, in the same order, and says no more of it: without spans there are no places to
/// map from the strings inside strings back to `s`, and no decoded text to keep.
pub(super) fn learn_text(s: &str, known: &mut Known) {
    learn(s, known, 0);
}

fn learn(s: &str, known: &mut Known, depth: usize) {
    if data_url(s) {
        return;
    }
    let mut strings = Strings::new(s);
    if depth < MAX_JSON_DEPTH && s.contains('"') && !strings.run(s.len()) {
        discover(s, known, depth, false, false);
        return;
    }
    let hits = known.rules.hits(s, strings.found().iter().any(|string| strings.is_leaf(string)));
    let mut last = 0;
    for string in strings.found().iter().filter(|string| strings.is_leaf(string)) {
        learn_plain(s, last, string.start, &hits, known);
        last = string.end;
        let key = strings.key(string);
        let secret = secret_name(&key);
        // without escapes there is no JSON in it, and the text shows what it says
        if !secret && !string.escaped && !hits.within(string.start, string.end) {
            continue;
        }
        let text = strings.text(string);
        if strings.is_image(string) || data_url(&text) || is_marker(&text) {
            continue;
        }
        if !secret {
            learn(&text, known, depth + 1);
            continue;
        }
        if contextual_identifier(&key, &text) {
            continue;
        }
        if !field_reference(&text) {
            learn(&text, known, depth + 1);
        } else if !discover(&text, known, depth + 1, false, false).redacts() {
            continue;
        }
        if secret_field(&key, &text) {
            known.learn_field(&key, &text);
        }
    }
    learn_plain(s, last, s.len(), &hits, known);
    for string in strings.found().iter().filter(|string| string.escaped && !strings.is_leaf(string)) {
        learn(&strings.text(string), known, depth + 1);
    }
}

/// [`discover_plain`] for [`learn`].
fn learn_plain(s: &str, start: usize, end: usize, hits: &Hits, known: &mut Known) {
    if !hits.within(start, end) {
        return;
    }
    let mut last = start;
    for (at, _) in s[start..end].match_indices(IMAGE_URL) {
        let at = start + at;
        if at < last { continue; }
        if let Some(len) = image_url_end(&s[at..end]) {
            learn_rules(&s[last..at], known);
            last = at + len;
        }
    }
    learn_rules(&s[last..end], known);
}

fn learn_rules(text: &str, known: &mut Known) {
    for f in find_rules(text, known.rules, &[], None) {
        known.learn(&text[f.start..f.end], f.kind);
    }
}

fn append_remapped_child(out: &mut Discovery, child: Discovery, offsets: &[usize]) {
    out.spans.extend(child.spans.into_iter().map(|f| {
        Span::new(offsets[f.start], offsets[f.end], f.kind).with_context(offsets[f.context])
    }));
    out.encoded.extend(child.encoded.into_iter().map(|e| Encoded {
        text: e.text, offsets: e.offsets.into_iter().map(|i| offsets[i]).collect(),
    }));
}

pub(super) fn discover_plain(s: &str, start: usize, end: usize, known: &mut Known, out: &mut Discovery, cut: bool) {
    let mut last = start;
    for (at, _) in s[start..end].match_indices("data:image/") {
        let at = start + at;
        if at < last { continue; }
        if let Some(len) = image_url_end(&s[at..end]) {
            discover_rules(s, last, at, known, out, false);
            last = at + len;
            out.spans.push(Span::new(at, last, KEEP_SPAN));
        }
    }
    discover_rules(s, last, end, known, out, cut);
}

fn discover_rules(s: &str, start: usize, end: usize, known: &mut Known, out: &mut Discovery, cut: bool) {
    let text = &s[start..end];
    let spans = find_rules(text, known.rules, &[], None);
    // A match ending at a stored cut is not evidence of the credential's complete value.
    for f in &spans {
        if !cut || f.end != text.len() { known.learn(&text[f.start..f.end], f.kind); }
    }
    out.spans.extend(spans.into_iter().map(|f| f.offset(start)));
    for (i, _) in text.match_indices("[REDACTED") {
        if let Some(marker) = REDACTION_MARKERS.iter().find(|m| text[i..].starts_with(**m)) {
            out.spans.push(Span::new(start + i, start + i + marker.len(), KEEP_SPAN));
        }
    }
}

/// Finds all plain-text rule spans, image `KEEP_SPAN`s, and redaction-marker `KEEP_SPAN`s
/// in `s` without mutating any [`Known`] table, sorted and resolved via [`first_and_longest`].
pub(super) fn find_plain_spans(s: &str, set: &RuleSet) -> Vec<Span> {
    find_plain_spans_with(s, set, &[], None)
}

/// [`find_plain_spans`] in a text that goes on, `decided` being what the rest of it says about [`open_keys`]. After
/// a byte `prev` a match may start earlier or be none, so one that starts with the text is left out.
pub(super) fn find_plain_spans_with(
    s: &str,
    set: &RuleSet,
    decided: &[(usize, Option<usize>)],
    prev: Option<u8>,
) -> Vec<Span> {
    let mut spans = Vec::new();
    let mut last = 0usize;
    let push_segment = |seg_start: usize, seg_end: usize, spans: &mut Vec<Span>| {
        let text = &s[seg_start..seg_end];
        let inside = decided.iter().filter(|(at, _)| (seg_start..seg_end).contains(at));
        let decided: Vec<_> = inside.map(|&(at, end)| (at - seg_start, end.map(|end| end - seg_start))).collect();
        let prev = prev.filter(|_| seg_start == 0);
        // an image ends the text before it, whatever comes after `s`
        let reached_eof = |f: &Span| f.reached_eof && seg_end == s.len();
        let found = find_rules(text, set, &decided, prev).into_iter();
        spans.extend(found.map(|f| Span { reached_eof: reached_eof(&f), ..f.offset(seg_start) }));
        for (i, _) in text.match_indices("[REDACTED") {
            if let Some(marker) = REDACTION_MARKERS.iter().find(|m| text[i..].starts_with(**m)) {
                spans.push(Span::new(seg_start + i, seg_start + i + marker.len(), KEEP_SPAN));
            }
        }
    };
    for (at, _) in s.match_indices("data:image/") {
        if at < last {
            continue;
        }
        if let Some(len) = image_url_end(&s[at..]) {
            push_segment(last, at, &mut spans);
            last = at + len;
            spans.push(Span::new(at, last, KEEP_SPAN));
        }
    }
    push_segment(last, s.len(), &mut spans);
    first_and_longest(spans)
}

#[cfg(test)]
thread_local! {
    /// How many bytes the rules have searched.
    pub(super) static SEARCHED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// What the rules find in plain text, where they overlap the first to start and of those the longest.
fn find_rules(s: &str, set: &RuleSet, decided: &[(usize, Option<usize>)], prev: Option<u8>) -> Vec<Span> {
    #[cfg(test)]
    SEARCHED.set(SEARCHED.get() + s.len());
    let mut found = Vec::new();
    if s.len() < 3 {
        return found;
    }
    let mut exact_hit = 0u128;
    if let Some(ac) = &set.exact_ac {
        for m in ac.find_overlapping_iter(s) {
            exact_hit |= set.exact_pat_masks[m.pattern().as_usize()];
            if exact_hit == set.all_exact_mask {
                break;
            }
        }
    }
    let mut fold_hit = 0u128;
    if let Some(ac) = &set.fold_ac {
        for m in ac.find_overlapping_iter(s) {
            fold_hit |= set.fold_pat_masks[m.pattern().as_usize()];
            if fold_hit == set.all_fold_mask {
                break;
            }
        }
    }
    let mut candidates = (!set.exact_required_mask | exact_hit)
        & (!set.fold_required_mask | fold_hit)
        & set.valid_rules_mask;
    let has_private_key = (exact_hit & PRIVATE_KEY_BIT) != 0;
    if candidates == 0 && set.unfiltered_rules.is_empty() && !has_private_key {
        return found;
    }
    let run_rule = |rule: &Rule, found: &mut Vec<Span>| {
        if rule.re.captures_len() > 1 {
            for caps in rule.re.captures_iter(s) {
                let all = caps.get(0).unwrap();
                let m = caps.get(1).unwrap_or(all);
                rule.take(s, prev, all.start(), m.start(), m.end(), found);
            }
        } else {
            for m in rule.re.find_iter(s) {
                rule.take(s, prev, m.start(), m.start(), m.end(), found);
            }
        }
    };
    while candidates != 0 {
        let idx = candidates.trailing_zeros() as usize;
        candidates &= candidates - 1;
        run_rule(&set.rules[idx], &mut found);
    }
    for &idx in &set.unfiltered_rules {
        let rule = &set.rules[idx];
        if !rule.markers.is_empty() && !rule.markers.iter().any(|m| s.contains(m.as_str())) {
            continue;
        }
        if !rule.fold.is_empty() {
            let lower = ascii_lower(s);
            if !rule.fold.iter().any(|m| lower.contains(m.as_str())) {
                continue;
            }
        }
        run_rule(rule, &mut found);
    }
    if has_private_key {
        open_keys(s, decided, &mut found);
    }
    if found.is_empty() {
        return found;
    }
    no_ids(s, &mut found);
    if has_private_key {
        names_after_keys(s, &mut found);
    }
    first_and_longest(found)
}

/// A name right after a private key has the END line's last letters in its match, but names the value without them too.
fn names_after_keys(s: &str, found: &mut [Span]) {
    let ends = |f: &&Span| f.kind == "PRIVATE_KEY" && s.as_bytes().get(f.end).is_some_and(u8::is_ascii_alphanumeric);
    let keys: Vec<(usize, usize)> = found.iter().filter(ends).map(|f| (f.start, f.end)).collect();
    for f in found {
        if let Some(&(_, end)) = keys.iter().find(|&&(start, end)| start <= f.context && f.context < end && end < f.start) {
            f.context = end;
        }
    }
}

pub(super) const REDACTION_MARKERS: &[&str] = &[
    "[REDACTED]", "[REDACTED:PRIVATE_KEY]", "[REDACTED:API_KEY]", "[REDACTED:TOKEN]",
    "[REDACTED:PASSWORD]", "[REDACTED:SECRET]",
];

pub(super) fn is_marker(s: &str) -> bool {
    REDACTION_MARKERS.contains(&s)
}

impl Rule {
    /// Adds the value at `s[a..b]`, of a match that starts at `context`, unless a guard turns it away. `prev` is a byte
    /// before `s` that leaves a match at its start out, but for a private key, whose header starts anywhere.
    fn take(&self, s: &str, prev: Option<u8>, context: usize, a: usize, b: usize, found: &mut Vec<Span>) {
        let bytes = s.as_bytes();
        if b <= a
            || a > 0 && self.bound.contains(&bytes[a - 1])
            || context == 0 && prev.is_some() && self.kind != "PRIVATE_KEY"
            || b < bytes.len() && self.bound.contains(&bytes[b])
            || self.ok.is_some_and(|ok| !ok(&s[a..b]))
            || self.at.is_some_and(|at| !at(s, a, b))
        {
            return;
        }
        found.push(Span::new(a, b, self.kind).with_context(context));
    }
}

/// The header of a PEM private key, as the PRIVATE_KEY rule has it.
pub(super) static KEY_HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----").unwrap());

/// Where a header starts that `text` ends in, after its first word.
pub(super) fn cut_header(text: &str) -> Option<usize> {
    static CUT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-----BEGIN(?: [A-Z0-9 ]{0,128}-{0,4})?$").unwrap());
    CUT.find(text).map(|m| m.start())
}

pub(super) const MAX_ARMOR_HEADER_LINES: usize = 16;
pub(super) const MAX_ARMOR_HEADER_BYTES: usize = 2048;

/// Finds the private keys whose END line is missing, cut off or never pasted: the header and the base64 lines after
/// it, through the last of them, so what follows the key is kept. A header with no key lines after it only names
/// one. A key with its END line is the PRIVATE_KEY rule's, whose longer find wins.
///
/// Where the lines go on after `s`, `decided` has the header's start and where they end in `s` after all, if they do.
fn open_keys(s: &str, decided: &[(usize, Option<usize>)], found: &mut Vec<Span>) {
    for header in KEY_HEADER.find_iter(s) {
        let (end, reached_eof) = match decided.iter().find(|(at, _)| *at == header.start()) {
            Some(&(_, end)) => (end, false),
            None => key_lines_end(s.as_bytes(), header.end()),
        };
        if let Some(end) = end {
            found.push(Span { reached_eof, ..Span::new(header.start(), end, "PRIVATE_KEY") });
        }
    }
}

pub(super) fn key_base64_tail(line: &[u8]) -> bool {
    line.len() >= 16 || line.iter().any(|&c| c.is_ascii_digit() || b"+/=".contains(&c))
}

pub(super) fn is_pgp_crc(line: &[u8]) -> bool {
    line.len() == 5
        && line[0] == b'='
        && line[1..].iter().all(|&c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/')
}

pub(super) fn is_partial_pgp_crc(line: &[u8]) -> bool {
    !line.is_empty()
        && line.len() <= 5
        && line[0] == b'='
        && line[1..].iter().all(|&c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/')
}

pub(super) fn blanks_end(b: &[u8], mut i: usize) -> usize {
    while i < b.len() {
        if b" \t".contains(&b[i]) {
            i += 1;
        } else if b[i..].starts_with(b"\\t") {
            i += 2;
        } else {
            break;
        }
    }
    i
}

pub(super) fn is_partial_line_break_at_eof(b: &[u8], i: usize) -> bool {
    let rest = &b[i..];
    !rest.is_empty()
        && [b"\r\n".as_slice(), b"\\r\\n", b"\\n", b"\\t"]
            .iter()
            .any(|tok| tok.len() > rest.len() && tok.starts_with(rest))
}

fn is_partial_end_marker(tail: &[u8]) -> bool {
    if tail.is_empty() || tail.len() > 80 {
        return false;
    }
    const PREFIX: &[u8] = b"-----END ";
    if tail.len() <= PREFIX.len() {
        return PREFIX.starts_with(tail);
    }
    tail.starts_with(PREFIX)
        && tail[PREFIX.len()..]
            .iter()
            .all(|&c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b' ' || c == b'-')
}

/// Where the base64 lines that start on the line after `at` end, if any do, plus `reached_eof`
/// indicating whether the scan genuinely touched `b.len()`.
///
/// Skips optional RFC 1421 / RFC 4880 armor header lines (`<= 16` lines / `<= 2 KiB`) and an
/// optional single separating blank line before base64 lines (including PGP `=XXXX` CRC24 trailer
/// lines). Every line of a key but its last is as long as its first, 64 or 70 characters, so a
/// line of another length ends the key; a short last line is taken only when it reads like base64,
/// not a word (`Done`) on a line of its own after the key.
pub(super) fn key_lines_end(b: &[u8], at: usize) -> (Option<usize>, bool) {
    let after_blanks = blanks_end(b, at);
    if after_blanks == b.len() || is_partial_line_break_at_eof(b, after_blanks) {
        return (None, true);
    }
    let Some(mut line_start) = line_break(b, after_blanks) else {
        return (None, false);
    };

    // Phase 1: optional RFC 1421 / RFC 4880 armor header lines + optional single blank line.
    let mut header_lines = 0usize;
    let mut header_bytes = 0usize;
    let mut saw_blank = false;
    while header_lines < MAX_ARMOR_HEADER_LINES {
        let s = blanks_end(b, line_start);
        if s == b.len() || is_partial_line_break_at_eof(b, s) {
            return (None, true);
        }
        if let Some(next) = line_break(b, s) {
            line_start = next;
            saw_blank = true;
            break;
        }
        let mut p = s;
        while p < b.len() && (b[p].is_ascii_alphanumeric() || b[p] == b'-') {
            p += 1;
        }
        if p > s && b[s].is_ascii_alphabetic() {
            if p == b.len() && p - s <= 64 && header_bytes + (p - line_start) <= MAX_ARMOR_HEADER_BYTES {
                let tok = &b[s..p];
                if tok.contains(&b'-') || (tok.len() < 16 && !key_base64_tail(tok)) {
                    return (None, true);
                }
                break;
            }
            if p < b.len() && b[p] == b':' {
                let valid_after_colon = p + 1 == b.len()
                    || b[p + 1] == b' '
                    || b[p + 1] == b'\t'
                    || line_break(b, p + 1).is_some()
                    || is_partial_line_break_at_eof(b, p + 1);
                if valid_after_colon {
                    let mut q = p + 1;
                    let mut exceeded = false;
                    while q < b.len() {
                        if header_bytes + (q - line_start) > MAX_ARMOR_HEADER_BYTES {
                            exceeded = true;
                            break;
                        }
                        if line_break(b, q).is_some() || is_partial_line_break_at_eof(b, q) {
                            break;
                        }
                        if b[q] == b'\r' || b[q] == b'\n' {
                            break;
                        }
                        q += 1;
                    }
                    if exceeded {
                        break;
                    }
                    if q == b.len() || is_partial_line_break_at_eof(b, q) {
                        return (None, true);
                    }
                    if let Some(next) = line_break(b, q) {
                        let line_len = next - line_start;
                        if header_bytes + line_len > MAX_ARMOR_HEADER_BYTES {
                            break;
                        }
                        header_bytes += line_len;
                        header_lines += 1;
                        line_start = next;
                        continue;
                    }
                    break;
                }
            }
        }
        break;
    }
    if !saw_blank {
        let s = blanks_end(b, line_start);
        if s == b.len() || is_partial_line_break_at_eof(b, s) {
            return (None, true);
        }
        if let Some(next) = line_break(b, s) {
            line_start = next;
        }
    }

    // Phase 2: base64 body lines + optional PGP `=XXXX` CRC24 line + partial `-----END` detection.
    let mut full = 0usize;
    let mut end: Option<usize> = None;
    let mut saw_short_tail = false;
    loop {
        let start = blanks_end(b, line_start);
        if start == b.len() || is_partial_line_break_at_eof(b, start) {
            return (end, true);
        }
        if end.is_some() && is_partial_end_marker(&b[start..]) {
            return (end, true);
        }
        let mut j = start;
        while j < b.len() && (b[j].is_ascii_alphanumeric() || b"+/=".contains(&b[j])) {
            j += 1;
        }
        let k = blanks_end(b, j);
        let line = &b[start..j];
        let at_end_of_buf = j == b.len() || k == b.len() || is_partial_line_break_at_eof(b, k);
        let next_brk = line_break(b, k);
        if line.is_empty() || (!at_end_of_buf && next_brk.is_none() && !b"\"'`".contains(&b[k])) {
            return (end, false);
        }
        if saw_short_tail {
            if is_pgp_crc(line) {
                end = Some(j);
                if at_end_of_buf {
                    return (end, true);
                }
                if let Some(next) = next_brk {
                    let ns = blanks_end(b, next);
                    if ns == b.len()
                        || is_partial_line_break_at_eof(b, ns)
                        || is_partial_end_marker(&b[ns..])
                    {
                        return (end, true);
                    }
                }
                return (end, false);
            }
            if j == b.len() && is_partial_pgp_crc(line) {
                return (end, true);
            }
            return (end, false);
        }
        if full > 0 && is_pgp_crc(line) {
            end = Some(j);
            if at_end_of_buf {
                return (end, true);
            }
            if let Some(next) = next_brk {
                let ns = blanks_end(b, next);
                if ns == b.len()
                    || is_partial_line_break_at_eof(b, ns)
                    || is_partial_end_marker(&b[ns..])
                {
                    return (end, true);
                }
            }
            return (end, false);
        }
        if full > 0 && j == b.len() && is_partial_pgp_crc(line) {
            return (end, true);
        }
        if full == 0 {
            if line.len() < 16 {
                if at_end_of_buf {
                    if k == b.len() && key_base64_tail(line) {
                        return (Some(j), true);
                    }
                    if j == b.len() {
                        return (None, true);
                    }
                }
                return (None, false);
            }
            full = line.len();
            end = Some(j);
        } else if line.len() > full {
            return (end, false);
        } else if line.len() < full {
            if j == b.len() {
                if key_base64_tail(line) {
                    return (Some(j), true);
                }
                return (end, true);
            }
            if !key_base64_tail(line) {
                return (end, false);
            }
            end = Some(j);
            saw_short_tail = true;
        } else {
            end = Some(j);
        }
        if at_end_of_buf {
            return (end, true);
        }
        let Some(next) = next_brk else {
            return (end, false);
        };
        line_start = next;
    }
}

/// The position after the line break at `s[i]`, a real one or one escaped in a JSON string; `None` if there is none.
pub(super) fn line_break(s: &[u8], i: usize) -> Option<usize> {
    [&b"\r\n"[..], b"\n", b"\\r\\n", b"\\n"].iter().find(|brk| s[i..].starts_with(brk)).map(|brk| i + brk.len())
}

// ---- text cut at its end -------------------------------------------------------------------------------------

/// `spans`, what the rules found in `s`, with the start of a credential that a cut at `s`'s end may have left.
fn with_cut_tail(s: &str, set: &RuleSet, mut found: Discovery) -> Discovery {
    if let Some(tail) = cut_tail(s, set)
        && !found.spans.iter().any(|f| f.kind == KEEP_SPAN && f.start < tail.end && tail.start < f.end)
    {
        found.spans.push(tail);
        found.spans = first_and_longest(found.spans);
    }
    found
}

/// How far before the last run of non-blanks a name and its separator are looked for: `DB_PASSWORD = `,
/// `Authorization: Bearer `.
const CUT_CONTEXT: usize = 64;

/// An Authorization header's scheme and the start of its credential.
static CUT_AUTHORIZATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?i)authori[sz]ation{QUOTE}[ \t]*[:=][ \t]*{QUOTE}(?:bearer|basic)[ \t]+([A-Za-z0-9_\-.~+/]+=*)$")).unwrap()
});

/// A URL's user and the start of its password, before the `@` the cut took.
static CUT_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"[A-Za-z][A-Za-z0-9+.-]*://[^\t\n\x0C\r :@/?#"'<>]*:([^\t\n\x0C\r :@/?#"'<>]+)$"#).unwrap()
});

/// A secret's name, then the start of its value.
static CUT_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)([A-Za-z0-9_.-]*(?:{})[A-Za-z0-9_.-]*){QUOTE}[ \t]*[:=][ \t]*{QUOTE}({SECRET_CH}+)$",
        names_pattern()
    ))
    .unwrap()
});

/// The start of a credential at `s`'s end that a cut may have left and no rule recognises without its end: a private
/// key with nothing after its header but base64 lines, however little of them is left; a token's marker and what
/// follows it, when that reads as random (a digit or a capital in it, a digit after AKIA or ASIA); the start of a value after an Authorization
/// header's scheme, a URL's user or a secret's name. Each runs to the end with no blank in it but a separator's, so
/// text that ends in a blank, and ordinary words, are never taken.
fn cut_tail(s: &str, set: &RuleSet) -> Option<Span> {
    if let Some(key) = open_key_at_end(s) {
        return Some(key);
    }
    let run = s.char_indices().rev().find(|(_, c)| c.is_whitespace()).map_or(0, |(i, c)| i + c.len_utf8());
    if run == s.len() {
        return None;
    }
    let mut from = run.saturating_sub(CUT_CONTEXT);
    while !s.is_char_boundary(from) {
        from -= 1;
    }
    let window = &s[from..];
    let bytes = s.as_bytes();
    let span = |caps: &regex::Captures<'_>, group: usize, kind| {
        Span::new(from + caps.get(group).unwrap().start(), s.len(), kind)
            .with_context(from + caps.get(0).unwrap().start())
    };
    let lower = ascii_lower(window);
    let token_marker = set.rules.iter().filter(|r| matches!(r.kind, "API_KEY" | "TOKEN"))
        .any(|r| r.markers.iter().any(|m| window.contains(m.as_str())));
    if let Some(caps) = token_marker.then(|| set.cut_token.captures(window)).flatten() {
        let all = caps.get(0).unwrap();
        let a = from + all.start();
        // AKIA and ASIA start words in capitals too (ASIAN); an AWS key id's start has a digit in it
        let v = caps[1].as_bytes();
        let aws = all.as_str().starts_with("AKIA") || all.as_str().starts_with("ASIA");
        let random = v.iter().any(u8::is_ascii_digit) || !aws && v.iter().any(u8::is_ascii_uppercase);
        // a product's guard turns away starts that read as names (a lowercase-hex-only token's `name_v2`)
        let random = random && set.cut_guard.is_none_or(|guard| guard(all.as_str(), &caps[1]));
        if random && (a == 0 || !TOKEN_CH.contains(&bytes[a - 1])) {
            return Some(span(&caps, 0, if all.as_str().starts_with("eyJ") { "TOKEN" } else { "API_KEY" }));
        }
    }
    if let Some(caps) = lower.contains("authori").then(|| CUT_AUTHORIZATION.captures(window)).flatten() {
        let v = caps.get(1).unwrap();
        if not_a_variable(v.as_str()) && !SNAKE_NAME.is_match(v.as_str()) && !WORDS.is_match(v.as_str()) {
            return Some(span(&caps, 1, "TOKEN"));
        }
    }
    if let Some(caps) = window.contains("://").then(|| CUT_URL.captures(window)).flatten() {
        // all digits is a port: https://example.org:8443
        let v = caps.get(1).unwrap();
        if not_a_variable(v.as_str()) && !v.as_str().bytes().all(|c| c.is_ascii_digit()) {
            return Some(span(&caps, 1, "PASSWORD"));
        }
    }
    if let Some(caps) = name_marker(&lower).then(|| CUT_FIELD.captures(window)).flatten() {
        let v = caps.get(2).unwrap();
        if secret_name(&caps[1]) && not_a_variable(v.as_str()) && field_at(s, from + v.start(), s.len()) {
            return Some(span(&caps, 2, "SECRET"));
        }
    }
    None
}

/// The last private key's header in `s`, when only lines of base64 follow it to the end (lines broken as written or
/// as a JSON string escapes them, a cut escape at the very end included) and some base64 does: the whole key the cut
/// took the END line of, even a first line too short for [`open_keys`] to take.
fn open_key_at_end(s: &str) -> Option<Span> {
    if !s.contains("PRIVATE KEY") {
        return None;
    }
    let header = KEY_HEADER.find_iter(s).last()?;
    let rest = s[header.end()..].replace("\\r", "\n").replace("\\n", "\n");
    let rest = rest.strip_suffix('\\').unwrap_or(&rest);
    let mut body = false;
    for line in rest.split(['\n', '\r']).map(|line| line.trim_matches([' ', '\t'])) {
        if !line.bytes().all(|c| c.is_ascii_alphanumeric() || b"+/=".contains(&c)) {
            return None;
        }
        body |= !line.is_empty();
    }
    body.then(|| Span::new(header.start(), s.len(), "PRIVATE_KEY"))
}


/// The first to start, and of those the longest, wins where spans overlap; of two the same, the one found first,
/// so a key in API_KEY=… is an API_KEY, not a SECRET.
pub(super) fn first_and_longest(mut found: Vec<Span>) -> Vec<Span> {
    found.sort_by(|x, y| x.start.cmp(&y.start).then(y.end.cmp(&x.end)));
    let mut next = 0;
    found.retain(|f| {
        if f.start < next {
            return false;
        }
        next = f.end;
        true
    });
    found
}

// ---- values found in a scope ----------------------------------------------------------------------------------

enum HashBucket {
    One(usize),
    Many(Vec<usize>),
}

impl HashBucket {
    #[inline]
    fn push(&mut self, idx: usize) {
        match self {
            Self::One(prev) => {
                let p = *prev;
                *self = Self::Many(vec![p, idx]);
            }
            Self::Many(list) => list.push(idx),
        }
    }
}

struct KnownEchoMatcher {
    ac: AhoCorasick,
    pat_entries: Vec<HashBucket>,
}

/// The values of [`MIN_KNOWN`] characters or more found in a scope, each with the kind it was first found as.
pub(super) struct Known {
    /// The rules this scope finds credentials with.
    pub(super) rules: &'static RuleSet,
    entries: Vec<(String, &'static str)>,
    by_hash: HashMap<u64, HashBucket>,
    echo_matcher: OnceLock<Option<KnownEchoMatcher>>,
    pub(super) total_bytes: usize,
    pub(super) max_entry_len: usize,
    limit_exceeded: bool,
}

impl Known {
    pub(super) fn new(rules: &'static RuleSet) -> Self {
        Self {
            rules,
            entries: Vec::new(),
            by_hash: HashMap::new(),
            echo_matcher: OnceLock::new(),
            total_bytes: 0,
            max_entry_len: 0,
            limit_exceeded: false,
        }
    }

    /// An empty set over the same rules, for finds that are not learned.
    pub(super) fn scratch(&self) -> Self {
        Self::new(self.rules)
    }

    pub(super) fn max_entry_len(&self) -> usize {
        self.max_entry_len
    }

    pub(super) fn entries(&self) -> &[(String, &'static str)] {
        &self.entries
    }

    fn echo_matcher(&self) -> Option<&KnownEchoMatcher> {
        if self.entries.is_empty() {
            return None;
        }
        self.echo_matcher
            .get_or_init(|| {
                let mut prefix_map: HashMap<&[u8], usize> =
                    HashMap::with_capacity(self.entries.len());
                let mut patterns: Vec<&[u8]> = Vec::with_capacity(self.entries.len());
                let mut pat_entries: Vec<HashBucket> = Vec::with_capacity(self.entries.len());
                for (entry_idx, (v, _)) in self.entries.iter().enumerate() {
                    let prefix = &v.as_bytes()[..v.len().min(KNOWN_AC_PREFIX_BYTES)];
                    match prefix_map.entry(prefix) {
                        Entry::Vacant(e) => {
                            let pat_idx = patterns.len();
                            e.insert(pat_idx);
                            patterns.push(prefix);
                            pat_entries.push(HashBucket::One(entry_idx));
                        }
                        Entry::Occupied(e) => {
                            pat_entries[*e.get()].push(entry_idx);
                        }
                    }
                }
                let ac = AhoCorasickBuilder::new()
                    .match_kind(MatchKind::Standard)
                    .build(&patterns)
                    .ok()?;
                Some(KnownEchoMatcher { ac, pat_entries })
            })
            .as_ref()
    }

    /// Conservative cheap pre-filter returning `false` only when `apply(s, &find(s, &mut self.scratch()), self)`
    /// is guaranteed to return `None`.
    #[allow(dead_code)]
    pub(super) fn may_change(&self, s: &str) -> bool {
        if s.contains('"') {
            return true;
        }
        if s.len() >= 3 && self.rules.may_match_any_rule(s) {
            return true;
        }
        self.echo_matcher()
            .is_some_and(|m| m.ac.is_match(s.as_bytes()))
    }

    /// Where the first value starts in `text` that is known through the text's end and longer than what is left of it.
    /// One that `text` has less of than the matcher's prefix is not looked for. `prev` is the byte before `text`;
    /// `spend` is told how many bytes were compared.
    pub(super) fn open_echo(
        &self,
        text: &str,
        prev: Option<u8>,
        spend: impl Fn(usize) -> StoreResult<()>,
    ) -> StoreResult<Option<usize>> {
        let Some(matcher) = self.echo_matcher() else { return Ok(None) };
        let b = text.as_bytes();
        let mut first: Option<usize> = None;
        for m in matcher.ac.find_overlapping_iter(b) {
            let (start, rest) = (m.start(), &b[m.start()..]);
            let before = if start > 0 { Some(b[start - 1]) } else { prev };
            if first.is_some_and(|f| f <= start)
                || before.is_some_and(|c| c.is_ascii_alphanumeric()) && rest[0].is_ascii_alphanumeric()
            {
                continue;
            }
            let entries = match &matcher.pat_entries[m.pattern().as_usize()] {
                HashBucket::One(entry) => std::slice::from_ref(entry),
                HashBucket::Many(entries) => entries,
            };
            for &entry in entries {
                let v = self.entries[entry].0.as_bytes();
                if v.len() > rest.len() {
                    let same = v.iter().zip(rest).take_while(|(x, y)| x == y).count();
                    spend(same)?;
                    if same == rest.len() {
                        first = Some(start);
                        break;
                    }
                }
            }
        }
        Ok(first)
    }

    pub(super) fn learn(&mut self, v: &str, kind: &'static str) {
        if v.chars().count() < MIN_KNOWN || v.contains("[REDACTED") {
            return;
        }
        let h = xxh3_64(v.as_bytes());
        if let Some(bucket) = self.by_hash.get(&h) {
            let exists = match bucket {
                HashBucket::One(idx) => self.entries[*idx].0 == v,
                HashBucket::Many(idxs) => idxs.iter().any(|&idx| self.entries[idx].0 == v),
            };
            if exists {
                return;
            }
        }
        let entry_bytes = v.len().saturating_add(32);
        let projected = self.total_bytes.saturating_add(entry_bytes);
        if projected > MAX_SCOPE_BYTES {
            self.limit_exceeded = true;
            return;
        }
        self.total_bytes = projected;
        if v.len() > self.max_entry_len {
            self.max_entry_len = v.len();
        }
        let new_idx = self.entries.len();
        self.entries.push((v.to_owned(), kind));
        match self.by_hash.entry(h) {
            Entry::Vacant(e) => {
                e.insert(HashBucket::One(new_idx));
            }
            Entry::Occupied(mut e) => {
                e.get_mut().push(new_idx);
            }
        }
        self.echo_matcher.take();
    }

    pub(super) fn check_limit(&self) -> StoreResult<()> {
        if self.limit_exceeded || self.total_bytes > MAX_SCOPE_BYTES {
            return Err(StoreError::ScopeLimitExceeded(format!(
                "redaction scope secret set exceeded MAX_SCOPE_BYTES ({MAX_SCOPE_BYTES} B)"
            )));
        }
        Ok(())
    }

    /// A real field value supplies secrecy, including phrases and eight-digit tokens. Schemes name how a
    /// credential is sent; learn their payload so an echo without the scheme is also removed.
    pub(super) fn learn_field(&mut self, key: &str, v: &str) {
        // Callers have already distinguished real fields from references using their saved discovery.
        if key.eq_ignore_ascii_case("key") && !bare_key(v) {
            return;
        }
        self.learn(auth_payload(v), "SECRET");
    }
}

pub(super) fn is_protected(rule_spans: &[Span], a: usize, b: usize) -> bool {
    let at = rule_spans.partition_point(|f| f.end <= a);
    rule_spans[at..]
        .iter()
        .take_while(|f| f.start < b)
        .any(|f| f.kind == KEEP_SPAN)
}

pub(super) fn append_known_echoes(
    text: &str,
    rule_spans: &[Span],
    known: &Known,
    place: Option<&dyn Fn(usize) -> usize>,
    last_committed_byte: Option<u8>,
    max_entry_len: Option<usize>,
    found: &mut Vec<Span>,
) {
    let within = Echoes { until: text.len(), last_committed_byte, max_entry_len };
    append_echoes(text, rule_spans, known, place, within, found);
}

/// [`append_known_echoes`] for the values that start before `until` in a text that is all there.
pub(super) fn append_known_echoes_until(
    text: &str,
    until: usize,
    rule_spans: &[Span],
    known: &Known,
    place: Option<&dyn Fn(usize) -> usize>,
    found: &mut Vec<Span>,
) {
    let within = Echoes { until, last_committed_byte: None, max_entry_len: None };
    append_echoes(text, rule_spans, known, place, within, found);
}

/// Which known values are looked for in a text.
struct Echoes {
    until: usize,
    last_committed_byte: Option<u8>,
    max_entry_len: Option<usize>,
}

fn append_echoes(
    text: &str,
    rule_spans: &[Span],
    known: &Known,
    place: Option<&dyn Fn(usize) -> usize>,
    Echoes { until, last_committed_byte: prev, max_entry_len }: Echoes,
    found: &mut Vec<Span>,
) {
    let Some(matcher) = known.echo_matcher() else {
        return;
    };
    let text_bytes = text.as_bytes();
    // the matcher tells by the start of a value
    let searched = &text_bytes[..until.saturating_add(KNOWN_AC_PREFIX_BYTES).min(text.len())];
    for m in matcher.ac.find_overlapping_iter(searched) {
        let start = m.start();
        if start >= until {
            continue;
        }
        let mut emit_if_match = |entry_idx: usize| {
            let (v, kind) = &known.entries[entry_idx];
            if max_entry_len.is_some_and(|cap| v.len() > cap) {
                return;
            }
            let end = start + v.len();
            if end > text_bytes.len() {
                return;
            }
            if v.len() > KNOWN_AC_PREFIX_BYTES
                && text_bytes[start + KNOWN_AC_PREFIX_BYTES..end]
                    != v.as_bytes()[KNOWN_AC_PREFIX_BYTES..]
            {
                return;
            }
            let (a, b) = place.map_or((start, end), |place| (place(start), place(end)));
            if stands_alone(text_bytes, start, end, prev) && !is_protected(rule_spans, a, b) {
                found.push(Span::new(a, b, kind));
            }
        };
        match &matcher.pat_entries[m.pattern().as_usize()] {
            HashBucket::One(idx) => emit_if_match(*idx),
            HashBucket::Many(idxs) => {
                for &idx in idxs {
                    emit_if_match(idx);
                }
            }
        }
    }
}

fn render_redacted_spans(s: &str, end: usize, spans: &[Span]) -> String {
    let mut out = String::with_capacity(end);
    let mut last = 0;
    for f in spans {
        if f.start >= end {
            break;
        }
        out.push_str(&s[last..f.start]);
        if f.kind == KEEP_SPAN {
            out.push_str(&s[f.start..f.end]);
        } else if f.kind.is_empty() {
            out.push_str(REDACTED);
        } else {
            out.push_str("[REDACTED:");
            out.push_str(f.kind);
            out.push(']');
        }
        last = f.end;
    }
    out.push_str(&s[last..end]);
    out
}

/// `s` with the rules' finds and every known value in it replaced; `None` when nothing is.
pub(super) fn apply(s: &str, rules: &Discovery, known: &Known) -> Option<String> {
    let mut found = rules.spans.clone();
    append_known_echoes(s, &rules.spans, known, None, None, None, &mut found);
    for encoded in &rules.encoded {
        let place = |at: usize| encoded.offsets[at];
        append_known_echoes(&encoded.text, &rules.spans, known, Some(&place), None, None, &mut found);
    }
    if !found.iter().any(|f| f.kind != KEEP_SPAN) {
        return None;
    }
    Some(render_redacted_spans(s, s.len(), &first_and_longest(found)))
}

/// Says `s[a..b]`, a known value, is the value itself and not a piece of a longer word: no letter or digit against
/// either end that is a letter or digit. When `a == 0`, checks `last_committed_byte` so window drains do not
/// falsely split a word like `x|secret1234`.
pub(super) fn stands_alone(s: &[u8], a: usize, b: usize, last_committed_byte: Option<u8>) -> bool {
    let alnum = |c: u8| c.is_ascii_alphanumeric();
    let left_byte = if a > 0 { Some(s[a - 1]) } else { last_committed_byte };
    let left_blocked = left_byte.is_some_and(|lb| alnum(lb) && alnum(s[a]));
    let right_blocked = b < s.len() && alnum(s[b]) && alnum(s[b - 1]);
    !left_blocked && !right_blocked
}


pub(super) fn discover_text_windowed(s: &str, known: &mut Known) -> StoreResult<()> {
    if s.len() <= STREAM_SMALL_STRING_BYTES {
        learn_text(s, known);
        return known.check_limit();
    }
    discover_stream(PlainSource::new(s), known)
}

pub(super) fn scrub_large_plain_text_into(s: &str, known: &Known, out: &mut impl Write) -> StoreResult<()> {
    let budget = VerifyBudget::new(s.len().saturating_mul(4).saturating_add(65_536));
    scrub_stream(PlainSource::new(s), known, Sink::Raw, &budget, out)
}
