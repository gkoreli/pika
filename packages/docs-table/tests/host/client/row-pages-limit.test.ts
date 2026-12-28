/** The page of a row that is over the size limit of the real server, whose text the owner discards. */
import { DOCUMENT_LIMITS } from "@pika/documents";
import type { RowTextSession } from "@pika/documents/table";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectTo, FakeTable } from "./real-table-server.ts";

const NAME = "col_name";
const ROW = "row_1";
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const text = (page: RowTextSession) => page.doc.getText("body");
const type = (page: RowTextSession, words: string) => page.doc.transact(() => text(page).insert(text(page).length, words), page.localOrigin);

it("is written on with what the server has after the text over the limit was discarded", async () => {
	const server = new FakeTable({ revision: 1, primaryColumnId: NAME, columns: [{ id: NAME, name: "Name", type: "text", options: {} }], views: [{ id: "viw_all", name: "All", type: "table", columns: [] }] }, [{ id: ROW, cells: { [NAME]: "n" } }]);
	const sessions = [connectTo(server), connectTo(server)].map(({ client }) => client.open("doc_table"));
	await pass();
	const [refused, theirs] = sessions.map(({ table }) => table!.openRowText(ROW)) as [RowTextSession, RowTextSession];
	await pass();
	// Two pieces that fit, and one that does not.
	const piece = Math.floor(DOCUMENT_LIMITS.documentBytes * 0.45);
	for (const letter of ["a", "b"]) {
		type(refused, letter.repeat(piece));
		await pass(100);
	}
	expect(refused.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
	refused.doc.transact(() => {
		text(refused).delete(0, 10);
		text(refused).insert(text(refused).length, "c".repeat(piece));
	}, refused.localOrigin);
	await pass(100);
	const { table } = sessions[0]!;
	expect([refused.connection.get().error?.code, table!.refusedEdits!.get().length]).toEqual(["too_large", 1]);
	expect(table!.refusedEdits!.get()[0]!.page?.rowId).toBe(ROW);
	table!.discardRefusedEdit!(table!.refusedEdits!.get()[0]!.changeId);
	const page = table!.openRowText(ROW);
	await pass(100);
	expect([text(page).length, page.connection.get()]).toMatchObject([2 * piece, { state: "live", unsavedUpdates: 0 }]);
	type(theirs, "theirs");
	type(page, "mine");
	await pass(100);
	const [mine, other] = [page, theirs].map((one) => text(one).toString());
	expect(mine === other).toBe(true);
	expect([mine!.length, mine!.includes("theirs"), mine!.includes("mine"), mine!.includes("c".repeat(20)), table!.refusedEdits!.get()]).toEqual([2 * piece + 10, true, true, false, []]);
	for (const session of sessions) session.close();
}, 60_000);
