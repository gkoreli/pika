//! A redeemed join ticket keeps its stored response (and the node credential inside it) only for
//! the idempotent retry window; maintenance clears it afterwards and an alarm guarantees the run.

mod common;

use common::{WorkerHarness, json_body, sign_node_join};
use pika_backend::auth::{JOIN_IDEMPOTENCY_MS, JOIN_TICKET_TTL_MS, NODE_TOKEN_PREFIX};
use pika_backend::handlers::{DispatchEffects, HttpRequest, HttpResponse, handle_http_request};
use pika_backend::maintenance::{AlarmPlan, plan_alarm_jobs, run_alarm_tick};
use pika_core::traits::{Clock, SqlVal};
use pika_core::util::sha256_hex;
use serde_json::{Value, json};

const UID: &str = "default";
/// Upper bound for "shortly after the window ends".
const ALARM_SLACK_MS: i64 = 1_000;

struct Redeemed {
    payload: Value,
    response: Value,
    credential: String,
    token_hash: String,
    claimed_at: i64,
}

async fn mint_ticket(h: &mut WorkerHarness) -> String {
    let resp = h.post_json("/api/v1/nodes/join-tickets", vec![], json!({ "name": "box" })).await;
    assert_eq!(resp.status, 201);
    json_body(&resp)["ticket"].as_str().unwrap().to_owned()
}

fn join_payload(ticket: &str) -> Value {
    let (spki_b64, _, sig_b64) = sign_node_join(&[9u8; 32], &[13u8; 32], ticket);
    json!({ "ticket": ticket, "name": "box", "host": "box.local", "nodePublicKey": spki_b64, "signature": sig_b64 })
}

/// `POST /api/node/join`, returning the dispatch effects that `WorkerHarness::call` drops.
async fn join_with_effects(h: &WorkerHarness, payload: &Value) -> (HttpResponse, DispatchEffects) {
    let req = HttpRequest {
        method: "POST".to_owned(),
        rel_path: "/api/node/join".to_owned(),
        query: String::new(),
        headers: vec![("content-type".to_owned(), "application/json".to_owned())],
        body: payload.to_string().into_bytes(),
        url_scheme: "https".to_owned(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    handle_http_request(
        &h.worker_cfg, &h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems,
        &h.prices, &h.ws, None, UID, &req,
    )
    .await
}

async fn redeem(h: &mut WorkerHarness, ticket: &str) -> Redeemed {
    let payload = join_payload(ticket);
    let resp = h.post_json("/api/node/join", vec![], payload.clone()).await;
    assert_eq!(resp.status, 200);
    let response = json_body(&resp);
    let credential = response["credential"].as_str().unwrap().to_owned();
    assert!(credential.starts_with(NODE_TOKEN_PREFIX));
    Redeemed {
        payload,
        response,
        credential,
        token_hash: sha256_hex(ticket.as_bytes()),
        claimed_at: h.clock.now_ms(),
    }
}

async fn mint_and_redeem(h: &mut WorkerHarness) -> Redeemed {
    let ticket = mint_ticket(h).await;
    redeem(h, &ticket).await
}

fn plan(h: &WorkerHarness) -> AlarmPlan {
    plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), UID).unwrap()
}

fn hash_param(token_hash: &str) -> [SqlVal; 1] {
    [SqlVal::Text(token_hash.to_owned())]
}

fn stored_response(h: &WorkerHarness, token_hash: &str) -> Option<String> {
    h.query_opt_str("SELECT claimed_response_json FROM join_tickets WHERE token_hash = ?1", &hash_param(token_hash))
}

fn row_count(h: &WorkerHarness, token_hash: &str) -> i64 {
    h.query_i64("SELECT COUNT(*) FROM join_tickets WHERE token_hash = ?1", &hash_param(token_hash))
}

/// Every text column of the ticket row, so a credential cannot hide in a neighbouring column.
fn row_text(h: &WorkerHarness, token_hash: &str) -> String {
    h.query_opt_str(
        "SELECT token_hash || '|' || COALESCE(name, '') || '|' || COALESCE(admin_client_json, '') || '|' ||
                COALESCE(claimed_node_spki_hash, '') || '|' || COALESCE(claimed_response_json, '')
         FROM join_tickets WHERE token_hash = ?1",
        &hash_param(token_hash),
    )
    .expect("ticket row")
}

