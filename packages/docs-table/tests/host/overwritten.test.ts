/** The changes of agents that the owner wrote over: still pending, but marked. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRowEdit, CellValue } from "@pika/documents/table";
import { ada, bob, COUNT, ID, insert, loadText, NAME, opened, pass, rowId, type Setup, set, setup, STATUS } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});
async function start(count = 20) {
	made = await setup(count);
	const { tables } = made;
	const first = await made.open();
	return {
		...made,
		...first,
		server: () => tables.table(ID),
		/** Cells of rows by an agent, by the names of the columns. */
		write(changeId: string, cells: Record<number, Record<string, CellValue>>, agent = ada, more: AgentRowEdit[] = []) {
			const writer = tables.tableAgent(agent);
			const edits = Object.entries(cells).map(([i, values]): AgentRowEdit => {
				const now = writer.row(ID, { row: rowId(Number(i)) }).row.cells;
				return { update: rowId(Number(i)), cells: values as never, expected: Object.fromEntries(Object.keys(values).map((name) => [name, now[name] ?? null])) };
			});
			expect(writer.editRows(ID, [...edits, ...more], { changeId })).toMatchObject({ ok: true });
		},
		/** The ids of the marked changes, as a client and as the server have them. */
		async replaced() {
			await pass(1_000);
			const marked = first.session.changes.get().filter((change) => change.replaced);
			expect(marked.map(({ status }) => status)).toEqual(marked.map(() => "pending"));
			expect(tables.table(ID).changes()).toEqual(first.session.changes.get());
			return marked.map(({ id }) => id);
		},
		async edit(ops: Parameters<typeof first.table.edit>[0]) {
			const { result } = first.table.edit(ops);
			await pass(1_000);
			expect(await result).toMatchObject({ ok: true });
		},
		async undo() {
			void first.table.undo();
			await pass(1_000);
		},
		async redo() {
			void first.table.redo();
			await pass(1_000);
		},
	};
}

