//! Private nested tool calls (`nestedCalls`) are recognised whatever the size of the record: the
//! result text stays out of search and the outer call's arguments are omitted on public and agent
//! reads.

mod common;

use std::collections::BTreeSet;

use serde_json::{Value, json};

use common::{CoreHarness, assistant_line, empty_prices, hdr_line, user_line};
use pika_core::EngineConfig;
use pika_core::fold::{
    ARENA_CALLS_TYPE, ExtractedLine, LineFactPayload, MEMORY_CALLS_TYPE, SessionLineFact,
    extract_line,
};
use pika_core::mem_cap::{CapAlloc, assert_mem_cap_sync};
use pika_core::pdx::PdxStreamKind;
use pika_core::read_pin::{
    ReadPin, ReadScope, acquire_read_pin, read_pinned_lines, redact_entries_batch_private,
    redact_raw_line_private,
};
use pika_core::redact::truncate_tool_call_id;
use pika_core::traits::{Clock, Meta};

#[global_allocator]
static ALLOC: CapAlloc = CapAlloc::new();

const TS0: &str = "2024-01-01T00:00:00Z";
const TS1: &str = "2024-01-01T00:00:01Z";
const TS2: &str = "2024-01-01T00:00:02Z";
const TS3: &str = "2024-01-01T00:00:03Z";

const KEY: &str = "session:s-nested";
const OUTER_ID: &str = "call-outer";
const ARGS_MARKER: &str = "outerargsmarker";
const RESULT_MARKER: &str = "resulttextmarker";
/// The assistant entry holding the outer call, and the entry holding its result.
const CALL_SEQ: u32 = 2;
const RESULT_SEQ: u32 = 3;

const OLD_DOM_LIMIT: usize = 256 * 1024;
/// More calls than the 64 whose ids are collected, together larger than `OLD_DOM_LIMIT`.
const FILLER_CALLS: usize = 80;

#[derive(Clone, Copy, Debug)]
enum Place {
    Details,
    Message,
}

const PLACES: [Place; 2] = [Place::Details, Place::Message];

fn filler_calls() -> Vec<Value> {
    (0..FILLER_CALLS)
        .map(|i| {
            json!({
                "id": format!("filler-{i}"), "name": "bash", "status": "ok", "durationMs": 1,
                "arguments": {"command": "x".repeat(4 * 1024)}
            })
        })
        .collect()
}

fn private_call(name: &str) -> Value {
    json!({"id": "nested-private", "name": name, "status": "ok", "arguments": {"q": "x"}})
}

/// A `nestedCalls` value over `OLD_DOM_LIMIT` with `private` inserted before or after the fillers.
fn large_nested(private: &[&str], first: bool) -> Value {
    let mut calls = filler_calls();
    let at = if first { 0 } else { calls.len() };
    calls.splice(at..at, private.iter().map(|name| private_call(name)));
    let nested = json!({ "calls": calls });
    assert!(nested.to_string().len() > OLD_DOM_LIMIT);
    nested
}

fn result_line(place: Place, nested: Option<&Value>) -> String {
    let mut message = json!({
        "role": "toolResult", "toolCallId": OUTER_ID, "toolName": "codemode", "isError": false,
        "content": [{"type": "text", "text": format!("{RESULT_MARKER} done")}]
    });
    if let Some(nested) = nested {
        match place {
            Place::Details => message["details"] = json!({ "nestedCalls": nested }),
            Place::Message => message["nestedCalls"] = nested.clone(),
        }
    }
    json!({"type": "message", "id": "tr1", "parentId": "a1", "timestamp": TS3, "message": message})
        .to_string()
}

fn extract(line: &str) -> ExtractedLine {
    extract_line(PdxStreamKind::Session, 0, 0, line, &EngineConfig::default())
}

fn nested_call_ids(ext: &ExtractedLine) -> &[String] {
    match &ext.facts.payload {
        LineFactPayload::Session(SessionLineFact::ToolResult { nested_call_ids, .. }) => {
            nested_call_ids
        }
        other => panic!("expected a tool result fact, got {other:?}"),
    }
}

