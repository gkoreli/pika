use std::borrow::Cow;
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::sync::{LazyLock, OnceLock};

use aho_corasick::{AhoCorasick, AhoCorasickBuilder, AhoCorasickKind, MatchKind};
use regex::Regex;

use super::guards::{
    SIGNS, SNAKE_NAME, WORDS, ascii_lower, auth_payload, bare_key, basic_value, bearer_value,
    contextual_identifier, data_url, field_at, field_placeholder_prefix, field_reference, flag_at,
    header_at, hidden_in_url, image_url_end, key_at, name_marker, named_at, names_fold, names_pattern, no_ids,
    not_a_slug, not_a_variable, opaque, password_at, secret_field, secret_name, secret_value,
};
use super::json::decode_json_string_chunk;
use super::text::{LOOK_AHEAD_BYTES, MAX_TEXT_BYTES};
use super::{MAX_SCOPE_BYTES, MIN_KNOWN, REDACTED};
use crate::util::xxh3_64;

// ---- finding --------------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
pub(super) struct Span {
    pub(super) start: usize,
    pub(super) end: usize,
    pub(super) kind: &'static str,
}

impl Span {
    pub(super) const fn new(start: usize, end: usize, kind: &'static str) -> Self {
        Self { start, end, kind }
    }

    /// The span in the text that the one it was found in starts at `by` of.
    pub(super) const fn offset(self, by: usize) -> Self {
        Self { start: self.start + by, end: self.end + by, ..self }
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
    /// Whether the match is the first value of `name=value; name=value` and goes on to the last.
    pairs: bool,
}

/// An English name before a Chinese copula.
fn copula_name() -> String {
    format!(r"(?:{}|pwd|api[ ]key|access[ ]key|secret[ ]key|key|(?-u:\b)pin(?:[ ]?code)?)", names_pattern())
}

const ALNUM: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const TOKEN_CH: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
/// A field's or a value's quote in [`unescaped_view`], where escaped quotes up to four strings deep are spaces + `"`.
const QUOTE: &str = r#"(?: {0,15}["'])?"#;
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
        r#"(?i)(?:{})[ \t]*(?:[:：=][ \t]*|[为為是][ \t]*[:：]?[ \t]*|は[ \t]*|는[ \t]*)?(?: {{0,15}}["'“「])?({SECRET_CH}{{3,63}}{SECRET_END})"#,
        names.join("|")
    ))
    .unwrap()
}

