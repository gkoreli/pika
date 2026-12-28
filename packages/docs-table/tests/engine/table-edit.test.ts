import { DocumentError } from "@pika/documents";
import type { AgentRowEdit, AgentSchemaEdit } from "@pika/documents/table";
import { describe, expect, it } from "vitest";
import { type RowPages, TableEngine } from "../../src/engine/index.ts";
import { openDatabase } from "./database.ts";
import { COLUMNS, OWNER, PI, START } from "./world.ts";

const list = <T>(length: number, make: (i: number) => T) => Array.from({ length }, (_, i) => make(i));
const ADD: AgentSchemaEdit = { op: "add_column", name: "Score", type: "number" };
const PHASE: AgentSchemaEdit = { op: "add_column", name: "Phase", type: "select", options: ["One"] };
const fill = (i: number): AgentRowEdit => ({ update: `row_${i}n`, cells: { Score: i * 2 }, expected: { Score: null } });

function table(rows = 5, pages?: RowPages) {
	const sql = openDatabase();
	const options = { now: () => START, ...(pages && { pages }) };
	const engine = new TableEngine(sql, options);
	engine.create({ changeId: "create", author: OWNER }, {
		revision: 1, columns: COLUMNS, primaryColumnId: "col_name", views: [{ id: "viw_table", name: "Table", type: "table", columns: [] }],
	});
	engine.edit({ changeId: "fill", author: OWNER, ops: [{ op: "rows.insert", rows: list(rows, (i) => ({ rowId: `row_${i}n`, cells: { col_name: `n${i}` } })), place: "start" }] });
	const mine = (changeId: string, col_num: number) => engine.edit({ changeId, author: OWNER, ops: [{ op: "cells.set", rows: [{ rowId: "row_0n", cells: { col_num } }] }] });
	return { sql, engine, options, mine };
}

describe("columns and rows in one change", () => {
	it("adds columns, fills a thousand rows, and is taken back as one", () => {
		const { engine } = table(1_000);
		const [columns, revision] = [engine.schema.columns, engine.revision];
		const rows = list(1_000, (i): AgentRowEdit => ({ update: `row_${i}n`, cells: { Score: i * 2, Phase: i % 2 ? "One" : "Two" }, expected: { Score: null, Phase: null } }));
		const { result, touched } = engine.editTable({ changeId: "both", author: PI, turnId: "t", expectedRevision: revision, schema: [ADD, PHASE], rows, createOptions: true });
		if (!result.ok) throw new Error(JSON.stringify(result));
		expect(touched!.rows.size).toBe(1_000);
		expect([result.created.map((c) => c.index), result.rows.length, result.createdOptions]).toEqual([[0, 1, 1], 1_000, [{ column: "Phase", name: "Two" }]]);
		expect(engine.revision).toBe(revision + 1);
		expect(engine.summarize({ summaries: [{ kind: "sum", column: "Score" }, { kind: "filled", column: "Phase" }] }).total).toEqual([999_000, 1_000]);
		expect(engine.change("both")).toMatchObject({ state: "pending", turnId: "t" });
		expect(engine.reverse({ changeId: "back", author: OWNER, target: "both" }).result.refused).toEqual([]);
		expect(engine.schema.columns).toEqual(columns);
		expect(engine.revision).toBe(revision + 2);
		expect(engine.reverse({ changeId: "again", author: OWNER, target: "back" }).result.refused).toEqual([]);
		expect(engine.summarize({ summaries: [{ kind: "sum", column: "Score" }, { kind: "filled", column: "Phase" }] }).total).toEqual([999_000, 1_000]);
	});
	it("takes the new column back when rows are refused, and names every conflict", () => {
		const { engine, mine } = table();
		mine("m", 7);
		const before = [engine.schema, engine.revision, engine.query({})];
		const wrong = (i: number): AgentRowEdit => ({ update: `row_${i}n`, cells: { Score: 1 }, expected: { Score: null, Name: "x", Number: 1 } });
		const { result, touched } = engine.editTable({ changeId: "r", author: PI, schema: [ADD], rows: [fill(1), wrong(0), fill(2), wrong(3)] });
		if (result.ok || result.part !== "rows") throw new Error("not refused");
		expect(result.refused.map((r) => [r.index, r.row, r.code, r.conflicts!.map((c) => c.current)])).toEqual([[1, "row_0n", "conflict", ["n0", 7]], [3, "row_3n", "conflict", ["n3", null]]]);
		expect(touched).toBeUndefined();
		expect([engine.schema, engine.revision, engine.query({})]).toEqual(before);
		// The id is free: nothing was done under it.
		expect(engine.editTable({ changeId: "r", author: PI, schema: [ADD], rows: [fill(1)] }).result.ok).toBe(true);
	});
	it("a refused page takes the new column back too", () => {
		let rolledBack = 0;
		const { engine } = table(3, {
			read: () => undefined,
			contentOf: () => new Uint8Array(),
			put: () => {},
			lastWriter: () => undefined,
			create: () => {
				throw new DocumentError("too_large", "No room");
			},
			edit: () => true,
			rolledBack: () => void rolledBack++,
		});
		const before = [engine.schema, engine.revision, engine.rowCount];
		expect(engine.editTable({ changeId: "p", author: PI, schema: [ADD], rows: [{ insert: { Score: 1 }, page: "text" }] }).result).toMatchObject({ ok: false, part: "rows", refused: [{ index: 0, code: "too_large" }] });
		expect([engine.schema, engine.revision, engine.rowCount, rolledBack]).toEqual([...before, 1]);
	});
	it("tells which edit of the schema was refused, before any row", () => {
		const { engine } = table();
		const { schema } = engine;
		const result = engine.editTable({ changeId: "s", author: PI, schema: [ADD, { op: "delete_column", column: "None", expectedFilled: 0 }], rows: [fill(0)] }).result;
		expect(result).toMatchObject({ ok: false, part: "schema", index: 1, code: "address_not_found" });
		expect(engine.schema).toEqual(schema);
		expect(() => engine.editTable({ changeId: "n", author: PI, schema: [], rows: [] })).toThrow("nothing to edit");
	});
	it("changes nothing for another revision, but answers a repeated id as the first time", () => {
		const { engine, mine } = table();
		const read = engine.revision;
		const input = { changeId: "once", author: PI, expectedRevision: read, schema: [ADD], rows: [fill(1)] };
		const first = engine.editTable(input);
		expect(first.result.ok).toBe(true);
		mine("m", 1);
		const again = engine.editTable(input);
		expect(again.result).toEqual(first.result);
		expect(again.touched).toBeUndefined();
		const { revision, schema } = engine;
		const late = engine.editTable({ ...input, changeId: "late" });
		expect(late.result).toEqual({ ok: false, part: "revision", code: "conflict", message: expect.any(String), revision });
		expect(late.touched).toBeUndefined();
		expect([engine.revision, engine.schema, engine.change("late")]).toEqual([revision, schema, undefined]);
	});
});

