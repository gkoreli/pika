//! A trace shows only the start of each text, and scrubs it by the JSON fields in it however long the whole text is.

mod common;

use common::{WorkerHarness, json_body, session_hdr};
use pika_core::util::local_project_key;
use serde_json::{Value, json};

/// A text of over `len` bytes with embedded JSON near its start, in which only the field's name says that `value` is
/// a secret.
fn text_with_field(value: &str, len: usize) -> String {
    let config = json!({ "region": "eu", "api_key": value, "retries": 3 });
    let mut text = format!("use {config} ");
    while text.len() <= len {
        text.push_str("then plain words follow ");
    }
    text
}

/// Values that no rule recognises and that are too short to be learned: a learned one would be removed as an echo of
/// what the first pass finds, whatever the second does.
fn short_values() -> [String; 4] {
    ["user", "text", "fail", "tool"].map(|part| {
        let value = [part, "zq"].concat();
        assert!(value.len() < pika_core::redact::MIN_KNOWN);
        value
    })
}

async fn publish_session(h: &mut WorkerHarness, auth: &str, sid: &str, values: &[String; 4], len: usize) {
    let [user, reply, error, tool] = values.each_ref().map(|value| text_with_field(value, len));
    let message = |id: &str, second: u32, message: Value| {
        json!({
            "type": "message", "id": id, "timestamp": format!("2026-06-01T00:00:0{second}Z"), "message": message,
        })
        .to_string()
    };
    let lines = vec![
        session_hdr(sid, "2026-06-01T00:00:00Z", "/w/pubproj"),
        message("u1", 1, json!({ "role": "user", "content": [{ "type": "text", "text": user }] })),
        message(
            "a1",
            2,
            json!({
                "role": "assistant",
                "model": "claude-sonnet-4",
                "stopReason": "error",
                "errorMessage": error,
                "content": [
                    { "type": "text", "text": format!("<!-- spokesman:rewritten -->\n{reply}") },
                    { "type": "toolCall", "id": "tc1", "name": "bash", "arguments": { "command": tool } },
                ],
            }),
        ),
    ];
    let batch = json!({
        "streams": [{ "key": format!("session:{sid}"), "kind": "session", "offset": 0, "lines": lines }]
    });
    assert_eq!(h.ingest_batch(auth, batch).await.status, 200);
    h.drain_immediate_jobs().await;
}

/// The texts of a trace that come from [`publish_session`]'s: user text, assistant text, error and tool summary.
fn trace_texts(trace: &Value) -> [String; 4] {
    let record = |kind: &str| {
        let records = trace["records"].as_array().unwrap();
        records.iter().find(|r| r["kind"] == kind).unwrap_or_else(|| panic!("no {kind} record in {trace}")).clone()
    };
    let (llm, tool) = (record("llm"), record("tool"));
    [&trace["turns"][0]["userText"], &llm["text"], &llm["error"], &tool["summary"]]
        .map(|text| text.as_str().unwrap_or_else(|| panic!("a text is missing in {trace}")).to_owned())
}

#[tokio::test]
async fn audit_21_trace_redacts_named_fields_in_candidates_of_every_length() {
    let mut h = WorkerHarness::none_auth();
    let (node, token) = h.create_node("dev", true, None).await;
    let auth = format!("Bearer {token}");
    let publish = json!({ "projectKey": local_project_key(&node, "/w/pubproj"), "published": true });
    assert_eq!(h.patch_json("/api/v1/settings/publishing", vec![], publish).await.status, 200);

    let values = short_values();
    // scrubbed from the cache, whole, and in windows
    for (sid, len) in [("s-short", 1024), ("s-over-4k", 5 * 1024), ("s-over-256k", 300 * 1024)] {
        publish_session(&mut h, &auth, sid, &values, len).await;
        let public = h.get(&format!("/api/public/sessions/{sid}/trace")).await;
        let agent = h.get_auth(&format!("/api/node/agent/sessions/{sid}/trace"), &auth).await;
        for (reader, resp) in [("public", public), ("agent", agent)] {
            assert_eq!(resp.status, 200, "{reader} trace of {sid}");
            for (text, value) in trace_texts(&json_body(&resp)).iter().zip(&values) {
                let start = r#"use {"region":"eu","api_key":"[REDACTED]","retries":3} then plain words"#;
                assert!(text.starts_with(start), "{reader} trace of {sid}, value {value}: {text:.120}");
            }
        }
    }
}

/// A public project in a new deployment, and what authorises its node.
async fn published_project() -> (WorkerHarness, String) {
    let mut h = WorkerHarness::none_auth();
    let (node, token) = h.create_node("dev", true, None).await;
    let publish = json!({ "projectKey": local_project_key(&node, "/w/pubproj"), "published": true });
    assert_eq!(h.patch_json("/api/v1/settings/publishing", vec![], publish).await.status, 200);
    (h, format!("Bearer {token}"))
}

/// Ingests a session with one user message of `text` and an answer to it.
async fn publish_user_text(h: &mut WorkerHarness, auth: &str, sid: &str, text: &str) {
    let user = json!({ "role": "user", "content": [{ "type": "text", "text": text }] });
    let reply = json!({ "role": "assistant", "model": "claude-sonnet-4", "stopReason": "stop",
        "content": [{ "type": "text", "text": "done" }] });
    let line = |id: &str, second: u32, message: Value| {
        json!({ "type": "message", "id": id, "timestamp": format!("2026-06-01T00:00:0{second}Z"), "message": message })
            .to_string()
    };
    let lines = vec![session_hdr(sid, "2026-06-01T00:00:00Z", "/w/pubproj"), line("u1", 1, user), line("a1", 2, reply)];
    let batch = json!({
        "streams": [{ "key": format!("session:{sid}"), "kind": "session", "offset": 0, "lines": lines }]
    });
    assert_eq!(h.ingest_batch(auth, batch).await.status, 200);
    h.drain_immediate_jobs().await;
}

