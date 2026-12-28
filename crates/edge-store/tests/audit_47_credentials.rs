//! Six kinds of credentials that the rules missed, and what only looks like them: header values, passwords on a command
//! line, names that end in `_KEY` or `pass`, values that start with a sign, URL passwords with an `@` in them, and
//! hexadecimal keys named in Chinese, Japanese or Korean.
//!
//! Each credential is put together at run time from harmless parts.
#![cfg(feature = "redact")]

use std::sync::LazyLock;
use std::time::{Duration, Instant};

use edge_store::redact::{NoopHook, RuleSet, Scope, scrub_cut_text_with, scrub_text_with};
use serde_json::{Value, json};

static RULES: LazyLock<RuleSet> = LazyLock::new(RuleSet::standard);

const SECRET: &str = "[REDACTED:SECRET]";
const TOKEN: &str = "[REDACTED:TOKEN]";
const PASSWORD: &str = "[REDACTED:PASSWORD]";

/// Letters and digits in no order, 24 of them.
fn opaque() -> String {
    ["a7Rk", "b2c9", "Lm4x", "Vt8q", "Zn3w", "Hd6p"].concat()
}

/// Another one.
fn other() -> String {
    ["w3Jf", "g8s5", "Kq7y", "Be2r"].concat()
}

/// As a person's password is: 10 letters and digits.
fn short() -> String {
    ["k9m", "Pq2", "v17Z"].concat()
}

/// A word, as some passwords are.
fn word() -> String {
    ["rasp", "berry"].concat()
}

fn hex(len: usize) -> String {
    ["9f8e", "7d6c", "5b4a", "3210"].concat().repeat(8)[..len].to_owned()
}

fn uuid() -> String {
    let h = hex(32);
    [&h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..]].join("-")
}

fn scrub(text: &str) -> String {
    scrub_text_with(&RULES, text).into_owned()
}

/// `text` as a string in JSON, `levels` times over.
fn inside(text: &str, levels: usize) -> String {
    (0..levels).fold(text.to_owned(), |text, _| json!({ "note": text, "n": 1 }).to_string())
}

/// What goes wrong with a credential in `before`, `value`, `after`, which `marker` should stand for.
fn leaks(before: &str, value: &str, after: &str, marker: &str) -> Vec<String> {
    let mut wrong = Vec::new();
    let (text, expected) = ([before, value, after].concat(), [before, marker, after].concat());
    // the text itself, in a string of JSON, and in a string of JSON in such a string
    for levels in 0..3 {
        let (text, expected) = (inside(&text, levels), inside(&expected, levels));
        if scrub(&text) != expected {
            wrong.push(format!("is not found in {levels} strings"));
        }
        let mut scope = Scope::with_rules(&RULES);
        scope.discover(&text);
        let [line, expected] = [&text, &expected].map(|text| json!({ "text": text }).to_string());
        if scope.scrub_line_with_hook(&line, &NoopHook).unwrap() != expected {
            wrong.push(format!("is not found in a line, in {levels} strings"));
        }
    }
    // a copy, in the text before it and in the one after it
    if value.chars().count() >= 8 {
        let copy = |value: &str| format!("it was {value} then");
        let (mut first, mut text, mut last) = (copy(value), text.clone(), Value::from(copy(value)));
        let mut scope = Scope::with_rules(&RULES);
        scope.text(&mut first);
        scope.text(&mut text);
        scope.content(&mut last);
        scope.finish();
        if first.contains(value) || last.to_string().contains(value) {
            wrong.push("stays where it is copied".into());
        }
    }
    wrong
}

/// What is left of a value whose end was cut off.
fn cut_leaks(before: &str, value: &str) -> Vec<String> {
    let mut wrong = Vec::new();
    for len in [value.len() * 2 / 3, value.len() - 1, value.len()] {
        let piece = &value[..len];
        let out = scrub_cut_text_with(&RULES, &[before, piece].concat()).into_owned();
        // in a field of JSON the scheme goes with the value
        let shown = before.trim_end_matches("Token ");
        if !out.starts_with(shown) || out[shown.len()..].contains(piece) || !out.contains("[REDACTED") {
            wrong.push(format!("shows {len} of {} characters at a cut", value.len()));
        }
    }
    wrong
}

