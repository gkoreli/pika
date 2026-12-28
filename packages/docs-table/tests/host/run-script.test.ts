/** Scripts of agents, with plain functions in place of the interpreter. */
import { DocumentError } from "@pika/documents";
import { rowAnchor } from "@pika/documents/table";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ScriptOutcome, TableScript } from "../../src/host/index.ts";
import { SCRIPT_OUTPUT_CHARS } from "../../src/host/index.ts";
import { ada, bob, ID, insert, names, opened, pass, rowId, type Setup, set, setup } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});
async function start(count = 20) {
	made = await setup(count);
	const { session, table } = await made.open();
	const query = await opened(table);
	const server = made.tables.table(ID);
	const run = (script: TableScript, more: object = {}): ScriptOutcome => server.runScript({ agent: ada, turnId: "t1", changeId: "chg_script", ...more }, script);
	/** Everything the server has. */
	const state = () => JSON.stringify([server.reads.query({ limit: 500 }), server.reads.schema, server.reads.revision, server.changes(), server.threads(), server.summary(), server.listVersions()]);
	/** With a comment that was sent to the agent. */
	const comment = async () => {
		const thread = session.createThread(rowAnchor(rowId(1), { quote: "q", label: "l" }), "Why?");
		await pass();
		const sending = session.sendThreads({ threadIds: [thread.id], to: ada });
		await pass();
		await sending;
		return thread.id;
	};
	/** The client notices nothing but the values. */
	const undisturbed = async (revision = query.state.get().revision) => {
		await pass(1_000);
		expect(query.state.get()).toMatchObject({ status: "ready", revision });
		table.edit(set(rowId(9), "still live"));
		await pass();
		expect(names(query, 9, 10)).toEqual(["still live"]);
	};
	return { ...made, session, table, query, server, run, state, comment, undisturbed };
}
const update = (id: string, name: string, before: string) => ({ update: id, cells: { Name: name }, expected: { Name: before } });

it("reads what it wrote, and is one change with output and replies", async () => {
	const { run, server, session, query, comment } = await start();
	const threadId = await comment();
	let began = 0;
	const outcome = run((table) => {
		began = table.revision;
		expect(table.timeZone).toBe("UTC");
		expect(table.comments()).toMatchObject([{ id: threadId, address: `row:${rowId(1)}`, messages: [{ text: "Why?" }] }]);
		table.editRows([update(rowId(1), "one", "n1"), { insert: { Name: "new" }, page: "Its page" }]);
		table.editSchema([{ op: "add_column", name: "Notes", type: "text" }]);
		const [patched] = table.patch([{ where: { filter: { column: "Name", op: "contains", value: "n1" } }, set: { Notes: "found" } }]);
		const { total } = table.query({ filter: { column: "Notes", op: "is", value: "found" } });
		expect(total).toBe(patched!.matched);
		return { output: JSON.stringify({ total }), replies: [{ threadId, text: "Done" }] };
	});
	if (!outcome.ok) throw new Error("refused");
	expect(outcome).toMatchObject({ output: '{"total":10}', revision: server.reads.revision, change: { id: "chg_script", turnId: "t1", status: "pending", revertible: true } });
	expect(outcome.revision).toBeGreaterThan(began);
	expect(outcome).not.toHaveProperty("repeated");
	expect(outcome.change!.summary).toBe("By script: added 1 row, changed 11 rows, changed columns or views");
	expect(outcome.change!.anchors.length).toBeGreaterThan(0);
	await pass(1_000);
	expect(session.changes.get()).toHaveLength(1);
	expect(session.threads.get()[0]!.messages.at(-1)).toMatchObject({ id: "chg_script:0", text: "Done", author: { kind: "agent" } });
	expect(names(query, 1, 2)).toEqual(["one"]);
	const reverting = session.revertChange("chg_script");
	await pass(1_000);
	expect(await reverting).toEqual({ ok: true, kept: { rows: 0, cells: 0, pages: 0, other: 0 } });
	expect(server.reads.schema.columns).toHaveLength(3);
	expect(server.reads.rowCount).toBe(20);
	expect(names(query, 1, 2)).toEqual(["n1"]);
	// The reply is a message like any other.
	expect(session.threads.get()[0]!.messages).toHaveLength(2);
});

