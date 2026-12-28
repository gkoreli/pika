//! "Same id twice, one effect" tests for Relay rooms and direct messages (HTTP and WebSocket).

mod common;

use common::{WorkerHarness, body_str, json_body};
use pika_core::traits::{Meta, MetaReadExt, SqlVal};
use serde_json::{Value, json};

const SENDER: &str = "sess-sender";
const TARGET: &str = "sess-target";
const OTHER_TARGET: &str = "sess-other";
const ROOM: &str = "eng";
const OTHER_ROOM: &str = "ops";

async fn connect_session(h: &mut WorkerHarness, node_id: &str, session_id: &str) -> String {
    let (_, token) = h.create_node(node_id, true, None).await;
    let cid = h.connect_relay_v2(&token).await;
    let frames = h.send_ws(
        &cid,
        json!({
            "type": "session.upsert",
            "sessions": [{ "sessionId": session_id, "cwd": "/work", "name": session_id }]
        }),
    );
    assert!(frames.iter().any(|f| f["type"] == "session.upsert.ok"));
    cid
}

async fn setup_relay() -> (WorkerHarness, String, String, String) {
    let mut h = WorkerHarness::rfc008();
    let sender_cid = connect_session(&mut h, "node-a", SENDER).await;
    let target_cid = connect_session(&mut h, "node-b", TARGET).await;
    let other_cid = connect_session(&mut h, "node-c", OTHER_TARGET).await;
    for room in [ROOM, OTHER_ROOM] {
        let resp = h
            .post_json(
                "/api/v1/relay/rooms",
                vec![],
                json!({ "name": room, "members": [SENDER, TARGET] }),
            )
            .await;
        assert_eq!(resp.status, 200, "{}", body_str(&resp));
    }
    let _ = h.ws.take_inbox(&sender_cid);
    let _ = h.ws.take_inbox(&target_cid);
    let _ = h.ws.take_inbox(&other_cid);
    (h, sender_cid, target_cid, other_cid)
}

fn count_rows(h: &WorkerHarness, sql: &str) -> i64 {
    h.meta
        .read(|r| Ok(r.query_scalar::<i64>(sql, &[])?.unwrap_or(0)))
        .expect("count query")
}

#[tokio::test]
async fn room_http_same_id_twice_acts_once_and_rejects_cross_room_collision() {
    let (mut h, _sender_cid, target_cid, _other_cid) = setup_relay().await;

    let body = json!({
        "id": "entry-room-001",
        "room": ROOM,
        "text": "hello @sess-target",
        "mentions": [TARGET]
    });
    let first = h.post_json("/api/v1/relay/messages", vec![], body.clone()).await;
    assert_eq!(first.status, 200, "{}", body_str(&first));
    let first_json = json_body(&first);
    assert_eq!(first_json["id"], "entry-room-001");
    assert_eq!(first_json["status"], "delivered");
    assert_eq!(first_json["room"], ROOM);
    assert_eq!(first_json["notified"].as_array().unwrap().len(), 1);

    let pushed_first: Vec<Value> = h
        .ws
        .take_inbox_json(&target_cid)
        .into_iter()
        .filter(|f| f["type"] == "message")
        .collect();
    assert_eq!(pushed_first.len(), 1);

    // Repeat with the same id in the same room: returns stored answer, no duplicate row, no second WS push.
    let second = h.post_json("/api/v1/relay/messages", vec![], body).await;
    assert_eq!(second.status, 200, "{}", body_str(&second));
    let second_json = json_body(&second);
    assert_eq!(second_json["id"], "entry-room-001");
    assert_eq!(second_json["status"], "delivered");
    assert_eq!(second_json["room"], ROOM);
    assert_eq!(second_json["notified"], first_json["notified"]);

    let pushed_second: Vec<Value> = h
        .ws
        .take_inbox_json(&target_cid)
        .into_iter()
        .filter(|f| f["type"] == "message")
        .collect();
    assert!(pushed_second.is_empty(), "duplicate send must not push again");
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_events WHERE id = 'entry-room-001'"),
        1
    );
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_room_messages WHERE room = 'eng'"),
        1
    );

    // Same id sent to a DIFFERENT room must be rejected with 409 without leaking the original room's event.
    let cross_room = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "entry-room-001", "room": OTHER_ROOM, "text": "probe" }),
        )
        .await;
    assert_eq!(cross_room.status, 409, "{}", body_str(&cross_room));
    let err_json = json_body(&cross_room);
    assert_eq!(err_json["error"], "id_conflict");
    assert!(err_json.get("room").is_none());
    assert!(err_json.get("notified").is_none());
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_room_messages WHERE room = 'ops'"),
        0
    );

    // Same id sent as a DM (cross-kind collision) must also be rejected with 409.
    let cross_kind = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "entry-room-001", "to": TARGET, "text": "probe dm" }),
        )
        .await;
    assert_eq!(cross_kind.status, 409, "{}", body_str(&cross_kind));
    assert_eq!(json_body(&cross_kind)["error"], "id_conflict");
}

