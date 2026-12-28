/** Held queries that are forgotten at random moments, beside the same ones that never are. */
import { type QueryDefinition, TABLE_LIMITS, type TableOp } from "@pika/documents/table";
import { describe, expect, it } from "vitest";
import { groupKeyOf } from "../../src/index.ts";
import { compute } from "./naive.ts";
import { step } from "./steps.ts";
import { ADA, Client, COLUMNS, OWNER, PI, World } from "./world.ts";

const DEFINITIONS: QueryDefinition[] = [
	{},
	{ sorts: [{ columnId: "col_name", direction: "asc" }] },
	{ sorts: [{ columnId: "col_multi", direction: "desc" }, { columnId: "col_num", direction: "asc" }] },
	{ sorts: [{ columnId: "col_edit", direction: "desc" }] },
	{ sorts: [{ columnId: "col_editby", direction: "asc" }] },
	{ filter: { columnId: "col_num", type: "number", op: "lt", value: 3 }, sorts: [{ columnId: "col_date", direction: "asc" }] },
	{ group: { columnId: "col_sel", showEmptyGroups: true }, summaries: [{ columnId: "col_num", kinds: ["sum", "filled"] }] },
	{ group: { columnId: "col_name" }, sorts: [{ columnId: "col_check", direction: "asc" }] },
	{ group: { columnId: "col_edit" } },
	{ filter: { columnId: "col_date", type: "date", op: "after", value: { daysFromToday: 0 } } },
];
/** The name as another engine made it, before the server slept. */
const beforeSleep = (revision: string) => revision.replace(/^[^.]*/, "r_before");
const windows = [{ from: 0, to: 500 }];
const tally = { back: 0, present: 0 };

