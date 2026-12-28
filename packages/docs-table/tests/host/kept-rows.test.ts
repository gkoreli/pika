/** Undo and revert of new rows on whose pages somebody wrote meanwhile, through client sessions. */
import type { DocumentVersion, JsonValue, RevertKept } from "@pika/documents";
import type { DocumentStorage } from "@pika/documents/storage";
import type { AgentRowEdit, RowId, RowTextSession, TableOp, UndoResult } from "@pika/documents/table";
import * as Y from "yjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TableScript } from "../../src/host/index.ts";
import { ada, bob, codeOf, COUNT, ID, insert, loadText, NAME, opened, pass, rowId, type Setup, STATUS, set, setup } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});
const OWNER = { kind: "owner" };
const ADA = { kind: "agent", agent: ada };
async function settled<T>(run: Promise<T>): Promise<T> {
	await pass(1_000);
	return run;
}
async function start(count = 5) {
	const { sourceOf } = await loadText();
	made = await setup(count);
	const { tables } = made;
	const mine = await made.open();
	const theirs = await made.open(tables.addClient());
	await opened(mine.table);
	const server = () => tables.table(ID);
	const storage = () => (server() as unknown as { storage: DocumentStorage }).storage;
	const text = (id: RowId) => {
		const doc = new Y.Doc();
		Y.applyUpdate(doc, server().pageContent(id, new Uint8Array([0])));
		return sourceOf(doc).toString();
	};
	const type = (page: RowTextSession, words: string) => page.doc.transact(() => sourceOf(page.doc).insert(0, words), page.localOrigin);
	const clear = (page: RowTextSession) => page.doc.transact(() => (sourceOf(page.doc) as unknown as { delete(at: number, length: number): void }).delete(0, sourceOf(page.doc).length), page.localOrigin);
	/** In the window of the other client. */
	const write = async (id: RowId, words: string) => {
		const page = theirs.table.openRowText(id);
		await pass(100);
		type(page, words);
		await pass(100);
		return page;
	};
	const agent = (edits: AgentRowEdit[], who = ada, changeId?: string) => {
		const result = tables.tableAgent(who).editRows(ID, edits, changeId === undefined ? {} : { changeId });
		if (!result.ok) throw new Error(JSON.stringify(result.refused));
		return result.rows.map(({ row }) => row);
	};
	const append = (id: RowId, content: string): AgentRowEdit => ({ page: id, ops: [{ op: "insert", at: "end", content }] });
	const edit = async (ops: TableOp[]) => {
		const result = await settled(mine.table.edit(ops).result);
		if (!result.ok) throw result.error;
	};
	return {
		...made, ...mine, theirs, server, storage, text, type, clear, write, agent, append, edit,
		undo: () => settled(mine.table.undo()),
		redo: () => settled(mine.table.redo()),
		version: (id: string) => (server().execute({ type: "version.create", versionId: id, name: id }) as unknown as DocumentVersion).id,
		restore: (id: string) => void server().execute({ type: "version.restore", versionId: id, newVersionId: `ver_of_${id}` }),
	};
}
const rows = (...ids: [RowId, RowId?][]): TableOp[] => [{ op: "rows.insert", place: { after: null, before: null }, rows: ids.map(([id, pageOf]) => ({ rowId: id, cells: { [NAME]: id }, ...(pageOf && { pageOf }) })) }];
const page = (id: RowId, author?: object) => ({ op: expect.any(Number), rowId: id, code: "conflict", part: "page", message: expect.any(String), ...(author && { author }) });
const cells = (id: RowId, author?: object) => ({ ...page(id, author), part: "cells" });