#[tokio::test]
async fn direct_http_same_id_twice_acts_once_across_online_ack_offline_and_cross_target() {
    let (mut h, _sender_cid, target_cid, other_cid) = setup_relay().await;

    // 1. Online target: comment batch announcement with client id
    let first = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "bat_01JQBATCH01", "to": TARGET, "text": "Comments on Doc v1" }),
        )
        .await;
    assert_eq!(first.status, 200, "{}", body_str(&first));
    let first_json = json_body(&first);
    assert_eq!(first_json["id"], "bat_01JQBATCH01");
    assert_eq!(first_json["status"], "delivered");
    assert_eq!(first_json["to"]["sessionId"], TARGET);

    let pushed: Vec<Value> = h
        .ws
        .take_inbox_json(&target_cid)
        .into_iter()
        .filter(|f| f["type"] == "message")
        .collect();
    assert_eq!(pushed.len(), 1);
    assert_eq!(pushed[0]["messageId"], "bat_01JQBATCH01");

    // 2. Retry before ACK (even if document title changed in text): returns stored answer, no second push!
    let retry_before_ack = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "bat_01JQBATCH01", "to": TARGET, "text": "Comments on Doc v2 (renamed)" }),
        )
        .await;
    assert_eq!(retry_before_ack.status, 200, "{}", body_str(&retry_before_ack));
    assert_eq!(json_body(&retry_before_ack)["id"], "bat_01JQBATCH01");
    assert_eq!(json_body(&retry_before_ack)["status"], "delivered");
    assert!(
        h.ws
            .take_inbox_json(&target_cid)
            .into_iter()
            .filter(|f| f["type"] == "message")
            .collect::<Vec<_>>()
            .is_empty()
    );
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_events WHERE id = 'bat_01JQBATCH01'"),
        1
    );
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_mailbox WHERE id = 'bat_01JQBATCH01'"),
        1
    );

    // 3. Target ACKs, then another retry still succeeds with status "delivered" and zero new rows.
    let _ = h.send_ws(
        &target_cid,
        json!({ "type": "ack", "sessionId": TARGET, "messageId": "bat_01JQBATCH01" }),
    );
    let retry_after_ack = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "bat_01JQBATCH01", "to": TARGET, "text": "Comments on Doc v2" }),
        )
        .await;
    assert_eq!(retry_after_ack.status, 200, "{}", body_str(&retry_after_ack));
    assert_eq!(json_body(&retry_after_ack)["status"], "delivered");
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_mailbox WHERE id = 'bat_01JQBATCH01'"),
        0
    );

    // 4. Same id sent to a DIFFERENT target session is rejected with 409 without leaking TARGET's data.
    let cross_target = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "bat_01JQBATCH01", "to": OTHER_TARGET, "text": "probe" }),
        )
        .await;
    assert_eq!(cross_target.status, 409, "{}", body_str(&cross_target));
    let cross_json = json_body(&cross_target);
    assert_eq!(cross_json["error"], "id_conflict");
    assert!(cross_json.get("to").is_none());
    assert!(
        h.ws
            .take_inbox_json(&other_cid)
            .into_iter()
            .filter(|f| f["type"] == "message")
            .collect::<Vec<_>>()
            .is_empty()
    );

    // 5. Offline target: queued on first send, retry stays queued with 1 row.
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE relay_presence SET conn_id = NULL WHERE session_id = ?1",
                &[SqlVal::Text(OTHER_TARGET.to_owned())],
            )?;
            Ok(())
        })
        .expect("mark offline");
    let off1 = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "dm-offline-1", "to": OTHER_TARGET, "text": "queued msg" }),
        )
        .await;
    assert_eq!(off1.status, 200, "{}", body_str(&off1));
    assert_eq!(json_body(&off1)["status"], "queued");
    let off2 = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "dm-offline-1", "to": OTHER_TARGET, "text": "queued msg" }),
        )
        .await;
    assert_eq!(off2.status, 200, "{}", body_str(&off2));
    assert_eq!(json_body(&off2)["status"], "queued");
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_events WHERE id = 'dm-offline-1'"),
        1
    );
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_mailbox WHERE id = 'dm-offline-1'"),
        1
    );
}

