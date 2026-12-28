/** Exports that go on while the table changes, and rows that are stored before the change that shows them. */
import type { CsvExport, TableColumn, TableOp } from "@pika/documents/table";
import { describe, expect, it, onTestFailed } from "vitest";
import type { SqlParam, Stage } from "../../src/engine/index.ts";
import { encode } from "../../src/engine/values.ts";
import { cellToText, parseCell, readCsv } from "../../src/index.ts";
import { compute } from "./naive.ts";
import { step } from "./steps.ts";
import { ADA, COLUMNS, EDITABLE, OWNER, PI, World } from "./world.ts";

const SEEDS = process.env.PIKA_TABLE_SEED ? [Number(process.env.PIKA_TABLE_SEED)] : Array.from({ length: Number(process.env.PIKA_TABLE_SEEDS ?? 40) }, (_, i) => 5_000 + i);
const named = (seed: number) => onTestFailed(() => console.log(`PIKA_TABLE_SEED=${seed}`));

function edit(world: World, ops: TableOp[], author = OWNER): string {
	const changeId = world.newChangeId();
	const { result } = world.engine.edit({ changeId, author, ops });
	if (!result.ok) throw new Error(result.message);
	return changeId;
}
function change(world: World): string {
	world.now += 1_000 * world.random.int(100);
	const author = world.random.pick([OWNER, PI, ADA]);
	return edit(world, step(world, author), author);
}
const decode = (pieces: Uint8Array[]) => {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	return pieces.map((piece) => decoder.decode(piece, { stream: true })).join("") + decoder.decode();
};
const exported = (world: World, input: CsvExport = {}) => decode([...world.engine.openExport(input)]);
const table = (text: string) => readCsv(text, { delimiter: ",", header: true }).rows;
const leftovers = (world: World) => world.sql.exec("SELECT count(*) AS n FROM tbl_export_past")[Symbol.iterator]().next().value!.n;