async fn assert_replays(h: &mut WorkerHarness, r: &Redeemed) {
    let retry = h.post_json("/api/node/join", vec![], r.payload.clone()).await;
    assert_eq!(retry.status, 200);
    assert_eq!(json_body(&retry), r.response);
}

async fn assert_refused(h: &mut WorkerHarness, r: &Redeemed, code: &str) {
    let reuse = h.post_json("/api/node/join", vec![], r.payload.clone()).await;
    assert_eq!(reuse.status, 401);
    assert_eq!(json_body(&reuse)["error"], code);
}

#[tokio::test]
async fn audit_06_retry_inside_window_is_identical_across_maintenance() {
    let mut h = WorkerHarness::adv_none();
    let r = mint_and_redeem(&mut h).await;

    h.clock.advance(20_000);
    assert_replays(&mut h, &r).await;
    plan(&h);
    assert_replays(&mut h, &r).await;
    h.run_alarm(UID).await;
    assert_replays(&mut h, &r).await;

    // The last instant of the window still belongs to the retry.
    h.clock.set(r.claimed_at + JOIN_IDEMPOTENCY_MS);
    plan(&h);
    assert_replays(&mut h, &r).await;
}

#[tokio::test]
async fn audit_06_tick_after_window_clears_credential_and_reuse_is_refused() {
    let mut h = WorkerHarness::adv_none();
    let r = mint_and_redeem(&mut h).await;
    assert!(row_text(&h, &r.token_hash).contains(&r.credential));

    h.clock.set(r.claimed_at + JOIN_IDEMPOTENCY_MS + 1);
    plan(&h);
    assert_eq!(stored_response(&h, &r.token_hash), None);
    assert!(!row_text(&h, &r.token_hash).contains(&r.credential));
    assert_eq!(row_count(&h, &r.token_hash), 1, "the claimed row must outlive its response");
    assert_refused(&mut h, &r, "ticket_already_used").await;

    // Once the ticket itself has expired, maintenance drops the row and reuse stays refused.
    h.clock.set(r.claimed_at + JOIN_TICKET_TTL_MS);
    plan(&h);
    assert_eq!(row_count(&h, &r.token_hash), 0);
    assert_refused(&mut h, &r, "invalid_ticket").await;
}

#[tokio::test]
async fn audit_06_native_tick_after_window_clears_credential() {
    let mut h = WorkerHarness::adv_none();
    let r = mint_and_redeem(&mut h).await;

    h.clock.set(r.claimed_at + JOIN_IDEMPOTENCY_MS + 1);
    h.run_alarm(UID).await;
    assert_eq!(stored_response(&h, &r.token_hash), None);
    assert_refused(&mut h, &r, "ticket_already_used").await;
}

#[tokio::test]
async fn audit_06_window_open_past_ticket_expiry_still_replays() {
    let mut h = WorkerHarness::adv_none();
    let ticket = mint_ticket(&mut h).await;
    h.clock.advance(JOIN_TICKET_TTL_MS - 1_000);
    let r = redeem(&mut h, &ticket).await;

    // Expired ticket, open window: neither the row nor its response may go yet.
    h.clock.advance(30_000);
    plan(&h);
    assert_replays(&mut h, &r).await;
    h.clock.set(r.claimed_at + JOIN_IDEMPOTENCY_MS);
    plan(&h);
    assert_replays(&mut h, &r).await;

    h.clock.advance(1);
    plan(&h);
    assert_eq!(row_count(&h, &r.token_hash), 0);
}

