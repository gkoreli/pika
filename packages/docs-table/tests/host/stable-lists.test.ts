/** The lists of comments and changes of a table are new objects only when something in them changed, so that typing redraws neither. */
import { DocumentError } from "@pika/documents";
import { rowAnchor } from "@pika/documents/table";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ada, ID, loadText, pass, rowId, set, setup, type Setup } from "./setup.ts";

let table: Setup;
beforeEach(async () => {
	vi.useFakeTimers();
	table = await setup();
});
afterEach(() => {
	table.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
});
const { sourceOf } = await loadText();

it("keeps both lists when an edit of a cell or of a row page is confirmed, and changes the one that something happened to", async () => {
	const { session, table: rows } = await table.open();
	const lists = () => [session.threads.get(), session.changes.get()] as const;
	const changed = async (act: () => unknown) => {
		const before = lists();
		act();
		await pass(50);
		expect(session.connection.get().unsavedUpdates).toBe(0);
		return lists().map((list, i) => list !== before[i]);
	};
	const agent = table.tables.tableAgent(ada);
	const thread = session.createThread(rowAnchor(rowId(1), { quote: "n1", label: "n1" }), "Why?");
	agent.editRows(ID, [{ update: rowId(2), cells: { Name: "agent" }, expected: { Name: "n2" } }]);
	await pass(50);
	expect(lists().map((list) => list.length)).toEqual([1, 1]);

	expect(await changed(() => rows.edit(set(rowId(1), "owner")))).toEqual([false, false]);
	expect(table.tables.table(ID).reads.row({ row: rowId(1) }).row.cells.Name).toBe("owner");
	const page = rows.openRowText(rowId(3));
	await pass(50);
	expect(await changed(() => page.doc.transact(() => sourceOf(page.doc).insert(0, "typed"), page.localOrigin))).toEqual([false, false]);
	expect(table.tables.table(ID).reads.row({ row: rowId(3) }).page?.content).toContain("typed");
	page.close();
	table.tables.refuseNextEdit();
	expect(await changed(() => rows.edit(set(rowId(1), "refused")))).toEqual([false, false]);

	expect(await changed(() => session.reply(thread.id, "Because."))).toEqual([true, false]);
	const before = session.threads.get();
	vi.spyOn(table.tables.table(ID), "execute").mockImplementationOnce(() => {
		throw new DocumentError("invalid_request", "Refused on purpose");
	});
	session.reply(thread.id, "refused");
	const waiting = session.threads.get();
	expect(waiting).not.toBe(before);
	await pass(50);
	expect(session.threads.get()).not.toBe(waiting);
	expect(session.threads.get()[0]!.messages).toHaveLength(2);
	expect(await changed(() => agent.editRows(ID, [{ update: rowId(4), cells: { Name: "again" }, expected: { Name: "n4" } }]))).toEqual([false, true]);
});
