import { type AgentOp, DocumentError } from "@pika/documents";
import type { AgentRowEdit, AgentSchemaEdit } from "@pika/documents/table";
import { describe, expect, it } from "vitest";
import { type RowPages, TableEngine } from "../../src/engine/index.ts";
import { openDatabase } from "./database.ts";
import { COLUMNS, OWNER, PI, START, World } from "./world.ts";

function table() {
	const sql = openDatabase();
	sql.exec("CREATE TABLE pages (id TEXT PRIMARY KEY, text TEXT)");
	const read = (id: string) => [...sql.exec("SELECT text FROM pages WHERE id = ?", id)][0]?.text as string | undefined;
	const write = (id: string, text: string) => void sql.exec("INSERT INTO pages VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET text = excluded.text", id, text);
	let rolledBack = 0;
	const pages: RowPages = {
		read: (id) => ({ content: read(id)! }),
		create: write,
		contentOf: (id) => new TextEncoder().encode(read(id)!),
		put: (id, content) => write(id, new TextDecoder().decode(content)),
		lastWriter: () => undefined,
		edit(id, ops: AgentOp[]) {
			if (ops[0]!.op !== "write") throw new DocumentError("invalid_operation", "Only write");
			write(id, String(ops[0]!.text));
			return ops[0]!.text !== "";
		},
		rolledBack: () => void rolledBack++,
	};
	const engine = new TableEngine(sql, { now: () => START, pages });
	engine.create({ changeId: "create", author: OWNER }, {
		revision: 1, columns: COLUMNS, primaryColumnId: "col_name",
		views: [{ id: "viw_table", name: "Table", type: "table", columns: [{ columnId: "col_num" }, { columnId: "col_link", hidden: true, width: 70 }], filter: { columnId: "col_sel", type: "select", op: "any_of", value: ["opt_todo"] } }],
	});
	const rows = Array.from({ length: 20 }, (_, i) => ({ rowId: `row_${i}n`, cells: { col_name: `n${i}`, col_num: i, col_sel: i < 5 ? "opt_todo" : "opt_done" } }));
	engine.edit({ changeId: "fill", author: OWNER, ops: [{ op: "rows.insert", rows, place: "start" }] });
	let n = 0;
	const edit = (edits: AgentRowEdit[], createOptions = false) => engine.editRows({ changeId: `a${++n}`, author: PI, turnId: "t", request: { edits, createOptions } }).result;
	const schema = (edits: AgentSchemaEdit[]) => engine.editSchema({ changeId: `a${++n}`, author: PI, turnId: "t", edits }).result;
	return { engine, edit, schema, read, rolledBack: () => rolledBack };
}

describe("reading", () => {
	it("describes columns, options, counts, and views", () => {
		const { rows, columns, views } = table().engine.describe();
		expect(rows).toBe(20);
		expect(columns[0]).toEqual({ id: "col_name", name: "Name", type: "text", primary: true, editable: true, filled: 20 });
		expect(columns[1]).toMatchObject({ settings: { format: "thousands", unit: "kg" }, filled: 20 });
		expect(columns[2]).toMatchObject({ options: ["To do", "Döing", "完成", "later"], optionCount: 4 });
		expect(columns.at(-1)).toMatchObject({ type: "formula", editable: false, settings: { source: "1+1" }, filled: 0 });
		expect(views).toEqual([{ id: "viw_table", name: "Table", type: "table", rows: 5, filter: { column: "Status", op: "any_of", value: ["To do"] } }]);
	});
	it("queries page by page, and says when rows moved in between", () => {
		const { engine } = table();
		const request = { filter: { column: "Number", op: "gte", value: 3 }, sorts: [{ column: "Number", direction: "desc" as const }], columns: ["Name", "Status"], limit: 10 };
		const first = engine.query(request);
		expect(first).toMatchObject({ total: 17, columns: [{ key: "Name", id: "col_name" }, { key: "Status" }] });
		expect(first.rows[0]).toEqual({ id: "row_19n", cells: { Name: "n19", Status: "完成" } });
		const second = engine.query({ ...request, cursor: first.next! });
		expect(second.rows.map((row) => row.cells.Name)).toEqual(["n9", "n8", "n7", "n6", "n5", "n4", "n3"]);
		expect([second.next, second.changedSince]).toEqual([undefined, undefined]);
		engine.edit({ changeId: "x", author: OWNER, ops: [{ op: "rows.delete", rowIds: ["row_18n"] }] });
		expect(engine.query({ ...request, cursor: first.next! }).changedSince).toBe(true);
		expect(() => engine.query({ ...request, limit: 5, search: "x", cursor: first.next! })).toThrow("another request");
		expect(engine.query({ view: "Table" })).toMatchObject({ total: 5, columns: [{ key: "Number" }, { key: "Name" }, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}] });
		expect(() => engine.query({ filter: { column: "Number", op: "near", value: 1 } })).toThrow("cannot be applied");
		expect(() => engine.query({ filter: { column: "Nummer", op: "eq", value: 1 } })).toThrow("no column");
	});
	it("summarizes in all and by group", () => {
		const { engine } = table();
		expect(engine.summarize({ groupBy: "Status", summaries: [{ kind: "count" }, { kind: "sum", column: "Number" }, { kind: "max", column: "Number" }] })).toEqual({
			total: [20, 190, 19], groups: [{ value: "To do", summaries: [5, 10, 4] }, { value: "完成", summaries: [15, 180, 19] }],
		});
		expect(() => engine.summarize({ summaries: [{ kind: "sum" }] })).toThrow("which column");
	});
});

