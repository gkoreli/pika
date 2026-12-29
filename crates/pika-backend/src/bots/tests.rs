use pika_core::util::hmac_sha256;
use serde::Deserialize;
use serde_json::json;

use super::{
    MAX_BOT_SOUL_BYTES, PatchField, bot_budget_period_key, matches_webhook_event_filter,
    normalize_bot_slug, truncate_utf8, valid_bot_slug, validate_automation_trigger_kind,
    validate_bot_event_filter, validate_budget_period, validate_conversation_mode,
    validate_default_model_opt, validate_default_thinking_opt, validate_overlap_policy,
    validate_preset, validate_soul_md_bytes, verify_webhook_signature,
};

fn sign_hex(secret: &str, body: &[u8]) -> String {
    format!("sha256={}", hex::encode(hmac_sha256(secret.as_bytes(), body)))
}

#[test]
fn hmac_sha256_github_and_generic_verification() {
    let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let body = br#"{"action":"opened","repository":{"full_name":"minhuw/pika"}}"#;
    let good_sig = sign_hex(secret, body);
    let upper_sig = format!(
        "sha256={}",
        good_sig.strip_prefix("sha256=").unwrap().to_uppercase()
    );

    // GitHub strictly requires X-Hub-Signature-256
    assert!(verify_webhook_signature("github", secret, body, Some(&good_sig), None));
    assert!(verify_webhook_signature("github", secret, body, Some(&upper_sig), None));
    assert!(!verify_webhook_signature("github", secret, body, None, Some(&good_sig)));
    assert!(!verify_webhook_signature("github", secret, body, None, None));

    // Generic accepts either X-Pika-Signature-256 or X-Hub-Signature-256
    assert!(verify_webhook_signature("generic", secret, body, None, Some(&good_sig)));
    assert!(verify_webhook_signature("generic", secret, body, Some(&good_sig), None));
    assert!(!verify_webhook_signature("generic", secret, body, None, None));

    // Tampered body, wrong secret, missing prefix, or wrong length fail cleanly
    assert!(!verify_webhook_signature("github", secret, b"{}", Some(&good_sig), None));
    assert!(!verify_webhook_signature("github", "wrong-secret", body, Some(&good_sig), None));
    assert!(!verify_webhook_signature(
        "github",
        secret,
        body,
        Some(good_sig.strip_prefix("sha256=").unwrap()),
        None
    ));
    assert!(!verify_webhook_signature("github", secret, body, Some("sha256=deadbeef"), None));
    let mut bad = good_sig.clone();
    bad.pop();
    bad.push(if good_sig.ends_with('0') { '1' } else { '0' });
    assert!(!verify_webhook_signature("github", secret, body, Some(&bad), None));
}

#[test]
fn webhook_event_filter_matches_events_actions_and_repos() {
    let payload = json!({
        "action": "opened",
        "repository": { "full_name": "minhuw/pika" }
    });

    assert!(matches_webhook_event_filter("{}", "pull_request", &payload));
    assert!(matches_webhook_event_filter(
        r#"{"events":["pull_request","issues"],"actions":["opened"],"repos":["minhuw/pika"]}"#,
        "pull_request",
        &payload
    ));
    // Case-insensitive matching
    assert!(matches_webhook_event_filter(
        r#"{"events":["PULL_REQUEST"],"actions":["OPENED"],"repos":["MinhuW/Pika"]}"#,
        "pull_request",
        &payload
    ));
    // Non-matching event, action, or repo rejected
    assert!(!matches_webhook_event_filter(
        r#"{"events":["push"]}"#,
        "pull_request",
        &payload
    ));
    assert!(!matches_webhook_event_filter(
        r#"{"actions":["closed"]}"#,
        "pull_request",
        &payload
    ));
    assert!(!matches_webhook_event_filter(
        r#"{"repos":["other/repo"]}"#,
        "pull_request",
        &payload
    ));
    // Empty filter arrays allow everything
    assert!(matches_webhook_event_filter(
        r#"{"events":[],"actions":[],"repos":[]}"#,
        "ping",
        &json!({})
    ));
}

#[test]
fn bot_slug_validation_reserves_all_and_everyone() {
    assert!(valid_bot_slug("repo-gardener"));
    assert!(valid_bot_slug("bot_1"));
    assert!(!valid_bot_slug(""));
    assert!(!valid_bot_slug("-leading"));
    assert!(!valid_bot_slug("UpperCase"));
    assert!(!valid_bot_slug("has space"));
    assert!(!valid_bot_slug("all"));
    assert!(!valid_bot_slug("everyone"));

    assert_eq!(normalize_bot_slug("Repo Gardener!"), "repo-gardener");
    assert_eq!(normalize_bot_slug("all"), "bot");
    assert_eq!(normalize_bot_slug("Everyone"), "bot");
    assert_eq!(normalize_bot_slug("   !!!   "), "bot");
}

