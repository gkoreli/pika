import { DocumentError } from "@pika/documents";
import { type ColumnTarget, isStaleRevision, type RowCells, type RowPlace, type RowRefusal, type TableOp, type TableServerMessage } from "@pika/documents/table";
import { describe, expect, it } from "vitest";
import { TableEngine } from "../../src/engine/index.ts";
import { openDatabase } from "./database.ts";
import { Client, OWNER, PI, World } from "./world.ts";

function table(names: (string | null)[] = ["a", "b", "c", "d", "e"], cells: Record<string, unknown>[] = []) {
	const world = new World(1);
	const { engine } = world;
	if (names.length > 0) {
		const rows = names.map((name, i) => ({ rowId: `row_${name?.replace(/[^a-z0-9]/gi, "_") ?? `n${i}`}`, cells: { col_name: name, ...cells[i] } as RowCells }));
		expect(engine.edit({ changeId: "fill", author: OWNER, ops: [{ op: "rows.insert", rows, place: "start" }] }).result).toEqual({ ok: true, rows: names.length });
	}
	let changes = 0;
	const edit = (ops: TableOp[], author = OWNER, changeId = `c${++changes}`) => engine.edit({ changeId, author, ops });
	const refused = (ops: TableOp[], author = OWNER): RowRefusal[] => {
		const { result, touched } = edit(ops, author);
		expect(touched).toBeUndefined();
		return result.ok ? [] : result.refused;
	};
	const open = (definition = {}, more = {}) => new Client(world, "q", { definition, ...more });
	const names_ = () => open().shown().map((row) => row.cells.col_name ?? null);
	return { world, engine, edit, refused, open, names: names_ };
}
const set = (rowId: string, cells: Record<string, unknown>): TableOp => ({ op: "cells.set", rows: [{ rowId, cells: cells as never }] });
const revisions = (messages: TableServerMessage[]) => messages.filter((m) => m.t === "table.revision");

describe("a new table", () => {
	it("has one text column and one view, shares the database, and is there after opening again", () => {
		const sql = openDatabase();
		sql.exec("CREATE TABLE records (n INTEGER)");
		const engine = new TableEngine(sql);
		expect(engine.exists).toBe(false);
		engine.create({ changeId: "create", author: OWNER });
		expect(engine.schema).toMatchObject({ columns: [{ name: "Name", type: "text" }], views: [{ type: "table" }] });
		expect(engine.schema.primaryColumnId).toBe(engine.schema.columns[0]!.id);
		const names = sql.raw.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all().map((row) => String(row.name));
		expect(names.filter((name) => !name.startsWith("tbl_"))).toEqual(["records"]);
		expect(new TableEngine(sql).schema).toEqual(engine.schema);
	});
});

