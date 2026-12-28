# Hands-on document recipes

Match changed paths and old names against every `covers` glob. `*` stays within a directory, `**` crosses directories. Run all matches, including every type affected by shared shell, storage or sync changes. Trace callers if nothing matches.

Read [the persona](PERSONAS.md). Budget `minutes` per variant. Mark checks missing a prerequisite in `needs` untested. A full handoff covers writing, review, history, offline use and files. Finish with one timed open task.

## When time is short

1. **Type over a selection.** Cancel in [19](19-cancel-selection.md), [21 · full cell](21-table-input.md) and [26 · title, comment and reply](26-cards-and-drafts.md). Try Backspace in [23 · selected shapes and slides](23-diagram-editing.md).
2. **Agent writes in the same place.** Try [22 · untouched and composing cells](22-concurrent-cells.md), [04 · both neighbours](04-agent-during-composition.md), [25 · refresh during a click](25-review-decisions.md) and [29 · conflicting file edits](29-file-conflicts.md).
3. **Leave in the middle.** Reopen after [20 · marked text](20-leave-composition.md) online and offline, then [26 · unposted comments and replies](26-cards-and-drafts.md) and [31 · offline file tabs](31-file-recovery.md). Record skipped variants.

**Share the Mac safely.** One tester at a time. Use only your windows, profiles and disposable copies. Never visit port 5300. Stop below 15 GB free. No installations, settings or permission changes, external sign-ins, uploads or live messages. Take short turns and pause when the owner types. Switch only between ABC and Simplified Pinyin with your window in front. Restore ABC after each turn. Use real keys for Pinyin and wherever specified. No paste, injection or simulated composition for those steps.
> In Electron on macOS, Computer Use `App.drag` can start an HTML drag without delivering `drop`. Use Option–↑/↓ to reorder slides and mark the drop itself untested. Still try pointer drags and text selection.
>
> With two windows of the same app, Computer Use can shift a click by the distance between their top left corners. Use one window at a time or put both at the same position.

## Start locally

