/** Edits that are written only while the cells still have the values their author expects, through client sessions. */
import type { DocumentSession } from "@pika/documents";
import { createMemoryLocalStore } from "@pika/documents/browser";
import type { CellValue, EditResult, RowCells, TableEdit, TableOp } from "@pika/documents/table";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ada, bob, COUNT, ID, insert, NAME, names, opened, pass, rowId, type Setup, set, setup, STATUS } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});
async function start(count = 20) {
	made = await setup(count);
	const local = createMemoryLocalStore();
	const net = made.tables.addClient({ local });
	const first = await made.open(net);
	const query = await opened(first.table);
	return { ...made, local, net, ...first, query, server: () => made!.tables.table(ID) };
}
type World = Awaited<ReturnType<typeof start>>;
const by = (agent: object) => ({ kind: "agent", agent });
function write({ tables }: World, i: number, value: CellValue, agent = ada, column = "Name"): void {
	const writer = tables.tableAgent(agent);
	const expected = writer.row(ID, { row: rowId(i) }).row.cells[column] ?? null;
	expect(writer.editRows(ID, [{ update: rowId(i), cells: { [column]: value as never }, expected: { [column]: expected } }])).toMatchObject({ ok: true });
}
const put = (i: number, cells: RowCells, expected: RowCells): TableOp => ({ op: "cells.set", rows: [{ rowId: rowId(i), cells, expected }] });
async function done(edit: TableEdit): Promise<EditResult> {
	await pass(1_000);
	return edit.result;
}
const refusedOf = (result: EditResult) => (result.ok ? "written" : result.refused);
const stored = ({ server }: World, i: number, column = "Name") => server().reads.row({ row: rowId(i) }).row.cells[column] ?? null;
const conflict = (i: number, current: CellValue, author?: object, columnId = NAME) => ({
	op: 0, rowId: rowId(i), columnId, code: "conflict", message: expect.any(String), current, ...(author && { author }),
});

