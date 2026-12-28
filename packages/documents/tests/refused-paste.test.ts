/** A paste that the server refused: one entry with the text as it was pasted, on this device only. */
import { createMemoryDevice, type Device } from "@pika/outbox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentSession } from "../src/index.ts";
import { createMemoryLocalStore, docAddress, entryForItem, type LocalStore, type UnsavedItem } from "../src/local.ts";
import { KEPT_PASTE_BYTES, type PastedText, type TableOp, type TableSession } from "../src/table.ts";
import { CLOSE_DELETED } from "../src/wire.ts";
import { connectTo, FakeTable, IS_FAKE } from "./fake-table-server.ts";

const NAME = "col_name";
const rowId = (i: number) => `row_${String(i).padStart(3, "0")}`;
const TEXT = '"a ""quoted"" cell"\t"two\r\nlines"\r\n 晚班 \t\ud83d\ude00\r\n\t\r\n';
const paste: PastedText = { text: TEXT, rows: 3, columns: 2, column: "Name" };
const cells = (...ids: string[]): TableOp[] => [{ op: "cells.set", rows: ids.map((id) => ({ rowId: id, cells: { [NAME]: `for ${id}` } })) }];
/** The second row is gone, so the whole edit is refused. */
const REFUSED = cells(rowId(1), "row_gone");

const sessions: DocumentSession[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	for (const session of sessions.splice(0)) session.close();
	vi.useRealTimers();
});
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

const serverWith = (count = 5) =>
	new FakeTable(
		{ revision: 1, primaryColumnId: NAME, columns: [{ id: NAME, name: "Name", type: "text", options: {} }], views: [{ id: "viw_all", name: "All", type: "table", columns: [] }] },
		Array.from({ length: count }, (_, i) => ({ id: rowId(i), cells: { [NAME]: `n${i}` } })),
	);
async function visit(server: FakeTable, local: LocalStore = createMemoryLocalStore(), background = false) {
	const net = connectTo(server, { local: background ? local : { ...local, list: async () => [] } });
	const session = net.client.open("doc_table");
	sessions.push(session);
	await pass();
	return { net, session, table: session.table! };
}
const listed = (table: TableSession) => table.refusedEdits!.get().map((edit) => edit.paste);
const entriesOf = async (local: LocalStore) => (await local.outbox.list()).find((l) => l.address === docAddress("doc_table"))?.entries ?? [];
const stored = async (local: LocalStore) => JSON.stringify(await entriesOf(local));
const range = async (table: TableSession, to: number) => {
	const query = table.openQuery({ viewId: "viw_all" });
	query.setWindow(0, 2);
	await pass();
	return { query, op: (): TableOp => ({ op: "range.clear", range: { queryId: query.id, revision: query.state.get().revision, from: 0, to, columnIds: [NAME] } }) };
};