describe("editing rows", () => {
	it("inserts, updates, and deletes in one change, with options and a page", () => {
		const { engine, edit, read } = table();
		const result = edit([
			{ insert: { Name: "new", Status: "Fresh", Tags: ["later", "Hot"], Due: "2026-03-04", Link: "[A](https://a.org)", Done: true }, after: "row_0n", page: "# Hello" },
			{ insert: { Name: "second" }, after: "row_0n" },
			{ update: "row_1n", cells: { Number: 100, Status: null }, expected: { Number: 1, Status: "to do" } },
			{ delete: "row_2n", expected: { Name: "n2" } },
			{ page: "row_3n", ops: [{ op: "write", text: "page" }] },
		], true);
		if (!result.ok) throw new Error(JSON.stringify(result));
		expect(result.createdOptions).toEqual([{ column: "Status", name: "Fresh" }, { column: "Tags", name: "Hot" }]);
		const made = result.rows[0]!.row;
		expect(engine.query({ columns: ["Name"], limit: 5 }).rows.map((row) => row.cells.Name)).toEqual(["n0", "new", "second", "n1", "n3"]);
		const got = engine.row({ row: made });
		expect(got).toMatchObject({ address: `row:${made}`, page: { content: "# Hello" }, row: { hasPage: true, cells: { Status: "Fresh", Tags: ["later", "Hot"], Due: "2026-03-04", Link: "[A](https://a.org)", Done: true, Creator: "Pi" } } });
		// What was read is accepted as expected.
		expect(edit([{ update: made, cells: { Name: "x", Status: null, Tags: null, Due: null, Link: null, Done: null }, expected: got.row.cells }]).ok).toBe(true);
		expect(read("row_3n")).toBe("page");
		expect(engine.change("a1")).toMatchObject({ state: "pending", turnId: "t" });
		expect(engine.placesOf("a1")).toContain(`row:${made}`);
	});
	it("refuses all when one row is refused, and names every one", () => {
		const { engine, edit, read, rolledBack } = table();
		const before = engine.query({});
		const result = edit([
			{ insert: { Name: "never" }, page: "never" },
			{ update: "row_1n", cells: { Number: 5 }, expected: { Number: 2 } },
			{ update: "row_1n", cells: { Number: 5 }, expected: {} },
			{ update: "row_none", cells: {}, expected: {} },
			{ insert: { Status: "Unknown", Due: "03/04/2026", Created: 1 } },
			{ delete: "row_4n", expected: {} },
		]);
		if (result.ok) throw new Error("not refused");
		expect(result.refused.map(({ index, code }) => [index, code])).toEqual([[1, "conflict"], [2, "expected_required"], [3, "address_not_found"], [4, "invalid_operation"], [5, "expected_required"]]);
		expect(result.refused[0]!.conflicts).toEqual([{ address: "row:row_1n/col_num", field: "Number", expected: "2", current: 1 }]);
		expect(rolledBack()).toBe(0);
		// A page that refuses takes back what was written before it.
		const late = edit([{ update: "row_1n", cells: { Status: "Fresh" }, expected: { Status: "To do" } }, { page: "row_1n", ops: [{ op: "write", text: "gone" }] }, { page: "row_2n", ops: [{ op: "other" }] }], true);
		expect(late).toMatchObject({ ok: false, refused: [{ index: 2, row: "row_2n" }] });
		expect(rolledBack()).toBe(1);
		expect(read("row_1n")).toBeUndefined();
		expect(engine.query({})).toEqual(before);
		expect(engine.schema.columns).toEqual(COLUMNS);
	});
});