async fn ingest(result: &str) -> CoreHarness {
    let h = CoreHarness::new();
    let lines = vec![
        hdr_line("s-nested", "/work/proj", None, TS0),
        user_line("u1", "run the script", TS1),
        assistant_line(
            "a1", "gpt-test", "toolUse", "running codemode",
            vec![(OUTER_ID, "codemode", json!({"code": ARGS_MARKER}))], None, TS2,
        ),
        result.to_owned(),
    ];
    h.ingest_session(&empty_prices(), KEY, 0, lines, None).await;
    h
}

fn docs_containing(h: &CoreHarness, marker: &str) -> i64 {
    h.meta.query_i64(
        "SELECT COUNT(*) FROM search_hot WHERE text LIKE ?1",
        pika_core::sql_params!(format!("%{marker}%")),
    )
}

/// The outer call's arguments and the result text as `scope` is served them, from both the entries
/// page and the raw line.
async fn served(h: &CoreHarness, pin: &ReadPin, scope: ReadScope) -> (Value, String) {
    let lines = read_pinned_lines(
        pin, &h.meta, &h.objs, &h.codec, &h.clock, 0, pin.snapshot_end_off, None,
    )
    .await
    .unwrap();
    let batch: Vec<(u32, u64, &[u8], Option<&str>)> =
        lines.iter().map(|l| (l.seq, l.offset, l.bytes.as_slice(), None)).collect();
    let entries =
        redact_entries_batch_private(&batch, scope, &pin.memory_calls, &pin.arena_calls, None)
            .unwrap();
    let block = |entry: &Value| {
        entry["message"]["content"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["type"] == "toolCall")
            .unwrap()["arguments"]
            .clone()
    };
    let arguments = block(&entries[CALL_SEQ as usize].raw);

    let raw_call = std::str::from_utf8(&lines[CALL_SEQ as usize].bytes).unwrap();
    let raw = redact_raw_line_private(raw_call, &pin.memory_calls, &pin.arena_calls).unwrap();
    assert_eq!(block(&serde_json::from_str(&raw).unwrap()), arguments, "{scope:?} raw line");

    let text = entries[RESULT_SEQ as usize].raw["message"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_owned();
    (arguments, text)
}

/// Asserts that `result` is private under `label` (`memory` or `foreman-arena`) everywhere.
async fn assert_private(case: &str, result: &str, label: &str) {
    let memory = label == "memory";
    let ext = extract(result);
    let expected_type = if memory { MEMORY_CALLS_TYPE } else { ARENA_CALLS_TYPE };
    assert_eq!(ext.facts.custom_type.as_deref(), Some(expected_type), "{case}: custom type");
    assert!(ext.doc_drafts.is_empty(), "{case}: result text must not be drafted for search");

    let h = ingest(result).await;
    assert_eq!(docs_containing(&h, RESULT_MARKER), 0, "{case}: result text indexed");
    assert_eq!(docs_containing(&h, ARGS_MARKER), 0, "{case}: outer call arguments indexed");
    assert_eq!(docs_containing(&h, "running codemode"), 1, "{case}: assistant prose stays");

    let pin = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.cfg, KEY, ReadScope::Agent, h.clock.now_ms())?))
        .unwrap();
    assert_eq!(pin.memory_calls.contains(OUTER_ID), memory, "{case}: memory call ids");
    if !memory {
        assert!(pin.arena_calls.contains(OUTER_ID), "{case}: arena call ids");
    }
    for scope in [ReadScope::Public, ReadScope::Agent] {
        let (arguments, text) = served(&h, &pin, scope).await;
        assert_eq!(arguments, json!({ "omitted": label }), "{case}: {scope:?} arguments");
        assert!(!text.contains(RESULT_MARKER), "{case}: {scope:?} result text: {text}");
    }
}

