import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentError, type DocumentSession } from "../src/index.ts";
import { createIndexedDbLocalStore, createMemoryLocalStore, docAddress, entryForItem, type LocalStore } from "../src/local.ts";
import { FakeBrowser } from "@pika/outbox/testing";
import {
	APPLY_INTERVAL_MS,
	cellAnchor,
	columnAnchor,
	isStaleRevision,
	type RowSplice,
	rowAnchor,
	TABLE_LIMITS,
	type TableOp,
	type TableQuery,
	type TableQueryInput,
	type TableSchema,
	type TableSession,
} from "../src/table.ts";
import { connectTo, type FakeClient, FakeTable, IS_FAKE } from "./fake-table-server.ts";

const NAME = "col_name";
const STATUS = "col_status";
const shown = { quote: "q", label: "l" };
const schema = (): TableSchema => ({
	revision: 1,
	primaryColumnId: NAME,
	columns: [
		{ id: NAME, name: "Name", type: "text", options: {} },
		{
			id: STATUS,
			name: "Status",
			type: "select",
			options: {
				options: [
					{ id: "opt_a", name: "Open", color: "gray" },
					{ id: "opt_b", name: "Done", color: "green" },
				],
			},
		},
	],
	views: [{ id: "viw_all", name: "All", type: "table", columns: [] }],
});
const rowId = (i: number) => `row_${String(i).padStart(3, "0")}`;
const ALL: TableQueryInput = { viewId: "viw_all" };
const SORTED: TableQueryInput = { definition: { sorts: [{ columnId: NAME, direction: "asc" }] } };
const BOARD: TableQueryInput = { definition: { group: { columnId: STATUS, showEmptyGroups: true } } };

const sessions: DocumentSession[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	for (const s of sessions.splice(0)) s.close();
	vi.useRealTimers();
});
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** Until a client knows what others did: the server tells it at most every half second. */
const told = () => pass(APPLY_INTERVAL_MS);

interface Setup {
	server: FakeTable;
	net: FakeClient;
	session: DocumentSession;
	table: TableSession;
}
function serverWith(count: number): FakeTable {
	return new FakeTable(
		schema(),
		Array.from({ length: count }, (_, i) => ({
			id: rowId(i),
			cells: { [NAME]: `n${String(i).padStart(3, "0")}`, [STATUS]: i % 2 ? "opt_b" : "opt_a" },
		})),
	);
}
async function join(server: FakeTable, local?: LocalStore): Promise<Setup> {
	const net = connectTo(server, local ? { local } : {});
	const session = net.client.open("doc_table");
	sessions.push(session);
	await pass();
	return { server, net, session, table: session.table! };
}
const setup = (count = 20) => join(serverWith(count));
async function opened(table: TableSession, input: TableQueryInput = ALL, to = 10): Promise<TableQuery> {
	const query = table.openQuery(input);
	query.setWindow(0, to);
	await pass();
	return query;
}
const names = (query: TableQuery, from = 0, to = 10, key?: string) =>
	Array.from({ length: to - from }, (_, i) => query.rows.get().at(from + i, key)).map((row) => (row ? String(row.cells[NAME] ?? "") : "-"));
const ids = (query: TableQuery, from = 0, to = 10, key?: string) =>
	Array.from({ length: to - from }, (_, i) => query.rows.get().at(from + i, key)?.id ?? "-");
const set = (id: string, value: string, column = NAME): TableOp[] => [
	{ op: "cells.set", rows: [{ rowId: id, cells: { [column]: value } }] },
];
const insert = (id: string, after: string | null, name = id, before: string | null = null): TableOp[] => [
	{ op: "rows.insert", rows: [{ rowId: id, cells: { [NAME]: name, [STATUS]: "opt_a" } }], place: { after, before } },
];
const codeOf = async (promise: Promise<unknown>) =>
	promise.then(
		() => "no error",
		(error: unknown) => (error instanceof DocumentError ? error.code : String(error)),
	);
/** Collects every value of a store. */
function follow<T>(store: { get(): T; subscribe(l: () => void): () => void }): T[] {
	const seen: T[] = [];
	store.subscribe(() => seen.push(store.get()));
	return seen;
}
/** What a list becomes when a UI follows the splices. */
function spliceLengths(total: number, splices: RowSplice[]): number {
	return splices.reduce((n, s) => n - s.removed + s.inserted, total);
}

describe("a session with a table", () => {
	it("offers the table once the summary says so, and not for other types", async () => {
		const server = serverWith(3);
		const net = connectTo(server);
		const session = net.client.open("doc_table");
		sessions.push(session);
		expect([session.summary.get(), session.table, session.anchors]).toEqual([undefined, undefined, undefined]);
		let atSummary: unknown;
		session.summary.subscribe(() => (atSummary ??= session.table));
		await pass();
		expect(atSummary).toBe(session.table);
		expect(session.table?.supported.get()).toBe(true);
		expect(session.table?.schema.get()?.columns).toHaveLength(2);
		const text = connectTo(server, { type: "text" }).client.open("doc_table");
		sessions.push(text);
		await pass();
		expect([text.table, text.anchors]).toEqual([undefined, undefined]);
	});

	it("says that any file is taken only when the server does", async () => {
		for (const [features, expected] of [[["table.1"], false], [["table.1", "files.1"], true]] as const) {
			const server = serverWith(3);
			server.features = [...features];
			const { table } = await join(server);
			expect([table.supported.get(), table.takesAnyFile!.get()]).toEqual([true, expected]);
		}
	});

	describe("with a server that does not copy pages", () => {
		const copy = (id: string): TableOp => ({ op: "rows.insert", rows: [{ rowId: id, cells: { [NAME]: id }, pageOf: rowId(1) }], place: { after: null, before: null } });
		const older = ["table.1", "expected.1"];

		it("refuses an edit with `pageOf`, before anything is shown or sent", async () => {
			const server = serverWith(3);
			server.features = [...older];
			const net = connectTo(server);
			const early = net.client.open("doc_table");
			sessions.push(early);
			const table = early.table;
			if (table) expect(await table.edit([copy("row_early")]).result).toMatchObject({ ok: false, error: { code: "unavailable" } });
			await pass();
			const query = await opened(early.table!);
			expect(early.table!.copiesPages!.get()).toBe(false);
			const shownNames = follow(query.rows);
			const result = await early.table!.edit([copy("row_a")]).result;
			expect(result).toMatchObject({ ok: false, error: { code: "unavailable", message: expect.stringContaining("pages") }, refused: [] });
			await pass(100);
			expect([shownNames, server.of("table.edit"), early.connection.get().unsavedUpdates, early.table!.canUndo.get()]).toEqual([[], [], 0, false]);
		});
		it("refuses one that waited, and sends the rest", async () => {
			const server = serverWith(3);
			server.features = [...older, "copies.1"];
			const { net, table, session } = await join(server);
			const query = await opened(table);
			net.setOnline(false);
			await pass();
			expect(table.copiesPages!.get()).toBe(true);
			const edits = [table.edit([copy("row_a")]), table.edit(set(rowId(2), "plain"))];
			expect(names(query, 0, 4)).toEqual(["n000", "n001", "plain", "row_a"]);
			server.features = [...older];
			net.setOnline(true);
			await pass(1_000);
			expect(await Promise.all(edits.map(({ result }) => result))).toMatchObject([{ ok: false, error: { code: "unavailable" } }, { ok: true }]);
			expect(names(query, 0, 3)).toEqual(["n000", "n001", "plain"]);
			expect([server.of("table.edit").map((message) => message.changeId), server.rows.length, session.connection.get().unsavedUpdates]).toEqual([[edits[1]!.changeId], 3, 0]);
		});
		it("lists one that waited over a reload among the refused edits", async () => {
			const server = serverWith(3);
			server.features = [...older, "copies.1"];
			const local = createMemoryLocalStore();
			const quiet = { ...local, list: async () => [] };
			const first = await join(server, quiet);
			first.net.setOnline(false);
			await pass();
			const { changeId } = first.table.edit([copy("row_a")]);
			await pass();
			first.session.close();
			server.features = [...older];
			const { table } = await join(server, quiet);
			await pass(100);
			expect(table.refusedEdits!.get()).toMatchObject([{ changeId, rows: [{ rowId: "row_a" }] }]);
			expect([server.of("table.edit"), server.rows.length]).toEqual([[], 3]);
		});
	});

	describe("with a server that does not compare `expected`", () => {
		const ops: TableOp[] = [{ op: "cells.set", rows: [{ rowId: rowId(1), cells: { [NAME]: "mine" }, expected: { [NAME]: "n001" } }] }];
		const both = ["table.1", "expected.1"];

		it("refuses an edit that has it, before anything is shown or sent", async () => {
			const server = serverWith(3);
			const net = connectTo(server);
			const early = net.client.open("doc_table");
			sessions.push(early);
			await pass();
			const table = early.table!;
			const query = await opened(table);
			expect(table.checksExpected!.get()).toBe(false);
			const shownNames = follow(query.rows);
			const result = await table.edit(ops).result;
			expect(result).toMatchObject({ ok: false, error: { code: "unavailable" }, refused: [] });
			await pass(100);
			expect([shownNames, server.of("table.edit"), early.connection.get().unsavedUpdates, table.canUndo.get()]).toEqual([[], [], 0, false]);
			expect(server.cell(rowId(1), NAME)).toBe("n001");
			// Others go on.
			const plain = table.edit(set(rowId(1), "plain"));
			await pass(100);
			expect(await plain.result).toMatchObject({ ok: true });
		});
		it("refuses one that waited when the server turns out to be older, and sends the rest", async () => {
			const server = serverWith(3);
			server.features = [...both];
			const { net, table, session } = await join(server);
			const query = await opened(table);
			net.setOnline(false);
			await pass();
			expect(table.checksExpected!.get()).toBe(true);
			const edits = [table.edit(ops), table.edit(set(rowId(2), "plain")), table.edit(ops)];
			// Whoever hears of the refusal edits at once.
			const after = edits[0]!.result.then(() => table.edit(set(rowId(0), "after")).result);
			expect(names(query, 0, 3)).toEqual(["n000", "mine", "plain"]);
			server.features = ["table.1"];
			net.setOnline(true);
			await pass(1_000);
			expect(await Promise.all(edits.map(({ result }) => result))).toMatchObject([{ ok: false, error: { code: "unavailable" } }, { ok: true }, { ok: false }]);
			expect(await after).toMatchObject({ ok: true });
			expect(names(query, 0, 3)).toEqual(["after", "n001", "plain"]);
			expect(server.of("table.edit").map((message) => message.changeId)).not.toContain(edits[0]!.changeId);
			expect([server.of("table.edit").length, session.connection.get().unsavedUpdates, table.refusedEdits!.get().map((e) => e.changeId)]).toEqual([
				2,
				0,
				[edits[0]!.changeId, edits[2]!.changeId],
			]);
		});
		it("lists one that waited over a reload among the refused edits", async () => {
			for (const reloads of [1, 2]) {
				const server = serverWith(3);
				server.features = [...both];
				const local = createMemoryLocalStore();
				const quiet = { ...local, list: async () => [] };
				const first = await join(server, quiet);
				first.net.setOnline(false);
				await pass();
				const { changeId } = first.table.edit(ops);
				await pass();
				first.session.close();
				server.features = ["table.1"];
				for (let i = 0; i < reloads; i++) {
					const { table, session } = await join(server, quiet);
					await pass(100);
					expect(table.refusedEdits!.get()).toMatchObject([{ changeId, rows: [{ rowId: rowId(1), cells: { [NAME]: "mine" } }] }]);
					expect([server.of("table.edit"), session.connection.get().unsavedUpdates, server.cell(rowId(1), NAME)]).toEqual([[], 0, "n001"]);
					session.close();
				}
			}
		});
		it("does so for one that is sent in the background", async () => {
			const server = serverWith(3);
			const local = createMemoryLocalStore();
			const h = local.outbox.open(docAddress("doc_table"));
			await h.ready;
			await h.put(entryForItem("k1", { table: { changeId: "chg_old", ops } }));
			await h.close();
			connectTo(server, { local });
			await pass(1_000);
			expect(server.of("table.edit")).toEqual([]);
			const { table } = await join(server, local);
			expect(table.refusedEdits!.get()).toMatchObject([{ changeId: "chg_old" }]);
		});
	});

	it("lists what is refused after the view was left, once, and still tells the next caller", async () => {
		const server = serverWith(3);
		const { net, table, session } = await join(server);
		net.setOnline(false);
		await pass();
		const left = [table.edit(set("row_gone", "typed")), table.edit([{ op: "column.update", columnId: STATUS, name: "New name" }, ...set("row_gone", "more")]), table.edit(set(rowId(1), "kept"))];
		table.leave!();
		expect(await Promise.all(left.map(({ result }) => result))).toMatchObject(left.map(() => ({ ok: false, waits: true })));
		const after = table.edit(set("row_gone", "typed later"));
		expect([session.connection.get().unsavedUpdates, table.refusedEdits!.get()]).toEqual([4, []]);
		net.setOnline(true);
		await pass(2_000);
		expect(await after.result).toMatchObject({ ok: false, refused: [{ rowId: "row_gone" }] });
		expect(table.refusedEdits!.get()).toMatchObject([
			{ changeId: left[0]!.changeId, rows: [{ cells: { [NAME]: "typed" } }] },
			{ changeId: left[1]!.changeId, names: ["New name"] },
			{ changeId: after.changeId, rows: [{ cells: { [NAME]: "typed later" } }] },
		]);
		expect([server.cell(rowId(1), NAME), session.connection.get().unsavedUpdates]).toEqual(["kept", 0]);
	});

	it("sends no table message to a server without the feature, and still delivers comments", async () => {
		const server = serverWith(3);
		server.features = undefined;
		const { table, session } = await join(server);
		expect(table.supported.get()).toBe(false);
		const query = await opened(table);
		expect(query.state.get()).toMatchObject({ status: "error", error: { code: "unavailable" } });
		expect(() => table.edit(set(rowId(0), "x"))).toThrow(DocumentError);
		table.openRow(rowId(0));
		session.anchors!.resolve(rowAnchor(rowId(0), shown));
		session.createThread(rowAnchor(rowId(0), shown), "hello");
		await pass(1_000);
		expect(server.received.filter((m) => m.t.startsWith("table."))).toEqual([]);
		expect(server.of("command")).toHaveLength(1);
		expect(session.connection.get().unsavedUpdates).toBe(0);
	});
});

