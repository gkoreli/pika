/** Rows that are inserted with a copy of the page of another row, through client sessions. */
import type { DocumentSession, DocumentVersion } from "@pika/documents";
import { createMemoryLocalStore } from "@pika/documents/browser";
import type { DocumentStorage } from "@pika/documents/storage";
import { type AgentEditRowsResult, type AgentRowEdit, type EditResult, type RowId, type RowTextSession, TABLE_LIMITS, type TableEdit, type TableOp } from "@pika/documents/table";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ada, ID, insert, loadText, NAME, opened, pass, rowId, type Setup, set, setup } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});
async function start(count = 20) {
	const { sourceOf } = await loadText();
	made = await setup(count);
	const { tables } = made;
	const local = createMemoryLocalStore();
	const net = tables.addClient({ local });
	const first = await made.open(net);
	const query = await opened(first.table);
	const server = () => tables.table(ID);
	const state = (id: RowId) => server().pageContent(id, new Uint8Array([0]));
	const textIn = (update: Uint8Array) => {
		const doc = new Y.Doc();
		Y.applyUpdate(doc, update);
		return sourceOf(doc).toString();
	};
	/** As another window would write it. */
	const write = (id: RowId, text: string) => {
		const doc = new Y.Doc();
		Y.applyUpdate(doc, state(id));
		const before = Y.encodeStateVector(doc);
		const source = sourceOf(doc) as ReturnType<typeof sourceOf> & { delete(at: number, length: number): void };
		doc.transact(() => {
			source.delete(0, source.length);
			source.insert(0, text);
		});
		server().applyPageUpdate(id, Y.encodeStateAsUpdate(doc, before));
	};
	const type = (page: RowTextSession, text: string) => page.doc.transact(() => sourceOf(page.doc).insert(0, text), page.localOrigin);
	const storage = () => (server() as unknown as { storage: DocumentStorage }).storage;
	return {
		...made, ...first, net, local, query, server, state, write, type, sourceOf,
		text: (id: RowId) => textIn(state(id)),
		hasPage: (id: RowId) => server().reads.rowMessages([id])[0]!.row?.hasPage ?? false,
		isStored: (id: RowId) => storage().getRecord("page", id) !== undefined,
	};
}
const copy = (...pairs: [to: RowId, from: RowId | undefined][]): TableOp => ({
	op: "rows.insert", place: { after: null, before: null }, rows: pairs.map(([to, from]) => ({ rowId: to, cells: { [NAME]: to }, ...(from !== undefined && { pageOf: from }) })),
});
async function done(edit: TableEdit): Promise<EditResult> {
	await pass(1_000);
	return edit.result;
}
async function settled<T>(run: Promise<T>): Promise<T> {
	await pass(1_000);
	return run;
}
const refusedOf = (result: EditResult) => (result.ok ? "written" : result.refused);