async fn assert_searchable(case: &str, result: &str) {
    let ext = extract(result);
    assert_eq!(ext.facts.custom_type, None, "{case}: custom type");

    let h = ingest(result).await;
    assert_eq!(docs_containing(&h, RESULT_MARKER), 1, "{case}: result text must be indexed");
    assert_eq!(docs_containing(&h, ARGS_MARKER), 1, "{case}: outer call must be indexed");

    let pin = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.cfg, KEY, ReadScope::Agent, h.clock.now_ms())?))
        .unwrap();
    assert!(pin.memory_calls.is_empty() && pin.arena_calls.is_empty(), "{case}: private call ids");
    for scope in [ReadScope::Public, ReadScope::Agent] {
        let (arguments, text) = served(&h, &pin, scope).await;
        assert_eq!(arguments, json!({ "code": ARGS_MARKER }), "{case}: {scope:?} arguments");
        assert!(text.contains(RESULT_MARKER), "{case}: {scope:?} result text: {text}");
    }
}

#[tokio::test]
async fn audit_02_large_record_with_memory_call_first_is_private() {
    let nested = large_nested(&["memory_read"], true);
    for place in PLACES {
        assert_private(&format!("{place:?}"), &result_line(place, Some(&nested)), "memory").await;
    }
}

#[tokio::test]
async fn audit_02_large_record_with_memory_call_past_the_id_cap_is_private() {
    let nested = large_nested(&["dream_commit"], false);
    for place in PLACES {
        let line = result_line(place, Some(&nested));
        assert_private(&format!("{place:?}"), &line, "memory").await;
        let ext = extract(&line);
        let ids = nested_call_ids(&ext);
        assert_eq!(ids.len(), 64, "{place:?}: collected ids stay capped");
        assert_eq!((ids[0].as_str(), ids[63].as_str()), ("filler-0", "filler-63"));
    }
}

#[tokio::test]
async fn audit_02_large_record_with_arena_call_is_private() {
    for first in [true, false] {
        let nested = large_nested(&["foreman_arena"], first);
        for place in PLACES {
            let case = format!("{place:?} first={first}");
            assert_private(&case, &result_line(place, Some(&nested)), "foreman-arena").await;
        }
    }
}

#[tokio::test]
async fn audit_02_memory_takes_precedence_over_arena_in_a_large_record() {
    for private in [["foreman_arena", "memory_save"], ["memory_save", "foreman_arena"]] {
        let nested = large_nested(&private, false);
        let line = result_line(Place::Details, Some(&nested));
        assert_private(&format!("{private:?}"), &line, "memory").await;
    }
}

#[tokio::test]
async fn audit_02_escaped_tool_names_are_recognised() {
    for (name, escaped, label) in [
        ("memory_read", r"\u006demory\u005fread", "memory"),
        ("foreman_verdict", r"foreman\u005Fverdict", "foreman-arena"),
    ] {
        for nested in [json!({ "calls": [private_call(name)] }), large_nested(&[name], false)] {
            let plain = result_line(Place::Details, Some(&nested));
            let line = plain.replace(name, escaped);
            assert_ne!(line, plain);
            assert_private(escaped, &line, label).await;
        }
    }
}

#[tokio::test]
async fn audit_02_unscannable_nested_calls_are_private() {
    for nested in [
        json!("calls were not recorded"),
        json!(7),
        json!([private_call("bash")]),
        json!({ "calls": "opaque" }),
        json!({ "calls": { "0": private_call("bash") } }),
        json!({ "calls": [private_call("bash"), "opaque"] }),
        json!({ "calls": [{ "id": "n1", "name": ["bash"] }] }),
    ] {
        for place in PLACES {
            let case = format!("{place:?} {nested}");
            assert_private(&case, &result_line(place, Some(&nested)), "memory").await;
        }
    }
}

#[tokio::test]
async fn audit_02_records_without_private_calls_stay_searchable() {
    let large = large_nested(&[], true);
    let mentions_only = json!({
        "calls": [{ "id": "n1", "name": "bash", "arguments": { "name": "memory_read" } }]
    });
    for nested in [
        None,
        Some(Value::Null),
        Some(json!({})),
        Some(json!({ "calls": null })),
        Some(json!({ "calls": [] })),
        Some(mentions_only),
        Some(large),
    ] {
        for place in PLACES {
            let rendered = nested.as_ref().map(Value::to_string).unwrap_or_default();
            let case = format!("{place:?} {}", &rendered[..rendered.len().min(80)]);
            assert_searchable(&case, &result_line(place, nested.as_ref())).await;
        }
    }
}

