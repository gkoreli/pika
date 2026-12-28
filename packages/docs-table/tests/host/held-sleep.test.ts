/** An order that is held while the server forgets it: it comes back from the log, or the present one is shown as after any loss. */
import { isStaleRevision, type TableOp, type TableQuery, type TableQueryInput } from "@pika/documents/table";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ada, ALL, BOARD, COUNT, ID, ids, insert, NAME, opened, pass, rowId, type Setup, set, setup, SORTED, STATUS } from "./setup.ts";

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
	const other = await made.open(made.tables.addClient());
	const query = await opened(first.table, input, 40);
	const keys = query.state.get().groups?.map((group) => group.key) ?? [undefined];
	if (keys[0] !== undefined) for (const key of keys) query.setWindow(0, 40, key);
	const release = query.hold();
	await pass(100);
	const server = () => made!.tables.table(ID);
	return { ...made, server, agent: made.tables.tableAgent(ada), ...first, other: other.table, query, keys, release, sleep: () => made!.tables.hibernate(ID) };
}
type World = Awaited<ReturnType<typeof start>>;
const shown = ({ query, keys }: World) => ({ ids: keys.map((key) => ids(query, 0, 40, key)), revision: query.state.get().revision, total: query.state.get().total });
const waiting = ({ query }: World) => query.state.get().waiting.count;
const range = (query: TableQuery, from: number, to: number, value: number): TableOp => ({
	op: "range.set", range: { queryId: query.id, revision: query.state.get().revision, from, to, columnIds: [COUNT] }, values: [[value]],
});
const marked = (world: World, value: number) => world.server().reads.query({ limit: 500 }).rows.filter((row) => row.cells.Count === value).map((row) => row.id).sort();
/** The server does not wake by itself, and does not sleep while it has news to tell. */
const wake = ({ other }: World) => void other.edit(set(rowId(3), 0.5, COUNT));
const above = ({ agent }: World, name = "theirs") => void agent.editRows(ID, [{ insert: { Name: name, Status: "Open" }, before: rowId(0) }]);

