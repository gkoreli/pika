/** The pages of rows: a live text each, over the connection of the table. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CLOSE_DELETED, type DocumentSession, encodeFrame, decodeFrame, FRAME_ROW_UPDATE, FRAME_UPDATE } from "../src/index.ts";
import { createMemoryLocalStore, docAddress, entryForItem, type LocalStore, type UnsavedItem } from "../src/local.ts";
import { type RowTextSession, TABLE_LIMITS, type TableSession } from "../src/table.ts";
import { connectTo, FakeTable } from "./fake-table-server.ts";

const NAME = "col_name";
const entriesOf = async (local: LocalStore, id = "doc_table") => (await local.outbox.list()).find((l) => l.address === docAddress(id))?.entries ?? [];
const rowId = (i: number) => `row_${String(i).padStart(3, "0")}`;
const sessions: DocumentSession[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	for (const s of sessions.splice(0)) s.close();
	vi.useRealTimers();
});
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function serverWith(count = 30): FakeTable {
	return new FakeTable(
		{ revision: 1, primaryColumnId: NAME, columns: [{ id: NAME, name: "Name", type: "text", options: {} }], views: [{ id: "viw_all", name: "All", type: "table", columns: [] }] },
		Array.from({ length: count }, (_, i) => ({ id: rowId(i), cells: { [NAME]: `n${i}` } })),
	);
}
async function join(server: FakeTable, local?: LocalStore) {
	const net = connectTo(server, local ? { local } : {});
	const session = net.client.open("doc_table");
	sessions.push(session);
	await pass();
	return { net, session, table: session.table! };
}
const body = (page: RowTextSession) => page.doc.getText("body").toString();
const type = (page: RowTextSession, text: string) => page.doc.transact(() => page.doc.getText("body").insert(page.doc.getText("body").length, text), page.localOrigin);
const insert = (id: string) => [{ op: "rows.insert" as const, rows: [{ rowId: id, cells: {} }], place: "start" as const }];
const discardPage = (table: TableSession, id: string) => {
	const found = table.refusedEdits!.get().find((e) => e.page?.rowId === id);
	if (found) table.discardRefusedEdit!(found.changeId);
};

it("gives a live text that two windows and an agent write", async () => {
	const server = serverWith();
	const [a, b] = [await join(server), await join(server)];
	const [one, two] = [a.table.openRowText(rowId(1)), b.table.openRowText(rowId(1))];
	expect(one.connection.get().state).toBe("connecting");
	await pass();
	expect(one.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
	expect([one.readOnly, one.assets === a.session.assets, one.summary.get()?.type]).toEqual([false, true, "table"]);
	type(one, "one");
	expect([one.connection.get().unsavedUpdates, a.session.connection.get().unsavedUpdates]).toEqual([1, 1]);
	await pass();
	expect(one.connection.get().unsavedUpdates).toBe(0);
	const origins: unknown[] = [];
	two.doc.on("update", (_u: Uint8Array, origin: unknown) => origins.push(origin));
	type(two, " two");
	server.writePage(rowId(1), "!", "chg_agent");
	await pass();
	expect(body(one)).toBe(body(two));
	expect(server.pageText(rowId(1))).toBe(body(one));
	expect(origins).toContainEqual({ kind: "remote", changeId: "chg_agent" });
	// Nothing of it is in the document of the table, or in another row.
	expect(a.session.doc.share.has("body")).toBe(false);
	const other = a.table.openRowText(rowId(2));
	await pass();
	expect(body(other)).toBe("");
	expect(server.pages.has(rowId(2))).toBe(false);
});

it("shows who else is on the page, until the page is closed or the line is cut", async () => {
	const server = serverWith();
	const [a, b] = [await join(server), await join(server)];
	const one = a.table.openRowText(rowId(1));
	one.awareness.setLocalStateField("user", { label: "Laptop" });
	await pass();
	const two = b.table.openRowText(rowId(1));
	two.awareness.setLocalStateField("user", { label: "Phone" });
	await pass();
	const labels = (page: RowTextSession) => page.presence.get().map((p) => p.label);
	expect([labels(one), labels(two)]).toEqual([["Phone"], ["Laptop"]]);
	// The presence of the document is another one.
	for (const { session } of [a, b]) expect(session.presence.get().map((p) => p.label)).toEqual(["Another window"]);
	two.close();
	await pass();
	expect(labels(one)).toEqual([]);
	const again = b.table.openRowText(rowId(1));
	await pass();
	expect(labels(one)).toHaveLength(1);
	b.net.setOnline(false);
	await pass();
	expect([labels(one), labels(again)]).toEqual([[], []]);
	b.net.setOnline(true);
	await pass(20);
	expect(labels(again)).toEqual(["Laptop"]);
});

it("keeps text written offline, and gets what others wrote meanwhile", async () => {
	const server = serverWith();
	const { net, table, session } = await join(server);
	const page = table.openRowText(rowId(1));
	await pass();
	type(page, "a");
	await pass();
	net.setOnline(false);
	await pass();
	expect(page.connection.get().state).toBe("reconnecting");
	type(page, "b");
	server.writePage(rowId(1), "c", "chg_1");
	expect(page.connection.get().unsavedUpdates).toBe(1);
	net.setOnline(true);
	await pass(20);
	expect(page.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
	expect(session.connection.get().unsavedUpdates).toBe(0);
	expect(body(page)).toBe(server.pageText(rowId(1)));
	expect([...body(page)].sort().join("")).toBe("abc");
});

it("repeats text after a reload, once, whether or not the page is opened again", async () => {
	for (const reopen of [true, false]) {
		const server = serverWith();
		const local = createMemoryLocalStore();
		const first = await join(server, local);
		const page = first.table.openRowText(rowId(1));
		await pass(3_000);
		first.net.pause("down");
		type(page, "arrived");
		await pass();
		first.net.setOnline(false);
		await pass();
		type(page, " later");
		await pass();
		first.session.close();
		expect(server.pageText(rowId(1))).toBe("arrived");
		const net = connectTo(server, { local });
		net.setOnline(false);
		const session = net.client.open("doc_table");
		sessions.push(session);
		await pass();
		expect(session.connection.get().unsavedUpdates).toBe(2);
		const again = reopen ? session.table!.openRowText(rowId(1)) : undefined;
		if (again) expect([body(again), again.connection.get().unsavedUpdates]).toEqual(["arrived later", 2]);
		net.setOnline(true);
		await pass(20);
		expect(server.pageText(rowId(1))).toBe("arrived later");
		expect(session.connection.get().unsavedUpdates).toBe(0);
		await pass(2_000);
		expect(await entriesOf(local)).toEqual([]);
		if (again) expect([body(again), again.connection.get().state]).toEqual(["arrived later", "live"]);
		else expect(server.received.at(-1)?.t).toBe("row.close");
	}
});

it("opens the page of a row that was inserted offline only after the row", async () => {
	const server = serverWith();
	const { net, table } = await join(server);
	net.setOnline(false);
	await pass();
	table.edit(insert("row_new"));
	const page = table.openRowText("row_new");
	const quiet = table.openRowText("row_new");
	type(page, "text");
	expect(body(quiet)).toBe("text");
	net.setOnline(true);
	await pass(20);
	expect(server.pageText("row_new")).toBe("text");
	const order = server.received.map((m) => m.t).filter((t) => t === "table.edit" || t === "row.open");
	expect(order).toEqual(["table.edit", "row.open"]);
	page.close();
	page.close();
	type(quiet, "!");
	await pass();
	expect(server.pageText("row_new")).toBe("text!");
	expect(server.received.some((m) => m.t === "row.close")).toBe(false);
});

it("delivers a page that is closed at once after typing, and shows it when it is opened before the answer", async () => {
	const server = serverWith();
	const { table, net } = await join(server);
	const page = table.openRowText(rowId(1));
	await pass();
	net.pause();
	type(page, "quick");
	page.close();
	const again = table.openRowText(rowId(1));
	expect(body(again)).toBe("quick");
	type(again, " two");
	net.resume();
	await pass();
	expect(server.pageText(rowId(1))).toBe("quick two");
	expect(body(again)).toBe("quick two");
	expect(again.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
});

it("loads a page that is closed and opened again in the same turn, also while its answer is on the way", async () => {
	const server = serverWith();
	server.writePage(rowId(1), "text", "chg_1");
	const { table, net } = await join(server);
	const first = table.openRowText(rowId(1));
	await pass();
	first.close();
	const second = table.openRowText(rowId(1));
	await pass();
	expect([body(second), second.connection.get().state]).toEqual(["text", "live"]);
	net.pause("down");
	second.close();
	const third = table.openRowText(rowId(1));
	await pass();
	third.close();
	const fourth = table.openRowText(rowId(1));
	net.resume();
	await pass();
	expect([body(fourth), fourth.connection.get().state]).toEqual(["text", "live"]);
	server.writePage(rowId(1), "!", "chg_2");
	await pass();
	expect(body(fourth)).toBe("text!");
});

it("says that a refused page is rejected, keeps the text as a refused edit, and does not trouble the rest", async () => {
	const server = serverWith();
	const local = createMemoryLocalStore();
	const { table, session } = await join(server, local);
	const page = table.openRowText(rowId(1));
	await pass();
	server.refuse = "page";
	type(page, "kept");
	const edit = table.edit([{ op: "cells.set", rows: [{ rowId: rowId(2), cells: { [NAME]: "x" } }] }]);
	await pass();
	expect(page.connection.get()).toMatchObject({ state: "rejected", error: { code: "too_large" } });
	// The table lists it, so it is no trouble of the connection, which would be said a second time.
	expect(session.connection.get()).toEqual({ state: "live", unsavedUpdates: 0, persistedLocally: true });
	expect(table.refusedEdits!.get()).toMatchObject([{ page: { rowId: rowId(1), text: "kept" } }]);
	expect([body(page), (await edit.result).ok, (await entriesOf(local)).length]).toEqual(["kept", true, 1]);
	await expect(session.flush()).resolves.toBeUndefined();
	const missing = table.openRowText("row_none");
	await pass();
	expect(missing.connection.get()).toMatchObject({ state: "rejected", unsavedUpdates: 0, error: { code: "not_found" } });
	page.close();
	session.close();
	// After a reload too, and until it is discarded.
	const second = await join(server, local);
	expect([second.session.connection.get().unsavedUpdates, second.table.refusedEdits!.get().length]).toEqual([0, 1]);
	discardPage(second.table, rowId(1));
	expect(second.table.refusedEdits!.get()).toEqual([]);
	await pass();
	expect(await entriesOf(local)).toEqual([]);
	const last = second.table.openRowText(rowId(1));
	expect(body(last)).toBe("");
});

it("keeps what is written after a page refusal, in the same refused edit, and sends nothing of it", async () => {
	const server = serverWith();
	const local = createMemoryLocalStore();
	const { table, session } = await join(server, local);
	const page = table.openRowText(rowId(1));
	const row = table.openRow(rowId(1));
	type(page, "before ");
	await pass(3_000);
	server.refuse = "page";
	type(page, "one");
	await pass();
	expect(row.row.get()).toBeTruthy();
	const sent = () => [server.pageFrames.length, server.of("row.open").length];
	const before = sent();
	type(page, " two");
	await pass();
	expect(sent()).toEqual(before);
	expect(page.connection.get()).toMatchObject({ state: "rejected", error: { code: "too_large" } });
	expect(session.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
	const refused = ({ refusedEdits }: TableSession) =>
		refusedEdits!.get().flatMap((e) => (e.page ? [[e.page.text, e.page.title]] : []));
	expect(refused(table)).toEqual([["before one two", "n1"]]);
	session.close();
	const second = await join(server, local);
	expect(refused(second.table)).toEqual([["before one two", "n1"]]);
});

it("sends what is written after an own deletion that is taken back before the server has it", async () => {
	const server = serverWith();
	const { net, table } = await join(server);
	const page = table.openRowText(rowId(1));
	const row = table.openRow(rowId(1));
	await pass();
	net.setOnline(false);
	await pass();
	table.edit([{ op: "rows.delete", rowIds: [rowId(1)] }]);
	expect(row.row.get()).toBeNull();
	type(page, "written");
	void table.undo();
	net.setOnline(true);
	await pass(1_000);
	expect([server.pageText(rowId(1)), table.refusedEdits!.get()]).toEqual(["written", []]);
});

it("keeps what is written after the document was refused", async () => {
	const server = serverWith();
	const local = createMemoryLocalStore();
	const { table, session } = await join(server, local);
	const page = table.openRowText(rowId(1));
	type(page, "before ");
	await pass();
	for (const connection of [...server.connections]) connection.close(CLOSE_DELETED, "Deleted");
	await pass();
	expect(session.connection.get()).toMatchObject({ state: "rejected", error: { code: "deleted" } });
	const { error } = session.connection.get();
	type(page, "one");
	type(page, " two");
	await pass();
	expect(session.connection.get().error).toBe(error);
	expect(table.refusedEdits!.get()).toHaveLength(1);
	const { deleted } = await local.loadSnapshot("doc_table");
	const entries = await entriesOf(local);
	const doc = new Y.Doc();
	for (const entry of entries) {
		const item = entry.data as UnsavedItem;
		if ("page" in item) for (const update of [item.page.base, item.page.update]) if (update) Y.applyUpdate(doc, update);
	}
	expect([deleted, doc.getText("body").toString()]).toEqual([true, "before one two"]);
});

describe("text that the owner discarded while its page is open", () => {
	const texts = (table: TableSession) =>
		table.refusedEdits!.get().flatMap((e) => (e.page ? [[e.page.text, e.page.title]] : []));
	const inStore = async (local: LocalStore) =>
		(await entriesOf(local))
			.flatMap((entry) => {
				const item = entry.data as UnsavedItem;
				if ("page" in item) return [item.page.base, item.page.update].map((u) => (u ? new TextDecoder("latin1").decode(u) : ""));
				if ("refused" in item && item.refused.page) return [item.refused.page.text];
				return [];
			})
			.join();

	it("does not come back with the next key when the table was deleted", async () => {
		const server = serverWith();
		const local = createMemoryLocalStore();
		const { net, table } = await join(server, local);
		const page = table.openRowText(rowId(1));
		table.openRow(rowId(1));
		type(page, "before ");
		await pass(3_000);
		for (const connection of [...server.connections]) connection.close(CLOSE_DELETED, "Deleted");
		await pass(1_000);
		type(page, "one");
		await pass();
		expect(texts(table)).toEqual([["before one", "n1"]]);
		discardPage(table, rowId(1));
		expect([texts(table), page.isOver!.get()]).toEqual([[], true]);
		// Into the old document, in the same turn, before the device has let go.
		type(page, "two");
		await pass();
		expect(texts(table)).toEqual([["two", "n1"]]);
		type(page, " three");
		await pass();
		expect(texts(table)).toEqual([["two three", "n1"]]);
		expect(await inStore(local)).toContain("two");
		expect(await inStore(local)).not.toMatch(/before|one/);
		expect(await net.client.listLocal()).toMatchObject([{ waiting: 2 }]);
		discardPage(table, rowId(1));
		await pass();
		expect([texts(table), await entriesOf(local)]).toEqual([[], []]);
		type(page, "four");
		await pass();
		expect(texts(table)).toEqual([["four", "n1"]]);
	});

	/** The server has "one two " of the page; "one " is deleted and "mine" written in an update that it refuses while the row exists. */
	async function refusedWhileThere(server: FakeTable, local?: LocalStore) {
		server.writePage(rowId(1), "one two ", "chg_first");
		const [here, other] = [await join(server, local), await join(server)];
		const [page, theirs] = [here.table.openRowText(rowId(1)), other.table.openRowText(rowId(1))];
		await pass();
		const stored = body(page);
		server.refuse = "page";
		page.doc.transact(() => {
			page.doc.getText("body").delete(0, 4);
			page.doc.getText("body").insert(page.doc.getText("body").length, "mine");
		}, page.localOrigin);
		await pass();
		expect(page.connection.get()).toMatchObject({ state: "rejected", error: { code: "too_large" } });
		expect([body(theirs), server.pageText(rowId(1))]).toEqual([stored, "one two "]);
		return { ...here, page, theirs, stored };
	}

	it("shows what the server has of a row that exists, and is written on as before, when it was discarded", async () => {
		const server = serverWith();
		const local = createMemoryLocalStore();
		const { page: old, theirs, table, session, stored } = await refusedWhileThere(server, local);
		discardPage(table, rowId(1));
		expect([old.isOver!.get(), old.connection.get()]).toMatchObject([true, { state: "rejected", unsavedUpdates: 0 }]);
		const page = table.openRowText(rowId(1));
		expect(page.isOver!.get()).toBe(false);
		await pass();
		expect([body(page), page.connection.get()]).toEqual([stored, { state: "live", unsavedUpdates: 0, persistedLocally: true }]);
		type(theirs, " theirs");
		type(page, " later");
		await pass();
		type(page, " keys");
		await pass();
		const all = server.pageText(rowId(1))!;
		expect(all).toContain("one two ");
		for (const words of [" theirs", " later", " keys"]) expect(all.split(words)).toHaveLength(2);
		expect(all).not.toContain("mine");
		expect([body(page).trim(), body(theirs).trim()]).toEqual([all.trim(), all.trim()]);
		expect([texts(table), session.connection.get().unsavedUpdates]).toEqual([[], 0]);
		await pass(3_000);
		expect(await entriesOf(local)).toEqual([]);
	});

	it("keeps what others write before the page is there again, and what is written here at once, when it was discarded", async () => {
		const server = serverWith();
		const { net, page: old, theirs, table } = await refusedWhileThere(server);
		net.pause("down");
		discardPage(table, rowId(1));
		type(old, "now");
		const page = table.openRowText(rowId(1));
		type(theirs, " theirs");
		await pass();
		net.resume();
		await pass(1_000);
		const all = server.pageText(rowId(1))!;
		for (const words of ["one two ", " theirs", "now"]) expect(all).toContain(words);
		expect(all).not.toContain("mine");
		expect([body(page).trim(), body(theirs).trim(), page.connection.get().state]).toEqual([all.trim(), all.trim(), "live"]);
	});

	it("shows others who is on the page once when it was discarded", async () => {
		const server = serverWith();
		const { page: old, theirs, table } = await refusedWhileThere(server);
		for (const [i, one] of [old, theirs].entries()) one.awareness.setLocalStateField("user", { label: `w${i}` });
		await pass();
		discardPage(table, rowId(1));
		const page = table.openRowText(rowId(1));
		page.awareness.setLocalStateField("user", { label: "w0" });
		old.awareness.setLocalStateField("user", { label: "old" });
		await pass();
		expect([page, theirs].map((one) => one.presence.get().map((p) => p.label))).toEqual([["w1"], ["w0"]]);
	});

	it("ends the page for each who has it open, and none of them closes the new one", async () => {
		const server = serverWith();
		const { page, table } = await refusedWhileThere(server);
		const second = table.openRowText(rowId(1));
		expect(second.doc).toBe(page.doc);
		let told = 0;
		second.isOver!.subscribe(() => told++);
		discardPage(table, rowId(1));
		expect([told, page.isOver!.get(), second.isOver!.get()]).toEqual([1, true, true]);
		page.close();
		const next = table.openRowText(rowId(1));
		await pass();
		const closes = server.of("row.close").length;
		// Written by the last one that still shows the old document, as an editor does when it goes.
		type(second, " last");
		second.close();
		second.close();
		await pass();
		expect(server.of("row.close")).toHaveLength(closes);
		expect(next.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
		type(next, " more");
		await pass();
		const all = server.pageText(rowId(1))!;
		expect([all.includes("one two "), all.split(" last").length, all.split(" more").length, body(next).trim()]).toEqual([true, 2, 2, all.trim()]);
		next.close();
		await pass();
		expect(server.of("row.close")).toHaveLength(closes + 1);
	});

	it("takes words from the old document, but not what an undo in it brings back or takes away", async () => {
		const server = serverWith();
		const { page, theirs, table, stored } = await refusedWhileThere(server);
		const undo = new Y.UndoManager(page.doc.getText("body"), { trackedOrigins: new Set([page.localOrigin]) });
		page.doc.transact(() => page.doc.getText("body").delete(0, 2), page.localOrigin);
		await pass();
		discardPage(table, rowId(1));
		undo.undo();
		page.doc.transact(() => page.doc.getText("body").delete(0, 3), page.localOrigin);
		const next = table.openRowText(rowId(1));
		await pass();
		expect([server.pageText(rowId(1))!.trim(), body(theirs), body(next), texts(table)]).toEqual(["one two", stored, stored, []]);
	});

	it("leaves its place to the new one when as many pages are open as there can be", async () => {
		const server = serverWith();
		const { page, table } = await refusedWhileThere(server);
		const others = Array.from({ length: TABLE_LIMITS.openRows - 1 }, (_, i) => table.openRowText(rowId(i + 2)));
		await pass();
		expect(() => table.openRowText(rowId(20))).toThrow(/pages can be open/);
		discardPage(table, rowId(1));
		// Another page takes the place first: what is still written into the old document needs none.
		const taken = table.openRowText(rowId(20));
		type(page, "late");
		page.close();
		await pass();
		expect(() => table.openRowText(rowId(1))).toThrow(/pages can be open/);
		expect([server.pageText(rowId(1))!.includes("one two "), server.pageText(rowId(1))!.split("late").length]).toEqual([true, 2]);
		taken.close();
		const next = table.openRowText(rowId(1));
		await pass();
		expect([next, ...others].map((one) => one.connection.get().state)).toEqual(Array(TABLE_LIMITS.openRows).fill("live"));
		expect(server.mostPages).toBeLessThanOrEqual(16);
	});

	describe("is never sent, nor what it deleted", () => {
		const START = "Server paragraph.";
		type Body = Y.Text;
		const edits: Record<string, (body: Body) => void> = {
			"replaced text of the server": (of) => {
				of.delete(0, 7);
				of.insert(0, "DISCARDED ");
			},
			"deleted text of the server": (of) => of.delete(0, 7),
			"deleted text of another device": (of) => of.delete(of.toString().indexOf("Theirs "), 7),
			"was written into text of the server": (of) => of.insert(3, "DISCARDED"),
			"was written at the end": (of) => of.insert(of.length, "DISCARDED"),
		};
		/** The page as both sides have it, with text of another device in it. */
		async function begin(local?: LocalStore) {
			const server = serverWith();
			server.writePage(rowId(1), START, "chg_first");
			const [here, other] = [await join(server, local), await join(server)];
			const [page, theirs] = [here.table.openRowText(rowId(1)), other.table.openRowText(rowId(1))];
			for (const { table } of [here, other]) table.openRow(rowId(1));
			await pass();
			type(theirs, "Theirs ");
			await pass(1_000);
			expect(body(page)).toBe(body(theirs));
			return { server, here, other, page, theirs, stored: body(page) };
		}
		const edit = (page: RowTextSession, change: (body: Body) => void) => page.doc.transact(() => change(page.doc.getText("body")), page.localOrigin);
		/** Everything that was there is on both sides, with what was written after the discard, once. */
		function expectBoth(server: FakeTable, pages: RowTextSession[], stored: string, words = "new") {
			for (const text of [server.pageText(rowId(1))!, ...pages.map(body)]) {
				expect(text.split(words)).toHaveLength(2);
				expect(text.replace(words, "").trim()).toBe(stored.trim());
			}
		}

		for (const [what, change] of Object.entries(edits)) {
			for (const into of ["old", "new"])
				it(`when it ${what} and the row exists, and more is written into the ${into} document`, async () => {
					const { server, here, page, theirs, stored } = await begin();
					server.refuse = "page";
					edit(page, change);
					await pass();
					expect(here.table.refusedEdits!.get()).toHaveLength(1);
					discardPage(here.table, rowId(1));
					const next = here.table.openRowText(rowId(1));
					type(into === "old" ? page : next, "new");
					await pass(1_000);
					expectBoth(server, [next, theirs], stored);
				});
		}
	});

	it("does not take along what is written while the device lets go of a deleted table", async () => {
		const server = serverWith();
		const memory = createMemoryLocalStore();
		let between: (() => void) | undefined;
		const origList = memory.outbox.list.bind(memory.outbox);
		memory.outbox.list = async () => {
			const loaded = await origList();
			between?.();
			between = undefined;
			return loaded;
		};
		const local: LocalStore = memory;
		const { net, table } = await join(server, local);
		const page = table.openRowText(rowId(1));
		await pass();
		for (const connection of [...server.connections]) connection.close(CLOSE_DELETED, "Deleted");
		await pass();
		type(page, "one");
		await pass();
		between = () => type(page, "two");
		discardPage(table, rowId(1));
		await pass();
		expect(texts(table)).toEqual([["two", undefined]]);
		expect(await inStore(memory)).toContain("two");
		expect(await net.client.listLocal()).toMatchObject([{ waiting: 1, deleted: true }]);
	});
});

