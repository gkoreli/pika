import type { QueryDefinition, TableOp, TableServerMessage, WindowBounds } from "@pika/documents/table";
import { describe, expect, it, onTestFailed } from "vitest";
import type { LiveQuery } from "../../src/engine/index.ts";
import { compute, type PlainRow } from "./naive.ts";
import { ADA, Client, OWNER, PI, World } from "./world.ts";

function numbers(count: number) {
	const world = new World(1);
	const { engine } = world;
	const rows = Array.from({ length: count }, (_, i) => ({ rowId: `row_${i}n`, cells: { col_num: i * 10, col_sel: i % 2 === 0 ? "opt_todo" : "opt_done" } }));
	engine.edit({ changeId: "fill", author: OWNER, ops: [{ op: "rows.insert", rows, place: "start" }] });
	const edit = (ops: TableOp[], author = PI) => engine.edit({ changeId: world.newChangeId(), author, ops });
	const own = (query: LiveQuery, ops: TableOp[]) => engine.edit({ changeId: world.newChangeId(), author: OWNER, ops, client: { queries: new Map([["q", query]]) } }).messages;
	const open = (definition: QueryDefinition, windows: WindowBounds[], more = {}) => engine.openQuery("q", { query: { definition }, windows, ...more });
	return { world, engine, edit, own, open };
}
const set = (n: number, col_num: number | null): TableOp => ({ op: "cells.set", rows: [{ rowId: `row_${n}n`, cells: { col_num } }] });
const insert = (id: string, col_num: number, place: Extract<TableOp, { op: "rows.insert" }>["place"], col_sel: string | null = null): TableOp => ({ op: "rows.insert", rows: [{ rowId: `row_${id}`, cells: { col_num, col_sel } }], place });
const only = <T extends TableServerMessage["t"]>(messages: TableServerMessage[], t: T) => messages.filter((m): m is Extract<TableServerMessage, { t: T }> => m.t === t);
const BY_NUMBER: QueryDefinition = { sorts: [{ columnId: "col_num", direction: "asc" }] };
const BOARD: QueryDefinition = { group: { columnId: "col_sel", showEmptyGroups: true } };
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

describe("windows", () => {
	it("sends only rows that are new, and none for an old revision", () => {
		const { open } = numbers(100);
		const { query, message } = open(BY_NUMBER, [{ from: 10, to: 20 }]);
		expect(ids(message.windows[0]!.rows)).toEqual(Array.from({ length: 10 }, (_, i) => `row_${i + 10}n`));
		const [rows] = only(query.setWindows(message.revision, [{ from: 15, to: 25 }]), "table.rows");
		expect(rows!.windows).toMatchObject([{ from: 20, to: 25 }]);
		expect(query.setWindows("old", [{ from: 0, to: 5 }])).toEqual([]);
		expect(() => query.setWindows(message.revision, [{ from: 0, to: 501 }])).toThrow("at most 500");
		expect(only(query.setWindows(message.revision, [{ from: 95, to: 120 }]), "table.rows")[0]!.windows).toMatchObject([{ from: 95, to: 100 }]);
	});
	it("has one per group, also for groups without rows", () => {
		const { open } = numbers(10);
		const { message, query } = open(BOARD, ["=opt_todo", "=opt_doing", ""].map((groupKey) => ({ from: 0, to: 2, groupKey })));
		expect(message.groups!.map(({ key, count, from }) => [key, count, from])).toEqual([["=opt_todo", 5, 0], ["=opt_doing", 0, 5], ["=opt_done", 5, 5], ["=opt_later", 0, 10], ["", 0, 10]]);
		expect(message.windows.map((w) => [w.groupKey, ids(w.rows)])).toEqual([["=opt_todo", ["row_0n", "row_2n"]], ["=opt_doing", []], ["", []]]);
		expect(query.indexOf(message.revision, "row_3n")).toEqual({ rowId: "row_3n", index: 1, groupKey: "=opt_done" });
		expect(query.indexOf(message.revision, "row_none")).toBeNull();
		expect(() => query.indexOf("old", "row_3n")).toThrow("changed their places");
	});
});