#[tokio::test]
async fn audit_06_rows_from_earlier_builds_are_cleaned() {
    let h = WorkerHarness::adv_none();
    let now = h.clock.now_ms();
    let credential = format!("{NODE_TOKEN_PREFIX}{}", "x".repeat(43));
    let response = json!({ "nodeId": "old-node", "name": "old", "credential": credential }).to_string();
    let day_ms = 86_400_000;
    for (hash, expires_at, claimed_at) in [
        ("old-expired", now - 30 * day_ms, now - 30 * day_ms - 1_000),
        ("old-unexpired", now + day_ms, now - day_ms),
    ] {
        h.exec(
            "INSERT INTO join_tickets (token_hash, expires_at, created_at, claimed_node_spki_hash, claimed_response_json, claimed_at)
             VALUES (?1, ?2, ?3, 'spki', ?4, ?3)",
            &[SqlVal::Text(hash.to_owned()), SqlVal::Int(expires_at), SqlVal::Int(claimed_at), SqlVal::Text(response.clone())],
        );
    }
    // Unclaimed tickets: only the expired one goes.
    for (hash, expires_at) in [("unclaimed-expired", now), ("unclaimed-live", now + 1)] {
        h.exec(
            "INSERT INTO join_tickets (token_hash, expires_at, created_at) VALUES (?1, ?2, ?3)",
            &[SqlVal::Text(hash.to_owned()), SqlVal::Int(expires_at), SqlVal::Int(now - 1_000)],
        );
    }

    let after = plan(&h);
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM join_tickets WHERE claimed_response_json IS NOT NULL", &[]), 0);
    assert_eq!(row_count(&h, "old-expired"), 0);
    assert_eq!(row_count(&h, "old-unexpired"), 1);
    assert!(!row_text(&h, "old-unexpired").contains(&credential));
    assert_eq!(row_count(&h, "unclaimed-expired"), 0);
    assert_eq!(row_count(&h, "unclaimed-live"), 1);
    assert_eq!(after.next_alarm_ms, None, "cleaned rows must not keep waking the alarm");
}

#[tokio::test]
async fn audit_06_redemption_schedules_alarm_that_clears_the_response() {
    let mut h = WorkerHarness::adv_none();
    let ticket = mint_ticket(&mut h).await;
    let payload = join_payload(&ticket);
    let token_hash = sha256_hex(ticket.as_bytes());

    let claimed_at = h.clock.now_ms();
    let (resp, effects) = join_with_effects(&h, &payload).await;
    assert_eq!(resp.status, 200);
    let window_end = claimed_at + JOIN_IDEMPOTENCY_MS;
    let alarm = effects.schedule_alarm_ms.expect("redemption must schedule an alarm");
    assert!(alarm > window_end && alarm <= window_end + ALARM_SLACK_MS, "alarm at {alarm}, window ends {window_end}");

    // That single alarm is enough: when it fires, the response goes.
    h.clock.set(alarm);
    plan(&h);
    assert_eq!(row_count(&h, &token_hash), 1);
    assert_eq!(stored_response(&h, &token_hash), None);

    // A refused join stores nothing and therefore schedules nothing.
    let (refused, effects) = join_with_effects(&h, &payload).await;
    assert_eq!(refused.status, 401);
    assert_eq!(effects.schedule_alarm_ms, None);
}

#[tokio::test]
async fn audit_06_next_alarm_accounts_for_open_window() {
    let mut h = WorkerHarness::adv_none();
    let first = mint_and_redeem(&mut h).await;
    h.clock.advance(10_000);
    let second = mint_and_redeem(&mut h).await;

    // An earlier, unrelated alarm fires inside both windows: the oldest window decides the next one.
    h.clock.advance(5_000);
    let first_end = first.claimed_at + JOIN_IDEMPOTENCY_MS;
    let in_slack = |at: i64, end: i64| at > end && at <= end + ALARM_SLACK_MS;
    let next = plan(&h).next_alarm_ms.expect("open window must keep an alarm");
    assert!(in_slack(next, first_end), "next {next}, first window ends {first_end}");
    let report = run_alarm_tick(
        &h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, UID,
    )
    .await
    .unwrap();
    let next_native = report.next_alarm_ms.expect("open window must keep an alarm");
    assert!(in_slack(next_native, first_end), "next {next_native}, first window ends {first_end}");

    // Following the planned alarms clears each response in turn and then stops.
    h.clock.set(next);
    let next = plan(&h).next_alarm_ms.expect("second window is still open");
    assert_eq!(stored_response(&h, &first.token_hash), None);
    assert!(stored_response(&h, &second.token_hash).is_some());
    assert!(in_slack(next, second.claimed_at + JOIN_IDEMPOTENCY_MS));
    h.clock.set(next);
    assert_eq!(plan(&h).next_alarm_ms, None);
    assert_eq!(stored_response(&h, &second.token_hash), None);
}