describe("an export", () => {
	it("has every cell as text, in the order of the rows", () => {
		for (const seed of SEEDS) {
			named(seed);
			const world = new World(seed);
			for (let i = 0; i < 15; i++) change(world);
			expect(table(exported(world))).toEqual(world.rows.map((row) => world.columns.map((column) => cellToText(column, row.cells[column.id] ?? null))));
		}
	});

	it("stays as it was at the beginning, whatever happens between the pieces", () => {
		for (const seed of SEEDS) {
			named(seed);
			const world = new World(seed);
			const { random, engine } = world;
			const changes: string[] = [];
			for (let i = 0; i < 15; i++) changes.push(change(world));
			engine.recordVersion({ id: "ver_1", kind: "named", at: world.now });
			for (let i = 0; i < 5; i++) changes.push(change(world));
			const input: CsvExport = random.chance(0.5)
				? {}
				: { query: { definition: { sorts: [{ columnId: random.pick(EDITABLE).id, direction: "desc" }], group: { columnId: "col_sel" }, columnIds: random.some(COLUMNS, 6).map((c) => c.id) } } };
			const before = exported(world, input);
			const open = engine.openExport(input, { pieceBytes: 64 + random.int(200) });
			const pieces: Uint8Array[] = [];
			for (const piece of open) {
				pieces.push(piece);
				const kind = random.int(9);
				const changeId = world.newChangeId();
				// It can be refused: a column may be gone.
				if (kind < 5) {
					engine.edit({ changeId, author: OWNER, ops: step(world, OWNER) });
					changes.push(changeId);
				}
				else if (kind === 5) engine.reverse({ changeId, author: OWNER, target: random.pick(changes) });
				else if (kind === 6) engine.restoreVersion({ changeId, author: OWNER, versionId: "ver_1" });
				else if (kind === 7) engine.trimHistory(0);
				else if (engine.schema.columns.some((c) => c.id === "col_sel")) edit(world, [{ op: "column.delete", columnId: "col_sel" }]);
				world.rows = [...engine.query({ limit: 500 }).rows].map((row) => ({ id: row.id, cells: {} }));
				if (world.rows.length === 0) break;
			}
			if (world.rows.length === 0) continue;
			expect(decode(pieces)).toBe(before);
			expect(leftovers(world)).toBe(0);
		}
	});

	it("holds the history until it ends, is left, or is forgotten", () => {
		const world = new World(1);
		const { engine } = world;
		for (let i = 0; i < 30; i++) change(world);
		const start = () => {
			const open = engine.openExport({}, { pieceBytes: 100 });
			open.next();
			change(world);
			open.next();
			expect(leftovers(world)).toBeGreaterThanOrEqual(0);
			return open;
		};
		const left = start();
		expect(engine.trimHistory(0).expired).toEqual([]);
		left.return();
		left.return();
		expect(left.next()).toEqual({ done: true, value: undefined });
		expect(leftovers(world)).toBe(0);
		expect(engine.trimHistory(0).expired.length).toBeGreaterThan(0);

		const forgotten = start();
		world.now += 4 * 60_000;
		expect(engine.trimHistory(0).expired).toEqual([]);
		world.now += 2 * 60_000;
		expect(engine.trimHistory(0).expired.length).toBeGreaterThan(0);
		expect(() => forgotten.next()).toThrow(/too long/);
		expect(() => forgotten.next()).toThrow(/too long/);
		expect(leftovers(world)).toBe(0);
	});

	it("shows the columns of a view in its order", () => {
		const world = new World(2);
		edit(world, [
			{ op: "rows.insert", rows: [{ rowId: "row_a", cells: { col_name: "a, b", col_num: 5, col_check: true } }, { rowId: "row_b", cells: { col_num: 7 } }], place: "start" },
			{ op: "view.add", view: { id: "viw_two", name: "Two", type: "table", columns: [{ columnId: "col_num" }, ...COLUMNS.filter((c) => c.id !== "col_num" && c.id !== "col_check").map((c) => ({ columnId: c.id, hidden: true }))], sorts: [{ columnId: "col_num", direction: "desc" }] } },
			{ op: "view.add", view: { id: "viw_board", name: "Board", type: "board", columns: [{ columnId: "col_num" }], group: { columnId: "col_sel" } } },
			{ op: "view.add", view: { id: "viw_none", name: "None", type: "table", columns: COLUMNS.map((c) => ({ columnId: c.id, hidden: true })) } },
		]);
		expect(exported(world, { query: { viewId: "viw_two" } })).toBe("Number,Done\n7,\n5,true\n");
		expect(exported(world, { query: { viewId: "viw_board" } })).toBe('Name,Number\n"a, b",5\n,7\n');
		expect(exported(world, { query: { definition: { columnIds: ["col_name"] } }, byteOrderMark: true })).toBe('\uFEFFName\n"a, b"\n""\n');
		expect(() => world.engine.openExport({ query: { viewId: "viw_none" } })).toThrow(/no columns/);
		expect(() => world.engine.openExport({ query: { viewId: "viw_gone" } })).toThrow(/does not exist/);
	});

	it("protects texts that look like formulas when asked, and counts them", () => {
		const options = [{ id: "opt_f", name: "=Sum", color: "gray" }, { id: "opt_q", name: "-a, b", color: "gray" }, { id: "opt_n", name: "No", color: "gray" }];
		const columns: TableColumn[] = [
			{ id: "col_name", name: "@Name", type: "text", options: {} },
			{ id: "col_num", name: "Number", type: "number", options: {} },
			{ id: "col_sel", name: "Select", type: "select", options: { options } },
			{ id: "col_multi", name: "Tags", type: "multi_select", options: { options } },
			{ id: "col_file", name: "Files", type: "file", options: {} },
			{ id: "col_by", name: "By", type: "created_by", options: {} },
		];
		const world = new World(3, columns);
		const file = (name: string) => [{ id: "a".repeat(64), mimeType: "image/png", size: 1, name }];
		edit(world, [{
			op: "rows.insert", place: "start", rows: [
				{ rowId: "row_1", cells: { col_name: "=1+1", col_num: -5, col_sel: "opt_f", col_multi: ["opt_q", "opt_f"], col_file: file("-x.png") } },
				{ rowId: "row_2", cells: { col_name: "\tx", col_sel: "opt_q", col_multi: ["opt_f", "opt_n"], col_file: file("-x, y.png") } },
				{ rowId: "row_3", cells: { col_name: " =x", col_multi: ["opt_n", "opt_f"] } },
			],
		}], { kind: "agent", agent: { sessionId: "ses", name: "+Agent" } });
		const [plain, safe] = [exported(world), exported(world, { safeForSpreadsheets: true })];
		expect(plain.split("\n")[1]).toBe('=1+1,-5,=Sum,"""-a, b"", =Sum",-x.png,+Agent');
		expect(safe.split("\n").slice(0, 2)).toEqual(["'@Name,Number,Select,Tags,Files,By", `'=1+1,-5,'=Sum,"""-a, b"", =Sum",'-x.png,'+Agent`]);
		const cells = (text: string) => readCsv(text, { delimiter: ",", header: true }).rows.flat();
		const differ = cells(plain).filter((cell, i) => cell !== cells(safe)[i]).length;
		expect(world.engine.inspectExport({})).toEqual({ rows: 3, formulaCells: differ });
		expect(differ).toBe(9);
		expect(world.engine.inspectExport({ query: { definition: { columnIds: ["col_num"] } } })).toEqual({ rows: 3, formulaCells: 0 });
	});
});

