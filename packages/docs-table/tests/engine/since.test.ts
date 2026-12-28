import type { AgentRowEdit, CellValue } from "@pika/documents/table";
import { describe, expect, it, onTestFailed } from "vitest";
import { type Refusal, type ScriptRowEdit, TableEngine, type TransactTable } from "../../src/engine/index.ts";
import { openDatabase } from "./database.ts";
import type { PlainRow } from "./naive.ts";
import { step } from "./steps.ts";
import { ADA, COLUMNS, EDITABLE, OWNER, PI, START, World } from "./world.ts";

const list = <T>(length: number, make: (i: number) => T) => Array.from({ length }, (_, i) => make(i));
const ALL = { query: { definition: {} }, windows: [{ from: 0, to: 500 }] };

function table(rows = 5) {
	const sql = openDatabase();
	const engine = new TableEngine(sql, { now: () => START });
	engine.create({ changeId: "create", author: OWNER }, { revision: 1, columns: COLUMNS, primaryColumnId: "col_name", views: [{ id: "viw_table", name: "Table", type: "table", columns: [] }] });
	engine.edit({ changeId: "fill", author: OWNER, ops: [{ op: "rows.insert", rows: list(rows, (i) => ({ rowId: `row_${i}n`, cells: { col_name: `n${i}`, col_num: i } })), place: "start" }] });
	let n = 0;
	const run = <T>(script: (t: TransactTable) => T, dryRun = false) => engine.transact({ changeId: `s${++n}`, author: PI, dryRun }, script).result;
	const mine = (rowId: string, cells: Record<string, CellValue>) => {
		const changeId = `m${++n}`;
		expect(engine.edit({ changeId, author: OWNER, ops: [{ op: "cells.set", rows: [{ rowId, cells }] }] }).result.ok).toBe(true);
		return changeId;
	};
	const edit = (edits: ScriptRowEdit[]) => run((t) => void t.editRows(edits));
	const undo = (target: string) => engine.reverse({ changeId: `u${++n}`, author: OWNER, target });
	return { sql, engine, run, mine, edit, undo };
}
const refusedRows = (result: { ok: true } | ({ ok: false } & Refusal)) => {
	if (result.ok || result.part !== "rows") throw new Error(`no refused rows: ${JSON.stringify(result)}`);
	return result.refused;
};
const set = (i: number, cells: Record<string, CellValue>, since: number): ScriptRowEdit => ({ update: `row_${i}n`, cells: cells as never, since });