describe("a held order after a sleep", () => {
	it("stays, and the changes of others wait, whenever they came", async () => {
		for (const when of ["before", "after", "both"]) {
			const world = await start();
			const before = shown(world);
			if (when !== "after") above(world);
			await pass(1_000);
			world.sleep();
			if (when !== "before") above(world, "second");
			else wake(world);
			await pass(1_500);
			expect(shown(world), when).toEqual(before);
			expect(waiting(world), when).toBe(when === "both" ? 2 : 1);
			world.release();
			await pass(1_500);
			expect(world.query.state.get()).toMatchObject({ total: before.total + (when === "both" ? 2 : 1), waiting: { count: 0 } });
			expect(ids(world.query, 0, 20)).toEqual(world.rows().slice(0, 20));
			world.close();
		}
	});
	const changes: [string, TableQueryInput, (world: World) => void][] = [
		["a row that moves", ALL, (w) => void w.other.edit([{ op: "rows.move", rowIds: [rowId(18)], place: "start" }])],
		["a sorted cell", SORTED, (w) => void w.agent.editRows(ID, [{ update: rowId(1), cells: { Name: "zz" }, expected: { Name: "n1" } }])],
		["a card in another group", BOARD, (w) => void w.agent.editRows(ID, [{ update: rowId(4), cells: { Status: "Done" }, expected: { Status: "Open" } }])],
		["a group that gets empty", { definition: { group: { columnId: STATUS } } }, (w) => void w.agent.editRows(ID, Array.from({ length: 10 }, (_, i) => ({ update: rowId(2 * i), cells: { Status: "Done" }, expected: { Status: "Open" } })))],
		["a filter that a row leaves", { definition: { filter: { columnId: NAME, type: "text", op: "contains", value: "n" } } }, (w) => void w.agent.editRows(ID, [{ update: rowId(1), cells: { Name: "zz" }, expected: { Name: "n1" } }])],
		["a deleted row", ALL, (w) => void w.other.edit([{ op: "rows.delete", rowIds: [rowId(1)] }])],
	];
	it.each(changes)("is the same as without a sleep, with the values of now: %s", async (_what, input, change) => {
		const play = async (sleeps: boolean) => {
			const world = await start(input);
			const before = shown(world);
			change(world);
			await pass(1_000);
			if (sleeps) world.sleep();
			wake(world);
			await pass(1_500);
			expect(shown(world)).toEqual(before);
			const rows = world.keys.flatMap((key) => Array.from({ length: before.total }, (_, i) => world.query.rows.get().at(i, key)).flatMap((row) => (row ? [{ ...row, marks: Object.keys(row.marks ?? {}) }] : [])));
			expect(rows.find((row) => row.id === rowId(3))?.cells[COUNT]).toBe(0.5);
			const { waiting: count, groups, summaries } = world.query.state.get();
			world.release();
			await pass(1_500);
			const after = shown(world);
			world.close();
			return { rows, count, groups, summaries, after: { ids: after.ids, total: after.total } };
		};
		const slept = await play(true);
		const awake = await play(false);
		expect(slept).toEqual(awake);
		expect(slept.count.count).toBeGreaterThan(0);
	});
	it("stays over several sleeps, own cells, and for several queries", async () => {
		const world = await start();
		const sorted = await opened(world.table, SORTED, 40);
		sorted.hold();
		const inOrder = ids(sorted, 0, 21);
		const before = shown(world);
		for (let i = 1; i <= 3; i++) {
			above(world, `a${i}`);
			await pass(1_000);
			world.sleep();
			wake(world);
			await pass(1_500);
			expect([shown(world), waiting(world)]).toEqual([before, i]);
			expect([ids(sorted, 0, 21), sorted.state.get().waiting.count]).toEqual([inOrder, i]);
			await world.table.edit(set(rowId(i), i / 10, COUNT)).result;
			expect(shown(world)).toEqual(before);
		}
	});
	it("stays after an own insert that nothing waited for; one over changes that wait gives the present order", async () => {
		const world = await start();
		world.table.edit(insert("row_mine", rowId(2)));
		await pass(100);
		const before = shown(world);
		world.sleep();
		above(world);
		await pass(1_500);
		expect([shown(world), waiting(world)]).toEqual([before, 1]);
		world.table.edit(insert("row_second", rowId(3)));
		await pass(100);
		expect([waiting(world), world.query.state.get().total]).toEqual([1, 22]);
		world.sleep();
		wake(world);
		await pass(1_500);
		expect([waiting(world), world.query.state.get().total]).toEqual([0, 23]);
		expect(ids(world.query, 0, 23)).toEqual(world.rows());
	});
	it("does not make a row that others moved an own one by an own edit of another cell, with and without a sleep", async () => {
		for (const sleeps of [false, true]) {
			const world = await start(SORTED);
			const place = ids(world.query, 0, 20).indexOf(rowId(1));
			world.query.pin(rowId(1));
			world.agent.editRows(ID, [{ update: rowId(1), cells: { Name: "zz" }, expected: { Name: "n1" } }]);
			await pass(1_000);
			if (sleeps) world.sleep();
			wake(world);
			await pass(1_000);
			await world.table.edit(set(rowId(1), 0.5, COUNT)).result;
			expect([waiting(world), ids(world.query, 0, 20).indexOf(rowId(1))]).toEqual([1, place]);
			world.release();
			await pass(1_500);
			expect([waiting(world), ids(world.query, 0, 20).indexOf(rowId(1))]).toEqual([0, 19]);
			world.close();
		}
	});
	it("takes a range that wakes the server to the rows it was made for", async () => {
		const world = await start();
		const target = ids(world.query, 1, 3);
		world.other.edit([{ op: "rows.delete", rowIds: [rowId(5)] }]);
		await pass(1_000);
		world.sleep();
		above(world);
		const edit = world.table.edit([range(world.query, 1, 3, 7)]);
		await pass(1_500);
		expect(await edit.result).toMatchObject({ ok: true, rows: 2 });
		expect(marked(world, 7)).toEqual(target);
	});
	it("is given up after a change of the schema, and a range for it is refused", async () => {
		const world = await start();
		above(world);
		await pass(1_000);
		world.sleep();
		world.agent.editSchema(ID, [{ op: "add_column", name: "Notes", type: "text" }]);
		const edit = world.table.edit([range(world.query, 1, 3, 7)]);
		await pass(1_500);
		const result = await edit.result;
		expect(!result.ok && isStaleRevision(result.error)).toBe(true);
		expect(marked(world, 7)).toEqual([]);
		expect([world.query.state.get().total, waiting(world)]).toEqual([21, 0]);
	});
});
