/** The server half of tables with real sessions: two windows of the owner and agents on one table. */
import { type DocumentSession, fromBase64 } from "@pika/documents";
import { createMemoryLocalStore } from "@pika/documents/browser";
import { cellAnchor, columnAnchor, isStaleRevision, rangeLabel, rowAnchor, TABLE_LIMITS } from "@pika/documents/table";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { groupKeyOf } from "../../src/index.ts";
import { ada, ALL, BOARD, bob, codeOf, COUNT, ID, ids, insert, loadText, NAME, names, opened, pass, rowId, type Setup, set, setup, SORTED, STATUS } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});
async function start(count = 20) {
	made = await setup(count);
	const first = await made.open();
	return { ...made, server: made.tables.table(ID), agent: made.tables.tableAgent(ada), ...first };
}
/** Another window of the owner. */
async function another({ tables, open }: Pick<Setup, "tables" | "open">) {
	const net = tables.addClient();
	return { net, ...(await open(net)) };
}
const update = (id: string, before: string, after: string) => ({ update: id, cells: { Name: after }, expected: { Name: before } });
const shown = { quote: "q", label: "l" };

describe("two windows and an agent", () => {
	it("show each other's cells and rows, and what they did themselves at once", async () => {
		const world = await start();
		const second = await another(world);
		const [a, b] = [await opened(world.table), await opened(second.table)];
		world.table.edit(set(rowId(1), "mine"));
		second.table.edit(insert("row_new", rowId(0)));
		expect([names(a, 1, 2), ids(b, 1, 2)]).toEqual([["mine"], ["row_new"]]);
		expect(world.agent.editRows(ID, [update(rowId(2), "n2", "agent")])).toMatchObject({ ok: true });
		await pass(1_000);
		for (const query of [a, b]) {
			expect(names(query, 0, 4)).toEqual(["n0", "row_new", "mine", "agent"]);
			expect(query.state.get()).toMatchObject({ total: 21, waiting: { count: 0 } });
			expect(query.rows.get().at(3)?.marks).toEqual({ [NAME]: expect.any(String) });
		}
		expect(world.session.summary.get()).toMatchObject({ lastAgent: ada });
		expect(second.session.presence.get().map((p) => p.label)).toContain("Ada");
	});

	it("combine many changes into few messages", async () => {
		const world = await start();
		const query = await opened(world.table);
		await pass(1_000);
		let revisions = 0;
		query.state.subscribe(() => revisions++);
		for (let i = 0; i < 30; i++) {
			world.agent.editRows(ID, [{ insert: { Name: `x${i}` }, before: rowId(0) }]);
			await pass(20);
		}
		await pass(1_000);
		expect(query.state.get()).toMatchObject({ total: 50, waiting: { count: 0 } });
		expect(revisions).toBeLessThanOrEqual(8);
	});

	it("refuse an agent that believes something else, and name the value", async () => {
		const world = await start();
		world.table.edit(set(rowId(1), "owner"));
		await pass();
		const before = world.server.changes().length;
		expect(world.agent.editRows(ID, [update(rowId(2), "n2", "x"), update(rowId(1), "n1", "y")])).toMatchObject({
			ok: false,
			refused: [{ index: 1, code: "conflict", conflicts: [{ expected: "n1", current: "owner" }] }],
		});
		expect(world.server.changes()).toHaveLength(before);
		expect(names(await opened(world.table), 1, 3)).toEqual(["owner", "n2"]);
	});

	it("keep a query through a refused edit of the owner and of an agent", async () => {
		const world = await start();
		const query = await opened(world.table);
		const { revision } = query.state.get();
		const bad = world.table.edit(set(rowId(1), 5 as never));
		world.agent.editRows(ID, [update(rowId(1), "no", "y")]);
		await pass(1_000);
		expect(await bad.result).toMatchObject({ ok: false, refused: [{ rowId: rowId(1), columnId: NAME }] });
		expect(query.state.get()).toMatchObject({ revision, status: "ready" });
		world.tables.refuseNextEdit();
		expect(await Promise.all([world.table.edit(set(rowId(1), "x")).result, pass()])).toMatchObject([{ ok: false, error: { code: "invalid_operation" } }, expect.anything()]);
		expect(names(query, 1, 2)).toEqual(["n1"]);
	});
});

