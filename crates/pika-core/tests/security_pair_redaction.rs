//! Pair links (`docs/specs/NODE.md`) through pika's rules, in the two forms they are written in. The codes are invented.
use std::collections::BTreeSet;

use pika_core::redact::{PikaScope, scrub_text};

const LINK: &str = "https://h.example/pika/pair/node-1#";

/// Without and with what may come after the fingerprint.
fn codes() -> [String; 3] {
    let code = ["Qz7Xk2Lm", "q8Vt3Zr1Wx9Kp4Ns6Yb2Hd", "Jh5Tg8Rf2Ed9Ws4Qa7Zx1Cv6Bn3Mk0Lp5Oi8Uy2Tr9E"].join(".");
    [code.clone(), format!("{code}.c"), format!("{code}.1760000000.c")]
}

#[test]
fn a_pair_link_in_text_loses_its_code() {
    for code in codes() {
        assert_eq!(scrub_text(&format!("Open {LINK}{code}.\nThen wait")), format!("Open {LINK}[REDACTED:TOKEN].\nThen wait"));
    }
}

#[test]
fn a_pair_link_in_a_json_string_loses_its_code() {
    for code in codes() {
        let line = |code: &str| serde_json::json!({ "type": "message", "text": format!("Open\n{LINK}{code}\nnow") }).to_string();
        assert_eq!(scrub_text(&line(&code)), line("[REDACTED:TOKEN]"));
        let mut scope = PikaScope::new();
        scope.discover(&line(&code));
        assert_eq!(scope.scrub_line(&line(&code), &BTreeSet::new()).unwrap(), line("[REDACTED:TOKEN]"));
    }
}