it("keeps a typed row on whose page another window wrote, and a redo leaves it alone", async () => {
	const world = await start();
	await world.edit(rows(["row_a"], ["row_b"], ["row_c"]));
	await world.write("row_b", "theirs");
	expect(await world.undo()).toEqual({ changeId: expect.any(String), undone: 2, refused: [page("row_b", OWNER)], kept: 1 });
	expect(world.rows().slice(5)).toEqual(["row_b"]);
	await world.write("row_b", "more ");
	expect(await world.redo()).toEqual({ changeId: expect.any(String), undone: 2, refused: [] });
	expect([world.rows().slice(5), world.text("row_b")]).toEqual([["row_a", "row_b", "row_c"], "more theirs"]);
	expect(await world.undo()).toMatchObject({ undone: 2, refused: [] });
	expect([world.rows().slice(5), world.text("row_b")]).toEqual([["row_b"], "more theirs"]);
});
it("counts every key press within seconds, and one own window", async () => {
	const world = await start();
	await world.edit(rows(["row_a"], ["row_b"]));
	const other = await world.write("row_a", "x");
	world.clear(other);
	world.type(other, "y");
	const own = world.table.openRowText("row_b");
	await pass(100);
	world.type(own, "mine");
	await pass(100);
	expect(await world.undo()).toMatchObject({ undone: 0, refused: [page("row_a", OWNER), page("row_b", OWNER)], kept: 2 });
});
it("removes a copy when the typing on its page was undone there, and again after each redo", async () => {
	for (const evicts of [false, true]) {
		const world = await start();
		await world.write(rowId(1), "one");
		await world.edit(rows(["row_a", rowId(1)], ["row_b"]));
		for (const id of ["row_a", "row_b"]) {
			const own = world.table.openRowText(id);
			await pass(100);
			const undo = new Y.UndoManager(own.doc.getText("source"), { trackedOrigins: new Set([own.localOrigin]) });
			world.type(own, "typed ");
			await pass(100);
			undo.undo();
			await pass(100);
		}
		expect(["row_a", "row_b"].map(world.text)).toEqual(["one", ""]);
		if (evicts) world.tables.hibernate(ID);
		expect(await world.undo()).toEqual({ changeId: expect.any(String), undone: 2, refused: [] });
		expect(world.rows()).toHaveLength(5);
		await world.redo();
		expect(["row_a", "row_b"].map(world.text)).toEqual(["one", ""]);
		expect(await world.undo()).toMatchObject({ undone: 2, refused: [] });
		await world.redo();
		await world.write("row_a", "late ");
		expect(await world.undo()).toMatchObject({ undone: 1, refused: [page("row_a", OWNER)], kept: 1 });
		world.close();
	}
});
it("removes a row on which others wrote and took it back, but not while something of one of them is there", async () => {
	const world = await start();
	await world.write(rowId(1), "one");
	await world.edit(rows(["row_a", rowId(1)], ["row_b", rowId(1)], ["row_c", rowId(1)], ["row_d"]));
	const source = (text: RowTextSession) => text.doc.getText("source");
	const cut = async (text: RowTextSession, words: string) => {
		const at = source(text).toString().indexOf(words);
		text.doc.transact(() => source(text).delete(at, words.length), text.localOrigin);
		await pass(100);
	};
	const written = new Map<RowId, RowTextSession>();
	for (const id of ["row_a", "row_b", "row_c", "row_d"]) {
		written.set(id, await world.write(id, "theirs "));
		world.agent([world.append(id, "agent")]);
		await pass(100);
	}
	for (const id of ["row_a", "row_c"]) await cut(written.get(id)!, "theirs ");
	for (const id of ["row_a", "row_b"]) await cut(written.get(id)!, world.text(id).slice(world.text(id).indexOf("one") + 3));
	world.clear(written.get("row_d")!);
	await pass(100);
	expect(["row_a", "row_d"].map(world.text)).toEqual(["one", ""]);
	expect(await world.undo()).toMatchObject({ undone: 2, refused: [page("row_b", OWNER), page("row_c", OWNER)], kept: 2 });
	expect(world.rows().slice(5)).toEqual(["row_b", "row_c"]);
});
it("compares formatting and files too, and the content after the page was written into one piece", async () => {
	const world = await start();
	await world.write(rowId(1), "one ![](asset:ast_1)");
	const ids = ["row_a", "row_b", "row_c", "row_d", "row_e"];
	await world.edit(rows(...ids.map((id): [RowId, RowId] => [id, rowId(1)])));
	const change = async (id: RowId, ...runs: ((text: Y.Text) => void)[]) => {
		const own = world.table.openRowText(id);
		await pass(100);
		for (const run of runs) {
			own.doc.transact(() => run(own.doc.getText("source")), own.localOrigin);
			await pass(20);
		}
		own.close();
		await pass(100);
	};
	const bold = (on: true | null) => (text: Y.Text) => text.format(1, 1, { bold: on });
	const file = (n: number) => (text: Y.Text) => {
		const at = text.toString().indexOf("ast_") + 4;
		text.delete(at, 1);
		text.insert(at, String(n));
	};
	await change("row_a", bold(true));
	await change("row_b", bold(true), bold(null));
	await change("row_c", file(2));
	await change("row_d", file(2), file(1));
	await change("row_e", ...Array.from({ length: 60 }, (_, i) => (text: Y.Text) => (i % 2 ? text.delete(0, 1) : text.insert(0, "x"))));
	expect(world.storage().getBlob("page:row_e")).toBeDefined();
	world.tables.hibernate(ID);
	expect(await world.undo()).toMatchObject({ undone: 3, refused: [page("row_a", OWNER), page("row_c", OWNER)], kept: 2 });
	expect(world.rows().slice(5)).toEqual(["row_a", "row_c"]);
});
it("accepts text for a row that an undo removed, and keeps it when redone (decision 8)", async () => {
	const world = await start();
	await world.edit(rows(["row_a"]));
	const net = world.tables.addClient();
	const { table } = await world.open(net);
	const text = table.openRowText("row_a");
	await pass(100);
	world.type(text, "x");
	await pass(100);
	world.clear(text);
	await pass(100);
	net.setOnline(false);
	world.type(text, "late");
	await pass(100);
	expect(await world.undo()).toMatchObject({ undone: 1, refused: [] });
	net.setOnline(true);
	await pass(60_000);
	expect(table.refusedEdits!.get()).toEqual([]);
	expect(world.rows()).toHaveLength(5);
	await world.redo();
	expect(world.text("row_a")).toBe("late");
});
it("keeps a row whose page cannot be read, or has edits that miss something", async () => {
	const world = await start();
	await world.edit(rows(["row_a"], ["row_b"], ["row_c"]));
	for (const id of ["row_a", "row_b", "row_c"]) world.clear(await world.write(id, "x"));
	await pass(100);
	world.tables.hibernate(ID);
	world.storage().deleteBlob("page:row_a:0");
	const doc = new Y.Doc();
	doc.getText("source").insert(0, "first");
	const first = Y.encodeStateVector(doc);
	doc.getText("source").insert(5, " second");
	world.server().applyPageUpdate("row_b", Y.encodeStateAsUpdate(doc, first));
	expect(world.text("row_b")).toBe("");
	expect(await world.undo()).toMatchObject({ undone: 1, refused: [page("row_a", OWNER), page("row_b", OWNER)], kept: 2 });
});
it("removes rows whose pages the insert made itself, and restores them with their pages", async () => {
	for (const evicts of [false, true]) {
		const world = await start();
		await world.write(rowId(1), "one");
		await world.edit(rows(["row_a", rowId(1)], ["row_b", rowId(1)], ["row_c", rowId(2)]));
		await world.write("row_b", "written ");
		if (evicts) world.tables.hibernate(ID);
		expect(await world.undo()).toMatchObject({ undone: 2, refused: [page("row_b", OWNER)], kept: 1 });
		await world.redo();
		expect(["row_a", "row_b", "row_c"].map(world.text)).toEqual(["one", "written one", ""]);
		// Nobody wrote on it: a redo is no writer.
		if (evicts) world.tables.hibernate(ID);
		expect(await world.undo()).toMatchObject({ undone: 2, refused: [] });
		world.close();
	}
});
it("keeps a row that a redo brought back when somebody wrote on its page since", async () => {
	const world = await start();
	await world.write(rowId(1), "one");
	await world.edit(rows(["row_a", rowId(1)], ["row_b", rowId(1)]));
	await world.undo();
	await world.redo();
	await world.write("row_a", "late ");
	expect(await world.undo()).toMatchObject({ undone: 1, refused: [page("row_a", OWNER)], kept: 1 });
	expect([world.rows().slice(5), world.text("row_a")]).toEqual([["row_a"], "late one"]);
	expect(await world.redo()).toMatchObject({ undone: 1, refused: [] });
	expect(world.rows().slice(5)).toEqual(["row_a", "row_b"]);
});
it("lets a redo of a deletion delete the row, whoever wrote on its page meanwhile", async () => {
	const world = await start();
	await world.edit([{ op: "rows.delete", rowIds: [rowId(1)] }]);
	await world.undo();
	await world.write(rowId(1), "theirs");
	expect(await world.redo()).toMatchObject({ undone: 1, refused: [] });
	expect(world.rows()).not.toContain(rowId(1));
});
it("names the last writer: an agent, and the owner within seconds after it", async () => {
	const world = await start();
	await world.edit(rows(["row_a"], ["row_b"]));
	const theirs = await world.write("row_a", "x");
	world.agent([world.append("row_a", "agent"), world.append("row_b", "agent")]);
	await pass(100);
	world.type(theirs, "y");
	await pass(100);
	expect(await world.undo()).toMatchObject({ undone: 0, refused: [page("row_a", OWNER), page("row_b", ADA)], kept: 2 });
});
it("names who changed the cells, and those come before the page", async () => {
	const world = await start();
	await world.edit(rows(["row_a"], ["row_b"], ["row_c"], ["row_d"]));
	world.agent([{ update: "row_a", cells: { Count: 5 }, expected: { Count: null } }, { update: "row_c", cells: { Count: 5 }, expected: { Count: null } }, { update: "row_d", cells: { Count: 5 }, expected: { Count: null } }]);
	await world.write("row_a", "page");
	// Another cell of row_c is changed and changed back: that is not what keeps it.
	await settled(world.theirs.table.edit(set("row_c", "other")).result);
	await settled(world.theirs.table.edit(set("row_c", "row_c")).result);
	await settled(world.theirs.table.edit(set("row_d", 6, COUNT)).result);
	const result = await world.undo();
	expect(result).toMatchObject({ undone: 1, refused: [cells("row_a", ADA), cells("row_c", ADA), cells("row_d", OWNER)], kept: 3 });
	expect(world.rows().slice(5)).toEqual(["row_a", "row_c", "row_d"]);
});
it("goes on when the row that was kept is deleted", async () => {
	const world = await start();
	await world.edit(rows(["row_a"], ["row_b"]));
	await world.write("row_a", "x");
	expect(await world.undo()).toMatchObject({ undone: 1, kept: 1 });
	await settled(world.theirs.table.edit([{ op: "rows.delete", rowIds: ["row_a"] }]).result);
	expect(await world.redo()).toMatchObject({ undone: 1, refused: [] });
	expect(world.rows().slice(5)).toEqual(["row_b"]);
	expect(await world.undo()).toMatchObject({ undone: 1, refused: [] });
	await settled(world.theirs.table.undo());
	expect([world.rows().slice(5), world.text("row_a")]).toEqual([["row_a"], "x"]);
});
it("knows the writer after the page was written into one piece, and not that of a write that was taken back", async () => {
	const world = await start();
	await world.write(rowId(1), "one");
	await world.edit(rows(["row_a", rowId(1)], ["row_b", rowId(1)]));
	const theirs = await world.write("row_a", "x");
	for (let i = 0; i < 60; i++) world.type(theirs, "x");
	await pass(100);
	world.tables.hibernate(ID);
	expect(() => world.agent([world.append("row_b", "never"), { update: rowId(2), cells: { Name: "x" }, expected: { Name: "wrong" } }])).toThrow();
	expect(world.server().runScript({ agent: ada, turnId: "t", changeId: "chg_dry", dryRun: true }, (table) => {
		table.editRows([world.append("row_b", "never")]);
		return { output: "" };
	})).toMatchObject({ ok: true });
	expect(await world.undo()).toMatchObject({ undone: 1, refused: [page("row_a", OWNER)], kept: 1 });
});
it("removes a row whose page a restored version brought back to what it was", async () => {
	const world = await start();
	await world.write(rowId(1), "one");
	await world.edit(rows(["row_a", rowId(1)], ["row_b", rowId(1)]));
	world.version("ver_1");
	world.agent([world.append("row_a", "agent")]);
	world.restore("ver_1");
	expect(world.text("row_a")).toBe("one");
	expect(await world.undo()).toMatchObject({ undone: 2, refused: [] });
});
it("counts a page from before the writer was noted as touched, without an author", async () => {
	const world = await start();
	await world.write(rowId(1), "one");
	await world.edit(rows(["row_a", rowId(1)], ["row_b", rowId(1)], ["row_c"], ["row_d"]));
	world.clear(await world.write("row_c", "x"));
	await pass(100);
	for (const id of ["row_a", "row_c"]) {
		const { updates } = world.storage().getRecord("page", id) as { updates: number };
		world.storage().putRecord("page", id, { updates } as JsonValue);
	}
	const result: UndoResult = await world.undo();
	expect(result).toMatchObject({ undone: 3, kept: 1, refused: [{ rowId: "row_a", part: "page" }] });
	expect(result.refused[0]).not.toHaveProperty("author");
});
it("keeps a row when the build that wrote its page did not note what the insert put there", async () => {
	const world = await start();
	await world.write(rowId(1), "one");
	await world.edit(rows(["row_a", rowId(1)], ["row_b"], ["row_c", rowId(1)]));
	const strip = (id: RowId) => {
		const { first: _first, ...record } = world.storage().getRecord("page", id) as { [key: string]: JsonValue };
		world.storage().putRecord("page", id, record);
	};
	// Before the first write, and after it.
	strip("row_a");
	world.tables.hibernate(ID);
	await pass(60_000);
	for (const id of ["row_a", "row_b"]) {
		const text = await world.write(id, "x");
		text.doc.transact(() => (text.doc.getText("source")).delete(0, 1), text.localOrigin);
		await pass(100);
	}
	strip("row_b");
	world.tables.hibernate(ID);
	expect(["row_a", "row_b"].map(world.text)).toEqual(["one", ""]);
	await pass(60_000);
	expect(await world.undo()).toMatchObject({ undone: 1, refused: [page("row_a", OWNER), page("row_b", OWNER)], kept: 2 });
});
it("keeps the rows of an agent when its change is reverted, but not for what the change wrote itself", async () => {
	const world = await start();
	await world.write(rowId(1), "one");
	const [a, b, c, d, e] = world.agent([{ insert: { Name: "a" }, page: "text" }, { insert: { Name: "b" }, page: "text" }, { insert: { Name: "c" }, pageOf: rowId(1) }, { insert: { Name: "d" } }, { insert: { Name: "e" } }], ada, "chg_agent") as [RowId, RowId, RowId, RowId, RowId];
	await world.write(a, "owner ");
	world.agent([world.append(d, "bob")], bob);
	world.clear(await world.write(e, "x"));
	await pass(100);
	await settled(world.session.revertChange("chg_agent"));
	expect(world.rows().slice(5)).toEqual([a, d, e]);
	expect([b, c].some((id) => world.rows().includes(id))).toBe(false);
	expect(world.text(a)).toContain("owner ");
	expect(world.text(d)).toContain("bob");
	// Reverting is stricter than undo: writing that was taken back keeps the row too.
	expect(world.text(e)).toBe("");
});
it("says so when a revert can take nothing back", async () => {
	const world = await start();
	const [a] = world.agent([{ insert: { Name: "a" }, page: "text" }], ada, "chg_agent") as [RowId];
	await world.write(a, "owner ");
	expect(await settled(world.session.revertChange("chg_agent"))).toMatchObject({ ok: false, reason: "conflict" });
	expect(world.session.changes.get()).toMatchObject([{ id: "chg_agent", status: "pending" }]);
});
it("leaves the text of the agent on a row that is kept", async () => {
	const world = await start();
	world.server().execute({ type: "agent.writes", mode: "review" });
	world.server().editRows({ agent: ada, turnId: "t", changeId: "chg_review", request: { edits: [{ insert: { Name: "a" }, page: "agent" }, { insert: { Name: "b" }, page: "agent" }] } });
	const { edit } = [...world.server().proposalEntries()][0]!;
	world.server().execute({ type: "proposal.accept", items: [{ id: edit.id, revision: edit.revision }] });
	await pass(1_000);
	const [a] = world.rows().slice(5) as [RowId];
	await world.write(a, "owner ");
	const { id } = world.session.changes.get()[0]!;
	expect(await settled(world.session.revertChange(id))).toEqual({ ok: true, kept: { rows: 1, cells: 0, pages: 0, other: 0 } });
	expect([world.rows().slice(5), world.text(a)]).toEqual([[a], "owner agent"]);
});
it("counts all rows that are kept, and names a thousand", async () => {
	const world = await start(0);
	const ids = Array.from({ length: 1_200 }, (_, i): [RowId] => [`row_n${i}`]);
	await world.edit(rows(...ids));
	world.agent([{ page: "row_n0", ops: [{ op: "insert", at: "end", content: "x" }] }]);
	const others = ids.slice(1).map(([rowId]) => ({ rowId, cells: { [COUNT]: 1 } }));
	expect((await settled(world.theirs.table.edit([{ op: "cells.set", rows: others }]).result)).ok).toBe(true);
	const result = await world.undo();
	expect(result).toMatchObject({ undone: 0, kept: 1_200 });
	expect(result.refused).toHaveLength(1_000);
	expect(result.refused.filter(({ part, author }) => part === "cells" && author?.kind === "owner").length).toBeGreaterThanOrEqual(999);
});
it("leaves a kept row alone in every later undo and redo", async () => {
	const world = await start();
	await world.edit(insert("row_a", null));
	await world.write("row_a", "x");
	expect(await world.undo()).toMatchObject({ undone: 0, kept: 1 });
	expect(await world.redo()).toMatchObject({ undone: 0, refused: [] });
	expect(await world.undo()).toMatchObject({ undone: 0, refused: [] });
	expect(world.rows()).toContain("row_a");
	expect(await codeOf(world.table.undo())).toBe("invalid_request");
});