describe("queries", () => {
	it("loads windows, keeps old rows while others load, and asks once per turn", async () => {
		const { table, server } = await setup(50);
		const query = await opened(table);
		expect(query.state.get()).toMatchObject({ status: "ready", total: 50 });
		expect(query.state.get().change).toBeUndefined();
		expect(names(query, 0, 3)).toEqual(["n000", "n001", "n002"]);
		query.setWindow(4, 14);
		query.setWindow(5, 15);
		expect(names(query, 0, 2)).toEqual(["n000", "n001"]);
		await pass();
		expect(server.of("table.window")).toHaveLength(1);
		expect(names(query, 5, 15)).not.toContain("-");
		expect(query.rows.get().at(4)).toBeUndefined();
		expect(() => query.setWindow(0, 501)).toThrow(DocumentError);
	});

	it("keeps the objects of rows that did not change", async () => {
		const { table, server } = await setup();
		const query = await opened(table);
		const [first, second] = [query.rows.get().at(0), query.rows.get().at(1)];
		const loaded = query.rows.get();
		server.others([{ op: "cells.set", rows: [{ rowId: rowId(1), cells: { [NAME]: "new" } }] }]);
		await pass();
		expect(query.rows.get()).not.toBe(loaded);
		expect(query.rows.get().at(0)).toBe(first);
		expect(query.rows.get().at(1)).not.toBe(second);
		expect(query.rows.get().byId(rowId(1))?.cells[NAME]).toBe("new");
		expect(query.state.get().waiting.count).toBe(0);
	});

	it("shows groups with a window each", async () => {
		const { table } = await setup();
		const query = table.openQuery(BOARD);
		query.setWindow(0, 3, "=opt_a");
		query.setWindow(0, 2, "=opt_b");
		await pass();
		expect(ids(query, 0, 3, "=opt_a")).toEqual([rowId(0), rowId(2), rowId(4)]);
		expect(ids(query, 0, 2, "=opt_b")).toEqual([rowId(1), rowId(3)]);
		expect(query.state.get().groups?.map((g) => [g.key, g.count, g.from])).toEqual([
			["=opt_a", 10, 0],
			["=opt_b", 10, 10],
			["", 0, 20],
		]);
		query.clearWindow("=opt_a");
		await pass();
		expect(query.rows.get().at(0, "=opt_a")).toBeUndefined();
		expect(query.rows.get().at(0, "=opt_b")?.id).toBe(rowId(1));
	});

	it("changes the input in place and ignores an answer that was overtaken", async () => {
		const { table, net } = await setup();
		const query = await opened(table);
		net.pause();
		query.update({ ...ALL, search: "n001" });
		await pass();
		query.update({ ...ALL, search: "n002" });
		await pass();
		expect(query.state.get().status).toBe("loading");
		expect(names(query, 0, 1)).toEqual(["n000"]);
		const totals = follow(query.rows).map((rows) => rows.at(0)?.id);
		net.resume();
		await pass();
		expect(query.state.get()).toMatchObject({ status: "ready", total: 1 });
		expect(query.state.get().change).toBeUndefined();
		expect(ids(query, 0, 1)).toEqual([rowId(2)]);
		expect(totals).not.toContain(rowId(1));
	});

	it("subscribes once more after table.lost, however many messages crossed it", async () => {
		const { table, server, net } = await setup(50);
		const query = await opened(table);
		server.forgetQueries();
		net.pause("down");
		// Without a change the revision stays, and nobody has to be told.
		server.others([{ op: "rows.insert", rows: [{ rowId: "row_new", cells: {} }], place: { after: rowId(49), before: null } }]);
		query.setWindow(5, 15);
		await pass();
		query.setWindow(6, 16);
		await pass();
		const before = server.of("table.subscribe").length;
		net.resume();
		await pass();
		expect(server.of("table.subscribe")).toHaveLength(before + 1);
		expect(server.of("table.subscribe").at(-1)?.from).toBeDefined();
		expect(names(query, 6, 16)).not.toContain("-");
		expect(query.state.get().change).toMatchObject({ windows: [{ from: 6, to: 16 }] });
	});

	it("subscribes again after a reconnection with the revision, the rows in view, and the pin", async () => {
		const { table, server, net } = await setup(50);
		const query = await opened(table);
		query.setWindow(10, 20);
		query.keepInView([rowId(10), rowId(11)]);
		query.pin(rowId(12));
		const release = query.hold();
		await pass();
		const old = query.state.get().revision;
		const given = server.of("table.window").at(-1)!.revision;
		net.setOnline(false);
		await pass();
		expect(names(query, 10, 12)).toEqual(["n010", "n011"]);
		server.others([{ op: "rows.insert", rows: [{ rowId: "row_new", cells: {} }], place: "start" }]);
		net.setOnline(true);
		await pass(20);
		expect(server.of("table.subscribe").at(-1)).toMatchObject({
			// The name the server gave it, as in the messages before.
			from: given,
			keep: [{ rowIds: [rowId(10), rowId(11)] }],
			pin: rowId(12),
			held: true,
		});
		expect(query.state.get().change).toMatchObject({
			from: old,
			windows: [{ from: 11, to: 21 }],
			kept: [
				{
					rows: [
						{ rowId: rowId(10), index: 11 },
						{ rowId: rowId(11), index: 12 },
					],
				},
			],
			pinned: { rowId: rowId(12), index: 13 },
		});
		expect(ids(query, 11, 13)).toEqual([rowId(10), rowId(11)]);
		release();
	});

	it("says where a row is, also with own edits before it", async () => {
		const { table, net } = await setup(50);
		const query = await opened(table);
		expect(await query.indexOf(rowId(3))).toEqual({ rowId: rowId(3), index: 3 });
		net.pause();
		table.edit(insert("row_new", rowId(0)));
		const far = query.indexOf(rowId(40));
		net.resume();
		await pass();
		expect(await far).toEqual({ rowId: rowId(40), index: 41 });
		expect(await query.indexOf("row_none")).toBeNull();
	});

	it("reports a refused subscription and keeps the last rows", async () => {
		const { table, server } = await setup();
		const query = await opened(table);
		server.refuse = "table.subscribe";
		query.update({ ...ALL, search: "n001" });
		await pass();
		expect(query.state.get()).toMatchObject({ status: "error", error: { code: "too_large" } });
		expect(names(query, 0, 1)).toEqual(["n000"]);
		query.update({ ...ALL, search: "n001" });
		await pass();
		expect(query.state.get()).toMatchObject({ status: "ready", total: 1 });
	});
});