describe("changes of agents", () => {
	it("are listed with their places, and kept", async () => {
		const world = await start();
		const query = await opened(world.table);
		world.agent.editRows(ID, [update(rowId(1), "n1", "a"), { insert: { Name: "b" } }], { changeId: "chg_1", turnId: "t1" });
		world.agent.editSchema(ID, [{ op: "add_column", name: "Notes", type: "text" }], { changeId: "chg_2" });
		await pass(1_000);
		const [first, second] = world.session.changes.get();
		expect(first).toMatchObject({ id: "chg_1", turnId: "t1", summary: "Added 1 row, changed 1 row", status: "pending", revertible: true });
		expect(first!.anchors[0]).toEqual(cellAnchor(rowId(1), NAME, { quote: "a", label: "a · Name" }));
		expect(second).toMatchObject({ summary: "Add column: Notes", anchors: [{ kind: "table.column", label: "Notes" }] });
		expect(world.table.schema.get()?.columns.at(-1)?.name).toBe("Notes");
		world.session.keepChange("chg_1");
		await pass(1_000);
		expect(world.session.changes.get()[0]?.status).toBe("kept");
		expect(query.rows.get().at(1)?.marks).toBeUndefined();
		// The same call once more.
		expect(world.agent.editRows(ID, [update(rowId(1), "n1", "a")], { changeId: "chg_1" })).toMatchObject({ ok: true, changeId: "chg_1", rows: [{ row: rowId(1) }, {}] });
		expect(world.server.changes()).toHaveLength(2);
	});

	it("are taken back except where somebody wrote since, and refused when nothing is left", async () => {
		const world = await start();
		const query = await opened(world.table);
		world.agent.editRows(ID, [update(rowId(1), "n1", "a"), update(rowId(2), "n2", "b"), { delete: rowId(3), expected: { Name: "n3" } }], { changeId: "chg_1" });
		world.agent.editRows(ID, [update(rowId(4), "n4", "c")], { changeId: "chg_2" });
		await pass(1_000);
		world.table.edit([...set(rowId(1), "owner"), ...set(rowId(4), "owner")]);
		await pass();
		const [first, second] = [world.session.revertChange("chg_1"), world.session.revertChange("chg_2")];
		await pass(1_000);
		expect(await first).toEqual({ ok: true, kept: { rows: 0, cells: 1, pages: 0, other: 0 } });
		expect(await second).toMatchObject({ ok: false, reason: "conflict", current: [{ address: `row:${rowId(4)}/${NAME}`, current: "owner" }] });
		expect(names(query, 0, 5)).toEqual(["n0", "owner", "n2", "n3", "owner"]);
		expect(world.session.changes.get().map((change) => change.status)).toEqual(["reverted", "pending"]);
		// The refusal took the engine back, and the queries were opened again by themselves.
		expect(query.state.get().status).toBe("ready");
		world.table.edit(set(rowId(5), "after"));
		await pass();
		expect(names(query, 5, 6)).toEqual(["after"]);
	});

	it("cannot be undone by the owner's undo", async () => {
		const world = await start();
		world.agent.editRows(ID, [update(rowId(1), "n1", "a")], { changeId: "chg_1" });
		expect(() => world.server.reverse({ changeId: "chg_x", target: "chg_1" })).toThrow(/list of changes/);
	});

	it("count as kept when too many wait", async () => {
		const world = await start();
		for (let i = 0; i <= 200; i++) world.agent.editRows(ID, [update(rowId(1), i === 0 ? "n1" : `v${i - 1}`, `v${i}`)], { changeId: `chg_${i}` });
		expect(world.server.changes()[0]).toMatchObject({ id: "chg_0", status: "kept" });
		expect(world.server.changes()[1]).toMatchObject({ status: "pending" });
	});
});

describe("versions", () => {
	it("are recorded when somebody else takes over, named, opened, and restored", async () => {
		const world = await start();
		world.table.edit(set(rowId(1), "owner"));
		await pass();
		world.agent.editRows(ID, [update(rowId(2), "n2", "agent")]);
		const naming = world.session.createVersion("Before");
		await pass();
		const named = await naming;
		expect(named).toMatchObject({ kind: "named", name: "Before", authors: [{ kind: "agent" }] });
		world.table.edit([{ op: "rows.delete", rowIds: [rowId(0)] }]);
		await pass();
		const items = world.server.listVersions().items;
		expect(items.map((v) => v.kind)).toEqual(["named", "auto", "auto"]);
		const opening = world.session.openVersion(named.id);
		await pass();
		const old = await opening;
		const [then, now] = [await opened(old.table!), await opened(world.table)];
		expect([names(then, 0, 3), names(now, 0, 2)]).toEqual([["n0", "owner", "agent"], ["owner", "agent"]]);
		then.setWindow(5, 15);
		await pass();
		expect(names(then, 5, 6)).toEqual(["n5"]);
		const restoring = world.session.restoreVersion(named.id);
		await pass(1_000);
		expect((await restoring).kind).toBe("restore");
		expect(names(now, 0, 3)).toEqual(["n0", "owner", "agent"]);
		expect(names(then, 5, 6)).toEqual(["n5"]);
		old.close();
		const renaming = world.session.nameVersion(named.id, "Other");
		await pass();
		expect((await renaming).name).toBe("Other");
		const missing = codeOf(world.session.restoreVersion("ver_none"));
		await pass();
		expect(await missing).toBe("not_found");
	});
});

