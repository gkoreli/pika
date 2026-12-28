/** What this device has of tables and the pages of their rows: listed without the server, and sent without a view. */
import type { DocumentSession } from "@pika/documents";
import { DocumentError } from "@pika/documents";
import { createMemoryLocalStore, docAddress, type LocalStore, type UnsavedItem } from "@pika/documents/browser";
import type { MemoryClient } from "@pika/documents/memory";
import { rowAnchor, type RowTextSession, type TableOp } from "@pika/documents/table";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createMemoryTables, type MemoryTables } from "../../src/memory/index.ts";
import { COUNT, insert, loadText, NAME, openDatabase, rowId, schema, set } from "./setup.ts";

const sessions: DocumentSession[] = [];
afterEach(() => {
	for (const session of sessions.splice(0)) session.close();
	vi.restoreAllMocks();
});
const entriesOf = async (local: LocalStore, id = "doc_a") => (await local.outbox.list()).find((l) => l.address === docAddress(id))?.entries ?? [];
const until = (check: () => unknown) => vi.waitFor(async () => expect(await check()).toBeTruthy(), { timeout: 3_000, interval: 5 });
const settle = () => new Promise((r) => setTimeout(r, 40));
const { textModule, sourceOf } = await loadText();

async function start(...ids: string[]): Promise<MemoryTables> {
	const tables = await createMemoryTables({ text: textModule, openDatabase, tables: ids.map((id) => ({ id, title: id, schema: schema() })) });
	const rows = [0, 1, 2].map((i) => ({ rowId: rowId(i), cells: { [NAME]: `n${i}` } }));
	for (const id of ids) tables.table(id).edit({ changeId: `chg_seed_${id}`, ops: [{ op: "rows.insert", rows, place: "start" }] });
	return tables;
}
function show({ client }: Pick<MemoryClient, "client">, id: string): DocumentSession {
	const session = client.open(id);
	sessions.push(session);
	return session;
}
async function live(from: Pick<MemoryClient, "client">, id: string): Promise<DocumentSession> {
	const session = show(from, id);
	await until(() => session.connection.get().state === "live" && session.table?.schema.get());
	return session;
}
const write = (page: RowTextSession, text: string) => page.doc.transact(() => sourceOf(page.doc).insert(sourceOf(page.doc).length, text), page.localOrigin);
const nameOf = (tables: MemoryTables, id: string, row: string) => tables.table(id).reads.row({ row }).row.cells.Name;
function pageOf(tables: MemoryTables, id: string, row: string): string {
	const doc = new Y.Doc();
	Y.applyUpdate(doc, tables.table(id).pageContent(row, Y.encodeStateVector(doc)));
	return sourceOf(doc).toString();
}
const only = async (from: Pick<MemoryClient, "client">, id: string) => (await from.client.listLocal()).find((d) => d.id === id);

/** An earlier visit without a connection: a cell, a new row, text on its page, and text on the page of an old row. Its client sends nothing in the background. */
async function leaveEdits(tables: MemoryTables, local: LocalStore, id: string): Promise<void> {
	const visit = tables.addClient({ local: { ...local, list: async () => [] } });
	const session = await live(visit, id);
	visit.setOnline(false);
	const table = session.table!;
	table.edit(set(rowId(1), "offline"));
	table.edit(insert("row_new", null, "new"));
	for (const [row, text] of [["row_new", "on the new page"], [rowId(2), "on an old page"]] as const) {
		const page = table.openRowText(row);
		write(page, text);
		page.close();
	}
	await settle();
	session.close();
	await settle();
}