describe("edits of rows", () => {
	it("applies a change once and gives the first answer again", () => {
		const { edit, names, engine } = table();
		const first = edit([{ op: "rows.delete", rowIds: ["row_a"] }], OWNER, "same");
		const again = edit([{ op: "rows.delete", rowIds: ["row_b"] }], OWNER, "same");
		expect(again.result).toEqual(first.result);
		expect(again.touched).toBeUndefined();
		expect(names()).toEqual(["b", "c", "d", "e"]);
		expect(engine.rowCount).toBe(4);
	});
	it("is all or nothing and names every refused row", () => {
		const { refused, names, edit } = table();
		edit([{ op: "rows.delete", rowIds: ["row_e"] }]);
		const list = refused([
			{ op: "cells.set", rows: [{ rowId: "row_a", cells: { col_name: "changed", col_num: "x" } }, { rowId: "row_none", cells: {} }, { rowId: "row_e", cells: {} }] },
			set("row_b", { col_made: 5, col_odd: 1, col_none: 1, col_sel: "opt_none" }),
			{ op: "rows.insert", rows: [{ rowId: "row_a", cells: {} }, { rowId: "x", cells: {} }, { rowId: "row_new", cells: { col_name: "n" } }], place: "start" },
		]);
		expect(list.map(({ op, rowId, columnId, code, reason }) => [op, rowId, columnId, code, reason])).toEqual([
			[0, "row_none", undefined, "address_not_found", undefined],
			[0, "row_e", undefined, "deleted", undefined],
			[0, "row_a", "col_num", "invalid_operation", "invalid"],
			[1, "row_b", "col_made", "invalid_operation", "not_editable"],
			[1, "row_b", "col_odd", "invalid_operation", "not_editable"],
			[1, "row_b", "col_none", "address_not_found", undefined],
			[1, "row_b", "col_sel", "invalid_operation", "unknown_option"],
			[2, "row_a", undefined, "invalid_operation", undefined],
			[2, "x", undefined, "invalid_operation", undefined],
		]);
		expect(names()).toEqual(["a", "b", "c", "d"]);
	});
	it("keeps numbers and texts exactly", () => {
		const { engine, edit } = table();
		for (const col_num of [0.1 + 0.2, 1 / 3, 5e-324, 1.7976931348623157e308, 1.2345678901234567e19, 2 ** 53, -1e-7]) {
			for (const rowId of ["row_a"]) edit([set(rowId, { col_num, col_name: "a\0b" })]);
			expect(engine.rowMessages(["row_a"])[0]!.row!.cells).toMatchObject({ col_num, col_name: "a\0b" });
		}
		const values = Array.from({ length: 200 }, (_, i) => Math.sqrt(i) * 10 ** ((i % 40) - 20));
		edit([{ op: "rows.insert", rows: values.map((_, i) => ({ rowId: `row_v${i}`, cells: {} })), place: "start" }]);
		edit([{ op: "cells.set", rows: values.map((col_num, i) => ({ rowId: `row_v${i}`, cells: { col_num } })) }]);
		expect(engine.rowMessages(values.map((_, i) => `row_v${i}`)).map((m) => m.row!.cells.col_num ?? 0)).toEqual(values);
	});
	it("limits the rows an edit names, by author", () => {
		const { edit } = table();
		const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ rowId: `row_x${i}`, cells: {} }));
		expect(edit([{ op: "rows.insert", rows: rows(1_001), place: "start" }], PI).result).toMatchObject({ ok: false, error: "too_large", refused: [{ op: 0, code: "too_large", limit: 1_000 }] });
		expect(edit([{ op: "rows.insert", rows: rows(10_001), place: "start" }]).result).toMatchObject({ ok: false, error: "too_large" });
		expect(edit([{ op: "rows.insert", rows: rows(10_000), place: "start" }]).result).toEqual({ ok: true, rows: 10_000 });
	});
	it("has room for many rows at one place", () => {
		const { edit, names } = table(["a", "b"]);
		for (let i = 0; i < 300; i++) edit([{ op: "rows.insert", rows: [{ rowId: `row_m${i}`, cells: { col_name: `m${i}` } }], place: { after: "row_a", before: "row_b" } }]);
		expect(names()).toEqual(["a", ...Array.from({ length: 300 }, (_, i) => `m${299 - i}`), "b"]);
	});
});

