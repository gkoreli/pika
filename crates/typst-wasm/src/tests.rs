use super::*;

fn engine() -> Engine {
    let mut engine = Engine::new();
    for name in ["LibertinusSerif-Regular.otf", "LibertinusSerif-Bold.otf", "NewCMMath-Regular.otf"] {
        let path = format!("{}/../../apps/web/src/documents/modes/typst/engine/fonts/{name}", env!("CARGO_MANIFEST_DIR"));
        engine.add_font(std::fs::read(&path).unwrap_or_else(|error| panic!("{path}: {error}"))).unwrap();
    }
    engine
}

fn compile(engine: &mut Engine, text: &str) -> Compiled {
    engine.set_source("main.typ", text.into()).unwrap();
    engine.compile("main.typ", Some((2026, 1, 2))).unwrap()
}

#[test]
fn compiles_and_finds_both_directions() {
    let mut engine = engine();
    // The CJK text and the emoji make byte, char and UTF-16 offsets differ.
    let text = "= 标题 😀 Title\n\nHello brave world\n\n$ x^2 $\n";
    let done = compile(&mut engine, text);
    assert!(done.ok, "{:?}", done.diagnostics);
    assert_eq!(done.pages.len(), 1);
    let start = text.encode_utf16().collect::<Vec<_>>().len() - "brave world\n\n$ x^2 $\n".len();
    let rects = engine.locate("main.typ", start, start + 5, 10).unwrap();
    assert_eq!(rects.len(), 1, "{rects:?}");
    let rect = &rects[0];
    let hit = engine.click(0, rect.x + 0.5, rect.y + rect.height / 2.0).unwrap();
    assert_eq!(hit, Some(Hit::Source { place: Place { path: "main.typ".into(), start, end: start } }));
    assert!(engine.page_svg(0).unwrap().starts_with("<svg"));
    assert!(engine.pdf(None).unwrap().starts_with(b"%PDF"));
}

#[test]
fn an_error_keeps_the_last_layout_and_has_a_place() {
    let mut engine = engine();
    assert!(compile(&mut engine, "Fine").ok);
    let done = compile(&mut engine, "中 #nope");
    assert!(!done.ok);
    assert_eq!(done.diagnostics[0].place, Some(Place { path: "main.typ".into(), start: 3, end: 7 }));
    assert!(engine.page_svg(0).is_ok());
}

#[test]
fn a_package_is_reported_by_name() {
    let mut engine = engine();
    let done = compile(&mut engine, "#import \"@preview/cetz:0.3.0\": canvas");
    assert!(!done.ok);
    assert!(done.diagnostics[0].message.contains("@preview/cetz:0.3.0"), "{:?}", done.diagnostics);
}

#[test]
fn unchanged_pages_keep_their_hash() {
    let mut engine = engine();
    let first = compile(&mut engine, "One\n#pagebreak()\nTwo");
    let second = compile(&mut engine, "One\n#pagebreak()\nTwo more");
    assert_eq!(first.pages[0].hash, second.pages[0].hash);
    assert_ne!(first.pages[1].hash, second.pages[1].hash);
}

#[test]
fn includes_other_files_and_lists_headings() {
    let mut engine = engine();
    engine.set_source("parts/a.typ", "== Part\nText of a part".into()).unwrap();
    let done = compile(&mut engine, "= Top\n#include \"parts/a.typ\"");
    assert!(done.ok, "{:?}", done.diagnostics);
    assert_eq!(engine.outline("parts/a.typ").unwrap(), [Heading { level: 2, title: "Part".into(), start: 0, end: 7 }]);
    assert_eq!(engine.locate("parts/a.typ", 8, 12, 10).unwrap().len(), 1);
    engine.remove_file("parts/a.typ").unwrap();
    assert!(!engine.compile("main.typ", None).unwrap().ok);
}

#[test]
fn a_path_cannot_leave_the_document() {
    assert!(Engine::new().set_source("../outside.typ", String::new()).is_err());
}