describe("a change of an agent", () => {
	it("is marked while the owner's later values stand in all its cells", async () => {
		const world = await start();
		world.write("chg_a", { 1: { Name: "a", Count: 5 } });
		expect(await world.replaced()).toEqual([]);
		await world.edit(set(rowId(1), "mine"));
		expect(await world.replaced()).toEqual([]);
		await world.edit(set(rowId(1), 7, COUNT));
		expect(await world.replaced()).toEqual(["chg_a"]);
		await world.undo();
		expect(await world.replaced()).toEqual([]);
		await world.redo();
		expect(await world.replaced()).toEqual(["chg_a"]);
		// The value of the agent again, typed by the owner.
		await world.edit(set(rowId(1), "a"));
		expect(await world.replaced()).toEqual([]);
		expect(world.session.changes.get()[0]).not.toHaveProperty("replaced");
	});
	it("is told again only when the mark comes or goes", async () => {
		const world = await start();
		world.write("chg_a", { 1: { Name: "a" } });
		await pass(1_000);
		let told = 0;
		world.session.changes.subscribe(() => told++);
		for (const [value, times] of [["one", 1], ["two", 1], ["a", 2], ["three", 3]] as const) {
			await world.edit(set(rowId(1), value));
			await world.edit(set(rowId(2), value));
			expect([value, told]).toEqual([value, times]);
		}
	});
	it("is not marked by the same value, nor by another agent", async () => {
		const world = await start();
		world.write("chg_a", { 1: { Name: "a" } });
		await world.edit(set(rowId(1), "a"));
		expect(await world.replaced()).toEqual([]);
		world.write("chg_b", { 1: { Name: "b" } }, bob);
		expect(await world.replaced()).toEqual([]);
		await world.edit(set(rowId(1), "mine"));
		expect(await world.replaced()).toEqual(["chg_a", "chg_b"]);
		// The value of the other agent is there again.
		await world.undo();
		expect(await world.replaced()).toEqual([]);
		await world.redo();
		world.write("chg_c", { 1: { Name: "c" } });
		expect(await world.replaced()).toEqual([]);
		void world.session.revertChange("chg_c");
		expect(await world.replaced()).toEqual(["chg_a", "chg_b"]);
	});
	it("is judged in the same way after a later change of the same cell was kept", async () => {
		const world = await start();
		world.write("chg_a", { 1: { Name: "a" }, 2: { Name: "a" } });
		world.write("chg_b", { 1: { Name: "b" } }, bob);
		await pass(1_000);
		world.session.keepChange("chg_b");
		await world.edit(set(rowId(2), "mine"));
		expect(await world.replaced()).toEqual([]);
		await world.edit(set(rowId(1), "mine"));
		expect(await world.replaced()).toEqual(["chg_a"]);
		await world.undo();
		expect(await world.replaced()).toEqual([]);
	});
	it("is never marked when it did more than write cells", async () => {
		const world = await start();
		const agent = world.tables.tableAgent(ada);
		const { sourceOf } = await loadText();
		world.write("chg_insert", { 1: { Name: "a" } }, ada, [{ insert: { Name: "new" } }]);
		world.write("chg_delete", { 2: { Name: "a" } }, ada, [{ delete: rowId(12), expected: { Name: "n12" } }]);
		const page = world.table.openRowText(rowId(3));
		await pass();
		page.doc.transact(() => sourceOf(page.doc).insert(0, "first\n"), page.localOrigin);
		await pass(1_000);
		const [, address, base] = /@(\S+) ~(\S+)\nfirst/.exec(agent.row(ID, { row: rowId(3) }).page!.content)!;
		world.write("chg_page", { 3: { Name: "a" } }, ada, [{ page: rowId(3), ops: [{ op: "replace", address: address!, base: base!, content: "second" }] }]);
		expect(agent.editRows(ID, [{ update: rowId(4), cells: { Status: "Later" }, expected: { Status: "Open" } }], { changeId: "chg_option", createOptions: true })).toMatchObject({ ok: true });
		world.write("chg_cells", { 5: { Name: "a" } });
		for (const i of [1, 2, 3, 5]) await world.edit(set(rowId(i), "mine"));
		await world.edit(set(rowId(4), "opt_b", STATUS));
		expect(await world.replaced()).toEqual(["chg_cells"]);
	});
	it("loses the mark when it is kept or reverted", async () => {
		const world = await start();
		world.write("chg_a", { 1: { Name: "a" } });
		world.write("chg_b", { 2: { Name: "b" } });
		await world.edit([...set(rowId(1), "mine"), ...set(rowId(2), "mine")]);
		expect(await world.replaced()).toEqual(["chg_a", "chg_b"]);
		world.session.keepChange("chg_a");
		const reverting = world.session.revertChange("chg_b");
		await pass(1_000);
		// Nothing of it is left to take back.
		expect(await reverting).toMatchObject({ ok: false, reason: "conflict" });
		expect(await world.replaced()).toEqual(["chg_b"]);
		expect(world.session.changes.get()[0]).toMatchObject({ id: "chg_a", status: "kept" });
		expect(world.session.changes.get()[0]).not.toHaveProperty("replaced");
	});
	it("stays right over evictions and for a repeated call", async () => {
		const world = await start();
		world.write("chg_a", { 1: { Name: "a" } });
		world.tables.hibernate(ID);
		await world.edit(set(rowId(1), "mine"));
		expect(await world.replaced()).toEqual(["chg_a"]);
		world.tables.hibernate(ID);
		expect(world.server().changes()).toMatchObject([{ id: "chg_a", replaced: true }]);
		expect(world.tables.tableAgent(ada).editRows(ID, [{ update: rowId(1), cells: { Name: "a" }, expected: { Name: "n1" } }], { changeId: "chg_a" })).toMatchObject({ ok: true });
		expect(await world.replaced()).toEqual(["chg_a"]);
		await world.undo();
		expect(await world.replaced()).toEqual([]);
	});
	it("follows a restored version, there and back", async () => {
		const world = await start();
		const naming = world.session.createVersion("before");
		await pass(1_000);
		const before = await naming;
		world.write("chg_a", { 1: { Name: "a" } });
		await pass(1_000);
		void world.session.restoreVersion(before.id);
		expect(await world.replaced()).toEqual(["chg_a"]);
		const auto = world.server().listVersions().items.find((version) => version.kind === "auto" && version.id !== "ver_initial")!;
		void world.session.restoreVersion(auto.id);
		expect(await world.replaced()).toEqual([]);
	});
	it("follows ranges, also those that the log has in blocks, and deleted rows", async () => {
		const world = await start(6_000);
		const query = await opened(world.table);
		world.write("chg_a", Object.fromEntries(Array.from({ length: 300 }, (_, i) => [i, { Name: "a", Count: 1 }])));
		world.write("chg_out", { 5999: { Name: "a" } });
		await pass(1_000);
		const clear = (from: number, to: number, columnIds: string[]) => ({ op: "range.clear" as const, range: { queryId: query.id, revision: query.state.get().revision, from, to, columnIds } });
		await world.edit([clear(0, 5_990, [NAME])]);
		expect(await world.replaced()).toEqual([]);
		await world.edit([clear(0, 300, [COUNT])]);
		expect(await world.replaced()).toEqual(["chg_a"]);
		await world.edit([{ op: "rows.delete", rowIds: [rowId(5_999)] }]);
		expect(await world.replaced()).toEqual(["chg_a"]);
		await world.edit(insert("row_new", null));
		expect(await world.replaced()).toEqual(["chg_a"]);
	});
});