describe("own edits", () => {
	it("a drag on a board is two splices, with the neighbours of the drop", () => {
		const { open, own } = numbers(10);
		const { query } = open({ ...BOARD, summaries: [{ columnId: "col_num", kinds: ["sum"] }] }, [{ from: 0, to: 9, groupKey: "=opt_todo" }, { from: 0, to: 9, groupKey: "=opt_done" }]);
		const messages = own(query, [{ op: "rows.move", rowIds: ["row_2n"], place: { after: "row_3n", before: "row_5n" }, set: { col_sel: "opt_done" } }]);
		const [revision] = only(messages, "table.revision");
		expect(revision!.change!.spliced).toEqual([{ index: 1, removed: 1, inserted: 0, groupKey: "=opt_todo" }, { index: 2, removed: 0, inserted: 1, groupKey: "=opt_done" }]);
		expect(revision!.windows).toMatchObject([{ from: 2, to: 3, groupKey: "=opt_done", rows: [{ id: "row_2n", cells: { col_sel: "opt_done" } }] }]);
		expect(revision!.groups!.map((g) => [g.count, g.summaries.col_num!.sum])).toEqual([[4, 180], [0, null], [6, 270], [0, null], [0, null]]);
	});
	it("behind a row of another group it stands where it is in the table, as in a new query", () => {
		const { open, own } = numbers(6);
		const { query } = open(BOARD, []);
		const [revision] = only(own(query, [insert("x", 1, { after: "row_0n", before: null }, "opt_done")]), "table.revision");
		expect(revision!.change!.spliced).toEqual([{ index: 0, removed: 0, inserted: 1, groupKey: "=opt_done" }]);
	});
	it("an insert stands where it was asked for, and is marked where sort or filter say otherwise", () => {
		const { open, own } = numbers(10);
		const { query } = open({ ...BY_NUMBER, filter: { columnId: "col_num", type: "number", op: "lt", value: 60 } }, [{ from: 0, to: 20 }]);
		const [first] = only(own(query, [insert("x", 1000, { after: "row_2n", before: "row_3n" })]), "table.revision");
		expect(first!.change!.spliced).toEqual([{ index: 3, removed: 0, inserted: 1 }]);
		expect(first!.windows[0]!.rows).toMatchObject([{ id: "row_x", moved: true }]);
		expect(first!.waiting.count).toBe(0);
		// It goes when the user leaves it.
		const [after] = only(query.apply({ revision: first!.revision, windows: [{ from: 0, to: 20 }] }), "table.revision");
		expect(ids(after!.windows[0]!.rows)).toEqual(["row_0n", "row_1n", "row_2n", "row_3n", "row_4n", "row_5n"]);
	});
	it("a cell edit moves its row at once, except while the row is pinned or the query is held", () => {
		const { open, own } = numbers(5);
		const { query } = open(BY_NUMBER, [{ from: 0, to: 9 }]);
		expect(only(own(query, [set(0, 25)]), "table.revision")[0]!.change!.spliced).toEqual([{ index: 0, removed: 1, inserted: 0 }, { index: 2, removed: 0, inserted: 1 }]);
		expect(query.pin("row_1n")).toEqual([]);
		const pinned = own(query, [set(1, 99)]);
		expect(only(pinned, "table.revision")).toEqual([]);
		expect(only(pinned, "table.patch")[0]!.rows).toMatchObject([{ id: "row_1n", moved: true, cells: { col_num: 99 } }]);
		const [released] = only(query.pin(null), "table.revision");
		expect(ids(released!.windows[0]!.rows)).toEqual(["row_2n", "row_0n", "row_3n", "row_4n", "row_1n"]);
		expect(released!.change!.spliced).toBeUndefined();
		query.hold(true);
		expect(only(own(query, [set(2, 98)]), "table.revision")).toEqual([]);
		expect(ids(only(query.hold(false), "table.revision")[0]!.windows[0]!.rows)).toEqual(["row_0n", "row_3n", "row_4n", "row_2n", "row_1n"]);
		expect(query.hold(false)).toEqual([]);
	});
	it("a delete shows the rows that come into view; the windows keep their numbers", () => {
		const { open, own } = numbers(50);
		const { query } = open(BY_NUMBER, [{ from: 10, to: 20 }]);
		const [revision] = only(own(query, [{ op: "rows.delete", rowIds: ["row_12n", "row_13n", "row_3n"] }]), "table.revision");
		expect(revision!.change).toMatchObject({ spliced: [{ index: 3, removed: 1, inserted: 0 }, { index: 11, removed: 2, inserted: 0 }] });
		expect(revision!.windows).toMatchObject([{ from: 17, to: 20, rows: [{ id: "row_20n" }, { id: "row_21n" }, { id: "row_22n" }] }]);
		expect(revision!.total).toBe(47);
	});
	it("too many moves make one revision without splices", () => {
		const { open, own } = numbers(1_200);
		const { query } = open(BY_NUMBER, [{ from: 0, to: 10 }]);
		const rows = Array.from({ length: 600 }, (_, i) => ({ rowId: `row_${i * 2}n`, cells: { col_num: 100_000 - i } }));
		const messages = own(query, [{ op: "cells.set", rows }]);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toMatchObject({ t: "table.revision", waiting: { count: 0 } });
		expect(only(messages, "table.revision")[0]!.change!.spliced).toBeUndefined();
	});
	it("everything goes with the result, in order, and nothing of it to others", () => {
		const { engine, open } = numbers(5);
		const mine = open(BY_NUMBER, [{ from: 0, to: 9 }]).query;
		const theirs = engine.openQuery("t", { query: { definition: BY_NUMBER }, windows: [{ from: 0, to: 9 }] }).query;
		const ops: TableOp[] = [{ op: "column.update", columnId: "col_num", name: "N" }, set(0, 45), set(4, 41)];
		const { messages, result, touched } = engine.edit({ changeId: "all", author: OWNER, ops, client: { queries: new Map([["q", mine]]), openRows: ["row_0n", "row_1n"] } });
		expect(result.ok).toBe(true);
		expect(messages.map((m) => m.t)).toEqual(["table.schema", "table.revision", "table.patch", "table.row", "table.row"]);
		expect(mine.others()).toEqual([]);
		expect(theirs.others().map((m) => m.t)).toEqual(["table.patch", "table.waiting"]);
		expect(engine.messagesFor(touched!, ["row_1n"]).map((m) => m.t)).toEqual(["table.schema", "table.row"]);
	});
});