describe("history", () => {
	it("is kept within its size: the oldest changes can no longer be taken back, and nobody is disturbed", async () => {
		const world = await start(400);
		const query = await opened(world.table);
		world.agent.editRows(ID, [update(rowId(1), "n1", "agent")], { changeId: "chg_old" });
		const text = "x".repeat(2_000);
		for (let i = 0; i < 40; i++) {
			const rows = Array.from({ length: 400 }, (_, r) => ({ rowId: rowId(r), cells: { [NAME]: `${i} ${text}` } }));
			world.server.edit({ changeId: `chg_big${i}`, ops: [{ op: "cells.set", rows }] });
		}
		// Changes are counted, and measured every 64.
		for (let i = 0; i < 64; i++) world.server.edit({ changeId: `chg_small${i}`, ops: set(rowId(2), `v${i}`) });
		await pass(5_000);
		expect(world.server.changes()[0]).toMatchObject({ id: "chg_old", revertible: false });
		expect(world.session.changes.get()[0]).toMatchObject({ id: "chg_old", revertible: false });
		const reverting = world.session.revertChange("chg_old");
		await pass();
		expect(await reverting).toMatchObject({ ok: false, reason: "expired" });
		expect(query.state.get().status).toBe("ready");
		expect(names(query, 2, 3)).toEqual(["v63"]);
		const [oldest] = world.server.listVersions().items.slice(-1);
		const opening = world.session.openVersion(oldest!.id);
		await pass();
		const old = await opened((await opening).table!);
		expect(old.state.get().status).toBe("ready");
		expect(world.server.maintain()).toBe(false);
	}, 60_000);
});

