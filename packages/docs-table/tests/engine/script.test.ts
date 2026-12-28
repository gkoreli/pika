import { DocumentError } from "@pika/documents";
import type { AgentFilter, AgentRowEdit, CellValue, FilterNode, QueryDefinition, TableQueryInput } from "@pika/documents/table";
import { describe, expect, it, onTestFailed } from "vitest";
import { type AgentTablePatch, PATCH_LIMITS, type RowPages, SCRIPT_LIMITS, TableEngine, type TransactTable } from "../../src/engine/index.ts";
import { columnType, validateCell } from "../../src/index.ts";
import { openDatabase } from "./database.ts";
import { compute, type PlainRow, summarize } from "./naive.ts";
import { Client, COLUMNS, EDITABLE, OWNER, PI, type Random, START, World } from "./world.ts";

const list = <T>(length: number, make: (i: number) => T) => Array.from({ length }, (_, i) => make(i));

function table(rows = 6, pages?: RowPages) {
	const sql = openDatabase();
	const engine = new TableEngine(sql, { now: () => START, ...(pages && { pages }) });
	engine.create({ changeId: "create", author: OWNER }, {
		revision: 1, columns: COLUMNS, primaryColumnId: "col_name",
		views: [
			{ id: "viw_all", name: "All", type: "table", columns: [] },
			{ id: "viw_todo", name: "Todo", type: "table", columns: [], filter: { columnId: "col_sel", type: "select", op: "any_of", value: ["opt_todo"] } },
		],
	});
	engine.edit({ changeId: "fill", author: OWNER, ops: [{ op: "rows.insert", rows: list(rows, (i) => ({ rowId: `row_${i}n`, cells: { col_name: `n${i}`, col_num: i, col_sel: i % 2 ? "opt_todo" : "opt_done" } })), place: "start" }] });
	let n = 0;
	const run = <T>(script: (t: TransactTable) => T, more: { changeId?: string; expectedRevision?: number; dryRun?: boolean } = {}) => engine.transact({ changeId: `s${++n}`, author: PI, turnId: "t", ...more }, script);
	const mine = (rowId: string, cells: Record<string, CellValue>) => expect(engine.edit({ changeId: `m${++n}`, author: OWNER, ops: [{ op: "cells.set", rows: [{ rowId, cells }] }] }).result.ok).toBe(true);
	const undo = (target: string) => engine.reverse({ changeId: `u${++n}`, author: OWNER, target }).result;
	const cells = (column: string) => engine.rowMessages(list(rows, (i) => `row_${i}n`)).map((m) => m.row?.cells[column] ?? null);
	const marks = () => engine.rowMessages(list(rows, (i) => `row_${i}n`)).map((m) => m.row?.marks ?? {});
	const state = () => [engine.schema, engine.revision, engine.query({}), engine.versions(), engine.historyBytes()];
	return { sql, engine, run, mine, undo, cells, marks, state };
}
const patch = (where: AgentTablePatch["where"], set: AgentTablePatch["set"], expectedCount?: number): AgentTablePatch => ({ where, set, ...(expectedCount !== undefined && { expectedCount }) });
const num = (op: string, value: number): AgentFilter => ({ column: "Number", op, value });