#[tokio::test]
async fn ws_and_http_reject_cross_sender_collision_invalid_ids_and_preserve_legacy() {
    let (mut h, sender_cid, target_cid, _other_cid) = setup_relay().await;

    // 1. WS session sends to room with client id
    let sent1 = h
        .send_ws(
            &sender_cid,
            json!({
                "type": "send",
                "clientId": "c1",
                "id": "ws-room-id-1",
                "fromSessionId": SENDER,
                "room": ROOM,
                "text": "from agent"
            }),
        )
        .into_iter()
        .find(|f| f["type"] == "sent")
        .expect("sent frame");
    assert_eq!(sent1["status"], "delivered");
    assert_eq!(sent1["id"], "ws-room-id-1");

    // 2. Same WS sender retries same room & id -> idempotent success, still 1 room message
    let sent2 = h
        .send_ws(
            &sender_cid,
            json!({
                "type": "send",
                "clientId": "c2",
                "id": "ws-room-id-1",
                "fromSessionId": SENDER,
                "room": ROOM,
                "text": "from agent"
            }),
        )
        .into_iter()
        .find(|f| f["type"] == "sent")
        .expect("sent frame");
    assert_eq!(sent2["status"], "delivered");
    assert_eq!(sent2["id"], "ws-room-id-1");
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_room_messages WHERE room = 'eng'"),
        1
    );

    // 3. DIFFERENT sender (HTTP web) reusing the agent's id in the SAME room -> 409 id_conflict!
    let web_collide = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "ws-room-id-1", "room": ROOM, "text": "spoof" }),
        )
        .await;
    assert_eq!(web_collide.status, 409, "{}", body_str(&web_collide));
    assert_eq!(json_body(&web_collide)["error"], "id_conflict");

    // 4. DIFFERENT WS session (TARGET) reusing SENDER's id in the SAME room -> rejected id_conflict!
    let other_ws_collide = h
        .send_ws(
            &target_cid,
            json!({
                "type": "send",
                "clientId": "c3",
                "id": "ws-room-id-1",
                "fromSessionId": TARGET,
                "room": ROOM,
                "text": "spoof"
            }),
        )
        .into_iter()
        .find(|f| f["type"] == "sent")
        .expect("sent frame");
    assert_eq!(other_ws_collide["status"], "rejected");
    assert_eq!(other_ws_collide["reason"], "id_conflict");

    // 5. Invalid IDs rejected cleanly with 400 invalid_id (HTTP) and rejected invalid_id (WS)
    for bad in ["", "has space", "bad\nid", "café", &"x".repeat(65)] {
        let resp = h
            .post_json(
                "/api/v1/relay/messages",
                vec![],
                json!({ "id": bad, "room": ROOM, "text": "hi" }),
            )
            .await;
        assert_eq!(resp.status, 400, "bad id {bad:?}: {}", body_str(&resp));
        assert_eq!(json_body(&resp)["error"], "invalid_id");
    }
    let bad_ws = h
        .send_ws(
            &sender_cid,
            json!({
                "type": "send",
                "clientId": "c-bad",
                "id": "has space",
                "fromSessionId": SENDER,
                "room": ROOM,
                "text": "hi"
            }),
        )
        .into_iter()
        .find(|f| f["type"] == "sent")
        .expect("sent frame");
    assert_eq!(bad_ws["status"], "rejected");
    assert_eq!(bad_ws["reason"], "invalid_id");

    // 6. Legacy client omitting id still gets distinct server-generated IDs
    let leg1 = json_body(
        &h.post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": ROOM, "text": "legacy" }),
        )
        .await,
    );
    let leg2 = json_body(
        &h.post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": ROOM, "text": "legacy" }),
        )
        .await,
    );
    assert_ne!(leg1["id"], leg2["id"]);
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_room_messages WHERE room = 'eng'"),
        3
    );
}

