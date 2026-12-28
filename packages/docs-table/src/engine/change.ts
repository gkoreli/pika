/** One change while it is made: every write goes through here, so that the log, the marks, and the derived texts always follow. */
import type { Author, JsonValue } from "@pika/documents";
import { TABLE_LIMITS, type TableSchema } from "@pika/documents/table";
import { DocumentError } from "@pika/documents";
import { type After, afterOf, type Block, cellKey, eachCellBefore } from "./log.ts";
import { keysBetween } from "./ord.ts";
import { chunks, needsBinding, type SqlParam } from "./sql.ts";
import type { SchemaState, Store } from "./store.ts";
import { hash } from "./values.ts";

/** Edits with more cells are logged in blocks instead of cell by cell. */
export const BLOCK_CELLS = 5_000;
const BLOCK_BYTES = 1_000_000;

/** Where the author asked for rows to appear. */
export interface Asked {
	ids: number[];
	place: "start" | { after: number | null; before: number | null };
}
/** What open queries need to know of a change. */
export interface Touched {
	seq: number;
	rows: Set<number>;
	/** SQL columns whose cells changed; -2 and -3 are time and author of the last edit. */
	columns: Set<number>;
	/** Rows that came, went, or got another place in the manual order. */
	order: Set<number>;
	inserted: Set<number>;
	asked: Asked[];
	schema: boolean;
	authors: boolean;
	/** Marks, or whether a page has content. */
	marks: boolean;
	pages: boolean;
	/** Earlier changes of agents, by `seq`, whose cells got other values. */
	overwritten: Set<number>;
}
export const touchedNothing = (seq: number): Touched => ({
	seq, rows: new Set(), columns: new Set(), order: new Set(), inserted: new Set(), asked: [], schema: false, authors: false, marks: false, pages: false, overwritten: new Set(),
});

export interface Move {
	id: number;
	/** Order keys. */
	before: string;
	after: string;
}
export interface NewRow {
	rowId: string;
	ord: string;
	/** By SQL column. */
	cells: ReadonlyMap<number, SqlParam>;
}

/** Column, row, value before and after, and when and by whom the row was edited before. */
type LoggedCell = [col: number, row: number, before: SqlParam, after: SqlParam, at: number, by: number];
const sizeOf = (value: SqlParam) => (typeof value === "string" ? value.length : 8);
const entryBytes = (before: SqlParam, after: SqlParam) => 40 + sizeOf(before) + sizeOf(after);

export class Change {
	readonly seq: number;
	readonly at: number;
	readonly touched: Touched;
	/** Groups the log: within one step no cell comes twice. */
	step = 0;
	readonly #store: Store;
	readonly #author: number;
	readonly #isAgent: boolean;
	readonly #logged: boolean;
	#bytes = 0;
	/** It brings back earlier values, which can be those of agents. */
	restores = false;
	/** The number of the write that goes on, when one change has several with reads between them. */
	write = 0;
	#orderedAt = 0;
	readonly #columnAt = new Map<number, number>();
	readonly #marked = new Map<number, Set<number>>();
	readonly #again = new Set<number>();

	/** `logged: false` writes only what a later rollback takes back. */
	constructor(store: Store, seq: number, author: Author, at: number, logged = true, { n, renamed } = store.author(author)) {
		this.#store = store;
		this.seq = seq;
		this.at = at;
		this.#author = n;
		this.#isAgent = author.kind === "agent";
		this.#logged = logged;
		this.touched = touchedNothing(seq);
		this.touched.authors = renamed;
	}
	/** Stored at once, because reads and previews in the same change must see it. */
	touchColumn(n: number): void {
		if (n > 0 && !this.touched.columns.has(n)) this.#store.db.run("UPDATE tbl_columns SET changed = ? WHERE n = ?", this.seq, n);
		this.touched.columns.add(n);
		this.#columnAt.set(n, this.write);
	}
	/** Whether rows came, went, or moved, or cells of the columns changed, after the write with this number. */
	movedSince(write: number, columns: ReadonlySet<number>): boolean {
		return this.#orderedAt > write || [...columns].some((n) => (this.#columnAt.get(n) ?? 0) > write);
	}
	/** A cell that has its old value again at the end is not marked as changed. */
	finish(): void {
		if (this.#again.size === 0) return;
		eachCellBefore(this.#store.db, this.seq, (_seq, row, col, before) => {
			if (this.#again.delete(cellKey(row, col))) this.#store.db.run("DELETE FROM tbl_marks WHERE row = ? AND col = ? AND seq = ? AND after IS ?", row, col, this.seq, before);
			return this.#again.size === 0;
		});
	}
	/** Which cells the agent wrote, and which of them more than once. */
	#noteMark(row: number, col: number): void {
		let rows = this.#marked.get(col);
		if (!rows) this.#marked.set(col, (rows = new Set()));
		if (rows.has(row)) this.#again.add(cellKey(row, col));
		else rows.add(row);
	}
	get bytes(): number {
		return this.#bytes;
	}

