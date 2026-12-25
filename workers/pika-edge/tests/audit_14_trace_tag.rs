//! The tag of the owner's trace changes with everything the trace shows, and with nothing that other sessions do.

mod common;

use common::{WorkerHarness, body_str, json_body, session_hdr, user_msg};
use pika_backend::read::{TracePlanSnapshot, collect_trace_plan_snapshot, handle_session_trace_with_plan};
use pika_backend::split_rpc::{
    PaginatedPinMerger, ReadPinPageOutcome, ReadPinPageReq, ReadPinPageResp, SessionReadPlanReq, SessionReadPlanResp,
    assemble_paginated_session_read_plan, do_read_pin_page, do_session_read_plan,
};
use pika_core::catalog;
use pika_core::read_pin::ReadScope;
use pika_core::traits::{Meta, SqlVal};
use pika_core::util::local_project_key;
use pika_edge::jobs::JobMessage;
use serde_json::{Value, json};

const PARENT: &str = "s-parent";
const TRACE: &str = "/api/v1/sessions/s-parent/trace";
const CWD: &str = "/w/tagged";
const AT: &str = "2026-06-01T00:00:00Z";

fn child_lines(sid: &str) -> Vec<String> {
    let link = json!({
        "type": "custom", "id": "lnk", "timestamp": AT, "customType": "pi-extensions.session-link",
        "data": { "kind": "subagent", "parentSessionId": PARENT, "agentType": "scout", "description": "look: around" },
    });
    vec![session_hdr(sid, AT, CWD), link.to_string(), user_msg("m1", "2026-06-01T00:00:01Z", "child work")]
}

async fn ingest(h: &mut WorkerHarness, auth: &str, sid: &str, offset: i64, lines: Vec<String>) {
    let batch = json!({
        "streams": [{ "key": format!("session:{sid}"), "kind": "session", "offset": offset, "lines": lines }]
    });
    let resp = h.ingest_batch(auth, batch).await;
    assert_eq!(resp.status, 200, "ingest {sid}: {}", body_str(&resp));
    h.drain_immediate_jobs().await;
}

fn stream(h: &WorkerHarness, sid: &str) -> catalog::StreamRow {
    h.meta.read(|r| catalog::get_stream_by_key(r, &format!("session:{sid}"))).unwrap().unwrap()
}

/// Appends one user message to a session.
async fn append(h: &mut WorkerHarness, auth: &str, sid: &str) {
    let length = stream(h, sid).length;
    ingest(h, auth, sid, length, vec![user_msg("m-more", "2026-06-01T00:00:09Z", "one more")]).await;
}

async fn seal(h: &WorkerHarness, sid: &str) {
    let before = stream(h, sid);
    h.run_job_now(&JobMessage::Seal { uid: "default".into(), stream_id: before.id, req_id: None }).await;
    let after = stream(h, sid);
    assert_eq!((after.length, after.line_count), (before.length, before.line_count));
    assert_eq!(after.sealed_len, after.length, "{sid} is not sealed");
    assert!(after.sealed_len > before.sealed_len, "{sid} had no tail to seal");
}

/// A session with one child, and what authorises their node.
async fn family() -> (WorkerHarness, String, String) {
    let mut h = WorkerHarness::none_auth();
    let (node, token) = h.create_node("dev", true, None).await;
    let auth = format!("Bearer {token}");
    let lines = vec![session_hdr(PARENT, AT, CWD), user_msg("m1", "2026-06-01T00:00:01Z", "parent work")];
    ingest(&mut h, &auth, PARENT, 0, lines).await;
    ingest(&mut h, &auth, "s-child-a", 0, child_lines("s-child-a")).await;
    (h, auth, node)
}

/// The trace and its tag.
async fn trace(h: &mut WorkerHarness) -> (Value, String) {
    let resp = h.get(TRACE).await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
    (json_body(&resp), resp.header("etag").unwrap().to_owned())
}

