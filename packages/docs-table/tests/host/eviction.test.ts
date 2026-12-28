/** Ranges after the server forgot the orders: repeated when the whole order is still the same one, refused otherwise. */
import { isStaleRevision, type TableOp, type TableQuery, type TableQueryInput } from "@pika/documents/table";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ada, ALL, BOARD, codeOf, COUNT, ID, ids, insert, NAME, names, opened, pass, rowId, type Setup, set, setup, SORTED, STATUS } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});
async function start(input: TableQueryInput = ALL, count = 20) {
	made = await setup(count);
	const first = await made.open();
	const query = await opened(first.table, input);
	return { ...made, server: () => made!.tables.table(ID), agent: made.tables.tableAgent(ada), ...first, query };
}
type World = Awaited<ReturnType<typeof start>>;
const at = (query: TableQuery, from: number, to: number, groupKey?: string) => ({ queryId: query.id, revision: query.state.get().revision, from, to, ...(groupKey !== undefined && { groupKey }) });
const cell = (world: World, i: number, column = NAME) => world.server().reads.rowMessages([rowId(i)])[0]!.row?.cells[column];
const clear = (query: TableQuery, from = 1, to = 3): TableOp => ({ op: "range.clear", range: { ...at(query, from, to), columnIds: [NAME] } });
const FILTERED: TableQueryInput = { definition: { filter: { columnId: STATUS, type: "select", op: "any_of", value: ["opt_a"] } } };