/// Every private tool name and the entry marker its nested call gives the result.
const PRIVATE_TOOLS: [(&str, &str); 8] = [
    ("memory_read", MEMORY_CALLS_TYPE),
    ("memory_save", MEMORY_CALLS_TYPE),
    ("memory_forget", MEMORY_CALLS_TYPE),
    ("dream_save", MEMORY_CALLS_TYPE),
    ("dream_forget", MEMORY_CALLS_TYPE),
    ("dream_commit", MEMORY_CALLS_TYPE),
    ("foreman_arena", ARENA_CALLS_TYPE),
    ("foreman_verdict", ARENA_CALLS_TYPE),
];

/// A result line whose `nestedCalls` is the JSON text `nested`, byte for byte.
fn result_line_text(place: Place, nested: &str) -> String {
    const SLOT: &str = "nested-calls-slot";
    let line = result_line(place, Some(&json!(SLOT)));
    let slot = format!("\"{SLOT}\"");
    assert_eq!(line.matches(&slot).count(), 1);
    line.replace(&slot, nested)
}

/// Asserts what one line alone decides: its entry marker and whether its text is drafted for search.
fn assert_extracted(case: &str, line: &str, custom_type: Option<&str>) {
    let ext = extract(line);
    assert_eq!(ext.facts.custom_type.as_deref(), custom_type, "{case}: custom type");
    let drafted = ext.doc_drafts.iter().any(|d| d.scrubbed_text.contains(RESULT_MARKER));
    assert_eq!(drafted, custom_type.is_none(), "{case}: result text drafted for search");
}

#[test]
fn audit_02_every_private_tool_is_recognised_around_the_id_cap() {
    for (name, custom_type) in PRIVATE_TOOLS {
        for at in [0, 62, 63, 64, 65, 299] {
            let mut calls: Vec<Value> = (0..299)
                .map(|i| json!({"id": format!("f{i}"), "name": "bash", "arguments": {}}))
                .collect();
            calls.insert(at, private_call(name));
            let nested = json!({ "calls": calls });
            for place in PLACES {
                let line = result_line(place, Some(&nested));
                assert_extracted(&format!("{name} at {at} {place:?}"), &line, Some(custom_type));
            }
        }
    }
}

