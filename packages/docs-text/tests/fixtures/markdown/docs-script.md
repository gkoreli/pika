# @pika/docs-script

`document_script` evaluates a synchronous JavaScript body against one live slide deck, diagram or table. The quick start and the reference returned by `document_read` live in [reference.ts](src/reference.ts). The shared agent tool passes JSON to the documents Worker. Both local agents and cloud conversations use that route.

## Transaction boundary

[worker.ts](src/worker.ts) receives a precompiled WebAssembly module. Each call creates a fresh QuickJS instance before opening the document transaction. Only the compiled code is shared. Keep the transaction callback synchronous.

- Slides and diagrams evaluate on a private Yjs copy. [draft.ts](src/draft.ts) tracks handles, field reads and staged native operations. The authority checks the resulting update size, records one reversible change, and delivers replies in the same storage transaction. Preview discards the copy.
- Tables use the engine's SQLite transaction. [rows.ts](src/rows.ts) runs inside QuickJS, streams pages and batches edits. [table.ts](src/table.ts) validates the batches, flushes before dependent reads and hands old values or revision checks to the engine. A failed script rolls the transaction back.
- An observation belongs to the agent session and document. A failed call never advances it. A blind overwrite must pass the field check, including when the earlier document revision cannot be reconstructed. For a deliberate replacement, read and compare the current value first.
- The response stored with a change contains bounded JSON. The Worker draws requested pictures after a successful commit. A missing picture is reported separately. Replaying a recorded change does not re-run the script.

## Execution limits

Neither host JavaScript evaluation nor a timer is used to run a script. Worker time can stand still during synchronous computation. A QuickJS interrupt also misses work performed inside the engine's native routines. The install step runs [meter.mjs](scripts/meter.mjs), which verifies the pinned module digest and adds a fuel check at every function and loop entry, charges bulk memory work and caps linear memory. The generated file is local build output.

An engine upgrade requires a fresh review of the imports, memory declaration, instruction encodings and metering sites. The transformer fails on unexpected input. Keep the refusal tests for native operations, loops and memory pressure when changing the budget.

[Runtime limits](src/runtime.ts) also cover the input, stack, heap, interpreter interrupts, bridge calls and bytes. Every operation that can expand a small guest request into substantial host work needs a cost in the adapter. Charge the work before doing it. Keep field and write validation on the host even when the guest also checks them.

For diagrams, reading uses the model without computing line paths. Before applying the edit or drawing a page, the adapter charges for the lines and obstacles on each affected page. A dense page can exhaust that budget below the operation limit. Slide checks stop at the native finding limit and report whether there is more to inspect.

## Local checks

After a workspace install, use `pnpm --filter @pika/docs-script typecheck` and `pnpm --filter @pika/docs-script test`. The documents Worker tests exercise signed requests from both caller types.

`pnpm --filter @pika/docs-script perf` uses Miniflare, SQLite, an ephemeral loopback port and headless Chromium. The measurement starts at the shared tool call. The owner WebSocket delivers the update to the production React slide scene, and two animation frames approximate the first displayed frame. The surrounding editor chrome is omitted. Pass integer sizes to repeat a series. The special sizes `-1` and `-2` measure a concurrent owner edit during a runaway loop and regular expression. Other negative sizes, such as `-3000`, submit a keystroke while adding that many shapes and verify that the note survives. The output separates local acceptance, drawing, server acknowledgement and script latency.