describe("the revision of the table", () => {
	it("grows with cells, rows, columns, views, reversals, and restores, and with nothing else", () => {
		const { engine, mine } = table(5, { read: () => undefined, create: () => {}, contentOf: () => new Uint8Array(), put: () => {}, lastWriter: () => undefined, edit: () => true, rolledBack: () => {} });
		let last = engine.revision;
		const grows = (run: () => unknown) => {
			run();
			expect(engine.revision).toBeGreaterThan(last);
			last = engine.revision;
		};
		const stays = (run: () => unknown) => {
			run();
			expect(engine.revision).toBe(last);
		};
		engine.recordVersion({ id: "v", kind: "named", at: START });
		grows(() => mine("cells", 1));
		grows(() => engine.edit({ changeId: "move", author: OWNER, ops: [{ op: "rows.move", rowIds: ["row_3n"], place: "start" }] }));
		grows(() => engine.edit({ changeId: "delete", author: OWNER, ops: [{ op: "rows.delete", rowIds: ["row_4n"] }] }));
		grows(() => engine.edit({ changeId: "column", author: OWNER, ops: [{ op: "column.update", columnId: "col_num", name: "N" }] }));
		grows(() => engine.edit({ changeId: "view", author: OWNER, ops: [{ op: "view.update", viewId: "viw_table", name: "V" }] }));
		grows(() => engine.editRows({ changeId: "agent", author: PI, request: { edits: [{ insert: { Name: "x" } }] } }));
		stays(() => engine.keep("agent"));
		stays(() => mine("cells", 2));
		stays(() => engine.reverse({ changeId: "none", author: OWNER, target: "nobody" }));
		stays(() => engine.editRows({ changeId: "page", author: PI, request: { edits: [{ page: "row_1n", ops: [{ op: "write" }] }] } }));
		stays(() => engine.pageChanged({ rowId: "row_1n", hasPage: false, author: OWNER }));
		stays(() => engine.openVersion("v").openQuery("q", { query: { definition: {} }, windows: [{ from: 0, to: 5 }] }));
		grows(() => engine.reverse({ changeId: "undo", author: OWNER, target: "delete" }));
		grows(() => engine.restoreVersion({ changeId: "restore", author: OWNER, versionId: "v" }));
	});
	it("does not go back or repeat after a trim, a rollback, or opening again", () => {
		const { sql, engine, options, mine } = table();
		mine("a", 1);
		const before = engine.revision;
		engine.trimHistory(0);
		expect(engine.revision).toBe(before);
		let inside = 0;
		expect(() => sql.transaction(() => {
			mine("b", 2);
			mine("c", 3);
			inside = engine.revision;
			throw new Error("host");
		})).toThrow("host");
		engine.reset();
		expect(engine.revision).toBeGreaterThan(inside);
		const after = engine.revision;
		engine.reset();
		const again = new TableEngine(sql, options);
		expect([engine.revision, again.revision]).toEqual([after, after]);
		again.edit({ changeId: "d", author: OWNER, ops: [{ op: "rows.delete", rowIds: ["row_1n"] }] });
		expect(again.revision).toBe(after + 1);
	});
});