it("lists the offline edits of a table and of its row pages, and sends them in order after a restart, without a view", async () => {
	const tables = await start("doc_a", "doc_b");
	const local = createMemoryLocalStore();
	for (const id of ["doc_a", "doc_b"]) await leaveEdits(tables, local, id);
	const offline = tables.addClient({ local });
	offline.setOnline(false);
	expect(await only(offline, "doc_a")).toEqual({ id: "doc_a", summary: expect.objectContaining({ title: "doc_a", type: "table" }), waiting: 4, edits: 4 });
	expect(nameOf(tables, "doc_a", rowId(1))).toBe("n1");

	const watcher = await live(tables, "doc_a");
	const seen: number[] = [];
	watcher.presence.subscribe(() => seen.push(watcher.presence.get().length));
	const next = tables.addClient({ local });
	await until(async () => (await next.client.listLocal()).every((d) => d.waiting === 0));
	for (const id of ["doc_a", "doc_b"]) {
		expect([nameOf(tables, id, rowId(1)), nameOf(tables, id, "row_new")]).toEqual(["offline", "new"]);
		expect([pageOf(tables, id, "row_new"), pageOf(tables, id, rowId(2))]).toEqual(["on the new page", "on an old page"]);
		expect(tables.table(id).reads.rowCount).toBe(4);
	}
	expect(seen.every((n) => n === 0)).toBe(true);
	expect(await only(next, "doc_a")).toMatchObject({ summary: { title: "doc_a" } });
});

it("lets open() win over the background, and sends nothing twice", async () => {
	for (let steps = 0; steps < 12; steps++) {
		const tables = await start("doc_a");
		const local = createMemoryLocalStore();
		await leaveEdits(tables, local, "doc_a");
		const next = tables.addClient({ local });
		for (let i = 0; i < steps * 3; i++) await Promise.resolve();
		const session = await live(next, "doc_a");
		await session.flush();
		await session.table!.edit(set(rowId(1), "and on")).result;
		expect([nameOf(tables, "doc_a", rowId(1)), pageOf(tables, "doc_a", "row_new"), tables.table("doc_a").reads.rowCount]).toEqual(["and on", "on the new page", 4]);
		await settle();
		expect(await only(next, "doc_a")).toMatchObject({ waiting: 0 });
		session.close();
	}
});

it("leaves out what another tab sent while it was offline", async () => {
	const tables = await start("doc_a");
	const local = createMemoryLocalStore();
	await leaveEdits(tables, local, "doc_a");
	const slow = tables.addClient({ local });
	slow.setOnline(false);
	await settle();
	const quick = tables.addClient({ local });
	await until(async () => (await only(quick, "doc_a"))?.waiting === 0);
	const edit = vi.spyOn(tables.table("doc_a"), "edit");
	slow.setOnline(true);
	await settle();
	expect(edit).not.toHaveBeenCalled();
	expect(pageOf(tables, "doc_a", "row_new")).toBe("on the new page");
});

it("keeps the edits of a table that was deleted elsewhere, shows them when it is opened, and forgets them when they are discarded", async () => {
	const tables = await start("doc_a", "doc_b");
	const local = createMemoryLocalStore();
	for (const id of ["doc_a", "doc_b"]) await leaveEdits(tables, local, id);
	await tables.client.delete("doc_a");
	const next = tables.addClient({ local });
	await until(async () => (await only(next, "doc_a"))?.deleted);
	await until(async () => (await only(next, "doc_b"))?.waiting === 0);
	expect(await only(next, "doc_a")).toMatchObject({ summary: { title: "doc_a", type: "table" }, waiting: 4, deleted: true });

	const session = show(next, "doc_a");
	await until(() => session.connection.get().state === "rejected");
	expect(session.connection.get()).toMatchObject({ error: { code: "deleted" }, unsavedUpdates: 4 });
	// It cannot be opened any more, but what was written can be read.
	expect(session.table!.refusedEdits!.get().filter((e) => !e.page).map(({ rows }) => rows)).toEqual([
		[{ rowId: rowId(1), cells: { [NAME]: "offline" } }],
		[{ rowId: "row_new", cells: { [NAME]: "new" } }],
	]);
	const pages = session.table!.refusedEdits!.get().flatMap((e) => (e.page ? [[e.page.rowId, e.page.text]] : []));
	expect(pages).toEqual([["row_new", "on the new page"], [rowId(2), "on an old page"]]);
	session.close();
	await settle();
	const [cell, row, onNew, onOld] = (await entriesOf(local)).map((e) => e.data as UnsavedItem);
	expect([cell, row]).toMatchObject([{ table: { ops: set(rowId(1), "offline") } }, { table: { ops: insert("row_new", null, "new") } }]);
	expect([onNew, onOld]).toMatchObject([{ page: { rowId: "row_new" } }, { page: { rowId: rowId(2) } }]);

	await next.client.discardLocal("doc_a");
	expect(await only(next, "doc_a")).toBeUndefined();
	expect(await entriesOf(local)).toEqual([]);
});