describe("a refused paste", () => {
	it("is listed once while the table is open, with its text byte for byte, also after a reload, and is let go here", async () => {
		const [server, local] = [serverWith(), createMemoryLocalStore()];
		const { session, table } = await visit(server, local);
		const { changeId, result } = table.edit(REFUSED, { paste });
		await pass(100);
		expect(await result).toMatchObject({ ok: false, refused: [{ rowId: "row_gone" }] });
		expect(table.refusedEdits!.get()).toMatchObject([{ changeId, message: expect.any(String), paste, rows: [{ rowId: rowId(1) }, { rowId: "row_gone" }] }]);
		expect([session.connection.get().unsavedUpdates, session.waitingEdits!.get()]).toEqual([0, 0]);
		expect(await local.list()).toMatchObject([{ waiting: 1, edits: 1 }]);
		session.close();
		for (let i = 0; i < 2; i++) {
			const again = await visit(server, local);
			expect(listed(again.table)).toEqual([paste]);
			again.session.close();
		}
		const last = await visit(server, local);
		last.table.discardRefusedEdit!(changeId);
		await pass();
		expect([listed(last.table), await stored(local)]).toEqual([[], "[]"]);
		expect(server.of("table.edit")).toHaveLength(1);
	});

	it("is let go in the visit that heard of it", async () => {
		const [server, local] = [serverWith(), createMemoryLocalStore()];
		const { table } = await visit(server, local);
		const { changeId } = table.edit(REFUSED, { paste });
		await pass(100);
		table.discardRefusedEdit!(changeId);
		await pass();
		expect([listed(table), await stored(local)]).toEqual([[], "[]"]);
		expect(listed((await visit(server, local)).table)).toEqual([]);
	});

	it.each(["open", "left", "reloaded", "background"])("is listed once when it waited without a connection and the table was %s", async (way) => {
		const [server, local] = [serverWith(), createMemoryLocalStore()];
		const first = await visit(server, local);
		first.net.setOnline(false);
		await pass();
		const { changeId } = first.table.edit(REFUSED, { paste });
		if (way === "left") first.table.leave!();
		await pass();
		// Before the answer it waits, and is no refused edit.
		expect([listed(first.table), first.session.connection.get().unsavedUpdates]).toEqual([[], 1]);
		expect(await stored(local)).toContain("quoted");
		let { table } = first;
		if (way === "open" || way === "left") first.net.setOnline(true);
		else first.session.close();
		if (way === "reloaded") ({ table } = await visit(server, local));
		if (way === "background") connectTo(server, { local });
		await pass(1_000);
		if (way === "background") ({ table } = await visit(server, local));
		expect(table.refusedEdits!.get()).toMatchObject([{ changeId, paste }]);
		expect(server.of("table.edit").every((message) => message.changeId === changeId)).toBe(true);
		sessions.at(-1)!.close();
		expect(listed((await visit(server, local)).table)).toEqual([paste]);
	});

	it("is listed once by two tabs of a device, and when the page ended between the entry and the edit", async () => {
		const [server, local] = [serverWith(), createMemoryLocalStore()];
		const first = await visit(server, local);
		first.net.setOnline(false);
		await pass();
		const { changeId } = first.table.edit(REFUSED, { paste });
		await pass();
		const waits = (await entriesOf(local)).find((e) => "table" in (e.data as UnsavedItem))!;
		const other = await visit(server, local);
		first.net.setOnline(true);
		await pass(1_000);
		expect([listed(first.table), listed(other.table)]).toEqual([[paste], [paste]]);
		first.session.close();
		other.session.close();
		await pass();
		const h = local.outbox.open(docAddress("doc_table"));
		await h.ready;
		await h.put(entryForItem(waits.id, waits.data as UnsavedItem));
		await h.close();
		const { table, session } = await visit(server, local);
		await pass(100);
		expect([listed(table), session.connection.get().unsavedUpdates]).toEqual([[paste], 0]);
		expect(await local.list()).toMatchObject([{ edits: 1 }]);
		table.discardRefusedEdit!(changeId);
		await pass();
		expect(await stored(local)).toBe("[]");
	});

	it("never goes to the server, at once, after a reload, or after an undo", async () => {
		const [server, local] = [serverWith(), createMemoryLocalStore()];
		const { net, session, table } = await visit(server, local);
		table.edit(cells(rowId(0)), { paste });
		await pass(100);
		net.setOnline(false);
		await pass();
		table.edit(cells(rowId(1)), { paste });
		await table.undo();
		// It is sent only by the next visit.
		table.redo().catch(() => {});
		await pass();
		session.close();
		await visit(server, local);
		await pass(100);
		const sent = server.of("table.edit");
		expect(sent).toHaveLength(2);
		expect(Object.keys(sent[0]!).sort()).toEqual(["changeId", "n", "ops", "t"]);
		for (const message of sent) expect(Object.keys(message)).not.toContain("paste");
		expect(JSON.stringify(server.received)).not.toMatch(/quoted|晚班/);
		expect(server.cell(rowId(1), NAME)).toBe(`for ${rowId(1)}`);
	});

	it("leaves nothing behind when it was accepted or undone before it was sent", async () => {
		const [server, local] = [serverWith(), createMemoryLocalStore()];
		const { net, table } = await visit(server, local);
		expect(await Promise.all([table.edit(cells(rowId(0)), { paste }).result, pass(100)])).toMatchObject([{ ok: true }, expect.anything()]);
		expect([listed(table), await stored(local)]).toEqual([[], "[]"]);
		net.setOnline(false);
		await pass();
		table.edit(REFUSED, { paste });
		await table.undo();
		await pass();
		expect([listed(table), await stored(local)]).toEqual([[], "[]"]);
		// Done again it is the same paste.
		table.redo().catch(() => {});
		net.setOnline(true);
		await pass(1_000);
		expect(listed(table)).toEqual([paste]);
	});

	it("keeps the text up to the limit, and above it the size", async () => {
		const wide = "é";
		for (const [extra, isKept] of [[-1, true], [0, true], [1, false]] as const) {
			const [server, local] = [serverWith(), createMemoryLocalStore()];
			// Bytes count, not characters.
			const text = wide + "x".repeat(KEPT_PASTE_BYTES - 2 + extra);
			const { session, table } = await visit(server, local);
			table.edit(REFUSED, { paste: { ...paste, text } });
			await pass(100);
			const { text: _, ...size } = paste;
			for (const [entry] of [listed(table), (session.close(), listed((await visit(server, local)).table))]) {
				expect({ ...entry, text: undefined }).toEqual({ ...size, text: undefined });
				expect(entry!.text === text).toBe(isKept);
				expect("text" in entry!).toBe(isKept);
			}
		}
	});

	it("is listed when only this client refused it: one value over rows that are not loaded", async () => {
		const one: PastedText = { text: "one", rows: 1, columns: 1, column: "Name", over: 5 };
		// The rows moved before it was sent, the connection was lost before that, and there was none.
		for (const why of ["stale", "lost", "offline"]) {
			const [server, local] = [serverWith(), createMemoryLocalStore()];
			const { net, table, session } = await visit(server, local);
			const { op } = await range(table, 5);
			const ops = op();
			if (why === "stale") (ops as { range: { revision: string } }).range.revision = "old";
			if (why === "offline") net.setOnline(false);
			if (why === "offline") await pass();
			if (why === "lost") {
				net.pause("up");
				// Waits for an earlier edit, so it was not sent.
				table.edit(cells(rowId(0)));
			}
			const { changeId, result } = table.edit([ops], { paste: one });
			if (why === "lost") net.setOnline(false);
			await pass();
			expect(await result).toMatchObject({ ok: false });
			expect(table.refusedEdits!.get()).toEqual([{ changeId, message: expect.any(String), rows: [], paste: one }]);
			if (why === "stale") expect(table.refusedEdits!.get()[0]!.message).toBe("The rows moved in the meantime");
			session.close();
			net.resume();
			net.setOnline(true);
			expect(listed((await visit(server, local)).table)).toEqual([one]);
		}
	});

	it("is listed when the server refuses a range, and not when it only forgot the query", async () => {
		const server = serverWith();
		const { table } = await visit(server);
		const { op } = await range(table, 5);
		server.refuse = "table.edit";
		table.edit([op()], { paste });
		await pass(100);
		expect(listed(table)).toEqual([paste]);
		// The fake makes another order then, and the edit is not repeated.
		if (IS_FAKE) return;
		server.forgetQueries();
		const { result } = table.edit([op()], { paste });
		await pass(1_000);
		expect([await result, listed(table), server.of("table.edit").length]).toMatchObject([{ ok: true }, [paste], 3]);
	});

	it("is listed when the table is deleted while it waits, with a line per paste, and goes with the last one", async () => {
		const [server, local] = [serverWith(), createMemoryLocalStore()];
		const { net, session, table } = await visit(server, local);
		const { op } = await range(table, 5);
		net.pause("up");
		const one: PastedText = { text: "one", rows: 1, columns: 1, column: "Name", over: 5 };
		table.edit([op()], { paste: one });
		table.edit(cells(rowId(1)), { paste });
		await pass();
		for (const connection of [...server.connections]) (connection as { close(code: number, reason: string): void }).close(CLOSE_DELETED, "The document was deleted");
		await pass(100);
		expect(session.connection.get()).toMatchObject({ state: "rejected", error: { code: "deleted" } });
		const both = expect.arrayContaining([one, paste]);
		expect([listed(table).length, listed(table)]).toEqual([2, both]);
		expect(await local.list()).toMatchObject([{ deleted: true, edits: 2 }]);
		for (const { changeId } of table.refusedEdits!.get()) table.discardRefusedEdit!(changeId);
		await pass(100);
		expect([listed(table), await local.list()]).toEqual([[], []]);
	});

	it("goes on where nothing can be stored", async () => {
		const mem = createMemoryDevice("full");
		const failing: Device = {
			...mem,
			casWrite: () => Promise.reject(new Error("The disk is full")),
		};
		const local = createMemoryLocalStore(failing);
		const server = serverWith();
		const { table, session } = await visit(server, local);
		const taken = table.edit(cells(rowId(0)), { paste });
		table.edit(REFUSED, { paste });
		await pass(100);
		expect([await taken.result, server.cell(rowId(0), NAME), listed(table)]).toMatchObject([{ ok: true }, `for ${rowId(0)}`, [paste]]);
		expect(session.connection.get()).toMatchObject({ state: "live", persistedLocally: false });
	});

	it("is stored as a pending entry and returned with its text after a close/reload before it could be sent", async () => {
		const [server, local] = [serverWith(), createMemoryLocalStore()];
		const { net, table, session } = await visit(server, local);
		const { op } = await range(table, 5);
		const one: PastedText = { text: "pasted range text", rows: 1, columns: 1, column: "Name", over: 5 };
		net.pause("up");
		// An earlier edit holds the range paste behind a fence so it cannot be sent yet.
		table.edit(cells(rowId(0)));
		const { changeId } = table.edit([op()], { paste: one });
		await pass();
		expect(await stored(local)).toContain("pasted range text");
		session.close();
		net.resume();
		const reopened = await visit(server, local);
		await pass(100);
		expect(reopened.table.refusedEdits!.get()).toMatchObject([{ changeId, paste: one }]);
		reopened.table.discardRefusedEdit!(changeId);
		await pass();
		expect([listed(reopened.table), await stored(local)]).toEqual([[], "[]"]);
	});

	it("does not change how an edit without it is refused, or an entry from before it", async () => {
		const [server, local] = [serverWith(), createMemoryLocalStore()];
		const old = { changeId: "chg_old", message: "The column was deleted", rows: [{ rowId: rowId(0), cells: { [NAME]: "old" } }] };
		const h = local.outbox.open(docAddress("doc_table"));
		await h.ready;
		await h.put(entryForItem("refused:chg_old", { refused: old }, { state: "returned", reason: old.message }));
		await h.close();
		const { table } = await visit(server, local);
		table.edit(REFUSED);
		await pass(100);
		expect(table.refusedEdits!.get()).toEqual([old]);
	});
});
