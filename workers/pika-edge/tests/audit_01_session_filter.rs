//! The session list's `q` filter must not let a non-owner probe title text that the response
//! redacts: public and agent results may not depend on the stored, unredacted title.

mod common;

use common::{WorkerHarness, body_str, json_body};
use pika_core::util::local_project_key;
use serde_json::{Value, json};

const SID: &str = "sess-filter";
const CWD: &str = "/w/pubproj";
const TITLE_WORDS: &str = "rotate deploy";
const PUBLIC_LIST: &str = "/api/public/sessions";
const AGENT_LIST: &str = "/api/node/agent/sessions";
const OWNER_LIST: &str = "/api/v1/sessions";

/// 36 distinct base-36 characters, so no fragment of it repeats or occurs by chance elsewhere.
fn hidden_value() -> String {
    (0..36u32)
        .map(|i| char::from_digit((i * 7 + 3) % 36, 36).unwrap())
        .collect()
}

/// Ingests one session whose title holds a credential, publishes its project, and returns the
/// harness, the agent's `Authorization` value, and the credential's hidden part.
async fn published_session_with_hidden_title() -> (WorkerHarness, String, String) {
    let mut h = WorkerHarness::none_auth();
    let (nid, tok) = h.create_node("filter-dev", true, None).await;
    let auth = format!("Bearer {tok}");
    let hidden = hidden_value();
    let prompt = format!("{TITLE_WORDS} {}_{hidden}", ["gh", "p"].concat());
    let resp = h
        .ingest_simple(&auth, SID, CWD, "2026-06-01T00:00:00Z", &prompt, None)
        .await;
    assert_eq!(resp.status, 200, "ingest: {}", body_str(&resp));
    let resp = h
        .patch_json(
            "/api/v1/settings/publishing",
            vec![],
            json!({ "projectKey": local_project_key(&nid, CWD), "published": true }),
        )
        .await;
    assert_eq!(resp.status, 200, "publish: {}", body_str(&resp));

    let stored = h
        .query_opt_str("SELECT title FROM sessions WHERE id = 'sess-filter'", &[])
        .expect("stored title");
    assert!(stored.contains(&hidden), "the stored title must hold the hidden value");
    (h, auth, hidden)
}

async fn list(h: &mut WorkerHarness, path: &str, auth: &str, query: &str) -> Value {
    let path = format!("{path}?{query}");
    let resp = if path.starts_with(AGENT_LIST) {
        h.get_auth(&path, auth).await
    } else {
        h.get(&path).await
    };
    assert_eq!(resp.status, 200, "{path}: {}", body_str(&resp));
    json_body(&resp)
}

fn ids(page: &Value) -> Vec<&str> {
    page["items"]
        .as_array()
        .expect("items")
        .iter()
        .map(|s| s["id"].as_str().expect("id"))
        .collect()
}

#[tokio::test]
async fn audit_01_non_owner_filter_does_not_reveal_redacted_title_text() {
    let (mut h, auth, hidden) = published_session_with_hidden_title().await;
    let fragment = &hidden[8..20];
    let unrelated = "x".repeat(fragment.len());

    for path in [PUBLIC_LIST, AGENT_LIST] {
        let all = list(&mut h, path, &auth, "").await;
        assert_eq!(ids(&all), [SID], "{path}: the session is visible");
        let title = all["items"][0]["title"].as_str().expect("title");
        assert!(
            title.contains("[REDACTED") && !title.contains(fragment),
            "{path}: the listed title is redacted"
        );

        for extra in ["", "&root=true", "&limit=1"] {
            let hit = list(&mut h, path, &auth, &format!("q={fragment}{extra}")).await;
            let miss = list(&mut h, path, &auth, &format!("q={unrelated}{extra}")).await;
            assert_eq!(hit, miss, "{path}{extra}: q must not test the hidden title text");
        }
    }
}

#[tokio::test]
async fn audit_01_non_owner_filter_still_matches_project_and_id() {
    let (mut h, auth, _) = published_session_with_hidden_title().await;
    for path in [PUBLIC_LIST, AGENT_LIST] {
        for q in ["pubproj", "bproj", "sess-filter", "s-filt"] {
            let page = list(&mut h, path, &auth, &format!("q={q}")).await;
            assert_eq!(ids(&page), [SID], "{path}: q={q}");
        }
    }
}

#[tokio::test]
async fn audit_01_owner_filter_still_matches_title_text() {
    let (mut h, auth, hidden) = published_session_with_hidden_title().await;
    for q in ["deploy", &hidden[8..20], "pubproj", SID] {
        let page = list(&mut h, OWNER_LIST, &auth, &format!("q={q}")).await;
        assert_eq!(ids(&page), [SID], "owner: q={q}");
    }
    let unrelated = list(&mut h, OWNER_LIST, &auth, "q=xxxxxxxxxxxx").await;
    assert!(ids(&unrelated).is_empty(), "owner: an unrelated q matches nothing");
}
