/** Tables through the public address of the edge, with the real type of their pages. See `stack.ts` for what it needs. */
import { randomUUID } from "node:crypto";
import { loadavg } from "node:os";
import { sourceOf } from "@pika/docs-text";
import type { DocumentSession, DocumentSummary } from "@pika/documents";
import { cellAnchor, type RowId, type TableOp, type TableQuery, type TableQueryInput, type TableSession } from "@pika/documents/table";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ask, type Caller, clientOf, joinNode, type Node, ownerToken, signIn, until } from "./people.ts";
import { Stack } from "./stack.ts";
import { seedTable } from "./table-seed.ts";

const DOCUMENTS = "/api/v1/documents";
const AGENT = "/api/node/agent/documents";
const ada = { sessionId: "session-ada", name: "Ada" };

interface ScriptReply {
	status: string;
	changeId?: string;
	result: { value: unknown; timeZone: string };
	message?: string;
}
const stack = new Stack();
const tenant = () => `${stack.origin}/u/alice`;
let owner: Caller;
let token: Caller;
let node: Node;
const sessions: DocumentSession[] = [];

beforeAll(async () => {
	await stack.start();
	owner = await signIn(tenant(), stack.password);
	token = await ownerToken(owner);
	node = await joinNode(owner, "writer", { documentAccess: true });
});
afterEach(({ task }) => {
	for (const session of sessions.splice(0)) session.close();
	if (task.result?.state === "fail") console.error(stack.output());
});
afterAll(() => stack.remove());

const create = (title = "Tasks") => clientOf(owner).create({ type: "table", title, idempotencyKey: randomUUID() });
async function open(who: Caller, id: string): Promise<{ session: DocumentSession; table: TableSession }> {
	const session = clientOf(who).open(id);
	sessions.push(session);
	await until(() => session.connection.get().state === "live" && session.table?.schema.get() !== undefined, "a live table");
	return { session, table: session.table! };
}
const primary = (table: TableSession) => table.schema.get()!.primaryColumnId;
const rowsOf = (table: TableSession, ...names: string[]): TableOp[] => [
	{ op: "rows.insert", rows: names.map((name) => ({ rowId: `row_${name}`, cells: { [primary(table)]: name } })), place: { after: null, before: null } },
];
const set = (table: TableSession, rowId: RowId, value: string): TableOp[] => [{ op: "cells.set", rows: [{ rowId, cells: { [primary(table)]: value } }] }];
async function edit(table: TableSession, ops: TableOp[]): Promise<void> {
	const result = await table.edit(ops).result;
	if (!result.ok) throw result.error;
}
function watch(table: TableSession, input: TableQueryInput = { definition: {} }): { query: TableQuery; names: () => string } {
	const query = table.openQuery(input);
	query.setWindow(0, 100);
	return { query, names: () => Array.from({ length: Math.min(100, query.state.get().total) }, (_, i) => String(query.rows.get().at(i)?.cells[primary(table)])).join() };
}
const agent = <T>(id: string, action: string, body: object) => ask<T>(node, "POST", `${AGENT}/${id}/${action}`, { agent: ada, ...body });
async function script(id: string, text: string, more: object = {}): Promise<ScriptReply> {
	const { status, body } = await agent<ScriptReply>(id, "script", { script: text, turnId: "turn", requestId: randomUUID(), ...more });
	if (status !== 200) throw new Error(`the script answered ${status}: ${JSON.stringify(body)}`);
	return body;
}
const read = async (id: string, more: object = {}) => (await agent<{ content: string; seen: number; next?: string }>(id, "read", { scripts: true, ...more })).body;

