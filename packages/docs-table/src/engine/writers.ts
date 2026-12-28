/** Who wrote a cell last, for the few cells whose value was not the expected one, and who changed new rows that an undo keeps. */
import type { Author } from "@pika/documents";
import { afterOf, type Block, cellKey } from "./log.ts";
import type { Database, SqlParam } from "./sql.ts";
import type { Store } from "./store.ts";

export interface AskedCell {
	/** Internal id, and SQL column. */
	row: number;
	col: number;
	/** The last entry of the log that counts. */
	until: number;
}
/** Entries and cells of the log that are looked at, the newest first. */
const LOOKED_AT = 10_000;
interface Values {
	before: SqlParam;
	after: SqlParam;
}

/**
 * The cells that entries up to `until` wrote, the newest first, back to the change `oldest`, until `visit` returns true. Returns the change
 * after which every entry was visited. `values`: before and after.
 */
function lookBack(db: Database, until: number, oldest: number, visit: (n: number, seq: number, row: number, col: number, values: () => Values) => boolean): number {
	let looked = 0;
	for (let next = until; ; ) {
		const entries = db.all<{ n: number; seq: number; kind: string; col: number; row: number }>("SELECT n, seq, kind, col, row FROM tbl_log WHERE n <= ? ORDER BY n DESC LIMIT 1000", next);
		if (entries.length === 0) return Number.NEGATIVE_INFINITY;
		for (const { n, seq, kind, col, row } of entries) {
			if (seq < oldest || looked >= LOOKED_AT) return seq;
			next = n - 1;
			looked++;
			if (kind !== "b" && kind !== "c") continue;
			const read = () => db.first<Values>("SELECT before, after FROM tbl_log WHERE n = ?", n)!;
			if (kind === "c") {
				if (visit(n, seq, row, col, read)) return seq;
				continue;
			}
			const block = JSON.parse(read().before as string) as Block;
			looked += block.i.length * block.c.length;
			for (const [c, column] of block.c.entries()) {
				for (const [i, id] of block.i.entries()) {
					const [before, after] = [block.b[c]![i]!, afterOf(block.a, c, i)];
					if (before !== after && visit(n, seq, id, column, () => ({ before, after }))) return seq;
				}
			}
		}
	}
}

/** One entry per cell; undefined when the history, or the part of it that is looked at, does not reach back to the write. */
export function lastWriters(store: Store, cells: readonly AskedCell[]): (Author | undefined)[] {
	const { db } = store;
	const list = (values: number[]) => JSON.stringify([...new Set(values)]);
	const born = (table: string, key: string, values: number[]) =>
		new Map(db.all<{ id: number; born: number | null }>(`SELECT ${key} AS id, born FROM ${table} WHERE ${key} IN (SELECT value FROM json_each(?))`, list(values)).map((entry) => [entry.id, entry.born ?? 0]));
	const [rows, columns] = [born("tbl_rows", "id", cells.map(({ row }) => row)), born("tbl_columns", "n", cells.map(({ col }) => col))];
	/** The change that made row and column: it wrote what no entry names. */
	const origins = cells.map(({ row, col }) => Math.max(rows.get(row)!, columns.get(col)!));
	const oldest = Math.min(...origins);

	const waiting = new Map<number, number[]>();
	for (const [i, { row, col }] of cells.entries()) waiting.set(cellKey(row, col), [...(waiting.get(cellKey(row, col)) ?? []), i]);
	const writers = new Map<number, number>();
	const reached = lookBack(db, Math.max(...cells.map(({ until }) => until)), oldest, (n, seq, row, col) => {
		for (const i of waiting.get(cellKey(row, col)) ?? []) if (n <= cells[i]!.until && !writers.has(i)) writers.set(i, seq);
		return writers.size === cells.length;
	});
	const seqs = cells.map((_, i) => writers.get(i) ?? (origins[i]! > reached ? origins[i]! : undefined));
	const known = seqs.filter((seq) => seq !== undefined);
	const authors = new Map(db.all<{ seq: number; author: number }>("SELECT seq, author FROM tbl_changes WHERE expired IS NULL AND seq IN (SELECT value FROM json_each(?))", list(known)).map(({ seq, author }) => [seq, author]));
	return seqs.map((seq) => {
		const author = seq === undefined ? undefined : authors.get(seq);
		return author === undefined ? undefined : store.authorOf(author);
	});
}
/**
 * Of rows that the change `since` added: who wrote last into a cell that has another value than right after it. `until`: the last entry of
 * the log that counts. `own`: changes that are not looked at. A row is absent when no cell is found, or when the part of the history that is looked at does not reach back to `since`.
 */
export function lastRowWriters(store: Store, rows: ReadonlySet<number>, since: number, until: number, own?: ReadonlySet<number>): Map<number, Author> {
	const { db } = store;
	const cells = new Map<number, { row: number; seq: number; first: SqlParam; last: SqlParam }>();
	const reached = lookBack(db, until, since + 1, (_n, seq, row, col, values) => {
		if (!rows.has(row) || own?.has(seq)) return false;
		const { before, after } = values();
		const cell = cells.get(cellKey(row, col));
		if (cell) cell.first = before;
		else cells.set(cellKey(row, col), { row, seq, first: before, last: after });
		return false;
	});
	const found = new Map<number, Author>();
	if (reached > since) return found;
	const writers = new Map<number, number>();
	// The newest first, so the first one of a row is the last writer.
	for (const { row, seq, first, last } of cells.values()) if (first !== last && !writers.has(row)) writers.set(row, seq);
	const authors = new Map(db.all<{ seq: number; author: number }>("SELECT seq, author FROM tbl_changes WHERE seq IN (SELECT value FROM json_each(?))", JSON.stringify([...new Set(writers.values())])).map(({ seq, author }) => [seq, author]));
	for (const [row, seq] of writers) found.set(row, store.authorOf(authors.get(seq)!));
	return found;
}