it("lets go of each thing that waits for a deleted table by itself, and of the table with the last one", async () => {
	const tables = await start("doc_a");
	const local = createMemoryLocalStore();
	const quiet = { ...local, list: async () => [] };
	const visit = tables.addClient({ local: quiet });
	const first = await live(visit, "doc_a");
	visit.setOnline(false);
	first.table!.edit(set(rowId(0), "typed"));
	first.table!.edit([{ op: "column.add", column: { id: "col_new", name: "Owner", type: "text", options: {} } }]);
	first.table!.edit([{ op: "rows.delete", rowIds: [rowId(1)] }]);
	const page = first.table!.openRowText(rowId(2));
	write(page, "on the page");
	page.close();
	first.createThread(rowAnchor(rowId(2), { quote: "n2", label: "Row n2" }), "Why?");
	await settle();
	first.close();
	await tables.client.delete("doc_a");

	const client = tables.addClient({ local: quiet });
	const listed = ({ table, refusedComments }: DocumentSession) => [
		table!.refusedEdits!.get().filter((e) => !e.page).map(({ rows, names }) => [...rows.flatMap(({ cells }) => Object.values(cells)), ...(names ?? [])].join()),
		table!.refusedEdits!.get().flatMap((e) => (e.page ? [e.page.rowId] : [])),
		refusedComments!.get().map(({ text, quote }) => [text, quote]),
	];
	const open = async () => {
		const session = show(client, "doc_a");
		await until(() => session.connection.get().state === "rejected");
		return session;
	};
	let session = await open();
	expect(listed(session)).toEqual([["typed", "Owner", ""], [rowId(2)], [["Why?", "n2"]]]);
	// The list of documents counts what is listed here. The place of the comment is stored too, and is no edit.
	expect(await local.list()).toMatchObject([{ waiting: 6, edits: 5 }]);
	const typed = session.table!.refusedEdits!.get().find((e) => !e.page)!;
	session.table!.discardRefusedEdit!(typed.changeId);
	session.close();
	await settle();
	// It stays gone, and the rest stays.
	session = await open();
	expect(listed(session)).toEqual([["Owner", ""], [rowId(2)], [["Why?", "n2"]]]);
	for (const { changeId } of session.table!.refusedEdits!.get()) session.table!.discardRefusedEdit!(changeId);
	await settle();
	expect(await local.list()).toMatchObject([{ id: "doc_a", deleted: true }]);
	session.discardRefusedComment!(session.refusedComments!.get()[0]!.id);
	await settle();
	expect([listed(session), session.connection.get().unsavedUpdates, session.threads.get()]).toEqual([[[], [], []], 0, []]);
	expect([await local.list(), await entriesOf(local)]).toEqual([[], []]);
});