describe("changes of others", () => {
	it("values come at once, places wait, and an apply moves the windows with the kept rows", () => {
		const { open, edit } = numbers(1_000);
		const { query, message } = open(BY_NUMBER, [{ from: 500, to: 560 }]);
		edit([{ op: "rows.insert", rows: Array.from({ length: 300 }, (_, i) => ({ rowId: `row_i${i}`, cells: { col_num: 1 } })), place: "start" }]);
		edit([{ op: "rows.delete", rowIds: ["row_505n", "row_510n"] }, set(520, 0)]);
		const messages = query.others();
		expect(only(messages, "table.revision")).toEqual([]);
		expect(only(messages, "table.patch")[0]!.rows).toMatchObject([{ id: "row_505n", deleted: true }, { id: "row_510n", deleted: true }, { id: "row_520n", moved: true }]);
		expect(only(messages, "table.waiting")[0]!.waiting).toEqual({ count: 303, atLeast: false });
		const [next] = only(query.apply({ revision: message.revision, windows: [{ from: 500, to: 560 }], keep: [{ rowIds: ["row_510n", "row_511n", "row_512n"] }], pin: "row_510n" }), "table.revision");
		// 300 rows and row 520 came before it, two went.
		expect(next!.change).toMatchObject({
			from: message.revision, to: next!.revision, windows: [{ from: 799, to: 859 }],
			kept: [{ rows: [{ rowId: "row_510n", index: null }, { rowId: "row_511n", index: 810 }, { rowId: "row_512n", index: 811 }] }],
			pinned: { rowId: "row_510n", index: null, neighbour: { rowId: "row_511n", index: 810 } },
		});
		expect(next!.windows[0]!.rows).toHaveLength(60);
		expect(next!.waiting.count).toBe(0);
		expect(query.apply({ revision: next!.revision, windows: [] })).toHaveLength(1);
	});
	it("a pinned row that an own edit displaced stays behind its predecessor when the rest is applied", () => {
		const { open, edit, own } = numbers(6);
		const { query, message } = open(BY_NUMBER, [{ from: 0, to: 20 }], { pin: "row_3n" });
		own(query, [set(3, 1_000)]);
		edit([{ op: "rows.delete", rowIds: ["row_2n"] }, insert("x", 15, "start")]);
		query.others();
		const [next] = only(query.apply({ revision: message.revision, windows: [{ from: 0, to: 20 }], pin: "row_3n" }), "table.revision");
		expect(next!.windows[0]!.rows.map((row) => [row.id, row.moved ?? false])).toEqual([["row_0n", false], ["row_1n", false], ["row_3n", true], ["row_x", false], ["row_4n", false], ["row_5n", false]]);
		expect(next!.waiting.count).toBe(0);
		expect(next!.change!.pinned).toEqual({ rowId: "row_3n", index: 2 });
	});
	it("stops counting at a thousand", () => {
		const { open, edit } = numbers(5);
		const { query } = open({}, []);
		for (let k = 0; k < 2; k++) edit([{ op: "rows.insert", rows: Array.from({ length: 700 }, (_, i) => ({ rowId: `row_${k}_${i}`, cells: {} })), place: "start" }]);
		expect(only(query.others(), "table.waiting")[0]!.waiting).toEqual({ count: 1_000, atLeast: true });
	});
	it("answers a subscription with the revision that is still shown, also when it no longer knows it", () => {
		const { open } = numbers(100);
		const { message } = open(BY_NUMBER, [{ from: 0, to: 10 }], { from: "r.old", keep: [{ rowIds: ["row_none", "row_50n"] }], pin: "row_none" });
		expect(message.change).toMatchObject({ from: "r.old", kept: [{ rows: [{ rowId: "row_none", index: null }, { rowId: "row_50n", index: 50 }] }], pinned: { index: null, neighbour: { rowId: "row_50n", index: 50 } } });
		expect(ids(message.windows[0]!.rows)).toContain("row_50n");
		expect(open(BY_NUMBER, []).message.change).toBeUndefined();
	});
	it("windows of an apply that crossed an own edit move along", () => {
		const { open, own } = numbers(100);
		const { query, message } = open(BY_NUMBER, [{ from: 50, to: 60 }]);
		own(query, [{ op: "rows.delete", rowIds: ["row_1n", "row_2n"] }]);
		const [next] = only(query.apply({ revision: message.revision, windows: [{ from: 50, to: 60 }] }), "table.revision");
		expect(next!.change!.windows).toEqual([{ from: 48, to: 58 }]);
	});
});