	#log(kind: string, entry: { col?: number; row?: number; before?: SqlParam; after?: SqlParam; at?: number; by?: number }): void {
		if (!this.#logged) return;
		const { col = null, row = null, before = null, after = null, at = null, by = null } = entry;
		this.#store.db.run(
			"INSERT INTO tbl_log (seq, step, kind, col, row, before, after, at0, by0) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			this.seq, this.step, kind, col, row, before, after, at, by,
		);
		this.#bytes += entryBytes(before, after);
	}

	/**
	 * Writes cells and returns in how many rows something changed. `total` is the number of cells of the whole operation: it decides how they are
	 * logged. Deleted rows are written like all others.
	 */
	setCells(columns: readonly number[], ids: readonly number[], after: After, total = columns.length * ids.length): number {
		if (columns.length === 0) return 0;
		const asBlocks = total > BLOCK_CELLS;
		const size = Math.min(1_000, Math.max(1, Math.floor(BLOCK_CELLS / columns.length)));
		let changed = 0;
		for (let from = 0; from < ids.length; from += size) {
			const part = ids.slice(from, from + size);
			changed += this.#setPart(columns, part, "all" in after ? after : { each: after.each.map((values) => values.slice(from, from + size)) }, asBlocks);
		}
		return changed;
	}
	#setPart(columns: readonly number[], wanted: readonly number[], values: After, asBlocks: boolean): number {
		const { db } = this.#store;
		const list = JSON.stringify(wanted);
		const present = new Map(
			db.all<Record<string, SqlParam>>(`SELECT id, edit_at, edit_by, ${columns.map((n) => `c${n}`).join(", ")} FROM tbl_rows WHERE id IN (SELECT value FROM json_each(?))`, list)
				.map((row) => [row.id as number, row]),
		);
		// Only rows in which something changes.
		const at = wanted.flatMap((id, i) => {
			const row = present.get(id);
			return row && columns.some((n, c) => row[`c${n}`] !== afterOf(values, c, i)) ? [i] : [];
		});
		if (at.length === 0) return 0;
		const ids = at.map((i) => wanted[i]!);
		const rows = ids.map((id) => present.get(id)!);
		const after: After = "all" in values ? values : { each: values.each.map((column) => at.map((i) => column[i]!)) };

		if (asBlocks) {
			this.#logBlock({
				c: [...columns], i: ids, b: columns.map((n) => rows.map((row) => row[`c${n}`]!)), a: after,
				t: rows.map((row) => row.edit_at as number), y: rows.map((row) => row.edit_by as number),
			});
			if (this.#isAgent) {
				for (const [c, n] of columns.entries()) {
					const changed = [...rows.keys()].filter((i) => rows[i]![`c${n}`] !== afterOf(after, c, i));
					if ("all" in after) this.#markAll(changed.map((i) => ids[i]!), n, after.all[c]!);
					else this.#markEach(changed.map((i) => [ids[i]!, after.each[c]![i]!]), n);
				}
			}
		} else {
			const cells = rows.flatMap((row, i) =>
				columns.flatMap((n, c): LoggedCell[] => {
					const [before, next] = [row[`c${n}`]!, afterOf(after, c, i)];
					return before === next ? [] : [[n, ids[i]!, before, next, row.edit_at as number, row.edit_by as number]];
				}),
			);
			this.#logCells(cells);
		}
		this.#write(columns, ids, after);
		this.#store.follow(columns, ids, (c, i) => afterOf(after, c, i));
		this.#followMarks(columns, ids, (c, i) => (rows[i]![`c${columns[c]!}`] === afterOf(after, c, i) ? undefined : afterOf(after, c, i)));
		for (const id of ids) this.touched.rows.add(id);
		for (const n of [...columns, -2, -3]) this.touchColumn(n);
		return ids.length;
	}
	/** Says in the marks of earlier changes whether the owner wrote over them. `written`: undefined for a cell that stays as it is. */
	#followMarks(columns: readonly number[], ids: readonly number[], written: (column: number, row: number) => SqlParam | undefined): void {
		const { db } = this.#store;
		if (!this.#logged || this.#store.meta<number>("marked") !== 1) return;
		const marks = db.all<{ row: number; col: number; seq: number; after: SqlParam; owner: number | null }>(
			`SELECT m.row, m.col, m.seq, m.after, m.owner FROM json_each(?) j CROSS JOIN tbl_marks m ON m.row = j.value
				WHERE m.seq < ? AND m.col IN (SELECT value FROM json_each(?))`, JSON.stringify(ids), this.seq, JSON.stringify(columns),
		);
		if (marks.length === 0) return;
		const [rowAt, columnAt] = [new Map(ids.map((id, i) => [id, i])), new Map(columns.map((n, c) => [n, c]))];
		const valueIn = (row: number, col: number) => written(columnAt.get(col)!, rowAt.get(row)!);
		/** Cells that have the value of an agent again. */
		const agents = new Set(this.restores ? marks.filter(({ row, col, after }) => valueIn(row, col) === after).map(({ row, col }) => cellKey(row, col)) : []);
		const [others, owners]: [string[], string[]] = [[], []];
		for (const { row, col, seq, after, owner } of marks) {
			const value = valueIn(row, col);
			if (value === undefined) continue;
			this.touched.overwritten.add(seq);
			const isOwners = !this.#isAgent && value !== after && !agents.has(cellKey(row, col));
			if (isOwners !== (owner === 1)) (isOwners ? owners : others).push(JSON.stringify([row, col, seq]));
		}
		for (const [owner, places] of [[null, others], [1, owners]] as const) {
			for (const part of byBytes(places)) db.run("UPDATE tbl_marks SET owner = ? WHERE (row, col, seq) IN (SELECT value->>0, value->>1, value->>2 FROM json_each(?))", owner, part);
		}
	}
	/** One entry per cell, and a mark for each cell of an agent. */
	#logCells(cells: readonly LoggedCell[]): void {
		if (!this.#logged) return;
		const { db } = this.#store;
		const together: string[] = [];
		for (const cell of cells) {
			const [col, row, before, after, at, by] = cell;
			if (needsBinding(before) || needsBinding(after)) {
				this.#log("c", { col, row, before, after, at, by });
				if (this.#isAgent) this.#mark(row, col, after);
				continue;
			}
			this.#bytes += entryBytes(before, after);
			together.push(JSON.stringify(cell));
			if (this.#isAgent) this.#noteMark(row, col);
		}
		for (const part of byBytes(together)) {
			db.run(
				`INSERT INTO tbl_log (seq, step, kind, col, row, before, after, at0, by0)
					SELECT ?, ?, 'c', value->>0, value->>1, value->>2, value->>3, value->>4, value->>5 FROM json_each(?)`,
				this.seq, this.step, part,
			);
			if (!this.#isAgent) continue;
			db.run(
				`INSERT INTO tbl_marks (row, col, seq, after) SELECT value->>1, value->>0, ?, value->>3 FROM json_each(?) WHERE 1
					ON CONFLICT (row, col, seq) DO UPDATE SET after = excluded.after`,
				this.seq, part,
			);
			this.touched.marks = true;
		}
	}
	#logBlock(block: Block): void {
		const text = JSON.stringify(block);
		if (text.length <= BLOCK_BYTES / 2 || block.i.length === 1) return this.#log("b", { before: text });
		const half = block.i.length >> 1;
		const cut = (from: number, to?: number): Block => ({
			c: block.c, i: block.i.slice(from, to), b: block.b.map((column) => column.slice(from, to)),
			a: "all" in block.a ? block.a : { each: block.a.each.map((column) => column.slice(from, to)) }, t: block.t.slice(from, to), y: block.y.slice(from, to),
		});
		this.#logBlock(cut(0, half));
		this.#logBlock(cut(half));
	}
	#write(columns: readonly number[], ids: readonly number[], after: After): void {
		const { db } = this.#store;
		const edited = "edit_at = ?, edit_by = ?";
		const bound = columns.map((n) => `c${n} = ?`).join(", ");
		if ("all" in after) {
			db.run(`UPDATE tbl_rows SET ${bound}, ${edited} WHERE id IN (SELECT value FROM json_each(?))`, ...after.all, this.at, this.#author, JSON.stringify(ids));
			return;
		}
		const single: number[] = [];
		const together: string[] = [];
		for (const [i, id] of ids.entries()) {
			const row = after.each.map((column) => column[i]!);
			if (ids.length < 20 || row.some(needsBinding)) single.push(i);
			else together.push(JSON.stringify([id, ...row]));
		}
		for (const i of single) db.run(`UPDATE tbl_rows SET ${bound}, ${edited} WHERE id = ?`, ...after.each.map((column) => column[i]!), this.at, this.#author, ids[i]!);
		const sets = columns.map((n, c) => `c${n} = j.value->>${c + 1}`).join(", ");
		for (const part of byBytes(together)) {
			db.run(`UPDATE tbl_rows SET ${sets}, ${edited} FROM json_each(?) j WHERE tbl_rows.id = j.value->>0`, this.at, this.#author, part);
		}
	}
	#markAll(rows: readonly number[], col: number, after: SqlParam): void {
		if (!this.#logged || rows.length === 0) return;
		if (col > 0) for (const row of rows) this.#noteMark(row, col);
		this.#store.db.run(
			`INSERT INTO tbl_marks (row, col, seq, after) SELECT value, ?, ?, ? FROM json_each(?) WHERE 1
				ON CONFLICT (row, col, seq) DO UPDATE SET after = excluded.after`,
			col, this.seq, after, JSON.stringify(rows),
		);
		this.touched.marks = true;
	}
	#markEach(cells: readonly [row: number, after: SqlParam][], col: number): void {
		const together: string[] = [];
		for (const [row, after] of cells) {
			if (needsBinding(after)) this.#mark(row, col, after);
			else {
				together.push(JSON.stringify([row, after]));
				this.#noteMark(row, col);
			}
		}
		if (!this.#logged) return;
		for (const part of byBytes(together)) {
			this.#store.db.run(
				`INSERT INTO tbl_marks (row, col, seq, after) SELECT value->>0, ?, ?, value->>1 FROM json_each(?) WHERE 1
					ON CONFLICT (row, col, seq) DO UPDATE SET after = excluded.after`,
				col, this.seq, part,
			);
		}
		this.touched.marks = true;
	}
	#mark(row: number, col: number, after: SqlParam): void {
		this.#store.db.run("INSERT INTO tbl_marks (row, col, seq, after) VALUES (?, ?, ?, ?) ON CONFLICT (row, col, seq) DO UPDATE SET after = excluded.after", row, col, this.seq, after);
		if (col > 0) this.#noteMark(row, col);
		this.touched.marks = true;
	}

	insertRows(rows: readonly NewRow[]): number[] {
		const store = this.#store;
		if (store.rowCount + rows.length > TABLE_LIMITS.rows) throw new DocumentError("too_large", `A table has at most ${TABLE_LIMITS.rows} rows`, { limit: TABLE_LIMITS.rows });
		const columns = [...new Set(rows.flatMap((row) => [...row.cells.keys()]))];
		// Row by row: batches with json_each took as long, see scripts/perf-scripts.ts.
		const sql = `INSERT INTO tbl_rows (rid, ord, born, made_at, made_by, edit_at, edit_by${columns.map((n) => `, c${n}`).join("")})
			VALUES (?, ?, ?, ?, ?, ?, ?${", ?".repeat(columns.length)}) RETURNING id`;
		const ids = rows.map(({ rowId, ord, cells }) => {
			const { id } = store.db.first<{ id: number }>(sql, rowId, ord, this.seq, this.at, this.#author, this.at, this.#author, ...columns.map((n) => cells.get(n) ?? null))!;
			return id;
		});
		const derived = store.derivedNumbers;
		store.follow(derived, ids, (c, i) => rows[i]!.cells.get(derived[c]!) ?? null);
		// Earlier builds compare the row with the hash before they undo.
		for (const part of chunks(ids.map((id, i) => [id, rowHash(rows[i]!.cells)]), 1_000)) this.#log("i", { before: JSON.stringify(part) });
		if (this.#isAgent) for (const part of chunks(ids, 5_000)) this.#markAll(part, 0, null);
		store.countRows(rows.length);
		this.#ordered(ids);
		for (const id of ids) this.touched.inserted.add(id);
		for (const n of columns) this.touchColumn(n);
		return ids;
	}
	/** Rows that were stored beforehand, see `Stage`; `marker` is in their `gone`. */
	adoptRows(stage: number, marker: number): void {
		const store = this.#store;
		const { db } = store;
		const parts = db.all<{ first: number; last: number; rows: string }>("SELECT first, last, rows FROM tbl_staged WHERE stage = ? ORDER BY first", stage);
		const ids = parts.flatMap(({ rows }) => (JSON.parse(rows) as [number, string][]).map(([id]) => id));
		if (store.rowCount + ids.length > TABLE_LIMITS.rows) throw new DocumentError("too_large", `A table has at most ${TABLE_LIMITS.rows} rows`, { limit: TABLE_LIMITS.rows });
		if (ids.length === 0) return;
		db.run(
			"UPDATE tbl_rows SET gone = NULL, born = ?, made_at = ?, made_by = ?, edit_at = ?, edit_by = ? WHERE id BETWEEN ? AND ? AND gone = ?",
			this.seq, this.at, this.#author, this.at, this.#author, parts[0]!.first, parts.at(-1)!.last, marker,
		);
		for (const { rows } of parts) this.#log("i", { before: rows });
		db.run("DELETE FROM tbl_staged WHERE stage = ?", stage);
		store.countRows(ids.length);
		this.#ordered(ids);
		for (const id of ids) this.touched.inserted.add(id);
		for (const { n } of store.columns) this.touchColumn(n);
	}
	/** The rows stay until the history that could bring them back is gone. */
	deleteRows(ids: readonly number[]): void {
		for (const part of chunks(ids, BLOCK_CELLS)) {
			const list = JSON.stringify(part);
			this.#store.db.run("UPDATE tbl_rows SET gone = ? WHERE id IN (SELECT value FROM json_each(?))", this.seq, list);
			this.#log("d", { before: list });
		}
		this.#store.countRows(-ids.length);
		this.#ordered(ids);
	}
	restoreRows(ids: readonly number[]): void {
		if (this.#store.rowCount + ids.length > TABLE_LIMITS.rows) throw new DocumentError("too_large", `A table has at most ${TABLE_LIMITS.rows} rows`, { limit: TABLE_LIMITS.rows });
		for (const part of chunks(ids, BLOCK_CELLS)) {
			const list = JSON.stringify(part);
			this.#store.db.run("UPDATE tbl_rows SET gone = NULL WHERE id IN (SELECT value FROM json_each(?))", list);
			this.#log("u", { before: list });
		}
		this.#store.countRows(ids.length);
		this.#ordered(ids);
		// Their cells count again, for a preview of a new type as well.
		for (const { n } of this.#store.columns) this.touchColumn(n);
	}
	/**
	 * A key can be in use: one that a row left is given to others. Then the rows that share it are told apart, `behind`: those that move go
	 * behind those that are there; otherwise they stay in the order of their ids, as they are read.
	 */
	moveRows(rows: readonly Move[], behind = false): void {
		const { db } = this.#store;
		const moves = new Map(rows.map((row) => [row.id, row]));
		// All at once, because they can take each other's places.
		for (const { id, after } of rows) db.run("UPDATE tbl_rows SET ord = ? WHERE id = ?", after, id);
		for (const ord of new Set(rows.map((row) => row.after))) {
			for (const move of this.#apart(ord, behind ? moves : undefined)) moves.set(move.id, { ...move, before: moves.get(move.id)?.before ?? move.before });
		}
		this.#logMoves([...moves.values()]);
	}
	/** Rows that share this key get one each, in the order in which they are read. */
	tellApart(ord: string): void {
		this.#logMoves(this.#apart(ord));
	}
	#apart(ord: string, last?: ReadonlyMap<number, unknown>): Move[] {
		const { db } = this.#store;
		const ids = db.all<{ id: number }>("SELECT id FROM tbl_rows WHERE ord = ? ORDER BY id", ord).map(({ id }) => id);
		if (ids.length < 2) return [];
		const [, ...others] = last ? [...ids.filter((id) => !last.has(id)), ...ids.filter((id) => last.has(id))] : ids;
		const next = db.first<{ ord: string | null }>("SELECT min(ord) AS ord FROM tbl_rows WHERE ord > ?", ord)!.ord;
		const keys = keysBetween(ord, next, others.length);
		return others.map((id, i) => {
			db.run("UPDATE tbl_rows SET ord = ? WHERE id = ?", keys[i]!, id);
			return { id, before: ord, after: keys[i]! };
		});
	}
	#logMoves(moves: readonly Move[]): void {
		for (const { id, before, after } of moves) this.#log("o", { row: id, before, after });
		if (moves.length > 0) this.#ordered(moves.map(({ id }) => id));
	}
	#ordered(ids: readonly number[]): void {
		if (this.touched.order.size === 0 && ids.length > 0) this.#store.setMeta("structure", this.seq);
		this.#orderedAt = this.write;
		for (const id of ids) {
			this.touched.rows.add(id);
			this.touched.order.add(id);
		}
	}

	/** Whether the page of the row has content. Writing it counts as editing the row. */
	setPage(id: number, hasPage: boolean): void {
		this.#store.db.run("UPDATE tbl_rows SET page = ?, edit_at = ?, edit_by = ? WHERE id = ?", hasPage ? 1 : null, this.at, this.#author, id);
		this.touched.rows.add(id);
		for (const n of [-2, -3]) this.touchColumn(n);
		this.touched.marks = true;
		this.touched.pages = true;
	}

	/** The cells of a column that was just made out of another one. They are not logged: the other column still has the old cells. */
	fillColumn(n: number, ids: readonly number[], values: readonly SqlParam[]): void {
		const { db } = this.#store;
		const together: string[] = [];
		for (const [i, id] of ids.entries()) {
			const value = values[i]!;
			if (needsBinding(value)) db.run(`UPDATE tbl_rows SET c${n} = ? WHERE id = ?`, value, id);
			else if (value !== null) together.push(JSON.stringify([id, value]));
		}
		for (const part of byBytes(together)) db.run(`UPDATE tbl_rows SET c${n} = j.value->>1 FROM json_each(?) j WHERE tbl_rows.id = j.value->>0`, part);
		this.#store.follow([n], ids, (_c, i) => values[i]!);
		for (const id of ids) this.touched.rows.add(id);
		this.touchColumn(n);
	}

	/** New columns get their SQL column; `numbers` names it for columns that take another one. */
	setSchema(schema: TableSchema, numbers: Record<string, number> = {}): void {
		const store = this.#store;
		const before = store.state;
		const next: SchemaState = { schema: { ...schema, revision: before.schema.revision + 1 }, numbers: {} };
		const isNew = ({ id }: { id: string }) => numbers[id] === undefined && before.numbers[id] === undefined;
		const fresh = store.freshNumbers(schema.columns.filter(isNew).length);
		for (const { id } of schema.columns) next.numbers[id] = numbers[id] ?? before.numbers[id] ?? fresh.shift()!;
		const text = store.putState(next, this.seq);
		this.#log("s", { before: JSON.stringify(before), after: text });
		this.touched.schema = true;
	}
}

export function rowHash(cells: ReadonlyMap<number, SqlParam>): string {
	return hash(JSON.stringify([...cells].filter(([, value]) => value !== null).sort(([a], [b]) => a - b) as JsonValue));
}
/** JSON lists of at most about half a megabyte. */
export function* byBytes(items: readonly string[]): Generator<string> {
	let [part, size]: [string[], number] = [[], 0];
	for (const item of items) {
		if (size + item.length > 500_000 && part.length > 0) {
			yield `[${part.join(",")}]`;
			[part, size] = [[], 0];
		}
		part.push(item);
		size += item.length;
	}
	if (part.length > 0) yield `[${part.join(",")}]`;
}