it("is refused as a whole by the engine, with nothing left and queries that go on", async () => {
	const world = await start();
	const threadId = await world.comment();
	world.run((table) => (table.editRows([update(rowId(2), "x", "n2")]), { output: "" }), { changeId: "chg_before" });
	await pass(1_000);
	const [before, { revision }] = [world.state(), world.query.state.get()];
	const refused = world.run((table) => {
		table.editRows([update(rowId(1), "one", "n1")]);
		try {
			table.editRows([update(rowId(3), "y", "wrong")]);
		} catch {
			// A script that goes on is refused all the same.
		}
		return { output: "never", replies: [{ threadId, text: "never" }] };
	});
	expect(refused).toMatchObject({ ok: false, refusal: { part: "rows", call: 1, refused: [{ index: 0, code: "conflict" }] }, revision: world.server.reads.revision });
	expect(world.run(() => ({ output: "" }), { expectedRevision: 1 })).toMatchObject({ ok: false, refusal: { part: "revision", revision: world.server.reads.revision } });
	expect(world.state()).toBe(before);
	await world.undisturbed(revision);
});

it("comes to nothing when it throws, answers too much, or replies where it cannot", async () => {
	const world = await start();
	const threadId = await world.comment();
	// The version before the first script is recorded in any case.
	expect(() => world.run(() => { throw new Error("mine"); })).toThrow("mine");
	const [before, { revision }] = [world.state(), world.query.state.get()];
	const write = (rest: () => ReturnType<TableScript>): TableScript => (table) => {
		table.editRows([update(rowId(1), "one", "n1"), { insert: { Name: "x" }, page: "page" }]);
		return rest();
	};
	expect(() => world.run(write(() => { throw new RangeError("mine"); }))).toThrow(RangeError);
	expect(() => world.run(write(() => ({ output: "x".repeat(SCRIPT_OUTPUT_CHARS + 1) })))).toThrow(/at most 8000/);
	expect(() => world.run(write(() => ({ output: "", replies: [{ threadId, text: "good" }, { threadId: "thr_none", text: "bad" }] })))).toThrow(DocumentError);
	expect(() => world.run(write(() => ({}) as never))).toThrow(/output/);
	expect(world.state()).toBe(before);
	await world.undisturbed(revision);
	expect(world.run(write(() => ({ output: "x".repeat(SCRIPT_OUTPUT_CHARS) })))).toMatchObject({ ok: true, change: {} });
});

it("stores replies without a change, and nothing when it only reads", async () => {
	const { run, server, comment, state } = await start();
	const threadId = await comment();
	run(() => ({ output: "" }), { changeId: "chg_first" });
	const before = state();
	expect(run((table) => ({ output: String(table.query({}).total) }))).toEqual({ ok: true, output: "20", revision: server.reads.revision });
	expect(state()).toBe(before);
	const outcome = run(() => ({ output: "said", replies: [{ threadId, text: "Only words" }] }), { changeId: "chg_words" });
	expect(outcome).toEqual({ ok: true, output: "said", revision: server.reads.revision });
	expect(server.changes()).toEqual([]);
	expect(server.threads()[0]!.messages.at(-1)).toMatchObject({ text: "Only words" });
	expect(server.summary().lastAgent).toEqual(ada);
});

it("is not evaluated twice", async () => {
	const { run, server, table } = await start();
	let runs = 0;
	const script: TableScript = (t) => {
		runs++;
		t.editRows([update(rowId(1), "one", "n1")]);
		return { output: `run ${runs}` };
	};
	const first = run(script);
	table.edit(insert("row_later", null));
	await pass();
	expect(server.reads.revision).toBeGreaterThan(first.revision);
	expect(run(script)).toEqual({ ...first, repeated: true });
	expect(runs).toBe(1);
	expect(server.changes()).toHaveLength(1);
	expect(() => run(script, { changeId: "chg_seed" })).toThrow(/no script/);
});

it("leaves no trace of a dry run", async () => {
	const world = await start();
	const threadId = await world.comment();
	const [before, { revision }] = [world.state(), world.query.state.get()];
	const script: TableScript = (table) => {
		table.editRows([update(rowId(1), "one", "n1"), { insert: { Name: "x" }, page: "page" }]);
		return { output: String(table.query({}).total), replies: [{ threadId, text: "Would say" }] };
	};
	expect(world.run(script, { dryRun: true })).toEqual({ ok: true, output: "21", revision: world.server.reads.revision });
	expect(world.run((table) => (table.editRows([update(rowId(1), "a", "b")]), { output: "" }), { dryRun: true })).toMatchObject({ ok: false, refusal: { part: "rows" } });
	expect(() => world.run(() => ({ output: "", replies: [{ threadId: "thr_none", text: "x" }] }), { dryRun: true })).toThrow(DocumentError);
	expect(world.state()).toBe(before);
	await world.undisturbed(revision);
	const real = world.run(script, { agent: bob });
	expect(real).toMatchObject({ ok: true, output: "21", change: { author: { agent: bob } } });
	expect(world.run(script, { dryRun: true })).toMatchObject({ ok: false });
});

