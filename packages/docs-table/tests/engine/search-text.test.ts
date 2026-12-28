/** The text that search looks into: there from the first cell on, and right after everything that can happen to a cell. */
import type { TableColumn, TableOp } from "@pika/documents/table";
import { afterAll, describe, expect, it, onTestFailed } from "vitest";
import { type Stage, TableEngine } from "../../src/engine/index.ts";
import { encode, FOLDED, foldOf } from "../../src/engine/values.ts";
import { compute, type PlainRow } from "./naive.ts";
import { step } from "./steps.ts";
import { ADA, EDITABLE, OWNER, PI, World } from "./world.ts";

const SEEDS = process.env.PIKA_TABLE_SEED ? [Number(process.env.PIKA_TABLE_SEED)] : Array.from({ length: Number(process.env.PIKA_TABLE_SEEDS ?? 40) }, (_, i) => 9_000 + i);
const WORDS = ["zurich", "京", "a", "1,234", "1234", "kg", "pdf", "b.org", "0.1", "stage 1"];

const all = <T>(world: World, sql: string) => [...world.sql.exec(sql)] as T[];
let spares = 0;
afterAll(() => expect(spares).toBeGreaterThan(0));
/** Of rows that are deleted or not visible yet too. Returns how many columns have a text. */
function checkTexts(world: World): number {
	const meta = all<{ value: string }>(world, "SELECT value FROM tbl_meta WHERE key = 'derived'")[0];
	const { fold } = JSON.parse(meta?.value ?? '{"fold":[]}') as { fold: number[] };
	for (const n of fold) {
		const def = JSON.parse(all<{ def: string }>(world, `SELECT def FROM tbl_columns WHERE n = ${n}`)[0]!.def) as Pick<TableColumn, "type" | "options">;
		for (const { id, cell, text, entry } of all<{ id: number; cell: string | number | null; text: string | null; entry: number | null }>(world, `SELECT r.id, r.c${n} AS cell, f.f${n} AS text, f.id AS entry FROM tbl_rows r LEFT JOIN tbl_fold f ON f.id = r.id`)) {
			expect(entry, `row ${id}`).toBe(id);
			expect(text, `row ${id}, column ${n}`).toBe(foldOf(def, cell));
		}
	}
	// Columns that were given up are used again, so nothing may be left in them.
	for (const { n } of all<{ n: number }>(world, `SELECT n FROM tbl_columns WHERE gone = ${2 ** 51}`)) {
		expect(all(world, `SELECT id FROM tbl_rows WHERE c${n} IS NOT NULL`)).toEqual([]);
		spares++;
	}
	return fold.length;
}
function checkSearch(world: World, engine: TableEngine): void {
	const rowsOf = (search?: string): PlainRow[] => {
		const { query, message } = engine.openQuery("q", { query: { definition: {}, ...(search !== undefined && { search }) }, windows: [{ from: 0, to: 500 }] });
		query.close();
		return message.windows[0]!.rows.map(({ id, cells }) => ({ id, cells: { ...cells } }));
	};
	const rows = rowsOf();
	for (const search of world.random.some(WORDS, 3)) {
		const expected = compute(engine.schema.columns, rows, { definition: {}, search }, world.now).ids;
		expect(rowsOf(search).map((row) => row.id), search).toEqual(expected);
	}
}