it("keeps the text of a row page that the server refuses (size limit), sends the rest, and does not ask again", async () => {
	const tables = await start("doc_a", "doc_b");
	const local = createMemoryLocalStore();
	for (const id of ["doc_a", "doc_b"]) await leaveEdits(tables, local, id);
	const origApply = tables.table("doc_a").applyPageUpdate.bind(tables.table("doc_a"));
	vi.spyOn(tables.table("doc_a"), "applyPageUpdate").mockImplementation((row, update, source) => {
		if (row === rowId(2)) throw new DocumentError("too_large", "The page is full");
		return origApply(row, update, source);
	});
	const load = vi.spyOn(local, "loadSnapshot");
	const next = tables.addClient({ local });
	await until(async () => (await only(next, "doc_a"))?.waiting === 1 && (await only(next, "doc_b"))?.waiting === 0);
	expect([nameOf(tables, "doc_a", rowId(1)), pageOf(tables, "doc_a", "row_new")]).toEqual(["offline", "on the new page"]);
	expect(await entriesOf(local)).toMatchObject([{ state: "returned", kind: "page", data: { page: { rowId: rowId(2) } } }]);
	expect((await only(next, "doc_a"))?.deleted).toBeUndefined();
	const asked = load.mock.calls.length;
	(await live(next, "doc_b")).close();
	await settle();
	expect(load.mock.calls.slice(asked).map(([id]) => id)).not.toContain("doc_a");
});

it("goes on after an edit of a table that the server refuses", async () => {
	const tables = await start("doc_a", "doc_b");
	const local = createMemoryLocalStore();
	for (const id of ["doc_a", "doc_b"]) await leaveEdits(tables, local, id);
	tables.refuseNextEdit(new DocumentError("invalid_operation", "Refused on purpose"));
	const next = tables.addClient({ local });
	// Only the refused edit is left.
	await until(async () => (await only(next, "doc_a"))?.waiting === 1 && (await only(next, "doc_b"))?.waiting === 0);
	expect([nameOf(tables, "doc_a", rowId(1)), nameOf(tables, "doc_a", "row_new"), nameOf(tables, "doc_b", rowId(1))]).toEqual(["n1", "new", "offline"]);
});

it("accepts offline page text of a deleted row while its page exists, and shows it when the row is restored (decision 8)", async () => {
	const tables = await start("doc_a");
	const local = createMemoryLocalStore();
	const visit = tables.addClient({ local: { ...local, list: async () => [] } });
	const first = await live(visit, "doc_a");
	const row = first.table!.openRow(rowId(1));
	const page = first.table!.openRowText(rowId(1));
	await until(() => page.connection.get().state === "live" && row.row.get());
	write(page, "# Plan\n\n");
	await until(() => page.connection.get().unsavedUpdates === 0);
	visit.setOnline(false);
	write(page, "- **mine**\n");
	await settle();
	first.close();
	tables.table("doc_a").edit({ changeId: "chg_gone", ops: [{ op: "rows.delete", rowIds: [rowId(1)] }] });

	const next = tables.addClient({ local: { ...local, list: async () => [] } });
	const session = await live(next, "doc_a");
	await until(() => session.connection.get().unsavedUpdates === 0);
	expect(session.table!.refusedEdits!.get()).toEqual([]);
	// Restoring the deleted row brings it back with the page text written while it was deleted.
	tables.table("doc_a").reverse({ changeId: "chg_restore", target: "chg_gone" });
	expect(pageOf(tables, "doc_a", rowId(1))).toBe("# Plan\n\n- **mine**\n");
	session.close();
});