describe("the first range after an eviction", () => {
	it("is done, whatever it does, once, and is one step to undo", async () => {
		const ops: [string, (query: TableQuery) => TableOp, unknown[]][] = [
			["clear", clear, ["n0", undefined, undefined, "n3"]],
			["set", (query) => ({ op: "range.set", range: { ...at(query, 1, 3), columnIds: [NAME] }, values: [["a"], ["b"]] }), ["n0", "a", "b", "n3"]],
			["fill", (query) => ({ op: "range.fill", range: { ...at(query, 1, 3), columnIds: [NAME] }, source: { from: 0, to: 1 } }), ["n0", "n0", "n0", "n3"]],
			["delete", (query) => ({ op: "range.delete_rows", range: at(query, 1, 3) }), ["n0", undefined, undefined, "n3"]],
		];
		for (const [what, op, wanted] of ops) {
			const world = await start();
			const { revision } = world.query.state.get();
			const before = world.server().reads.revision;
			world.tables.hibernate(ID);
			const edit = world.table.edit([op(world.query)]);
			const shown = names(world.query, 0, 4);
			await pass(1_000);
			expect(await edit.result, what).toMatchObject({ ok: true, rows: 2 });
			expect([0, 1, 2, 3].map((i) => cell(world, i)), what).toEqual(wanted);
			expect(world.server().reads.revision, what).toBe(before + 1);
			expect(names(world.query, 0, 4), what).toEqual(shown);
			if (what === "clear") expect(world.query.state.get().revision).toBe(revision);
			void world.table.undo();
			await pass(1_000);
			expect([0, 1, 2, 3].map((i) => cell(world, i)), what).toEqual(["n0", "n1", "n2", "n3"]);
			world.close();
		}
	});
	it("reads what is copied, and finds a row", async () => {
		const world = await start(ALL, 400);
		world.tables.hibernate(ID);
		const reading = world.table.readRange({ ...at(world.query, 1, 3), columnIds: [NAME] });
		// Cut: the copy has the cells from before.
		const cut = world.table.edit([clear(world.query)]);
		await pass(1_000);
		expect(await reading).toEqual([{ rowId: rowId(1), values: ["n1"] }, { rowId: rowId(2), values: ["n2"] }]);
		expect(await cut.result).toMatchObject({ ok: true });
		world.tables.hibernate(ID);
		const finding = world.query.indexOf(rowId(300));
		await pass(1_000);
		expect(await finding).toEqual({ rowId: rowId(300), index: 300 });
	});
	it("is done in a sorted, a filtered, and a grouped query, and on an old version", async () => {
		for (const [input, group] of [[SORTED], [FILTERED], [BOARD, true]] as const) {
			const world = await start(input);
			const key = group ? world.query.state.get().groups![0]!.key : undefined;
			if (key !== undefined) world.query.setWindow(0, 10, key);
			await pass();
			const wanted = ids(world.query, 1, 3, key);
			world.tables.hibernate(ID);
			const edit = world.table.edit([{ op: "range.set", range: { ...at(world.query, 1, 3, key), columnIds: [COUNT] }, values: [[7]] }]);
			await pass(1_000);
			expect(await edit.result).toMatchObject({ ok: true, rows: 2 });
			expect(world.server().reads.query({ limit: 500 }).rows.filter((row) => row.cells.Count === 7).map((row) => row.id).sort()).toEqual([...wanted].sort());
			world.close();
		}
		const world = await start();
		const naming = world.session.createVersion("v");
		await pass();
		const opening = naming.then((version) => world.session.openVersion(version.id));
		await pass();
		const { table } = await opening;
		const old = await opened(table!);
		world.table.edit(insert("row_new", null));
		await pass();
		world.tables.hibernate(ID);
		const reading = table!.readRange({ ...at(old, 0, 1), columnIds: [NAME] });
		await pass(1_000);
		expect(await reading).toEqual([{ rowId: rowId(0), values: ["n0"] }]);
	});

	const changes: [string, TableQueryInput, (world: World) => void, boolean][] = [
		["a cell that decides nothing", SORTED, (w) => w.agent.editRows(ID, [{ update: rowId(1), cells: { Count: 5 }, expected: { Count: 0.01 } }]), true],
		["a sorted cell that keeps its place", SORTED, (w) => w.agent.editRows(ID, [{ update: rowId(1), cells: { Name: "n1!" }, expected: { Name: "n1" } }]), true],
		["a sorted cell that moves its row", SORTED, (w) => w.agent.editRows(ID, [{ update: rowId(1), cells: { Name: "zz" }, expected: { Name: "n1" } }]), false],
		["a row far below the window", ALL, (w) => w.agent.editRows(ID, [{ insert: { Name: "x" }, after: rowId(19) }]), false],
		["a row the filter leaves out", FILTERED, (w) => w.agent.editRows(ID, [{ insert: { Name: "x", Status: "Done" } }]), true],
		["a row that no longer fits the filter", FILTERED, (w) => w.agent.editRows(ID, [{ update: rowId(18), cells: { Status: "Done" }, expected: { Status: "Open" } }]), false],
		["a card in another group", BOARD, (w) => w.agent.editRows(ID, [{ update: rowId(18), cells: { Status: "Done" }, expected: { Status: "Open" } }]), false],
		["a deleted row", ALL, (w) => w.agent.editRows(ID, [{ delete: rowId(19), expected: { Name: "n19" } }]), false],
		["a new column", ALL, (w) => w.agent.editSchema(ID, [{ op: "add_column", name: "Notes", type: "text" }]), true],
	];
	it.each(changes)("after the change of an agent meanwhile: %s", async (_what, input, change, same) => {
		for (const [before, held] of [[true, true], [false, true], [true, false], [false, false]]) {
			const world = await start(input);
			const release = held ? world.query.hold() : () => {};
			const group = world.query.state.get().groups?.[0]?.key;
			if (group !== undefined) world.query.setWindow(0, 10, group);
			await pass();
			const target = ids(world.query, 0, 2, group);
			if (before) world.tables.hibernate(ID);
			change(world);
			if (!before) world.tables.hibernate(ID);
			const edit = world.table.edit([{ op: "range.set", range: { ...at(world.query, 0, 2, group), columnIds: [COUNT] }, values: [[7]] }]);
			await pass(1_000);
			const result = await edit.result;
			const done = world.server().reads.query({ limit: 500 }).rows.filter((row) => row.cells.Count === 7).map((row) => row.id).sort();
			// A held order comes back.
			if (same || held) expect([result.ok, done]).toEqual([true, [...target].sort()]);
			else {
				expect([result.ok, done]).toEqual([false, []]);
				expect(!result.ok && isStaleRevision(result.error)).toBe(true);
				expect(!result.ok && result.error.message).toMatch(/select them again/);
			}
			release();
			await pass(1_000);
			expect(world.session.connection.get().unsavedUpdates).toBe(0);
			world.close();
		}
	});
	it("is done after own inserts, moves, and cells, also of rows that stay for the caret or not", async () => {
		const world = await start(SORTED);
		world.table.edit(insert("row_new", rowId(0), "n00"));
		world.table.edit(set(rowId(1), "n1a"));
		await pass(1_000);
		const target = ids(world.query, 1, 3);
		world.tables.hibernate(ID);
		const edit = world.table.edit([{ op: "range.set", range: { ...at(world.query, 1, 3), columnIds: [COUNT] }, values: [[7]] }]);
		await pass(1_000);
		expect(await edit.result).toMatchObject({ ok: true });
		expect(world.server().reads.query({ limit: 500 }).rows.filter((row) => row.cells.Count === 7).map((row) => row.id).sort()).toEqual([...target].sort());
		// The row with the caret stays at a place that nobody can know after the eviction.
		world.query.pin(rowId(0));
		world.table.edit(set(rowId(0), "zz"));
		await pass(1_000);
		expect(world.query.rows.get().byId(rowId(0))?.moved).toBe(true);
		world.tables.hibernate(ID);
		const refused = world.table.edit([clear(world.query, 0, 1)]);
		await pass(1_000);
		const result = await refused.result;
		expect(!result.ok && isStaleRevision(result.error)).toBe(true);
	});
	it("survives a second eviction, and a line that breaks", async () => {
		const world = await start();
		world.tables.setDelay(100);
		world.tables.hibernate(ID);
		const edit = world.table.edit([clear(world.query)]);
		await pass(250);
		// The subscription is on its way, or the edit for the second time.
		world.tables.hibernate(ID);
		await pass(150);
		world.tables.hibernate(ID);
		await pass(3_000);
		expect(await edit.result).toMatchObject({ ok: true });
		expect([0, 1, 2, 3].map((i) => cell(world, i))).toEqual(["n0", undefined, undefined, "n3"]);

		const before = world.server().reads.revision;
		const again = world.table.edit([{ op: "range.set", range: { ...at(world.query, 1, 3), columnIds: [NAME] }, values: [["x"]] }]);
		// It arrives, and the answer does not.
		await pass(120);
		world.tables.setOnline(false);
		world.tables.hibernate(ID);
		await pass(10);
		world.tables.setOnline(true);
		await pass(5_000);
		expect(await again.result).toMatchObject({ ok: true });
		expect(world.server().reads.revision).toBe(before + 1);
		expect(cell(world, 1)).toBe("x");
	});
	it("is not done over what the owner did after it", async () => {
		const world = await start();
		world.tables.setDelay(50);
		world.tables.hibernate(ID);
		const edit = world.table.edit([clear(world.query)]);
		const later = world.table.edit(set(rowId(1), "typed"));
		await pass(2_000);
		expect(await later.result).toMatchObject({ ok: true });
		const result = await edit.result;
		expect(!result.ok && isStaleRevision(result.error)).toBe(true);
		expect([cell(world, 1), cell(world, 2), ...names(world.query, 1, 3)]).toEqual(["typed", "n2", "typed", "n2"]);
		// Taken back while it was on its way.
		world.tables.hibernate(ID);
		const undone = world.table.edit([clear(world.query)]);
		void world.table.undo();
		await pass(2_000);
		expect((await Promise.race([undone.result, Promise.resolve({ ok: "open" })])).ok).toBe(false);
		expect([cell(world, 1), cell(world, 2)]).toEqual(["typed", "n2"]);
		// Two ranges in a row, and typing while the first one waits.
		world.tables.hibernate(ID);
		const two = [world.table.edit([clear(world.query)]), world.table.edit([{ op: "range.set", range: { ...at(world.query, 2, 4), columnIds: [NAME] }, values: [["second"]] }])];
		await pass(120);
		const typed = world.table.edit(set(rowId(1), "last"));
		await pass(3_000);
		const results = await Promise.all([typed, ...two].map((e) => Promise.race([e.result, Promise.resolve({ ok: "open" })])));
		expect(cell(world, 1)).toBe("last");
		expect(names(world.query, 0, 4)).toEqual([0, 1, 2, 3].map((i) => cell(world, i) ?? ""));
		expect(results.map((result) => result.ok)).toEqual([true, true, true]);
		expect(world.session.connection.get().unsavedUpdates).toBe(0);
	});
	it("gives the reason when a filter or a view is gone", async () => {
		const world = await start();
		world.tables.hibernate(ID);
		world.agent.editSchema(ID, [{ op: "add_view", name: "Two", type: "table" } as never, { op: "delete_view", view: "All", expectedName: "All" } as never]);
		expect(world.server().reads.schema.views.map((view) => view.name)).toEqual(["Two"]);
		const edit = world.table.edit([clear(world.query)]);
		const reading = codeOf(world.table.readRange({ ...at(world.query, 0, 1), columnIds: [NAME] }));
		await pass(3_000);
		expect((await edit.result).ok).toBe(false);
		expect(await reading).not.toBe("no error");
		expect([0, 1, 2].map((i) => cell(world, i))).toEqual(["n0", "n1", "n2"]);
		expect(world.session.connection.get().unsavedUpdates).toBe(0);
	});
});
