/** Room for new columns: which deleted ones can go, and what still works after they went. */
import type { TableColumn } from "@pika/documents/table";
import { describe, expect, it } from "vitest";
import { TableEngine } from "../../src/engine/index.ts";
import { OWNER } from "./world.ts";
import { openDatabase } from "./database.ts";
import { checkColumns } from "./sql-columns.ts";

const columnsOf = (prefix: string, count: number): TableColumn[] => Array.from({ length: count }, (_, i) => ({ id: `${prefix}_${i}`, name: `${prefix} ${i}`, type: "text", options: {} }) as TableColumn);
function table(count: number) {
	const sql = openDatabase();
	const engine = new TableEngine(sql);
	engine.create({ changeId: "create", author: OWNER }, { revision: 1, columns: columnsOf("col", count), primaryColumnId: "col_0", views: [{ id: "viw_1", name: "All", type: "table", columns: [] }] });
	engine.edit({ changeId: "rows", author: OWNER, ops: [{ op: "rows.insert", rows: [{ rowId: "row_1", cells: { col_0: "one", col_1: "old" } }], place: "start" }] });
	/** As a file does it. */
	const load = (k: number, count = 30) => {
		const stage = engine.stage(k);
		const added = columnsOf(`imp${k}`, count);
		const numbers = stage.addColumns(added);
		stage.add([new Map(numbers.map((n) => [n, `text ${k}`]))], OWNER, 1);
		engine.commitStage({ changeId: `load${k}`, author: OWNER, stage, schema: added.map((column) => ({ op: "column.add" as const, column })), result: null });
	};
	const reverse = (changeId: string, target: string) => engine.reverse({ changeId, author: OWNER, target }).result;
	return { sql, engine, load, reverse };
}

describe("room for new columns", () => {
	it("is made by columns that no version has, however often an import is taken back", () => {
		const { engine, load, reverse } = table(30);
		engine.recordVersion({ id: "ver_1", kind: "named", at: 1 });
		for (let k = 1; k <= 8; k++) {
			load(k);
			expect(engine.schema.columns).toHaveLength(60);
			expect(reverse(`undo${k}`, `load${k}`).refused).toEqual([]);
			expect(engine.schema.columns).toHaveLength(30);
		}
	});
});

const cellsOf = (engine: TableEngine) => engine.rowMessages(["row_1"])[0]!.row!.cells;
describe("a deleted column", () => {
	it("comes back with its cells while there is room, and else a redo is refused and changes nothing", () => {
		const { sql, engine, load, reverse } = table(30);
		load(1);
		reverse("undo1", "load1");
		expect(reverse("redo1", "undo1").refused).toEqual([]);
		expect(engine.query({ search: "text 1" }).total).toBe(1);
		reverse("again1", "load1");
		load(2);
		reverse("undo2", "load2");
		load(3);
		reverse("undo3", "load3");
		checkColumns(sql);
		const before = [engine.schema, engine.query({}).rows];
		expect(() => reverse("redo1b", "again1")).toThrow(/bring back column "imp1 0".*removed for good/);
		expect([engine.schema, engine.query({}).rows]).toEqual(before);
		checkColumns(sql);
	});

	it("is kept for a version that has it, and for nobody else", () => {
		const { sql, engine, load, reverse } = table(30);
		load(1);
		engine.recordVersion({ id: "ver_with", kind: "named", at: 1 });
		const old = engine.openVersion("ver_with").schema;
		reverse("undo1", "load1");
		// 30 and the 30 of the version leave room for 28.
		expect(() => load(2)).toThrow("Too many deleted columns");
		while (engine.stage(2).discard());
		load(3, 28);
		reverse("undo3", "load3");
		load(4, 28);
		checkColumns(sql);
		expect(engine.openVersion("ver_with").schema).toEqual(old);
		engine.deleteVersion("ver_with");
		reverse("undo4", "load4");
		load(5);
		checkColumns(sql);
	});

	it("counts as always there in a table from before `born`", () => {
		const { sql, engine, load, reverse } = table(30);
		engine.recordVersion({ id: "ver_1", kind: "named", at: 1 });
		load(1);
		reverse("undo1", "load1");
		for (const _ of sql.exec("ALTER TABLE tbl_columns DROP COLUMN born"));
		const later = new TableEngine(sql);
		expect(() => later.stage(9).addColumns(columnsOf("late", 30))).toThrow("Too many deleted columns");
		expect(later.stage(9).addColumns(columnsOf("late", 28))).toHaveLength(28);
	});

	it("is not taken away under a change that deleted it itself", () => {
		const { engine, load, reverse, sql } = table(60);
		load(1, 0);
		// 28 deleted and 28 added: at the limit, and the next one would need one of those just deleted.
		const swap = (count: number) => engine.edit({
			changeId: `swap${count}`, author: OWNER,
			ops: [...columnsOf("col", 60).slice(1, count + 1).map(({ id }) => ({ op: "column.delete" as const, columnId: id })), ...columnsOf(`new${count}`, count).map((column) => ({ op: "column.add" as const, column }))],
		}).result;
		expect(() => { const result = swap(29); if (!result.ok) throw new Error(result.message); }).toThrow("Too many deleted columns");
		expect(engine.schema.columns).toHaveLength(60);
		expect(swap(28).ok).toBe(true);
		expect(cellsOf(engine).col_1).toBeUndefined();
		expect(reverse("back", "swap28").refused).toEqual([]);
		expect(cellsOf(engine).col_1).toBe("old");
		checkColumns(sql);
	});

	it("that is gone for good ends what still reads it with a clear answer", () => {
		const { engine, load, reverse } = table(30);
		load(1);
		const { query, message } = engine.openQuery("q", { query: { definition: {} }, windows: [] });
		const file = engine.openExport({}, { pieceBytes: 8 });
		file.next();
		const reading = engine.stage(50);
		const n = reading.numberOf("imp1_0");
		reverse("undo1", "load1");
		file.next();
		load(2);
		expect(query.setWindows(message.revision, [{ from: 0, to: 10 }])).toEqual([{ t: "table.lost", q: "q" }]);
		expect(() => { for (const _ of file); }).toThrow("A column was deleted");
		expect(() => reading.add([new Map([[n, "x"]])], OWNER, 1)).toThrow("deleted meanwhile");
	});
});