describe("edits since a revision", () => {
	it("mind only the cells they write, and only what they hold now", () => {
		const { engine, mine, edit } = table();
		const read = engine.revision;
		mine("row_0n", { col_name: "mine", col_sel: "opt_todo" });
		expect(edit([set(0, { Number: 50 }, read)]).ok).toBe(true);
		mine("row_1n", { col_num: 7 });
		mine("row_2n", { col_num: 7 });
		mine("row_2n", { col_num: 2 });
		mine("row_3n", { col_check: true });
		mine("row_4n", { col_check: true });
		mine("row_4n", { col_check: false });
		const result = edit([set(1, { Number: 9, Name: "x" }, read), set(2, { Number: 9 }, read), set(3, { Done: false, Number: 1 }, read), set(4, { Done: true }, read)]);
		expect(refusedRows(result)).toEqual([
			{ index: 0, row: "row_1n", code: "conflict", message: expect.any(String), conflicts: [{ address: "row:row_1n/col_num", field: "Number", current: 7 }] },
			{ index: 2, row: "row_3n", code: "conflict", message: expect.any(String), conflicts: [{ address: "row:row_3n/col_check", field: "Done", current: true }] },
		]);
		// The answer of the refusal is a token too.
		expect(edit([set(1, { Number: 9 }, result.revision)]).ok).toBe(true);
	});
	it("an unchecked box is false in a conflict and as expected value", () => {
		const { engine, mine, edit } = table();
		expect(edit([{ update: "row_0n", cells: { Done: false }, expected: { Done: false } }]).ok).toBe(true);
		expect(refusedRows(edit([{ update: "row_0n", cells: { Done: false }, expected: { Done: true } }]))[0]!.conflicts).toMatchObject([{ expected: "true", current: false }]);
		mine("row_0n", { col_check: true });
		const read = engine.revision;
		mine("row_0n", { col_check: false });
		expect(refusedRows(edit([set(0, { Done: true }, read)]))[0]!.conflicts).toEqual([{ address: "row:row_0n/col_check", field: "Done", current: false }]);
	});
	it("do not mind what the script wrote itself, but what others wrote before it", () => {
		const { engine, run, mine } = table();
		const read = engine.revision;
		mine("row_1n", { col_num: 7 });
		const own = (t: TransactTable) => t.patch([{ where: "all", set: { Number: 100 } }]);
		expect(run((t) => { own(t); t.editRows([set(0, { Number: 1 }, read)]); own(t); t.editRows([set(0, { Number: 2 }, read)]); }).ok).toBe(true);
		mine("row_0n", { col_num: 0 });
		mine("row_1n", { col_num: 7 });
		// The value others left is told, not the one of the script.
		const result = run((t) => { own(t); t.editRows([set(1, { Number: 1 }, read)]); });
		expect(refusedRows(result)[0]!.conflicts).toMatchObject([{ current: 7 }]);
		// Back at the value of the revision.
		mine("row_1n", { col_num: 1 });
		expect(run((t) => { own(t); t.editRows([set(1, { Number: 5 }, read)]); }).ok).toBe(true);
		// Rows and columns the script made have no history.
		const now = engine.revision;
		expect(run((t) => {
			t.editSchema([{ op: "add_column", name: "Score", type: "number" }, { op: "convert_column", column: "Number", type: "text" }]);
			const [made] = t.editRows([{ insert: { Name: "new", Score: 1 } }]).rows;
			t.editRows([{ update: made!.row, cells: { Score: 2 }, since: read }, set(3, { Score: 3, Number: "three" }, now), { delete: made!.row, since: read }]);
		}).ok).toBe(true);
	});
	it("a delete minds every cell, a deleted row is deleted, and new rows and columns count as empty before", () => {
		const { engine, mine, edit } = table();
		const read = engine.revision;
		mine("row_0n", { col_link: { url: "https://a.org" } });
		engine.edit({ changeId: "del", author: OWNER, ops: [{ op: "rows.delete", rowIds: ["row_1n"] }, { op: "rows.insert", rows: [{ rowId: "row_9n", cells: { col_name: "new" } }], place: "start" }, { op: "rows.move", rowIds: ["row_3n"], place: "start" }] });
		engine.edit({ changeId: "col", author: OWNER, ops: [{ op: "column.add", column: { id: "col_extra", name: "Extra", type: "text", options: {} } }, { op: "cells.set", rows: [{ rowId: "row_2n", cells: { col_extra: "e" } }] }] });
		const remove = (i: number): ScriptRowEdit => ({ delete: `row_${i}n`, since: read });
		expect(refusedRows(edit([remove(0), remove(1), remove(2), remove(3), remove(9), set(9, { Number: 1 }, read), set(9, { Name: "x" }, read)])).map((r) => [r.index, r.code, r.conflicts?.map((c) => [c.field, c.current])])).toEqual([
			[0, "conflict", [["Link", "https://a.org"]]], [1, "deleted", undefined], [2, "conflict", [["Extra", "e"]]], [4, "conflict", [["Name", "new"]]], [6, "conflict", [["Name", "new"]]],
		]);
		// A row that was deleted and came back is what it was.
		engine.reverse({ changeId: "back", author: OWNER, target: "del" });
		expect(edit([remove(1)]).ok).toBe(true);
	});
	it("need exactly one guard, and a revision the table had", () => {
		const { engine, edit } = table();
		const read = engine.revision;
		const both = { update: "row_0n", cells: { Number: 1 }, expected: { Number: 0 }, since: read } as ScriptRowEdit;
		const neither = { update: "row_0n", cells: { Number: 1 } } as unknown as AgentRowEdit;
		const codes = (edits: ScriptRowEdit[]) => refusedRows(edit(edits)).map((r) => [r.index, r.code]);
		expect(codes([both, neither, { delete: "row_1n" } as never])).toEqual([[0, "invalid_operation"], [1, "expected_required"], [2, "expected_required"]]);
		expect(codes([read + 1, 0, -1, 1.5, "1" as never, null as never].map((since) => set(0, { Number: 1 }, since)))).toEqual(list(6, (i) => [i, "invalid_request"]));
		expect(codes([set(0, { None: 1 }, read), { update: "row_none", cells: {}, since: read }])).toEqual([[0, "address_not_found"], [1, "address_not_found"]]);
	});
	it("a converted column is changed, also when it got its old type back in between", () => {
		const { engine, edit } = table();
		const read = engine.revision;
		const { token } = engine.previewColumnChange("col_num", { type: "text", options: {} });
		engine.edit({ changeId: "conv", author: OWNER, ops: [{ op: "column.convert", columnId: "col_num", to: { type: "text", options: {} }, token }] });
		const between = engine.revision;
		expect(refusedRows(edit([set(0, { Number: "x" }, read), set(1, { Name: "x" }, read)]))).toMatchObject([{ index: 0, conflicts: [{ field: "Number", current: "0" }] }]);
		expect(edit([set(1, { Name: "x" }, read)]).ok).toBe(true);
		engine.reverse({ changeId: "back", author: OWNER, target: "conv" });
		expect(refusedRows(edit([set(0, { Number: 1 }, between)]))).toMatchObject([{ conflicts: [{ current: 0 }] }]);
		expect(edit([set(0, { Number: 1 }, read)]).ok).toBe(true);
	});
	it("undo and restored versions count by what they leave", () => {
		const { engine, mine, edit, undo } = table();
		engine.recordVersion({ id: "v", kind: "named", at: START });
		const first = engine.revision;
		const change = mine("row_0n", { col_num: 70 });
		const second = engine.revision;
		undo(change);
		expect(refusedRows(edit([set(0, { Number: 1 }, first), set(0, { Number: 1 }, second)])).map((r) => r.index)).toEqual([1]);
		expect(edit([set(0, { Name: "z" }, second)]).ok).toBe(true);
		const third = engine.revision;
		engine.restoreVersion({ changeId: "restore", author: OWNER, versionId: "v" });
		expect(refusedRows(edit([set(0, { Name: "x" }, third)]))[0]!.conflicts).toMatchObject([{ current: "n0" }]);
		expect(edit([set(0, { Name: "x", Number: 3 }, first)]).ok).toBe(true);
	});
	it("answers back to the newest change that was trimmed, and not further", () => {
		const { engine, mine, edit } = table();
		const revisions = list(4, (i) => {
			mine("row_4n", { col_num: 10 + i });
			return engine.revision;
		});
		// All but the newest change go.
		engine.trimHistory(0);
		expect(refusedRows(edit([set(0, { Number: 1 }, revisions[1]!)]))).toEqual([{ index: 0, row: "row_0n", code: "conflict", message: expect.any(String), reason: "history_gone" }]);
		expect(refusedRows(edit([set(4, { Number: 1 }, revisions[2]!)]))[0]!.conflicts).toMatchObject([{ current: 13 }]);
		expect(edit([set(0, { Number: 1 }, revisions[2]!)]).ok).toBe(true);
	});
	it("a page alone makes no revision, and one that a rollback skipped was never there", () => {
		const { sql, engine, mine, edit } = table();
		const read = engine.revision;
		engine.pageChanged({ rowId: "row_0n", hasPage: true, author: OWNER });
		expect(edit([set(0, { Number: 1 }, read)]).ok).toBe(true);
		const before = engine.revision;
		expect(() => sql.transaction(() => { mine("row_1n", { col_num: 8 }); mine("row_1n", { col_num: 9 }); throw new Error("host"); })).toThrow("host");
		engine.reset();
		const raised = engine.revision;
		expect(raised).toBe(before + 3);
		mine("row_2n", { col_num: 5 });
		expect(refusedRows(edit([set(1, { Number: 2 }, before + 1), set(2, { Number: 2 }, raised)])).map((r) => [r.index, r.code])).toEqual([[0, "invalid_request"], [1, "conflict"]]);
		expect(edit([set(1, { Number: 2 }, raised)]).ok).toBe(true);
	});
	it("every outcome has a revision that is a token", () => {
		const { engine, run, mine } = table();
		const write = (t: TransactTable) => t.patch([{ where: "all", set: { Number: 5 } }]);
		const first = engine.transact({ changeId: "x", author: PI }, write).result;
		expect(first.revision).toBe(engine.revision);
		expect([run((t) => t.describe().rows), run(write, true), run((t) => t.editRows([]))].map((r) => r.revision)).toEqual(list(3, () => engine.revision));
		mine("row_0n", { col_num: 6 });
		// Repeated: the revision that belongs to the first answer.
		expect(engine.transact({ changeId: "x", author: PI }, write).result).toEqual(first);
		expect(engine.transact({ changeId: "y", author: PI, expectedRevision: first.revision }, write).result).toMatchObject({ ok: false, part: "revision", revision: engine.revision });
	});
	it("a large change of the owner is read in blocks; a patch names the first rows", () => {
		const { engine, mine, run, edit } = table(0);
		engine.edit({ changeId: "many", author: OWNER, ops: [{ op: "rows.insert", rows: list(7_000, (i) => ({ rowId: `row_${i}n`, cells: { col_num: i % 2 ? null : 3, col_name: `n${i}` } })), place: "start" }] });
		const read = engine.revision;
		const { query } = engine.openQuery("w", { query: { definition: {} }, windows: [] });
		engine.edit({ changeId: "clear", author: OWNER, ops: [{ op: "range.clear", range: { queryId: "w", revision: query.revision, from: 0, to: 6_000, columnIds: ["col_num"] } }], client: { queries: new Map([["w", query]]) } });
		expect(refusedRows(edit(list(1_000, (i) => set(i * 7, { Number: 1 }, read)))).length).toBe(Math.ceil(6_000 / 14));
		const patch = (since: number, name = "Number") => run((t) => t.patch([{ where: { filter: { column: "Name", op: "is_not_empty" } }, set: { [name]: 4 }, since }]));
		expect(patch(read)).toMatchObject({ ok: false, part: "patches", index: 0, code: "conflict", conflictingRows: 3_000, conflicts: list(20, (i) => ({ address: `row:row_${i * 2}n/col_num`, field: "Number", current: null })) });
		expect(patch(read + 99)).toMatchObject({ ok: false, code: "invalid_request" });
		// Rows added since, and other columns, are no conflict.
		const now = engine.revision;
		engine.edit({ changeId: "add", author: OWNER, ops: [{ op: "rows.insert", rows: [{ rowId: "row_new", cells: { col_num: 8, col_name: "new" } }], place: "start" }] });
		mine("row_0n", { col_name: "other" });
		expect(patch(now)).toMatchObject({ ok: true, value: [{ matched: 7_001, changed: 7_001 }] });
		engine.trimHistory(0);
		expect(patch(now)).toMatchObject({ ok: false, part: "patches", code: "conflict", reason: "history_gone" });
	});
});