Check Node ≥22.19, pnpm ≥10, installed dependencies and a matching web build with `index.html`. For 27–32 go to [Repository Markdown](#repository-markdown). For cloud documents check `workers/pika-edge/build/worker/shim.mjs` and free ports 5317 and 5310.

1. At the repo root run `pnpm --filter @pika/docs-worker run dev:stack --port 5317 --agent`. Outside the default `apps/web/dist`, append `--assets "$WEB_DIST"` with `WEB_DIST` set to the build directory.
2. Start the [relay and window](#relay-and-window) with `UPSTREAM_PORT=5317` and `RELAY_PORT=5310`. Use the stack’s new password. Open Workspace → Documents.

### Relay and window

Set the chosen ports in each terminal. In the relay terminal run the following command.

```sh
node -e '
const net = require("node:net")
net.createServer(client => {
  const server = net.connect(Number(process.argv[1]), "127.0.0.1")
  const close = () => { client.destroy(); server.destroy() }
  for (const socket of [client, server]) socket.on("error", close).on("close", close)
  client.pipe(server).pipe(client)
}).listen(Number(process.argv[2]), "127.0.0.1")' "${UPSTREAM_PORT:?}" "${RELAY_PORT:?}"
```

In a separate terminal set `ELECTRON` to the prepared executable. Run `RUN=$(mktemp -d "$HOME/pika-qa.XXXXXXXX")` then `"$ELECTRON" --user-data-dir="$RUN/profile" "http://127.0.0.1:${RELAY_PORT:?}/"`.

**Disconnect** with Ctrl-C on the relay only. Verify `curl -sS "http://127.0.0.1:${RELAY_PORT:?}/"` is refused and a direct read lacks the new local edit. Restart the relay to reconnect. Leave Mac networking untouched.

## Play the agent

Enter `doc_…` from the window URL (accessibility URL if hidden) in the stack terminal. Use its private curl samples on 5317 outside shell history and logs. Preserve headers and `agent`. This node cannot receive automatic deliveries.

- **Read** `content` and `help` from `/read`. Pass `next` as `cursor`. Use `address` for a file such as `main.typ` or `main.tex`. Compare exported bytes directly. Reads include extra metadata.
- **Write** with fresh `requestId` and `turnId` per turn, then reread. For `/edit`, send `ops`. Text uses `replace_text` with the block `address` (omit `@`), `expected`, `content`. Typst, LaTeX and Web use `replace` with unique `expected` and `content`.
- **Tables, diagrams and slides** use `"scripts":true` on `/read` for the guide. POST to `/script` with `agent`, the two IDs, the returned `seen` and a JavaScript body in `script`. Omit `ops`. One script makes one change.
- **Reply** by changing `/read` to `/comments`, then `/reply`. Add `threadId` from `threads[].id`, `text` and fresh `requestId` to the original JSON. Recheck even after `null`.

## Repository Markdown

For 27–32 run your own node in the foreground, inside the command sandbox, with `PIKA_NODE_HOME` under your private run directory `W`. If refused, stop and report the refusal without seeking an exception. Never use `~/.pika-node`, join another server, run a service, upgrade or start an agent. The node can see the owner’s home. Through it, list, open and write **only `$W/repo`**. Never browse for the path.

Use the checkout under test. Export `PIKA_BIN` and `WEB_DIST` as absolute paths to the prepared native server and matching web build. In each terminal at the checkout root set the same fresh directory and three free loopback ports. For example, `export W=/tmp/docs-qa/local SERVER_PORT=7791 WEB_PORT=7792 RELAY_PORT=5310`. Never reuse another run’s state.

<details>
<summary>Prepare the private server, node and web scripts once</summary>

Create the run directory and an empty Git repository. If the example directory exists, choose a fresh directory of your own and update `W` in every terminal. Save the two scripts below as `$W/stack.sh` and `$W/vite.config.mjs` outside the checkout.

```bash
umask 077
mkdir "${W:?}" && git init -b main "$W/repo"
```

```bash
# stack.sh — run with bash from the Pika checkout root
set -euo pipefail
umask 077
R=$(pwd -P)
N="$R/packages/pika-node/bin/pika-node"
cd "${W:?}"
export HOME="$W/home" PIKA_NODE_HOME="$W/node" PIKA_DATA_DIR="$W/data"
export PIKA_PRICES=off PI_OFFLINE=1 GIT_CONFIG_NOSYSTEM=1
unset PIKA_PASSWORD PIKA_PASSWORD_FILE
mkdir -p "$HOME" "$PIKA_DATA_DIR"
case "$1" in
  server)
    read -rs -p 'Disposable local password ' PIKA_PASSWORD
    export PIKA_PASSWORD PIKA_ALLOWED_UIDS=default,alice
    exec "${PIKA_BIN:?}" serve --auth password --bind "127.0.0.1:${SERVER_PORT:?}" --nodes --relay ;;
  node-setup)
    "${PIKA_BIN:?}" node create qa | "$N" server "http://127.0.0.1:${SERVER_PORT:?}" ;;
  node) exec "$N" run ;;
  attach)
    test -S "$PIKA_NODE_HOME/run/daemon.sock"
    node -p 'JSON.stringify({type:"checkout.add",id:"qa",path:process.env.W+"/repo"})'
    exec "$N" attach ;;
  identity|clients) exec "$N" "$@" ;;
  web)
    : "${SERVER_PORT:?}" "${WEB_PORT:?}"
    cd "$R/apps/web"
    exec node node_modules/vite/bin/vite.js preview --config "$W/vite.config.mjs" --outDir "${WEB_DIST:?}" ;;
  *) exit 2 ;;
esac
```

```js
// vite.config.mjs — serve the built files even on a workspace reload
const target = `http://127.0.0.1:${process.env.SERVER_PORT}`
const proxy = { "/api": { target, ws: true }, "/auth": { target }, "^/u/[^/]+/(api|auth)/": { target, ws: true } }
export default {
  base: "./", cacheDir: `${process.env.W}/vite-cache`,
  preview: { host: "127.0.0.1", port: Number(process.env.WEB_PORT), strictPort: true, proxy },
  plugins: [{
    name: "workspace-assets",
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        req.url = req.url?.replace(/^\/workspace\/(?:[^/]+\/)*(?=assets\/|boot\.js|favicon\.svg)/, "/")
        next()
      })
    }
  }]
}
```

</details>

1. Run `bash "$W/stack.sh" server` and enter a fresh local password privately. In another terminal run `bash "$W/stack.sh" node-setup` once, then `bash "$W/stack.sh" node`. Leave both running. To restart just the node, press Ctrl-C there and repeat only `node`.
2. Once the node is connected, run `bash "$W/stack.sh" attach`. It prints a `checkout.add` line. Verify that its path is exactly `$W/repo`, then enter that line in the attachment. Check the returned path and press Ctrl-C only there.
3. Run `bash "$W/stack.sh" web`. Start the [relay and window](#relay-and-window) with `UPSTREAM_PORT=$WEB_PORT`. Sign in locally and select the test node in Workspace.
4. Compare the displayed fingerprints with `bash "$W/stack.sh" identity` and `bash "$W/stack.sh" clients list`. Set `PREFIX` to the matching pending client prefix shown in the window. Allow only that client with `bash "$W/stack.sh" clients add "$PREFIX"`. Open the registered repository in Code.

<details>
<summary>Two windows sharing one profile for recipe 31</summary>

Quit your test Electron after pairing. Save this as `$W/pair.cjs` and run `"$ELECTRON" --user-data-dir="$RUN/profile" "$W/pair.cjs"` in the original window terminal. Open the same repository in each. The exposed right edge lets you return to the wider window.

```js
const { app, BrowserWindow } = require("electron")
const windows = []
app.whenReady().then(() => {
  for (const width of [1260, 1120]) {
    const win = new BrowserWindow({ x: 20, y: 52, width, height: 730, webPreferences: { sandbox: true } })
    windows.push(win)
    win.loadURL(`http://127.0.0.1:${process.env.RELAY_PORT}/workspace`)
  }
})
app.on("window-all-closed", () => app.quit())
```

</details>

**Shift paragraphs.** For 28–32 make fresh files from this template. Keep the blank lines. The sentence about Mira starts on line 5.

```md
# Shift

North gate on Monday.

Meet Mira at noon near the east gate.

Bring two maps for Jo.

## Supplies

Final call at sunset.
```

**Play the other writer.** Use a local script only in `$W/repo`. For `edit` read the latest bytes, replace one unique occurrence, write a sibling temporary file and rename it over the original. For `write` do the same from an older snapshot. Run Git only here. Schedule writes before focusing the editor. Timestamp each operation and sample disk bytes during typing, keeping snapshots outside the repository. Check the actual file after each save and reopen.

## Report and finish

Record document status beside the title separately from workspace connectivity. Once pending work clears, verify sync by direct read. Keep timestamped responses without credentials.

Report suspected loss immediately. Outside the repo record commit, OS and app versions, recipe, variant, timing, expected and actual results, and pass, fail or untested with reason per check. Include severity, steps, exact warnings and evidence. Capture only test windows. For candidate panels capture only the unobscured interior of your foreground window.

Delete disposable cloud documents through the library and verify removal. Close your windows and restore ABC. Stop the relay and cloud stack with Ctrl-C. The cloud stack deletes its state on exit. For repository tests stop the relay, web, node and server, verify that your processes and listeners are gone and remove private credentials and profiles. Automate reliable checks and retain hands-on judgment for native behaviour.