describe("a call with a thousand edits", () => {
	/** Counts the statements, which tells how the cost grows whatever the machine does. */
	function big() {
		const database = openDatabase();
		let statements = 0;
		const engine = new TableEngine({ exec: (sql, ...params) => (statements++, database.exec(sql, ...params)), transaction: (run) => database.transaction(run) }, { now: () => START });
		engine.create({ changeId: "create", author: OWNER }, { revision: 1, columns: COLUMNS, primaryColumnId: "col_name", views: [{ id: "viw_table", name: "Table", type: "table", columns: [] }] });
		engine.edit({ changeId: "fill", author: OWNER, ops: [{ op: "rows.insert", rows: Array.from({ length: 1_500 }, (_, i) => ({ rowId: `row_${i}n`, cells: { col_name: `n${i}`, col_num: i } })), place: "start" }] });
		let n = 0;
		const call = (edits: AgentRowEdit[]) => {
			const before = statements;
			const { result } = engine.editRows({ changeId: `b${++n}`, author: PI, request: { edits, createOptions: true } });
			return { result, statements: statements - before };
		};
		return { engine, call };
	}
	const update = (i: number, expected = i): AgentRowEdit => ({ update: `row_${i}n`, cells: { Number: i + 0.5, Status: `S${i % 40}` }, expected: { Number: expected, Status: null } });
	const list = <T>(length: number, make: (i: number) => T) => Array.from({ length }, (_, i) => make(i));

	it("names every row with another value than expected, writes nothing, and then writes all", () => {
		const { engine, call } = big();
		const before = engine.query({ limit: 500 });
		const wrong = new Set(list(37, (i) => i * 27));
		const { result } = call(list(1_000, (i) => update(i, wrong.has(i) ? -1 : i)));
		if (result.ok) throw new Error("not refused");
		expect(result.refused.map((r) => [r.index, r.row, r.code, r.conflicts![0]!.current])).toEqual([...wrong].map((i) => [i, `row_${i}n`, "conflict", i]));
		expect(engine.query({ limit: 500 })).toEqual(before);
		const mixed: AgentRowEdit[] = [
			...list(600, (i) => update(i)),
			...list(200, (i): AgentRowEdit => ({ insert: { Name: `end ${i}` } })),
			...list(100, (i): AgentRowEdit => ({ insert: { Name: `behind ${i}` }, after: "row_0n" })),
			...list(100, (i): AgentRowEdit => ({ delete: `row_${700 + i}n`, expected: { Name: `n${700 + i}` } })),
		];
		const done = call(mixed).result;
		if (!done.ok) throw new Error(JSON.stringify(done));
		expect([done.rows.length, done.createdOptions!.length, engine.rowCount]).toEqual([1_000, 40, 1_700]);
		const names = [0, 500, 1_000, 1_500].flatMap((from) => engine.openQuery("q", { query: { definition: {} }, windows: [{ from, to: from + 500 }] }).message.windows[0]!.rows.map((row) => row.cells.col_name));
		expect(names.slice(0, 102)).toEqual(["n0", ...list(100, (i) => `behind ${i}`), "n1"]);
		expect(names.slice(-200)).toEqual(list(200, (i) => `end ${i}`));
		expect(engine.placesOf("b2", 500)).toHaveLength(100);
		expect(engine.reverse({ changeId: "back", author: OWNER, target: "b2" }).result.refused).toEqual([]);
		expect(engine.query({ limit: 500 }).rows.map((row) => [row.id, row.cells.Name, row.cells.Number, row.cells.Status])).toEqual(before.rows.map((row) => [row.id, row.cells.Name, row.cells.Number, undefined]));
	});
	it("needs hardly more statements for a thousand updates than for a hundred", () => {
		const [few, many] = [100, 1_000].map((count) => big().call(list(count, (i) => update(i))).statements) as [number, number];
		expect(few).toBeLessThan(60);
		expect(many).toBeLessThan(2 * few);
		const inserts = [100, 1_000].map((count) => big().call(list(count, (i): AgentRowEdit => ({ insert: { Name: "x" }, after: `row_${i}n` }))).statements) as [number, number];
		expect(inserts[1]).toBeLessThan(10.5 * inserts[0]);
	});
	it("is bounded by rows and bytes, and refuses the rows whose options have no room", () => {
		const { call } = big();
		expect(() => call(list(1_001, (i) => update(i)))).toThrow("At most 1000 rows");
		expect(() => call(list(300, () => ({ insert: { Name: "x".repeat(30_000) } })))).toThrow("bytes");
		const { result } = call([update(0), ...list(501, (i): AgentRowEdit => ({ insert: { Tags: [`T${i}`] } }))]);
		if (result.ok) throw new Error("not refused");
		expect(result.refused).toHaveLength(501);
		expect(result.refused[0]).toMatchObject({ index: 1, code: "too_large" });
	});
});

