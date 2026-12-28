/** A comment on a range keeps the ids of its rows and columns, and an agent gets them. */
import type { DocAnchor, DocumentSession } from "@pika/documents";
import { createMemoryLocalStore } from "@pika/documents/browser";
import { rangeIdsOfAnchor, rangeLabel, type TablePlace, type TableRangeIds, tableAnchor } from "@pika/documents/table";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ada, COUNT, ID, NAME, pass, rowId, type Setup, STATUS, setup } from "./setup.ts";

let made: Setup;
beforeEach(async () => {
	vi.useFakeTimers();
	made = await setup(20);
});
afterEach(() => {
	made.close();
	vi.useRealTimers();
});

const label = rangeLabel({ columns: { first: "Name", last: "Count", count: 2 }, rows: { count: 3, from: 6 }, view: "All" });
const CELLS = { rowIds: [rowId(5), rowId(6), rowId(7)], columnIds: [NAME, COUNT] };
const on = (range: TableRangeIds, place: TablePlace = { kind: "cell", rowId: rowId(5), columnId: NAME }): DocAnchor => tableAnchor(place, { quote: "n5\t5%", label }, range);
async function send(session: DocumentSession, ...anchors: DocAnchor[]) {
	const threadIds = anchors.map((anchor) => session.createThread(anchor, "Round these").id);
	await pass(1_000);
	const sending = session.sendThreads({ threadIds, to: ada });
	await pass();
	await sending;
}
const read = () => made.tables.tableAgent(ada).comments(ID).threads;

it("tells an agent the same rows after a move and a new name, and which are deleted, until they are back", async () => {
	const { session, table } = await made.open();
	await send(session, on(CELLS));
	const rangeIds = { rows: CELLS.rowIds, columns: CELLS.columnIds };
	expect(read()[0]).toMatchObject({ range: true, rangeIds, address: `row:${rowId(5)}/${NAME}` });
	expect(read()[0]!.rangeIds).not.toHaveProperty("deletedRows");
	table.edit([{ op: "rows.move", rowIds: [rowId(6)], place: { after: null, before: null } }, { op: "column.update", columnId: COUNT, name: "Share" }]);
	await pass(1_000);
	expect(read()[0]!.rangeIds).toEqual(rangeIds);
	// Every reader prints `place`, also one that does not know the field.
	expect(read()[0]!.place).toContain(`By id it is on rows ${CELLS.rowIds.join(" ")}, and columns ${NAME} ${COUNT}. Use these ids.`);

	table.edit([{ op: "rows.delete", rowIds: [rowId(5), rowId(7)] }, { op: "column.delete", columnId: COUNT }]);
	await pass(1_000);
	expect(read()[0]).toMatchObject({ detached: true, range: true, rangeIds: { rows: [rowId(6)], columns: [NAME], deletedRows: [rowId(5), rowId(7)], deletedColumns: [COUNT] } });
	expect(read()[0]!.place).toContain(`Deleted since: rows ${rowId(5)} ${rowId(7)}, and columns ${COUNT}.`);
	expect(read()[0]!.place).toContain("The first cell is deleted, so there is no address");
	table.edit([{ op: "rows.delete", rowIds: [rowId(6)] }]);
	await pass(1_000);
	expect(read()[0]).toMatchObject({ rangeIds: { rows: [] }, place: expect.stringContaining("on no rows that are left, and columns") });
	void table.undo();
	await pass(1_000);
	void table.undo();
	await pass(1_000);
	expect(read()[0]).toMatchObject({ detached: false, rangeIds });
	expect(read()[0]!.rangeIds).not.toHaveProperty("deletedRows");
});

it("leaves out columns for whole rows and rows for whole columns, and says all", async () => {
	const { session } = await made.open();
	await send(session, on({ rowIds: CELLS.rowIds }, { kind: "row", rowId: rowId(5) }), on({ columnIds: [NAME, STATUS] }, { kind: "column", columnId: NAME }));
	const [rows, columns] = read();
	expect([rows!.rangeIds, columns!.rangeIds]).toEqual([{ rows: CELLS.rowIds }, { columns: [NAME, STATUS] }]);
	expect(rows!.place).toContain(`on rows ${CELLS.rowIds.join(" ")}, and all columns.`);
	expect(columns!.place).toContain(`on all rows, and columns ${NAME} ${STATUS}.`);
});

it("says that the label is only approximate when the ids did not fit", async () => {
	const { session } = await made.open();
	await send(session, on({ rowIds: Array.from({ length: 2_000 }, (_, i) => rowId(i)) }));
	const [thread] = read();
	expect(thread).toMatchObject({ range: true, place: expect.stringContaining("They are only approximate, so do not use them to find rows.") });
	expect(thread).not.toHaveProperty("rangeIds");
	expect(session.threads.get()[0]!.anchor.label).toBe(label);
});

it("keeps the ids when it was written offline and the page is loaded again, before and after it is sent", async () => {
	const local = createMemoryLocalStore();
	const net = made.tables.addClient({ local });
	const first = await made.open(net);
	net.setOnline(false);
	first.session.createThread(on(CELLS), "Later");
	await pass(1_000);
	first.session.close();
	const again = await made.open(net);
	const kept = () => again.session.threads.get().map(({ anchor }) => rangeIdsOfAnchor(anchor));
	expect(kept()).toEqual([CELLS]);
	net.setOnline(true);
	await pass(60_000);
	expect(kept()).toEqual([CELLS]);
	const other = await made.open(made.tables.addClient());
	await pass(1_000);
	expect(other.session.threads.get().map(({ anchor }) => anchor)).toEqual([on(CELLS)]);
});

it("names the same rows after an old version is restored, and not the copies of them", async () => {
	const { session, table } = await made.open();
	const naming = session.createVersion("before");
	await pass();
	const version = await naming;
	await send(session, on(CELLS));
	table.edit([{ op: "rows.delete", rowIds: [rowId(6)] }]);
	table.edit([{ op: "rows.insert", rows: [{ rowId: "row_new", cells: { [NAME]: "new" } }], place: "start" }]);
	table.edit([{ op: "rows.insert", rows: [{ rowId: "row_copy", cells: { [NAME]: "n5" }, pageOf: rowId(5) }], place: { after: rowId(5), before: null } }]);
	await pass(1_000);
	expect(read()[0]!.rangeIds).toMatchObject({ rows: [rowId(5), rowId(7)], deletedRows: [rowId(6)] });
	const restoring = session.restoreVersion(version.id);
	await pass(1_000);
	await restoring;
	expect(read()[0]!.rangeIds).toEqual({ rows: CELLS.rowIds, columns: CELLS.columnIds });
});