#[test]
fn audit_02_classification_does_not_change_at_the_old_size_limit() {
    for (name, custom_type) in
        [("memory_read", Some(MEMORY_CALLS_TYPE)), ("foreman_arena", Some(ARENA_CALLS_TYPE)), ("bash", None)]
    {
        for len in [OLD_DOM_LIMIT - 1, OLD_DOM_LIMIT, OLD_DOM_LIMIT + 1] {
            let nested = |pad: usize| {
                format!(r#"{{"calls":[{{"arguments":"{}","name":"{name}"}}]}}"#, "x".repeat(pad))
            };
            let nested = nested(len - nested(0).len());
            assert_eq!(nested.len(), len);
            for place in PLACES {
                let line = result_line_text(place, &nested);
                assert_extracted(&format!("{name} {len} {place:?}"), &line, custom_type);
            }
        }
    }
}

#[tokio::test]
async fn audit_02_multi_megabyte_records_are_classified() {
    // Past the 2 MiB up to which a line may be parsed into a DOM; one call holds nearly all of it.
    let nested = |name: &str| {
        let argument = "x".repeat(3 * 1024 * 1024);
        json!({ "calls": [
            { "id": "big", "name": "bash", "arguments": { "command": argument } },
            { "id": "last", "name": name }
        ] })
    };
    for place in PLACES {
        let line = |name: &str| result_line(place, Some(&nested(name)));
        assert_private(&format!("{place:?}"), &line("memory_read"), "memory").await;
        assert_private(&format!("{place:?}"), &line("foreman_verdict"), "foreman-arena").await;
        assert_searchable(&format!("{place:?}"), &line("read")).await;
    }
}

#[tokio::test]
async fn audit_02_json_spelling_of_the_record_does_not_matter() {
    let big = "x".repeat(OLD_DOM_LIMIT);
    for (case, nested) in [
        ("name after a large argument", format!(r#"{{"calls":[{{"arguments":"{big}","name":"NAME"}}]}}"#)),
        ("calls after a large field", format!(r#"{{"note":"{big}","calls":[{{"name":"NAME"}}]}}"#)),
        (
            "whitespace",
            format!("{{ \t\"calls\" : [ {{ \"id\" : \"{big}\" , \"name\" : \"NAME\" }} , {{ }} ] }}"),
        ),
        ("escaped keys", format!(r#"{{"c\u0061lls":[{{"id":"{big}","n\u0061me":"NAME"}}]}}"#)),
    ] {
        for place in PLACES {
            for (name, label) in [("memory_save", "memory"), ("foreman_arena", "foreman-arena")] {
                let line = result_line_text(place, &nested.replace("NAME", name));
                assert_private(&format!("{case} {place:?}"), &line, label).await;
                let line = line.replacen("nestedCalls", r"nested\u0043alls", 1);
                assert_private(&format!("{case} {place:?}, escaped"), &line, label).await;
            }
            let line = result_line_text(place, &nested.replace("NAME", "bash"));
            assert_searchable(&format!("{case} {place:?}"), &line).await;
        }
    }
}

#[tokio::test]
async fn audit_02_private_call_after_deeply_nested_arguments_is_private() {
    // Deeper than a recursive JSON parser accepts.
    let deep = format!("{}{}", "[".repeat(5_000), "]".repeat(5_000));
    for (name, custom_type) in
        [("memory_read", MEMORY_CALLS_TYPE), ("foreman_arena", ARENA_CALLS_TYPE)]
    {
        let nested =
            format!(r#"{{"calls":[{{"name":"bash","arguments":{deep}}},{{"name":"{name}"}}]}}"#);
        for place in PLACES {
            let line = result_line_text(place, &nested);
            assert_extracted(&format!("{name} {place:?}"), &line, Some(custom_type));
            let h = ingest(&line).await;
            assert_eq!(docs_containing(&h, RESULT_MARKER), 0, "{name} {place:?}");
            assert_eq!(docs_containing(&h, ARGS_MARKER), 0, "{name} {place:?}");
        }
    }
}

#[tokio::test]
async fn audit_02_private_result_in_a_later_upload_retracts_the_outer_call() {
    for (case, nested, label) in [
        ("memory", large_nested(&["memory_read"], false), "memory"),
        ("arena", large_nested(&["foreman_arena"], false), "foreman-arena"),
        ("unscannable", json!({ "calls": "opaque" }), "memory"),
    ] {
        for place in PLACES {
            let h = CoreHarness::new();
            let first = vec![
                hdr_line("s-nested", "/work/proj", None, TS0),
                user_line("u1", "run the script", TS1),
                assistant_line(
                    "a1", "gpt-test", "toolUse", "running codemode",
                    vec![(OUTER_ID, "codemode", json!({"code": ARGS_MARKER}))], None, TS2,
                ),
            ];
            let offset = first.iter().map(|l| l.len() as u64 + 1).sum();
            h.ingest_session(&empty_prices(), KEY, 0, first, None).await;
            assert_eq!(docs_containing(&h, ARGS_MARKER), 1, "{case} {place:?}: before the result");

            let result = result_line(place, Some(&nested));
            h.ingest_session(&empty_prices(), KEY, offset, vec![result], None).await;
            assert_eq!(docs_containing(&h, ARGS_MARKER), 0, "{case} {place:?}: outer call");
            assert_eq!(docs_containing(&h, RESULT_MARKER), 0, "{case} {place:?}: result text");
            assert_eq!(docs_containing(&h, "running codemode"), 1, "{case} {place:?}: prose");

            let pin = h
                .meta
                .read(|r| Ok(acquire_read_pin(r, &h.cfg, KEY, ReadScope::Agent, h.clock.now_ms())?))
                .unwrap();
            for scope in [ReadScope::Public, ReadScope::Agent] {
                let (arguments, text) = served(&h, &pin, scope).await;
                assert_eq!(arguments, json!({ "omitted": label }), "{case} {place:?} {scope:?}");
                assert!(!text.contains(RESULT_MARKER), "{case} {place:?} {scope:?}: {text}");
            }
        }
    }
}

#[tokio::test]
async fn audit_02_both_places_are_classified_together() {
    let calls = |name: &str| json!({ "calls": [private_call(name)] });
    for (details, message, label) in [
        (calls("bash"), calls("memory_read"), "memory"),
        (calls("memory_read"), calls("bash"), "memory"),
        (Value::Null, calls("foreman_arena"), "foreman-arena"),
        (calls("foreman_arena"), Value::Null, "foreman-arena"),
        (calls("foreman_arena"), calls("memory_read"), "memory"),
        (calls("memory_read"), calls("foreman_arena"), "memory"),
        (calls("foreman_arena"), json!("opaque"), "memory"),
        (json!("opaque"), calls("foreman_arena"), "memory"),
        (large_nested(&[], true), calls("foreman_arena"), "foreman-arena"),
    ] {
        let case = format!("details {:.60} message {:.60}", details.to_string(), message.to_string());
        let mut line: Value =
            serde_json::from_str(&result_line(Place::Details, Some(&details))).unwrap();
        line["message"]["nestedCalls"] = message;
        assert_private(&case, &line.to_string(), label).await;
    }
}

#[test]
fn audit_02_nested_ids_stay_truncated_distinct_and_capped() {
    let long_ascii = "i".repeat(1_000);
    // A 3-byte character straddles the byte limit.
    let long_wide = format!("{}\u{20ac}{}", "w".repeat(255), "w".repeat(50));
    let calls = [
        json!({ "id": "dup", "name": "bash" }),
        json!({ "id": "", "name": "bash" }),
        json!({ "id": 7, "name": "bash" }),
        json!({ "id": null, "name": "bash" }),
        json!({ "name": "bash" }),
        json!({ "id": "dup", "name": "bash" }),
        json!({ "id": long_ascii, "name": "bash" }),
        json!({ "id": format!("{long_ascii}-same-prefix"), "name": "bash" }),
        json!({ "id": long_wide, "name": "bash" }),
        json!({ "id": "quote\"\n\u{1f600}", "name": "bash" }),
    ];
    let expected = [
        "dup",
        truncate_tool_call_id(&long_ascii),
        truncate_tool_call_id(&long_wide),
        "quote\"\n\u{1f600}",
    ];
    for place in PLACES {
        let ext = extract(&result_line(place, Some(&json!({ "calls": calls }))));
        assert_eq!(nested_call_ids(&ext), expected, "{place:?}");
    }

    // One cap covers both places.
    let ids = |prefix: &str| {
        let calls: Vec<Value> =
            (0..40).map(|i| json!({ "id": format!("{prefix}{i}"), "name": "bash" })).collect();
        json!({ "calls": calls })
    };
    let mut line: Value =
        serde_json::from_str(&result_line(Place::Details, Some(&ids("d")))).unwrap();
    line["message"]["nestedCalls"] = ids("m");
    let expected: Vec<String> =
        (0..40).map(|i| format!("d{i}")).chain((0..24).map(|i| format!("m{i}"))).collect();
    assert_eq!(nested_call_ids(&extract(&line.to_string())), expected);
}

/// Deterministic pseudo-random choices (xorshift64) for generated records.
struct Rng(u64);

impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }

    fn blank(&mut self) -> &'static str {
        ["", "", " ", "\t ", "  "][self.below(5)]
    }

    /// `text` (ASCII) as a JSON string with some characters written as `\u` escapes.
    fn string(&mut self, text: &str) -> String {
        let mut out = String::from("\"");
        for c in text.chars() {
            if self.below(4) == 0 {
                out.push_str(&format!("\\u{:04x}", c as u32));
            } else {
                out.push(c);
            }
        }
        out + "\""
    }
}

#[test]
fn audit_02_generated_records_match_their_calls_and_the_streaming_reader() {
    // Names that are not private, some close to ones that are.
    const PUBLIC: [&str; 8] = [
        "bash", "read", "memory", "memory_reads", "Memory_read", " memory_read", "dream_",
        "foreman_arena_",
    ];
    let none = BTreeSet::new();
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let mut seen = [0usize; 3];
    for round in 0..400 {
        let count = rng.below(100);
        let private_at = [rng.below(150), rng.below(150)];
        // One record in eight is over the old size limit.
        let pad = if round % 8 == 0 { OLD_DOM_LIMIT } else { rng.below(40) };
        let pad_at = rng.below(count.max(1));
        let mut expected: Option<&str> = None;
        let mut calls = Vec::new();
        for i in 0..count {
            let name = if private_at.contains(&i) {
                let (name, custom_type) = PRIVATE_TOOLS[rng.below(PRIVATE_TOOLS.len())];
                if expected != Some(MEMORY_CALLS_TYPE) {
                    expected = Some(custom_type);
                }
                name
            } else {
                PUBLIC[rng.below(PUBLIC.len())]
            };
            let decoy = r#"{"name":"memory_read","calls":[{"name":"foreman_arena"}],"t":"}],\"\\"}"#;
            let padding = "x".repeat(if i == pad_at { pad } else { 0 });
            let mut fields = [
                format!("{}:{}{}", rng.string("name"), rng.blank(), rng.string(name)),
                format!("{}:{}", rng.string("id"), rng.string(&format!("n{i}"))),
                format!(r#""arguments"{}:[{decoy},"{padding}"]"#, rng.blank()),
            ];
            let turn = rng.below(3);
            fields.rotate_left(turn);
            calls.push(format!("{}{{{}}}{}", rng.blank(), fields.join(","), rng.blank()));
        }
        let nested = format!(
            r#"{{"name":"memory_read",{}:{}[{}]}}"#,
            rng.string("calls"), rng.blank(), calls.join(",")
        );
        let line = result_line_text(PLACES[rng.below(2)], &nested);
        let case = format!("round {round}, {count} calls, private at {private_at:?}");
        assert_extracted(&case, &line, expected);

        let streamed = redact_raw_line_private(&line, &none, &none).unwrap();
        assert_eq!(
            !streamed.contains(RESULT_MARKER),
            expected.is_some(),
            "{case}: the streaming reader disagrees"
        );
        seen[match expected {
            None => 0,
            Some(MEMORY_CALLS_TYPE) => 1,
            Some(_) => 2,
        }] += 1;
    }
    assert!(seen.iter().all(|&n| n >= 20), "every classification is generated: {seen:?}");
}

#[test]
fn audit_02_interrupted_result_line_is_never_indexed() {
    let nested = json!({ "calls": [private_call("bash"), private_call("memory_read")] });
    for place in PLACES {
        let line = result_line(place, Some(&nested));
        for end in 0..line.len() {
            assert!(extract(&line[..end]).doc_drafts.is_empty(), "{place:?} cut at {end}");
        }
    }
}

#[test]
fn audit_02_large_records_are_scanned_in_bounded_memory() {
    // The cap `suite5_mem_cap` holds the line scanners to.
    const SCANNER_CAP: usize = 4 * 1024 * 1024;
    let one_large = {
        let argument = "x".repeat(16 * 1024 * 1024);
        format!(r#"{{"calls":[{{"arguments":"{argument}","name":"memory_read"}}]}}"#)
    };
    let many_small = {
        let calls: Vec<String> = (0..200_000)
            .map(|i| format!(r#"{{"id":"id-{i}-{:0>40}","name":"bash"}}"#, i))
            .collect();
        format!(r#"{{"calls":[{},{{"name":"memory_read"}}]}}"#, calls.join(","))
    };
    let long_name = {
        let name = "n".repeat(16 * 1024 * 1024);
        format!(r#"{{"calls":[{{"id":"{name}","name":"{name}"}},{{"name":"memory_read"}}]}}"#)
    };
    for (case, nested) in
        [("one large", one_large), ("many small", many_small), ("long name", long_name)]
    {
        assert!(nested.len() > 2 * SCANNER_CAP, "{case}: {}", nested.len());
        for place in PLACES {
            let line = result_line_text(place, &nested);
            let ext = assert_mem_cap_sync(SCANNER_CAP, || extract(&line));
            assert_eq!(ext.facts.custom_type.as_deref(), Some(MEMORY_CALLS_TYPE), "{case}");
        }
    }
}