struct Case {
    before: String,
    value: String,
    after: String,
    marker: &'static str,
    cut: bool,
}

/// `text` with the value where `@@` is.
fn case(text: &str, value: &str, marker: &'static str) -> Case {
    let (before, after) = text.split_once("@@").expect("a place for the value");
    Case { before: before.into(), value: value.into(), after: after.into(), marker, cut: true }
}

impl Case {
    /// Of which a cut leaves something that can be anything.
    fn uncut(self) -> Self {
        Case { cut: false, ..self }
    }
}

fn assert_found(cases: Vec<Case>) {
    let mut all = Vec::new();
    for Case { before, value, after, marker, cut } in cases {
        let mut wrong = leaks(&before, &value, &after, marker);
        if cut {
            wrong.extend(cut_leaks(&before, &value));
        }
        // names and flags are shown, the value never
        all.extend(wrong.into_iter().map(|wrong| format!("a value after {before:?}, before {after:?}: {wrong}")));
    }
    assert!(all.is_empty(), "{} are wrong:\n{}", all.len(), all.join("\n"));
}

fn assert_stays(texts: &[String]) {
    assert!(texts.len() >= 10);
    let mut wrong = Vec::new();
    for text in texts {
        for levels in 0..3 {
            let text = inside(text, levels);
            let out = scrub(&text);
            if out != text {
                wrong.push(format!("in {levels} strings {text:?}\n   becomes {out:?}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{} are changed:\n{}", wrong.len(), wrong.join("\n"));
}

fn owned(texts: &[&str]) -> Vec<String> {
    texts.iter().map(|text| text.to_string()).collect()
}

// ---- 1: header values ---------------------------------------------------------------------------------------

#[test]
fn audit_47_authorization_headers_of_any_scheme_are_found() {
    let v = &opaque();
    assert_found(vec![
        case("GET / HTTP/1.1\r\nAuthorization: Token @@\r\nHost: api.example.org\r\n", v, TOKEN),
        case("Authorization: Bearer @@\n", v, TOKEN),
        case("Authorization: @@\nAccept: */*\n", v, TOKEN),
        case("> Authorization: ApiKey @@\n> Accept: */*\n", v, TOKEN),
        case("< proxy-authorization: Custom-Scheme @@\n< Server: x\n", v, TOKEN),
        case("Proxy-Authorization: Negotiate @@\n", v, TOKEN),
        case("curl -H 'Authorization: Token @@' https://api.example.org", v, TOKEN),
        case("curl --header \"authorization: @@\" https://api.example.org", v, TOKEN),
        case("headers = {'Authorization': 'Token @@', 'Accept': 'text/html'}", v, TOKEN),
        case("headers = {\"Authorization\": \"Token @@\", 'Accept': 'text/html'}", v, TOKEN),
    ]);
}

#[test]
fn audit_47_cookies_are_found_and_their_names_and_attributes_stay() {
    let v = &opaque();
    assert_found(vec![
        case("Cookie: sid=@@; theme=dark\r\nHost: shop.example.org\r\n", v, TOKEN),
        case("> cookie: theme=dark; lang=en; sid=@@\n> Accept: */*\n", v, TOKEN),
        case("curl -H 'Cookie: theme=dark; sid=@@' https://shop.example.org", v, TOKEN),
        case("curl --header \"Cookie: sid=@@; theme=dark\" https://shop.example.org", v, TOKEN),
        case("{'Cookie': 'sid=@@', 'Accept': 'text/html'}", v, TOKEN),
        case("HTTP/1.1 200 OK\r\nSet-Cookie: sid=@@; Path=/; HttpOnly\r\nContent-Type: text/html\r\n", v, TOKEN),
        case("< set-cookie: __Secure-sid=@@; Secure; SameSite=Lax\n< content-length: 2\n", v, TOKEN),
        case("{'set-cookie': 'sid=@@; Path=/; HttpOnly'}", v, TOKEN),
    ]);
    // more than one in a line, each by itself, so that a copy of each is known
    let (a, b) = (opaque(), other());
    let text = |a: &str, b: &str| format!("Cookie: sid={a}; theme=dark; csrf={b}\n");
    assert_eq!(scrub(&text(&a, &b)), text(TOKEN, TOKEN));
    let mut texts = [text(&a, &b), format!("first {a}, second {b}")];
    let mut scope = Scope::with_rules(&RULES);
    texts.iter_mut().for_each(|text| scope.text(text));
    scope.finish();
    assert!(texts.iter().all(|text| !text.contains(&a) && !text.contains(&b)));
}

#[test]
fn audit_47_headers_without_a_credential_stay() {
    let mut texts = owned(&[
        "Authorization: Bearer <token>",
        "Authorization: Bearer $TOKEN1",
        "Authorization: Token {api_token2}",
        "Authorization: Token YOUR_API_TOKEN_1",
        "Authorization: ****************",
        "curl -H 'Authorization: Token ${API_TOKEN1}' https://api.example.org",
        "curl -H \"Authorization: Bearer $(cat token1.txt)\" https://api.example.org",
        "    authorization: `Bearer ${token2}`,",
        "    authorization: Option<String>,",
        "    authorization: AuthorizationV2::default(),",
        "    authorization: headers.authorization2,",
        "    authorization: build_header_v2(token),",
        "Authorization: the user must sign in first",
        "Authorization: see docs/auth-v2.md",
        "Authorization: see https://docs.example.org/auth2",
        "Authorization: AWS4-HMAC-SHA256",
        "Authorization: AWS4-HMAC-SHA256 Credential=..., SignedHeaders=..., Signature=...",
        "Authorization: Digest username=\"rina\", realm=\"files\", uri=\"/dir/subdir/index1.html\"",
        "Authorization: OAuth2-PKCE-S256 is what we use",
        "Cookie: see the docs for how they are kept",
        "> Cookie: theme=dark; lang=en",
        "Cookie: name=value; name2=value2; name3=value3",
        "curl -H 'Cookie: sid=$SESSION_1; theme=dark' https://shop.example.org",
        "headers = {'Cookie': f'sid={session_id2}'}",
        "    cookie: session.cookie_header2,",
        "Set-Cookie: <name>=<value>; Domain=<domain-value>",
        "Set-Cookie: id=a3fWa; Expires=Wed, 21 Oct 2015 07:28:00 GMT",
        "Set-Cookie: theme=dark; Domain=shop.example2.com; Path=/",
        "Set-Cookie: sid=deleted; Max-Age=0; Path=/",
        "The server answers with a Set-Cookie: header and the browser sends it back.",
        "> Accept: application/json\n< Content-Type: application/json; charset=utf-8",
        "{'cookies': 3, 'set_cookie': True, 'authorization': None}",
    ]);
    texts.push(format!("curl -H 'X-Commit: {}' https://api.example.org", hex(40)));
    texts.push(format!("> X-Request-Id: {}\n< ETag: \"{}\"", uuid(), hex(32)));
    assert_stays(&texts);
}

// ---- 2: a command line ----------------------------------------------------------------------------------------

#[test]
fn audit_47_passwords_on_a_command_line_are_found() {
    let (v, p) = (&opaque(), &short());
    assert_found(vec![
        case("mysql --password @@ -u root", p, SECRET),
        case("tool --api-key '@@' --verbose", v, SECRET),
        case("tool --token \"@@\"", v, SECRET),
        case("tool --verbose --auth-token @@\n", v, SECRET),
        case("New-LocalUser rina -Password \"@@\"", p, SECRET),
        case("$(tool --password @@)", p, SECRET),
        case("gpg --batch --passphrase @@ -d a.gpg", p, SECRET),
        case("sshpass -p @@ ssh rina@build.example.org", p, PASSWORD),
        case("sshpass -p'@@' ssh rina@build.example.org", p, PASSWORD),
        case("sudo sshpass -p \"@@\" scp -P 22 a rina@build.example.org:", p, PASSWORD),
        case("sshpass -p @@ ssh pi@10.0.0.7", &word(), PASSWORD),
        case("curl -u admin:@@ https://api.example.org", p, PASSWORD),
        case("curl -u admin:@@ https://api.example.org", &word(), PASSWORD),
        case("curl -s --user 'admin:@@' https://api.example.org", p, PASSWORD),
        case("curl -fsSu \"rina@example.org:@@\" https://api.example.org", p, PASSWORD),
        case("curl \"https://api.example.org/?a=1&b=2\" -H 'Accept: a/b;q=1' -u admin:@@ -o out", p, PASSWORD),
        case("curl https://api.example.org \\\n  -u admin:@@ \\\n  -o out", p, PASSWORD),
    ]);
}

#[test]
fn audit_47_other_arguments_of_a_command_stay() {
    let mut texts = owned(&[
        "usage: mysql --password string",
        "use --password instead of --token",
        "tool --token TOKEN --api-key YOUR_API_KEY_1",
        "tool --api-key <key1234567>",
        "tool --password \"$DB_PASSWORD1\" --token ${TOKEN123}",
        "tool --password $(cat /run/secrets/db1) --verbose2",
        "tool --password -v1234567",
        "tool --token-limit 4096 --max-tokens 128000",
        "tool --password-file /run/secrets/db1 --key id_rsa2.pem",
        "tool --token ./secrets/token1.txt --password /run/secrets/db1",
        "docker build --secret id=npmrc1,src=$HOME/.npmrc1 .",
        "aws s3api list-objects-v2 --page-token abc123def456ghi789 --starting-token abc123def456ghi789",
        "docker run -p 8080:80 -u 1000:1000 nginx",
        "server -p 8080 && git log -p v1.2.3 && mkdir -p dir1/a2b3c4d5",
        "ssh -p 22 host1 && ssh -p host4417x7 a && cp -p file1.txt file2.txt",
        "sshpass -e ssh -p 2222 host1",
        "sshpass -f pass1.txt ssh -p 2222 host1",
        "sshpass -p \"$SSH_PASS1\" ssh host1",
        "sshpass -p <password> ssh host1",
        "sshpass -p your_password ssh host1",
        "curl -u \"$USER1:$PASS1\" https://api.example.org",
        "curl -u ${USER1}:${PASS1} https://api.example.org",
        "curl -u user:password https://api.example.org",
        "curl -u username:your_password https://api.example.org",
        "`sshpass -p …`, `curl -u user:…` and `--password …`",
        "curl -u rina https://api.example.org:8443/a",
        "curl -u rina: https://api.example.org",
        "curl -o out:a1b2c3d4 --upload-file a:b2c3d4e5 https://api.example.org",
        "docker run -u 1000:1000 curl; chown -u admin:group12x a",
        "sudo -u postgres:a1b2c3 psql",
        "git -c user.name=a1 commit -m 'add --token flag2'",
    ]);
    texts.push(format!("git show {} -p {}", hex(40), hex(12)));
    assert_stays(&texts);
}

// ---- 3: names -------------------------------------------------------------------------------------------------

#[test]
fn audit_47_values_of_more_names_are_found() {
    let (v, p) = (&opaque(), &short());
    assert_found(vec![
        case("SERVICE_X_KEY=@@\n", v, SECRET),
        case("export ENCRYPTION_KEY=\"@@\"\n", v, SECRET),
        case("  SIGNING_KEY: '@@'\n", v, SECRET),
        case("MASTER_KEY=@@\n", &hex(32), SECRET),
        case("MASTER_KEY=@@\n", &uuid(), SECRET),
        case("DB_PASS=@@\n", p, SECRET),
        case("env:\n  SMTP_PASS: @@\n", p, SECRET),
        case("db_pass: @@\n", p, SECRET),
        case("auth: { user: 'rina', pass: '@@' }", p, SECRET).uncut(),
        case("pass = \"@@\"\n", p, SECRET).uncut(),
        case("{'pass': '@@'}", p, SECRET).uncut(),
        case("passphrase=@@\n", p, SECRET),
        case("okx_passphrase: \"@@\"\n", p, SECRET),
        case("priv_key = @@\n", v, SECRET),
        case("privkey: '@@'\n", &hex(64), SECRET),
    ]);
}

/// In JSON that is read as such the whole value of the field goes, whatever it looks like.
#[test]
fn audit_47_fields_with_more_names_are_found() {
    let phrase = ["correct", &word(), "battery"].join(" ");
    let mut wrong = Vec::new();
    for (name, value) in [
        ("SERVICE_X_KEY", opaque()),
        ("ENCRYPTION_KEY", hex(64)),
        ("DB_PASS", short()),
        ("pass", short()),
        ("pass", word()),
        ("smtp_pass", word()),
        ("passphrase", phrase.clone()),
        ("okx_passphrase", word()),
        ("priv_key", opaque()),
        ("privkey", hex(64)),
        ("privKey", opaque()),
    ] {
        let object = |value: &str| json!({ "user": "rina", name: value });
        for levels in 0..3 {
            let (text, expected) = (inside(&object(&value).to_string(), levels), inside(&object("[REDACTED]").to_string(), levels));
            if scrub(&text) != expected {
                wrong.push(format!("{name} in {levels} strings"));
            }
        }
        let (mut content, mut copy) = (object(&value), format!("it was {value} then"));
        let mut scope = Scope::with_rules(&RULES);
        scope.content(&mut content);
        scope.text(&mut copy);
        scope.finish();
        let collected = value.bytes().any(|c| c.is_ascii_digit());
        if content != object("[REDACTED]") || copy.contains(&value) == collected {
            wrong.push(format!("{name} in a scope"));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn audit_47_other_names_that_end_in_key_or_pass_stay() {
    let v = opaque();
    let mut texts = owned(&[
        "const STORAGE_KEY = \"pika.theme.v2\";",
        "SESSION_KEY = \"session-list-v2\"",
        "SSL_KEY=/etc/ssl/certs/server1.pem",
        "TLS_KEY=./certs/server1.key",
        "SERVICE_X_KEY=$OTHER_KEY1",
        "SERVICE_X_KEY=${OTHER_KEY1:-none1234}",
        "SERVICE_X_KEY=process.env.SERVICE_KEY2",
        "SERVICE_X_KEY=os.environ2",
        "SERVICE_X_KEY=<your_key_123>",
        "SHIFT_KEY = 16777248",
        "PASS: tests/unit/foo2.test.ts",
        "PASS: audit_47_foo_2",
        "pass: 84 tests, fail: 0",
        "pass=84/84 fail=0/84",
        "DB_PASS=${DB_PASS_1}",
        "DB_PASS=<password1>",
        "db_pass = get_password2(cfg)",
        "bypass=a1b2c3d4e5 compass: north2south4",
        "passphrase: Uint8Array;",
        "{\"pass\":\"yes\",\"fail\":\"no\"}",
        "{\"pass\":\"12\",\"status\":\"ok\"}",
        "{\"render_pass\":\"shadow\",\"second_pass\":\"inline\"}",
        "{\"STORAGE_KEY\":\"pika.theme.v2\",\"SSL_KEY\":\"/etc/ssl/certs/server1.pem\"}",
        "{\"db_pass\":\"${DB_PASS}\",\"passphrase\":\"<passphrase>\"}",
        "{\"DB_PASS\":\"$DB_PASS\",\"SERVICE_X_KEY\":\"%SERVICE_KEY%\"}",
    ]);
    for name in ["SORT_KEY", "CACHE_KEY", "PROMPT_CACHE_KEY", "PUBLIC_KEY", "SSH_PUBLIC_KEY", "PRIMARY_KEY", "FOREIGN_KEY", "PARTITION_KEY", "ROW_KEY", "OBJECT_KEY", "APP_PANE_KEY"] {
        texts.push(format!("{name}={v}"));
        texts.push(json!({ name: v, "n": 1 }).to_string());
        texts.push(format!("{name}=\"{}\"", uuid()));
    }
    assert_stays(&texts);
}

// ---- 4: values that start with a sign ---------------------------------------------------------------------------

#[test]
fn audit_47_passwords_that_start_with_a_sign_are_found() {
    let tail = ["k9#", "mPq2", "v17Z"].concat();
    let plain = ["k9m", "Pq2", "v17Z", "3xRb"].concat();
    let signed = |sign: &str| [sign, &tail].concat();
    let mut cases = Vec::new();
    for sign in ["$", "%", "{", "<", "[", "*"] {
        cases.push(case("password=@@\n", &signed(sign), SECRET));
        cases.push(case("db: { password: '@@', port: 5432 }", &signed(sign), SECRET));
        // what is in double quotes with one of these two may be JSON, and is read without the name before it
        if !["{", "["].contains(&sign) {
            cases.push(case("DB_PASSWORD=\"@@\"\n", &signed(sign), SECRET));
        }
        cases.push(case("DB_PASS='@@'\n", &signed(sign), SECRET));
        cases.push(case("mysql --password '@@' -u root", &signed(sign), SECRET));
        cases.push(case("sshpass -p '@@' ssh rina@build.example.org", &signed(sign), PASSWORD));
        cases.push(case("curl -u 'admin:@@' https://api.example.org", &signed(sign), PASSWORD));
    }
    for sign in ["$", "%", "*"] {
        cases.push(case("see postgres://app:@@@db.internal:5432/x", &[sign, "!", &plain].concat(), PASSWORD));
    }
    cases.push(case("密码：@@\n", &["%", &plain].concat(), PASSWORD));
    cases.push(case("密码：@@\n", &["*", &tail].concat(), PASSWORD));
    // the start of one that a cut left is taken for a variable
    assert_found(cases.into_iter().map(Case::uncut).collect());
}

#[test]
fn audit_47_variables_and_placeholders_stay() {
    let mut texts = Vec::new();
    for value in [
        "$DB_PASS1", "$db_pass1", "${DB_PASS1}", "${DB_PASS:?missing1}", "${{secrets.DB_PASS1}}", "$(cat/run/secret1)", "$env:DB_PASS1", "$$DB_PASS1",
        "$1", "$cfg.password2", "$cfg->password2", "$HOME/.secrets/db1", "%DB_PASS1%", "%password1%", "%s", "%(password1)s", "%{password1}",
        "<password>", "<password1>", "<your-password-1>", "<YOUR_PASSWORD_1>", "{password1}", "{self.password2}", "{{password1}}", "{{.Values.password1}}",
        "[password1]", "[redacted1]", "[u8;32],", "********", "****ab12", "xxxxxxxxxxxx", "XXXXXXXX", "*password2", "*cfg.password2", "...",
        "$AWS_PROFILE-2", "%app.password2%", "%.2f-a1", "%1$s-%2$s", "[&password2]",
    ] {
        texts.push(format!("password={value}"));
        texts.push(format!("DB_PASSWORD: \"{value}\""));
        texts.push(format!("mysql --password '{value}' -u root"));
        texts.push(format!("sshpass -p '{value}' ssh host1"));
    }
    texts.extend(owned(&[
        "password = {{ template1 }}",
        "{\"password\":\"${DB_PASS}\",\"api_key\":\"<api_key>\",\"token\":\"$TOKEN\"}",
        "{\"password\":\"{{ .Values.dbPassword }}\"}",
        "postgres://app:$DB_PASS1@db.internal/x and postgres://app:${DB_PASS1}@db.internal/x",
        "postgres://app:%s@db.internal/x and postgres://app:<password1>@db.internal/x",
        "postgres://app:****@db.internal/x and postgres://app:{password1}@db.internal/x",
        "密码：%DB_PASS1%",
        "https://api.example.org/?password=%5BREDACTED1%5D&token=%24%7BTOKEN_12%7D&secret=%3Cpassword1%3E",
        "token: [u8; 32], secret: &[u8], api_key: [0u8;32]",
        "secret: *const u8, token = *token_ptr2;",
        "password=$PASS1&token=$TOKEN1&n=1",
    ]));
    assert_stays(&texts);
    // and where the end of one is cut off
    for cut in ["password=$DB_PA", "password=${DB_PA", "password=%DB_PA", "password=<passw", "password={{pass", "password=***", "--password $DB_PA", "sshpass -p ${SSH_PA"] {
        assert_eq!(scrub_cut_text_with(&RULES, cut), cut);
    }
}

// ---- 5: a URL's password with an @ in it --------------------------------------------------------------------------

#[test]
fn audit_47_a_url_password_goes_on_to_the_last_at_before_the_host() {
    let with_at = [&word()[..4], "@", &short()].concat();
    let twice = ["a1@", &short()[..5], "@", &short()[5..]].concat();
    // what a cut leaves after the first @ may be the host as well
    assert_found(
        vec![
            case("redis://:@@@10.0.0.7:6379", &with_at, PASSWORD),
            case("see postgres://app:@@@db.internal:5432/x there", &with_at, PASSWORD),
            case("see postgres://app:@@@db.internal:5432/x there", &twice, PASSWORD),
            case("redis://:@@@cache.internal:6379 and mail rina@example.org", &with_at, PASSWORD),
            case("https://svc:@@@git.internal/?cc=rina@example.org", &with_at, PASSWORD),
            case("https://svc:@@@git.internal/@scope/pkg@1.2.3", &with_at, PASSWORD),
            case("https://svc:@@@git.internal,https://example.org/a@b", &with_at, PASSWORD),
            // one without, as before
            case("https://svc:@@@git.internal?cc=rina@example.org", &short(), PASSWORD),
            case("https://svc:@@@git.internal#rina@example.org", &short(), PASSWORD),
        ]
        .into_iter()
        .map(Case::uncut)
        .collect(),
    );
    // two URLs in one text, each with its own
    let (a, b) = (with_at.clone(), ["b2@", &other()].concat());
    let text = |a: &str, b: &str| format!("redis://:{a}@h1:6379,redis://:{b}@h2:6379 https://u:{a}@h3/x");
    assert_eq!(scrub(&text(&a, &b)), text(PASSWORD, PASSWORD));
    // before the first @ a cut is no matter
    let cut = format!("see redis://:{}", &short()[..6]);
    assert_eq!(scrub_cut_text_with(&RULES, &cut), format!("see redis://:{PASSWORD}"));
}

#[test]
fn audit_47_other_urls_with_an_at_stay() {
    assert_stays(&owned(&[
        "git clone https://rina@github.com/rina/pika.git",
        "ssh://git@gitlab.example.org:2222/team/repo.git",
        "https://www.npmjs.com/package/@pika-community/auth2",
        "https://medium.example.org/@rina/notes1",
        "http://localhost:8080/a@b and http://localhost:3000/@fs/a1",
        "https://lists.example.org/archive/rina@example.org",
        "https://example.org/invite?to=rina@example.org",
        "https://example.org:8443/invite?to=rina@example.org&cc=ops@example.org",
        "https://example.org:8443#rina@example.org",
        "postgres://postgres:postgres@localhost:5432/app",
        "mysql://root:root@127.0.0.1/shop, amqp://guest:guest@rabbit:5672/",
        "https://app:$PASS1@h1 https://app:${PASS1}@h1 https://app:<password>@h1",
        "mailto:rina@example.org?cc=ops@example.org",
        "npm i @scope/a1@1.2.3 @scope/b2@4.5.6",
    ]));
}

// ---- 6: hexadecimal keys ------------------------------------------------------------------------------------------

#[test]
fn audit_47_hexadecimal_keys_named_in_chinese_japanese_or_korean_are_found() {
    let mut cases = Vec::new();
    for value in [hex(32), hex(40), hex(64), uuid(), hex(32).to_uppercase()] {
        for before in [
            "密钥：", "密钥为 ", "密钥是", "密钥: ", "新的私钥是：", "令牌：\"", "金鑰：", "API Key：", "api_key：", "token 是 ", "apikey 为 ",
            "access token：", "秘密鍵：", "トークンは ", "アクセスキー: ", "토큰: ", "비밀키는 ", "API 키：",
        ] {
            let after = if before.ends_with('"') { "\" 就好" } else { "\n" };
            cases.push(case(&format!("{before}@@{after}"), &value, SECRET));
        }
    }
    assert_found(cases);
}

#[test]
fn audit_47_other_identifiers_in_such_texts_stay() {
    let mut texts = Vec::new();
    for value in [hex(32), hex(40), hex(64), uuid()] {
        for before in [
            "缓存密钥：", "快取金鑰：", "分页令牌：", "下一页令牌是 ", "提交：", "提交是 ", "会话：", "校验和为 ", "文件：",
            "key：", "cache key：", "sort key 是 ", "page token：", "next page token 是 ", "commit：", "session 是 ", "id：", "キャッシュキー：", "커밋: ",
        ] {
            texts.push(format!("{before}{value}\n"));
        }
        texts.push(format!("密钥已换，见提交 {value}"));
        texts.push(format!("{{\"secret_id\":\"{value}\",\"next_page_token\":\"{value}\"}}"));
    }
    assert_stays(&texts);
}

// ---- cost ---------------------------------------------------------------------------------------------------------

/// Four times the text takes about four times as long, not sixteen times.
#[test]
fn audit_47_near_matches_take_time_that_grows_with_the_text() {
    let time = |text: &str| {
        let run = || {
            let started = Instant::now();
            std::hint::black_box(scrub_text_with(&RULES, text));
            std::hint::black_box(scrub_cut_text_with(&RULES, text));
            started.elapsed()
        };
        (0..3).map(|_| run()).min().unwrap()
    };
    time("a password, a token, a cookie and a key");
    let mut wrong = Vec::new();
    for piece in [
        "Cookie: ", "cookie: a=b; ", "; a=b", "Cookie: a=", "'cookie': [", "\nCookie: a=b;c", "Set-Cookie: a1b2c3d4 ", "Authorization: ", "Authorization: Token ",
        "authorization: a=b, ", "Authorization: Digest a=\"b\", ", "\nauthorization:\t", "\"authorization", "--password ", "--token \"", "--a-b-token ", "-pass-pass", "--password \\\n",
        "sshpass ", "sshpass -p ", "sshpass -v -v ", "curl ", "curl -u ", "curl -u a", "curl -u a: ", "curl \"", "curl 'a' \"b\" ", "curl -u a:b; ", "X_KEY", "A_KEY=", "_KEY_KEY",
        "a_pass", "pass=", "pass = '", "db_pass_", "password=$", "password=${", "password={", "password=<", "password=%", "password=[[[[", "password=$a$a$a", "password=%a%a%a", "password=****",
        "https://a:b", "https://a:b@", "https://a:%24%24", "@", ":a@", "密钥", "密钥：", "密钥为 abc", "token 是 ", "密钥：9f8e7d6c", " ", "\n", "\\", "'", "$", "{", "%", "=", "-",
    ] {
        let text = |len: usize| {
            let mut text = piece.repeat(len / piece.len());
            // the markers of all rules, so that each runs
            text.push_str("\ncookie authorization sshpass curl password -token -pass _KEY pass= 密钥 :// 是");
            text
        };
        // other programs take time too, so one that is slow is asked again
        let (small, large) = (text(50_000), text(200_000));
        let mut seen = (Duration::ZERO, Duration::ZERO);
        let linear = (0..5).any(|_| {
            seen = (time(&small), time(&large));
            seen.1 <= seen.0 * 9 + Duration::from_millis(20)
        });
        if !linear {
            wrong.push(format!("{piece:?}: {:?} for 50 KB, {:?} for 200 KB", seen.0, seen.1));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