describe("a row that others moved, under an own edit", () => {
	const FILTERED: QueryDefinition = { filter: { columnId: "col_num", type: "number", op: "lt", value: 60 } };
	const select = (n: number, col_sel: string): TableOp => ({ op: "cells.set", rows: [{ rowId: `row_${n}n`, cells: { col_sel } }] });
	const name = (col_name: string, more = {}, n = 1): TableOp => ({ op: "cells.set", rows: [{ rowId: `row_${n}n`, cells: { col_name, ...more } }] });
	function start(definition: QueryDefinition, by: "hold" | "pin") {
		const { world, engine, edit } = numbers(8);
		const client = new Client(world, "q", { definition });
		client.receive(by === "hold" ? client.query.hold(true) : client.query.pin("row_1n"));
		const queries = new Map([["q", client.query]]);
		return {
			client,
			theirs(op: TableOp) {
				edit([op]);
				client.receive(client.query.others());
			},
			mine(op: TableOp) {
				const changeId = world.newChangeId();
				client.receive(engine.edit({ changeId, author: OWNER, ops: [op], client: { queries } }).messages);
				return changeId;
			},
			undo: (target: string) => client.receive(engine.reverse({ changeId: world.newChangeId(), author: OWNER, target, client: { queries } }).messages),
			/** As the client does by itself: with the pin that is still there. */
			apply() {
				if (by === "hold") client.receive(client.query.hold(false));
				client.apply(by === "pin" ? { pin: "row_1n" } : {});
			},
			fresh: () => new Client(world, "fresh", { definition }).ids,
		};
	}
	const cases = (["hold", "pin"] as const).flatMap((by) => [
		[by, "a sort", BY_NUMBER, set(1, 99)] as const,
		[by, "groups", BOARD, select(1, "opt_todo")] as const,
		[by, "a sort in groups", { ...BOARD, ...BY_NUMBER }, set(1, 99)] as const,
		[by, "a filter it leaves", FILTERED, set(1, 99)] as const,
	]);
	it.each(cases)("still waits, by a %s, with %s: other cells, several times, and their undo", (by, _what, definition, op) => {
		const { client, theirs, mine, undo, apply, fresh } = start(definition, by);
		const places = [...client.ids];
		theirs(op);
		const waits = () => expect([client.waiting, client.ids]).toEqual([1, places]);
		waits();
		mine(name("one"));
		waits();
		const second = mine(name("two"));
		waits();
		undo(second);
		waits();
		apply();
		expect([client.waiting, client.ids]).toEqual([0, fresh()]);
		expect(client.ids).not.toEqual(places);
		expect(client.shown().some((row) => row.moved)).toBe(false);
	});
	it("still waits when it is not shown yet", () => {
		const { client, theirs, mine, apply, fresh } = start(FILTERED, "hold");
		theirs(set(7, 5));
		mine(name("one", {}, 7));
		expect([client.waiting, client.ids.includes("row_7n")]).toEqual([1, false]);
		apply();
		expect([client.ids.indexOf("row_7n"), client.ids]).toEqual([6, fresh()]);
	});
	it.each(["hold", "pin"] as const)("is the owner's after a new sort value of their own, by a %s, also when others moved it before", (by) => {
		const { client, theirs, mine, undo, apply, fresh } = start(BY_NUMBER, by);
		const places = [...client.ids];
		theirs(set(1, 99));
		const stays = () => {
			expect([client.waiting, client.ids]).toEqual([0, places]);
			expect(client.rows.get("row_1n")!.moved).toBe(true);
		};
		const both = mine(name("both", { col_num: 45 }));
		stays();
		mine(name("another cell"));
		stays();
		if (by === "pin") {
			// The rest is applied around it.
			theirs(set(7, 1));
			client.apply({ pin: "row_1n" });
			expect(client.ids.indexOf("row_1n")).toBe(client.ids.indexOf("row_0n") + 1);
			expect([client.waiting, client.rows.get("row_1n")!.moved]).toEqual([0, true]);
		}
		undo(both);
		expect(client.waiting).toBe(0);
		if (by === "pin") client.receive(client.query.pin(null));
		else apply();
		expect(client.ids).toEqual(fresh());
	});
	it("does not take over the other rows of the same own edit", () => {
		const { client, theirs, mine, apply, fresh } = start(BY_NUMBER, "hold");
		const places = [...client.ids];
		theirs(set(1, 99));
		mine({ op: "cells.set", rows: [{ rowId: "row_1n", cells: { col_name: "x" } }, { rowId: "row_2n", cells: { col_num: 98 } }] });
		expect([client.waiting, client.ids]).toEqual([1, places]);
		apply();
		expect(client.ids).toEqual(fresh());
	});
});

