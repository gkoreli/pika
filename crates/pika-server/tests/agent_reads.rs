//! Both servers use the same owner dispatcher and per-account catalog.
mod common;

use axum::http::{Method, StatusCode};
use common::{json_body, send, send_json, test_config};
use pika::ServerRuntime;
use pika::http::router;
use serde_json::json;
use tempfile::TempDir;

#[tokio::test]
async fn reads_survive_reopen_and_move_only_forward_within_the_account() {
    let dir = TempDir::new().unwrap();
    let open = || ServerRuntime::open(test_config(&dir)).unwrap();
    let rt = open();
    let app = router(rt.app_state());
    let uri = "/u/alice/api/v1/agent-reads";
    let mark = |through| json!({"node":"mac","agent":"thread","through":through});
    let (st, _, body) = send(&app, Method::GET, "/u/alice/api/health", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        json_body(&body)["features"]
            .as_array()
            .unwrap()
            .contains(&json!("agent_reads"))
    );
    for through in [3, 3, 1, 4] {
        let input = json!({"uid":"alice","after":0,"reads":[mark(through)]});
        let (st, _, body) = send_json(&app, Method::POST, uri, &[], &input).await;
        assert_eq!(st, StatusCode::OK);
        let result = json_body(&body);
        assert_eq!(result["items"][0]["through"], through.max(3));
        assert_eq!(
            result["items"][0]["revision"],
            if through == 4 { 2 } else { 1 }
        );
    }
    for input in [
        json!({"uid":"bob","after":0,"reads":[mark(5)]}),
        json!({"uid":"alice","after":0,"reads":[mark(5),mark(-1)]}),
        json!({"uid":"alice","after":0,"reads":vec![mark(5);65]}),
    ] {
        let (st, _, _) = send_json(&app, Method::POST, uri, &[], &input).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
    }
    rt.shutdown().await;
    drop(app);
    let rt = open();
    let app = router(rt.app_state());
    for (user, after, count) in [("alice", 0, 1), ("alice", 2, 0), ("bob", 0, 0)] {
        let path = format!("/u/{user}/api/v1/agent-reads");
        let input = json!({"uid":user,"after":after,"reads":[]});
        let (st, _, body) = send_json(&app, Method::POST, &path, &[], &input).await;
        assert_eq!(st, StatusCode::OK);
        let result = json_body(&body);
        assert_eq!(result["items"].as_array().unwrap().len(), count);
        if count != 0 {
            assert_eq!(result["items"][0]["through"], 4);
        }
    }
    rt.shutdown().await;
}

#[tokio::test]
async fn a_late_read_of_a_paged_conversation_is_not_lost() {
    let dir = TempDir::new().unwrap();
    let rt = ServerRuntime::open(test_config(&dir)).unwrap();
    let app = router(rt.app_state());
    let path = "/api/v1/agent-reads";
    let sync = |after, reads| json!({"uid":"default","after":after,"reads":reads});
    let mark = |i, through| json!({"node":format!("node{i}"),"agent":"same","through":through});
    for batch in (0..130).collect::<Vec<_>>().chunks(64) {
        let input = sync(0, batch.iter().map(|&i| mark(i, 1)).collect::<Vec<_>>());
        let (st, _, body) = send_json(&app, Method::POST, path, &[], &input).await;
        assert_eq!(st, StatusCode::OK);
        if batch.last() == Some(&129) {
            let page = json_body(&body);
            assert_eq!(page["items"].as_array().unwrap().len(), 128);
            assert_eq!(page["items"][127]["revision"], 128);
            assert_eq!(page["more"], true);
        }
    }
    let input = sync(128, vec![mark(0, 2), mark(0, 1)]);
    let (st, _, body) = send_json(&app, Method::POST, path, &[], &input).await;
    assert_eq!(st, StatusCode::OK);
    let page = json_body(&body);
    assert_eq!(page["more"], false);
    assert_eq!(page["items"].as_array().unwrap().len(), 3);
    assert_eq!(page["items"][0]["node"], "node128");
    assert_eq!(page["items"][1]["node"], "node129");
    assert_eq!(page["items"][2]["node"], "node0");
    assert_eq!(page["items"][2]["through"], 2);
    rt.shutdown().await;
}
