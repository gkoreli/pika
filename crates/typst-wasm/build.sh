#!/usr/bin/env bash
# Builds the Typst compiler for the browser and stores it, compressed, where the web app imports it.
# Run it after changing this crate or upgrading Typst, and commit the result: a web build has no Rust step.
# Needs the wasm32-unknown-unknown target. The build path does not enter the binary.
set -euo pipefail
cd "$(dirname "$0")"
target="${CARGO_TARGET_DIR:-$PWD/target}"
home="${CARGO_HOME:-$HOME/.cargo}"
export RUSTFLAGS="-C link-arg=-zstack-size=4194304 --remap-path-prefix=$home=/cargo --remap-path-prefix=$PWD=/typst-wasm"
cargo build --release --locked --target wasm32-unknown-unknown
out=../../apps/web/src/documents/modes/typst/engine/typst.wasm.gz
gzip -9 -n -c "$target/wasm32-unknown-unknown/release/typst_wasm.wasm" > "$out"
ls -l "$target/wasm32-unknown-unknown/release/typst_wasm.wasm" "$out"