it("ignores what cannot be applied and says so", () => {
	const { open } = numbers(4);
	const { message } = open({
		filter: { op: "and", filters: [{ columnId: "col_gone", type: "text", op: "is", value: "x" }, { columnId: "col_num", type: "text", op: "is", value: "x" }, { columnId: "col_num", type: "number", op: "near", value: 1 }, { columnId: "col_num", type: "number", op: "eq" } as never] },
		sorts: [{ columnId: "col_odd", direction: "asc" }], group: { columnId: "col_multi" }, summaries: [{ columnId: "col_name", kinds: ["sum"] }],
	}, []);
	expect(message.total).toBe(4);
	expect(message.ignored.map(({ part, columnId }) => [part, columnId])).toEqual([["filter", "col_gone"], ["filter", "col_num"], ["filter", "col_num"], ["filter", "col_num"], ["group", "col_multi"], ["sort", "col_odd"], ["summary", "col_name"]]);
});
it("does not group by a column with too many values, and goes on without groups", () => {
	const { open, edit } = numbers(1_000);
	const { query, message } = open({ group: { columnId: "col_num" } }, []);
	expect(message.groups).toHaveLength(1_000);
	edit([insert("x", -5, "start")]);
	const [next] = only(query.others(), "table.revision");
	expect(next).toMatchObject({ total: 1_001, ignored: [{ part: "group" }] });
	expect(next!.groups).toBeUndefined();
});
it("a day passes: relative dates move on", () => {
	const world = new World(1);
	world.engine.edit({ changeId: "fill", author: OWNER, ops: [{ op: "rows.insert", rows: [{ rowId: "row_1", cells: { col_date: { start: "2026-03-28" } } }, { rowId: "row_2", cells: { col_date: { start: "2026-03-29T10:00" } } }], place: "start" }] });
	const client = new Client(world, "q", { definition: { filter: { columnId: "col_date", type: "date", op: "is", value: { daysFromToday: 0 } } } });
	expect(client.ids).toEqual(["row_1"]);
	world.now += 2 * 3_600_000;
	client.receive(client.query.others());
	expect(client.waiting).toBe(2);
	client.apply();
	expect(client.ids).toEqual(["row_2"]);
});