function play(seed: number): void {
	const world = new World(seed);
	const { random, engine } = world;
	const edit = (author = random.pick([PI, ADA]), client?: { queries: Map<string, Client["query"]> }) => {
		world.now += random.chance(0.02) ? 86_400_000 : 1_000;
		const { result, messages } = engine.edit({ changeId: world.newChangeId(), author, ops: step(world, author), ...(client && { client }) });
		expect(result).toMatchObject({ ok: true });
		return messages;
	};
	for (let i = 0; i < 8; i++) edit();
	for (const definition of DEFINITIONS) {
		const input = { definition };
		const awake = new Client(world, "awake", input, { held: true });
		let slept = new Client(world, "slept", input, { held: true });
		/** Which own rows wait for the end of the hold is forgotten: they are counted with those of others. */
		let own = false;
		for (let round = 0; round < 8; round++) {
			if (random.chance(0.15)) {
				own = true;
				const messages = edit(OWNER, { queries: new Map([["awake", awake.query], ["slept", slept.query]]) });
				for (const client of [awake, slept]) client.receive(messages.filter((message) => "q" in message && message.q === client.query.q));
			} else edit();
			for (const client of [awake, slept]) if (random.chance(0.7)) client.receive(client.query.others());
			if (random.chance(0.5)) continue;
			awake.receive(awake.query.others());
			slept.query.close();
			const state = () => [engine.query({ limit: 500 }), engine.revision, engine.historyBytes(), world.sql.raw.prepare("SELECT count(*) AS n, max(n) AS last FROM tbl_log").get()];
			const before = state();
			const from = beforeSleep(slept.revision);
			slept = new Client(world, "slept", input, { held: true, from });
			// Nothing of the way back stays.
			expect(state()).toEqual(before);
			const { change } = slept.last as Extract<typeof slept.last, { t: "table.revision" }>;
			if (!change?.same) {
				// Own edits over changes that waited: no state of the table had this order.
				expect(own || definition.filter?.op === "after", JSON.stringify(definition)).toBe(true);
				expect(slept.ids).toEqual(compute(world.columns, world.rows, input, world.now).ids);
				expect(slept.waiting).toBe(0);
				tally.present++;
				break;
			}
			if (slept.waiting > 0) tally.back++;
			// Of two rows that changed places either one can be said to have moved.
			const unmarked = (client: Client) => client.shown().map(({ moved: _moved, ...row }) => row);
			expect(unmarked(slept)).toEqual(unmarked(awake));
			const present = compute(world.columns, world.rows, input, world.now).ids;
			const settled = slept.shown().filter((row) => !row.moved && !row.deleted).map((row) => row.id);
			expect(settled).toEqual(present.filter((id) => settled.includes(id)));
			// How many waits depends on that choice, not whether any does.
			if (slept.waiting === 0) expect(slept.ids).toEqual(present);
			if (!own) expect(slept.waiting > 0).toBe(awake.waiting > 0);
			// A title can be read again, and be another spelling of the same text.
			const groups = (client: Client) => client.groups?.map(({ value: _value, ...group }) => group);
			if (definition.group?.columnId === "col_name") for (const { key, value } of slept.groups!) expect(value === null ? "" : groupKeyOf(COLUMNS[0]!, value)).toBe(key);
			expect([slept.total, groups(slept), slept.summaries]).toEqual([awake.total, groups(awake), awake.summaries]);
		}
		slept.receive(slept.query.hold(false));
		slept.receive(slept.query.apply({ revision: slept.query.revision, windows }));
		expect([slept.ids, slept.waiting]).toEqual([compute(world.columns, world.rows, input, world.now).ids, 0]);
		slept.query.close();
		awake.query.close();
	}
}
const first = Number(process.env.TABLE_SEED ?? 1);
const count = Number(process.env.TABLE_SEEDS ?? 60);
for (let seed = first; seed < first + count; seed++) it(`equals one that was never forgotten, or the present order, with seed ${seed}`, () => play(seed));
it("comes back most of the time", () => {
	expect(tally.back).toBeGreaterThan(5 * tally.present);
});
describe("gives the present order", () => {
	const start = (definition: QueryDefinition, count: number) => {
		const world = new World(1);
		const rows = Array.from({ length: count }, (_, i) => ({ rowId: `row_a${i}`, cells: { col_num: i, col_name: "same" } }));
		const edit = (ops: TableOp[]) => expect(world.engine.edit({ changeId: world.newChangeId(), author: PI, ops }).result).toMatchObject({ ok: true });
		for (let i = 0; i < count; i += 1_000) edit([{ op: "rows.insert", rows: rows.slice(i, i + 1_000), place: { after: null, before: null } }]);
		const revision = beforeSleep(world.engine.openQuery("q", { query: { definition }, windows, held: true }).message.revision);
		const again = (from = revision, held = true) => {
			const { query, message } = world.engine.openQuery("again", { query: { definition }, windows, held, from });
			query.close();
			return { same: message.change!.same === true, waiting: message.waiting.count, total: message.total };
		};
		return { world, edit, revision, again };
	};
	const insert = (id: string): TableOp[] => [{ op: "rows.insert", rows: [{ rowId: id, cells: {} }], place: "start" }];
	it("when the history is gone, and only then", () => {
		const { world, edit, again } = start({}, 5);
		for (const id of ["row_x", "row_y", "row_z"]) edit(insert(id));
		expect(again()).toEqual({ same: true, waiting: 3, total: 5 });
		world.engine.trimHistory(0);
		expect(again()).toEqual({ same: false, waiting: 0, total: 8 });
	});
	it("when the revision names a change or an order that is not its own", () => {
		const { edit, revision, again } = start({}, 5);
		edit(insert("row_x"));
		const [made, n, digest, seq] = revision.split(".");
		expect(again()).toEqual({ same: true, waiting: 1, total: 5 });
		expect(again(revision, false)).toEqual({ same: false, waiting: 0, total: 6 });
		for (const from of [`${made}.${n}.${digest}`, `${made}.${n}.${digest}x.${seq}`, ...["0", "-1", "1", "1.5", "x", "", "999"].map((other) => `${made}.${n}.${digest}.${other}`), "", "..", "q"]) {
			expect(again(from), from).toEqual({ same: false, waiting: 0, total: 6 });
		}
	});
	it("when the server did not sleep", () => {
		const { world, edit, again } = start({}, 5);
		const { revision } = world.engine.openQuery("other", { query: { definition: {} }, windows, held: true }).message;
		edit(insert("row_x"));
		expect(again(revision)).toEqual({ same: false, waiting: 0, total: 6 });
	});
	it("when too much was written since", () => {
		const { edit, again } = start({ sorts: [{ columnId: "col_num", direction: "asc" }] }, 1_000);
		const write = (value: number) => edit([{ op: "cells.set", rows: Array.from({ length: 1_000 }, (_, i) => ({ rowId: `row_a${i}`, cells: { col_num: value - i } })) }]);
		for (let i = 0; i < 9; i++) write(-i);
		expect(again()).toMatchObject({ same: true });
		for (let i = 9; i < 12; i++) write(-i);
		expect(again()).toEqual({ same: false, waiting: 0, total: 1_000 });
	});
	it("when there were more groups than allowed then", () => {
		const { edit, again } = start({ group: { columnId: "col_num" } }, TABLE_LIMITS.groups + 1);
		edit([{ op: "rows.delete", rowIds: Array.from({ length: 10 }, (_, i) => `row_a${i}`) }]);
		expect(again()).toEqual({ same: false, waiting: 0, total: TABLE_LIMITS.groups - 9 });
	});
});
it("keeps the titles of groups whose rows have another text now", () => {
	const world = new World(1);
	const definition: QueryDefinition = { group: { columnId: "col_name" } };
	const edit = (ops: TableOp[]) => world.engine.edit({ changeId: world.newChangeId(), author: PI, ops });
	edit([{ op: "rows.insert", rows: ["One", "Two"].map((name) => ({ rowId: `row_${name}`, cells: { col_name: name } })), place: "start" }]);
	const { revision } = new Client(world, "q", { definition }, { held: true });
	edit([{ op: "cells.set", rows: [{ rowId: "row_One", cells: { col_name: "Three" } }] }]);
	const again = new Client(world, "again", { definition }, { held: true, from: beforeSleep(revision) });
	expect(again.groups!.map((group) => group.value)).toEqual(["One", "Two"]);
	expect(again.rows.get("row_One")!.cells.col_name).toBe("Three");
});
