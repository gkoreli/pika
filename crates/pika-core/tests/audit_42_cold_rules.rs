//! The first redaction in a process compiles the rules, and an isolate does that in its first request: the memory it
//! takes is part of what that request needs.
//!
//! This binary has one test, so that nothing else in the process can compile the rules before it.

use std::collections::BTreeSet;
use std::io::{self, Write};

use pika_core::EngineConfig;
use pika_core::fold::extract_line;
use pika_core::mem_cap::{CapAlloc, assert_mem_cap_sync, measure_mem_cap_sync};
use pika_core::pdx::PdxStreamKind;
use pika_core::pjl::PJL_MAX_LINE_BYTES;
use pika_core::redact::PikaScope;

#[global_allocator]
static ALLOC: CapAlloc = CapAlloc::new();

/// 4 MiB less 128 KiB.
const COLD_CAP: usize = 4 * 1024 * 1024 - 128 * 1024;
/// More than any value that is looked for, and than any marker.
const KEPT: usize = 256;

/// Checks what is written piece by piece, without keeping more than one piece and the end of the last.
struct LeakCheck<'a> {
    values: &'a [String],
    seen: Vec<u8>,
    written: usize,
    markers: usize,
}

impl Write for LeakCheck<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        for piece in buf.chunks(16 * 1024) {
            let old = self.seen.len();
            self.seen.extend_from_slice(piece);
            let seen = String::from_utf8_lossy(&self.seen);
            for value in self.values {
                assert!(!seen.contains(value.as_str()), "a value is in the output");
            }
            // those that end in this piece
            let marker = b"[REDACTED:";
            let from = old.saturating_sub(marker.len() - 1);
            self.markers += self.seen[from..].windows(marker.len()).filter(|w| w == marker).count();
            drop(seen);
            self.seen.drain(..self.seen.len().saturating_sub(KEPT));
        }
        self.written += buf.len();
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[test]
fn audit_42_first_use_of_the_rules_fits_its_memory() {
    // credentials in shape only, put together here
    let key = ["sk-", "ant-", &"Ab3dE6gH9".repeat(4)].concat();
    let ticket = ["pkt_", &"Q7r_S8t-".repeat(4), ".", &"0a1b2c3d".repeat(8)].concat();

    let chunk = "searchable alpha beta gamma delta epsilon 0123456789 ".repeat(200);
    let mut line = String::with_capacity(PJL_MAX_LINE_BYTES);
    line.push_str(concat!(
        r#"{"type":"message","id":"big-1","timestamp":"2026-02-01T12:00:00.000Z","message":{"role":"assistant","#,
        r#""model":"claude-sonnet-4","provider":"anthropic","content":[{"type":"text","text":"start "#,
    ));
    line.push_str(&key);
    line.push_str(r#" line\nquoted \"text\" "#);
    while line.len() < 15 * 1024 * 1024 {
        line.push_str(&chunk);
    }
    line.push_str(&[" mid ", &ticket, " "].concat());
    while line.len() < 31 * 1024 * 1024 + 512 * 1024 {
        line.push_str(&chunk);
    }
    line.push_str(&[" end ", &key, r#""}]}}"#].concat());
    assert!(line.len() > 31 * 1024 * 1024 && line.len() < PJL_MAX_LINE_BYTES, "the line has {} bytes", line.len());

    let cfg = EngineConfig::default();
    let values = [key, ticket];
    let run = || {
        let extracted = extract_line(PdxStreamKind::Session, 7, 0, &line, &cfg);
        assert_eq!(extracted.facts.entry_type, "message");
        assert!(!extracted.doc_drafts.is_empty());
        for doc in &extracted.doc_drafts {
            assert!(values.iter().all(|value| !doc.scrubbed_text.contains(value.as_str())), "a value is in a document");
        }
        drop(extracted);

        let mut scope = PikaScope::new();
        scope.discover(&line).unwrap();
        let mut out = LeakCheck { values: &values, seen: Vec::with_capacity(32 * 1024), written: 0, markers: 0 };
        scope.scrub_line_streaming(&line, &BTreeSet::new(), &mut out).unwrap();
        // the text is one string, of which the head is shown
        assert!((192 * 1024..200 * 1024).contains(&out.written), "{} bytes are written", out.written);
        assert_eq!(out.markers, 1, "at the start");
    };
    assert_mem_cap_sync(COLD_CAP, run);
    // the line itself takes little of that
    let ((), warm) = measure_mem_cap_sync(run);
    assert!(warm < COLD_CAP / 8, "{warm} bytes with compiled rules");
}