describe("an input that changes while the one before has no answer", () => {
	const search = (text: string): TableQueryInput => ({ ...ALL, search: text });
	const asked = (server: FakeTable, query: TableQuery) => server.of("table.subscribe").filter((message) => message.q === query.id);
	const texts = (server: FakeTable, query: TableQuery) => asked(server, query).map((message) => message.query.search);
	/** Types without a pause. An answer comes only after the next letter, so each is to an input that was replaced since. */
	async function typing(net: FakeClient, query: TableQuery, inputs: string[]): Promise<void> {
		for (const text of inputs) {
			query.update(search(text));
			await pass();
			net.step();
			await pass();
		}
	}

	it("goes out alone and at once when the answer comes, and those between are never sent", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		net.pause("down");
		query.update(search("n"));
		await pass();
		expect(texts(server, query)).toEqual([undefined, "n"]);
		for (const text of ["n0", "n01", "n012"]) {
			query.update(search(text));
			await pass(200);
		}
		expect(texts(server, query)).toEqual([undefined, "n"]);
		const [states, rows] = [follow(query.state), follow(query.rows)];
		net.step();
		// Not before some later message or timer.
		await Promise.resolve();
		expect(texts(server, query)).toEqual([undefined, "n", "n012"]);
		expect([states, rows]).toEqual([[], []]);
		expect(query.state.get()).toMatchObject({ status: "loading", total: 20 });
		net.resume();
		await pass();
		expect(query.state.get()).toMatchObject({ status: "ready", total: 1 });
		expect(states).toHaveLength(1);
		expect(ids(query, 0, 2)).toEqual([rowId(12), "-"]);
		await pass(1_000);
		expect([asked(server, query).length, net.mostUnanswered()]).toEqual([3, 1]);
	});

	it("shows each answer to an owner who types more slowly than they come", async () => {
		const { table, server } = await setup();
		const query = await opened(table);
		const totals: number[] = [];
		for (const text of ["n", "n0", "n01", "n012"]) {
			query.update(search(text));
			await pass(200);
			expect(query.state.get().status).toBe("ready");
			totals.push(query.state.get().total);
		}
		expect([totals, asked(server, query).length]).toEqual([[20, 20, 10, 1], 5]);
	});

	it("keeps no other message, and no other query, waiting", async () => {
		const { table, net, server } = await setup();
		const [grid, board] = [await opened(table), await opened(table, SORTED)];
		net.pause("down");
		grid.update(search("n00"));
		await pass();
		grid.update(search("n001"));
		board.update({ ...SORTED, search: "n00" });
		board.setWindow(0, 5);
		table.edit(set(rowId(3), "mine"));
		table.openRow(rowId(4));
		await pass();
		expect(texts(server, grid)).toEqual([undefined, "n00"]);
		expect(texts(server, board)).toEqual([undefined, "n00"]);
		expect([server.cell(rowId(3), NAME), server.of("table.open_rows").length]).toEqual(["mine", 1]);
		net.resume();
		await pass();
		expect([ids(grid, 0, 2), board.state.get().status]).toEqual([[rowId(1), "-"], "ready"]);
	});

	it("does not take the answer that was overtaken for what is shown", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		const { revision } = query.state.get();
		server.others(set(rowId(5), "theirs") as never);
		net.pause("down");
		query.update(search("n00"));
		await pass();
		query.update(search("n001"));
		const range = { queryId: query.id, revision, from: 0, to: 2, columnIds: [NAME] };
		const read = codeOf(table.readRange(range));
		await pass();
		expect(texts(server, query)).toEqual([undefined, "n00"]);
		while (server.of("table.subscribe").length < 3 && net.step()) await Promise.resolve();
		expect(server.of("table.subscribe")).toHaveLength(3);
		await pass(1_000);
		// Nothing names the revision of that answer.
		expect(server.received.filter((message) => ["table.read", "table.window", "table.apply", "table.hold"].includes(message.t))).toEqual([]);
		expect(query.state.get().revision).toBe(revision);
		net.resume();
		await pass();
		// The places it named are gone.
		expect(await read).toBe("conflict");
	});

	it("is asked for instead of showing that the one before was refused", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		const states = follow(query.state);
		net.pause("up");
		query.update(search("("));
		await pass();
		query.update(search("n00"));
		await pass();
		query.update(search("n01"));
		const place = query.indexOf(rowId(15));
		server.refuse = "table.subscribe";
		net.resume();
		await pass();
		expect(states.map(({ status }) => status)).toEqual(["loading", "ready"]);
		expect(query.state.get().error).toBeUndefined();
		expect(await place).toEqual({ rowId: rowId(15), index: 5 });
		expect([texts(server, query), net.mostUnanswered()]).toEqual([[undefined, "(", "n01"], 1]);
		// Without a newer one the refusal is shown.
		server.refuse = "table.subscribe";
		query.update(search("("));
		await pass();
		expect(query.state.get()).toMatchObject({ status: "error", error: { code: "too_large" } });
	});

	it("leaves everything else of the query working after a long time without a pause", async () => {
		const { table, net, server } = await setup(60);
		const query = await opened(table);
		const { revision } = query.state.get();
		net.pause("down");
		query.update(search("start"));
		await pass();
		const release = query.hold();
		query.pin(rowId(3));
		const place = query.indexOf(rowId(30));
		const applied = query.apply();
		const early = table.edit([{ op: "range.clear", range: { queryId: query.id, revision, from: 0, to: 1, columnIds: [NAME] } }]);
		const behind = table.edit(set(rowId(8), "behind"));
		const inputs = Array.from({ length: 40 }, (_, i) => `x${i}`);
		await typing(net, query, inputs);
		query.setWindow(2, 12);
		query.update(search("n0"));
		await pass();
		expect(query.state.get().status).toBe("loading");
		net.resume();
		await pass();
		expect(net.mostUnanswered()).toBe(1);
		expect(await place).toEqual({ rowId: rowId(30), index: 30 });
		await applied;
		// It names rows by their old places.
		expect(await early.result).toMatchObject({ ok: false, error: { code: "conflict", details: { revision: query.state.get().revision } } });
		expect(await behind.result).toMatchObject({ ok: true });
		expect(server.cell(rowId(0), NAME)).toBe("n000");
		expect(asked(server, query).at(-1)).toMatchObject({ held: true, pin: rowId(3), windows: [{ from: 2, to: 12 }] });
		expect(ids(query, 2, 5)).toEqual([2, 3, 4].map(rowId));

		server.others([{ op: "rows.insert", rows: [{ rowId: "row_o1", cells: { [NAME]: "n0" } }], place: "start" }]);
		await pass(1_000);
		expect(query.state.get().waiting.count).toBeGreaterThan(0);
		query.pin(null);
		release();
		await pass(1_000);
		expect(query.state.get().waiting.count).toBe(0);
		query.setWindow(20, 30);
		await pass();
		expect(ids(query, 20, 30)).not.toContain("-");
		const at = query.rows.get().at(20)!.id;
		const clear = table.edit([{ op: "range.clear", range: { queryId: query.id, revision: query.state.get().revision, from: 20, to: 21, columnIds: [NAME] } }]);
		await pass();
		expect([(await clear.result).ok, server.cell(at, NAME) ?? null]).toEqual([true, null]);
	});

	it("shows own edits all the time, and no error, while the answers are overtaken", async () => {
		for (const style of ["runs", "whole"] as const) {
			const { table, net, server } = await setup();
			server.style = style;
			const query = await opened(table);
			net.pause("down");
			const states = follow(query.state);
			query.update(search("n"));
			await pass();
			query.update(search("n0"));
			const edits = [table.edit(insert("row_mine", rowId(0), "n0 mine")), table.edit(set(rowId(1), "n0 changed"))];
			const mine: string[][] = [];
			query.rows.subscribe(() => mine.push(names(query, 0, 3)));
			await pass();
			while (net.step()) {
				await pass();
				expect(names(query, 0, 3)).toEqual(["n000", "n0 mine", "n0 changed"]);
			}
			expect(await Promise.all(edits.map(({ result }) => result))).toMatchObject([{ ok: true }, { ok: true }]);
			expect(new Set(mine.map((shownNames) => shownNames.join()))).toEqual(new Set(["n000,n0 mine,n0 changed"]));
			expect(states.filter(({ status }) => status === "error")).toEqual([]);
			expect(query.state.get()).toMatchObject({ status: "ready", total: 21 });
			expect(query.rows.get().at(1)?.unconfirmed).toBeUndefined();
			expect(ids(query)).toEqual(server.ids().slice(0, 10));
		}
	});

	it("needs no second query when it is back at the one that is asked for", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		net.pause("down");
		query.update(search("n001"));
		await pass();
		query.update(search("n0012"));
		await pass();
		query.update(search("n001"));
		await pass();
		expect(query.state.get().status).toBe("loading");
		net.resume();
		await pass();
		expect([query.state.get().status, ids(query, 0, 2)]).toEqual(["ready", [rowId(1), "-"]]);
		expect(texts(server, query)).toEqual([undefined, "n001"]);
		// The same while the query comes back after a lost connection.
		net.pause("down");
		net.setOnline(false);
		await pass();
		net.setOnline(true);
		await pass(20);
		while (asked(server, query).length < 3 && net.step()) await pass();
		expect(asked(server, query).at(-1)?.from).toBeDefined();
		query.update(search("n00"));
		expect(query.state.get().status).toBe("loading");
		await pass();
		query.update(search("n001"));
		expect(query.state.get().status).toBe("ready");
		net.resume();
		await pass();
		expect([query.state.get().status, ids(query, 0, 2)]).toEqual(["ready", [rowId(1), "-"]]);
		expect(texts(server, query)).toEqual([undefined, "n001", "n001"]);
	});

	it("goes out by itself after a lost connection, also when it changes again before the answer", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		net.pause("down");
		query.update(search("n00"));
		await pass();
		query.update(search("n001"));
		await pass();
		const place = codeOf(query.indexOf(rowId(19)));
		net.setOnline(false);
		net.resume();
		await pass();
		expect(await place).toBe("unavailable");
		net.setOnline(true);
		await pass(20);
		expect(texts(server, query)).toEqual([undefined, "n00", "n001"]);
		expect(asked(server, query).at(-1)?.from).toBeUndefined();
		expect([query.state.get().status, ids(query, 0, 2)]).toEqual(["ready", [rowId(1), "-"]]);

		net.setOnline(false);
		await pass();
		net.pause("down");
		net.setOnline(true);
		await pass(20);
		while (asked(server, query).length < 4 && net.step()) await pass();
		expect(asked(server, query).at(-1)?.from).toBeDefined();
		query.update(search("n002"));
		net.resume();
		await pass();
		expect(texts(server, query).slice(-2)).toEqual(["n001", "n002"]);
		expect(asked(server, query).at(-1)?.from).toBeUndefined();
		expect([query.state.get().status, ids(query, 0, 2)]).toEqual(["ready", [rowId(2), "-"]]);
		expect(net.mostUnanswered()).toBe(1);
	});

	it("is not sent any more when the query is closed", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		net.pause("down");
		await typing(net, query, ["n", "n0"]);
		query.update(search("n00"));
		await pass();
		query.update(search("n001"));
		await pass();
		expect(texts(server, query).slice(-1)).toEqual(["n00"]);
		// The answer to it is dropped, so the server follows nothing that is shown.
		while (texts(server, query).at(-1) === "n00" && net.step()) await pass();
		query.update(search("n0012"));
		await pass();
		expect(texts(server, query).slice(-1)).toEqual(["n001"]);
		const place = codeOf(query.indexOf(rowId(19)));
		const before = server.received.length;
		query.close();
		await pass();
		net.resume();
		await pass(1_000);
		expect(await place).toBe("unavailable");
		expect(server.received.slice(before)).toEqual([{ t: "table.unsubscribe", q: query.id }]);
		expect(net.mostUnanswered()).toBe(1);
	});

	it("waits in an old version too", async () => {
		const { session, net, server } = await setup();
		server.recordVersion("ver_1");
		const opening = session.openVersion("ver_1");
		await pass();
		const old = await opening;
		sessions.push(old);
		const query = await opened(old.table!);
		const states = follow(query.state);
		net.pause("down");
		for (const text of ["n", "n0", "n00", "n001"]) {
			query.update(search(text));
			await pass();
		}
		net.resume();
		await pass();
		const sent = () => server.of("table.version_subscribe").map((message) => message.query.search);
		expect([sent(), ids(query, 0, 2), net.mostUnanswered()]).toEqual([[undefined, "n", "n001"], [rowId(1), "-"], 1]);
		net.pause("up");
		query.update(search("("));
		await pass();
		query.update(search("n002"));
		server.refuse = "table.version_subscribe";
		net.resume();
		await pass();
		expect([sent().slice(-2), ids(query, 0, 2)]).toEqual([["(", "n002"], [rowId(2), "-"]]);
		expect(states.filter(({ status }) => status === "error")).toEqual([]);
	});
});

describe("changes of others", () => {
	const add = (server: FakeTable, id: string) =>
		server.others([{ op: "rows.insert", rows: [{ rowId: id, cells: { [NAME]: id } }], place: "start" }]);

	it("come in by themselves at most every half second, with the rows in view", async () => {
		const { table, server } = await setup(50);
		const query = await opened(table);
		query.keepInView([rowId(0)]);
		const states = follow(query.state);
		add(server, "row_x1");
		await pass(1);
		expect(query.state.get()).toMatchObject({
			total: 51,
			waiting: { count: 0 },
			change: { kept: [{ rows: [{ rowId: rowId(0), index: 1 }] }], windows: [{ from: 1, to: 11 }] },
		});
		expect(ids(query, 1, 11)).not.toContain("-");
		for (let i = 0; i < 10; i++) {
			add(server, `row_y${i}0`);
			await pass(20);
		}
		expect(server.of("table.apply")).toHaveLength(1);
		await pass(400);
		expect(server.of("table.apply")).toHaveLength(2);
		expect(query.state.get().total).toBe(61);
		expect(query.rows.get().at(11)?.id).toBe(rowId(0));
		expect(states.at(-1)?.waiting.count).toBe(0);
	});

	it("wait during a hold, are counted, show deleted rows, and can be applied by hand", async () => {
		const { table, server } = await setup();
		const query = await opened(table);
		const [first, second] = [query.hold(), query.hold()];
		add(server, "row_x1");
		server.others([{ op: "rows.delete", rowIds: [rowId(2)] }]);
		await pass(2_000);
		expect(query.state.get()).toMatchObject({ total: 20, waiting: { count: 2 } });
		expect(query.rows.get().at(2)).toMatchObject({ id: rowId(2), deleted: true });
		await Promise.all([query.apply(), pass()]);
		expect(query.state.get()).toMatchObject({ total: 20, waiting: { count: 0 } });
		expect(ids(query, 0, 4)).toEqual(["row_x1", rowId(0), rowId(1), rowId(3)]);
		add(server, "row_x2");
		await pass(2_000);
		first();
		first();
		await pass(2_000);
		expect(query.state.get().waiting.count).toBe(1);
		second();
		await pass();
		expect(query.state.get()).toMatchObject({ total: 21, waiting: { count: 0 } });
	});

	it("move the window the user scrolled to while they were on the way", async () => {
		const { table, server, net } = await setup(100);
		const query = await opened(table);
		query.keepInView([rowId(0)]);
		net.pause("down");
		add(server, "row_x1");
		await pass();
		net.step(); // table.waiting: the session applies
		await pass();
		query.setWindow(40, 50);
		await pass();
		net.resume();
		await pass();
		expect(query.state.get().change?.windows).toEqual([{ from: 41, to: 51 }]);
		expect(ids(query, 41, 51)[0]).toBe(rowId(40));
		expect(ids(query, 41, 51)).not.toContain("-");
	});

	it("leave a pinned or held row that an own edit moved where it is", async () => {
		const { table } = await setup(10);
		const query = await opened(table, SORTED);
		query.pin(rowId(1));
		table.edit(set(rowId(1), "zzz"));
		await pass();
		expect(query.rows.get().at(1)).toMatchObject({ id: rowId(1), moved: true });
		query.pin(null);
		await pass();
		expect(query.rows.get().at(9)?.id).toBe(rowId(1));
		const release = query.hold();
		table.edit(set(rowId(1), "aaa"));
		await pass();
		expect(query.rows.get().at(9)).toMatchObject({ id: rowId(1), moved: true });
		release();
		await pass();
		expect(query.rows.get().at(0)?.id).toBe(rowId(1));
	});

	it("still move a pinned row by themselves while its owner writes in other cells", async () => {
		const { table, server } = await setup(10);
		const query = await opened(table, SORTED);
		query.pin(rowId(1));
		const release = query.hold();
		server.others(set(rowId(1), "zzz") as never);
		await told();
		const write = async (value: string) => {
			table.edit(set(rowId(1), value, STATUS));
			await pass(100);
		};
		await write("opt_a");
		expect([query.state.get().waiting.count, query.rows.get().at(1)?.id]).toEqual([1, rowId(1)]);
		release();
		// Without a pause, so nothing may wait for one.
		for (let i = 0; i < 7; i++) await write(i % 2 ? "opt_a" : "opt_b");
		expect(query.state.get().waiting.count).toBe(0);
		expect(query.rows.get().at(9)).toMatchObject({ id: rowId(1), cells: { [NAME]: "zzz", [STATUS]: "opt_b" } });
		expect(query.rows.get().at(9)?.moved).toBeUndefined();
	});

	it("do not take a pinned row from the caret once its owner wrote the sorted cell too", async () => {
		const { table, server } = await setup(10);
		const query = await opened(table, SORTED);
		query.pin(rowId(1));
		const release = query.hold();
		server.others(set(rowId(1), "zzz") as never);
		await told();
		table.edit(set(rowId(1), "n005b"));
		await pass();
		release();
		await pass(2_000);
		expect(query.rows.get().at(1)).toMatchObject({ id: rowId(1), moved: true });
		query.pin(null);
		await pass();
		expect(ids(query)).toEqual([0, 2, 3, 4, 5, 1, 6, 7, 8, 9].map(rowId));
	});
});

