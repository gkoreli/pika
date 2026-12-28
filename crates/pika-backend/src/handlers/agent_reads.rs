//! Shared owner-only endpoint. No transcript or project names leave the node.
use pika_core::catalog::{advance_agent_read, agent_reads_since};
use pika_core::traits::Meta;
use serde::Deserialize;
use serde_json::json;

use super::http::{HttpRequest, HttpResponse, or_ret, parse_json_body_no_store};

#[derive(Deserialize)]
struct Sync {
    uid: String,
    after: i64,
    reads: Vec<Read>,
}

#[derive(Deserialize)]
struct Read {
    node: String,
    agent: String,
    through: i64,
}

const PAGE: usize = 128;
const MAX_SAFE: i64 = (1 << 53) - 1;

fn valid_id(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

pub(super) fn sync(meta: &impl Meta, uid: &str, req: &HttpRequest) -> HttpResponse {
    let batch: Sync = or_ret!(parse_json_body_no_store(req));
    if batch.uid != uid
        || !(0..=MAX_SAFE).contains(&batch.after)
        || batch.reads.len() > 64
        || batch.reads.iter().any(|r| {
            !valid_id(&r.node) || !valid_id(&r.agent) || !(1..=MAX_SAFE).contains(&r.through)
        })
    {
        return HttpResponse::err(400, "invalid_agent_reads").with_no_store();
    }
    if !batch.reads.is_empty()
        && meta
            .tx(|tx| {
                for row in &batch.reads {
                    advance_agent_read(tx, &row.node, &row.agent, row.through)?;
                }
                Ok(())
            })
            .is_err()
    {
        return HttpResponse::err(500, "internal_error").with_no_store();
    }
    match meta.read(|r| agent_reads_since(r, batch.after, (PAGE + 1) as i64)) {
        Ok(mut items) => {
            let more = items.len() > PAGE;
            items.truncate(PAGE);
            HttpResponse::json(200, &json!({"items": items, "more": more})).with_no_store()
        }
        Err(_) => HttpResponse::err(500, "internal_error").with_no_store(),
    }
}