describe("the search text", () => {
	it.each(SEEDS)("seed %i: is right after every change, import, rollback, restore, and restart", (seed) => {
		onTestFailed(() => console.error(`repeat with PIKA_TABLE_SEED=${seed}`));
		const world = new World(seed);
		const { random } = world;
		let { engine } = world;
		const changes: string[] = [];
		const stages = new Map<number, { stage: Stage; column: TableColumn; n: number }>();
		let [stageIds, columnIds] = [0, 0];
		const edit = (ops: TableOp[]) => {
			const changeId = world.newChangeId();
			// It can be refused, as when a column is gone.
			if (engine.edit({ changeId, author: random.pick([OWNER, PI, ADA]), ops }).result.ok) changes.push(changeId);
		};
		const actions: (() => void)[] = [
			...Array.from({ length: 5 }, () => () => edit(step(world, OWNER))),
			() => {
				const open = changes.filter((id) => engine.change(id)?.revertible);
				if (open.length > 0) engine.reverse({ changeId: world.newChangeId(), author: OWNER, target: random.pick(open) });
			},
			() => engine.restoreVersion({ changeId: world.newChangeId(), author: OWNER, versionId: "ver_1" }),
			() => engine.trimHistory(0),
			// Everything a script wrote is taken back, by a dry run or by an error.
			() => {
				const run = () =>
					engine.transact({ changeId: world.newChangeId(), author: PI, dryRun: random.chance(0.5) }, (table) => {
						table.editSchema([{ op: "add_column", name: `S${++columnIds}`, type: "number" }]);
						table.insertRows({ columns: ["Name", `S${columnIds}`], rows: [["Zürich", 1234], ["北京", null]] });
						if (random.chance(0.5)) throw new Error("on purpose");
						return 1;
					});
				try {
					run();
				} catch (error) {
					if (!(error instanceof Error) || error.message !== "on purpose") throw error;
				}
			},
			() => edit([{ op: "column.add", column: { id: `col_new${++columnIds}`, name: `New ${columnIds}`, type: random.pick(["text", "number", "link", "select"]), options: {} } as TableColumn }]),
			() => edit([{ op: "column.update", columnId: "col_num", options: { unit: random.pick(["kg", "€", null]), decimals: random.pick([0, 2, null]) } }]),
			() => edit([{ op: "column.delete", columnId: random.pick(["col_link", "col_file", "col_num"]) }]),
			() => {
				const column = engine.schema.columns.find((c) => c.id === random.pick(["col_num", "col_sel", "col_date"]));
				if (!column) return;
				const to = { type: "text" as const, options: {} };
				edit([{ op: "column.convert", columnId: column.id, to, token: engine.previewColumnChange(column.id, to).token }]);
			},
			// A file is read while others edit.
			() => {
				const id = ++stageIds;
				const stage = engine.stage(id);
				const column = { id: `col_file${id}`, name: `File ${id}`, type: random.pick(["text", "number"]), options: random.chance(0.5) ? {} : { unit: "kg" } } as TableColumn;
				stages.set(id, { stage, column, n: stage.addColumns([column])[0]! });
			},
			...Array.from({ length: 4 }, () => () => {
				const [found] = stages.values();
				if (!found) return;
				const value = () => (found.column.type === "text" ? `Stage ${random.int(20)} Zürich` : random.pick([1234, 0.1, 5]));
				found.stage.add(Array.from({ length: 3 }, () => new Map([[found.stage.numberOf("col_name"), encode("text", random.pick(["ÉCOLE", "a"]))], [found.n, value()]])), OWNER, world.now);
			}),
			() => {
				const [found] = stages;
				if (!found) return;
				const [id, { stage, column }] = found;
				stages.delete(id);
				if (random.chance(0.5)) while (stage.discard()) checkTexts(world);
				else {
					const changeId = world.newChangeId();
					engine.commitStage({ changeId, author: OWNER, stage, schema: [{ op: "column.add", column }], result: null });
					changes.push(changeId);
				}
			},
			() => {
				engine = new TableEngine(world.sql, { now: () => world.now });
				// Nobody goes on with these, but what they stored is still there.
				for (const id of stages.keys()) while (engine.stage(id).discard());
				stages.clear();
			},
		];
		for (let i = 0; i < 10; i++) edit(step(world, OWNER));
		engine.recordVersion({ id: "ver_1", kind: "named", at: world.now });
		for (let i = 0; i < 40; i++) {
			world.now += 60_000;
			random.pick(actions)();
			const texts = checkTexts(world);
			expect(texts).toBeGreaterThanOrEqual(engine.schema.columns.filter((column) => FOLDED.has(column.type)).length);
			if (random.chance(0.4)) checkSearch(world, engine);
			world.rows = engine.query({ limit: 500 }).rows.map((row) => ({ id: row.id, cells: {} }));
		}
		checkSearch(world, engine);
	});

	it("gives an SQL column that was given up to the next new one, of whatever type", () => {
		for (const type of ["text", "number", "select"]) {
			const world = new World(3);
			const { engine } = world;
			engine.edit({ changeId: "chg_rows", author: OWNER, ops: [{ op: "rows.insert", rows: [{ rowId: "row_1", cells: { col_name: "one" } }], place: "start" }] });
			const stage = engine.stage(1);
			const n = stage.addColumns([{ id: "col_up", name: "Up", type: "text", options: {} }])[0]!;
			stage.add([new Map([[n, "given up"]])], OWNER, world.now);
			while (stage.discard());
			const options = type === "select" ? { options: [{ id: "opt_up", name: "Up", color: "gray" }] } : {};
			const value = type === "text" ? "Übung" : type === "number" ? 5 : "opt_up";
			engine.edit({ changeId: "chg_add", author: OWNER, ops: [{ op: "column.add", column: { id: "col_up", name: "Up", type, options } as TableColumn }] });
			expect(all<{ n: number }>(world, "SELECT n FROM tbl_columns WHERE id = 'col_up'")).toEqual([{ n }]);
			expect(engine.row({ row: "row_1" }).row.cells).toMatchObject({ Name: "one" });
			expect(engine.row({ row: "row_1" }).row.cells).not.toHaveProperty("Up");
			engine.edit({ changeId: "chg_set", author: OWNER, ops: [{ op: "cells.set", rows: [{ rowId: "row_1", cells: { col_up: value } }] }] });
			checkTexts(world);
			expect(engine.query({ search: type === "text" ? "ubung" : type === "number" ? "5" : "up" }).total).toBe(1);
			// Taken back and made again.
			engine.reverse({ changeId: "chg_undo", author: OWNER, target: "chg_add" });
			engine.reverse({ changeId: "chg_redo", author: OWNER, target: "chg_undo" });
			checkTexts(world);
		}
	});

	it("is built by the first search in a table that was made before every column had one", () => {
		for (const addFirst of [false, true]) {
			const world = new World(7);
			for (let i = 0; i < 30; i++) world.engine.edit({ changeId: world.newChangeId(), author: OWNER, ops: step(world, OWNER) });
			for (const sql of ["DROP TABLE tbl_fold", "DELETE FROM tbl_meta WHERE key = 'derived'"]) all(world, sql);
			const engine = new TableEngine(world.sql, { now: () => world.now });
			expect(checkTexts(world)).toBe(0);
			if (addFirst) {
				engine.edit({ changeId: "chg_add", author: OWNER, ops: [{ op: "column.add", column: { id: "col_late", name: "Late", type: "text", options: {} } }] });
				expect(checkTexts(world)).toBe(1);
			}
			engine.edit({ changeId: "chg_edit", author: OWNER, ops: [{ op: "cells.set", rows: world.rows.slice(0, 3).map((row) => ({ rowId: row.id, cells: { col_name: "Zürich" } })) }] });
			checkSearch(world, engine);
			expect(checkTexts(world)).toBe(EDITABLE.filter((column) => FOLDED.has(column.type)).length + (addFirst ? 1 : 0));
		}
	});
});