describe("patches", () => {
	it("set constants where a filter, a search, a view, or all of them match, and are taken back as one", () => {
		const { engine, run, cells, undo } = table();
		const { result } = run((t) => t.patch([
			patch({ filter: num("lt", 2) }, { Name: "low", Tags: ["later"] }, 2),
			patch({ search: "N5" }, { Due: "2026-01-02" }),
			patch({ view: "Todo", filter: num("gt", 1) }, { Done: true, Number: null }),
			patch("all", { Status: "Fresh" }),
		], { createOptions: true }));
		expect(result).toEqual({ revision: expect.any(Number), ok: true, value: [{ matched: 2, changed: 2 }, { matched: 1, changed: 1 }, { matched: 2, changed: 2 }, { matched: 6, changed: 6, createdOptions: [{ column: "Status", name: "Fresh" }] }] });
		expect(cells("col_name")).toEqual(["low", "low", "n2", "n3", "n4", "n5"]);
		expect(cells("col_num")).toEqual([0, 1, 2, null, 4, null]);
		expect(cells("col_check")).toEqual([null, null, null, true, null, true]);
		expect(engine.summarize({ filter: { column: "Status", op: "any_of", value: ["Fresh"] }, summaries: [{ kind: "count" }] }).total).toEqual([6]);
		expect(undo("s1").refused).toEqual([]);
		expect([cells("col_name"), cells("col_num"), cells("col_sel")]).toEqual([list(6, (i) => `n${i}`), list(6, (i) => i), list(6, (i) => (i % 2 ? "opt_todo" : "opt_done"))]);
		expect(engine.schema.columns).toEqual(COLUMNS);
	});
	it("run in order, each on what the one before left, and the later value wins", () => {
		const { run, cells } = table();
		const { result } = run((t) => {
			const first = t.patch([patch({ filter: num("lt", 3) }, { Number: 10 }), patch({ filter: num("gte", 10) }, { Number: 20 })]);
			t.editRows([{ update: "row_0n", cells: { Number: 30 }, expected: { Number: 20 } }]);
			return [first, t.patch([patch({ filter: num("eq", 20) }, { Number: 40 })])];
		});
		expect(result).toEqual({ revision: expect.any(Number), ok: true, value: [[{ matched: 3, changed: 3 }, { matched: 3, changed: 3 }], [{ matched: 2, changed: 2 }]] });
		expect(cells("col_num")).toEqual([30, 40, 40, 3, 4, 5]);
	});
	it("refuse what would change the whole table by mistake, and everything else that is wrong", () => {
		const { run, state } = table();
		const before = state();
		const bad: [unknown, string][] = [
			[{ where: {}, set: { Number: 1 } }, "invalid_operation"],
			[{ set: { Number: 1 } }, "invalid_operation"],
			[patch({ filter: { op: "and", filters: [{ op: "or", filters: [] }] } }, { Number: 1 }), "invalid_operation"],
			[patch({ search: "" }, { Number: 1 }), "invalid_operation"],
			[patch({ view: "All" }, { Number: 1 }), "invalid_operation"],
			[{ where: { filtr: {} , search: "n" }, set: { Number: 1 } }, "invalid_operation"],
			[patch({ filter: { column: "Number", op: "eq" } }, { Number: 1 }), "invalid_request"],
			[patch("all", {}), "invalid_operation"],
			[patch("all", { Created: 1 }), "invalid_operation"],
			[patch("all", { Status: "Fresh" }), "invalid_operation"],
			[patch("all", { None: 1 }), "address_not_found"],
			[null, "invalid_request"],
		];
		for (const [given, code] of bad) {
			const { result, touched } = run((t) => t.patch([patch({ filter: num("eq", 0) }, { Number: 7 }), given as AgentTablePatch]));
			expect(result, JSON.stringify(given)).toMatchObject({ ok: false, part: "patches", call: 0, index: 1, code });
			expect(touched).toBeUndefined();
		}
		expect(run((t) => t.patch([patch({ filter: num("lt", 2) }, { Number: 7 }, 3)])).result).toEqual({ revision: expect.any(Number), ok: false, part: "patches", call: 0, index: 0, code: "conflict", message: "2 rows match, not 3", matched: 2 });
		expect(state()).toEqual(before);
	});
	it("in blocks: revert keeps what the owner changed since, marks and places are per cell", () => {
		const { engine, run, mine, undo } = table(0);
		const rows = 6_000;
		engine.edit({ changeId: "many", author: OWNER, ops: [{ op: "rows.insert", rows: list(rows, (i) => ({ rowId: `row_x${i}`, cells: { col_num: i % 10, col_name: "a" } })), place: "start" }] });
		const id = run((t) => t.patch([patch("all", { Number: 3, Done: true })])).changeId;
		const row = (i: number) => engine.rowMessages([`row_x${i}`])[0]!.row!;
		expect([row(3).marks, row(4).marks]).toEqual([{ col_check: id }, { col_num: id, col_check: id }]);
		expect(engine.placesOf(id, 3)).toEqual(["row:row_x0/col_num", "row:row_x0/col_check", "row:row_x1/col_num"]);
		mine("row_x4", { col_num: 99 });
		expect(row(4).marks).toEqual({ col_check: id });
		expect(undo(id)).toEqual({ changeId: expect.any(String), undone: rows + rows * 0.9 - 1, refused: [{ op: 1, rowId: "row_x4", columnId: "col_num", code: "conflict", message: expect.any(String), current: 99 }] });
		expect([row(4), row(5)].map(({ cells, marks }) => [cells.col_num, cells.col_check, marks])).toEqual([[99, undefined, undefined], [5, undefined, undefined]]);
		const again = run((t) => t.patch([patch("all", { Number: 3 })])).changeId;
		engine.keep(again);
		expect([row(5).marks, engine.change(again)!.state]).toEqual([undefined, "kept"]);
	});
});