describe("comments", () => {
	it("follow their cell when it moves, and are detached when it is deleted, for the owner and for agents", async () => {
		const world = await start(30);
		const second = await another(world);
		const [cell, column] = [cellAnchor(rowId(25), COUNT, shown), columnAnchor(STATUS, shown)];
		const [thread] = [cell, column].map((anchor) => world.session.createThread(anchor, "Why?"));
		await pass(1_000);
		expect(second.session.threads.get()).toHaveLength(2);
		// Not loaded in any window, and nobody asked.
		expect(second.session.anchors!.resolve(cell)).toMatchObject({ state: "attached", order: 25.002, label: "n25 · Count", excerpt: "25%" });
		world.table.edit([{ op: "rows.move", rowIds: [rowId(25)], place: "start" }]);
		world.table.edit(set(rowId(25), 0.5, COUNT));
		await pass(1_000);
		for (const { anchors } of [world.session, second.session]) expect(anchors!.resolve(cell)).toMatchObject({ order: 0.002, excerpt: "50%" });
		const sending = world.session.sendThreads({ threadIds: [thread!.id], to: ada });
		await pass();
		const batch = await sending;
		expect(world.tables.announcements).toHaveLength(1);
		expect(world.agent.comments(ID, { batchId: batch.id })).toMatchObject({ threads: [{ address: `row:${rowId(25)}/${COUNT}`, current: "50%", detached: false }], batch: { alreadyRead: false } });
		world.agent.reply(ID, thread!.id, "Because");
		world.table.edit([{ op: "rows.delete", rowIds: [rowId(25)] }]);
		await pass(1_000);
		expect(second.session.anchors!.resolve(cell)).toEqual({ state: "detached" });
		expect(world.agent.comments(ID)).toMatchObject({ threads: [{ detached: true, messages: [{}, { text: "Because" }] }] });
		void world.table.undo();
		await pass(1_000);
		expect(second.session.anchors!.resolve(cell)).toMatchObject({ state: "attached" });
	});

	it("tell an agent about a range beside its first cell, after a sort, a new column name, and without that cell", async () => {
		const world = await start(30);
		const label = rangeLabel({ columns: { first: "Name", last: "Count", count: 2 }, rows: { count: 20, from: 6 }, view: "All" });
		const thread = world.session.createThread(cellAnchor(rowId(5), COUNT, { quote: "n5\t5%\nn6\t6%", label }), "Round these");
		const single = world.session.createThread(cellAnchor(rowId(5), COUNT, { quote: "5%", label: "n5 · Count" }), "And this");
		await pass(1_000);
		const sending = world.session.sendThreads({ threadIds: [thread.id, single.id], to: ada });
		await pass();
		await sending;
		const read = () => world.agent.comments(ID).threads;
		expect(read()[0]).toMatchObject({ range: true, quote: "n5\t5%\nn6\t6%", current: "5%", address: `row:${rowId(5)}/${COUNT}` });
		expect(read()[1]).toMatchObject({ place: "n5 · Count" });
		expect(read()[1]).not.toHaveProperty("range");
		world.table.edit([{ op: "rows.move", rowIds: [rowId(5)], place: "start" }, { op: "column.update", columnId: COUNT, name: "Share" }]);
		await pass(1_000);
		const { place } = read()[0]!;
		expect(place).toContain(JSON.stringify(label));
		expect(place).toContain("do not use them to find rows");
		expect(place).toContain('attached to the first cell only, now "n5 · Share"');
		expect(world.session.threads.get()[0]!.anchor.label).toBe(label);
		world.table.edit([{ op: "rows.delete", rowIds: [rowId(5)] }]);
		await pass(1_000);
		expect(read()[0]).toMatchObject({ detached: true, range: true, place: expect.stringContaining("Only the first cell, to which the comment was attached, is known to be gone") });
		expect(read()[1]).toMatchObject({ detached: true, place: "n5 · Count" });
	});

	it("keep the new excerpt when an own edit is confirmed", async () => {
		const world = await start();
		await opened(world.table);
		const cell = cellAnchor(rowId(1), COUNT, shown);
		world.session.createThread(cell, "x");
		await pass(1_000);
		expect(world.session.anchors!.resolve(cell)).toMatchObject({ excerpt: "1%" });
		const seen: unknown[] = [];
		world.session.anchors!.subscribe(() => seen.push((world.session.anchors!.resolve(cell) as { excerpt: string }).excerpt));
		world.table.edit(set(rowId(1), 0.9, COUNT));
		await pass(1_000);
		expect(seen).not.toContain("1%");
		expect(seen.at(-1)).toBe("90%");
	});
});