/// Polls with the last tag, expects the trace to have changed, and returns it with the new tag.
async fn changed(h: &mut WorkerHarness, what: &str, tag: &str) -> (Value, String) {
    let resp = h.get_hdrs(TRACE, vec![("if-none-match", tag)]).await;
    assert_eq!(resp.status, 200, "{what} left the trace unchanged");
    let new_tag = resp.header("etag").unwrap().to_owned();
    assert_ne!(new_tag, tag, "{what} left the tag unchanged");
    (json_body(&resp), new_tag)
}

async fn assert_unchanged(h: &mut WorkerHarness, what: &str, tag: &str) {
    let resp = h.get_hdrs(TRACE, vec![("if-none-match", tag)]).await;
    assert_eq!(resp.status, 304, "{what} changed the tag");
    assert_eq!(resp.header("etag"), Some(tag), "{what}");
    assert!(resp.body.is_empty(), "{what}");
}

#[tokio::test]
async fn audit_14_other_sessions_leave_a_quiet_trace_unread() {
    let (mut h, auth, _) = family().await;
    seal(&h, PARENT).await;
    let (_, tag) = trace(&mut h).await;

    for i in 0..50 {
        let sid = format!("s-other-{i:02}");
        let lines = vec![session_hdr(&sid, AT, "/w/other"), user_msg("m1", "2026-06-01T00:00:02Z", "unrelated")];
        ingest(&mut h, &auth, &sid, 0, lines).await;
    }
    h.objs.state.lock().unwrap().objects.clear();

    assert_unchanged(&mut h, "50 batches of other sessions", &tag).await;
    // the trace itself needs an object, so the answer above came without one
    assert_eq!(h.get(TRACE).await.status, 503);
}

#[tokio::test]
async fn audit_14_every_change_of_the_trace_changes_its_tag() {
    let (mut h, auth, _) = family().await;
    let (_, tag) = trace(&mut h).await;

    append(&mut h, &auth, PARENT).await;
    let (_, tag) = changed(&mut h, "a line of its own", &tag).await;

    seal(&h, PARENT).await;
    let (_, tag) = changed(&mut h, "sealing its tail", &tag).await;

    append(&mut h, &auth, "s-child-a").await;
    let (_, tag) = changed(&mut h, "a line in a child", &tag).await;

    let count = "SELECT SUM(entry_count) FROM sessions";
    let entries = h.query_i64(count, &[]);
    let rename = json!({ "hidden": false, "title": "renamed: by the owner" });
    assert_eq!(h.patch_json("/api/v1/sessions/s-child-a", vec![], rename).await.status, 200);
    assert_eq!(h.query_i64(count, &[]), entries);
    let (body, tag) = changed(&mut h, "a renamed child", &tag).await;
    assert_eq!(body["children"][0]["title"], "renamed: by the owner");

    h.exec("UPDATE sessions SET cost = 0.25 WHERE id = 's-child-a'", &[]);
    let (body, tag) = changed(&mut h, "a child's cost", &tag).await;
    assert_eq!(body["children"][0]["cost"], 0.25);

    h.meta.tx(|tx| catalog::bump_derived_generation(tx)).unwrap();
    changed(&mut h, "the derived generation", &tag).await;
}

#[tokio::test]
async fn audit_14_a_child_replaced_by_its_like_changes_the_tag() {
    let (mut h, auth, _) = family().await;
    let (before, tag) = trace(&mut h).await;

    assert_eq!(h.delete("/api/v1/sessions/s-child-a").await.status, 200);
    h.drain_immediate_jobs().await;
    ingest(&mut h, &auth, "s-child-b", 0, child_lines("s-child-b")).await;

    let (after, _) = changed(&mut h, "another child", &tag).await;
    let without_id = |trace: &Value| {
        let mut children = trace["children"].as_array().unwrap().clone();
        assert_eq!(children.len(), 1);
        children[0].as_object_mut().unwrap().remove("sessionId").unwrap();
        children
    };
    assert_eq!(without_id(&before), without_id(&after));
}

