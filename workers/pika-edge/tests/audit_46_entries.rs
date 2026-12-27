//! An entry says that it is truncated whenever a string in it is not shown whole, also when what is left of the string has
//! fewer characters than a string may have.

mod common;

use common::{WorkerHarness, json_body, session_hdr, user_msg};
use pika_core::util::local_project_key;
use serde_json::{Value, json};

#[tokio::test]
async fn audit_46_an_entry_with_a_string_that_is_not_shown_whole_is_truncated() {
    let mut h = WorkerHarness::none_auth();
    let (node, token) = h.create_node("dev", true, None).await;
    let publish = json!({ "projectKey": local_project_key(&node, "/w/pubproj"), "published": true });
    assert_eq!(h.patch_json("/api/v1/settings/publishing", vec![], publish).await.status, 200);
    let auth = format!("Bearer {token}");

    // a credential of its own on every line, put together here
    let named = |n: usize| format!("client_{}=a7Rk{n:06}{}\n", "secret", "Zk29q7Rt".repeat(20));
    let cases: [(&str, String, bool); 5] = [
        // the head of it has fewer than 65,536 characters
        ("characters of four bytes", "🦀".repeat(70_000), true),
        ("mostly credentials", (0..1_600).map(named).collect(), true),
        ("words", "plain words ".repeat(30_000), true),
        // over 256 KiB only as it is spelled in the line
        ("escapes", "\u{1}".repeat(60_000), false),
        ("a short text", "plain words".to_owned(), false),
    ];
    let mut lines = vec![session_hdr("s-cut", "2026-06-01T00:00:00Z", "/w/pubproj")];
    for (i, (_, text, _)) in cases.iter().enumerate() {
        lines.push(user_msg(&format!("u{i}"), &format!("2026-06-01T00:00:0{}Z", i + 1), json!([{ "type": "text", "text": text }])));
    }
    let batch = json!({ "streams": [{ "key": "session:s-cut", "kind": "session", "offset": 0, "lines": lines }] });
    assert_eq!(h.ingest_batch(&auth, batch).await.status, 200);
    h.drain_immediate_jobs().await;

    let public = h.get("/api/public/sessions/s-cut/entries").await;
    let agent = h.get_auth("/api/node/agent/sessions/s-cut/entries", &auth).await;
    let owner = h.get("/api/v1/sessions/s-cut/entries").await;
    for (reader, resp) in [("public", public), ("agent", agent), ("owner", owner)] {
        assert_eq!(resp.status, 200, "{reader}");
        let page = json_body(&resp);
        for (i, (case, text, truncated)) in cases.iter().enumerate() {
            let item = &page["items"][i + 1];
            let shown = item["raw"]["message"]["content"][0]["text"].as_str().unwrap();
            assert_eq!(item["truncated"].as_bool().unwrap_or(false), *truncated, "{reader}, {case}: {} characters", shown.chars().count());
            assert_eq!(shown == text, !truncated, "{reader}, {case}");
            assert!(item["truncated"] == Value::Null || *truncated);
        }
    }
}