it("copies the text as it is now, without what was deleted, and leaves the source alone", async () => {
	const world = await start();
	const text = "Title  \n\n<!-- note -->\n![](asset:ast_1 \"a\")\n\n\n\ttab \u00a0end  \n\n";
	world.write(rowId(1), "SECRET words that go");
	world.write(rowId(1), text);
	const source = world.state(rowId(1));
	expect(await done(world.table.edit([copy(["row_a", rowId(1)], ["row_b", rowId(2)], ["row_c", undefined])]))).toMatchObject({ ok: true, rows: 3 });
	expect(["row_a", "row_b", "row_c"].map(world.text)).toEqual([text, "", ""]);
	expect(["row_a", "row_b", "row_c"].map(world.hasPage)).toEqual([true, false, false]);
	expect(["row_a", "row_b", "row_c"].map(world.isStored)).toEqual([true, false, false]);
	expect(world.state(rowId(1))).toEqual(source);
	// One insertion, and nothing of the ids of the source.
	const { structs, ds } = Y.decodeUpdate(world.state("row_a"));
	expect([structs.length, ds.clients.size]).toEqual([1, 0]);
	expect(Y.decodeUpdate(source).structs.map((struct) => struct.id.client)).not.toContain(structs[0]!.id.client);
	// They go their own ways.
	world.write(rowId(1), "other");
	expect(world.text("row_a")).toBe(text);
	world.write(rowId(1), "");
	await done(world.table.edit([copy(["row_d", rowId(1)])]));
	expect([world.hasPage("row_d"), world.isStored("row_d")]).toEqual([false, false]);
});
it("tells `hasPage` with the answer, to other clients, and to pages that are open already", async () => {
	const world = await start(3);
	const other = await world.open(world.tables.addClient());
	const theirs = await opened(other.table);
	world.write(rowId(1), "text");
	await pass(1_000);
	world.net.pause();
	const edit = world.table.edit([copy(["row_a", rowId(1)])]);
	await pass(100);
	// Not known before the answer.
	expect(world.query.rows.get().byId("row_a")).toMatchObject({ cells: { [NAME]: "row_a" } });
	expect(world.query.rows.get().byId("row_a")?.hasPage).toBeUndefined();
	const page = world.table.openRowText("row_a");
	world.net.resume();
	let shown: boolean | undefined;
	void edit.result.then(() => (shown = world.query.rows.get().byId("row_a")?.hasPage));
	await pass(1_000);
	expect(shown).toBe(true);
	expect([page.connection.get().state, world.sourceOf(page.doc).toString()]).toEqual(["live", "text"]);
	await settled(other.table.openRowText("row_a") && theirs.apply());
	expect(theirs.rows.get().byId("row_a")?.hasPage).toBe(true);
	world.type(page, "more ");
	await pass(1_000);
	expect([world.text("row_a"), world.text(rowId(1))]).toEqual(["more text", "text"]);
});
it("takes rows and pages back in one step, and brings both again, also after an eviction", async () => {
	for (const evicts of [false, true]) {
		const world = await start(5);
		const sleep = () => evicts && world.tables.hibernate(ID);
		world.write(rowId(1), "one");
		world.write(rowId(2), "two");
		await done(world.table.edit([copy(["row_a", rowId(1)], ["row_b", rowId(2)])]));
		sleep();
		await settled(world.table.undo());
		expect(world.rows()).toHaveLength(5);
		// Decision 8: deleted row's page still exists until purged.
		expect(world.text("row_a")).toBe("one");
		expect(() => world.state("row_never")).toThrow("does not exist");
		// The copy is of then, and not of now.
		world.write(rowId(1), "changed");
		sleep();
		await settled(world.table.redo());
		expect(world.rows().slice(-2)).toEqual(["row_a", "row_b"]);
		expect([world.text("row_a"), world.text("row_b"), world.hasPage("row_a"), world.query.rows.get().byId("row_b")?.hasPage]).toEqual(["one", "two", true, true]);
		world.close();
	}
});
it("keeps a copy on which somebody wrote meanwhile", async () => {
	const world = await start(5);
	world.write(rowId(1), "one");
	await done(world.table.edit([copy(["row_a", rowId(1)], ["row_b", rowId(1)])]));
	expect(world.tables.tableAgent(ada).editRows(ID, [{ page: "row_a", ops: [{ op: "insert", at: "end", content: "by an agent" }] }])).toMatchObject({ ok: true });
	const written = world.text("row_a");
	expect(written).toContain("by an agent");
	expect(await settled(world.table.undo())).toMatchObject({ undone: 1, kept: 1, refused: [{ rowId: "row_a", part: "page", author: { kind: "agent", agent: ada } }] });
	expect(world.rows().slice(5)).toEqual(["row_a"]);
	await settled(world.table.redo());
	expect([world.text("row_a"), world.text("row_b"), world.text(rowId(1))]).toEqual([written, "one", "one"]);
});
it("lets the pages go with their rows when the history is trimmed", async () => {
	const world = await start(5);
	world.write(rowId(1), "one");
	await done(world.table.edit([copy(["row_a", rowId(1)], ["row_b", rowId(1)])]));
	await settled(world.table.undo());
	await done(world.table.edit([copy(["row_c", rowId(1)])]));
	expect(world.isStored("row_a")).toBe(true);
	// A new authority measures the history at once.
	world.tables.hibernate(ID);
	const engine = world.server().reads as unknown as { trimHistory(budget: number): unknown; historyBytes(): number; deleteVersion(id: string): void; versions(): { id: string }[] };
	for (const { id } of engine.versions()) engine.deleteVersion(id);
	const trim = engine.trimHistory.bind(engine);
	engine.trimHistory = () => trim(0);
	engine.historyBytes = () => Number.MAX_SAFE_INTEGER;
	(world.server() as unknown as { maintain(): boolean }).maintain();
	expect(["row_a", "row_b", "row_c"].map(world.isStored)).toEqual([false, false, true]);
	expect(world.text("row_c")).toBe("one");
});
it("is in the versions after it, and not in those before", async () => {
	const world = await start(5);
	const version = (id: string) => (world.server().execute({ type: "version.create", versionId: id, name: id }) as unknown as DocumentVersion).id;
	const restore = (id: string) => void world.server().execute({ type: "version.restore", versionId: id, newVersionId: `ver_of_${id}` });
	world.write(rowId(1), "one");
	version("ver_before");
	await done(world.table.edit([copy(["row_a", rowId(1)])]));
	version("ver_after");
	world.write("row_a", "later");
	restore("ver_before");
	expect(world.rows()).not.toContain("row_a");
	restore("ver_after");
	expect([world.text("row_a"), world.hasPage("row_a")]).toEqual(["one", true]);
	expect(() => world.server().pageOfVersion("ver_before", "row_a")).toThrow("does not have the row");
});
it("refuses all when a source is gone, and names each", async () => {
	const world = await start();
	world.write(rowId(1), "one");
	world.net.pause();
	world.server().edit({ changeId: "chg_gone", ops: [{ op: "rows.delete", rowIds: [rowId(2), rowId(3)] }] });
	const edit = world.table.edit([...set(rowId(5), "too"), copy(["row_a", rowId(1)], ["row_b", rowId(2)], ["row_c", rowId(3)], ["row_d", "row_never"])]);
	world.net.resume();
	const result = await done(edit);
	expect(result).toMatchObject({ ok: false, error: { code: "deleted" } });
	expect(refusedOf(result)).toEqual([
		{ op: 1, rowId: rowId(2), code: "deleted", message: "This row was deleted" },
		{ op: 1, rowId: rowId(3), code: "deleted", message: "This row was deleted" },
		{ op: 1, rowId: "row_never", code: "address_not_found", message: "This row does not exist" },
	]);
	expect([world.rows().length, world.isStored("row_a"), world.query.rows.get().byId("row_a")]).toEqual([18, false, undefined]);
	expect(world.server().reads.row({ row: rowId(5) }).row.cells.Name).toBe("n5");
	expect(world.table.canUndo.get()).toBe(false);
});
it("refuses more bytes than one edit may copy, over all its operations, and writes nothing", async () => {
	const world = await start(5);
	// Letters of one byte: a copy has a few bytes more than its text.
	const part = Math.floor(TABLE_LIMITS.copiedPageBytes / 8) - 100;
	world.write(rowId(1), "x".repeat(part));
	const many = (count: number, name: string) => Array.from({ length: count }, (_, i): [RowId, RowId] => [`row_${name}${i}`, rowId(1)]);
	const before = world.server().reads.revision;
	for (const ops of [[copy(...many(9, "a"))], [copy(...many(5, "a")), copy(...many(4, "b"))]]) {
		const result = await done(world.table.edit(ops));
		expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
		expect(refusedOf(result)).toEqual([{ op: ops.length - 1, code: "too_large", message: expect.any(String), limit: TABLE_LIMITS.copiedPageBytes }]);
		expect([world.rows().length, world.isStored("row_a0"), world.server().reads.revision]).toEqual([5, false, before]);
	}
	expect(await done(world.table.edit([copy(...many(4, "a")), copy(...many(4, "b"))]))).toMatchObject({ ok: true, rows: 8 });
	expect(world.text("row_b3")).toHaveLength(part);
});
it("forgets the pages of an edit that is refused by a later operation", async () => {
	const world = await start(5);
	world.write(rowId(1), "one");
	expect(await done(world.table.edit([copy(["row_a", rowId(1)]), ...set("row_never", "x")]))).toMatchObject({ ok: false });
	expect(world.isStored("row_a")).toBe(false);
	// The same id again, now without a page.
	expect(await done(world.table.edit([copy(["row_a", undefined])]))).toMatchObject({ ok: true });
	expect([world.text("row_a"), world.hasPage("row_a")]).toEqual(["", false]);
});
it("copies a row that an earlier operation made, and refuses one of the same operation", async () => {
	const world = await start(5);
	world.write(rowId(1), "one");
	expect(await done(world.table.edit([copy(["row_a", rowId(1)]), copy(["row_b", "row_a"])]))).toMatchObject({ ok: true });
	expect([world.text("row_a"), world.text("row_b")]).toEqual(["one", "one"]);
	expect(refusedOf(await done(world.table.edit([copy(["row_c", rowId(1)], ["row_d", "row_c"])])))).toEqual([{ op: 0, rowId: "row_c", code: "address_not_found", message: "This row does not exist" }]);
	expect(world.rows()).toHaveLength(7);
});
it("has the own text that waited before it, and not what is written after it", async () => {
	const world = await start(5);
	world.write(rowId(1), "server");
	const page = world.table.openRowText(rowId(1));
	await pass(1_000);
	world.net.setOnline(false);
	await pass(100);
	world.type(page, "offline ");
	const edit = world.table.edit([copy(["row_a", rowId(1)])]);
	world.type(page, "later ");
	await pass(100);
	world.net.setOnline(true);
	expect(await done(edit)).toMatchObject({ ok: true });
	expect([world.text("row_a"), world.text(rowId(1))]).toEqual(["offline server", "later offline server"]);
});
it("is done once when the answer is lost, also over a reload, and gives the first answer", async () => {
	for (const reload of [false, true]) {
		const world = await start(5);
		world.write(rowId(1), "one");
		await pass(1_000);
		world.net.setDelay(100);
		const edit = world.table.edit([copy(["row_a", rowId(1)])]);
		await pass(150);
		expect(world.text("row_a")).toBe("one");
		world.net.setOnline(false);
		world.write("row_a", "mine");
		world.write(rowId(1), "changed");
		world.net.setDelay(0);
		if (reload) {
			await pass(100);
			world.session.close();
			const { session } = await world.open(world.tables.addClient({ local: world.local }));
			await pass(1_000);
			expect(session.connection.get().unsavedUpdates).toBe(0);
		} else {
			world.net.setOnline(true);
			expect(await done(edit)).toEqual({ ok: true, changeId: edit.changeId, rows: 1 });
		}
		expect([world.rows().length, world.text("row_a")]).toEqual([6, "mine"]);
		world.close();
	}
});
it("is offered while the server says so, and not on an old version", async () => {
	const world = await start(3);
	expect(world.table.copiesPages!.get()).toBe(true);
	const saving = world.session.createVersion("v");
	await pass();
	const opening: Promise<DocumentSession> = saving.then(({ id }) => world.session.openVersion(id));
	await pass();
	const old = (await opening).table!;
	world.net.setOnline(false);
	await pass(100);
	expect([world.table.copiesPages!.get(), old.copiesPages!.get()]).toEqual([true, false]);
	world.net.setOnline(true);
	await pass(1_000);
	expect([world.table.copiesPages!.get(), old.copiesPages!.get(), old.supported.get()]).toEqual([true, false, true]);
	expect(await done(world.table.edit(insert("row_plain", null)))).toMatchObject({ ok: true });
});