it("refuses one page without the others", async () => {
	const server = serverWith();
	const { table } = await join(server);
	const [bad, good] = [table.openRowText(rowId(1)), table.openRowText(rowId(2))];
	await pass();
	server.refuse = "page";
	type(bad, "big");
	await pass();
	type(good, "small");
	await pass();
	expect([bad.connection.get().state, good.connection.get().state]).toEqual(["rejected", "live"]);
	expect(server.pageText(rowId(2))).toBe("small");
	expect(table.refusedEdits!.get()).toMatchObject([{ page: { rowId: rowId(1), text: "big" } }]);
	discardPage(table, rowId(1));
	bad.close();
	const again = table.openRowText(rowId(1));
	await pass();
	expect([again.connection.get().state, body(again)]).toEqual(["live", ""]);
});

it("opens at most eight, and sends the text of many closed pages without going over the limit", async () => {
	const server = serverWith();
	const { net, table, session } = await join(server);
	net.setOnline(false);
	await pass();
	for (let i = 0; i < 20; i++) {
		const page = table.openRowText(rowId(i));
		type(page, `page ${i}`);
		page.close();
	}
	const open = Array.from({ length: TABLE_LIMITS.openRows }, (_, i) => table.openRowText(rowId(20 + i)));
	expect(() => table.openRowText(rowId(0))).toThrow(/At most/);
	net.setOnline(true);
	await pass(20);
	expect(Array.from({ length: 20 }, (_, i) => server.pageText(rowId(i)))).toEqual(Array.from({ length: 20 }, (_, i) => `page ${i}`));
	expect(open.map((page) => page.connection.get().state)).toEqual(open.map(() => "live"));
	expect(server.mostPages).toBe(TABLE_LIMITS.openRows + 1);
	expect(session.connection.get().unsavedUpdates).toBe(0);
});