describe("ranges", () => {
	const range = (client: Client, from: number, to: number, columnIds = ["col_name"]) => ({ queryId: "q", revision: client.revision, from, to, columnIds });
	it("clear, set, fill, and delete address the rows of a sorted and filtered query", () => {
		const { engine, open, world } = table(["b", "a", "d", "c", "x"], [{ col_num: 1 }, { col_num: 2 }, { col_num: 3 }, { col_num: 4 }]);
		const client = open({ sorts: [{ columnId: "col_name", direction: "asc" }], filter: { columnId: "col_num", type: "number", op: "is_not_empty" } });
		const queries = new Map([["q", client.query]]);
		const run = (op: TableOp) => {
			const { result, messages } = engine.edit({ changeId: world.newChangeId(), author: OWNER, ops: [op], client: { queries } });
			client.receive(messages);
			return result;
		};
		expect(client.query.readRange(range(client, 1, 3, ["col_num", "col_name", "col_sel"]))).toEqual([{ rowId: "row_b", values: [1, "b", null] }, { rowId: "row_c", values: [4, "c", null] }]);
		expect(run({ op: "range.set", range: range(client, 0, 4, ["col_link", "col_check"]), values: [[{ url: "no link" }, true], [null, false]] })).toMatchObject({ ok: false });
		expect(run({ op: "range.set", range: range(client, 0, 4, ["col_sel", "col_check"]), values: [["opt_todo", true], [null, false]] })).toEqual({ ok: true, rows: 2 });
		expect(run({ op: "range.fill", range: range(client, 0, 4, ["col_sel"]), source: { from: 2, to: 3 } })).toEqual({ ok: true, rows: 2 });
		expect(client.shown().map((row) => row.cells.col_sel)).toEqual(["opt_todo", "opt_todo", "opt_todo", "opt_todo"]);
		expect(run({ op: "range.clear", range: range(client, 1, 2, ["col_sel", "col_check"]) })).toEqual({ ok: true, rows: 1 });
		const { queryId, revision, from, to } = range(client, 1, 3);
		expect(run({ op: "range.delete_rows", range: { queryId, revision, from, to } })).toEqual({ ok: true, rows: 2 });
		expect(client.shown().map((row) => row.cells.col_name)).toEqual(["a", "d"]);
	});
	it("an old revision and a query that is not open are errors, not refusals; a known change has its answer without them", () => {
		const { engine, open } = table();
		const client = open();
		const queries = new Map([["q", client.query]]);
		const op: TableOp = { op: "range.clear", range: { ...range(client, 0, 1), revision: "old" } };
		const attempt = (ops: TableOp[], changeId: string, more = {}) => {
			try {
				return engine.edit({ changeId, author: OWNER, ops, ...more }).result;
			} catch (error) {
				return error;
			}
		};
		expect(isStaleRevision(attempt([op], "x1", { client: { queries } }))).toBe(true);
		const good: TableOp = { op: "range.clear", range: range(client, 0, 1) };
		expect((attempt([good], "x2") as DocumentError).code).toBe("not_found");
		expect(attempt([good], "x3", { client: { queries } })).toEqual({ ok: true, rows: 1 });
		expect(attempt([good], "x3")).toEqual({ ok: true, rows: 1 });
		expect(() => client.query.readRange({ ...range(client, 0, 1), revision: "old" })).toThrow(DocumentError);
	});
	it("clears and deletes a whole table of thousands of rows in one change, and takes it back", () => {
		const world = new World(2);
		const { engine } = world;
		const rows = Array.from({ length: 7_000 }, (_, i) => ({ rowId: `row_${i}x`, cells: { col_name: `n${i}`, col_num: i / 7, col_multi: ["opt_done"] } }));
		engine.edit({ changeId: "fill", author: OWNER, ops: [{ op: "rows.insert", rows, place: "start" }] });
		const open = (q: string) => engine.openQuery(q, { query: { definition: { sorts: [{ columnId: "col_num", direction: "desc" }] } }, windows: [{ from: 0, to: 100 }] });
		const { query, message } = open("q");
		const queries = new Map([["q", query]]);
		const step = (changeId: string, op: "range.clear" | "range.delete_rows") => {
			const at = { queryId: "q", revision: query.revision, from: 0, to: 7_000 };
			engine.edit({ changeId, author: OWNER, ops: [op === "range.clear" ? { op, range: { ...at, columnIds: ["col_name", "col_num", "col_multi"] } } : { op, range: at }], client: { queries } });
		};
		step("clear", "range.clear");
		expect(engine.describe().columns.slice(0, 4).map((column) => column.filled)).toEqual([0, 0, 0, 0]);
		expect(engine.reverse({ changeId: "undo1", author: OWNER, target: "clear", client: { queries } }).result).toEqual({ changeId: "undo1", undone: 21_000, refused: [] });
		step("delete", "range.delete_rows");
		expect(engine.rowCount).toBe(0);
		expect(engine.reverse({ changeId: "undo2", author: OWNER, target: "delete", client: { queries } }).result.undone).toBe(7_000);
		const strip = (cells: object) => ({ ...cells, col_edit: 0 });
		const after = open("q2").message;
		expect(after.total).toBe(7_000);
		const rowsOf = (m: typeof message) => m.windows[0]!.rows.map((row) => [row.id, strip(row.cells)]);
		expect(rowsOf(after)).toEqual(rowsOf(message));
	});
});