describe("edits", () => {
	it("show at once in every query and open row, and are confirmed without another change", async () => {
		const { table, net, session, server } = await setup();
		const [a, b] = [await opened(table), await opened(table, SORTED)];
		const open = table.openRow(rowId(1));
		await pass();
		net.pause();
		const edit = table.edit(set(rowId(1), "n001b"));
		for (const query of [a, b]) expect(query.rows.get().at(1)).toMatchObject({ cells: { [NAME]: "n001b" }, unconfirmed: [NAME] });
		expect(open.row.get()).toMatchObject({ cells: { [NAME]: "n001b" }, unconfirmed: [NAME] });
		expect(session.connection.get().unsavedUpdates).toBe(1);
		const values = follow(a.rows);
		net.resume();
		await pass();
		expect(await edit.result).toEqual({ ok: true, changeId: edit.changeId, rows: 1 });
		expect(values.map((rows) => rows.at(1)?.cells[NAME])).toEqual(["n001b"]);
		expect(a.rows.get().at(1)?.unconfirmed).toBeUndefined();
		expect(open.row.get()?.unconfirmed).toBeUndefined();
		expect(session.connection.get().unsavedUpdates).toBe(0);
		expect(server.cell(rowId(1), NAME)).toBe("n001b");
	});

	it("do not flicker when others change the same cell before", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		net.pause("up");
		table.edit(set(rowId(1), "mine"));
		const mine = query.rows.get().at(1);
		const values = follow(query.rows);
		server.others([{ op: "cells.set", rows: [{ rowId: rowId(1), cells: { [NAME]: "theirs", [STATUS]: "opt_a" } }] }]);
		await pass();
		expect(query.rows.get().at(1)?.cells).toEqual({ [NAME]: "mine", [STATUS]: "opt_a" });
		expect(query.rows.get().at(1)).not.toBe(mine); // the other column did change
		net.resume();
		await pass();
		expect(values.map((rows) => rows.at(1)?.cells[NAME])).not.toContain("theirs");
		expect(server.cell(rowId(1), NAME)).toBe("mine");
		server.others([{ op: "cells.set", rows: [{ rowId: rowId(1), cells: { [NAME]: "later" } }] }]);
		await told();
		expect(query.rows.get().at(1)?.cells[NAME]).toBe("later");
	});

	it("insert, move, and delete with splices, and keep the revision when the server agrees", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		const steps: TableOp[][] = [
			insert("row_new", rowId(2)),
			[{ op: "rows.move", rowIds: [rowId(0), rowId(1)], place: { after: rowId(5), before: rowId(6) } }],
			[{ op: "rows.delete", rowIds: [rowId(3), rowId(4), rowId(7)] }],
		];
		for (const ops of steps) {
			net.pause();
			const before = query.state.get();
			table.edit(ops);
			const { revision, change, total } = query.state.get();
			expect(change).toMatchObject({ from: before.revision, to: revision });
			expect(spliceLengths(before.total, change!.spliced!)).toBe(total);
			const optimistic = ids(query).filter((id) => id !== "-");
			net.resume();
			await pass();
			expect(query.state.get().revision).toBe(revision);
			expect(ids(query).slice(0, optimistic.length)).toEqual(optimistic);
			expect(ids(query)).toEqual(server.ids().slice(0, 10));
		}
	});

	it("come back out when they are refused, with the splice reversed", async () => {
		const { table, net, session } = await setup();
		const query = await opened(table);
		const first = query.state.get();
		const before = ids(query);
		net.pause();
		const edit = table.edit(insert("row_bad", rowId(2), "BAD"));
		const cell = table.edit(set(rowId(5), "BAD"));
		expect(query.state.get().change?.spliced).toEqual([{ index: 3, removed: 0, inserted: 1 }]);
		net.resume();
		await pass();
		expect(await edit.result).toMatchObject({
			ok: false,
			error: { code: "invalid_operation" },
			refused: [{ rowId: "row_bad", reason: "invalid" }],
		});
		expect(await cell.result).toMatchObject({ ok: false });
		expect(query.state.get()).toMatchObject({ total: first.total, change: { spliced: [{ index: 3, removed: 1, inserted: 0 }] } });
		expect(ids(query)).toEqual(before);
		expect(names(query)[5]).toBe("n005");
		expect(session.connection.get()).toMatchObject({ unsavedUpdates: 0 });
		expect(table.canUndo.get()).toBe(false);
	});

	it("place several unconfirmed edits on each other while others change the table", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		net.pause("up");
		table.edit(insert("row_n1", rowId(0)));
		table.edit(insert("row_n2", "row_n1"));
		table.edit([{ op: "rows.delete", rowIds: [rowId(1)] }]);
		server.others([{ op: "rows.insert", rows: [{ rowId: "row_o1", cells: { [NAME]: "other" } }], place: "start" }]);
		await pass(1_000);
		expect(ids(query, 0, 4)).toEqual([rowId(0), "row_n1", "row_n2", rowId(2)]);
		net.resume();
		await pass(1_000);
		expect(server.ids().slice(0, 5)).toEqual(["row_o1", rowId(0), "row_n1", "row_n2", rowId(2)]);
		expect(query.state.get()).toMatchObject({ total: server.rows.length, waiting: { count: 0 } });
		expect(ids(query)).toEqual(server.ids().slice(0, 10));
	});

	it("move a card to another group with two splices", async () => {
		const { table, net, server } = await setup();
		const query = table.openQuery(BOARD);
		query.setWindow(0, 5, "=opt_a");
		query.setWindow(0, 5, "=opt_b");
		await pass();
		net.pause();
		table.edit([{ op: "rows.move", rowIds: [rowId(2)], place: { after: rowId(1), before: rowId(3) }, set: { [STATUS]: "opt_b" } }]);
		const { revision, change, groups } = query.state.get();
		expect(change?.spliced).toEqual([
			{ index: 1, removed: 1, inserted: 0, groupKey: "=opt_a" },
			{ index: 1, removed: 0, inserted: 1, groupKey: "=opt_b" },
		]);
		expect(groups?.map((g) => [g.count, g.from])).toEqual([
			[9, 0],
			[11, 9],
			[0, 20],
		]);
		expect(ids(query, 0, 3, "=opt_b")).toEqual([rowId(1), rowId(2), rowId(3)]);
		net.resume();
		await pass();
		expect(query.state.get().revision).toBe(revision);
		expect(ids(query, 0, 5, "=opt_a")).toEqual([0, 4, 6, 8, 10].map(rowId));
		expect(server.cell(rowId(2), STATUS)).toBe("opt_b");
	});

	it("show own columns at once and take them back when refused", async () => {
		const { table, net } = await setup();
		net.pause();
		const seen = follow(table.schema);
		table.edit([{ op: "column.add", column: { id: "col_new", name: "New", type: "number", options: {} } }]);
		expect(table.schema.get()?.columns.map((c) => c.id)).toEqual([NAME, STATUS, "col_new"]);
		net.resume();
		await pass();
		expect(seen).toHaveLength(1);
		net.pause();
		table.edit([{ op: "column.add", column: { id: "col_two", name: "Two", type: "number", options: {} } }, ...set(rowId(0), "BAD")]);
		net.resume();
		await pass();
		expect(table.schema.get()?.columns.map((c) => c.id)).toEqual([NAME, STATUS, "col_new"]);
		expect(seen.map((s) => s!.revision)).toEqual([2, 3, 4]);
	});

	it("made offline survive a reload and are repeated with the same change id", async () => {
		const server = serverWith(20);
		const local = createMemoryLocalStore();
		const one = await join(server, local);
		await opened(one.table);
		await pass(3_000); // the snapshot
		one.net.setOnline(false);
		await pass();
		const edits = [one.table.edit(set(rowId(1), "offline")), one.table.edit(insert("row_off", rowId(1)))];
		expect(one.session.connection.get().unsavedUpdates).toBe(2);
		await pass(10);
		one.session.close();
		await expect(edits[0]!.result).rejects.toMatchObject({ code: "unavailable" });
		// Opened without a connection: the type is known from the snapshot.
		const net = connectTo(server, { local });
		net.setOnline(false);
		const session = net.client.open("doc_table");
		sessions.push(session);
		await pass();
		expect(session.connection.get().unsavedUpdates).toBe(2);
		const query = session.table!.openQuery(ALL);
		query.setWindow(0, 10);
		net.setOnline(true);
		await pass(20);
		expect(server.of("table.edit").map((m) => m.changeId)).toEqual(edits.map((e) => e.changeId));
		expect(ids(query, 0, 3)).toEqual([rowId(0), rowId(1), "row_off"]);
		expect(names(query, 1, 2)).toEqual(["offline"]);
		await session.flush();
		expect((await local.outbox.list()).find((l) => l.address === docAddress("doc_table"))?.entries ?? []).toEqual([]);
	});

	it("still load items an older version stored", async () => {
		const local = createMemoryLocalStore();
		const h = local.outbox.open(docAddress("doc_table"));
		await h.ready;
		await h.put(entryForItem("old:1", { command: { type: "thread.resolve", threadId: "thr_1" } }));
		await h.close();
		const { server, session } = await join(serverWith(2), local);
		expect(server.of("command").map((m) => m.command.type)).toEqual(["thread.resolve"]);
		expect(session.connection.get().unsavedUpdates).toBe(0);
	});

	it("apply once when the connection breaks between the edit and its answer", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		net.pause("down");
		const edit = table.edit(insert("row_new", rowId(0)));
		await pass();
		expect(server.ids()).toContain("row_new");
		net.setOnline(false);
		net.resume();
		await pass();
		const later = table.edit(set("row_new", "changed"));
		const seen = follow(query.rows);
		net.setOnline(true);
		await pass(20);
		expect((await edit.result).ok && (await later.result).ok).toBe(true);
		expect(server.ids().filter((id) => id === "row_new")).toHaveLength(1);
		expect(ids(query, 0, 3)).toEqual([rowId(0), "row_new", rowId(1)]);
		for (const rows of seen) expect(rows.at(1)).toMatchObject({ id: "row_new", cells: { [NAME]: "changed" } });
		const order = server.received.map((m) => m.t).filter((t) => t === "table.edit" || t === "table.subscribe");
		expect(order.slice(-3)).toEqual(["table.edit", "table.edit", "table.subscribe"]);
	});
});