it("sends nothing to a server without tables, and ends with the document", async () => {
	const server = serverWith();
	const { table, session } = await join(server);
	const page = table.openRowText(rowId(1));
	await pass();
	session.close();
	page.close();
	expect(() => table.openRowText(rowId(1))).toThrow(/closed/);
	const old = serverWith();
	old.features = undefined;
	const local = createMemoryLocalStore();
	const doc = new Y.Doc();
	doc.getText("body").insert(0, "x");
	const h = local.outbox.open(docAddress("doc_table"));
	await h.ready;
	await h.put(entryForItem("k", { page: { rowId: rowId(1), update: Y.encodeStateAsUpdate(doc) } }));
	await h.close();
	const other = await join(old, local);
	expect(() => other.table.openRowText(rowId(1))).toThrow(/does not serve tables/);
	expect([old.received.filter((m) => m.t.startsWith("row.")), old.pageFrames]).toEqual([[], []]);
	expect(other.session.connection.get().unsavedUpdates).toBe(1);
});

it("puts the number of the page into its frames, and leaves the others as they were", () => {
	const payload = new Uint8Array([9, 8, 7]);
	for (const frame of [
		{ kind: FRAME_ROW_UPDATE, n: 5, page: 70_000, changeId: "chg_1", payload },
		{ kind: FRAME_UPDATE, n: 6, payload },
	]) {
		const { payload: read, ...rest } = decodeFrame(encodeFrame(frame));
		expect({ ...rest, payload: [...read] }).toEqual({ ...frame, payload: [...payload] });
	}
	expect([...encodeFrame({ kind: FRAME_UPDATE, n: 6, payload })]).toEqual([1, 0, 0, 0, 6, 0, 9, 8, 7]);
	expect(() => decodeFrame(new Uint8Array([FRAME_ROW_UPDATE, 0, 0, 0, 1, 0, 0, 0]))).toThrow(/Malformed/);
	expect(() => encodeFrame({ kind: FRAME_UPDATE, n: 1, page: 1, payload })).toThrow();
});