/// What is before the name of a header: a line's start, or a quote, optionally followed by the > or < of curl -v.
const HEADER: &str = r#"(?im)(?:^[ \t]*|["'][ \t]*)(?:[<>][ \t]*)?"#;
/// The characters of a command's argument, and those that it ends with: a sign after it is the shell's.
const ARGUMENT: &str = r#"[^\s"'`\\]{2,}[^\s"'`\\;),|&]"#;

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
        pairs: false,
    };
    let mut rules = vec![
        Rule {
            markers: strings(&["PRIVATE KEY"]),
            ..rule("PRIVATE_KEY", re(&format!(r"{KEY_BEGIN}[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----")))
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
            ..rule("TOKEN", re(r"(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})"))
        },
        // the code of a pair link: an id, the secret, and then a fingerprint, a time and a mode, as far as they are there
        Rule {
            markers: strings(&["/pair/"]),
            ..rule("TOKEN", re(r"/pair/[A-Za-z0-9_-]{1,64}#([A-Za-z0-9_-]{8}\.[A-Za-z0-9_-]{22}(?:\.[A-Za-z0-9_-]{1,43}){0,3})"))
        },
        // the password of user:password@host, or of :password@host as a Redis URL has it with no user, up to the last @
        // before the host
        Rule {
            markers: strings(&["://"]),
            ok: Some(not_a_variable),
            at: Some(hidden_in_url),
            ..rule("PASSWORD", re(r#"[A-Za-z][A-Za-z0-9+.-]*://[^\t\n\x0C\r :@/?#"'<>]*:([^\t\n\x0C\r /?#"'<>]{3,})@"#))
        },
        // the credential of an Authorization header, as a log, a curl -H or a JSON body writes it (header scrubbing). Docs
        // write a name in its place (Bearer ACCESS_TOKEN, Basic username:password), which the guards turn away.
        Rule {
            fold: strings(&["authori"]),
            ok: Some(bearer_value),
            ..rule("TOKEN", re(&format!(r"(?i)authori[sz]ation{QUOTE}[ \t]*[:=][ \t]*{QUOTE}bearer[ \t]+([A-Za-z0-9_\-.~+/]{{8,}}=*)")))
        },
        Rule {
            fold: strings(&["authori"]),
            ok: Some(basic_value),
            ..rule("TOKEN", re(&format!(r"(?i)authori[sz]ation{QUOTE}[ \t]*[:=][ \t]*{QUOTE}basic[ \t]+([A-Za-z0-9_\-.~+/]{{8,}}=*)")))
        },
        // the same header with any scheme or none
        Rule {
            fold: strings(&["authori"]),
            at: Some(header_at),
            ..rule("TOKEN", re(&format!("{HEADER}(?:proxy-)?authori[sz]ation{QUOTE}[ \\t]*:[ \\t]*{QUOTE}(?:[a-z][a-z0-9_-]*[ \\t]+)?({SECRET_CH}{{8,}})")))
        },
        // the values in a Cookie or a Set-Cookie header
        Rule {
            fold: strings(&["cookie"]),
            pairs: true,
            ..rule("TOKEN", re(&format!(r#"{HEADER}(?:set-)?cookie{QUOTE}[ \t]*:[ \t]*{QUOTE}[^\s=;,"'`\\]+=([^\r\n"'`\\]+)"#)))
        },
        // password = …, API_KEY: "…", as .env files and configs have them
        Rule {
            fold: names_fold(),
            ok: Some(secret_value),
            at: Some(field_at),
            ..rule("SECRET", re(&format!(r"(?i)[A-Za-z0-9_.-]*(?:{})[A-Za-z0-9_.-]*{QUOTE}[ \t]*[:=][ \t]*{QUOTE}({SECRET_CH}{{8,}})", names_pattern())))
        },
        // the same with a value that starts with a sign: password=$ecret1!
        Rule {
            fold: names_fold(),
            ok: Some(secret_value),
            at: Some(named_at),
            ..rule("SECRET", re(&format!(r#"(?i)(?:{}|_key|pass)[A-Za-z0-9_.-]*{QUOTE}[ \t]*[:=][ \t]*{QUOTE}([${{<\[][^\s"'`\\,;&|]{{7,}})"#, names_pattern())))
        },
        // a name that only ends like one: SERVICE_X_KEY, DB_PASS, pass; not PASS:, which test runners write
        Rule {
            markers: strings(&["_KEY", "_PASS", "pass:", "pass=", "pass\"", "pass'", "pass ="]),
            ok: Some(secret_value),
            at: Some(named_at),
            ..rule("SECRET", re(&format!(r"(?:^|[^A-Za-z0-9_.-])(?:[A-Z0-9_]*_(?:KEY|PASS)|(?:[a-z0-9_]*_)?pass){QUOTE}[ \t]*[:=][ \t]*{QUOTE}({SECRET_CH}{{8,}})")))
        },
        // on a command line: --password …, sshpass -p …, curl -u user:…
        Rule {
            fold: strings(&["-pass", "-secret", "-token", "-api", "-access", "-priv", "-credential"]),
            ok: Some(secret_value),
            at: Some(flag_at),
            ..rule("SECRET", re(&format!(r#"(?i)(?:^|[\s"'`(])--?(?:[a-z0-9]+-)*(?:{})[ \t]+{QUOTE}([^\s"'`\\-][^\s"'`\\]{{4,}}[^\s"'`\\;),|&])"#, names_pattern())))
        },
        Rule {
            markers: strings(&["sshpass"]),
            at: Some(password_at),
            ..rule("PASSWORD", re(&format!(r"sshpass[ \t]+-p[ \t]*{QUOTE}({ARGUMENT})")))
        },
        Rule {
            markers: strings(&["curl"]),
            at: Some(password_at),
            ..rule("PASSWORD", re(&format!(
                r#"curl(?:"[^"]*"|'[^']*'|\\\r?\n|[^\n|;&"'\\])*?\s(?:-[A-Za-z]*u|--user)[ \t=]+{QUOTE}[^\s:"'`\\]*:({ARGUMENT})"#
            )))
        },
        // a .netrc entry: machine <host> or default, then login <name>, then password …
        Rule {
            markers: strings(&["password"]),
            at: Some(password_at),
            ..rule("PASSWORD", re(
                r#"(?m)(?:^|[\r\n"'])[ \t]*(?:machine[ \t]+\S+|default)(?:[ \t]+|[ \t]*\r?\n[ \t]*)login[ \t]+\S+(?:(?:[ \t]+|[ \t]*\r?\n[ \t]*)account[ \t]+\S+)?(?:[ \t]+|[ \t]*\r?\n[ \t]*)password[ \t]+([^\s"'`\\]+)(?:[ \t]*(?:\r?$|["'])|[ \t]+(?:account|macdef)\b)"#
            ))
        },
        // a field called key and nothing more, as a providers file has one: "key": "oc_sk_…". Only a long value of
        // letters and digits both, since code calls anything a key: a map's "key": "value", sort_key, keyboard.
        Rule {
            fold: strings(&["key"]),
            ok: Some(secret_value),
            at: Some(field_at),
            ..rule("SECRET", re(&format!(r"(?i)(?:^|[^A-Za-z0-9_.-]){QUOTE}key{QUOTE}[ \t]*[:=][ \t]*{QUOTE}({SECRET_CH}{{16,}})")))
        },
        // a password after its name in Chinese, Japanese or Korean, as people write one into a message. Nothing in
        // code is called 密码, so any value of four or more is taken; a sentence's closing stop is no part of it.
        Rule {
            fold: lower_all(CJK_PASSWORD_NAMES),
            ok: Some(not_a_variable),
            ..rule("PASSWORD", cjk_named(CJK_PASSWORD_NAMES))
        },
        // a key, a secret or a token after its name the same way: 密钥为 …, 令牌是 …
        Rule {
            fold: lower_all(CJK_KEY_NAMES),
            at: Some(key_at),
            ..rule("SECRET", cjk_named(CJK_KEY_NAMES))
        },
        // an English name for one before 为, 為, 是 or ：, as a Chinese message has it: apikey 为 …, token 是 …
        Rule {
            fold: strings(CJK_COPULAS),
            at: Some(key_at),
            ..rule(
                "SECRET",
                re(&format!(
                    r#"(?i){}{QUOTE}[ \t]*(?:[为為是][ \t]*[:：]?|：)[ \t]*(?: {{0,15}}["'“「])?({SECRET_CH}{{3,}}{SECRET_END})"#,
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

/// Says whether the start of a token a cut left at a text's end (`all`: marker and value; `value`: after the marker)
/// is a credential's start rather than a name, for prefixes a product adds whose values have a narrower alphabet.
pub type CutGuard = fn(all: &str, value: &str) -> bool;

/// The prefixes [`RuleSet::standard`]'s token rules start with, as [`cut_tail`] looks for them at a cut's end.
const STANDARD_CUT_PREFIXES: &str =
    r"sk-|[a-z]{2,4}_sk_|gh[pousr]_|github_pat_|glpat-|AIza|xox[abposr]-|[sr]k_live_|AKIA|ASIA|hf_|gsk_|xai-|npm_|pypi-|dop_v1_|SG\.";

/// Dedicated bit in `exact_pat_masks` indicating `"PRIVATE KEY"` appeared (for `open_keys`).
const PRIVATE_KEY_BIT: u128 = 1u128 << 127;
/// Dedicated bit in `fold_pat_masks` indicating a secret field name appeared (for `quoted_fields`).
const QUOTED_FIELD_BIT: u128 = 1u128 << 126;
/// Maximum rules tracked in the inline `u128` bitmask (`0..126`); any excess runs unconditionally.
const MAX_MASK_RULES: usize = 126;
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
    /// A token's marker, as the rules have them, and its first characters through the text's end.
    cut_token: Regex,
    cut_guard: Option<CutGuard>,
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
                pairs: false,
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

        // Always track `"PRIVATE KEY"` for `open_keys` and secret field name markers for `quoted_fields`.
        add_exact("PRIVATE KEY", PRIVATE_KEY_BIT);
        let mut add_fold = |marker: &str, bit: u128| {
            let lower_m = marker.to_ascii_lowercase();
            let pat_idx = *fold_map.entry(lower_m.clone()).or_insert_with(|| {
                let p = fold_patterns.len();
                fold_patterns.push(lower_m);
                fold_pat_masks.push(0);
                p
            });
            fold_pat_masks[pat_idx] |= bit;
        };
        for m in names_fold() {
            add_fold(&m, QUOTED_FIELD_BIT);
        }
        add_fold("auth", QUOTED_FIELD_BIT);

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
                    add_fold(m, bit);
                }
            }
        }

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
            cut_token,
            cut_guard,
        }
    }

    /// Whether something is looked for that no marker announces.
    fn has_unmarked(&self) -> bool {
        !self.unfiltered_rules.is_empty()
    }

    #[inline]
    fn may_match_any_rule(&self, s: &str) -> bool {
        if self.has_unmarked() {
            return true;
        }
        self.exact_ac.as_ref().is_some_and(|ac| ac.is_match(s))
            || self.fold_ac.as_ref().is_some_and(|ac| ac.is_match(s))
    }
}

/// Saved discovery spans for one string.
#[derive(Default)]
pub(super) struct Discovery {
    pub(super) spans: Vec<Span>,
}

impl Discovery {
    pub(super) fn redacts(&self) -> bool {
        self.spans.iter().any(|f| f.kind != KEEP_SPAN)
    }
}

/// A retained span protects an image or an explicit reference from both rules and learned values.
pub(super) const KEEP_SPAN: &str = "KEEP";

/// How a text ends.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum End {
    /// With its last byte.
    Whole,
    /// It was stored cut: more came after it.
    Cut,
    /// It is the head of a longer text, in the rest of which there may be the END line of a private key.
    Head { key_ends: bool },
}

/// A view of `s` of the exact same byte length with JSON string escapes resolved up to four strings deep:
/// `\"`, `\\\"`, `\\\\\\\"`, `\\{15}"` become spaces + `"`; `\n`, `\r`, `\t` (and `\r\n`, `\\\n` continuations)
/// become spaces + the control character(s). Every byte offset stays valid in `s`.
fn unescaped_view(s: &str) -> Cow<'_, str> {
    if !s.contains('\\') {
        return Cow::Borrowed(s);
    }
    let b = s.as_bytes();
    let mut out = b.to_vec();
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'\\' {
            i += 1;
            continue;
        }
        let start = i;
        while i < b.len() && b[i] == b'\\' {
            i += 1;
        }
        let k = i - start;
        match b.get(i).copied() {
            Some(b'"') if k <= 15 && (k & (k + 1)) == 0 => {
                out[start..i].fill(b' ');
                i += 1;
            }
            Some(b'r') if matches!(k, 1 | 2 | 4 | 8 | 3 | 6 | 12) => {
                let cont = matches!(k, 3 | 6 | 12);
                let unit = if cont { k / 3 } else { k };
                if i + 1 + unit < b.len()
                    && b[i + 1..i + 1 + unit].iter().all(|&c| c == b'\\')
                    && b[i + 1 + unit] == b'n'
                {
                    let end = i + 2 + unit;
                    out[start..end].fill(b' ');
                    if cont {
                        out[end - 3] = b'\\';
                    }
                    out[end - 2] = b'\r';
                    out[end - 1] = b'\n';
                    i = end;
                } else {
                    out[start..i].fill(b' ');
                    if cont {
                        out[i - 1] = b'\\';
                    }
                    out[i] = b'\r';
                    i += 1;
                }
            }
            Some(c @ (b'n' | b't')) if matches!(k, 1 | 2 | 4 | 8) || c == b'n' && matches!(k, 3 | 6 | 12) => {
                out[start..i].fill(b' ');
                if c == b'n' && matches!(k, 3 | 6 | 12) {
                    out[i - 1] = b'\\';
                }
                out[i] = if c == b'n' { b'\n' } else { b'\t' };
                i += 1;
            }
            _ => {}
        }
    }
    Cow::Owned(String::from_utf8(out).expect("ASCII-only replacement preserves UTF-8"))
}

/// Quoted JSON secret field (`"password":"..."` up to four strings deep, 0..=15 backslashes before `"`).
static QUOTED_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r#"(?i)(\\{{0,15}})"([^"\\\r\n]*(?:{}|_pass|_key)[^"\\\r\n]*|pass|key|auth)(\\{{0,15}})"[ \t\r\n]*:[ \t\r\n]*(\\{{0,15}})""#,
        names_pattern()
    ))
    .unwrap()
});

enum QuoteEnd {
    Closed(usize),
    Eof,
    Broken,
}

/// Finds the closing quote of a JSON string starting at `start` whose opening quote had `k` backslashes
/// (`k` in `0, 1, 3, 7, 15`), stopping before the closing quote's `k` backslashes.
fn closing_quote_at_depth(b: &[u8], start: usize, k: usize) -> QuoteEnd {
    let period = 2 * k + 2;
    let mut i = start;
    while i < b.len() {
        let c = b[i];
        if c < 0x20 {
            return QuoteEnd::Broken;
        }
        if c == b'"' {
            let mut r = 0;
            while r < i - start && b[i - 1 - r] == b'\\' {
                r += 1;
            }
            if r % period == k {
                return QuoteEnd::Closed(i - k);
            }
        }
        i += 1;
    }
    QuoteEnd::Eof
}

/// Decodes JSON string escapes `levels` times when `s` contains a backslash.
fn unescape_levels(s: &str, levels: usize) -> Cow<'_, str> {
    if !s.contains('\\') || levels == 0 {
        return Cow::Borrowed(s);
    }
    let mut cur = s.to_owned();
    let mut next = String::new();
    for _ in 0..levels {
        if !cur.contains('\\') {
            break;
        }
        next.clear();
        next.reserve(cur.len());
        decode_json_string_chunk(cur.as_bytes(), &mut 0, &mut next, usize::MAX);
        std::mem::swap(&mut cur, &mut next);
    }
    Cow::Owned(cur)
}

/// Finds quoted JSON secret fields in `s` (at nesting depths 0..=4) in strictly `O(N)` time:
/// for each depth `d`, consecutive matches cannot overlap because a later match's opening quote
/// terminates an earlier match's closing-quote scan.
fn quoted_fields(s: &str, view: &str, set: &RuleSet, cut: bool, found: &mut Vec<Span>) {
    let b = s.as_bytes();
    let vb = view.as_bytes();
    let (mut scan, mut prev_non_ws) = (0usize, None);
    let mut no_close = [false; 5];
    for caps in QUOTED_FIELD.captures_iter(s) {
        let k = caps.get(4).unwrap().len();
        if k > 15 || (k & (k + 1)) != 0 || caps.get(3).unwrap().len() != k {
            continue;
        }
        let period = 2 * k + 2;
        let open_bs = caps.get(1).unwrap();
        if open_bs.len() % period != k {
            continue;
        }
        let name = &s[caps.get(2).unwrap().range()];
        if !secret_name(name) {
            continue;
        }
        let open = open_bs.end() - k;
        while scan < open {
            let c = vb[scan];
            if !matches!(c, b' ' | b'\t' | b'\r' | b'\n') {
                prev_non_ws = Some(c);
            }
            scan += 1;
        }
        if prev_non_ws == Some(b'?') {
            continue;
        }
        let depth = (k + 1).trailing_zeros() as usize;
        if no_close[depth] {
            continue;
        }
        let val_start = caps.get(0).unwrap().end();
        match closing_quote_at_depth(b, val_start, k) {
            QuoteEnd::Broken => continue,
            QuoteEnd::Eof => {
                no_close[depth] = true;
                if cut && val_start < b.len() {
                    let raw_val = &s[val_start..];
                    let val = unescape_levels(raw_val, depth + 1);
                    if data_url(&val) || is_marker(&val) || contextual_identifier(name, &val) {
                        found.push(Span::new(val_start, b.len(), KEEP_SPAN));
                        continue;
                    }
                    if !secret_field(name, &val) {
                        continue;
                    }
                    let is_ref = field_reference(&val) || field_placeholder_prefix(&val);
                    if is_ref && !text_rules_redact(&val, set) {
                        found.push(Span::new(val_start, b.len(), KEEP_SPAN));
                        continue;
                    }
                    if val != REDACTED {
                        found.push(Span::new(val_start, b.len(), "SECRET"));
                    }
                }
            }
            QuoteEnd::Closed(val_end) => {
                if val_start == val_end {
                    continue;
                }
                let raw_val = &s[val_start..val_end];
                let val = unescape_levels(raw_val, depth + 1);
                if data_url(&val) || is_marker(&val) || contextual_identifier(name, &val) {
                    found.push(Span::new(val_start, val_end, KEEP_SPAN));
                    continue;
                }
                if !secret_field(name, &val) {
                    continue;
                }
                if field_reference(&val) && !text_rules_redact(&val, set) {
                    found.push(Span::new(val_start, val_end, KEEP_SPAN));
                    continue;
                }
                if val != REDACTED {
                    found.push(Span::new(val_start, val_end, ""));
                }
            }
        }
    }
}

fn text_rules_redact(val: &str, set: &RuleSet) -> bool {
    if !set.may_match_any_rule(val) {
        return false;
    }
    let view = unescaped_view(val);
    find_rules(val, &view, set, false, false).iter().any(|f| f.kind != KEEP_SPAN)
}

/// Finds credentials in `s` as flat text, learning every found value of [`MIN_KNOWN`] characters or more.
pub(super) fn find(s: &str, known: &mut Known) -> Discovery {
    discover(s, known, End::Whole)
}

pub(super) fn discover(s: &str, known: &mut Known, end: End) -> Discovery {
    let mut out = Discovery::default();
    let cut = end != End::Whole;
    if data_url(s) {
        out.spans.push(Span::new(0, s.len(), KEEP_SPAN));
        return out;
    }
    let learn_until = if matches!(end, End::Head { .. }) {
        MAX_TEXT_BYTES - LOOK_AHEAD_BYTES
    } else {
        s.len()
    };
    let view = unescaped_view(s);
    discover_plain(s, &view, learn_until, known, &mut out, cut);
    if let End::Head { key_ends } = end {
        head_keys(&view, known.rules, key_ends, &mut out.spans);
    }
    out.spans = first_and_longest(out.spans);
    if cut { with_cut_tail(&view, known.rules, out) } else { out }
}

fn discover_plain(
    raw: &str,
    view: &str,
    learn_until: usize,
    known: &mut Known,
    out: &mut Discovery,
    cut: bool,
) {
    let mut last = 0;
    for (at, _) in view.match_indices("data:image/") {
        if at < last { continue; }
        if let Some(len) = image_url_end(&view[at..]) {
            discover_rules(raw, view, (last, at), learn_until, known, out, false);
            last = at + len;
            out.spans.push(Span::new(at, last, KEEP_SPAN));
        }
    }
    discover_rules(raw, view, (last, raw.len()), learn_until, known, out, cut);
}

fn discover_rules(
    raw: &str,
    view: &str,
    (start, end): (usize, usize),
    learn_until: usize,
    known: &mut Known,
    out: &mut Discovery,
    cut: bool,
) {
    let raw_slice = &raw[start..end];
    let view_slice = &view[start..end];
    let spans = find_rules(raw_slice, view_slice, known.rules, cut, true);
    // A match ending at a stored cut is not evidence of the credential's complete value;
    // values starting past the shown part of a long string are not collected.
    for f in values(&spans) {
        if f.kind == KEEP_SPAN || start + f.start >= learn_until || cut && f.end == raw_slice.len() {
            continue;
        }
        if f.kind.is_empty() {
            let k = raw_slice[..f.start.saturating_sub(1)]
                .bytes()
                .rev()
                .take_while(|&c| c == b'\\')
                .count()
                .min(15);
            let levels = (k + 1).trailing_zeros() as usize + 1;
            let val = unescape_levels(&raw_slice[f.start..f.end], levels);
            known.learn_field("", &val);
        } else {
            known.learn(&raw_slice[f.start..f.end], f.kind);
        }
    }
    out.spans.extend(spans.into_iter().map(|f| f.offset(start)));
    for (i, _) in raw_slice.match_indices("[REDACTED") {
        if let Some(marker) = REDACTION_MARKERS.iter().find(|m| raw_slice[i..].starts_with(**m)) {
            out.spans.push(Span::new(start + i, start + i + marker.len(), KEEP_SPAN));
        }
    }
}

/// What the rules find in plain text, sorted, with all that overlap.
fn find_rules(raw: &str, view: &str, set: &RuleSet, cut: bool, with_quoted: bool) -> Vec<Span> {
    let mut found = Vec::new();
    if view.len() < 3 {
        return found;
    }
    let mut exact_hit = 0u128;
    if let Some(ac) = &set.exact_ac {
        for m in ac.find_overlapping_iter(view) {
            exact_hit |= set.exact_pat_masks[m.pattern().as_usize()];
            if exact_hit == set.all_exact_mask {
                break;
            }
        }
    }
    let mut fold_hit = 0u128;
    if let Some(ac) = &set.fold_ac {
        for m in ac.find_overlapping_iter(view) {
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
    let has_quoted_field = with_quoted && (fold_hit & QUOTED_FIELD_BIT) != 0 && raw.contains('"') && raw.contains(':');
    if candidates == 0 && !set.has_unmarked() && !has_private_key && !has_quoted_field {
        return found;
    }
    if has_quoted_field {
        quoted_fields(raw, view, set, cut, &mut found);
    }
    let run_rule = |rule: &Rule, found: &mut Vec<Span>| {
        if rule.re.captures_len() > 1 {
            for caps in rule.re.captures_iter(view) {
                let all = caps.get(0).unwrap();
                let m = caps.get(1).unwrap_or(all);
                rule.take(view, m.start(), m.end(), found);
            }
        } else {
            for m in rule.re.find_iter(view) {
                rule.take(view, m.start(), m.end(), found);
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
        if !rule.markers.is_empty() && !rule.markers.iter().any(|m| view.contains(m.as_str())) {
            continue;
        }
        if !rule.fold.is_empty() {
            let lower = ascii_lower(view);
            if !rule.fold.iter().any(|m| lower.contains(m.as_str())) {
                continue;
            }
        }
        run_rule(rule, &mut found);
    }
    if has_private_key {
        open_keys(view, &mut found);
    }
    if found.is_empty() {
        return found;
    }
    no_ids(view, &mut found);
    sort_finds(&mut found);
    found
}

pub(super) const REDACTION_MARKERS: &[&str] = &[
    "[REDACTED]", "[REDACTED:PRIVATE_KEY]", "[REDACTED:API_KEY]", "[REDACTED:TOKEN]",
    "[REDACTED:PASSWORD]", "[REDACTED:SECRET]",
];

pub(super) fn is_marker(s: &str) -> bool {
    REDACTION_MARKERS.contains(&s)
}

impl Rule {
    /// Adds the value at `s[a..b]`, unless a guard turns it away.
    fn take(&self, s: &str, a: usize, b: usize, found: &mut Vec<Span>) {
        if self.pairs {
            let mut at = a;
            for pair in s[a..b].split(';') {
                let from = if at == a { Some(0) } else { pair.find('=').map(|i| i + 1) };
                if let Some(from) = from && let value = pair[from..].trim_end() && opaque(value) {
                    found.push(Span::new(at + from, at + from + value.len(), self.kind));
                }
                at += pair.len() + 1;
            }
            return;
        }
        let bytes = s.as_bytes();
        if b <= a
            || a > 0 && self.bound.contains(&bytes[a - 1])
            || b < bytes.len() && self.bound.contains(&bytes[b])
            || self.ok.is_some_and(|ok| !ok(&s[a..b]))
            || self.at.is_some_and(|at| !at(s, a, b))
        {
            return;
        }
        found.push(Span::new(a, b, self.kind));
    }
}

/// The header of a PEM private key.
const KEY_BEGIN: &str = r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----";

/// [`KEY_BEGIN`], as the PRIVATE_KEY rule has it.
pub(super) static KEY_HEADER: LazyLock<Regex> = LazyLock::new(|| Regex::new(KEY_BEGIN).unwrap());

/// What the END line of a private key says between its dashes, which may be spelled with escapes.
pub(super) static KEY_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"END (?:[A-Z0-9]+ )*PRIVATE KEY").unwrap());

/// Finds the private keys in the head `s` of a text, from each header to its END line or, if that comes later, to the end.
/// JSON that goes on after the head may turn out to be none, so its strings do not count here.
fn head_keys(s: &str, set: &RuleSet, key_ends: bool, found: &mut Vec<Span>) {
    let Some(whole) = set.rules.iter().find(|rule| rule.kind == "PRIVATE_KEY") else { return };
    let mut at = 0;
    while let Some(header) = KEY_HEADER.find_at(s, at) {
        at = match whole.re.find_at(s, header.start()) {
            Some(key) => key.end(),
            None if key_ends => s.len(),
            None => return,
        };
        found.push(Span::new(header.start(), at, "PRIVATE_KEY"));
    }
}

/// Finds private keys whose END line is missing: the header and the base64 lines right after it,
/// stopping before what follows the key. A header with no key lines after it only names one. A key
/// with its END line is the PRIVATE_KEY rule's, whose longer find wins.
fn open_keys(s: &str, found: &mut Vec<Span>) {
    for header in KEY_HEADER.find_iter(s) {
        if let Some(end) = key_lines_end(s.as_bytes(), header.end()) {
            found.push(Span::new(header.start(), end, "PRIVATE_KEY"));
        }
    }
}

fn key_lines_end(b: &[u8], mut at: usize) -> Option<usize> {
    while at < b.len() && matches!(b[at], b' ' | b'\t') {
        at += 1;
    }
    if b.get(at) == Some(&b'\r') {
        at += 1;
    }
    if b.get(at) != Some(&b'\n') {
        return None;
    }
    at += 1;
    let (mut full, mut end) = (0usize, None);
    loop {
        while at < b.len() && matches!(b[at], b' ' | b'\t') {
            at += 1;
        }
        let start = at;
        while at < b.len() && (b[at].is_ascii_alphanumeric() || b"+/=".contains(&b[at])) {
            at += 1;
        }
        let line = &b[start..at];
        let mut k = at;
        while k < b.len() && matches!(b[k], b' ' | b'\t') {
            k += 1;
        }
        let brk = match b.get(k) {
            Some(b'\n') => Some(k + 1),
            Some(b'\r') if b.get(k + 1) == Some(&b'\n') => Some(k + 2),
            _ => None,
        };
        if line.is_empty() || (k < b.len() && brk.is_none() && !b"\"'`".contains(&b[k])) {
            return end;
        }
        if full == 0 {
            if line.len() < 16 {
                return None;
            }
            full = line.len();
            end = Some(at);
        } else if line.len() > full {
            return end;
        } else if line.len() < full {
            if line.len() >= 16 || line.iter().any(|&c| c.is_ascii_digit() || b"+/=".contains(&c)) {
                end = Some(at);
            }
            return end;
        } else {
            end = Some(at);
        }
        let Some(next) = brk else {
            return end;
        };
        at = next;
    }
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
        r"(?i)([A-Za-z0-9_.-]*(?:{})[A-Za-z0-9_.-]*|[A-Za-z0-9_]+_(?:key|pass)){QUOTE}[ \t]*[:=][ \t]*{QUOTE}({SECRET_CH}+)$",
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
        if !v.as_str().starts_with(SIGNS) && not_a_variable(v.as_str()) && !v.as_str().bytes().all(|c| c.is_ascii_digit()) {
            return Some(span(&caps, 1, "PASSWORD"));
        }
    }
    if let Some(caps) = name_marker(&lower).then(|| CUT_FIELD.captures(window)).flatten() {
        let v = caps.get(2).unwrap();
        if secret_name(&caps[1]) && !v.as_str().starts_with(SIGNS) && not_a_variable(v.as_str()) && field_at(s, from + v.start(), s.len()) {
            return Some(span(&caps, 2, "SECRET"));
        }
    }
    None
}

/// The last private key's header in `s`, when only lines of base64 follow it to the end (with escaped line breaks
/// already resolved in [`unescaped_view`], a cut escape at the very end included) and some base64 does: the whole key
/// the cut took the END line of, even a first line too short for [`open_keys`] to take.
fn open_key_at_end(s: &str) -> Option<Span> {
    if !s.contains("PRIVATE KEY") {
        return None;
    }
    let header = KEY_HEADER.find_iter(s).last()?;
    let rest = s[header.end()..].strip_suffix('\\').unwrap_or(&s[header.end()..]);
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
/// so a key in API_KEY=… is an API_KEY, not a SECRET. It goes on to the end of all that overlap it, and is a private key
/// if one of them is, but for the whole value of a secret's field, which has no kind whatever is in it. What is kept is
/// no part of that: it wins or loses as a whole.
pub(super) fn first_and_longest(mut found: Vec<Span>) -> Vec<Span> {
    sort_finds(&mut found);
    found.dedup_by(|f, first| {
        if f.start >= first.end {
            return false;
        }
        if f.kind != KEEP_SPAN && first.kind != KEEP_SPAN {
            if f.kind == "PRIVATE_KEY" && (!first.kind.is_empty() || f.end > first.end) {
                first.kind = f.kind;
            }
            first.end = first.end.max(f.end);
        }
        true
    });
    found
}

fn sort_finds(found: &mut [Span]) {
    found.sort_by(|x, y| {
        x.start
            .cmp(&y.start)
            .then(y.end.cmp(&x.end))
            .then((x.kind != KEEP_SPAN).cmp(&(y.kind != KEEP_SPAN)))
    });
}

/// Of finds that are sorted and overlap, the values: the first to start is one, and what starts in it is none.
fn values(found: &[Span]) -> impl Iterator<Item = &Span> {
    let mut next = 0;
    found.iter().filter(move |f| {
        let first = f.start >= next;
        if first {
            next = f.end;
        }
        first
    })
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
}

impl Known {
    pub(super) fn new(rules: &'static RuleSet) -> Self {
        Self {
            rules,
            entries: Vec::new(),
            by_hash: HashMap::new(),
            echo_matcher: OnceLock::new(),
            total_bytes: 0,
        }
    }

    /// An empty set over the same rules, for finds that are not learned.
    pub(super) fn scratch(&self) -> Self {
        Self::new(self.rules)
    }

    #[cfg(test)]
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

    /// Conservative cheap pre-filter returning `false` only when scrubbing `s` is guaranteed to return `None`.
    pub(super) fn may_change(&self, s: &str) -> bool {
        if s.len() >= 3 && self.rules.may_match_any_rule(s) {
            return true;
        }
        self.echo_matcher()
            .is_some_and(|m| m.ac.is_match(s.as_bytes()))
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
            return;
        }
        self.total_bytes = projected;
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

    /// Learns a secret field's value for Pass-2 echo scrubbing only when it looks like a credential by itself
    /// (`secret_value`: letters and digits both, not a variable), stripping any auth scheme prefix first.
    pub(super) fn learn_field(&mut self, key: &str, v: &str) {
        // Callers have already distinguished real fields from references using their saved discovery.
        if key.eq_ignore_ascii_case("key") && !bare_key(v) {
            return;
        }
        let v = auth_payload(v);
        if secret_value(v) {
            self.learn(v, "SECRET");
        }
    }
}

pub(super) fn is_protected(rule_spans: &[Span], a: usize, b: usize) -> bool {
    let at = rule_spans.partition_point(|f| f.end <= a);
    rule_spans[at..]
        .iter()
        .take_while(|f| f.start < b)
        .any(|f| f.kind == KEEP_SPAN)
}

/// Finds the known values in `text`. One that goes on after a text that is `cut` is found by what is there of it.
fn append_known_echoes(
    text: &str,
    rule_spans: &[Span],
    known: &Known,
    cut: bool,
    found: &mut Vec<Span>,
) {
    let Some(matcher) = known.echo_matcher() else {
        return;
    };
    let text_bytes = text.as_bytes();
    // the matcher tells by the start of a value
    for m in matcher.ac.find_overlapping_iter(text_bytes) {
        let start = m.start();
        let mut emit_if_match = |entry_idx: usize| {
            let (v, kind) = &known.entries[entry_idx];
            let end = if cut { (start + v.len()).min(text_bytes.len()) } else { start + v.len() };
            if end > text_bytes.len() {
                return;
            }
            if end - start > KNOWN_AC_PREFIX_BYTES
                && text_bytes[start + KNOWN_AC_PREFIX_BYTES..end]
                    != v.as_bytes()[KNOWN_AC_PREFIX_BYTES..end - start]
            {
                return;
            }
            if stands_alone(text_bytes, start, end) && !is_protected(rule_spans, start, end) {
                found.push(Span::new(start, end, kind));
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

/// `s` up to `until` with `spans` replaced, and up to where that stands for `s`: a credential that starts before `until`
/// is replaced to its end.
pub(super) fn render_redacted_spans(s: &str, until: usize, spans: &[Span]) -> (String, usize) {
    let until = floor_char_boundary(s, until);
    // with room for the note after the head of a text
    let mut out = String::with_capacity(until + 64);
    let mut last = 0;
    for f in spans.iter().filter(|f| f.kind != KEEP_SPAN) {
        if f.start >= until {
            break;
        }
        out.push_str(&s[last..f.start]);
        if f.kind.is_empty() {
            out.push_str(REDACTED);
        } else {
            out.push_str("[REDACTED:");
            out.push_str(f.kind);
            out.push(']');
        }
        last = f.end;
    }
    if last < until {
        out.push_str(&s[last..until]);
        last = until;
    }
    (out, last)
}

/// The last place in `s` up to `at` where a character starts, or its end.
pub(super) fn floor_char_boundary(s: &str, mut at: usize) -> usize {
    at = at.min(s.len());
    while !s.is_char_boundary(at) {
        at -= 1;
    }
    at
}

/// The rules' finds and the known values in `s`, sorted and disjoint. `s` is only the head of a text if it is `cut`.
pub(super) fn all_spans(s: &str, rules: &Discovery, known: &Known, cut: bool) -> Vec<Span> {
    let mut found = rules.spans.clone();
    if known.echo_matcher().is_some() {
        let view = unescaped_view(s);
        append_known_echoes(&view, &rules.spans, known, cut, &mut found);
    }
    first_and_longest(found)
}

/// Says `s[a..b]`, a known value, is the value itself and not a piece of a longer word: no letter or digit against
/// either end that is a letter or digit.
pub(super) fn stands_alone(s: &[u8], a: usize, b: usize) -> bool {
    let alnum = |c: u8| c.is_ascii_alphanumeric();
    let left_blocked = a > 0 && alnum(s[a - 1]) && alnum(s[a]);
    let right_blocked = b < s.len() && alnum(s[b]) && alnum(s[b - 1]);
    !left_blocked && !right_blocked
}

#[cfg(test)]
mod tests {
    use super::super::text::Text;
    use super::*;

    static STD_RULES: LazyLock<RuleSet> = LazyLock::new(RuleSet::standard);

    #[test]
    fn known_may_change() {
        let mut known = Known::new(&STD_RULES);
        assert!(!known.may_change("plain boring text 12345"));
        assert!(!known.may_change("contains \"quote\""));
        assert!(known.may_change("{\"password\":\"foo\"}"));
        assert!(known.may_change("my sk-abc"));
        assert!(known.may_change("PASSWORD=foo"));
        assert!(known.may_change("-----BEGIN PRIVATE KEY-----"));

        known.learn_field("api_secret", "super_custom_echo_val");
        assert!(!known.may_change("look at super_custom_echo_val here"));
        known.learn_field("api_secret", "super_custom_echo_val1");
        assert!(known.may_change("look at super_custom_echo_val1 here"));
        assert!(!known.may_change("totally unrelated benign line"));
    }

    #[test]
    fn aho_corasick_rules_and_known_echoes_equivalence_and_scaling() {
        // 1. Mixed-case fold markers, exact markers, CJK markers, PEM blocks, and KEEP_SPAN images.
        let mut scope = crate::redact::Scope::with_rules(&STD_RULES);
        let mut mixed = String::from(
            "AuThOrIzAtIoN: bEaReR AbCdEfGh12345678\n\
             密码：MySecretPwd99\n\
             img=data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=\n\
             key=sk-ant-api03-abcdef1234567890ABCDEF1234567890\n",
        );
        scope.text(&mut mixed);
        scope.finish();
        assert!(mixed.contains("[REDACTED:TOKEN]"));
        assert!(mixed.contains("[REDACTED:PASSWORD]"));
        assert!(mixed.contains("[REDACTED:API_KEY]"));
        assert!(mixed.contains("data:image/png;base64,iVBORw0KGgo"));
        assert!(!mixed.contains("AbCdEfGh12345678"));
        assert!(!mixed.contains("MySecretPwd99"));
        assert!(!mixed.contains("sk-ant-api03-abcdef1234567890ABCDEF1234567890"));

        // 2. Shared >64-byte prefix bucket verification, overlapping echo precedence, and stands_alone.
        let shared_64 = "P".repeat(64);
        let secret_a = format!("{shared_64}_suffix_alpha_9999");
        let secret_b = format!("{shared_64}_suffix_bravo_8888");
        let decoy = format!("{shared_64}_not_a_secret_0000");
        let short_ov = "tok_overlap_1234";
        let long_ov = "tok_overlap_1234_extended";

        let mut known = Known::new(&STD_RULES);
        known.learn(&secret_a, "SECRET");
        known.learn(&secret_a, "API_KEY"); // duplicate O(1) dedup preserves first kind
        known.learn(&secret_b, "TOKEN");
        known.learn(short_ov, "SECRET");
        known.learn(long_ov, "API_KEY");
        assert_eq!(known.entries().len(), 4);

        let echo_text = format!(
            "first={secret_a} second={secret_b} decoy={decoy} \
             embedded=x{short_ov}y standalone={short_ov} longer={long_ov}"
        );
        let mut found = Vec::new();
        append_known_echoes(&echo_text, &[], &known, false, &mut found);
        let merged = first_and_longest(found);
        assert_eq!(merged.len(), 4);
        assert_eq!((&echo_text[merged[0].start..merged[0].end], merged[0].kind), (secret_a.as_str(), "SECRET"));
        assert_eq!((&echo_text[merged[1].start..merged[1].end], merged[1].kind), (secret_b.as_str(), "TOKEN"));
        assert_eq!((&echo_text[merged[2].start..merged[2].end], merged[2].kind), (short_ov, "SECRET"));
        assert_eq!((&echo_text[merged[3].start..merged[3].end], merged[3].kind), (long_ov, "API_KEY"));

        // 3. Scaling: 400 learned secrets across a 128 KiB document via Pass-2 Aho-Corasick.
        let mut big_known = Known::new(&STD_RULES);
        let secrets: Vec<String> = (0..400)
            .map(|i| format!("echo_secret_val_{i:04}_xyz987"))
            .collect();
        for s in &secrets {
            big_known.learn(s, "SECRET");
        }
        let filler = "ordinary log line without credentials or markers 0123456789\n";
        let mut doc = String::with_capacity(131_072);
        let mut inserted = 0usize;
        while doc.len() < 128 * 1024 {
            doc.push_str(filler);
            if inserted < secrets.len() && doc.len() / 320 > inserted {
                doc.push_str(" seen=");
                doc.push_str(&secrets[inserted]);
                doc.push('\n');
                inserted += 1;
            }
        }
        let t0 = std::time::Instant::now();
        let scrubbed = Text::new(&doc).scrubbed(&big_known).unwrap();
        let elapsed = t0.elapsed();
        for s in &secrets[..inserted] {
            assert!(!scrubbed.contains(s.as_str()), "echo {s} leaked");
        }
        assert!(
            elapsed.as_secs_f64() < 5.0,
            "Aho-Corasick 400-secret x 128 KiB scrub unexpectedly slow: {elapsed:?}"
        );
    }
}