#[tokio::test]
async fn audit_14_hiding_and_publishing_leave_the_tag() {
    let (mut h, auth, node) = family().await;
    let lines = vec![session_hdr("s-other", AT, "/w/other"), user_msg("m1", "2026-06-01T00:00:02Z", "unrelated")];
    ingest(&mut h, &auth, "s-other", 0, lines).await;
    let (_, tag) = trace(&mut h).await;

    for hidden in [true, false] {
        let resp = h.patch_json("/api/v1/sessions/s-other", vec![], json!({ "hidden": hidden })).await;
        assert_eq!(resp.status, 200);
        assert_unchanged(&mut h, "hiding or unhiding another session", &tag).await;
    }
    for published in [true, false] {
        let project = json!({ "projectKey": local_project_key(&node, "/w/other"), "published": published });
        assert_eq!(h.patch_json("/api/v1/settings/publishing", vec![], project).await.status, 200);
        assert_unchanged(&mut h, "publishing or unpublishing another session", &tag).await;
    }
}

#[tokio::test]
async fn audit_14_conditional_requests_match_as_before() {
    let (mut h, _, node) = family().await;
    let (_, plain) = trace(&mut h).await;
    let gzipped = h.get_hdrs(TRACE, vec![("accept-encoding", "gzip")]).await;
    let gzip = gzipped.header("etag").unwrap().to_owned();
    assert_eq!(gzipped.header("content-encoding"), Some("gzip"));
    assert_ne!(gzip, plain);
    assert_eq!(gzip, format!("{}-gzip\"", plain.strip_suffix('"').unwrap()));
    assert_eq!(h.get_hdrs(TRACE, vec![("if-none-match", &gzip)]).await.status, 200);

    for list in [format!("W/{plain}"), "*".to_owned(), format!("\"other\", W/{plain}")] {
        let resp = h.get_hdrs(TRACE, vec![("if-none-match", &list)]).await;
        assert_eq!((resp.status, resp.header("etag")), (304, Some(plain.as_str())), "{list}");
    }

    let publish = json!({ "projectKey": local_project_key(&node, CWD), "published": true });
    assert_eq!(h.patch_json("/api/v1/settings/publishing", vec![], publish).await.status, 200);
    let (_, token) = h.create_node("reader", true, None).await;
    let reader = format!("Bearer {token}");
    for (path, auth) in [("/api/public/sessions", None), ("/api/node/agent/sessions", Some(&reader))] {
        let mut headers = vec![("if-none-match", "*")];
        headers.extend(auth.map(|auth| ("authorization", auth.as_str())));
        let resp = h.get_hdrs(&format!("{path}/{PARENT}/trace"), headers).await;
        assert_eq!(resp.status, 200, "{path}: {}", body_str(&resp));
        assert!(resp.header("etag").is_none(), "{path}");
    }
}

fn plan_request() -> SessionReadPlanReq {
    SessionReadPlanReq {
        session_id: PARENT.to_owned(),
        scope: ReadScope::Owner,
        include_updates_summary: false,
        include_priced_chunks: true,
        include_children: true,
        req_start_seq: None,
        req_end_seq: None,
        since_seq: None,
    }
}