it("counts days in the zone it is given", async () => {
	const { run, tables } = await start();
	vi.setSystemTime(Date.UTC(2026, 0, 1, 23, 30));
	const made = tables.tableAgent(ada).editSchema(ID, [{ op: "add_column", name: "Made", type: "created_time" }]);
	expect(made.ok).toBe(true);
	run((table) => (table.editRows([{ insert: { Name: "late" } }]), { output: "" }), { changeId: "chg_late" });
	const today = (timeZone?: string) => {
		const outcome = run((table) => ({ output: `${table.timeZone} ${table.query({ filter: { column: "Made", op: "is", value: "2026-01-02" } }).total}` }), { ...(timeZone && { timeZone }), changeId: "chg_ask", unknown: 1 });
		return outcome.ok && outcome.output;
	};
	expect([today(), today("Asia/Shanghai")]).toEqual(["UTC 0", "Asia/Shanghai 1"]);
	expect(() => today("Mars/Base")).toThrow(/Unknown time zone/);
});

it("tells the owner what the agent says of its script, or else the rows and columns", async () => {
	const { run, server } = await start();
	const edit = (cells: Record<string, string>, more: object) => {
		const outcome = run((table) => (table.patch([{ where: "all", set: cells }]), { output: "" }), more);
		return outcome.ok && outcome.change!.summary;
	};
	expect(edit({ Name: "a" }, { changeId: "chg_a" })).toBe("By script: changed 20 rows in Name");
	expect(edit({ Name: "b" }, { changeId: "chg_b", summary: " Renamed\n  every row " })).toBe("Renamed every row");
	expect(edit({ Name: "c" }, { changeId: "chg_c", summary: "  " })).toBe("By script: changed 20 rows in Name");
	expect(server.changes().at(-1)!.summary).toBe("By script: changed 20 rows in Name");
	expect(() => edit({ Name: "d" }, { changeId: "chg_d", summary: 1 })).toThrow(DocumentError);
});

it("attributes a script version to the agent immediately and leaves no snapshot when a script fails", async () => {
	const world = await start();
	const versionsBefore = world.server.listVersions().items;
	expect(versionsBefore).toHaveLength(1);

	// 1. A script that writes immediately produces a history entry attributed to the agent.
	const ok = world.run((table) => {
		table.editSchema([{ op: "add_column", name: "Total", type: "number" }]);
		table.editRows([{ update: rowId(0), cells: { Total: 42 }, expected: { Total: null } }]);
		return { output: "calculated" };
	}, { changeId: "chg_calc", turnId: "t_calc" });
	expect(ok).toMatchObject({ ok: true });

	const afterScript = world.server.listVersions().items;
	expect(afterScript[0]!.authors).toEqual([{ kind: "agent", agent: ada }]);
	expect(afterScript[1]!.authors).toEqual([{ kind: "owner" }]);
	// Opening the latest version shows the agent's new column; the one below it shows the pre-script table.
	expect(world.server.reads.openVersion(afterScript[0]!.id).schema.columns.map((c) => c.name)).toContain("Total");
	expect(world.server.reads.openVersion(afterScript[1]!.id).schema.columns.map((c) => c.name)).not.toContain("Total");

	// 2. Reverting does not create a duplicate agent snapshot, and a subsequent failed script leaves no snapshot at all.
	const reverting = world.session.revertChange("chg_calc");
	await pass(1_000);
	expect(await reverting).toMatchObject({ ok: true });
	const afterRevert = world.server.listVersions().items;
	expect(afterRevert).toHaveLength(afterScript.length);

	// Failed script: writes one valid cell, then puts a string into numeric Count (refused as a whole).
	const refused = world.run((table) => {
		table.editRows([{ update: rowId(0), cells: { Name: "Hold" }, expected: { Name: "n0" } }]);
		table.editRows([{ update: rowId(0), cells: { Count: "unknown" as never }, expected: { Count: 0 } }]);
		return { output: "never" };
	}, { changeId: "chg_bad_num", turnId: "t_bad_num" });
	expect(refused).toMatchObject({ ok: false });
	expect(world.server.listVersions().items).toEqual(afterRevert);

	// Throwing script and read-only script also leave history untouched.
	expect(() => world.run(() => { throw new Error("boom"); }, { changeId: "chg_throw", turnId: "t_throw" })).toThrow("boom");
	expect(world.server.listVersions().items).toEqual(afterRevert);
	expect(world.run((table) => ({ output: String(table.query({}).total) }), { changeId: "chg_read", turnId: "t_read" })).toMatchObject({ ok: true });
	expect(world.server.listVersions().items).toEqual(afterRevert);
	await world.undisturbed(world.query.state.get().revision);
});
