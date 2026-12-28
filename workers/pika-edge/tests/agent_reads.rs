//! The edge and the native app expose the same per-account read cursor.
mod common;

use common::{WorkerHarness, json_body};
use serde_json::json;

#[tokio::test]
async fn reads_follow_the_account_mount_and_offline_replays_are_idempotent() {
    let mut edge = WorkerHarness::rfc008();
    let health = json_body(&edge.get("/u/alice/api/health").await);
    assert!(
        health["features"]
            .as_array()
            .unwrap()
            .contains(&json!("agent_reads"))
    );
    let alice = "/u/alice/api/v1/agent-reads";
    for through in [4, 4, 2] {
        let input = json!({"uid":"alice", "after":0, "reads":[
            {"node":"n1", "agent":"thread", "through":through}
        ]});
        let response = edge.post_json(alice, vec![], input).await;
        assert_eq!(response.status, 200);
        assert_eq!(
            json_body(&response),
            json!({"items":[{"node":"n1","agent":"thread","through":4,"revision":1}], "more":false})
        );
    }

    let next = json!({"uid":"alice","after":1,"reads":[]});
    let response = edge.post_json(alice, vec![], next).await;
    assert_eq!(response.status, 200);
    assert_eq!(json_body(&response)["items"], json!([]));
    // A queued read from another account cannot enter this Durable Object.
    let stale = json!({"uid":"bob","after":0,"reads":[
        {"node":"n1","agent":"thread","through":10}
    ]});
    assert_eq!(edge.post_json(alice, vec![], stale).await.status, 400);
}