it("keeps a row that a redo brought back when somebody changed a cell of it, after any number of rounds", async () => {
	const world = await start();
	await world.edit(rows(["row_a"], ["row_b"], ["row_c"], ["row_d"]));
	for (const [i, who] of [ada, bob, undefined].entries()) {
		await world.undo();
		expect(await world.redo()).toMatchObject({ undone: 4 - i, refused: [] });
		const id = `row_${"abc"[i]}`;
		// Another one is changed and changed back.
		for (const name of ["other", "row_d"]) await settled(world.theirs.table.edit(set("row_d", name)).result);
		if (who) world.agent([{ update: id, cells: { Count: 5 }, expected: { Count: null } }], who);
		else await settled(world.theirs.table.edit(set(id, 5, COUNT)).result);
		expect(await world.undo()).toEqual({ changeId: expect.any(String), undone: 3 - i, refused: [cells(id, who ? { kind: "agent", agent: who } : OWNER)], kept: 1 });
		expect(world.rows().slice(5)).toEqual(["row_a", "row_b", "row_c"].slice(0, i + 1));
		await world.redo();
	}
	expect(await world.undo()).toMatchObject({ undone: 1, refused: [] });
	expect(world.rows().slice(5)).toEqual(["row_a", "row_b", "row_c"]);
});
it("keeps a row that a redo brought back when its cell was changed while it was gone", async () => {
	const world = await start();
	await world.edit(rows(["row_a"], ["row_b"]));
	await settled(world.theirs.table.edit(set("row_a", "theirs")).result);
	await settled(world.theirs.table.undo());
	expect(await world.undo()).toMatchObject({ undone: 2, refused: [] });
	await settled(world.theirs.table.redo());
	await world.redo();
	expect(await world.undo()).toMatchObject({ undone: 1, refused: [cells("row_a", OWNER)], kept: 1 });
	expect(world.server().reads.query({ limit: 10 }).rows.at(-1)).toMatchObject({ id: "row_a", cells: { Name: "theirs" } });
});
it("lets a redo of a deletion delete the row, whoever changed its cells meanwhile", async () => {
	const world = await start();
	await world.edit([{ op: "rows.delete", rowIds: [rowId(1)] }]);
	await world.undo();
	await settled(world.theirs.table.edit(set(rowId(1), "theirs")).result);
	expect(await world.redo()).toMatchObject({ undone: 1, refused: [] });
	expect(world.rows()).not.toContain(rowId(1));
});