#[test]
fn soul_md_cap_is_8192_utf8_bytes() {
    let at_cap = "a".repeat(MAX_BOT_SOUL_BYTES);
    assert!(validate_soul_md_bytes(&at_cap).is_ok());

    let over_cap = "a".repeat(MAX_BOT_SOUL_BYTES + 1);
    let err = validate_soul_md_bytes(&over_cap).unwrap_err();
    assert_eq!(err.status, 400);
    assert_eq!(err.code, "soul_too_large");

    // Multi-byte UTF-8 boundary check: 2731 * 3 = 8193 bytes > 8192
    let utf8_over = "你".repeat(2731);
    assert_eq!(utf8_over.len(), 8193);
    assert_eq!(validate_soul_md_bytes(&utf8_over).unwrap_err().code, "soul_too_large");
}

#[test]
fn patch_field_distinguishes_absent_null_and_value() {
    #[derive(Deserialize)]
    struct Sample {
        #[serde(default)]
        model: PatchField<String>,
    }

    let absent: Sample = serde_json::from_str("{}").unwrap();
    assert_eq!(absent.model, PatchField::Absent);

    let null_val: Sample = serde_json::from_str(r#"{"model":null}"#).unwrap();
    assert_eq!(null_val.model, PatchField::Null);

    let set_val: Sample = serde_json::from_str(r#"{"model":"gpt-5"}"#).unwrap();
    assert_eq!(set_val.model, PatchField::Value("gpt-5".to_owned()));
}

#[test]
fn bot_v2_validators_match_rfc014_and_rfc016_contract() {
    assert_eq!(validate_preset("reader").unwrap(), "reader");
    assert_eq!(validate_preset("proposer").unwrap(), "proposer");
    assert_eq!(validate_preset("operator").unwrap(), "operator");
    assert_eq!(validate_preset("admin").unwrap_err().code, "invalid_preset");

    for tk in ["cron", "interval", "once", "look_around"] {
        assert_eq!(validate_automation_trigger_kind(tk).unwrap(), tk);
    }
    assert!(validate_automation_trigger_kind("webhook").is_err());

    assert_eq!(validate_conversation_mode("persistent").unwrap(), "persistent");
    assert_eq!(validate_conversation_mode("fresh").unwrap(), "fresh");
    assert!(validate_conversation_mode("ephemeral").is_err());

    assert_eq!(validate_overlap_policy("skip").unwrap(), "skip");
    assert_eq!(validate_overlap_policy("queue_one").unwrap(), "queue_one");
    assert!(validate_overlap_policy("parallel").is_err());

    assert_eq!(validate_budget_period("daily").unwrap(), "daily");
    assert_eq!(validate_budget_period("monthly").unwrap(), "monthly");
    assert!(validate_budget_period("weekly").is_err());

    assert_eq!(
        bot_budget_period_key("daily", 1_765_195_200_000),
        "2025-12-08"
    );
    assert_eq!(
        bot_budget_period_key("monthly", 1_765_195_200_000),
        "2025-12"
    );

    // defaultModel & defaultThinking
    assert_eq!(
        validate_default_model_opt(Some("anthropic/claude-sonnet-4-5".to_owned())).unwrap(),
        Some("anthropic/claude-sonnet-4-5".to_owned())
    );
    assert_eq!(
        validate_default_model_opt(Some("claude-sonnet-4-5".to_owned())).unwrap(),
        Some("claude-sonnet-4-5".to_owned())
    );
    assert!(validate_default_model_opt(Some("bad model with space".to_owned())).is_err());
    assert!(validate_default_model_opt(Some("a/../b".to_owned())).is_err());
    assert!(validate_default_model_opt(Some("-flag".to_owned())).is_err());

    assert_eq!(
        validate_default_thinking_opt(Some("high".to_owned())).unwrap(),
        Some("high".to_owned())
    );
    assert!(validate_default_thinking_opt(Some("turbo".to_owned())).is_err());

    assert!(validate_bot_event_filter(&json!({ "events": ["push"], "repos": ["org/repo"] })).is_ok());
    assert!(validate_bot_event_filter(&json!({ "events": [123] })).is_err());

    assert_eq!(truncate_utf8("你好世界", 7), "你好");
}