describe("a card changed offline", () => {
	const [A, B, NONE] = ["=opt_a", "=opt_b", ""];
	/** Even rows are in A, odd ones in B. */
	async function board(input: TableQueryInput = BOARD, keys: string[] = [A, B, NONE]) {
		const made = await setup();
		const query = made.table.openQuery(input);
		for (const key of keys) query.setWindow(0, 30, key);
		await pass();
		made.net.setOnline(false);
		await pass();
		const counts = () => query.state.get().groups!.map((group) => group.count);
		const cards = (key: string) => ids(query, 0, 30, key).filter((id) => id !== "-");
		/** Counts must never leave `shown` on the way back, and every card is there once. */
		const back = async (shownCounts = counts()) => {
			const seen: number[][] = [];
			const twice: string[] = [];
			const look = () => {
				seen.push(counts());
				const all = keys.flatMap(cards);
				if (new Set(all).size !== all.length || (keys.length === 3 && all.length !== query.state.get().total)) twice.push(all.join());
			};
			query.state.subscribe(look);
			query.rows.subscribe(look);
			made.net.setOnline(true);
			await pass(1_500);
			expect(seen.filter((now) => now.join() !== shownCounts.join())).toEqual([]);
			expect(twice).toEqual([]);
			expect(query.state.get()).toMatchObject({ status: "ready", waiting: { count: 0 } });
			expect(counts()).toEqual(shownCounts);
		};
		const onServer = (value: string | null) => made.server.rows.filter((row) => (row.cells[STATUS] || null) === value).map((row) => row.id);
		return { ...made, query, counts, cards, back, onServer };
	}
	const status = (i: number, value: string | null): TableOp[] => [{ op: "cells.set", rows: [{ rowId: rowId(i), cells: { [STATUS]: value } }] }];
	const drag = (i: number, after: number, value: string): TableOp[] => [{ op: "rows.move", rowIds: [rowId(i)], place: { after: rowId(after), before: null }, set: { [STATUS]: value } }];

	it("goes to the end of its new group, and to the server's place after the reconnection", async () => {
		const { table, query, counts, cards, back, onServer } = await board();
		const before = query.state.get();
		table.edit(status(2, "opt_b"));
		expect(counts()).toEqual([9, 11, 0]);
		expect(query.state.get()).toMatchObject({
			total: 20,
			change: { from: before.revision, spliced: [{ index: 1, removed: 1, inserted: 0, groupKey: A }, { index: 10, removed: 0, inserted: 1, groupKey: B }] },
		});
		expect(cards(B).at(-1)).toBe(rowId(2));
		expect(query.rows.get().at(10, B)).toMatchObject({ cells: { [STATUS]: "opt_b" }, unconfirmed: [STATUS] });
		await back();
		expect([cards(A), cards(B)]).toEqual([onServer("opt_a"), onServer("opt_b")]);
		expect(cards(B).indexOf(rowId(2))).toBe(1);
	});

	it("goes to the cards without a value, and other cells do not move it", async () => {
		const { table, counts, cards, back } = await board();
		table.edit(status(2, null));
		table.edit(set(rowId(4), "renamed"));
		table.edit(status(6, "opt_a"));
		expect([counts(), cards(NONE)]).toEqual([[9, 10, 1], [rowId(2)]]);
		expect(cards(A)).toEqual([0, 4, 6, 8, 10, 12, 14, 16, 18].map(rowId));
		await back();
	});

	it("follows several changes, and is where it was when it comes back", async () => {
		const { table, counts, cards, back } = await board();
		const before = cards(A);
		table.edit(status(2, "opt_b"));
		table.edit(status(2, null));
		expect([counts(), cards(NONE)]).toEqual([[9, 10, 1], [rowId(2)]]);
		table.edit(status(2, "opt_a"));
		expect([counts(), cards(A)]).toEqual([[10, 10, 0], before]);
		await back();
		expect(cards(A)).toEqual(before);
	});

	it("is taken back by an undo, and done again by a redo", async () => {
		const { table, counts, cards, back } = await board();
		const before = cards(A);
		table.edit(status(2, "opt_b"));
		void table.undo();
		expect([counts(), cards(A)]).toEqual([[10, 10, 0], before]);
		void table.redo();
		expect([counts(), cards(B).at(-1)]).toEqual([[9, 11, 0], rowId(2)]);
		await back();
	});

	it("is taken back by an undo also when the edit was sent before the line broke", async () => {
		const { table, net, counts, cards, back } = await board();
		net.setOnline(true);
		await pass(20);
		const before = cards(A);
		net.pause("up");
		table.edit(status(2, "opt_b"));
		await pass();
		expect(counts()).toEqual([10, 10, 0]);
		net.setOnline(false);
		net.resume();
		await pass();
		expect(counts()).toEqual([9, 11, 0]);
		void table.undo();
		expect([counts(), cards(A)]).toEqual([[10, 10, 0], before]);
		await back();
		expect(cards(A)).toEqual(before);
	});

	it("can be dragged afterwards, and changed after a drag", async () => {
		const { table, counts, cards, back, onServer } = await board();
		table.edit(status(2, "opt_b"));
		table.edit(drag(2, 3, "opt_b"));
		expect([counts(), cards(B).slice(0, 4)]).toEqual([[9, 11, 0], [1, 3, 2, 5].map(rowId)]);
		table.edit(drag(4, 1, "opt_b"));
		table.edit(status(4, null));
		expect([counts(), cards(NONE), cards(B).slice(0, 4)]).toEqual([[8, 11, 1], [rowId(4)], [1, 3, 2, 5].map(rowId)]);
		table.edit([...drag(6, 1, "opt_b"), ...set(rowId(6), "both")]);
		expect([counts(), cards(B).slice(0, 3)]).toEqual([[7, 12, 1], [1, 6, 3].map(rowId)]);
		await back();
		expect(cards(B)).toEqual(onServer("opt_b"));
	});

	it("stays while it is pinned or the query is held, and goes when that ends", async () => {
		const { table, query, counts, cards, back } = await board();
		query.pin(rowId(2));
		table.edit(status(2, "opt_b"));
		table.edit(status(4, "opt_b"));
		expect([counts(), cards(A)[1], cards(B).at(-1)]).toEqual([[9, 11, 0], rowId(2), rowId(4)]);
		// One that is there already does not go back.
		query.pin(rowId(4));
		await pass();
		expect([counts(), cards(B).slice(-2).sort()]).toEqual([[8, 12, 0], [rowId(2), rowId(4)]]);
		const release = query.hold();
		table.edit(status(6, "opt_b"));
		await pass();
		expect([counts(), cards(A)[1]]).toEqual([[8, 12, 0], rowId(6)]);
		release();
		await pass();
		expect(counts()).toEqual([7, 13, 0]);
		query.pin(null);
		await pass();
		await back();
	});

	it("is counted in a group whose cards are not loaded, and can leave it again", async () => {
		const { table, query, counts, cards, back } = await board(BOARD, [A]);
		table.edit(status(2, "opt_b"));
		expect([counts(), query.rows.get().byId(rowId(2))]).toEqual([[9, 11, 0], undefined]);
		table.edit([{ op: "rows.move", rowIds: [rowId(4)], place: { after: null, before: null }, set: { [STATUS]: "opt_b" } }]);
		table.edit(status(4, "opt_a"));
		expect([counts(), cards(A).at(-1)]).toEqual([[9, 11, 0], rowId(4)]);
		table.edit([{ op: "rows.delete", rowIds: [rowId(2)] }]);
		expect(counts()).toEqual([9, 10, 0]);
		await back();
	});

	it("stays when its group is not there, or it is not loaded", async () => {
		const { table, query, counts, cards } = await board({ definition: { group: { columnId: STATUS } } }, [A, B]);
		query.setWindow(0, 3, A);
		const before = cards(A);
		table.edit(status(2, null));
		expect([counts(), cards(A)]).toEqual([[10, 10], before]);
		const far = await setup(100);
		const other = far.table.openQuery(BOARD);
		other.setWindow(0, 5, A);
		await pass();
		far.net.setOnline(false);
		await pass();
		far.table.edit(status(40, "opt_b"));
		expect(other.state.get().groups!.map((group) => group.count)).toEqual([50, 50, 0]);
	});

	it("goes to its place in a sorted group after the reconnection, also when others moved cards meanwhile", async () => {
		const { table, server, counts, cards, back } = await board({ definition: { ...(BOARD as { definition: object }).definition, sorts: [{ columnId: NAME, direction: "asc" }] } });
		table.edit(status(2, "opt_b"));
		expect(cards(B).at(-1)).toBe(rowId(2));
		server.others(status(5, "opt_a") as never);
		expect(counts()).toEqual([9, 11, 0]);
		await pass();
		// The others' card is in the counts with the answer, so these are new ones.
		await expect(back()).rejects.toThrow();
		expect(counts()).toEqual([10, 10, 0]);
		expect(cards(B).slice(0, 3)).toEqual([1, 2, 3].map(rowId));
		expect(cards(A).slice(0, 4)).toEqual([0, 4, 5, 6].map(rowId));
	});

	it.each(["changed", "dragged"])("leaves no gap in a long group after the reconnection when its first cards were %s", async (how) => {
		for (const from of [0, 10]) {
			const { table, net } = await setup(100);
			const query = table.openQuery(BOARD);
			query.setWindow(from, from + 10, A);
			await pass();
			net.setOnline(false);
			await pass();
			for (let i = from; i < from + 3; i++) table.edit(how === "changed" ? status(2 * i, "opt_b") : [{ op: "rows.move", rowIds: [rowId(2 * i)], place: { after: null, before: null }, set: { [STATUS]: "opt_b" } }]);
			const visible = ids(query, from, from + 7, A);
			expect(visible).toEqual(Array.from({ length: 7 }, (_, i) => rowId(2 * (from + 3 + i))));
			const seen: string[] = [];
			query.rows.subscribe(() => seen.push(ids(query, from, from + 7, A).join()));
			net.setOnline(true);
			await pass(1_500);
			expect(new Set(seen)).toEqual(new Set([visible.join()]));
			expect(ids(query, from, from + 10, A)).not.toContain("-");
		}
	});

	it("goes back once when the change is refused", async () => {
		const { table, net, counts, cards } = await board();
		const before = cards(A);
		const edit = table.edit([...status(2, "opt_b"), ...set(rowId(3), "BAD")]);
		expect(counts()).toEqual([9, 11, 0]);
		net.setOnline(true);
		await pass(20);
		expect((await edit.result).ok).toBe(false);
		expect([counts(), cards(A)]).toEqual([[10, 10, 0], before]);
	});

	it("does not move twice when it is changed while the subscription is on its way", async () => {
		const { table, net, counts, cards, onServer } = await board();
		net.setOnline(true);
		net.pause("down");
		await pass(20);
		while (counts()[0] === 10 && !net.step()) await pass(5);
		table.edit(status(2, "opt_b"));
		expect(counts()).toEqual([9, 11, 0]);
		net.resume();
		await pass(1_500);
		expect([counts(), cards(B)]).toEqual([[9, 11, 0], onServer("opt_b")]);
	});

	it("moves nothing before the server's answer while the query is live", async () => {
		const { table, net, counts } = await board();
		net.setOnline(true);
		await pass(20);
		net.pause();
		table.edit(status(2, "opt_b"));
		expect(counts()).toEqual([10, 10, 0]);
		net.resume();
		await pass();
		expect(counts()).toEqual([9, 11, 0]);
	});
});