type World = Awaited<ReturnType<typeof start>>;
/** One change of an agent with several writes. */
const script = (world: World, run: TableScript, changeId = "chg_script") => {
	const result = world.server().runScript({ agent: ada, turnId: "t", changeId }, run);
	if (!result.ok) throw new Error(JSON.stringify(result));
};
const row = (world: World, id: RowId) => world.server().reads.query({ limit: 500 }).rows.find((other) => other.id === id)?.cells;
const theirs = (world: World, ops: TableOp[]) => settled(world.theirs.table.edit(ops).result);

it("leaves a new row that it keeps as the change left it, which wrote the row more than once", async () => {
	for (const why of ["page", "cell"]) {
		const world = await start();
		await world.edit([...rows(["row_a"], ["row_b"]), ...set("row_a", "second"), ...set("row_b", "second"), { op: "cells.set", rows: [{ rowId: "row_a", cells: { [NAME]: "third", [COUNT]: 3 } }, { rowId: rowId(1), cells: { [NAME]: "changed" } }] }]);
		if (why === "page") await world.write("row_a", "x");
		else await theirs(world, set("row_a", "opt_a", STATUS));
		const left = row(world, "row_a");
		expect(left).toMatchObject({ Name: "third", Count: 3 });
		// The row, and the cell of another one.
		expect(await world.undo()).toMatchObject({ undone: 2, refused: [why === "page" ? page("row_a", OWNER) : cells("row_a", OWNER)], kept: 1 });
		expect([world.rows().slice(5), row(world, "row_a"), row(world, rowId(1))!.Name]).toEqual([["row_a"], left, "n1"]);
		expect(await world.redo()).toMatchObject({ undone: 2, refused: [] });
		expect([row(world, "row_a"), row(world, "row_b")!.Name, row(world, rowId(1))!.Name]).toEqual([left, "second", "changed"]);
		await theirs(world, set("row_b", "row_b"));
		expect(await world.undo()).toMatchObject({ undone: 1, refused: [cells("row_b", OWNER)], kept: 1 });
		expect(row(world, "row_b")!.Name).toBe("row_b");
		world.close();
	}
});
it("keeps a row whose cell somebody set back to the first of the values that the change wrote", async () => {
	const world = await start();
	await world.edit([...rows(["row_a"], ["row_b"]), ...set("row_a", "second"), ...set("row_b", "second")]);
	await theirs(world, set("row_a", "row_a"));
	expect(await world.undo()).toMatchObject({ undone: 1, refused: [cells("row_a", OWNER)], kept: 1 });
	expect([world.rows().slice(5), row(world, "row_a")!.Name]).toEqual([["row_a"], "row_a"]);
});
it("leaves a kept row where the change moved it", async () => {
	const world = await start();
	const server = world.server();
	server.edit({ changeId: "chg_moves", ops: [...rows(["row_a"], ["row_b"]), { op: "rows.move", rowIds: ["row_a", "row_b", rowId(4)], place: "start" }] });
	await pass(1_000);
	await world.write("row_a", "x");
	await theirs(world, [{ op: "rows.move", rowIds: ["row_b"], place: { after: rowId(2), before: null } }]);
	expect(server.reverse({ target: "chg_moves", changeId: "undo" }).result).toMatchObject({ undone: 2, refused: [page("row_a", OWNER)], kept: 1 });
	expect(world.rows()).toEqual(["row_a", ...[0, 1, 2, 3, 4].map(rowId)]);
	server.reverse({ target: "undo", changeId: "redo" });
	expect(world.rows()).toEqual(["row_a", rowId(4), ...[0, 1, 2].map(rowId), "row_b", rowId(3)]);
});
it("leaves the cells of a kept row in a column that the change added", async () => {
	for (const [filled, before] of [[true, true], [true, false], [false, true]] as const) {
		const world = await start();
		let a = "";
		script(world, (table) => {
			const add = () => table.editSchema([{ op: "add_column", name: "Notes", type: "text" }]);
			if (before) add();
			a = table.editRows([{ insert: { Name: "a" } }, { insert: { Name: "b" } }]).rows[0]!.row;
			if (!before) add();
			table.patch([...(filled ? ["a"] : []), "b", "n1"].map((value) => ({ where: { filter: { column: "Name", op: "is", value } }, set: { Notes: "note" } })));
			return { output: "" };
		});
		await world.write(a, "x");
		const left = row(world, a);
		await settled(world.session.revertChange("chg_script"));
		expect(world.rows().slice(5)).toEqual([a]);
		// Without a cell in it the column goes.
		expect(world.server().reads.schema.columns).toHaveLength(filled ? 4 : 3);
		if (filled) expect(row(world, a)).toEqual(left);
		expect(row(world, rowId(1))!.Notes ?? null).toBeNull();
		world.close();
	}
});
it("does not take back a conversion that would change a cell of a kept row", async () => {
	for (const [count, before] of [[5, true], [5, false], [null, false]] as const) {
		const world = await start();
		let a = "";
		script(world, (table) => {
			const convert = () => table.editSchema([{ op: "convert_column", column: "Count", type: "text" }]);
			if (before) convert();
			a = table.editRows([{ insert: { Name: "a", Count: before ? String(count) : count } }, { insert: { Name: "b" } }]).rows[0]!.row;
			if (!before) convert();
			return { output: "" };
		});
		await world.write(a, "x");
		const left = row(world, a);
		await settled(world.session.revertChange("chg_script"));
		expect([world.rows().slice(5), row(world, a)]).toEqual([[a], left]);
		expect(world.server().reads.schema.columns[1]!.type).toBe(count === null ? "number" : "text");
		world.close();
	}
});
it("removes new rows with all that the change did to them, and brings them back with it", async () => {
	const world = await start();
	const server = world.server();
	const to = { type: "text", options: {} } as const;
	const { token } = await settled(world.table.previewColumnChange(COUNT, to));
	const notes = (id: RowId) => ({ rowId: id, cells: { col_notes: "note", [NAME]: "again" } });
	server.edit({
		changeId: "redo_0",
		ops: [
			{ op: "column.convert", columnId: COUNT, to, token }, ...rows(["row_a"], ["row_b"], ["row_c"]), { op: "column.add", column: { id: "col_notes", name: "Notes", type: "text", options: {} } },
			{ op: "cells.set", rows: ["row_a", "row_b", rowId(1)].map(notes) }, { op: "rows.delete", rowIds: ["row_c"] },
		],
	});
	const state = () => JSON.stringify([server.reads.query({ limit: 500 }).rows, server.reads.schema.columns]);
	const after = state();
	for (const round of [1, 2, 3]) {
		expect(server.reverse({ target: `redo_${round - 1}`, changeId: `undo_${round}` }).result).toMatchObject({ refused: [] });
		expect([server.reads.rowCount, row(world, rowId(1))!.Name, server.reads.schema.columns.map(({ type }) => type)]).toEqual([5, "n1", ["text", "number", "select"]]);
		expect(server.reverse({ target: `undo_${round}`, changeId: `redo_${round}` }).result).toMatchObject({ refused: [] });
		expect(state()).toBe(after);
	}
});

