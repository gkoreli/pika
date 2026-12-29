import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { TableEngine } from "../../src/engine/index.ts";
import { rewriteNumberedParams, type SqlRow } from "../../src/engine/sql.ts";

const opened: DatabaseSync[] = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.close();
});

/** Simulates Node 22.19's `node:sqlite`, which throws `column index out of range` on numbered `?1` bindings. */
function openNode22CompatDatabase() {
	const raw = new DatabaseSync(":memory:");
	opened.push(raw);
	let depth = 0;
	let rejectedCount = 0;
	return {
		get rejectedCount() {
			return rejectedCount;
		},
		exec(sql: string, ...params: (string | number | null)[]) {
			if (params.length > 0 && /\?\d/.test(sql)) {
				rejectedCount++;
				throw new Error("column index out of range");
			}
			return raw.prepare(sql).all(...params) as SqlRow[];
		},
		transaction<T>(run: () => T): T {
			const name = `s${depth++}`;
			raw.exec(`SAVEPOINT ${name}`);
			try {
				const value = run();
				raw.exec(`RELEASE ${name}`);
				return value;
			} catch (error) {
				raw.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
				throw error;
			} finally {
				depth--;
			}
		},
	};
}

describe("rewriteNumberedParams and Node 22.19 node:sqlite compatibility", () => {
	it("rewrites repeated, out-of-order, sparse, and literal-quoted numbered parameters accurately", () => {
		expect(rewriteNumberedParams("SELECT * FROM t WHERE a = ?1 OR b = ?1 AND c = ?2", ["x", 42])).toEqual({
			sql: "SELECT * FROM t WHERE a = ? OR b = ? AND c = ?",
			params: ["x", "x", 42],
		});
		expect(rewriteNumberedParams("SELECT * FROM t WHERE id = ?3", ["unused1", "unused2", 99])).toEqual({
			sql: "SELECT * FROM t WHERE id = ?",
			params: [99],
		});
		expect(rewriteNumberedParams("SELECT * FROM t WHERE a = '?1' AND b = 'it''s ?2' AND \"?1\" = ?1", ["val"])).toEqual({
			sql: "SELECT * FROM t WHERE a = '?1' AND b = 'it''s ?2' AND \"?1\" = ?",
			params: ["val"],
		});
	});

	it("latches fallback on first column index out of range error and runs filtered patch, query, search, and live order cleanly", () => {
		const sql = openNode22CompatDatabase();
		const engine = new TableEngine(sql);
		engine.create(
			{ changeId: "init", author: { kind: "owner" } },
			{
				revision: 1,
				columns: [
					{ id: "col_name", name: "Name", type: "text", options: {} },
					{ id: "col_state", name: "State", type: "text", options: {} },
				],
				primaryColumnId: "col_name",
				views: [{ id: "viw_all", name: "All", type: "table", columns: [] }],
			},
		);
		engine.edit({
			changeId: "seed",
			author: { kind: "owner" },
			ops: [
				{
					op: "rows.insert",
					rows: [
						{ rowId: "row_1", cells: { col_name: "East gate", col_state: "open" } },
						{ rowId: "row_2", cells: { col_name: "West gate", col_state: "closed" } },
					],
					place: "start",
				},
			],
		});

		const { query: live, message } = engine.openQuery("q1", {
			query: { viewId: "viw_all", quickFilter: { columnId: "col_state", type: "text", op: "is", value: "open" } },
			windows: [{ from: 0, to: 10 }],
		});
		expect(message.total).toBe(1);
		expect(sql.rejectedCount).toBe(1);

		const patched = engine.transact({ changeId: "patch", author: { kind: "owner" } }, (t) =>
			t.patch([{ where: { filter: { column: "col_state", op: "is", value: "open" } }, set: { Name: "North gate" } }]),
		);
		expect(patched.result).toMatchObject({ ok: true, value: [{ matched: 1, changed: 1 }] });
		expect(engine.query({ search: "North" }).rows.map((r) => r.cells.Name)).toEqual(["North gate"]);
		expect(engine.summarize({ filter: { column: "col_state", op: "is", value: "open" }, summaries: [{ kind: "count" }] }).total).toEqual([1]);
		// Fallback stayed latched after the very first rejection — no repeated throws on subsequent queries.
		expect(sql.rejectedCount).toBe(1);
		live.close();
	});
});