describe("own edits at the edge of a window", () => {
	const move = (id: string, after: string | null, before: string | null = null, status?: string): TableOp => ({
		op: "rows.move",
		rowIds: [id],
		place: { after, before },
		...(status && { set: { [STATUS]: status } }),
	});
	const A = "=opt_a";
	const B = "=opt_b";
	/** Rows 10 to 19 of the table, or of both groups. */
	async function atEdge(input: TableQueryInput) {
		const made = await setup(100);
		const query = made.table.openQuery(input);
		const keys = input === BOARD ? [A, B] : [undefined];
		for (const key of keys) query.setWindow(10, 20, key);
		await pass();
		return { ...made, query, keys };
	}
	/** Every message from the server alone, with what the UI sees after it. */
	async function answers(net: FakeClient, look: () => void): Promise<void> {
		do {
			await pass();
			look();
		} while (net.step());
		net.resume();
		await pass();
		look();
	}
	const cases: [string, TableQueryInput, TableOp[]][] = [
		["the first row, further down", ALL, [move(rowId(10), rowId(14))]],
		["the last row, further up", ALL, [move(rowId(19), null, rowId(12))]],
		["the first row, behind the last", ALL, [move(rowId(10), rowId(19))]],
		["the last row, before the first", ALL, [move(rowId(19), null, rowId(10))]],
		["several rows", ALL, [{ op: "rows.move", rowIds: [rowId(10), rowId(11), rowId(19)], place: { after: rowId(15), before: null } }]],
		["the first row of a group, in the group", BOARD, [move(rowId(20), rowId(28))]],
		["the last row of a group, in the group", BOARD, [move(rowId(38), null, rowId(24))]],
		["the first row of a group, to another one", BOARD, [move(rowId(20), rowId(25), rowId(27), "opt_b")]],
		["the last row of a group, to another one", BOARD, [move(rowId(38), rowId(21), rowId(23), "opt_b")]],
		["deleted rows", ALL, [{ op: "rows.delete", rowIds: [rowId(10), rowId(19)] }]],
		["deleted rows of a group", BOARD, [{ op: "rows.delete", rowIds: [rowId(20), rowId(21)] }]],
		["a new row behind the last", ALL, insert("row_new", rowId(19))],
		["a new row before the first", ALL, insert("row_new", null, "new", rowId(10))],
	];
	/** What a UI does when the number of rows changed, or when it scrolls; the last one leaves all rows behind. */
	const windows = [
		[10, 21],
		[10, 19],
		[11, 21],
		[9, 19],
		[14, 24],
		[30, 40],
	] as const;

	it.each(cases)("stay until the server confirms them, whatever the window does: %s", async (_name, input, ops) => {
		for (const [from, to] of windows) {
			const { net, table, query, keys, server } = await atEdge(input);
			const revisions = follow(query.state);
			net.pause("down");
			const edit = table.edit(ops);
			const { revision, total, groups } = query.state.get();
			expect(revisions).toHaveLength(1);
			for (const key of keys) query.setWindow(from, to, key);
			await answers(net, () => {
				expect(query.state.get()).toMatchObject({ revision, total });
				expect(query.state.get().groups?.map((g) => g.count)).toEqual(groups?.map((g) => g.count));
			});
			expect((await edit.result).ok).toBe(true);
			for (const key of keys) {
				const all = server.rows.filter((row) => !key || `=${row.cells[STATUS]}` === key).map((row) => row.id);
				expect(ids(query, from, to, key)).toEqual(all.slice(from, to));
			}
			const asked = server.of("table.window").length;
			await pass(2_000);
			expect(server.of("table.window")).toHaveLength(asked);
			expect(asked).toBeLessThan(5);
			// Nothing outside of the window is left behind.
			query.setWindow(60, 62, keys[0]);
			await pass();
			expect(query.rows.get().byId(rowId(10))).toBeUndefined();
			expect(query.rows.get().at(from, keys[0])).toBeUndefined();
		}
	});

	it.each(cases)("go back once when they are refused: %s", async (_name, input, ops) => {
		const { net, table, query, keys, server } = await atEdge(input);
		const before = keys.map((key) => ids(query, 10, 20, key));
		const revisions = new Set<string>();
		query.state.subscribe(() => revisions.add(query.state.get().revision));
		net.pause("down");
		const edit = table.edit([...ops, ...set(rowId(15), "BAD")]);
		for (const key of keys) query.setWindow(10, 21, key);
		await pass();
		// The server does not follow a row that is kept for the edit alone.
		server.others([{ op: "cells.set", rows: [{ rowId: rowId(input === BOARD ? 20 : 10), cells: { [NAME]: "theirs" } }] }]);
		await told();
		expect(revisions.size).toBe(1);
		net.resume();
		await pass();
		expect((await edit.result).ok).toBe(false);
		await told();
		expect(revisions.size).toBe(2);
		expect(keys.map((key) => ids(query, 10, 20, key))).toEqual(before);
		expect(names(query, 10, 11, keys[0])).toEqual(["theirs"]);
		const asked = server.of("table.window").length;
		await pass(2_000);
		expect(server.of("table.window")).toHaveLength(asked);
	});

	it("stay when several of them follow each other in and out of the window", async () => {
		const { net, table, query, server } = await atEdge(ALL);
		const steps: TableOp[][] = [
			[move(rowId(10), rowId(19), null, "opt_b")],
			insert("row_new", rowId(10)),
			[move(rowId(10), rowId(12))],
			[move("row_new", rowId(10))],
			[{ op: "rows.delete", rowIds: [rowId(11)] }],
			[move(rowId(19), null, rowId(12))],
		];
		net.pause("down");
		const revisions = follow(query.state);
		steps.forEach((ops, i) => {
			table.edit(ops);
			query.setWindow(10, 19 - (i % 2));
		});
		const { revision } = query.state.get();
		const shownRows = () => Array.from({ length: 8 }, (_, i) => query.rows.get().at(10 + i)).map((row) => [row?.id, row?.cells]);
		const expected = shownRows().slice(0, 6);
		expect(expected.slice(0, 4).map((row) => row[0])).toEqual([rowId(19), rowId(12), rowId(10), "row_new"]);
		expect(expected[2]).toEqual([rowId(10), { [NAME]: "n010", [STATUS]: "opt_b" }]);
		expect(revisions).toHaveLength(steps.length);
		await answers(net, () => {
			expect(query.state.get().revision).toBe(revision);
			expect(shownRows().slice(0, 6)).toEqual(expected);
		});
		expect(ids(query, 10, 18)).toEqual(server.ids().slice(10, 18));
	});

	it("and their undo stay too", async () => {
		for (const ops of [cases[0]![2], cases[1]![2], cases[9]![2]]) {
			const { net, table, query, server } = await atEdge(ALL);
			const before = ids(query, 10, 20);
			net.pause("down");
			table.edit(ops);
			query.setWindow(10, 21);
			await pass();
			void table.undo();
			query.setWindow(10, 20);
			const { revision } = query.state.get();
			await answers(net, () => {
				expect(query.state.get().revision).toBe(revision);
				expect(ids(query, 10, 20)).toEqual(before);
			});
			expect(server.ids().slice(10, 20)).toEqual(before);
		}
	});

	it("stay while others change values and rows", async () => {
		const { net, table, query, server } = await atEdge(ALL);
		net.pause("up");
		table.edit([move(rowId(10), rowId(14))]);
		query.setWindow(10, 19);
		const { revision } = query.state.get();
		server.others([...set(rowId(10), "theirs"), { op: "rows.insert", rows: [{ rowId: "row_o1", cells: {} }], place: "start" }] as never);
		await told();
		expect(query.state.get()).toMatchObject({ revision, waiting: { count: 1 } });
		expect(query.rows.get().at(14)).toMatchObject({ id: rowId(10), cells: { [NAME]: "theirs" } });
		net.resume();
		await pass(1_000);
		expect(query.state.get()).toMatchObject({ total: 101, waiting: { count: 0 } });
		const { from, to } = query.state.get().change!.windows![0]!;
		expect(ids(query, from, to)).toEqual(server.ids().slice(from, to));
	});
});

describe("ranges", () => {
	const range = (query: TableQuery, from: number, to: number) => ({
		queryId: query.id,
		revision: query.state.get().revision,
		from,
		to,
		columnIds: [NAME],
	});

	it("wait for earlier edits, and later edits wait for them", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		net.pause();
		table.edit(insert("row_new", rowId(0)));
		const read = table.readRange(range(query, 0, 3));
		const clear = table.edit([{ op: "range.clear", range: range(query, 1, 3) }]);
		expect(names(query, 0, 4)).toEqual(["n000", "", "", "n002"]);
		const last = table.edit(insert("row_end", rowId(0)));
		net.resume();
		await pass();
		expect((await read).map((r) => [r.rowId, r.values])).toEqual([
			[rowId(0), ["n000"]],
			["row_new", ["row_new"]],
			[rowId(1), ["n001"]],
		]);
		expect(await clear.result).toMatchObject({ ok: true, rows: 2 });
		expect((await last.result).ok).toBe(true);
		expect(server.received.map((m) => m.t).filter((t) => t === "table.edit" || t === "table.read")).toEqual([
			"table.edit",
			"table.read",
			"table.edit",
			"table.edit",
		]);
		expect(ids(query, 0, 4)).toEqual([rowId(0), "row_end", "row_new", rowId(1)]);
	});

	it("delete rows at once, and undo brings them back", async () => {
		const { table, net } = await setup(30);
		const query = await opened(table);
		net.pause();
		const { columnIds: _columnIds, ...rows } = range(query, 2, 25);
		table.edit([{ op: "range.delete_rows", range: rows }]);
		expect(query.state.get()).toMatchObject({ total: 7, change: { spliced: [{ index: 2, removed: 23, inserted: 0 }] } });
		net.resume();
		await pass();
		expect(ids(query, 0, 7)).toEqual([0, 1, 25, 26, 27, 28, 29].map(rowId));
		void table.undo();
		await pass();
		expect(ids(query)).toEqual(Array.from({ length: 10 }, (_, i) => rowId(i)));
	});

	it("survive that the server cuts the splices of earlier edits differently, or sends none", async () => {
		const { table, net, server } = await setup(30);
		const query = await opened(table);
		server.style = "rows";
		net.pause();
		table.edit([{ op: "rows.delete", rowIds: [rowId(1), rowId(2), rowId(5)] }]);
		const { revision } = query.state.get();
		const clear = table.edit([{ op: "range.clear", range: range(query, 0, 1) }]);
		net.resume();
		await pass();
		expect((await clear.result).ok).toBe(true);
		expect(query.state.get().revision).toBe(revision);
		server.style = "whole";
		const states = follow(query.state);
		const { columnIds: _columnIds, ...rows } = range(query, 2, 12);
		net.pause("down");
		table.edit([{ op: "range.delete_rows", range: rows }]);
		await pass();
		while (net.step()) expect(query.state.get().total).toBe(17);
		expect(new Set(states.map((state) => state.total))).toEqual(new Set([17]));
	});

	it("are refused offline, with an old revision, and when an earlier edit was refused", async () => {
		const { table, net } = await setup();
		const query = await opened(table);
		const old = range(query, 0, 2);
		net.pause();
		table.edit(insert("row_bad", rowId(0), "BAD"));
		expect(isStaleRevision(await table.readRange(old).catch((e: unknown) => e))).toBe(true);
		const clear = table.edit([{ op: "range.clear", range: range(query, 0, 2) }]);
		const read = table.readRange(range(query, 0, 2)).catch((e: unknown) => e);
		net.resume();
		await pass();
		const result = await clear.result;
		expect(!result.ok && isStaleRevision(result.error)).toBe(true);
		expect(isStaleRevision(await read)).toBe(true);
		expect(names(query, 0, 2)).toEqual(["n000", "n001"]);
		net.setOnline(false);
		await pass();
		expect(await table.edit([{ op: "range.clear", range: range(query, 0, 2) }]).result).toMatchObject({
			ok: false,
			error: { code: "unavailable" },
		});
		expect(await codeOf(table.readRange(range(query, 0, 2)))).toBe("unavailable");
	});

	it("refused by the server name the revision of this session", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		query.keepInView([rowId(0)]);
		net.pause("down");
		server.others([{ op: "rows.insert", rows: [{ rowId: "row_o1", cells: {} }], place: "start" }]);
		await pass();
		net.step(); // table.waiting: table.apply goes out, and its answer is held back
		await pass();
		const clear = table.edit([{ op: "range.clear", range: range(query, 0, 2) }]);
		await pass();
		net.resume();
		await pass();
		const result = await clear.result;
		expect(result).toMatchObject({ ok: false, error: { details: { revision: query.state.get().revision } } });
		expect(server.cell(rowId(0), NAME)).toBe("n000");
	});

	it("keep the changes of others back while they wait", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		net.pause("up");
		table.edit(set(rowId(5), "x"));
		const read = table.readRange(range(query, 0, 2));
		server.others([{ op: "rows.insert", rows: [{ rowId: "row_o1", cells: {} }], place: "start" }]);
		await pass(1_000);
		expect(query.state.get().waiting.count).toBe(1);
		net.resume();
		await pass(1_000);
		expect((await read).map((r) => r.rowId)).toEqual([rowId(0), rowId(1)]);
		expect(ids(query, 0, 1)).toEqual(["row_o1"]);
	});
});