const revert = (world: World, id = "chg_script") => settled(world.session.revertChange(id));
const left = (kept: Partial<RevertKept>) => ({ ok: true, kept: { rows: 0, cells: 0, pages: 0, other: 0, ...kept } });

it("tells how many rows, cells, pages, and other things the revert of a change left", async () => {
	const change = (world: World) => {
		let a = "";
		script(world, (table) => {
			a = table.editRows([
				{ insert: { Name: "a" }, page: "agent" }, { insert: { Name: "b" } },
				...[1, 2, 3].map((i): AgentRowEdit => ({ update: rowId(i), cells: { Name: "agent" }, expected: { Name: `n${i}` } })),
				...[1, 2].map((i) => ({ page: rowId(i), ops: [{ op: "insert" as const, at: "end" as const, content: "agent" }] })),
			]).rows[0]!.row;
			// Twice the same cell.
			table.patch([{ where: { filter: { column: "Name", op: "is", value: "agent" } }, set: { Name: "again" } }]);
			table.editSchema([{ op: "add_column", name: "Notes", type: "text" }, { op: "add_options", column: "Status", options: ["Later"] }]);
			return { output: "" };
		});
		return a;
	};
	const column = (world: World, name: string) => world.server().reads.schema.columns.find((other) => other.name === name)!;
	const cell = (world: World) => theirs(world, [...set(rowId(1), "owner"), ...set(rowId(2), "owner")]);
	/** In the words of the agent, so that both cannot hold. */
	const words = async (world: World) => {
		const text = world.theirs.table.openRowText(rowId(1));
		await pass(100);
		world.clear(text);
		world.type(text, "owner");
		await pass(100);
	};
	const inRow = async (world: World, a: RowId) => {
		await theirs(world, [...set(a, 5, COUNT), ...set(a, "owner")]);
		await world.write(a, "owner ");
	};
	const others = async (world: World) => {
		const later = (column(world, "Status").options as { options: { id: string; name: string }[] }).options.find(({ name }) => name === "Later")!;
		await theirs(world, set(rowId(4), later.id, STATUS));
		await theirs(world, [{ op: "column.update", columnId: column(world, "Notes").id, name: "Remarks" }]);
		await theirs(world, set(rowId(4), "note", column(world, "Remarks").id));
	};
	const cases: [Partial<RevertKept>, ...((world: World, a: RowId) => Promise<unknown>)[]][] = [
		[{}], [{ rows: 1 }, inRow], [{ cells: 2 }, cell], [{ pages: 1 }, words], [{ other: 2 }, others], [{ rows: 1, cells: 2, pages: 1, other: 2 }, inRow, cell, words, others],
	];
	for (const [kept, ...runs] of cases) {
		const world = await start();
		const a = change(world);
		await pass(1_000);
		for (const run of runs) await run(world, a);
		expect(await revert(world), JSON.stringify(kept)).toEqual(left(kept));
		// The numbers are not stored.
		expect([await revert(world), await settled(world.theirs.session.revertChange("chg_script"))]).toEqual([{ ok: true }, { ok: true }]);
		expect(world.session.changes.get().some((other) => "kept" in other)).toBe(false);
		world.close();
	}
});
it("tells how many of the cells stay because their option was deleted", async () => {
	const world = await start();
	await world.edit([...set(rowId(1), "opt_b", STATUS), ...set(rowId(2), "opt_b", STATUS)]);
	await pass(1_000);
	script(world, (table) => {
		table.editRows([
			...[1, 2].map((i): AgentRowEdit => ({ update: rowId(i), cells: { Status: null }, expected: { Status: world.server().reads.schema.columns.flatMap(({ options }) => (options as { options?: { id: string; name: string }[] }).options ?? []).find(({ id }) => id === "opt_b")!.name } })),
			...[3, 4].map((i): AgentRowEdit => ({ update: rowId(i), cells: { Name: "agent" }, expected: { Name: `n${i}` } })),
		]);
		return { output: "" };
	});
	await pass(1_000);
	await theirs(world, [{ op: "option.delete", columnId: STATUS, optionId: "opt_b" }, ...set(rowId(3), "owner")]);
	expect(await revert(world)).toEqual(left({ cells: 3, cellsWithoutOption: 2 }));
});
it("counts every cell that a revert left", async () => {
	const world = await start(0);
	const ids = Array.from({ length: 1_300 }, (_, i) => `row_n${i}`);
	await world.edit(rows(...ids.map((id): [RowId] => [id])));
	script(world, (table) => {
		table.patch([{ where: "all", set: { Name: "agent" } }]);
		return { output: "" };
	});
	await theirs(world, [{ op: "cells.set", rows: ids.slice(1).map((id) => ({ rowId: id, cells: { [NAME]: "owner" } })) }]);
	expect(await revert(world)).toEqual(left({ cells: 1_299 }));
});
it("says nothing of it when an older server does not", async () => {
	const world = await start();
	world.agent([{ insert: { Name: "a" } }], ada, "chg_agent");
	const server = world.server();
	const execute = server.execute.bind(server);
	vi.spyOn(server, "execute").mockImplementation((command) => {
		const { kept: _kept, ...answer } = execute(command) as { [key: string]: JsonValue };
		return answer;
	});
	expect(await revert(world, "chg_agent")).toEqual({ ok: true });
});