describe("one change", () => {
	it("reads what it wrote, columns, options, sorts, and pages of a query included", () => {
		const { engine, run, undo } = table();
		const { schema } = engine;
		const { result } = run((t) => {
			// Sort key and search text exist before the writes.
			t.query({ sorts: [{ column: "Name" }], search: "n" });
			t.editSchema([{ op: "add_column", name: "Score", type: "number" }]);
			t.patch([patch({ filter: num("gt", 3) }, { Score: 5, Name: "Zürich" }), patch({ filter: num("eq", 0) }, { Name: "张三" })]);
			t.editRows([{ insert: { Name: "Abc", Score: 1 } }]);
			const first = t.query({ sorts: [{ column: "Name" }], columns: ["Name"], limit: 3 });
			const same = t.query({ sorts: [{ column: "Name" }], columns: ["Name"], limit: 3, cursor: first.next! });
			t.patch([patch("all", { Done: true })]);
			const other = t.query({ sorts: [{ column: "Name" }], columns: ["Name"], limit: 3, cursor: first.next! });
			t.editRows([{ delete: "row_1n", expected: { Name: "n1" } }]);
			const moved = t.query({ sorts: [{ column: "Name" }], columns: ["Name"], limit: 3, cursor: first.next! });
			return {
				names: [first, same].flatMap((page) => page.rows.map((row) => row.cells.Name!)), since: [same, other, moved].map((page) => page.changedSince ?? false),
				found: t.query({ search: "zurich" }).total, sums: t.summarize({ summaries: [{ kind: "sum", column: "Score" }] }).total, rows: t.describe().rows, one: t.row({ row: "row_5n" }).row.cells.Score!,
			};
		});
		expect(result).toEqual({ revision: expect.any(Number), ok: true, value: { names: ["Abc", "n1", "n2", "n3", "Zürich", "Zürich"], since: [false, false, true], found: 2, sums: [11], rows: 6, one: 5 } });
		expect(undo("s1").refused).toEqual([]);
		expect(engine.schema.columns).toEqual(schema.columns);
		expect(engine.query({}).total).toBe(6);
	});
	it("a cell written several times goes back to the value before the change, or stays when somebody changed it", () => {
		const twice = (t: TransactTable) => {
			t.patch([patch("all", { Number: 100 }), patch("all", { Number: 200 })]);
			t.editRows([{ update: "row_5n", cells: { Number: 5 }, expected: { Number: 200 } }]);
		};
		const { engine, run, mine, undo, cells, marks } = table();
		run(twice);
		// Back at its old value: not marked.
		expect(marks()).toEqual([...list(5, () => ({ col_num: "s1" })), {}]);
		// The value in the middle is not what the change left.
		mine("row_0n", { col_num: 100 });
		mine("row_1n", { col_num: 1 });
		mine("row_2n", { col_num: 8 });
		const result = undo("s1");
		expect(result.refused.map((r) => [r.rowId, r.current]).sort()).toEqual([["row_0n", 100], ["row_2n", 8]]);
		expect(cells("col_num")).toEqual([100, 1, 8, 3, 4, 5]);
		expect(engine.reverse({ changeId: "redo", author: OWNER, target: result.changeId }).result.refused).toEqual([]);
		expect(cells("col_num")).toEqual([100, 1, 8, 200, 200, 5]);
	});
	it("an option of the middle that is gone does not matter; the one before the change does", () => {
		const { engine, run, undo, cells } = table();
		run((t) => t.patch([patch("all", { Status: "later" }), patch("all", { Status: "Döing" })]));
		const remove = (optionId: string) => engine.edit({ changeId: optionId, author: OWNER, ops: [{ op: "option.delete", columnId: "col_sel", optionId }] });
		remove("opt_later");
		remove("opt_todo");
		const { undone, refused } = undo("s1");
		expect([undone, refused.map((r) => [r.rowId, r.current]).sort()]).toEqual([3, [1, 3, 5].map((i) => [`row_${i}n`, "opt_doing"])]);
		expect(cells("col_sel")).toEqual(list(6, (i) => (i % 2 ? "opt_doing" : "opt_done")));
	});
	it("rows added, edited, and converted in one change go again", () => {
		const { engine, run, undo } = table();
		const before = engine.query({});
		const { result } = run((t) => {
			const { rows } = t.editRows([{ insert: { Name: "7", Number: 1 } }, { insert: { Name: "8" } }]);
			t.editRows([{ update: rows[0]!.row, cells: { Number: 2 }, expected: { Number: 1 } }, { delete: rows[1]!.row, expected: { Name: "8" } }]);
			t.editSchema([{ op: "convert_column", column: "Number", type: "text" }]);
			t.patch([patch({ filter: { column: "Number", op: "is", value: "2" } }, { Number: "two" })]);
			return t.query({ filter: { column: "Number", op: "contains", value: "TWO" } }).total;
		});
		expect(result).toEqual({ revision: expect.any(Number), ok: true, value: 2 });
		expect(undo("s1").refused).toEqual([]);
		expect(engine.query({}).rows.map((row) => [row.id, row.cells.Name, row.cells.Number])).toEqual(before.rows.map((row) => [row.id, row.cells.Name, row.cells.Number]));
	});
	it("asks for a new look when the change itself wrote into a column it converts", () => {
		const { engine, run } = table();
		const convert = (token?: string) => ({ op: "convert_column", column: "Name", type: "number", ...(token && { token }) }) as const;
		const ask = (value: string, token?: string) => run((t) => {
			t.patch([patch({ filter: num("lt", 2) }, { Name: value })]);
			t.editSchema([convert(token)]);
		}).result;
		const outside = engine.previewColumnChange("col_name", { type: "number", options: {} }).token;
		expect(ask("12", outside)).toMatchObject({ ok: false, part: "schema", call: 1, code: "conflict" });
		const asked = ask("12");
		if (asked.ok || asked.part !== "schema") throw new Error("not refused");
		expect(asked.preview).toMatchObject({ converted: 2, lost: 4 });
		expect(ask("other", asked.preview!.token)).toMatchObject({ ok: false, code: "conflict" });
		expect(ask("12", asked.preview!.token).ok).toBe(true);
	});
	it("counts the limits over all calls", () => {
		const { engine, run, state } = table();
		const before = state();
		const insert = (count: number) => list(count, (): AgentRowEdit => ({ insert: { Name: "x" } }));
		expect(run((t) => { t.editRows(insert(SCRIPT_LIMITS.rows - 1)); t.editRows(insert(2)); }).result).toMatchObject({ ok: false, part: "call", call: 1, code: "too_large" });
		const add = (n: number) => list(n, (i) => ({ op: "update_column", column: "Number", name: `N${i}` }) as const);
		expect(run((t) => { t.editSchema([{ op: "update_column", column: "Name", name: "M" }]); t.editSchema(add(100)); }).result).toMatchObject({ ok: false, part: "call", call: 1, code: "too_large" });
		expect(run((t) => list(PATCH_LIMITS.patches + 1, () => t.patch([patch("all", { Number: 1 })]))).result).toMatchObject({ ok: false, part: "call", call: PATCH_LIMITS.patches, code: "too_large" });
		expect(run((t) => t.editRows([])).result).toMatchObject({ ok: false, part: "call", code: "invalid_request" });
		expect(state()).toEqual(before);
		expect(engine.rowCount).toBe(6);
	});
	it("bounds the cells of all patches together", () => {
		const world = new World(1);
		const { engine } = world;
		const rows = 10_000;
		engine.edit({ changeId: "many", author: OWNER, ops: [{ op: "rows.insert", rows: list(rows, (i) => ({ rowId: `row_x${i}`, cells: {} })), place: "start" }] });
		const fits = Math.floor(PATCH_LIMITS.cells / rows);
		const { result } = engine.transact({ changeId: "p", author: PI }, (t) => list(fits + 1, () => t.patch([patch("all", { Done: false })])));
		expect(result).toMatchObject({ ok: false, part: "patches", call: fits, index: 0, code: "too_large", matched: rows });
	});
	it("a refusal ends it, whatever the script makes of it, and says where", () => {
		const { engine, run, state } = table();
		const before = state();
		let caught: unknown;
		const { result, touched } = run((t) => {
			t.editSchema([{ op: "add_column", name: "Score", type: "number" }]);
			try {
				t.editRows([1, 2, 3].map((i) => ({ update: `row_${i}n`, cells: { Score: 1 }, expected: { Score: null, Number: i === 2 ? 2 : 0 } })));
			} catch (error) {
				caught = error;
			}
			expect(() => t.query({})).toThrow("2 row edits were refused");
			return "done";
		});
		expect(caught).toBeInstanceOf(DocumentError);
		expect(result).toMatchObject({ ok: false, part: "rows", call: 1, refused: [{ index: 0, row: "row_1n", conflicts: [{ current: 1 }] }, { index: 2, row: "row_3n", conflicts: [{ current: 3 }] }] });
		expect(touched).toBeUndefined();
		expect(state()).toEqual(before);
		// A failed read is no refusal, and the script may go on.
		expect(run((t) => {
			expect(() => t.query({ columns: ["None"] })).toThrow("no column");
			t.patch([patch("all", { Number: 1 })]);
		}).result.ok).toBe(true);
		expect(engine.change("s1")).toBeUndefined();
	});
	it("an id counts once, a change of the table is noticed, and a dry run leaves nothing", () => {
		const { engine, run, mine, state } = table();
		let runs = 0;
		const script = (t: TransactTable) => {
			runs++;
			return t.patch([patch("all", { Number: 1 })])[0]!.changed;
		};
		const { revision } = engine;
		const before = state();
		expect(run(script, { changeId: "x", expectedRevision: revision, dryRun: true })).toEqual({ changeId: "x", result: { revision: expect.any(Number), ok: true, value: 5 } });
		expect([state(), engine.change("x")]).toEqual([before, undefined]);
		expect(run(script, { changeId: "x", expectedRevision: revision }).result).toEqual({ revision: expect.any(Number), ok: true, value: 5 });
		mine("row_0n", { col_num: 9 });
		expect(run(script, { changeId: "x", expectedRevision: revision })).toEqual({ changeId: "x", result: { revision: expect.any(Number), ok: true, value: 5 } });
		expect(run(script, { changeId: "x", dryRun: true }).result).toEqual({ revision: expect.any(Number), ok: true, value: 1 });
		expect(runs).toBe(3);
		expect(run(script, { changeId: "y", expectedRevision: revision }).result).toMatchObject({ ok: false, part: "revision", revision: engine.revision });
		expect(runs).toBe(3);
	});
	it("a script that only reads is no change, but what the host stored in it stays", () => {
		const { sql, engine, run } = table();
		sql.exec("CREATE TABLE replies (id TEXT)");
		const { revision } = engine;
		const { result, touched } = run((t) => {
			sql.exec("INSERT INTO replies VALUES ('r')");
			return t.query({ sorts: [{ column: "Name" }] }).total;
		}, { changeId: "read" });
		expect([result, touched, engine.revision, engine.change("read")]).toEqual([{ revision: expect.any(Number), ok: true, value: 6 }, undefined, revision, undefined]);
		expect([...sql.exec("SELECT * FROM replies")]).toHaveLength(1);
		expect(() => run(() => sql.exec("INSERT INTO replies VALUES ('s')") && Promise.resolve(1))).toThrow("synchronous");
		expect([...sql.exec("SELECT * FROM replies")]).toHaveLength(1);
		let kept: TransactTable | undefined;
		run((t) => void (kept = t));
		expect(() => kept!.describe()).toThrow("ended");
		expect(() => run(() => engine.edit({ changeId: "inner", author: OWNER, ops: [{ op: "rows.delete", rowIds: ["row_0n"] }] }))).toThrow("inside another");
	});
	it("tells the host when pages it wrote are gone", () => {
		let gone = 0;
		const { run } = table(3, { read: () => undefined, create: () => {}, contentOf: () => new Uint8Array(), put: () => {}, lastWriter: () => undefined, edit: () => true, rolledBack: () => void gone++ });
		const write = (t: TransactTable) => t.editRows([{ page: "row_0n", ops: [{ op: "write" }] }]);
		run(write);
		expect(gone).toBe(0);
		run(write, { dryRun: true });
		expect(gone).toBe(1);
		expect(() => run((t) => { write(t); throw new Error("script"); })).toThrow("script");
		expect(gone).toBe(2);
		run((t) => { write(t); t.editRows([]); });
		expect(gone).toBe(3);
		run((t) => t.editRows([]));
		expect(gone).toBe(3);
	});
});