describe("editing the schema", () => {
	it("makes columns, options, and views by name", () => {
		const { engine, schema } = table();
		const result = schema([
			{ op: "add_column", name: "Phase", type: "select", options: ["One", { name: "Two", color: "red" }], after: "Name" },
			{ op: "update_column", column: "Number", name: "Amount", settings: { decimals: 1 } },
			{ op: "add_options", column: "Phase", options: ["Three"] },
			{ op: "update_option", column: "Phase", option: "three", name: "3" },
			{ op: "delete_option", column: "Phase", option: "One", replaceWith: "Two" },
			{ op: "move_column", column: "Due", after: null },
			{ op: "add_view", name: "Board", type: "board", settings: { group: "Phase", columns: ["Name"], filter: { column: "Status", op: "any_of", value: ["完成"] } } },
			{ op: "update_view", view: "Table", settings: { filter: null, columns: ["Link", "Name"] } },
			{ op: "delete_column", column: "Files", expectedFilled: 0 },
		]);
		expect(result.ok && result.created.map((c) => c.index)).toEqual([0, 0, 0, 2, 6]);
		const names = engine.schema.columns.map((c) => c.name);
		expect(names.slice(0, 4)).toEqual(["Due", "Name", "Phase", "Amount"]);
		expect(engine.schema.columns.find((c) => c.name === "Phase")!.options).toMatchObject({ options: [{ name: "Two", color: "red" }, { name: "3" }] });
		expect(engine.query({ view: "Board" })).toMatchObject({ total: 15, columns: [{ key: "Name" }] });
		const view = engine.schema.views[0]!;
		expect(view.filter).toBeUndefined();
		expect(view.columns.slice(0, 2)).toEqual([{ columnId: "col_link", width: 70 }, { columnId: "col_name" }]);
	});
	it("asks for a look before cells lose something, and refuses wrong counts and names", () => {
		const { engine, schema } = table();
		const convert = { op: "convert_column", column: "Name", type: "number" } as const;
		const asked = schema([convert]);
		if (asked.ok) throw new Error("not refused");
		expect(asked).toMatchObject({ index: 0, code: "conflict", preview: { lost: 20, converted: 0 } });
		expect(schema([{ ...convert, token: asked.preview!.token }]).ok).toBe(true);
		expect(engine.query({ limit: 1, columns: ["Name"] }).rows[0]!.cells).toEqual({});
		expect(schema([{ op: "delete_column", column: "Number", expectedFilled: 3 }])).toMatchObject({ ok: false, code: "conflict" });
		expect(schema([{ op: "add_column", name: "ok", type: "text" }, { op: "delete_view", view: "Table", expectedName: "x" }])).toMatchObject({ ok: false, index: 1 });
		expect(engine.schema.columns.some((c) => c.name === "ok")).toBe(false);
	});
});

it("anchors: shown as the owner sees them, in the order the client uses", () => {
	const world = new World(1);
	const { engine } = world;
	engine.edit({ changeId: "c", author: OWNER, ops: [{ op: "rows.insert", rows: Array.from({ length: 15 }, (_, i) => ({ rowId: `row_${i}n`, cells: { col_name: `n${i}`, col_num: 1234 } })), place: "start" }] });
	engine.edit({ changeId: "d", author: OWNER, ops: [{ op: "rows.delete", rowIds: ["row_0n"] }] });
	const places = engine.resolve(["row:row_3n/col_num", "row:row_3n", "column:col_num", "row:row_0n", "row:row_3n/col_none", "column:col_none", "nonsense"]);
	expect(places["row:row_3n/col_num"]).toEqual({ state: "attached", order: 2.002, address: "row:row_3n/col_num", label: "n3 · Number", excerpt: "1,234 kg" });
	expect(places["row:row_3n"]).toMatchObject({ order: 2, label: "n3" });
	expect(places["column:col_num"]).toMatchObject({ order: 1 - COLUMNS.length, label: "Number" });
	for (const address of ["row:row_0n", "row:row_3n/col_none", "column:col_none", "nonsense"]) expect(places[address]).toEqual({ state: "detached" });
	// Many at once are counted another way.
	const many = engine.resolve(Array.from({ length: 14 }, (_, i) => `row:row_${i + 1}n`));
	expect(Object.values(many).map((place) => place.state === "attached" && place.order)).toEqual(Array.from({ length: 14 }, (_, i) => i));
});

it("seeds the same rows for the same seed", () => {
	const make = () => {
		const engine = new TableEngine(openDatabase(), { now: () => START });
		engine.seed({ rows: 200, columns: 30 });
		return engine.openQuery("q", { query: { definition: {} }, windows: [{ from: 0, to: 200 }] }).message;
	};
	const [a, b] = [make(), make()];
	expect(a.total).toBe(200);
	const texts = (m: typeof a) => m.windows[0]!.rows.map((row) => [row.id, Object.values(row.cells).filter((value) => typeof value === "number")]);
	expect(texts(a)).toEqual(texts(b));
});