describe("pages of rows", () => {
	it("are written by two windows and an agent, and read by it", async () => {
		const { sourceOf } = await loadText();
		const world = await start();
		const second = await another(world);
		const query = await opened(world.table);
		const [one, two] = [world.table.openRowText(rowId(1)), second.table.openRowText(rowId(1))];
		await pass();
		const write = (page: typeof one, text: string) => page.doc.transact(() => sourceOf(page.doc).insert(sourceOf(page.doc).length, text), page.localOrigin);
		write(one, "# Title\n\nfirst\n");
		await pass(1_000);
		expect(sourceOf(two.doc).toString()).toBe("# Title\n\nfirst\n");
		expect(query.rows.get().at(1)?.hasPage).toBe(true);
		const { page } = world.agent.row(ID, { row: rowId(1) });
		expect(page?.content).toContain("first");
		const address = /@(\S+) ~(\S+)\nfirst/.exec(page!.content)!;
		const ops = [{ op: "replace", address: address[1]!, base: address[2]!, content: "second" }];
		expect(world.agent.editRows(ID, [{ page: rowId(1), ops }], { changeId: "chg_page" })).toMatchObject({ ok: true });
		const origins: unknown[] = [];
		await pass(1_000);
		expect(sourceOf(one.doc).toString()).toContain("second");
		expect(world.session.changes.get()[0]).toMatchObject({ id: "chg_page", summary: "Edited 1 page" });
		write(two, "\nthird\n");
		two.doc.on("update", (_u: Uint8Array, origin: unknown) => origins.push(origin));
		await pass();
		const reverted = world.session.revertChange("chg_page");
		await pass(1_000);
		expect(await reverted).toEqual({ ok: true, kept: { rows: 0, cells: 0, pages: 0, other: 0 } });
		for (const { doc } of [one, two]) expect(sourceOf(doc).toString()).toBe("# Title\n\nfirst\n\nthird\n");
		// Another agent believes something old.
		expect(world.tables.tableAgent(bob).editRows(ID, [{ page: rowId(1), ops }, update(rowId(2), "n2", "x")])).toMatchObject({ ok: false, refused: [{ index: 0 }] });
		expect(names(query, 2, 3)).toEqual(["n2"]);
		expect(sourceOf(one.doc).toString()).toBe("# Title\n\nfirst\n\nthird\n");
	});

	it("come with a row an agent inserts, accept edits while the deleted row's page still exists, and keep them when restored", async () => {
		const { sourceOf } = await loadText();
		const world = await start();
		const inserted = world.agent.editRows(ID, [{ insert: { Name: "with page" }, page: "Hello" }]);
		const id = inserted.ok ? inserted.rows[0]!.row : "";
		const page = world.table.openRowText(id);
		await pass();
		expect(sourceOf(page.doc).toString()).toBe("Hello");
		world.table.edit([{ op: "rows.delete", rowIds: [id] }]);
		await pass();
		page.doc.transact(() => sourceOf(page.doc).insert(0, "x"), page.localOrigin);
		await pass();
		expect(page.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
		expect(world.session.connection.get()).toEqual({ state: "live", unsavedUpdates: 0, persistedLocally: true });
		expect(world.table.refusedEdits!.get()).toEqual([]);
		page.close();
		void world.table.undo();
		await pass();
		// The row is there again, with what was written while it was deleted.
		const again = world.table.openRowText(id);
		await pass(1_000);
		expect(sourceOf(again.doc).toString()).toBe("xHello");
		expect(world.agent.row(ID, { row: id }).page?.content).toContain("xHello");
	});

	it("survive many small updates and a new start of the server", async () => {
		const { sourceOf } = await loadText();
		const world = await start();
		const page = world.table.openRowText(rowId(1));
		await pass();
		for (let i = 0; i < 120; i++) {
			page.doc.transact(() => sourceOf(page.doc).insert(sourceOf(page.doc).length, `${i % 10}`), page.localOrigin);
			await pass();
		}
		const update = world.server.pageContent(rowId(1), new Uint8Array([0]));
		expect(sourceOf(page.doc).toString()).toHaveLength(120);
		expect(update.byteLength).toBeGreaterThan(120);
		expect(world.agent.row(ID, { row: rowId(1) }).page?.content).toContain("0123456789");
	});
});

describe("connections", () => {
	it("go on after a cut, with what was written offline and what others did", async () => {
		const world = await start(50);
		const second = await another(world);
		const query = await opened(world.table);
		query.setWindow(10, 20);
		query.keepInView([rowId(10)]);
		await pass();
		world.tables.setOnline(false);
		await pass();
		world.table.edit(set(rowId(11), "offline"));
		second.table.edit(insert("row_top", null));
		second.table.edit([{ op: "rows.move", rowIds: ["row_top"], place: "start" }]);
		await pass();
		world.tables.setOnline(true);
		await pass(1_000);
		expect(ids(query, 11, 13)).toEqual([rowId(10), rowId(11)]);
		expect(names(query, 12, 13)).toEqual(["offline"]);
		expect(world.session.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
		void world.table.undo();
		await pass(1_000);
		expect(names(query, 12, 13)).toEqual(["n11"]);
	});

	it("wait for a held query, and count what waits", async () => {
		const world = await start();
		const query = await opened(world.table);
		const release = query.hold();
		world.agent.editRows(ID, [{ insert: { Name: "x" }, before: rowId(0) }, { delete: rowId(1), expected: { Name: "n1" } }, update(rowId(2), "n2", "live")]);
		await pass(2_000);
		expect(query.state.get()).toMatchObject({ total: 20, waiting: { count: 2 } });
		expect(names(query, 2, 3)).toEqual(["live"]);
		expect(query.rows.get().at(1)?.deleted).toBe(true);
		release();
		await pass(1_000);
		expect(query.state.get()).toMatchObject({ total: 20, waiting: { count: 0 } });
		expect(names(query, 0, 3)).toEqual(["x", "n0", "live"]);
	});

	it("subscribe again when a hibernated server forgot everything but what the host kept", async () => {
		const world = await start(50);
		const query = await opened(world.table);
		const row = world.table.openRow(rowId(40));
		const page = world.table.openRowText(rowId(1));
		await pass();
		const [connection] = [...world.tables.connections(ID)];
		expect(JSON.stringify(connection!.kept).length).toBeLessThan(200);
		world.tables.hibernate(ID);
		world.agent.editRows(ID, [update(rowId(1), "n1", "woken"), update(rowId(40), "n40", "row")]);
		await pass(1_000);
		expect(query.state.get().status).toBe("ready");
		expect(names(query, 1, 2)).toEqual(["woken"]);
		expect(row.row.get()?.cells[NAME]).toBe("row");
		expect(world.session.connection.get().state).toBe("live");
		const { sourceOf } = await loadText();
		page.doc.transact(() => sourceOf(page.doc).insert(0, "still"), page.localOrigin);
		await pass();
		expect(page.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
		query.setWindow(20, 30);
		await pass();
		expect(names(query, 20, 21)).toEqual(["n20"]);
	});

	it("keep unsent edits over a reload", async () => {
		const world = await start();
		const local = createMemoryLocalStore();
		const net = world.tables.addClient({ local });
		const { session, table } = await world.open(net);
		await pass(3_000);
		net.setOnline(false);
		await pass();
		table.edit(set(rowId(3), "kept"));
		session.close();
		await world.open(world.tables.addClient({ local }));
		await pass(100);
		expect(world.server.reads.query({ filter: { column: "Name", op: "is", value: "kept" } }).rows.map((r) => r.id)).toEqual([rowId(3)]);
	});
});

describe("limits", () => {
	it("hold per connection and per document", async () => {
		const world = await start();
		const sessions = [world, await another(world), await another(world)];
		const queries = sessions.flatMap(({ table }) => Array.from({ length: TABLE_LIMITS.queriesPerConnection }, () => table.openQuery(ALL)));
		await pass();
		const states = queries.map((query) => query.state.get());
		expect(states.filter((state) => state.status === "ready")).toHaveLength(TABLE_LIMITS.queriesPerDocument);
		expect(states.filter((state) => state.status === "error").every((state) => state.error?.code === "too_large")).toBe(true);
		queries[0]!.close();
		await pass();
		queries.at(-1)!.update(SORTED);
		await pass();
		expect(queries.at(-1)!.state.get().status).toBe("ready");
	});

	it("refuse a range of an old revision with the name of the present one", async () => {
		const world = await start();
		const query = await opened(world.table);
		const range = { queryId: query.id, revision: query.state.get().revision, from: 0, to: 2, columnIds: [NAME] };
		const cleared = world.table.edit([{ op: "range.clear", range }]);
		await pass();
		expect(await cleared.result).toMatchObject({ ok: true, rows: 2 });
		world.table.edit(insert("row_new", rowId(0)));
		expect(isStaleRevision(await world.table.readRange(range).catch((error: unknown) => error))).toBe(true);
		await pass();
		expect(query.state.get().status).toBe("ready");
	});

	it("answer messages that make no sense without an error in the server", async () => {
		const world = await start();
		const client = world.tables.addClient();
		const session: DocumentSession = (await world.open(client)).session;
		expect(session.table!.openQuery({ viewId: "viw_none" }).state.get().status).toBe("loading");
		await pass();
		expect(world.server.reads.rowCount).toBe(20);
		expect(await codeOf(Promise.all([session.table!.inspectCsvExport({ query: { viewId: "viw_none" } }), pass()]))).toBe("not_found");
		expect((await Promise.all([session.table!.inspectCsvExport({}), pass()]))[0]).toEqual({ rows: 20, formulaCells: 0 });
		expect(fromBase64("AA==")).toEqual(new Uint8Array([0]));
	});

	it("show a board with rows that move between its groups", async () => {
		const world = await start();
		const status = world.table.schema.get()!.columns.find((column) => column.id === STATUS)!;
		const query = world.table.openQuery(BOARD);
		for (const { id } of [{ id: "opt_a" }, { id: "opt_b" }]) query.setWindow(0, 5, groupKeyOf(status, id));
		await pass();
		world.table.edit([{ op: "rows.move", rowIds: [rowId(2)], place: { after: rowId(1), before: rowId(3) }, set: { [STATUS]: "opt_b" } }]);
		await pass();
		expect(ids(query, 0, 3, groupKeyOf(status, "opt_b"))).toEqual([rowId(1), rowId(2), rowId(3)]);
		expect(query.state.get().groups?.map((group) => group.count)).toEqual([9, 11, 0]);
		expect(rowAnchor(rowId(2), shown).kind).toBe("table.row");
	});
});