describe("rows by position", () => {
	const columns = ["Name", "Number", "Status", "Due", "Done"];
	it("read as in a file, with options and a column made in the same change, at their place", () => {
		const { engine, run, undo } = table(3);
		const { result } = run((t) => {
			t.editSchema([{ op: "add_column", name: "Score", type: "number" }]);
			const made = t.insertRows({
				columns: [...columns, "Score"], after: "row_0n", createOptions: true, conventions: { decimal: ",", dateOrder: "dmy" },
				rows: [["a", "1.234,50", "to do", "03/04/2026", "yes", 1], ["b", null, "Fresh", null, false, "2,5"], ["", 7, "FRESH", { start: "2026-01-01" }, null, null]],
			});
			return { ...made, sum: t.summarize({ summaries: [{ kind: "sum", column: "Score" }] }).total[0]! };
		});
		if (!result.ok) throw new Error(JSON.stringify(result));
		expect(result.value).toMatchObject({ invalidCells: 0, invalid: [], createdOptions: [{ column: "Status", name: "Fresh" }], sum: 3.5 });
		const { rows } = engine.query({ columns: [...columns, "Score"] });
		expect(rows.map((row) => row.id)).toEqual(["row_0n", ...result.value.rowIds, "row_1n", "row_2n"]);
		expect(rows.slice(1, 4).map((row) => row.cells)).toEqual([
			{ Name: "a", Number: 1234.5, Status: "To do", Due: "2026-04-03", Done: true, Score: 1 }, { Name: "b", Status: "Fresh", Score: 2.5 }, { Number: 7, Status: "Fresh", Due: "2026-01-01" },
		]);
		expect(engine.rowMessages([result.value.rowIds[0]!])[0]!.row!.insertedBy).toBe("s1");
		expect(undo("s1").refused).toEqual([]);
		expect([engine.rowCount, engine.schema.columns]).toEqual([3, COLUMNS]);
		const before = run((t) => t.insertRows({ columns: ["Name"], rows: [["x"], ["y"]], before: "row_0n" })).result;
		const end = run((t) => t.insertRows({ columns: ["Name"], rows: [["z"]] })).result;
		expect([before.ok, end.ok, engine.query({}).rows.map((row) => row.cells.Name)]).toEqual([true, true, ["x", "y", "n0", "n1", "n2", "z"]]);
	});
	it("cells that cannot be read refuse everything, or stay empty and are named", () => {
		const { engine, run, state } = table(1);
		const before = state();
		const rows = [["a", "1,5", "To do", "03/04/2026", "maybe"], ["b", "2", "None", "2026-01-01", "no"]];
		const refused = run((t) => t.insertRows({ columns, rows })).result;
		if (refused.ok || refused.part !== "cells") throw new Error("not refused");
		expect(refused).toMatchObject({ call: 0, code: "invalid_operation", invalidCells: 4 });
		expect(refused.invalid.map((cell) => [cell.row, cell.column, cell.text])).toEqual([[0, "Number", "1,5"], [0, "Due", "03/04/2026"], [0, "Done", "maybe"], [1, "Status", "None"]]);
		expect(state()).toEqual(before);
		const kept = run((t) => t.insertRows({ columns, rows, invalid: "empty" })).result;
		if (!kept.ok) throw new Error("refused");
		expect([kept.value.invalidCells, kept.value.invalid]).toEqual([4, refused.invalid]);
		expect(engine.query({ columns }).rows.slice(1).map((row) => row.cells)).toEqual([{ Name: "a", Status: "To do" }, { Name: "b", Number: 2, Due: "2026-01-01" }]);
		const many = run((t) => t.insertRows({ columns: ["Number"], rows: list(150, () => ["x"]), invalid: "empty" })).result;
		expect(many.ok && [many.value.invalidCells, many.value.invalid.length]).toEqual([150, 100]);
	});
	it("refuses what is wrong as a whole, and has a limit of its own", () => {
		const { run, state } = table(1);
		const before = state();
		const bad: [object, string][] = [
			[{ columns: [], rows: [[]] }, "invalid_operation"], [{ columns: ["Name", "col_name"], rows: [["a", "b"]] }, "invalid_operation"], [{ columns: ["None"], rows: [["a"]] }, "address_not_found"],
			[{ columns: ["Created"], rows: [[null]], invalid: "empty" }, "invalid_operation"], [{ columns: ["Name"], rows: [["a", "b"]] }, "invalid_operation"], [{ columns: ["Name"], rows: ["ab"] }, "invalid_operation"],
			[{ columns: ["Name"], rows: [["a"]], after: "row_none" }, "address_not_found"], [{ columns: ["Name"], rows: [["a"]], invalid: "skip" }, "invalid_operation"], [{ columns: ["Name"], rows: [] }, "invalid_request"],
			[{ columns: ["Name"], rows: list(300, () => ["x".repeat(30_000)]) }, "too_large"], [{ columns: ["Name"], rows: list(SCRIPT_LIMITS.insertedRows + 1, () => ["x"]) }, "too_large"],
		];
		for (const [input, code] of bad) expect(run((t) => t.insertRows(input as never)).result, code).toMatchObject({ ok: false, part: "call", call: 0, code });
		expect(state()).toEqual(before);
		const both = run((t) => {
			t.insertRows({ columns: ["Name"], rows: list(SCRIPT_LIMITS.insertedRows, () => ["x"]) });
			t.editRows(list(SCRIPT_LIMITS.rows, (): AgentRowEdit => ({ insert: { Name: "x" } })));
			return t.describe().rows;
		}, { dryRun: true });
		expect(both.result).toEqual({ revision: expect.any(Number), ok: true, value: 1 + SCRIPT_LIMITS.insertedRows + SCRIPT_LIMITS.rows });
		expect(state()).toEqual(before);
	});
	it("a full table takes no more, and nothing of the change stays", () => {
		const engine = new TableEngine(openDatabase(), { now: () => START });
		engine.seed({ rows: 99_998, columns: 2 });
		const add = (count: number) => engine.transact({ changeId: `add${count}`, author: PI }, (t) => t.insertRows({ columns: ["Name"], rows: list(count, () => ["x"]) }).rowIds.length).result;
		expect(add(3)).toMatchObject({ ok: false, part: "call", code: "too_large" });
		expect(engine.rowCount).toBe(99_998);
		expect(add(2)).toEqual({ revision: expect.any(Number), ok: true, value: 2 });
	});
	it("a revert leaves the rows that the owner edited since", () => {
		const { engine, run, mine, undo } = table(2);
		const { result } = run((t) => t.insertRows({ columns: ["Name", "Number"], rows: list(500, (i) => [`x${i}`, i / 3]) }).rowIds);
		if (!result.ok) throw new Error("refused");
		const [a, b] = [result.value[3]!, result.value[499]!];
		mine(a, { col_num: 7 });
		mine(b, { col_check: true });
		expect(undo("s1").refused.map((r) => [r.rowId, r.code]).sort()).toEqual([[a, "conflict"], [b, "conflict"]].sort());
		expect(engine.query({}).rows.map((row) => row.id)).toEqual(["row_0n", "row_1n", a, b]);
	});
});