describe("taking back", () => {
	it("refuses cells changed since with the present value, and undoes the rest; redo does it again", () => {
		const { engine, edit } = table();
		edit([set("row_a", { col_num: 1 })]);
		edit([{ op: "cells.set", rows: [{ rowId: "row_a", cells: { col_num: 2, col_name: "A" } }, { rowId: "row_b", cells: { col_num: 3 } }] }], PI, "agent");
		edit([set("row_a", { col_num: 9 })]);
		const { result } = engine.reverse({ changeId: "undo", author: OWNER, target: "agent" });
		expect(result).toEqual({ changeId: "undo", undone: 2, refused: [{ op: 0, rowId: "row_a", columnId: "col_num", code: "conflict", message: expect.any(String), current: 9 }] });
		expect(engine.change("agent")).toMatchObject({ state: "reverted", revertible: false });
		const cells = () => engine.rowMessages(["row_a", "row_b"]).map((m) => [m.row!.cells.col_name, m.row!.cells.col_num]);
		expect(cells()).toEqual([["a", 9], ["b", undefined]]);
		expect(engine.reverse({ changeId: "again", author: OWNER, target: "agent" }).result).toEqual({ changeId: "again", undone: 0, refused: [] });
		expect(engine.reverse({ changeId: "redo", author: OWNER, target: "undo" }).result).toMatchObject({ undone: 2, refused: [] });
		expect(cells()).toEqual([["A", 9], ["b", 3]]);
		expect(engine.reverse({ changeId: "undo3", author: OWNER, target: "redo" }).result).toMatchObject({ undone: 2 });
		expect(cells()).toEqual([["a", 9], ["b", undefined]]);
	});
	it("an unknown or a refused target is nothing to do", () => {
		const { engine, refused } = table();
		refused([set("row_none", {})]);
		for (const target of ["nobody", "c1"]) expect(engine.reverse({ changeId: "u", author: OWNER, target })).toMatchObject({ messages: [], result: { changeId: "u", undone: 0, refused: [] } });
	});
	it("counts what stays: each cell, row, and column once, over all changes of a turn", () => {
		const { engine, edit } = table();
		if (PI.kind !== "agent") throw new Error();
		const input = { changeId: "all", author: OWNER, agent: PI.agent, target: "turn" };
		const agent = (changeId: string, ops: TableOp[]) => expect(engine.edit({ changeId, author: PI, turnId: "turn", ops }).result.ok).toBe(true);
		const move = (rowIds: string[], place: RowPlace = "start"): TableOp => ({ op: "rows.move", rowIds, place });
		agent("one", [{ op: "rows.insert", rows: [{ rowId: "row_x", cells: { col_name: "x" } }], place: "start" }, set("row_a", { col_num: 1, col_name: "one" }), set("row_b", { col_check: true }), set("row_c", { col_check: true })]);
		agent("two", [set("row_a", { col_num: 2, col_name: "two" }), set("row_x", { col_num: 2 }), move(["row_c", "row_x", "row_e"]), move(["row_e", "row_c"])]);
		edit([set("row_a", { col_num: 9 }), set("row_x", { col_num: 9 }), move(["row_e", "row_x"], { after: "row_b", before: null }), { op: "column.delete", columnId: "col_check" }]);
		const { result, kept } = engine.reverseTurn(input);
		expect(kept).toEqual({ rows: 1, cells: 1, other: 2 });
		expect(result.kept).toBe(1);
		// Not stored.
		expect(engine.reverseTurn(input)).toEqual({ changeId: "all", result });
	});
	it("inserted rows go unless somebody wrote into them; deleted ones come back at their place", () => {
		const { engine, edit, names } = table();
		edit([{ op: "rows.insert", rows: [{ rowId: "row_x", cells: { col_name: "x" } }, { rowId: "row_y", cells: { col_name: "y" } }], place: { after: "row_b", before: null } }], PI, "insert");
		edit([set("row_y", { col_num: 1 })]);
		expect(engine.reverse({ changeId: "u1", author: OWNER, target: "insert" }).result).toMatchObject({ undone: 1, refused: [{ rowId: "row_y", code: "conflict" }] });
		expect(names()).toEqual(["a", "b", "y", "c", "d", "e"]);
		edit([{ op: "rows.delete", rowIds: ["row_a", "row_c"] }], OWNER, "delete");
		edit([{ op: "rows.move", rowIds: ["row_e"], place: "start" }], OWNER, "move");
		engine.reverse({ changeId: "u2", author: OWNER, target: "delete" });
		expect(names()).toEqual(["e", "a", "b", "y", "c", "d"]);
		engine.reverse({ changeId: "u3", author: OWNER, target: "move" });
		expect(names()).toEqual(["a", "b", "y", "c", "d", "e"]);
	});
	it("all changes of one agent turn, but not kept ones and not those of other turns", () => {
		const { engine } = table();
		const agent = (changeId: string, turnId: string, col_num: number, rowId = "row_a") => engine.edit({ changeId, turnId, author: PI, ops: [set(rowId, { col_num })] });
		agent("t0", "turn0", 1);
		agent("t1", "turn1", 2);
		agent("t2", "turn1", 3);
		agent("t3", "turn1", 7, "row_b");
		engine.keep("t3");
		if (PI.kind !== "agent") throw new Error();
		// Two changes of one cell: one cell is changed back.
		expect(engine.reverseTurn({ changeId: "all", author: OWNER, agent: PI.agent, target: "turn1" }).result).toEqual({ changeId: "all", undone: 1, refused: [] });
		expect(engine.rowMessages(["row_a", "row_b"]).map((m) => m.row!.cells.col_num)).toEqual([1, 7]);
		expect(["t0", "t1", "t2", "t3"].map((id) => engine.change(id)!.state)).toEqual(["pending", "reverted", "reverted", "kept"]);
	});
	it("marks cells of pending agent changes, and hides a mark while the owner's value is there", () => {
		const { engine, edit, open } = table();
		const client = open();
		const marks = () => {
			client.receive(client.query.others());
			return client.rows.get("row_a")!.marks;
		};
		edit([set("row_a", { col_num: 1, col_name: "z" })], PI, "m1");
		edit([set("row_a", { col_num: 2 })], PI, "m2");
		expect(marks()).toEqual({ col_num: "m2", col_name: "m1" });
		edit([set("row_a", { col_num: 5 })], OWNER, "mine");
		expect(marks()).toEqual({ col_name: "m1" });
		engine.reverse({ changeId: "back", author: OWNER, target: "mine" });
		expect(marks()).toEqual({ col_num: "m2", col_name: "m1" });
		engine.reverse({ changeId: "revert", author: OWNER, target: "m2" });
		expect(marks()).toEqual({ col_num: "m1", col_name: "m1" });
		engine.keep("m1");
		expect(marks()).toBeUndefined();
		edit([{ op: "rows.insert", rows: [{ rowId: "row_new", cells: {} }], place: "start" }], PI, "m3");
		client.apply();
		expect(client.shown()[0]).toMatchObject({ id: "row_new", insertedBy: "m3" });
		engine.keep("m3");
		client.receive(client.query.others());
		expect(client.shown()[0]!.insertedBy).toBeUndefined();
	});
});