#[tokio::test]
async fn room_idempotency_survives_relay_events_trim_via_room_messages() {
    let (mut h, _sender_cid, _target_cid, _other_cid) = setup_relay().await;
    let first = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "room-kept-1", "room": ROOM, "text": "first" }),
        )
        .await;
    assert_eq!(first.status, 200, "{}", body_str(&first));

    // Simulate `relay_events` rotation pruning `room-kept-1` while `relay_room_messages` still holds it.
    h.meta
        .tx(|tx| {
            tx.execute(
                "DELETE FROM relay_events WHERE id = ?1",
                &[SqlVal::Text("room-kept-1".to_owned())],
            )?;
            Ok(())
        })
        .expect("trim relay_events");

    let retry = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "room-kept-1", "room": ROOM, "text": "first" }),
        )
        .await;
    assert_eq!(retry.status, 200, "{}", body_str(&retry));
    assert_eq!(json_body(&retry)["id"], "room-kept-1");
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_room_messages WHERE room = 'eng'"),
        1
    );

    // After relay_events rotates past 500, cross-room collision must STILL return 409 id_conflict.
    let room_to_room = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "room-kept-1", "room": OTHER_ROOM, "text": "collide other room" }),
        )
        .await;
    assert_eq!(room_to_room.status, 409, "{}", body_str(&room_to_room));
    assert_eq!(json_body(&room_to_room)["error"], "id_conflict");
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_room_messages WHERE room = 'ops'"),
        0
    );

    // After relay_events rotates past 500, room->DM collision must STILL return 409 id_conflict.
    let room_to_dm = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "room-kept-1", "to": TARGET, "text": "collide dm" }),
        )
        .await;
    assert_eq!(room_to_dm.status, 409, "{}", body_str(&room_to_dm));
    assert_eq!(json_body(&room_to_dm)["error"], "id_conflict");

    // Mailbox->room collision (even if the mailbox id is not present in relay_events): 409 id_conflict.
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO relay_mailbox (id, session_id, from_json, to_json, room, mentions_json, text, urgent, reply_to, hops, sent_at) \
                 VALUES (?1, ?2, '{\"kind\":\"web\"}', '{\"sessionId\":\"sess-target\"}', 'eng', '[]', 'hi', 0, NULL, 0, 1000)",
                &[SqlVal::Text("mailbox-only-id".to_owned()), SqlVal::Text(TARGET.to_owned())],
            )?;
            Ok(())
        })
        .expect("seed mailbox");
    let mailbox_to_room = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "id": "mailbox-only-id", "room": OTHER_ROOM, "text": "collide mailbox" }),
        )
        .await;
    assert_eq!(mailbox_to_room.status, 409, "{}", body_str(&mailbox_to_room));
    assert_eq!(json_body(&mailbox_to_room)["error"], "id_conflict");
    assert_eq!(
        count_rows(&h, "SELECT COUNT(*) FROM relay_room_messages WHERE room = 'ops'"),
        0
    );
}