// -------------------------------------------------------------------- random

const FILTERED = EDITABLE.filter((column) => column.type !== "file" && column.type !== "link");
function condition(random: Random): { asked: AgentFilter; plain: FilterNode } {
	const column = random.pick(FILTERED);
	const op = random.pick(columnType(column.type).operators);
	const value = (): CellValue | undefined => {
		if (op.includes("empty")) return undefined;
		if (["any_of", "none_of", "all_of"].includes(op)) return random.some(["opt_todo", "opt_doing", "opt_done"], 2);
		if (column.type === "text") return random.pick(["zurich", "É", "京", "a", "1"]);
		if (column.type === "checkbox") return random.chance(0.5);
		if (column.type === "number") return random.pick([0, 1, 1234.5, -5]);
		return random.pick(["2026-03-28", "2026-03-29", "2026-04-01"]);
	};
	const operand = value();
	const rest = { op, ...(operand !== undefined && { value: operand }) };
	return { asked: { column: column.id, ...rest }, plain: { columnId: column.id, type: column.type, ...rest } as FilterNode };
}
const stored = (columnId: string, value: CellValue): CellValue => {
	const result = validateCell(COLUMNS.find((c) => c.id === columnId)!, value);
	if (!result.ok) throw new Error(result.refusal.message);
	return result.value;
};
const same = (a: CellValue | undefined, b: CellValue | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const content = (rows: PlainRow[]) => rows.map(({ id, cells: { col_edit: _at, col_editby: _by, ...cells } }) => ({ id, cells }));

/** A script of random writes and reads; every read is compared with the plain rows. */
function script(world: World, t: TransactTable): void {
	const { random } = world;
	const matching = (plain: FilterNode | undefined) => compute(world.columns, world.rows, { definition: plain ? { filter: plain } : {} }, world.now).rows;
	for (let i = 3 + random.int(10); i > 0; i--) {
		const kind = random.int(7);
		if (kind <= 1) {
			const patches = list(1 + random.int(3), () => ({ ...condition(random), all: random.chance(0.15), cells: random.cells(2) }));
			const wanted = patches.map(({ plain, all, cells }) => {
				const rows = matching(all ? undefined : plain);
				const before = JSON.stringify(rows.map((row) => row.cells));
				let changed = 0;
				for (const row of rows) {
					if (Object.entries(cells).some(([id, value]) => !same(row.cells[id], stored(id, value)))) changed++;
					world.set(row, cells, PI);
				}
				expect(changed === 0).toBe(before === JSON.stringify(rows.map((row) => row.cells)));
				return { matched: rows.length, changed };
			});
			expect(t.patch(patches.map(({ asked, all, cells }) => patch(all ? "all" : { filter: asked }, cells)))).toEqual(wanted);
		} else if (kind === 2 && world.rows.length > 0) {
			const rows = random.some(world.rows, 4);
			const edits = rows.map((row): AgentRowEdit => {
				const cells = random.cells();
				return { update: row.id, cells, expected: Object.fromEntries(Object.keys(cells).map((id) => [id, row.cells[id] ?? null])) };
			});
			t.editRows(edits);
			for (const [k, row] of rows.entries()) world.set(row, (edits[k] as { cells: Record<string, CellValue> }).cells, PI);
		} else if (kind === 3) {
			const at = random.chance(0.6) && world.rows.length > 0 ? random.pick(world.rows).id : null;
			const rows = list(1 + random.int(3), () => random.cells(5));
			const made = t.editRows(rows.map((insert) => ({ insert, ...(at !== null && { after: at }) })));
			world.put(made.rows.map(({ row }, k) => world.make(row, rows[k]!, PI)), { after: at, before: null });
		} else if (kind === 4 && world.rows.length > 4) {
			const rows = random.some(world.rows, 2);
			t.editRows(rows.map((row) => ({ delete: row.id, expected: { col_name: row.cells.col_name ?? null } })));
			world.rows = world.rows.filter((row) => !rows.includes(row));
		} else {
			const { asked, plain } = condition(random);
			const sorts = random.some(FILTERED, 2).map((column) => ({ columnId: column.id, direction: random.pick(["asc", "desc"] as const) }));
			const search = random.chance(0.3) ? random.pick(["zurich", "京", "1,234", "a"]) : undefined;
			const definition: QueryDefinition = { filter: plain, sorts };
			const input: TableQueryInput & { definition: QueryDefinition } = { definition, ...(search && { search }) };
			const expected = compute(world.columns, world.rows, input, world.now);
			const got = t.query({ filter: asked, sorts: sorts.map(({ columnId, direction }) => ({ column: columnId, direction })), ...(search && { search }) });
			expect(got.rows.map((row) => row.id), JSON.stringify(input)).toEqual(expected.ids);
			const count = summarize(COLUMNS[0]!, "filled", expected.rows);
			expect(t.summarize({ filter: asked, ...(search && { search }), summaries: [{ kind: "count" }, { kind: "filled", column: "col_name" }] }).total).toEqual([expected.ids.length, count]);
		}
	}
}

const SEEDS = process.env.PIKA_TABLE_SEED ? [Number(process.env.PIKA_TABLE_SEED)] : list(Number(process.env.PIKA_TABLE_SEEDS ?? 40), (i) => 9_000 + i);
describe("random scripts agree with plain rows, and leave nothing when they are taken back", () => {
	it.each(SEEDS)("seed %i", (seed) => {
		onTestFailed(() => console.error(`repeat with PIKA_TABLE_SEED=${seed}`));
		const world = new World(seed);
		const { engine, random, sql } = world;
		const rows = list(12, () => ({ rowId: world.newRowId(), cells: random.cells(8) }));
		engine.edit({ changeId: "fill", author: OWNER, ops: [{ op: "rows.insert", rows, place: "start" }] });
		world.put(rows.map((row) => world.make(row.rowId, row.cells, OWNER)), "start");
		const client = new Client(world, "q", { definition: { filter: condition(random).plain, sorts: [{ columnId: random.pick(FILTERED).id, direction: "asc" }] } });
		const right = () => {
			client.receive(client.query.others());
			client.apply();
			expect(client.ids).toEqual(compute(world.columns, world.rows, client.input, world.now).ids);
			expect(client.shown().map((row) => row.cells)).toEqual(client.ids.map((id) => world.byId(id).cells));
		};
		for (let round = 0; round < 8; round++) {
			world.now += 60_000;
			const before = world.copy();
			const outcome = random.pick(["keep", "revert", "revert", "throw", "refuse", "dry"] as const);
			const changeId = world.newChangeId();
			const make = () => engine.transact({ changeId, author: PI, dryRun: outcome === "dry" }, (t) => {
				script(world, t);
				if (outcome === "throw") throw new Error("script");
				if (outcome === "refuse") t.editRows([{ update: "row_none", cells: {}, expected: {} }]);
			});
			const attempt = () => {
				if (outcome !== "throw") return make().result;
				expect(make).toThrow("script");
				return undefined;
			};
			const state = [engine.revision, client.revision, client.ids];
			if (outcome === "throw" || outcome === "refuse" || outcome === "dry") {
				if (random.chance(0.5)) attempt();
				// The host rolls its own transaction back too, and does not call `reset`.
				else expect(() => sql.transaction(() => { attempt(); throw new Error("host"); })).toThrow("host");
				world.rows = before;
				expect(client.query.others()).toEqual([]);
				expect([engine.revision, client.query.revision, client.ids]).toEqual(state);
				const [some] = client.ids;
				if (some !== undefined) expect(client.query.indexOf(client.revision, some)).toEqual({ rowId: some, index: 0 });
				right();
				continue;
			}
			expect(attempt()!.ok).toBe(true);
			right();
			const old = new Map(before.map((row) => [row.id, row]));
			// Marked is exactly what differs from before the change.
			for (const row of world.rows) {
				const was = old.get(row.id);
				if (!was) continue;
				const marks = Object.entries(engine.rowMessages([row.id])[0]!.row!.marks ?? {}).filter(([, by]) => by === changeId).map(([id]) => id);
				expect(marks.sort()).toEqual(EDITABLE.map((c) => c.id).filter((id) => !same(was.cells[id], row.cells[id])).sort());
			}
			if (outcome === "keep") continue;
			// The owner changes some cells of rows that were there before.
			const left = world.copy();
			const touched = new Map<string, CellValue>();
			for (const row of random.some(world.rows.filter((r) => old.has(r.id)), 3)) {
				const cells = random.cells(2);
				for (const [id, value] of Object.entries(cells)) if (!same(row.cells[id], stored(id, value))) touched.set(`${row.id}/${id}`, stored(id, value));
				world.set(row, cells, OWNER);
				engine.edit({ changeId: world.newChangeId(), author: OWNER, ops: [{ op: "cells.set", rows: [{ rowId: row.id, cells }] }] });
			}
			const { refused } = engine.reverse({ changeId: world.newChangeId(), author: OWNER, target: changeId }).result;
			const conflicts: string[] = [];
			for (const row of before) {
				for (const { id } of EDITABLE) {
					const mine = touched.get(`${row.id}/${id}`);
					if (mine === undefined) continue;
					const differs = !same(left.find((r) => r.id === row.id)!.cells[id], row.cells[id]);
					if (!same(mine, row.cells[id]) && differs) conflicts.push(`${row.id}/${id}`);
					if (mine === null) delete row.cells[id];
					else row.cells[id] = mine;
				}
			}
			expect(refused.map((r) => `${r.rowId}/${r.columnId}`).sort()).toEqual(conflicts.sort());
			const now = engine.openQuery("now", { query: { definition: {} }, windows: [{ from: 0, to: 500 }] });
			now.query.close();
			const shown = now.message.windows[0]!.rows.map(({ id, cells }) => ({ id, cells: { ...cells } }));
			expect(content(shown)).toEqual(content(before));
			world.rows = shown;
			right();
		}
	});
});