describe("undo", () => {
	it("undoes and redoes confirmed edits one by one, and names cells changed since", async () => {
		const { table, server } = await setup();
		const query = await opened(table);
		table.edit(set(rowId(1), "one"));
		table.edit(insert("row_new", rowId(1)));
		await pass();
		const undone = table.undo();
		await pass();
		expect(await undone).toMatchObject({ undone: 1, refused: [] });
		expect(query.state.get().change?.spliced).toEqual([{ index: 2, removed: 1, inserted: 0 }]);
		void table.undo();
		await pass();
		expect(names(query, 0, 3)).toEqual(["n000", "n001", "n002"]);
		expect([table.canUndo.get(), table.canRedo.get()]).toEqual([false, true]);
		void table.redo();
		void table.redo();
		await pass();
		expect(names(query, 0, 3)).toEqual(["n000", "one", "row_new"]);
		expect([table.canUndo.get(), table.canRedo.get()]).toEqual([true, false]);
		void table.undo();
		await pass();
		server.others([{ op: "cells.set", rows: [{ rowId: rowId(1), cells: { [NAME]: "other" } }] }]);
		const partly = table.undo();
		await pass();
		expect(await partly).toMatchObject({ undone: 0, refused: [{ rowId: rowId(1), columnId: NAME, current: "other" }] });
	});

	it("offline drops both when the edit was never sent, and can do it again", async () => {
		const { table, net, server, session } = await setup();
		const query = await opened(table);
		table.edit(set(rowId(0), "sent"));
		await pass();
		net.setOnline(false);
		await pass();
		expect(table.canUndo.get()).toBe(false);
		expect(await codeOf(table.undo())).toBe("unavailable");
		const edit = table.edit(insert("row_new", rowId(0)));
		expect(table.canUndo.get()).toBe(true);
		expect(await table.undo()).toMatchObject({ undone: 1, refused: [] });
		expect(await edit.result).toEqual({ ok: true, changeId: edit.changeId, rows: 0 });
		expect(session.connection.get().unsavedUpdates).toBe(0);
		expect(ids(query, 0, 2)).toEqual([rowId(0), rowId(1)]);
		expect([table.canUndo.get(), table.canRedo.get()]).toEqual([false, true]);
		void table.redo();
		expect(ids(query, 0, 2)).toEqual([rowId(0), "row_new"]);
		net.setOnline(true);
		await pass(20);
		expect(server.of("table.reverse")).toEqual([]);
		expect(server.ids().slice(0, 2)).toEqual([rowId(0), "row_new"]);
	});

	it("of a sent, unconfirmed edit shows at once and never shows the edit again", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		const moves: TableOp[][] = [
			set(rowId(1), "mine"),
			insert("row_new", rowId(0)),
			[{ op: "rows.delete", rowIds: [rowId(1), rowId(2)] }],
			[{ op: "rows.move", rowIds: [rowId(4)], place: "start" }],
		];
		for (const ops of moves) {
			const [order, cells] = [ids(query, 0, 8), names(query, 0, 8)];
			net.pause("down");
			table.edit(ops);
			await pass();
			const undone = table.undo();
			await pass();
			expect(ids(query, 0, 8)).toEqual(order);
			const { revision } = query.state.get();
			const typed = table.edit(set(rowId(7), `typed ${moves.indexOf(ops)}`));
			await pass();
			while (net.step()) {
				expect(ids(query, 0, 7)).toEqual(order.slice(0, 7));
				expect(names(query, 0, 7)).toEqual(cells.slice(0, 7));
				expect(names(query, 7, 8)).toEqual([`typed ${moves.indexOf(ops)}`]);
			}
			expect(query.state.get().revision).toBe(revision);
			net.resume();
			await pass();
			expect(await undone).toMatchObject({ refused: [] });
			expect((await typed.result).ok).toBe(true);
			expect(server.ids().slice(0, 8)).toEqual(order);
			// Leaves the edit before it as the next step.
			void table.undo();
			await pass();
		}
	});

	it("of an edit whose answer was lost goes behind it, and a redo offline drops the undo", async () => {
		const { table, net, server } = await setup();
		const query = await opened(table);
		net.pause("up");
		const edit = table.edit(set(rowId(1), "mine"));
		await pass();
		net.setOnline(false);
		net.resume();
		await pass();
		const first = table.undo();
		expect(names(query, 1, 2)).toEqual(["n001"]);
		await table.redo();
		expect(await first).toMatchObject({ undone: 0 });
		expect(names(query, 1, 2)).toEqual(["mine"]);
		const second = table.undo();
		net.setOnline(true);
		await pass(20);
		expect((await edit.result).ok).toBe(true);
		expect(await second).toMatchObject({ undone: 1 });
		expect(server.of("table.reverse").map((m) => m.target)).toEqual([edit.changeId]);
		expect(server.cell(rowId(1), NAME)).toBe("n001");
	});

	it("is cleared by a new edit, and refused when there is nothing", async () => {
		const { table } = await setup();
		expect(await codeOf(table.undo())).toBe("invalid_request");
		table.edit(set(rowId(1), "a"));
		await pass();
		void table.undo();
		await pass();
		expect(table.canRedo.get()).toBe(true);
		table.edit(set(rowId(1), "b"));
		expect(table.canRedo.get()).toBe(false);
	});
});

describe("rows, columns, and anchors", () => {
	it("follows an open row outside of every query, over a reconnection and its deletion", async () => {
		const { table, net, server } = await setup(50);
		const [open, again] = [table.openRow(rowId(40)), table.openRow(rowId(40))];
		expect(open.row.get()).toBeUndefined();
		await pass();
		const loaded = open.row.get();
		expect(loaded).toMatchObject({ id: rowId(40), cells: { [NAME]: "n040" } });
		expect(server.of("table.open_rows")).toHaveLength(1);
		net.setOnline(false);
		await pass();
		table.edit(set(rowId(40), "offline"));
		expect(open.row.get()?.cells[NAME]).toBe("offline");
		const seen = follow(open.row);
		net.setOnline(true);
		await pass(20);
		expect(seen.map((row) => row?.cells[NAME])).toEqual(["offline"]);
		server.others([{ op: "rows.delete", rowIds: [rowId(40)] }]);
		await told();
		expect(again.row.get()).toBeNull();
		open.close();
		open.close();
		await pass();
		expect(server.of("table.open_rows")).toHaveLength(2);
		again.close();
		await pass();
		expect(server.of("table.open_rows").at(-1)?.rowIds).toEqual([]);
	});

	it("gives an open row at once when it is closed and opened again in the same turn, and goes on following it", async () => {
		const { table, server } = await setup(50);
		const first = table.openRow(rowId(40));
		await pass();
		first.close();
		const second = table.openRow(rowId(40));
		expect(second.row.get()).toMatchObject({ cells: { [NAME]: "n040" } });
		await pass();
		expect(second.row.get()).toMatchObject({ cells: { [NAME]: "n040" } });
		// The handle that was closed does not close the other one.
		first.close();
		server.others([{ op: "cells.set", rows: [{ rowId: rowId(40), cells: { [NAME]: "later" } }] }]);
		await told();
		expect(second.row.get()?.cells[NAME]).toBe("later");
		// Two handles, as two parts of a page that mount again.
		const third = table.openRow(rowId(40));
		second.close();
		third.close();
		const [fourth, fifth] = [table.openRow(rowId(40)), table.openRow(rowId(40))];
		fourth.close();
		await pass();
		server.others([{ op: "rows.delete", rowIds: [rowId(40)] }]);
		await told();
		expect(fifth.row.get()).toBeNull();
		fifth.close();
		const sixth = table.openRow(rowId(40));
		await pass();
		expect(sixth.row.get()).toBeNull();
		sixth.close();
		await pass();
		expect(server.of("table.open_rows").at(-1)?.rowIds).toEqual([]);
	});

	it("gives an open row that is closed and opened again while its answer, or the connection, is on the way", async () => {
		const { table, server, net } = await setup(50);
		net.pause("down");
		const first = table.openRow(rowId(40));
		await pass();
		first.close();
		const second = table.openRow(rowId(40));
		await pass();
		second.close();
		await pass();
		const third = table.openRow(rowId(40));
		server.others([{ op: "cells.set", rows: [{ rowId: rowId(40), cells: { [NAME]: "later" } }] }]);
		await told();
		net.resume();
		await pass();
		expect(third.row.get()?.cells[NAME]).toBe("later");
		// The line is cut after the row was closed, before the server heard of it.
		third.close();
		net.setOnline(false);
		await pass();
		const fourth = table.openRow(rowId(40));
		fourth.close();
		const fifth = table.openRow(rowId(40));
		server.others([{ op: "rows.delete", rowIds: [rowId(40)] }]);
		net.setOnline(true);
		await pass(20);
		expect(fifth.row.get()).toBeNull();
		fifth.close();
		const sixth = table.openRow(rowId(41));
		await pass();
		expect(sixth.row.get()?.cells[NAME]).toBe("n041");
		expect(server.of("table.open_rows").at(-1)?.rowIds).toEqual([rowId(41)]);
	});

	it("makes room for another row in the turn a row is closed", async () => {
		const { table } = await setup(50);
		const open = Array.from({ length: TABLE_LIMITS.openRows }, (_, i) => table.openRow(rowId(i)));
		await pass();
		expect(() => table.openRow(rowId(40))).toThrow(DocumentError);
		open[0]!.close();
		const next = table.openRow(rowId(40));
		// Its place is taken.
		expect(() => table.openRow(rowId(0))).toThrow(DocumentError);
		await pass();
		expect(next.row.get()?.cells[NAME]).toBe("n040");
	});

	it("loads a query that is closed and opened again in the same turn", async () => {
		const { table } = await setup();
		const first = await opened(table);
		first.close();
		const second = table.openQuery(ALL);
		second.setWindow(0, 10);
		await pass();
		expect(second.state.get()).toMatchObject({ status: "ready", total: 20 });
		expect(ids(second, 0, 1)).toEqual([rowId(0)]);
	});

	it("previews a column change and inspects an export", async () => {
		const { table } = await setup();
		const preview = table.previewColumnChange(NAME, { type: "number", options: {} });
		await pass();
		expect(await preview).toMatchObject({ token: expect.stringMatching(/./) });
		// The real server cannot count an export yet.
		if (!IS_FAKE) return;
		const info = table.inspectCsvExport({});
		await pass();
		expect(await info).toEqual({ rows: 20, formulaCells: 0 });
	});

	it("resolves columns and loaded rows at once, asks once for others, and keeps the object", async () => {
		const { table, session, server } = await setup(50);
		await opened(table);
		const anchors = session.anchors!;
		let fired = 0;
		anchors.subscribe(() => fired++);
		expect(anchors.resolve(columnAnchor(STATUS, shown))).toMatchObject({ state: "attached", label: "Status" });
		expect(anchors.resolve(columnAnchor("col_none", shown))).toEqual({ state: "detached" });
		const cell = cellAnchor(rowId(1), STATUS, shown);
		const answer = anchors.resolve(cell);
		expect(answer).toMatchObject({ state: "attached", label: "n001 · Status", excerpt: "Done", address: `row:${rowId(1)}/${STATUS}` });
		expect(anchors.resolve({ ...cell })).toBe(answer);
		const far = rowAnchor(rowId(40), shown);
		expect([anchors.resolve(far), anchors.resolve(far)]).toEqual([undefined, undefined]);
		await pass();
		expect(server.of("table.anchors")).toEqual([{ t: "table.anchors", addresses: [`row:${rowId(40)}`] }]);
		expect(fired).toBe(1);
		expect(anchors.resolve(far)).toMatchObject({ state: "attached", order: 40 });
		server.others([{ op: "cells.set", rows: [{ rowId: rowId(3), cells: { [NAME]: "elsewhere" } }] }]);
		await told();
		expect([fired, anchors.resolve(cell) === answer]).toEqual([1, true]);
		server.others([{ op: "rows.delete", rowIds: [rowId(40)] }]);
		await told();
		expect(anchors.resolve(far)).toEqual({ state: "detached" });
		table.edit([{ op: "rows.delete", rowIds: [rowId(1)] }]);
		expect(anchors.resolve(cell)).toEqual({ state: "detached" });
	});

	it("writes excerpts as the owner reads them, until the server's answer is there", async () => {
		const { table, session } = await setup();
		table.edit([
			{ op: "column.add", column: { id: "col_rate", name: "Rate", type: "number", options: { format: "percent" } } },
			{ op: "cells.set", rows: [{ rowId: rowId(1), cells: { col_rate: 0.12 } }] },
		]);
		await opened(table);
		const anchors = session.anchors!;
		const cell = cellAnchor(rowId(1), "col_rate", shown);
		expect(anchors.resolve(cell)).toMatchObject({ excerpt: "0.12" });
		let fired = 0;
		anchors.subscribe(() => fired++);
		anchors.formatWith!((column, value) => (column.type === "number" ? `${Number(value) * 100}%` : `here ${value}`));
		expect(fired).toBe(1);
		expect(anchors.resolve(cell)).toMatchObject({ excerpt: "12%", label: "here n001 · Rate" });
		expect(anchors.resolve(cellAnchor(rowId(2), "col_rate", shown))).toMatchObject({ excerpt: "" });
		// Not loaded: the server answers, and its answer stays when the row is loaded.
		const far = rowAnchor(rowId(15), shown);
		anchors.resolve(far);
		await pass();
		await opened(table, ALL, 20);
		expect(anchors.resolve(far)).toMatchObject({ label: IS_FAKE ? "from server" : "n015" });
	});
});