describe("refused text on this device", () => {
	const DOC = "doc_table";
	const refusePage = (server: FakeTable) => {
		server.refuse = "page";
	};
	const texts = (from: { table: TableSession }) =>
		from.table.refusedEdits!.get().flatMap((e) => (e.page ? [{ id: e.page.rowId, title: e.page.title, text: e.page.text }] : []));
	const waiting = async (local: LocalStore) => (await entriesOf(local, DOC)).filter((entry) => entry.state !== "confirmed").length;
	/** Text on the server, then text written offline. */
	async function write(server: FakeTable, local: LocalStore) {
		const here = await join(server, { ...local, list: async () => [] });
		here.table.openRow(rowId(1));
		const page = here.table.openRowText(rowId(1));
		await pass();
		type(page, "stored ");
		await pass(3_000);
		server.writePage(rowId(1), "theirs ", "chg_theirs");
		await pass();
		here.net.setOnline(false);
		await pass();
		type(page, "offline");
		await pass();
		return { ...here, page };
	}
	const SEEN = "stored theirs offline";
	/** The server refuses the page update when the table is opened again. */
	async function refused(server: FakeTable, local: LocalStore) {
		const { session } = await write(server, local);
		session.close();
		refusePage(server);
		return join(server, local);
	}

	it("shows the whole page as it was last seen, in this visit and after a reload", async () => {
		for (const reload of [false, true]) {
			const server = serverWith();
			const local = createMemoryLocalStore();
			let here: Awaited<ReturnType<typeof join>>;
			if (reload) here = await refused(server, local);
			else {
				const visit = await write(server, local);
				visit.page.close();
				refusePage(server);
				visit.net.setOnline(true);
				here = visit;
			}
			await pass(1_000);
			expect(texts(here)).toEqual([{ id: rowId(1), title: "n1", text: SEEN }]);
			discardPage(here.table, rowId(1));
			await pass();
			expect([texts(here), await entriesOf(local, DOC)]).toEqual([[], []]);
		}
	});

	it("shows a page with unsent text after a reload without the server", async () => {
		const server = serverWith();
		const local = createMemoryLocalStore();
		(await write(server, local)).session.close();
		const net = connectTo(server, { local });
		net.setOnline(false);
		const next = net.client.open(DOC);
		sessions.push(next);
		await pass();
		const page = next.table!.openRowText(rowId(1));
		expect([body(page), page.connection.get().unsavedUpdates]).toEqual([SEEN, 1]);
		type(page, "!");
		net.setOnline(true);
		await pass(1_000);
		expect([body(page), server.pageText(rowId(1)), texts({ table: next.table! })]).toEqual([`${SEEN}!`, `${SEEN}!`, []]);
	});

	it("has what an unsent edit continues, also when a part of it was confirmed, and what others wrote after it", async () => {
		const server = serverWith();
		const local = createMemoryLocalStore();
		const { net, session, table } = await join(server, local);
		const page = table.openRowText(rowId(1));
		await pass();
		type(page, "one ");
		await pass();
		type(page, "two ");
		net.pause("up");
		type(page, "three ");
		await pass();
		type(page, "four ");
		server.writePage(rowId(1), "theirs", "chg_theirs");
		await pass(5_000);
		net.setOnline(false);
		await pass();
		const seen = body(page);
		expect(seen).toContain("theirs");
		session.close();
		refusePage(server);
		expect(texts(await join(server, local))).toMatchObject([{ text: seen }]);
	});

	it("writes nothing for a page that is only read or for what others write, and the page once for a run of typing", async () => {
		async function watch(isOpen: boolean) {
			const server = serverWith();
			const local = createMemoryLocalStore();
			const { table, session } = await join(server, local);
			await pass(5_000);
			const page = isOpen ? table.openRowText(rowId(1)) : undefined;
			await pass();
			const save = vi.spyOn(local, "saveSnapshot");
			const writeSpy = vi.spyOn(session.holder!.get(), "write");
			for (let i = 0; i < 20; i++) {
				server.writePage(rowId(1), "text of others ", `chg_${i}`);
				await pass(200);
			}
			return { local, page, save, writeSpy };
		}
		const closed = await watch(false);
		const { local, page: opened, save, writeSpy } = await watch(true);
		const page = opened!;
		expect(body(page)).toContain("text of others");
		expect([closed.writeSpy.mock.calls.length, writeSpy.mock.calls.length]).toEqual([0, 0]);
		expect(save.mock.calls.length).toBe(closed.save.mock.calls.length);
		for (let i = 0; i < 15; i++) {
			type(page, "x");
			await pass(100);
		}
		const added = writeSpy.mock.calls.flatMap(([batch]) => (batch.put ?? []).filter((e) => e.state === "pending"));
		const items = added.map((e) => (e.data as { page: { base?: Uint8Array } }).page);
		expect(items.map(({ base }) => base !== undefined)).toEqual(Array.from({ length: 15 }, (_, i) => i === 0));
		const confirmedCount = writeSpy.mock.calls.filter(([batch]) => batch.put?.some((e) => e.state === "confirmed")).length;
		const removedCount = () => writeSpy.mock.calls.filter(([batch]) => (batch.remove?.length ?? 0) > 0).length;
		expect([added.length, confirmedCount, removedCount()]).toEqual([15, 15, 0]);
		await pass(2_000);
		expect([removedCount(), await entriesOf(local, DOC)]).toEqual([1, []]);
		type(page, "y");
		await pass();
		expect((await entriesOf(local, DOC))[0]!.data).toMatchObject({ page: { base: expect.any(Uint8Array) } });
	});

	it("lists the refused texts of several rows, and lets go of each by itself", async () => {
		const server = serverWith();
		const local = createMemoryLocalStore();
		const first = await join(server, { ...local, list: async () => [] });
		first.net.setOnline(false);
		await pass();
		type(first.table.openRowText("row_none_1"), "first");
		type(first.table.openRowText("row_none_2"), "second");
		first.session.close();
		const next = await join(server, local);
		expect(texts(next).map(({ id, text }) => [id, text])).toEqual([["row_none_1", "first"], ["row_none_2", "second"]]);
		discardPage(next.table, "row_none_1");
		await pass();
		expect(texts(next).map(({ id }) => id)).toEqual(["row_none_2"]);
		expect(await waiting(local)).toBe(1);
	});

	it("takes claimed row-page edits into an already-open row page in one takeIn path before sending", async () => {
		const server = serverWith();
		const local = createMemoryLocalStore();
		const quiet = { ...local, list: async () => [] };
		const tab1 = await join(server, quiet);
		const tab2 = await join(server, quiet);
		tab1.net.setOnline(false);
		tab2.net.setOnline(false);
		await pass();

		const openOnTab2 = tab2.table.openRowText(rowId(1));
		expect(body(openOnTab2)).toBe("");

		const openOnTab1 = tab1.table.openRowText(rowId(1));
		type(openOnTab1, "claimed page words");
		await pass();
		openOnTab1.close();
		tab1.session.close();
		await pass(100);

		// Tab 2 is still offline, and its already-open row page took the claimed words in!
		expect(body(openOnTab2)).toBe("claimed page words");
		expect(openOnTab2.connection.get().unsavedUpdates).toBe(1);

		// Going online sends them once to the server.
		tab2.net.setOnline(true);
		await pass(1_000);
		expect(server.pageText(rowId(1))).toBe("claimed page words");
		expect(openOnTab2.connection.get().unsavedUpdates).toBe(0);
	});
});