describe("a stage", () => {
	const cellsOf = (world: World) => {
		const cells = world.random.cells(6);
		return { cells, stored: new Map(Object.entries(cells).flatMap(([id, value]): [number, SqlParam][] => {
			const column = COLUMNS.findIndex((c) => c.id === id);
			const result = value === null || value === false ? null : encode(COLUMNS[column]!.type, value);
			return result === null ? [] : [[column + 1, result]];
		})) };
	};
	it("shows its rows at once, where the end of the table was, and leaves no trace when it is given up", () => {
		for (const seed of SEEDS) {
			named(seed);
			const world = new World(seed);
			const { random, engine } = world;
			for (let i = 0; i < 10; i++) change(world);
			// Folded texts and keys must follow.
			const sorted = { definition: { sorts: [{ columnId: "col_name", direction: "asc" as const }] }, search: "a" };
			if (random.chance(0.5)) engine.openQuery("q", { query: sorted, windows: [] }).query.close();
			const anchor = "row_anchor";
			edit(world, [{ op: "rows.insert", rows: [{ rowId: anchor, cells: { col_name: "anchor" } }], place: { after: null, before: null } }]);
			world.put([world.make(anchor, { col_name: "anchor" }, OWNER)], { after: null, before: null });
			const [stage, other] = [engine.stage(1), engine.stage(2)];
			const added = { id: "col_new", name: "New", type: "text", options: {} } as const;
			const n = stage.addColumns([added])[0]!;
			other.addColumns([{ ...added, id: "col_other" }]);
			const staged: { cells: Record<string, unknown> }[] = [];
			const texts = () => world.rows.map((row) => cellToText(COLUMNS[0]!, row.cells.col_name ?? null));
			for (let i = 0; i < 6; i++) {
				const add = (to: Stage) => {
					const rows = Array.from({ length: random.int(8) }, () => cellsOf(world));
					to.add(rows.map((row) => (to === stage ? new Map([...row.stored, [n, "new"]]) : row.stored)), OWNER, world.now);
					if (to === stage) staged.push(...rows);
				};
				add(random.pick([stage, other]));
				if (world.rows.some((row) => row.id === anchor) && random.chance(0.7)) {
					// Not a step that can move the anchor.
					const rowId = world.newRowId();
					edit(world, [{ op: "rows.insert", rows: [{ rowId, cells: { col_name: rowId } }], place: { after: null, before: null } }]);
					world.put([world.make(rowId, { col_name: rowId }, OWNER)], { after: null, before: null });
				}
				expect(table(exported(world)).map((row) => row[0])).toEqual(texts());
				expect(engine.rowCount).toBe(world.rows.length);
				if (random.chance(0.3)) engine.trimHistory(0);
			}
			while (other.discard());
			const before = exported(world);
			const commit = engine.commitStage({ changeId: "chg_stage", author: OWNER, stage, schema: [{ op: "column.add", column: added }], result: { rows: stage.rows } });
			expect(commit.result.rows).toBe(staged.length);
			const at = world.rows.findIndex((row) => row.id === anchor);
			const rows = table(exported(world, { query: { definition: { columnIds: ["col_name", "col_new"] } } }));
			const name = (row: { cells: Record<string, unknown> }) => (row.cells.col_name as string | null) ?? "";
			const now = texts();
			expect(rows.map((row) => row[0]).sort()).toEqual([...now, ...staged.map(name)].sort());
			const first = rows.findIndex((row) => row[1] === "new");
			if (staged.length > 0) {
				expect(first).toBeGreaterThan(at);
				expect(rows.slice(first, first + staged.length)).toEqual(staged.map((row) => [name(row), "new"]));
			}
			const found = engine.openQuery("q", { query: sorted, windows: [{ from: 0, to: 500 }] });
			const all = engine.openQuery("all", { query: { definition: {} }, windows: [{ from: 0, to: 500 }] });
			const plain = all.message.windows[0]!.rows.map(({ id, cells }) => ({ id, cells: { ...cells } }));
			expect(found.message.windows[0]!.rows.map((row) => row.id)).toEqual(compute(world.columns, plain, sorted, world.now).ids);
			all.query.close();
			found.query.close();
			const undone = engine.reverse({ changeId: "chg_undo", author: OWNER, target: "chg_stage" }).result;
			expect(undone.refused).toEqual([]);
			expect(exported(world)).toBe(before);
			engine.reverse({ changeId: "chg_redo", author: OWNER, target: "chg_undo" });
			expect(engine.rowCount).toBe(world.rows.length + staged.length);
			expect([...world.sql.exec("SELECT id FROM tbl_columns WHERE id = 'col_other'")]).toEqual([]);
			expect([...world.sql.exec("SELECT 1 FROM tbl_staged")]).toEqual([]);
			expect([...world.sql.exec(`SELECT 1 FROM tbl_rows WHERE gone >= ${2 ** 52}`)]).toEqual([]);
		}
	});

	it("reads back what an export wrote, for every type that has a text", () => {
		for (const seed of SEEDS) {
			named(seed);
			const world = new World(seed);
			for (let i = 0; i < 20; i++) change(world);
			const columns = COLUMNS.filter((c) => EDITABLE.includes(c) && c.type !== "file");
			const { rows } = readCsv(exported(world, { query: { definition: { columnIds: columns.map((c) => c.id) } } }), { delimiter: ",", header: true });
			const read = rows.map((row) => row.map((text, c) => {
				const result = parseCell(columns[c]!, text);
				if (!result.ok) throw new Error(`${JSON.stringify(text)}: ${result.refusal.message}`);
				return result.value;
			}));
			expect(read).toEqual(world.rows.map((row) => columns.map((c) => row.cells[c.id] ?? null)));
		}
	});
});