const SEEDS = process.env.PIKA_TABLE_SEED ? [Number(process.env.PIKA_TABLE_SEED)] : list(Number(process.env.PIKA_TABLE_SEEDS ?? 40), (i) => 12_000 + i);
describe("random edits since a revision agree with full copies of all revisions", () => {
	it.each(SEEDS)("seed %i", (seed) => {
		onTestFailed(() => console.error(`repeat with PIKA_TABLE_SEED=${seed}`));
		const world = new World(seed);
		const { engine, random } = world;
		/** The rows at each revision, also at those that made none of their own. */
		const copies = new Map<number, Map<string, PlainRow["cells"]>>();
		const present = () => {
			const { message, query } = engine.openQuery("now", ALL);
			query.close();
			return message.windows[0]!.rows.map(({ id, cells }) => ({ id, cells: { ...cells } }));
		};
		const keep = () => copies.set(engine.revision, new Map(present().map((row) => [row.id, row.cells])));
		const changes: string[] = [];
		const versions: string[] = [];
		const same = (a: CellValue | undefined, b: CellValue | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
		let conflicts = 0;
		for (let i = 0; i < 40; i++) {
			world.now += 60_000;
			const changeId = world.newChangeId();
			const kind = random.int(12);
			if (kind === 0 && changes.length > 0) {
				const target = random.pick(changes);
				if (engine.change(target)!.revertible) engine.reverse({ changeId, author: OWNER, target });
			} else if (kind === 1 && versions.length > 0) engine.restoreVersion({ changeId, author: OWNER, versionId: random.pick(versions) });
			else if (kind === 2) engine.recordVersion({ id: `v${versions.push(`v${versions.length}`) - 1}`, kind: "named", at: world.now });
			else {
				const author = random.pick([OWNER, OWNER, PI, ADA]);
				expect(engine.edit({ changeId, author, ops: step(world, author) }).result.ok).toBe(true);
				changes.push(changeId);
			}
			world.rows = present();
			keep();
			if (i < 8 || random.chance(0.4) || world.rows.length === 0) continue;

			const known = [...copies.keys()];
			const now = new Map(world.rows.map((row) => [row.id, row.cells]));
			const edits = random.some(world.rows, 5).map((row): ScriptRowEdit => {
				// Not while the row was deleted: what a reversal changes in a deleted row nobody sees, and no copy has it.
				const first = known.find((revision) => copies.get(revision)!.has(row.id))!;
				const fair = known.filter((revision) => revision < first || copies.get(revision)!.has(row.id));
				const since = random.pick(random.chance(0.5) ? fair : fair.slice(-6));
				return random.chance(0.25) ? { delete: row.id, since } : { update: row.id, cells: random.cells(3) as never, since };
			});
			const expected = edits.flatMap((edit, index) => {
				const id = "update" in edit ? edit.update : (edit as { delete: string }).delete;
				const written = "update" in edit ? Object.keys(edit.cells) : EDITABLE.map((column) => column.id);
				const before = copies.get((edit as { since: number }).since)!.get(id);
				const cells = written.filter((column) => !same(before?.[column], now.get(id)![column]));
				return cells.length > 0 ? [`${index}: ${cells.sort().join()}`] : [];
			});
			conflicts += expected.length;
			// Writes of the script before them must not matter.
			const first = random.chance(0.5) ? random.some(world.rows, 4).map((row): AgentRowEdit => {
				const cells = random.cells(3);
				return { update: row.id, cells: cells as never, expected: Object.fromEntries(Object.keys(cells).map((column) => [column, row.cells[column] ?? null])) as never };
			}) : [];
			const { result } = engine.transact({ changeId: world.newChangeId(), author: PI, dryRun: random.chance(0.5) }, (t) => {
				if (first.length > 0) t.editRows(first);
				t.editRows(edits);
			});
			const got = result.ok ? [] : refusedRows(result).map((r) => {
				for (const { address, current } of r.conflicts!) {
					const column = COLUMNS.find((c) => address.endsWith(`/${c.id}`))!;
					if (column.type === "number" || column.type === "text") expect(current).toEqual(now.get(r.row!)![column.id] ?? null);
				}
				return `${r.index}: ${r.conflicts!.map((c) => c.address.split("/")[1]).sort().join()}`;
			});
			expect(got).toEqual(expected);
			world.rows = present();
			keep();
		}
		expect(conflicts).toBeGreaterThan(0);
	});
});