it("keeps what a refused edit of an earlier visit wrote until it is discarded, sent by an open table or in the background", async () => {
	const gone: TableOp[] = [{ op: "rows.delete", rowIds: [rowId(1)] }];
	const paste: TableOp[] = [{ op: "cells.set", rows: [0, 1, 2].map((i) => ({ rowId: rowId(i), cells: { [NAME]: `typed ${i}` } })) }];
	const cases: { mine: TableOp[]; theirs: TableOp[]; kept: string[] }[] = [
		{ mine: set(rowId(1), "typed"), theirs: gone, kept: ["typed"] },
		{ mine: set(rowId(1), 0.5, COUNT), theirs: [{ op: "column.delete", columnId: COUNT }], kept: ["0.5"] },
		// One refused cell refuses the whole edit, so the text of the others is kept too.
		{ mine: paste, theirs: gone, kept: ["typed 0", "typed 1", "typed 2"] },
		{ mine: [{ op: "rows.delete", rowIds: [rowId(1)] }], theirs: gone, kept: [] },
		{ mine: insert("row_new", rowId(1), "new"), theirs: gone, kept: [] },
	];
	for (const background of [false, true]) {
		for (const { mine, theirs, kept } of cases) {
			const tables = await start("doc_a");
			const local = createMemoryLocalStore();
			const quiet = { ...local, list: async () => [] };
			const visit = tables.addClient({ local: quiet });
			const first = await live(visit, "doc_a");
			visit.setOnline(false);
			first.table!.edit(mine);
			await settle();
			first.close();
			tables.table("doc_a").edit({ changeId: "chg_theirs", ops: theirs });
			if (background) {
				const sender = tables.addClient({ local });
				await until(async () => (await only(sender, "doc_a"))?.waiting === (kept.length > 0 ? 1 : 0));
				await settle();
			}
			const texts = ({ table }: DocumentSession) => table!.refusedEdits!.get().flatMap(({ rows }) => rows.flatMap(({ cells }) => Object.values(cells).map(String)));
			for (let i = 0; i < 2; i++) {
				const session = await live(tables.addClient({ local: quiet }), "doc_a");
				await until(() => session.connection.get().unsavedUpdates === 0);
				expect(texts(session)).toEqual(kept);
				await settle();
				if (i === 1) for (const { changeId } of session.table!.refusedEdits!.get()) session.table!.discardRefusedEdit!(changeId);
				session.close();
				await settle();
			}
			expect(await entriesOf(local)).toEqual([]);
		}
	}
});

it("keeps a comment that was written offline on a row that was deleted meanwhile", async () => {
	const tables = await start("doc_a");
	const local = createMemoryLocalStore();
	const visit = tables.addClient({ local: { ...local, list: async () => [] } });
	const first = await live(visit, "doc_a");
	visit.setOnline(false);
	const { id } = first.createThread(rowAnchor(rowId(1), { quote: "n1", label: "n1" }), "About this row");
	await settle();
	first.close();
	tables.table("doc_a").edit({ changeId: "chg_gone", ops: [{ op: "rows.delete", rowIds: [rowId(1)] }] });
	const session = await live(tables.addClient({ local }), "doc_a");
	await session.flush();
	const other = await live(tables, "doc_a");
	expect(other.threads.get()).toMatchObject([{ id, status: "open", messages: [{ text: "About this row" }] }]);
});

it("counts a refused edit among what is only on this device, and keeps it when the table is deleted afterwards", async () => {
	const tables = await start("doc_a");
	const local = createMemoryLocalStore();
	const quiet = { ...local, list: async () => [] };
	const visit = tables.addClient({ local: quiet });
	const first = await live(visit, "doc_a");
	visit.setOnline(false);
	first.table!.edit(set(rowId(1), "typed"));
	await settle();
	first.close();
	tables.table("doc_a").edit({ changeId: "chg_gone", ops: [{ op: "rows.delete", rowIds: [rowId(1)] }] });
	const sender = tables.addClient({ local });
	await until(async () => (await entriesOf(local)).some((e) => e.state === "returned" && e.kind === "table"));
	await settle();
	expect(await only(sender, "doc_a")).toMatchObject({ waiting: 1 });
	// Nothing is left to send, so it is not asked for again.
	const load = vi.spyOn(local, "loadSnapshot");
	(await live(sender, "doc_a")).close();
	await settle();
	const asked = load.mock.calls.length;
	await settle();
	expect(load.mock.calls.length).toBe(asked);

	await tables.client.delete("doc_a");
	await local.markDeleted("doc_a");
	expect(await only(sender, "doc_a")).toMatchObject({ waiting: 1, deleted: true });
	const session = show(tables.addClient({ local: quiet }), "doc_a");
	await until(() => session.connection.get().state === "rejected");
	expect(session.table!.refusedEdits!.get()).toMatchObject([{ rows: [{ cells: { [NAME]: "typed" } }] }]);
});