it("refuses the whole edit when an agent wrote a value that is stored, but not delivered yet", async () => {
	const world = await start();
	write(world, 1, "second");
	await pass(1_000);
	world.net.pause();
	write(world, 1, "third", bob);
	const edit = world.table.edit([put(1, { [NAME]: "first" }, { [NAME]: "second" }), ...set(rowId(2), "too")]);
	await pass(1_000);
	expect(names(world.query, 1, 3)).toEqual(["first", "too"]);
	world.net.resume();
	const result = await done(edit);
	expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
	expect(refusedOf(result)).toEqual([conflict(1, "third", by(bob))]);
	expect([stored(world, 1), stored(world, 2)]).toEqual(["third", "n2"]);
	expect(names(world.query, 1, 3)).toEqual(["third", "n2"]);
	expect(world.table.canUndo.get()).toBe(false);
});
it("writes when the value is the expected one, also of a column that is not written", async () => {
	const world = await start();
	write(world, 1, "theirs");
	expect(await done(world.table.edit([put(1, { [NAME]: "mine" }, { [NAME]: "theirs", [COUNT]: 0.01 })]))).toMatchObject({ ok: true, rows: 1 });
	expect(refusedOf(await done(world.table.edit([put(1, { [NAME]: "again" }, { [COUNT]: 0.02 })])))).toEqual([conflict(1, 0.01, { kind: "owner" }, COUNT)]);
	expect(stored(world, 1)).toBe("mine");
	// Nothing is expected.
	expect(await done(world.table.edit([put(1, { [NAME]: "again" }, {})]))).toMatchObject({ ok: true });
});
it("compares an edit that was made offline when it arrives", async () => {
	for (const reload of [false, true]) {
		const world = await start();
		world.net.setOnline(false);
		await pass(100);
		const passes = world.table.edit([put(1, { [NAME]: "one" }, { [NAME]: "n1" })]);
		const fails = world.table.edit([put(2, { [NAME]: "two" }, { [NAME]: "n2" })]);
		await pass(100);
		write(world, 2, "agent");
		if (reload) {
			world.session.close();
			await pass(100);
			const { session, table } = await world.open(world.tables.addClient({ local: world.local }));
			await pass(1_000);
			expect(session.connection.get().unsavedUpdates).toBe(0);
			expect(table.refusedEdits!.get()).toMatchObject([{ changeId: fails.changeId, rows: [{ rowId: rowId(2), cells: { [NAME]: "two" } }] }]);
		} else {
			world.net.setOnline(true);
			expect(await done(passes)).toMatchObject({ ok: true });
			expect(refusedOf(await done(fails))).toEqual([conflict(2, "agent", by(ada))]);
			expect(world.table.refusedEdits!.get()).toMatchObject([{ changeId: fails.changeId, rows: [{ rowId: rowId(2), cells: { [NAME]: "two" } }] }]);
		}
		expect([stored(world, 1), stored(world, 2)]).toEqual(["one", "agent"]);
		world.close();
	}
});
it("compares with own earlier edits that were not confirmed yet", async () => {
	const world = await start();
	const first = world.table.edit(set(rowId(1), "one"));
	const second = world.table.edit([put(1, { [NAME]: "two" }, { [NAME]: "one" })]);
	const third = world.table.edit([put(1, { [NAME]: "three" }, { [NAME]: "one" })]);
	expect([await done(first), await done(second)]).toMatchObject([{ ok: true }, { ok: true }]);
	expect(refusedOf(await done(third))).toEqual([conflict(1, "two", { kind: "owner" })]);
	expect(names(world.query, 1, 2)).toEqual(["two"]);
});
it("writes none of several rows when one differs, and names each that does", async () => {
	const world = await start();
	write(world, 2, "a");
	write(world, 4, "b", bob);
	const rows = [1, 2, 3, 4].map((i) => ({ rowId: rowId(i), cells: { [NAME]: `mine ${i}` }, expected: { [NAME]: `n${i}` } }));
	expect(refusedOf(await done(world.table.edit([{ op: "cells.set", rows }])))).toEqual([conflict(2, "a", by(ada)), conflict(4, "b", by(bob))]);
	expect([1, 2, 3, 4].map((i) => stored(world, i))).toEqual(["n1", "a", "n3", "b"]);
});
it("takes null for an empty cell, and an unchecked checkbox for one too", async () => {
	const world = await start();
	const DONE = "col_done";
	await done(world.table.edit([{ op: "column.add", column: { id: DONE, name: "Checked", type: "checkbox", options: {} } }]));
	expect(refusedOf(await done(world.table.edit([put(1, { [NAME]: "x" }, { [NAME]: null })])))).toEqual([conflict(1, "n1", { kind: "owner" })]);
	write(world, 1, null);
	expect(refusedOf(await done(world.table.edit([put(1, { [NAME]: "x" }, { [NAME]: "n1" })])))).toEqual([conflict(1, null, by(ada))]);
	expect(await done(world.table.edit([put(1, { [NAME]: "x" }, { [NAME]: null, [DONE]: false })]))).toMatchObject({ ok: true });
	expect(await done(world.table.edit([put(1, { [DONE]: true }, { [DONE]: null })]))).toMatchObject({ ok: true });
	expect(refusedOf(await done(world.table.edit([put(1, { [DONE]: null }, { [DONE]: false })])))).toEqual([conflict(1, true, { kind: "owner" }, DONE)]);
	expect(await done(world.table.edit([put(1, { [DONE]: false }, { [DONE]: true })]))).toMatchObject({ ok: true });
});
it("counts the option that was deleted, and a value the column cannot have any more, as different", async () => {
	const world = await start();
	expect(world.tables.tableAgent(ada).editSchema(ID, [{ op: "delete_option", column: "Status", option: "Done" }])).toMatchObject({ ok: true });
	expect(refusedOf(await done(world.table.edit([put(1, { [NAME]: "x" }, { [STATUS]: "opt_b" })])))).toEqual([conflict(1, null, by(ada), STATUS)]);
	const { token } = world.server().reads.previewColumnChange(COUNT, { type: "text", options: {} });
	await done(world.table.edit([{ op: "column.convert", columnId: COUNT, to: { type: "text", options: {} }, token }]));
	expect(refusedOf(await done(world.table.edit([put(1, { [NAME]: "x" }, { [COUNT]: 0.01 })])))).toEqual([conflict(1, "1%", { kind: "owner" }, COUNT)]);
});
it("refuses a deleted row and an unknown column as without it", async () => {
	const world = await start();
	world.net.pause();
	world.server().edit({ changeId: "chg_gone", ops: [{ op: "rows.delete", rowIds: [rowId(1)] }] });
	const gone = world.table.edit([put(1, { [NAME]: "x" }, { [NAME]: "other" })]);
	world.net.resume();
	expect(refusedOf(await done(gone))).toEqual([{ op: 0, rowId: rowId(1), code: "deleted", message: "This row was deleted" }]);
	const plain = refusedOf(await done(world.table.edit([put(2, { col_none: "x" }, {})])));
	expect(plain).toMatchObject([{ code: "address_not_found", columnId: "col_none" }]);
	expect(refusedOf(await done(world.table.edit([put(2, { [NAME]: "x" }, { col_none: "x" })])))).toEqual(plain);
});
it("names no author when the history does not reach the write", async () => {
	const world = await start();
	write(world, 1, "agent");
	write(world, 2, "newest", bob);
	(world.server().reads as unknown as { trimHistory(budget: number): unknown }).trimHistory(0);
	const [old, last] = [refusedOf(await done(world.table.edit([put(1, { [NAME]: "x" }, { [NAME]: "n1" })]))), refusedOf(await done(world.table.edit([put(2, { [NAME]: "x" }, { [NAME]: "n2" })])))];
	expect(old).toEqual([conflict(1, "agent")]);
	expect(old[0]).not.toHaveProperty("author");
	expect(last).toEqual([conflict(2, "newest", by(bob))]);
});
it("works after the server was evicted", async () => {
	const world = await start();
	write(world, 1, "agent");
	world.tables.hibernate(ID);
	expect(refusedOf(await done(world.table.edit([put(1, { [NAME]: "x" }, { [NAME]: "n1" })])))).toEqual([conflict(1, "agent", by(ada))]);
	expect(await done(world.table.edit([put(1, { [NAME]: "x" }, { [NAME]: "agent" })]))).toMatchObject({ ok: true });
});
it("gives an edit whose answer was lost the first answer, whatever the cell has by then", async () => {
	const world = await start();
	world.net.setDelay(100);
	const edit = world.table.edit([put(1, { [NAME]: "mine" }, { [NAME]: "n1" })]);
	await pass(150);
	expect(stored(world, 1)).toBe("mine");
	world.net.setOnline(false);
	write(world, 1, "agent");
	world.net.setDelay(0);
	world.net.setOnline(true);
	expect(await done(edit)).toEqual({ ok: true, changeId: edit.changeId, rows: 1 });
	expect([stored(world, 1), names(world.query, 1, 2)]).toEqual(["agent", ["agent"]]);
});
it("compares with what earlier operations of the same edit left", async () => {
	const world = await start();
	expect(await done(world.table.edit([...set(rowId(1), "one"), put(1, { [NAME]: "two" }, { [NAME]: "one" })]))).toMatchObject({ ok: true });
	expect(await done(world.table.edit([...insert("row_new", null, "new"), { op: "cells.set", rows: [{ rowId: "row_new", cells: { [NAME]: "newer" }, expected: { [NAME]: "new" } }] }]))).toMatchObject({ ok: true });
	const wrong = await done(world.table.edit([...set(rowId(1), "three"), put(1, { [NAME]: "four" }, { [NAME]: "two" }), ...set(rowId(1), "five")]));
	expect(refusedOf(wrong)).toEqual([{ ...conflict(1, "three", { kind: "owner" }), op: 1 }]);
	expect(stored(world, 1)).toBe("two");
	// The later write of the refused edit is not the one that is named.
	write(world, 1, "agent");
	expect(refusedOf(await done(world.table.edit([put(1, { [NAME]: "x" }, { [NAME]: "two" }), ...set(rowId(1), "y")])))).toEqual([conflict(1, "agent", by(ada))]);
});
it("finds the writer in a large edit, and gives up behind too many later ones", async () => {
	const world = await start(6_000);
	write(world, 5_999, "agent");
	const rows = (value: string, count: number, columnId = NAME) => [{ op: "cells.set" as const, rows: Array.from({ length: count }, (_, i) => ({ rowId: rowId(i), cells: { [columnId]: value } })) }];
	await done(world.table.edit(rows("block", 5_500)));
	expect(refusedOf(await done(world.table.edit([put(1, { [NAME]: "x" }, { [NAME]: "n1" }), put(5_999, { [NAME]: "x" }, { [NAME]: "n" })])))).toEqual([conflict(1, "block", { kind: "owner" }), { ...conflict(5_999, "agent", by(ada)), op: 1 }]);
	await done(world.table.edit(rows("again", 5_500)));
	const [far] = refusedOf(await done(world.table.edit([put(5_999, { [NAME]: "x" }, { [NAME]: "n" })])));
	expect(far).toEqual(conflict(5_999, "agent"));
	expect(far).not.toHaveProperty("author");
});
it("refuses an automatic column, which has no stored value", async () => {
	const world = await start();
	await done(world.table.edit([{ op: "column.add", column: { id: "col_edited", name: "Edited", type: "edited_time", options: {} } }]));
	expect(refusedOf(await done(world.table.edit([put(1, { [NAME]: "x" }, { col_edited: 5 })])))).toMatchObject([{ code: "invalid_operation", reason: "not_editable", columnId: "col_edited" }]);
});
it("refuses a malformed expectation", async () => {
	const world = await start();
	for (const expected of [null, "x", 5, [], ["x"]]) {
		expect(await done(world.table.edit([put(1, { [NAME]: "x" }, expected as never)])), JSON.stringify(expected)).toMatchObject({ ok: false, error: { code: "invalid_request" } });
	}
	expect(stored(world, 1)).toBe("n1");
});
it("leaves undo and redo as they are", async () => {
	const world = await start();
	await done(world.table.edit([put(1, { [NAME]: "mine" }, { [NAME]: "n1" })]));
	void world.table.undo();
	await pass(1_000);
	expect(stored(world, 1)).toBe("n1");
	void world.table.redo();
	await pass(1_000);
	expect(stored(world, 1)).toBe("mine");
});
it("is offered while the server says so, and not on an old version", async () => {
	const world = await start();
	expect(world.table.checksExpected!.get()).toBe(true);
	const saving = world.session.createVersion("v");
	await pass();
	const opening: Promise<DocumentSession> = saving.then(({ id }) => world.session.openVersion(id));
	await pass();
	const old = (await opening).table!;
	world.net.setOnline(false);
	await pass(100);
	expect([world.table.checksExpected!.get(), old.checksExpected!.get()]).toEqual([true, false]);
	world.net.setOnline(true);
	await pass(1_000);
	expect([world.table.checksExpected!.get(), old.checksExpected!.get(), old.supported.get()]).toEqual([true, false, true]);
});
