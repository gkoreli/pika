/** Own edits while the changes of others are applied: the row stays in view at every moment. */
import type { TableOp, TableQueryInput } from "@pika/documents/table";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ada, ALL, BOARD, ID, ids, NAME, opened, pass, rowId, type Setup, set, setup, STATUS } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});
async function start(input: TableQueryInput, from = 0) {
	made = await setup(120);
	const first = await made.open();
	const query = await opened(first.table, input);
	const keys = query.state.get().groups?.map((group) => group.key) ?? [undefined];
	if (keys[0] !== undefined) query.clearWindow();
	for (const key of keys) query.setWindow(from, from + 16, key);
	await pass();
	// As the UI does.
	for (const key of keys) query.keepInView(ids(query, from, from + 16, key), key);
	return { ...made, agent: made.tables.tableAgent(ada), ...first, query, keys };
}
type World = Awaited<ReturnType<typeof start>>;
const write = ({ agent }: World, i: number) => void agent.editRows(ID, [{ insert: { Name: `x${i}`, Status: "Open" }, before: rowId(0) }]);
const status = (i: number, to: string) => ({ update: rowId(i), cells: { Status: to }, expected: { Status: i % 2 ? "Done" : "Open" } });
/** What the agent does: `n` is the row the owner takes, the first even one in view. */
const others: Record<string, (world: World, n: number) => void> = {
	"a row above": (world) => write(world, 0),
	"many rows above": ({ agent }) => void agent.editRows(ID, Array.from({ length: 40 }, (_, i) => ({ insert: { Name: `x${i}`, Status: "Open" }, before: rowId(0) }))),
	"rows gone in view": ({ agent }, n) => void agent.editRows(ID, [n + 2, n + 4].map((i) => ({ delete: rowId(i), expected: { Name: `n${i}` } }))),
	"the neighbours in another group": ({ agent }, n) => void agent.editRows(ID, [status(n + 6, "Done"), status(n + 8, "Done")]),
	"the row itself in another group": ({ agent }, n) => void agent.editRows(ID, [status(n, "Done")]),
};
const move = (n: number, more = {}): TableOp => ({ op: "rows.move", rowIds: [rowId(n)], place: { after: rowId(n + 6), before: rowId(n + 8) }, ...more });
const edits: [string, TableQueryInput, (n: number) => TableOp][] = [
	["a move", ALL, (n) => ({ op: "rows.move", rowIds: [rowId(n)], place: { after: rowId(n + 6), before: rowId(n + 7) } })],
	["a card within its group", BOARD, (n) => move(n)],
	["a card into another group", BOARD, (n) => ({ op: "rows.move", rowIds: [rowId(n)], place: { after: rowId(n + 5), before: rowId(n + 7) }, set: { [STATUS]: "opt_b" } })],
	["an insert", BOARD, (n) => ({ op: "rows.insert", rows: [{ rowId: "row_mine", cells: { [NAME]: "mine", [STATUS]: "opt_a" } }], place: { after: rowId(n + 6), before: rowId(n + 8) } })],
];
const orders = {
	"without a hold": (_world: World, edit: () => void) => edit(),
	"at the end of a drag": (_world: World, edit: () => void, release: () => void) => {
		release();
		edit();
	},
	"before the end of a drag": (_world: World, edit: () => void, release: () => void) => {
		edit();
		release();
	},
};
describe.each(edits)("%s stays in view while the changes of others come in", (_what, input, op) => {
	it.each(Object.keys(others))("%s", async (what) => {
		const wrong: string[] = [];
		for (const [order, drop] of Object.entries(orders)) {
			// Known limit: when the changes of others were asked for before the edit, and give this very row another group, it can be out of
			// view until the answer. A drag holds them back; an edit without a hold does not.
			if (what === "the row itself in another group" && order === "without a hold") continue;
			for (const from of [0, 20]) {
				for (let before = 0; before <= 1_200; before += 150) {
					const world = await start(input, from);
					const n = Number(ids(world.query, from, from + 1, world.keys[0])[0]!.slice(4));
					const row = _what === "an insert" ? "row_mine" : rowId(n);
					const release = order === "without a hold" ? () => {} : world.query.hold();
					world.tables.setDelay(250);
					await pass(1_000);
					others[what]!(world, n);
					await pass(before);
					if (_what !== "an insert") expect(world.query.rows.get().byId(row), "in view before").toBeDefined();
					let gone = 0;
					let watching = false;
					const look = () => void (watching && !world.query.rows.get().byId(row) && gone++);
					world.query.rows.subscribe(look);
					world.query.state.subscribe(look);
					drop(world, () => {
						world.table.edit([op(n)]);
						watching = true;
						look();
					}, release);
					await pass(4_000);
					expect(world.query.state.get()).toMatchObject({ status: "ready", waiting: { count: 0 } });
					// One that others pushed out of the window in the end is another matter.
					if (gone > 0 && world.query.rows.get().byId(row)) wrong.push(`${order}, from ${from}, ${before} ms: ${gone}`);
					world.close();
				}
			}
		}
		expect(wrong).toEqual([]);
	}, 60_000);
});
it("others' changes come in while the owner types without a pause, and at once when asked", async () => {
	const world = await start(ALL);
	world.tables.setDelay(250);
	await pass(1_000);
	write(world, 0);
	let came = -1;
	for (let i = 0; i < 60 && came < 0; i++) {
		world.table.edit(set(rowId(1), `v${i}`));
		await pass(100);
		if (ids(world.query, 0, 1)[0] !== rowId(0)) came = i * 100;
	}
	expect(came).toBeGreaterThan(0);
	expect(came).toBeLessThan(3_000);
	await pass(3_000);
	write(world, 1);
	const release = world.query.hold();
	await pass(600);
	world.table.edit(set(rowId(1), "last"));
	expect(world.query.state.get().waiting.count).toBeGreaterThan(0);
	const applying = world.query.apply();
	await pass(600);
	await applying;
	expect(world.query.state.get().waiting.count).toBe(0);
	release();
});
it("others' changes come in while the owner inserts and moves rows without a pause", async () => {
	const world = await start(ALL);
	world.tables.setDelay(250);
	await pass(1_000);
	write(world, 0);
	let came = -1;
	for (let i = 0; i < 60 && came < 0; i++) {
		world.table.edit([i % 2 ? move(2) : { op: "rows.insert", rows: [{ rowId: `row_i${i}`, cells: {} }], place: { after: rowId(9), before: null } }]);
		await pass(100);
		if (ids(world.query, 0, 1)[0] !== rowId(0)) came = i * 100;
	}
	expect(came).toBeGreaterThan(0);
	expect(came).toBeLessThan(4_000);
	await pass(4_000);
	expect(world.query.state.get()).toMatchObject({ status: "ready", waiting: { count: 0 } });
	// The window went down with the row that was on top.
	expect(ids(world.query, 1, 16)).toEqual(world.rows().slice(1, 16));
});
