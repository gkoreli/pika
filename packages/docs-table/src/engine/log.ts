/** Cells in the log: one entry each, or in blocks. */
import type { Database, SqlParam } from "./sql.ts";

/** Cells of one block: `c` columns, `i` rows, `b` and `a` before and after by column; a single value stands for all rows. */
export interface Block {
	c: number[];
	i: number[];
	b: SqlParam[][];
	a: After;
	/** When and by whom each row was edited before. */
	t: number[];
	y: number[];
}
export type After = { all: SqlParam[] } | { each: SqlParam[][] };
export const afterOf = (after: After, column: number, row: number): SqlParam => ("all" in after ? after.all[column]! : after.each[column]![row]!);

/** One number for a cell: SQL columns stay far below 2^20. */
export const cellKey = (row: number, col: number): number => row * 2 ** 20 + col;

/** What changes with `seq >= from` wrote over, the oldest first. Blocks are read one at a time. `emit` returns true to stop. */
export function eachCellBefore(db: Database, from: number, emit: (seq: number, row: number, col: number, before: SqlParam, n: number) => boolean): void {
	for (let last = db.first<{ n: number | null }>("SELECT min(n) AS n FROM tbl_log WHERE seq >= ?", from)!.n; last !== null; ) {
		const entries = db.all<{ n: number; seq: number; kind: string; col: number; row: number; before: SqlParam }>(
			"SELECT n, seq, kind, col, row, CASE kind WHEN 'c' THEN before END AS before FROM tbl_log WHERE n >= ? AND kind IN ('b', 'c') ORDER BY n LIMIT 2000", last,
		);
		if (entries.length === 0) return;
		last = entries.at(-1)!.n + 1;
		for (const { n, seq, kind, col, row, before } of entries) {
			if (kind === "c") {
				if (emit(seq, row, col, before, n)) return;
				continue;
			}
			const block = JSON.parse(db.first<{ before: string }>("SELECT before FROM tbl_log WHERE n = ?", n)!.before) as Block;
			for (const [c, column] of block.c.entries()) {
				for (const [i, id] of block.i.entries()) {
					const old = block.b[c]![i]!;
					if (old !== afterOf(block.a, c, i) && emit(seq, id, column, old, n)) return;
				}
			}
		}
	}
}