/// The plan as an Edge isolate assembles it, from responses of the Durable Object, and the number of them.
fn plan_over_rpc(h: &WorkerHarness) -> (TracePlanSnapshot, usize) {
    let req = plan_request();
    let first = do_session_read_plan(&h.engine_cfg, &h.meta, &h.clock, &req).unwrap();
    let first: SessionReadPlanResp = serde_json::from_slice(&serde_json::to_vec(&first).unwrap()).unwrap();
    if !first.cursors.has_more() {
        return (first.into_trace_plan().unwrap(), 1);
    }
    let mut cursors = first.cursors;
    let mut merger = PaginatedPinMerger::new(first.pin, first.priced_chunks_b64, first.children).unwrap();
    let mut responses = 1;
    while cursors.has_more() {
        let page_req = ReadPinPageReq {
            stream_id: merger.pin.stream_id,
            stream_key: merger.pin.stream_key.clone(),
            session_id: Some(req.session_id.clone()),
            scope: req.scope,
            initial_sealed_len: merger.pin.sealed_len,
            snapshot_end_off: merger.pin.snapshot_end_off,
            snapshot_end_seq: first.snapshot_end_seq,
            include_priced_chunks: true,
            initial_price_gen: first.initial_price_gen,
            include_children: true,
            req_start_seq: None,
            req_end_seq: None,
            cursors,
        };
        let ReadPinPageOutcome::Page(page) = do_read_pin_page(&h.engine_cfg, &h.meta, &page_req).unwrap() else {
            panic!("the pin is stale");
        };
        let page: ReadPinPageResp = serde_json::from_slice(&serde_json::to_vec(&page).unwrap()).unwrap();
        cursors = page.cursors.clone();
        merger.push_page(page).unwrap();
        responses += 1;
    }
    let (pin, priced_chunks, children) = merger.finish().unwrap();
    let plan = TracePlanSnapshot {
        pin,
        priced_chunks,
        started_at: first.started_at,
        last_at: first.last_at,
        entry_count: first.entry_count,
        last_at_raw: first.last_at_raw,
        children,
        catalog_rev: first.catalog_rev,
        derived_gen_hex: first.derived_gen_hex,
    };
    (plan, responses)
}

async fn tag_of(h: &WorkerHarness, plan: TracePlanSnapshot) -> String {
    let resp = handle_session_trace_with_plan(
        &h.engine_cfg, plan, &h.meta, &h.objs, &h.codec, &h.clock, &h.sems, PARENT, ReadScope::Owner, Some("*"), None,
    )
    .await
    .unwrap();
    assert_eq!(resp.status, 304);
    resp.etag.unwrap()
}

#[tokio::test]
async fn audit_14_the_way_a_plan_travels_leaves_its_tag() {
    let (mut h, auth, _) = family().await;
    h.exec("UPDATE sessions SET cost = 0.1 + 0.7 WHERE id = 's-child-a'", &[]);
    let (_, tag) = trace(&mut h).await;
    let (plan, responses) = plan_over_rpc(&h);
    assert_eq!(responses, 1);
    assert_eq!(tag_of(&h, plan).await, tag);

    // costs with as many digits as a sum of prices has, some of which are not read back exactly by default
    for i in 0..150 {
        let sid = format!("s-more-{i:03}");
        ingest(&mut h, &auth, &sid, 0, child_lines(&sid)).await;
        let set_cost = "UPDATE sessions SET cost = ?1 / 7.0, title = ?2 WHERE id = ?3";
        let title = format!("part {i}: \"quoted\"");
        h.exec(set_cost, &[SqlVal::Real(f64::from(i) + 0.1), SqlVal::Text(title), SqlVal::Text(sid)]);
    }
    let (body, tag) = trace(&mut h).await;
    assert_eq!(body["children"].as_array().unwrap().len(), 151);

    let once =
        collect_trace_plan_snapshot(&h.engine_cfg, &h.meta, &h.clock, PARENT, ReadScope::Owner).unwrap();
    assert_eq!(tag_of(&h, once).await, tag);

    let mut pages = 0;
    let (assembled, _) =
        assemble_paginated_session_read_plan(&h.engine_cfg, &h.meta, &h.clock, &plan_request(), |_| pages += 1)
            .unwrap();
    assert!(pages > 0, "one response held the plan");
    assert_eq!(tag_of(&h, assembled).await, tag);

    let (plan, responses) = plan_over_rpc(&h);
    assert_eq!(responses, pages + 1);
    assert_eq!(tag_of(&h, plan).await, tag);
}
