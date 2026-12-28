/**
 * The real edge and documents Workers for a developer: no Cloudflare account, everything local and gone afterwards.
 *
 *   pnpm --filter @pika/docs-worker run dev:stack [--port 8787] [--assets <dir with index.html>] [--agent] [--table [--rows 100000]]
 *
 * The assets are the built web app, `apps/web/dist` by default. The edge has to be built first, see `stack.ts`.
 * With `--table`, a table with 30 columns is filled over the owner's live connection, which takes a while.
 * With `--agent`, one node that may use documents joins, and a document id typed here answers with curl commands for it.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import type { AgentOp, DocumentSummary } from "@pika/documents";
import { TABLE_LIMITS } from "@pika/documents/table";
import { ask, clientOf, joinNode, type Node, signIn, until } from "./people.ts";
import { Stack } from "./stack.ts";
import { seedTable } from "./table-seed.ts";

const { values } = parseArgs({ options: { port: { type: "string", default: "8787" }, assets: { type: "string" }, agent: { type: "boolean", default: false }, table: { type: "boolean", default: false }, rows: { type: "string", default: "100000" } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) fail(`--port ${values.port} is not a port`);
const rows = Number(values.rows);
if (!Number.isInteger(rows) || rows < 1 || rows > TABLE_LIMITS.rows) fail(`--rows ${values.rows} is not a number from 1 to ${TABLE_LIMITS.rows}`);
// pnpm runs this in the package; a path on the command line is meant from where the developer is.
const assets = values.assets ? resolve(process.env.INIT_CWD ?? process.cwd(), values.assets) : join(import.meta.dirname, "../../../apps/web/dist");
if (!existsSync(join(assets, "index.html"))) fail(`${assets} has no index.html: build the web app (pnpm run build:web) or name another directory with --assets`);

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

const stack = new Stack({ assets, port });
let ending = false;
async function end(code: number): Promise<void> {
	if (ending) return;
	ending = true;
	await stack.remove();
	process.exit(code);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void end(0));

const AGENT = { sessionId: "dev-agent", name: "Dev agent" };
const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** Adds a row to a table. */
const SCRIPT = 'const [first] = doc.columns; doc.insert({[first.name]: "From the dev agent at " + data})';

/** An edit that shows at once and needs no revision, so that the command stays valid while the owner types. */
function visibleEdit(type: string, content: string): AgentOp {
	const now = new Date().toLocaleTimeString("en-GB");
	if (type === "text") return { op: "insert", at: "end", content: `The dev agent was here at ${now}.` };
	if (type === "slides") return { op: "add_slide", layout: "content", content: { title: "From the dev agent", body: `- Added at ${now}` } };
	const once = (line: string) => line.trim() !== "" && content.split(line).length === 2;
	if (type === "web" && once("</body>")) return { op: "insert", before: "</body>", content: `<p>The dev agent was here at ${now}.</p>\n` };
	const line = content.split("\n").findLast(once);
	if (!line) throw new Error("no line of this document occurs once, so there is no place to name");
	return { op: "insert", after: line, content: type === "web" ? `\n<p>The dev agent was here at ${now}.</p>` : `\n\nThe dev agent was here at ${now}.` };
}

async function commands(node: Node, id: string): Promise<string> {
	const path = `/api/node/agent/documents/${encodeURIComponent(id)}`;
	const { status, body } = await ask<{ summary: DocumentSummary; content: string; message?: string }>(node, "POST", `${path}/read`, { agent: AGENT, maxBytes: 128 * 1024 });
	if (status !== 200) throw new Error(`reading it answered ${status}: ${JSON.stringify(body)}`);
	// The main file alone: the full read of a Typst document lists the files first.
	const main = body.summary.type === "typst" ? (/^- (.+) \(main\) /m.exec(body.content)?.[1] ?? "") : "";
	const content = main ? (await ask<{ content: string }>(node, "POST", `${path}/read`, { agent: AGENT, address: main, maxBytes: 128 * 1024 })).body.content : body.content;
	const curl = (action: string, json: string) =>
		`curl -sS ${quote(node.base + path)}/${action} -H ${quote(`authorization: ${node.headers.authorization}`)} -H 'content-type: application/json' -d ${json}`;
	const isTable = body.summary.type === "table";
	const change = isTable ? { script: SCRIPT, data: new Date().toLocaleTimeString("en-GB") } : { ops: [visibleEdit(body.summary.type, content)] };
	const edit = JSON.stringify({ agent: AGENT, turnId: "dev", ...change });
	// The shell adds a request id, because the same id a second time counts as the same edit.
	const withRequest = `${quote(`${edit.slice(0, -1)},"requestId":"`)}"$(date +%s)"${quote('"}')}`;
	return `\n# ${body.summary.type}: ${body.summary.title}\n# read\n${curl("read", quote(JSON.stringify({ agent: AGENT })))}\n# edit\n${curl(isTable ? "script" : "edit", withRequest)}\n`;
}

try {
	await stack.start();
	void stack.crashed().then(() => {
		console.error(`The Workers ended by themselves:\n${stack.output()}`);
		return end(1);
	});
	console.log(`Pika with documents: ${stack.origin}/\nPassword:            ${stack.password}\nAssets:              ${assets}`);
	if (values.table) {
		const client = clientOf(await signIn(stack.origin, stack.password));
		const { id } = await client.create({ type: "table", title: `${rows} rows`, idempotencyKey: "dev-table" });
		const session = client.open(id);
		await until(() => session.table?.schema.get() !== undefined, "the new table");
		const start = Date.now();
		await seedTable(session.table!, rows, 30, (done) => {
			if (done % 20_000 === 0) console.log(`${done} of ${rows} rows`);
		});
		session.close();
		console.log(`Table ${id}: ${rows} rows x 30 columns in ${Math.round((Date.now() - start) / 1_000)} s`);
	}
	if (values.agent) {
		const node = await joinNode(await signIn(stack.origin, stack.password), "dev-agent", { documentAccess: true });
		console.log(`
One node joined for the agent. It is in the owner's node list, though never connected.
Start without --agent for the real case of an owner without any node.
Type or paste a document id (doc_...) and press Enter for its read and edit commands.`);
		createInterface({ input: process.stdin }).on("line", (line) => {
			const id = line.trim();
			if (id) commands(node, id).then(console.log, (error: unknown) => console.error(`${id}: ${error instanceof Error ? error.message : String(error)}`));
		});
	} else console.log("No node has joined. Start with --agent for one that can read and edit documents.");
	console.log("Ctrl-C stops everything and deletes the state.");
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	await end(1);
}