describe("random holds, pins, and edits", () => {
	const seeds = process.env.PIKA_TABLE_SEED ? [Number(process.env.PIKA_TABLE_SEED)] : Array.from({ length: Number(process.env.PIKA_TABLE_SEEDS ?? 40) }, (_, i) => i);
	it.each(seeds)("seed %i: the user's rows stay, and all is right in the end", (seed) => {
		onTestFailed(() => console.error(`repeat with PIKA_TABLE_SEED=${seed}`));
		const world = new World(seed);
		const { random, engine } = world;
		const row = () => ({ rowId: world.newRowId(), cells: { col_num: random.int(9), col_sel: random.pick(["opt_todo", "opt_done", null]) } });
		const add = (author = OWNER, client?: Client) => {
			const rows = Array.from({ length: 1 + random.int(3) }, row);
			const at = random.chance(0.3) || world.rows.length === 0 ? "start" as const : { after: random.pick(world.rows).id, before: null };
			world.put(rows.map((r) => world.make(r.rowId, r.cells, author)), at);
			return run([{ op: "rows.insert", rows, place: at }], author, client);
		};
		const run = (ops: TableOp[], author = OWNER, client?: Client) => {
			const { messages, result } = engine.edit({ changeId: world.newChangeId(), author, ops, ...(client && { client: { queries: new Map([["q", client.query]]) } }) });
			expect(result.ok).toBe(true);
			client?.receive(messages);
		};
		for (let i = 0; i < 6; i++) add();
		const definition: QueryDefinition = {
			sorts: [{ columnId: "col_num", direction: "asc" }], filter: { columnId: "col_num", type: "number", op: "gt", value: 1 }, ...(random.chance(0.5) && { group: { columnId: "col_sel" } }),
		};
		const client = new Client(world, "q", { definition });
		let held = false;
		let pin: string | null = null;
		for (let i = 0; i < 40; i++) {
			world.now += 1000;
			const kind = random.int(8);
			if (kind === 0) {
				held = !held;
				client.receive(client.query.hold(held));
			} else if (kind === 1) {
				pin = random.chance(0.3) || client.ids.length === 0 ? null : random.pick(client.ids);
				client.receive(client.query.pin(pin));
			} else if (kind === 2) {
				client.apply(pin === null ? {} : { pin });
				expect(client.waiting).toBe(0);
			} else if (kind === 3) add(random.pick([OWNER, ADA]), random.chance(0.5) ? client : undefined);
			else if (kind === 4 && world.rows.length > 3) {
				const id = random.pick(world.rows).id;
				world.rows = world.rows.filter((r) => r.id !== id);
				run([{ op: "rows.delete", rowIds: [id] }], ADA);
			} else if (world.rows.length > 0) {
				const mine = random.chance(0.6);
				const target: PlainRow = (mine && pin !== null && world.rows.find((r) => r.id === pin)) || random.pick(world.rows);
				const cells = { col_num: random.int(9), ...(random.chance(0.3) && { col_sel: random.pick(["opt_todo", "opt_done"]) }) };
				const before = client.query.indexOf(client.revision, target.id);
				const places = [...client.ids];
				world.set(target, cells, mine ? OWNER : ADA);
				run([{ op: "cells.set", rows: [{ rowId: target.id, cells }] }], mine ? OWNER : ADA, mine ? client : undefined);
				// What the user holds or has the caret in does not move by an own edit.
				if (mine && before && (held || pin === target.id)) expect(client.ids).toEqual(places);
			}
			client.receive(client.query.others());
			for (const shown of client.shown()) {
				const plain = world.rows.find((r) => r.id === shown.id);
				if (plain) expect(shown.cells).toEqual(plain.cells);
				else expect(shown.deleted).toBe(true);
			}
		}
		client.receive(client.query.hold(false));
		client.receive(client.query.pin(null));
		client.apply();
		expect(client.ids).toEqual(compute(world.columns, world.rows, { definition }, world.now).ids);
		expect(client.shown().some((r) => r.moved || r.deleted)).toBe(false);
	});
});
