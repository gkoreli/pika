# Hands-on document recipes

Match changed repo paths (including old names) against every `covers` glob. `*` stays within a directory, `**` crosses directories. Run all matches. Include every type affected by shared shell, storage or sync changes. Trace callers if nothing matches.

Read [the persona](PERSONAS.md). Budget `minutes` per variant. Mark checks missing a prerequisite in `needs` untested. A full handoff covers writing, review, history, offline use and files. Finish with one timed open task.

**Share the Mac safely.** One tester at a time. Use only your windows, profiles and disposable copies. Never visit port 5300. Stop below 15 GB free. No installations, settings or permission changes, external sign-ins, uploads or live messages. Take short turns and pause when the owner types. Switch only between ABC and Simplified Pinyin with your window in front. Restore ABC after each turn. Use real keys for Pinyin and wherever specified. No paste, injection or simulated composition for those steps.

## Start locally

Check Node ≥22.19, pnpm ≥10, installed dependencies, `workers/pika-edge/build/worker/shim.mjs`, a matching web build with `index.html` and free ports 5317 and 5310.

1. At the repo root run `pnpm --filter @pika/docs-worker run dev:stack --port 5317 --agent`. Outside the default `apps/web/dist`, append `--assets "$WEB_DIST"` with `WEB_DIST` set to the build directory.
2. Start the relay in another terminal.

```sh
node -e '
const net = require("node:net")
net.createServer(client => {
  const server = net.connect(5317, "127.0.0.1")
  const close = () => { client.destroy(); server.destroy() }
  for (const socket of [client, server]) socket.on("error", close).on("close", close)
  client.pipe(server).pipe(client)
}).listen(5310, "127.0.0.1")'
```

3. In a third terminal set `ELECTRON` to the prepared executable. Run `RUN=$(mktemp -d "$HOME/pika-qa.XXXXXXXX")` then `"$ELECTRON" --user-data-dir="$RUN/profile" http://127.0.0.1:5310/`. Use the stack’s new password. Open Workspace → Documents.

**Disconnect** with Ctrl-C on the relay only. Verify `curl -sS http://127.0.0.1:5310/` is refused and a direct read lacks the new local edit. Restart the relay to reconnect. Leave Mac networking untouched.

## Play the agent

Enter `doc_…` from the window URL (accessibility URL if hidden) in the stack terminal. Use its private curl samples on 5317 outside shell history and logs. Preserve headers and `agent`. This node cannot receive automatic deliveries.

- **Read** `content` and `help`. Pass `next` as `cursor`. Add `"address":"main.typ"` for Typst. Compare exported bytes directly. Reads include extra metadata.
- **Edit** with current IDs and fresh `requestId` and `turnId`. In `ops`, Text uses `replace_text` with `address`, `expected`, `content`. Slides use `replace_text` with `id`, `find`, `replace`. Typst and Web use `replace` with unique `expected` and `content`. Reread.
- **Reply** by changing `/read` to `/comments`, then `/reply`. Add `threadId` from `threads[].id`, `text` and fresh `requestId` to the original JSON. Recheck even after `null`.

## Report and finish

Record document status beside the title separately from workspace connectivity. Once pending work clears, verify sync by direct read. Keep timestamped responses without credentials.

Report suspected loss immediately. Outside the repo record commit, OS and app versions, recipe, variant, timing, expected and actual results, and pass, fail or untested with reason per check. Include severity, steps, exact warnings and evidence. Capture only test windows. For candidate panels capture only the unobscured interior of your foreground window.

Delete disposable documents through the library and verify removal. Close your windows, restore ABC and stop relay then stack with Ctrl-C. Stopping the stack deletes its state. Automate reliable checks and retain hands-on judgment for native behaviour.