describe("old versions", () => {
	async function withVersion(count = 50) {
		const made = await setup(count);
		made.server.recordVersion("ver_1");
		made.server.others([{ op: "rows.delete", rowIds: [rowId(0)] }]);
		const opening = made.session.openVersion("ver_1");
		await pass();
		const old = await opening;
		sessions.push(old);
		return { ...made, old };
	}

	it("have their own schema and rows, beside the present ones", async () => {
		const { table, old, server } = await withVersion();
		table.edit([{ op: "column.add", column: { id: "col_new", name: "New", type: "number", options: {} } }]);
		const [now, then] = [await opened(table), await opened(old.table!)];
		expect(old.readOnly).toBe(true);
		expect(old.table!.schema.get()?.columns).toHaveLength(2);
		expect(table.schema.get()?.columns).toHaveLength(3);
		expect([now.id === then.id, ids(now, 0, 1), ids(then, 0, 1)]).toEqual([false, [rowId(1)], [rowId(0)]]);
		then.setWindow(20, 30);
		await pass();
		expect(ids(then, 20, 21)).toEqual([rowId(20)]);
		expect(await then.indexOf(rowId(40))).toEqual({ rowId: rowId(40), index: 40 });
		const range = { queryId: then.id, revision: then.state.get().revision, from: 0, to: 1, columnIds: [NAME] };
		const read = old.table!.readRange(range);
		await pass();
		expect(await read).toEqual([{ rowId: rowId(0), values: ["n000"] }]);
		server.others([{ op: "cells.set", rows: [{ rowId: rowId(20), cells: { [NAME]: "later" } }] }]);
		await pass(1_000);
		expect(names(then, 20, 21)).toEqual(["n020"]);
	});

	it("are asked for again after a reconnection and after table.lost", async () => {
		const { old, net, server } = await withVersion();
		const query = await opened(old.table!);
		net.setOnline(false);
		await pass();
		expect(old.connection.get().state).toBe("reconnecting");
		query.setWindow(20, 30);
		expect(ids(query, 0, 1)).toEqual([rowId(0)]);
		net.setOnline(true);
		await pass(20);
		expect(old.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
		expect(server.of("table.version_subscribe")).toHaveLength(2);
		expect(server.of("table.version_subscribe").at(-1)).toMatchObject({ versionId: "ver_1", q: query.id });
		expect(ids(query, 20, 21)).toEqual([rowId(20)]);
		server.forgetQueries();
		query.setWindow(30, 40);
		await pass();
		expect(ids(query, 30, 31)).toEqual([rowId(30)]);
		expect(server.of("table.subscribe")).toEqual([]);
	});

	it("refuse every change, and say when a version is gone or cannot be reached", async () => {
		const { old, session, net, server } = await withVersion();
		const table = old.table!;
		for (const call of [() => table.edit(set(rowId(0), "x")), () => table.importCsv({} as never), () => old.createThread(rowAnchor(rowId(0), shown), "x")])
			expect(call).toThrow(/old version/);
		await expect(table.undo()).rejects.toMatchObject({ code: "forbidden" });
		expect(() => table.openRow(rowId(0))).toThrow(DocumentError);
		const missing = codeOf(session.openVersion("ver_none"));
		await pass();
		expect(await missing).toBe("not_found");
		server.versions.delete("ver_1");
		expect((await opened(table)).state.get()).toMatchObject({ status: "error", error: { code: "not_found" } });
		net.setOnline(false);
		await pass();
		expect(await codeOf(session.openVersion("ver_1"))).toBe("unavailable");
	});

	it("end their queries when they or the document are closed", async () => {
		const { old, session, server } = await withVersion();
		await opened(old.table!);
		old.close();
		await pass();
		expect(server.of("table.unsubscribe")).toHaveLength(1);
		const again = session.openVersion("ver_1");
		await pass();
		const second = await again;
		sessions.push(second);
		const query = await opened(second.table!);
		session.close();
		expect(await codeOf(query.apply())).toBe("unavailable");
	});
});

describe("limits of the session", () => {
	it("rejects what is asked after the end", async () => {
		const { table, session } = await setup();
		const query = await opened(table);
		session.close();
		expect(() => table.edit(set(rowId(0), "x"))).toThrow(DocumentError);
		expect(await codeOf(query.apply())).toBe("unavailable");
	});

	it("opens at most eight queries, and a closed one makes room", async () => {
		const { table, server } = await setup();
		const queries = Array.from({ length: 8 }, () => table.openQuery(ALL));
		expect(() => table.openQuery(ALL)).toThrow(DocumentError);
		await pass();
		queries[0]!.close();
		await pass();
		expect(server.of("table.unsubscribe")).toHaveLength(1);
		table.openQuery(ALL);
	});
});

describe("two tabs on one table with separate outboxes on one browser", () => {
	it("lets tab B send its own edit and see new rows after tab A edited offline and closed, and delivers A's edit on next open", async () => {
		vi.useRealTimers();
		const browser = new FakeBrowser();
		try {
			const waitFor = (check: () => unknown) => browser.until(() => expect(check()).toBeTruthy(), 3_000);
			const server = serverWith(5);

			const pageA = browser.page();
			const localA = createIndexedDbLocalStore("scope-two-tabs");
			const netA = connectTo(server, { local: localA });
			const tabA = netA.client.open("doc_table");
			sessions.push(tabA);
			await waitFor(() => tabA.connection.get().state === "live");
			const queryA = tabA.table!.openQuery(ALL);
			queryA.setWindow(0, 10);
			await waitFor(() => queryA.rows.get().at(0)?.cells[NAME] === "n000");

			const pageB = browser.page();
			const localB = createIndexedDbLocalStore("scope-two-tabs");
			const netB = connectTo(server, { local: localB });
			const tabB = netB.client.open("doc_table");
			sessions.push(tabB);
			await waitFor(() => tabB.connection.get().state === "live");
			const queryB = tabB.table!.openQuery(ALL);
			queryB.setWindow(0, 10);
			await waitFor(() => queryB.rows.get().at(0)?.cells[NAME] === "n000");

			// Both tabs go offline.
			netA.setOnline(false);
			netB.setOnline(false);
			await waitFor(() => tabA.connection.get().state === "reconnecting" && tabB.connection.get().state === "reconnecting");

			// Tab A edits row 0 while offline and closes; BroadcastChannel notifies Tab B's separate Outbox.
			pageA.enter();
			tabA.table!.edit(set(rowId(0), "FromTabA"));
			await browser.settle();
			tabA.close();
			pageA.end();
			await browser.settle();

			// Tab B edits row 1 while offline, and another peer inserts a row on the server meanwhile.
			pageB.enter();
			tabB.table!.edit(set(rowId(1), "FromTabB"));
			await browser.settle();
			server.others([{ op: "cells.set", rows: [{ rowId: rowId(2), cells: { [NAME]: "FromServer" } }] }]);

			// Tab B comes back online: must NOT throw on Tab A's unknown changeId, must send its own edit and show the server's new row!
			netB.setOnline(true);
			await waitFor(() => server.cell(rowId(1), NAME) === "FromTabB");
			await waitFor(() => tabB.connection.get().unsavedUpdates === 0);
			await waitFor(() => queryB.rows.get().at(2)?.cells[NAME] === "FromServer");

			// Tab A's edit is still in the browser's outbox and is sent when the document is opened next.
			tabB.close();
			pageB.end();
			const pageC = browser.page();
			const localC = createIndexedDbLocalStore("scope-two-tabs");
			const netC = connectTo(server, { local: localC });
			const tabC = netC.client.open("doc_table");
			sessions.push(tabC);
			await waitFor(() => server.cell(rowId(0), NAME) === "FromTabA");
			tabC.close();
			pageC.end();
		} finally {
			browser.dispose();
		}
	});

	it("settles each tab's own edits cleanly when tab A comes online before tab B", async () => {
		vi.useRealTimers();
		const browser = new FakeBrowser();
		try {
			const waitFor = (check: () => unknown) => browser.until(() => expect(check()).toBeTruthy(), 3_000);
			const server = serverWith(5);

			const pageA = browser.page();
			const localA = createIndexedDbLocalStore("scope-settle-order");
			const netA = connectTo(server, { local: localA });
			const tabA = netA.client.open("doc_table");
			sessions.push(tabA);
			await waitFor(() => tabA.connection.get().state === "live");

			const pageB = browser.page();
			const localB = createIndexedDbLocalStore("scope-settle-order");
			const netB = connectTo(server, { local: localB });
			const tabB = netB.client.open("doc_table");
			sessions.push(tabB);
			await waitFor(() => tabB.connection.get().state === "live");

			netA.setOnline(false);
			netB.setOnline(false);
			await waitFor(() => tabA.connection.get().state === "reconnecting" && tabB.connection.get().state === "reconnecting");

			pageA.enter();
			tabA.table!.edit(set(rowId(0), "FirstA"));
			await browser.settle();
			pageB.enter();
			tabB.table!.edit(set(rowId(1), "FirstB"));
			await browser.settle();

			// Tab A reconnects and settles FirstA while Tab B stays offline.
			pageA.enter();
			netA.setOnline(true);
			await waitFor(() => server.cell(rowId(0), NAME) === "FirstA");
			await waitFor(() => tabA.connection.get().unsavedUpdates === 0);

			// Tab B reconnects and settles FirstB cleanly without choking on FirstA.
			pageB.enter();
			netB.setOnline(true);
			await waitFor(() => server.cell(rowId(1), NAME) === "FirstB");
			await waitFor(() => tabB.connection.get().unsavedUpdates === 0);

			tabA.close();
			tabB.close();
			pageA.end();
			pageB.end();
		} finally {
			browser.dispose();
		}
	});
});