describe("an agent", () => {
	const by = { agent: ada, turnId: "turn" };
	const added = (from: RowId, name = "copy", rest: object = {}): AgentRowEdit => ({ insert: { Name: name }, pageOf: from, ...rest });
	const madeBy = (result: AgentEditRowsResult) => {
		if (!result.ok) throw new Error(JSON.stringify(result.refused));
		return result.rows.map(({ row }) => row);
	};
	it("copies pages into new rows, and the owner takes both back with the change", async () => {
		const world = await start(5);
		world.write(rowId(1), "gone");
		world.write(rowId(1), "one  \n<!-- a -->\n");
		const [a, b, c] = madeBy(world.server().editRows({ ...by, changeId: "chg_agent", request: { edits: [added(rowId(1)), added(rowId(2)), added(rowId(1), "third", { after: rowId(0) })] } })) as [RowId, RowId, RowId];
		expect([a, b, c].map(world.text)).toEqual(["one  \n<!-- a -->\n", "", "one  \n<!-- a -->\n"]);
		expect([a, b, c].map(world.hasPage)).toEqual([true, false, true]);
		await pass(1_000);
		const [change] = world.session.changes.get();
		expect(change).toMatchObject({ id: "chg_agent", status: "pending" });
		await settled(world.session.revertChange("chg_agent"));
		expect(world.rows()).toHaveLength(5);
		expect(world.text(a)).toBe("one  \n<!-- a -->\n");
		expect(() => world.state("row_never")).toThrow("does not exist");
		expect(world.text(rowId(1))).toBe("one  \n<!-- a -->\n");
	});
	it("does so in a script, from rows and pages the script made", async () => {
		const world = await start(5);
		world.write(rowId(1), "one");
		let ids: RowId[] = [];
		const run = (dryRun: boolean) =>
			world.server().runScript({ ...by, changeId: "chg_script", dryRun }, (table) => {
				const [first, second] = table.editRows([{ insert: { Name: "a" }, page: "made" }, added(rowId(1), "b")]).rows.map(({ row }) => row) as [RowId, RowId];
				const later = table.editRows([added(first, "c"), added(second, "d")]).rows.map(({ row }) => row);
				ids = [first, second, ...later];
				return { output: "done" };
			});
		expect(run(true)).toMatchObject({ ok: true });
		expect([world.rows().length, ...ids.map(world.isStored)]).toEqual([5, false, false, false, false]);
		expect(run(false)).toMatchObject({ ok: true });
		expect(ids.map(world.text)).toEqual(["made", "one", "made", "one"]);
		await pass(1_000);
		await settled(world.session.revertChange("chg_script"));
		expect(world.rows()).toHaveLength(5);
	});
	it("gets the page as it was before the call, whatever else the call does with the source", async () => {
		const world = await start(5);
		world.write(rowId(1), "one");
		const edits: AgentRowEdit[] = [{ page: rowId(1), ops: [{ op: "insert", at: "end", content: "more" }] }, added(rowId(1)), { delete: rowId(1), expected: { Name: "n1" } }];
		const [, made] = madeBy(world.server().editRows({ ...by, changeId: "chg_agent", request: { edits } }));
		expect(world.text(made!)).toBe("one");
	});
	it("proposes the copy in review, and the owner accepts it", async () => {
		const world = await start(5);
		world.write(rowId(1), "one");
		world.server().execute({ type: "agent.writes", mode: "review" });
		const result = world.server().editRows({ ...by, changeId: "chg_review", request: { edits: [added(rowId(1))] } });
		expect([result.ok, world.rows().length]).toEqual([true, 5]);
		const { edit } = [...world.server().proposalEntries()][0]!;
		world.server().execute({ type: "proposal.accept", items: [{ id: edit.id, revision: edit.revision }] });
		const made = world.rows().at(-1)!;
		expect([world.rows().length, world.text(made), world.hasPage(made)]).toEqual([6, "one", true]);
	});
	it("is refused with a reason, and nothing is written", async () => {
		const world = await start(5);
		const part = Math.floor(TABLE_LIMITS.copiedPageBytes / 8) - 100;
		world.write(rowId(1), "x".repeat(part));
		world.server().edit({ changeId: "chg_gone", ops: [{ op: "rows.delete", rowIds: [rowId(2)] }] });
		const refusal = (edits: AgentRowEdit[], changeId: string) => {
			const result = world.server().editRows({ ...by, changeId, request: { edits } });
			return result.ok ? "written" : result.refused;
		};
		expect(refusal([added(rowId(1)), added(rowId(2)), added("row_never"), { ...added(rowId(1)), page: "text" } as never], "chg_a")).toEqual([
			{ index: 1, code: "deleted", message: `Row ${rowId(2)} was deleted` },
			{ index: 2, code: "address_not_found", message: "There is no row row_never" },
			{ index: 3, code: "invalid_operation", message: "Give page or pageOf, not both" },
		]);
		expect(refusal(Array.from({ length: 9 }, () => added(rowId(1))), "chg_b")).toMatchObject([{ index: 8, code: "too_large" }]);
		// Over all calls of a script.
		const script = world.server().runScript({ ...by, changeId: "chg_c" }, (table) => {
			for (let i = 0; i < 3; i++) table.editRows([added(rowId(1)), added(rowId(1)), added(rowId(1))]);
			return { output: "" };
		});
		expect(script).toMatchObject({ ok: false, refusal: { part: "rows", call: 2, refused: [{ index: 2, code: "too_large" }] } });
		expect(world.rows()).toHaveLength(4);
	});
});