describe("columns, options, and views", () => {
	it("adds, changes, moves, and deletes, and takes each of it back", () => {
		const { engine, edit } = table();
		const revert = (target: string) => engine.reverse({ changeId: `undo ${target}`, author: OWNER, target }).result;
		const start = engine.schema;
		const column = { id: "col_new", name: " New ", type: "text", options: {} } as const;
		const steps: TableOp[] = [
			{ op: "column.add", column, after: "col_name" },
			{ op: "column.update", columnId: "col_num", name: "N", options: { decimals: 2, unit: null } },
			{ op: "column.move", columnId: "col_sel", after: null },
			{ op: "column.set_primary", columnId: "col_num" },
			{ op: "column.delete", columnId: "col_link" },
			{ op: "option.add", columnId: "col_sel", options: [{ id: "opt_new", name: "New", color: "red" }], after: null },
			{ op: "option.update", columnId: "col_sel", optionId: "opt_todo", name: "To", color: "blue" },
			{ op: "option.move", columnId: "col_multi", optionId: "opt_done", after: null },
			{ op: "view.add", view: { id: "viw_cal", name: "Calendar", type: "calendar", columns: [], extra: { by: "col_date" } } },
			{ op: "view.update", viewId: "viw_table", name: "Main", settings: { sorts: [{ columnId: "col_num", direction: "asc" }], freezeFirstColumn: true } },
			{ op: "view.move", viewId: "viw_cal", after: null },
			{ op: "view.delete", viewId: "viw_table" },
		];
		steps.forEach((op, i) => void expect(edit([op], OWNER, `s${i}`).result.ok).toBe(true));
		expect(engine.schema.columns.map((c) => c.id).slice(0, 4)).toEqual(["col_sel", "col_name", "col_new", "col_num"]);
		expect(engine.schema.columns.find((c) => c.id === "col_num")).toMatchObject({ name: "N", options: { decimals: 2, format: "thousands" } });
		expect(engine.schema.views).toEqual([{ id: "viw_cal", name: "Calendar", type: "calendar", columns: [], extra: { by: "col_date" } }]);
		for (let i = steps.length - 1; i >= 0; i--) expect(revert(`s${i}`)).toMatchObject({ undone: 1, refused: [] });
		expect({ ...engine.schema, revision: 0 }).toEqual({ ...start, revision: 0 });
		expect(engine.schema.revision).toBeGreaterThan(start.revision);
	});
	it("takes back one change while later ones stay", () => {
		const { engine, edit } = table();
		edit([{ op: "column.update", columnId: "col_num", name: "Agent's", options: { decimals: 1 } }], PI, "x");
		edit([{ op: "column.update", columnId: "col_num", name: "Mine" }]);
		edit([{ op: "column.add", column: { id: "col_later", name: "Later", type: "text", options: {} } }]);
		expect(engine.reverse({ changeId: "u", author: OWNER, target: "x" }).result.refused).toMatchObject([{ columnId: "col_num", code: "conflict" }]);
		expect(engine.schema.columns.find((c) => c.id === "col_num")).toMatchObject({ name: "Mine", options: { format: "thousands", unit: "kg" } });
		expect(engine.schema.columns.at(-1)!.id).toBe("col_later");
	});
	it("a deleted column comes back with its cells; its id is not used again", () => {
		const { engine, edit, refused } = table();
		edit([set("row_a", { col_num: 5 })]);
		edit([{ op: "column.delete", columnId: "col_num" }], OWNER, "del");
		expect(engine.rowMessages(["row_a"])[0]!.row!.cells.col_num).toBeUndefined();
		expect(refused([{ op: "column.add", column: { id: "col_num", name: "x", type: "text", options: {} } }])).toHaveLength(1);
		engine.reverse({ changeId: "u", author: OWNER, target: "del" });
		expect(engine.rowMessages(["row_a"])[0]!.row!.cells.col_num).toBe(5);
	});
	it("a column that others filled since is not taken back", () => {
		const { engine, edit } = table();
		edit([{ op: "column.add", column: { id: "col_new", name: "New", type: "text", options: {} } }], PI, "add");
		edit([set("row_a", { col_new: "mine" })]);
		expect(engine.reverse({ changeId: "u", author: OWNER, target: "add" }).result).toMatchObject({ undone: 0, refused: [{ columnId: "col_new" }] });
	});
	it("a deleted option leaves the cells, or is replaced, and comes back", () => {
		const { engine, edit } = table(["a", "b", "c"], [{ col_sel: "opt_done", col_multi: ["opt_todo", "opt_done"] }, { col_sel: "opt_todo", col_multi: ["opt_done"] }]);
		const cells = () => engine.rowMessages(["row_a", "row_b"]).map((m) => [m.row!.cells.col_sel, m.row!.cells.col_multi]);
		const before = cells();
		edit([{ op: "option.delete", columnId: "col_sel", optionId: "opt_done", replaceWith: "opt_later" }, { op: "option.delete", columnId: "col_multi", optionId: "opt_done" }], OWNER, "del");
		expect(cells()).toEqual([["opt_later", ["opt_todo"]], ["opt_todo", undefined]]);
		expect(engine.reverse({ changeId: "u", author: OWNER, target: "del" }).result.refused).toEqual([]);
		expect(cells()).toEqual(before);
	});
	it("refuses what would break the schema", () => {
		const { refused } = table();
		const bad: TableOp[] = [
			{ op: "column.delete", columnId: "col_name" },
			{ op: "view.delete", viewId: "viw_table" },
			{ op: "column.update", columnId: "col_sel", options: { options: [] } as never },
			{ op: "column.update", columnId: "col_num", options: { decimals: 11 } },
			{ op: "option.add", columnId: "col_sel", options: [{ id: "opt_x1", name: " TO  do", color: "gray" }] },
			{ op: "column.add", column: { id: "col_name", name: "x", type: "text", options: {} } },
			{ op: "column.move", columnId: "col_num", after: "col_none" },
			{ op: "nonsense" } as never,
		];
		for (const op of bad) expect(refused([op])).toHaveLength(1);
	});
	it("previews a new type, converts with the token only, and takes it back unless cells were edited since", () => {
		const { engine, edit, refused } = table(["1", "2.5", "x", null]);
		const to = { type: "number", options: {} } as const;
		const preview = engine.previewColumnChange("col_name", to);
		expect(preview).toMatchObject({ converted: 2, lost: 1, empty: 1, samples: [{ rowId: "row_x", before: "x", after: "", refusal: { reason: "invalid" } }, { before: "1", after: "1" }, {}], newOptions: [] });
		edit([set("row_1", { col_name: "7" })]);
		expect(refused([{ op: "column.convert", columnId: "col_name", to, token: preview.token }])).toMatchObject([{ code: "conflict" }]);
		const { token } = engine.previewColumnChange("col_name", to);
		edit([{ op: "column.convert", columnId: "col_name", to, token }], OWNER, "conv");
		const cells = () => engine.rowMessages(["row_1", "row_2.5".replace(".", "_"), "row_x"]).map((m) => m.row?.cells.col_name);
		expect(cells()[0]).toBe(7);
		edit([set("row_1", { col_name: 8 })], OWNER, "later");
		expect(engine.reverse({ changeId: "u1", author: OWNER, target: "conv" }).result).toMatchObject({ undone: 0, refused: [{ columnId: "col_name" }] });
		engine.reverse({ changeId: "u2", author: OWNER, target: "later" });
		const { token: other } = engine.previewColumnChange("col_num", { type: "text", options: {} });
		expect(other).not.toBe(token);
	});
	it("a text becomes options, which it names first", () => {
		const { engine, edit, open } = table(["red, blue", "blue", "Red", null]);
		const to: ColumnTarget = { type: "multi_select", options: { options: [] } };
		const { token, newOptions, lost } = engine.previewColumnChange("col_name", to);
		expect([newOptions, lost]).toEqual([["red", "blue"], 0]);
		edit([{ op: "column.convert", columnId: "col_name", to, token }], OWNER, "conv");
		const names = new Map((engine.schema.columns[0]!.options as { options: { id: string; name: string }[] }).options.map((o) => [o.id, o.name]));
		expect(open().shown().map((row) => (row.cells.col_name as string[] | undefined)?.map((id) => names.get(id)))).toEqual([["red", "blue"], ["blue"], ["red"], undefined]);
		expect(engine.reverse({ changeId: "u", author: OWNER, target: "conv" }).result.refused).toEqual([]);
		expect(open().shown().map((row) => row.cells.col_name)).toEqual(["red, blue", "blue", "Red", undefined]);
	});
	it("an open query follows the schema: another filter gives a new revision, a new name none", () => {
		const { world, engine, edit } = table();
		const { query, message } = engine.openQuery("v", { query: { viewId: "viw_table" }, windows: [{ from: 0, to: 10 }] });
		expect(message.windows[0]!.rows).toHaveLength(5);
		edit([{ op: "column.update", columnId: "col_num", name: "N" }]);
		expect(query.others()).toEqual([]);
		edit([{ op: "view.update", viewId: "viw_table", settings: { filter: { columnId: "col_name", type: "text", op: "is", value: "A" } } }]);
		expect(revisions(query.others())).toMatchObject([{ total: 1, change: { from: message.revision } }]);
		edit([{ op: "column.delete", columnId: "col_check" }, { op: "view.add", view: { id: "viw_two", name: "Two", type: "table", columns: [] } }, { op: "view.delete", viewId: "viw_table" }]);
		expect(query.others()).toEqual([{ t: "table.lost", q: "v" }]);
		expect(world.engine.openQuery("v", { query: { viewId: "viw_two" }, windows: [] }).message.total).toBe(5);
		expect(() => engine.openQuery("v", { query: { viewId: "viw_none" }, windows: [] })).toThrow("does not exist");
	});
});