describe("a table through the edge", () => {
	it("is edited by two owners and an agent at once, commented, kept, reverted, restored, and deleted", async () => {
		const made = await ask<{ summary: DocumentSummary; seen: number }>(node, "POST", AGENT, { agent: ada, type: "table", title: "Made", scripts: true, idempotencyKey: randomUUID() });
		expect(made).toMatchObject({ status: 201, body: { seen: 1, summary: { type: "table", lastAgent: { name: "Ada" } } } });
		const { id } = made.body.summary;
		const [a, b] = [await open(owner, id), await open(token, id)];
		const [first, second] = [watch(a.table), watch(b.table)];
		const both = (names: string) => until(() => first.names() === names && second.names() === names, names);
		await edit(a.table, rowsOf(a.table, "one", "two"));
		const [, answer] = await Promise.all([edit(b.table, set(b.table, "row_one", "ONE")), script(id, 'doc.insert({Name:"three"}); return today')]);
		expect(answer.result.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
		await both("ONE,two,three");

		await until(() => a.session.changes.get().length === 1, "the change");
		const named = await a.session.createVersion("With three");
		expect(await a.session.revertChange(answer.changeId!)).toEqual({ ok: true, kept: { rows: 0, cells: 0, pages: 0, other: 0 } });
		await both("ONE,two");
		const kept = await script(id, 'doc.insert({Name:"four"})');
		await until(() => a.session.changes.get().length === 2, "the second change");
		a.session.keepChange(kept.changeId!);
		await until(() => b.session.changes.get()[1]?.status === "kept", "the kept change");
		await a.session.restoreVersion(named.id);
		await both("ONE,two,three");

		const thread = a.session.createThread(cellAnchor("row_two", primary(a.table), { quote: "two", label: "Name" }), "Louder?");
		const batch = await a.session.sendThreads({ threadIds: [thread.id], to: { ...ada, nodeId: node.id } });
		const seen = await agent(id, "comments", { batchId: batch.id });
		expect(seen).toMatchObject({ status: 200, body: { threads: [{ detached: false, current: "two", messages: [{ text: "Louder?" }] }] } });
		await script(id, 'for (const c of doc.comments) { const row = c.target; row.set("Name", row.get("Name").toUpperCase()); c.reply("Done") }');
		await until(() => b.session.threads.get()[0]?.messages.length === 2, "the reply");
		await both("ONE,TWO,three");

		const page = b.table.openRowText("row_two");
		await until(() => page.connection.get().state === "live", "the page");
		page.doc.transact(() => sourceOf(page.doc).insert(0, "What it is about\n"), page.localOrigin);
		await until(async () => (await read(id, { address: "row:row_two" })).content.includes("What it is about"), "the page at the agent");
		page.close();

		expect((await ask(owner, "GET", `${DOCUMENTS}/${id}/export?format=md`)).status).toBe(422);
		expect((await ask(owner, "DELETE", `${DOCUMENTS}/${id}`)).status).toBe(204);
		for (const { session } of [a, b]) await until(() => session.connection.get().error?.code === "deleted", "the windows to end");
		expect((await agent(id, "read", {})).status).toBe(404);
	});

	it("goes on after the object had time to sleep", async () => {
		const { id } = await create();
		const { session, table } = await open(owner, id);
		const { names } = watch(table);
		await edit(table, rowsOf(table, "one"));
		const states: string[] = [];
		session.connection.subscribe(() => states.push(session.connection.get().state));
		// An idle object sleeps after about 10 s. The tests in workerd force it; here nobody can tell whether it did.
		await new Promise((resolve) => setTimeout(resolve, 14_000));
		await script(id, 'doc.insert({Name:"two"})');
		await until(() => names() === "one,two", "the change after the pause");
		expect(states).not.toContain("reconnecting");
	});

	it("ends for a window that is signed out, and goes on for the others", async () => {
		const { id } = await create();
		const leaving = await signIn(tenant(), stack.password);
		const [stays, leaves] = [await open(owner, id), await open(leaving, id)];
		const { names } = watch(stays.table);
		expect((await ask(leaving, "POST", "/api/v1/logout", {})).status).toBe(200);
		await until(() => leaves.session.connection.get().error?.code === "unauthorized", "the signed-out window to end");
		await until(() => stays.session.connection.get().state === "live", "the other one to go on");
		await edit(stays.table, rowsOf(stays.table, "one"));
		await until(() => names() === "one", "its edit");
	});
});

describe("100,000 rows and 30 columns", () => {
	it("open, sort, filter, group, and change for the owner and an agent at the same time", async () => {
		const { id } = await create("Large");
		const { table } = await open(owner, id);
		const times: string[] = [];
		const time = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
			const start = performance.now();
			const result = await run();
			times.push(`${what.padEnd(52)} ${(performance.now() - start).toFixed(0).padStart(6)} ms`);
			return result;
		};
		const load = loadavg()[0]!.toFixed(1);
		await time("seed over the live connection", () => seedTable(table, 100_000, 30));
		const { columns } = table.schema.get()!;
		const [name, number, status] = [columns[0]!, columns.find(({ type }) => type === "number")!, columns.find(({ type }) => type === "select")!];

		const second = await time("connect a second window", () => open(token, id));
		const show = (what: string, input: TableQueryInput, on = second.table) =>
			time(what, async () => {
				const query = on.openQuery(input);
				query.setWindow(0, 100);
				await until(() => query.state.get().status === "ready" && (query.state.get().total === 0 || query.rows.get().at(0) !== undefined), what);
				return query;
			});
		const all = await show("open in manual order", { definition: {} });
		expect(all.state.get().total).toBe(100_000);
		await time("jump to the middle", async () => {
			all.setWindow(50_000, 50_100);
			await until(() => all.rows.get().at(50_099) !== undefined, "the middle");
		});
		expect(all.rows.get().at(50_000)?.cells[name.id]).toBe("Row 50001");
		const sorted = await show("sort by a number", { definition: { sorts: [{ columnId: number.id, direction: "asc" }] } });
		(await show("sort by a text, the first time", { definition: { sorts: [{ columnId: name.id, direction: "desc" }] } })).close();
		const filtered = await show("filter by a number", { definition: { filter: { columnId: number.id, type: "number", op: "lt", value: 1_000 } } });
		expect(filtered.state.get().total).toBeGreaterThan(1_000);
		const grouped = await show("group by a select", { definition: { group: { columnId: status.id } } });
		expect(grouped.state.get().groups).toHaveLength(6);
		(await show("search all columns, the first time", { definition: {}, search: "zurich" })).close();
		(await show("search all columns, again", { definition: {}, search: "berlin" })).close();

		await time("an edit of the owner, until it is confirmed", () => edit(table, set(table, "row_0050001", "Mine")));
		await until(() => all.rows.get().at(50_000)?.cells[name.id] === "Mine", "the edit in the other window");
		const { seen, next } = await time("a read of the agent, first part", () => read(id));
		expect(next).toBeDefined();

		// The owner writes all the time the script of the agent runs, into another column: the same cells would be a conflict.
		const other = columns[6]!;
		let running = true;
		let slowest = 0;
		const patch = time("a script of the agent over 100,000 rows", () => script(id, `return doc.rows({"${number.name}":{lt:4000}}).set({"${name.name}":"By Ada"})`, { seen })).finally(() => (running = false));
		let edits = 0;
		while (running) {
			const start = performance.now();
			await edit(table, [{ op: "cells.set", rows: [{ rowId: `row_${String(90_000 + ++edits).padStart(7, "0")}`, cells: { [other.id]: `Owner ${edits}` } }] }]);
			slowest = Math.max(slowest, performance.now() - start);
		}
		const answer = await patch;
		times.push(`${`slowest of ${edits} edits of the owner meanwhile`.padEnd(52)} ${slowest.toFixed(0).padStart(6)} ms`);
		const { changed } = answer.result.value as { changed: number };
		expect(changed).toBeGreaterThan(20_000);
		await until(() => sorted.rows.get().at(0)?.cells[name.id] === "By Ada", "the script in the open query");
		await time("take the script back", async () => expect(await second.session.revertChange(answer.changeId!)).toMatchObject({ ok: true }));
		await until(() => sorted.rows.get().at(0)?.cells[name.id] !== "By Ada", "the old values");
		console.log(`100,000 rows x 30 columns, local workerd, load ${load} to ${loadavg()[0]!.toFixed(1)}\n${times.join("\n")}`);
	}, 280_000);
});

/** This restarts the Workers, so it comes last. */
it("keeps a table when the Workers start again", async () => {
	const { id } = await create();
	const { session, table } = await open(owner, id);
	await edit(table, rowsOf(table, "one"));
	const { changeId } = await script(id, 'doc.insert({Name:"two"})');
	await stack.stop();
	await until(() => session.connection.get().state !== "live", "the connection to drop");
	await stack.start();
	for (const who of [owner, token, node]) {
		who.base = tenant();
		if (who.headers.origin) who.headers.origin = stack.origin;
	}
	const again = await open(owner, id);
	const { names } = watch(again.table);
	await until(() => names() === "one,two", "the rows");
	expect(await again.session.revertChange(changeId!)).toEqual({ ok: true, kept: { rows: 0, cells: 0, pages: 0, other: 0 } });
	await until(() => names() === "one", "the revert");
});