#[tokio::test]
async fn audit_21_trace_redacts_nested_fields_on_both_sides_of_each_limit() {
    let (mut h, auth) = published_project().await;
    let values = short_values();
    let nested = |value: &str| {
        let inner = json!({ "tokens": 3, "password": value, "password_ref": "${PASSWORD}" }).to_string();
        json!({ "body": inner }).to_string()
    };
    for len in [4 * 1024, 4 * 1024 + 1, 256 * 1024, 256 * 1024 + 1] {
        let sid = format!("s-{len}");
        let text = |value: &str| {
            let mut text = format!("{} ", nested(value));
            text.push_str(&"then plain words follow ".repeat(len / 24 + 1));
            text.truncate(len);
            text
        };
        let [user, reply, error, tool] = values.each_ref().map(|value| text(value));
        assert_eq!(user.len(), len);
        let message = json!({
            "role": "assistant", "model": "claude-sonnet-4", "stopReason": "error", "errorMessage": error,
            "content": [
                { "type": "text", "text": reply },
                { "type": "toolCall", "id": "tc1", "name": "bash", "arguments": { "command": tool } },
            ],
        });
        let user = json!({ "role": "user", "content": [{ "type": "text", "text": user }] });
        let line = |id: &str, second: u32, message: Value| {
            json!({ "type": "message", "id": id, "timestamp": format!("2026-06-01T00:00:0{second}Z"), "message": message })
                .to_string()
        };
        let lines =
            vec![session_hdr(&sid, "2026-06-01T00:00:00Z", "/w/pubproj"), line("u1", 1, user), line("a1", 2, message)];
        let batch = json!({
            "streams": [{ "key": format!("session:{sid}"), "kind": "session", "offset": 0, "lines": lines }]
        });
        assert_eq!(h.ingest_batch(&auth, batch).await.status, 200);
        h.drain_immediate_jobs().await;

        let public = h.get(&format!("/api/public/sessions/{sid}/trace")).await;
        let agent = h.get_auth(&format!("/api/node/agent/sessions/{sid}/trace"), &auth).await;
        for (reader, resp) in [("public", public), ("agent", agent)] {
            assert_eq!(resp.status, 200, "{reader} trace of {len} bytes");
            for text in trace_texts(&json_body(&resp)) {
                let start = format!("{} then plain words", nested("[REDACTED]"));
                assert!(text.starts_with(&start), "{reader} trace of {len} bytes: {text:.120}");
            }
        }
    }
}

#[tokio::test]
async fn audit_21_trace_cuts_a_text_after_its_fields_are_redacted() {
    // the user text of a trace ends after 200 characters, here inside the field's value
    let (mut h, auth) = published_project().await;
    let [value, ..] = short_values();
    for len in [5 * 1024, 300 * 1024] {
        for shown in 1..value.len() {
            let sid = format!("s-{len}-{shown}");
            let field = r#"{"api_key":""#;
            let before = "é".repeat(200 - shown - field.len());
            let text = format!("{before}{field}{value}\"}} {}", "then plain words follow ".repeat(len / 24));
            publish_user_text(&mut h, &auth, &sid, &text).await;
            let resp = h.get(&format!("/api/public/sessions/{sid}/trace")).await;
            assert_eq!(resp.status, 200);
            let trace = json_body(&resp);
            let expected = format!("{before}{field}{}", &"[REDACTED]"[..shown]);
            assert_eq!(trace["turns"][0]["userText"], expected.as_str(), "{len} bytes, {shown} characters shown");
        }
    }
}

#[tokio::test]
async fn audit_21_trace_is_served_whatever_is_far_into_a_long_text() {
    // Only the start of the text is shown, but all of it is read for credentials. None of these is at a limit: a shorter
    // or a longer text of the same kind is read.
    let (mut h, auth) = published_project().await;
    let quoted = |text: String| json!({ "note": text }).to_string();
    let page = || format!("https://example.org{}", "中文".repeat(12_000));
    let words = "wordy ".repeat(62_000 / 6);
    let kind = ["PRIVATE", "KEY"].join(" ");
    let key = format!("-----BEGIN {kind}-----\n{}-----END {kind}-----", format!("{}\n", "q7Zk".repeat(16)).repeat(1_600));
    let mut wrong = Vec::new();
    for (sid, far) in [
        ("s-plain", "plain words ".repeat(6_000)),
        ("s-page-in-json", quoted(page())),
        ("s-page-in-nested-json", quoted(quoted(page()))),
        ("s-secret-of-62k", json!({ "password": words }).to_string()),
        ("s-secret-of-62k-with-an-open-string", json!({ "password": format!("\"{words}\\") }).to_string()),
        ("s-key-of-100k", json!({ "private_key": key }).to_string()),
        ("s-key-of-100k-in-json", quoted(json!({ "private_key": key }).to_string())),
    ] {
        let text = format!("look at this {} {far} {}", json!({ "n": 1 }), "then plain words follow ".repeat(10_000));
        assert!(text.len() > 256 * 1024);
        publish_user_text(&mut h, &auth, sid, &text).await;
        let resp = h.get(&format!("/api/public/sessions/{sid}/trace")).await;
        if resp.status != 200 {
            wrong.push(format!("{sid}: {} {}", resp.status, String::from_utf8_lossy(&resp.body)));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
