/** Taking back changes with the help of the log: cell by cell, where nobody wrote since. */
import type { RevertKept } from "@pika/documents";
import { type ColumnId, type RowRefusal, TABLE_LIMITS } from "@pika/documents/table";
import { optionKey } from "../types/select.ts";
import type { RowPages } from "./agents.ts";
import type { Change, Move } from "./change.ts";
import { NAMED_REFUSALS } from "./edits.ts";
import { afterOf, type Block, cellKey, eachCellBefore } from "./log.ts";
import { optionsOf } from "./schema.ts";
import { reverseSchema } from "./schema-reverse.ts";
import { chunks, type SqlParam } from "./sql.ts";
import type { SchemaState, Store } from "./store.ts";
import { decode } from "./values.ts";
import { lastRowWriters } from "./writers.ts";

export interface LogRow {
	n: number;
	seq: number;
	step: number;
	kind: string;
	col: number | null;
	row: number | null;
	before: SqlParam;
	after: SqlParam;
	at0: number | null;
	by0: number | null;
}
export interface Reversal {
	undone: number;
	refused: RowRefusal[];
	/** `rows`: new ones that somebody wrote in since. All are counted, also those that `refused` does not name. */
	kept: Omit<RevertKept, "pages">;
}

/** Undoes the changes, the newest first, as part of `change`. */
export function reverseChanges(store: Store, change: Change, targets: readonly number[], pages?: RowPages): Reversal {
	const reverser = new Reverser(store, change, pages);
	if (targets.length > 1) reverser.countOnce();
	for (const seq of targets) reverser.reverse(seq);
	reverser.settle();
	return { undone: reverser.undone, refused: reverser.refused, kept: reverser.kept };
}

/** A cell that did not have the value the change left there, or whose former option is gone. Older entries of it are not applied. */
interface Left {
	id: number;
	rowId: string;
	n: number;
	columnId: ColumnId;
	now: SqlParam;
	/** As the change left it. */
	made: SqlParam;
	/** Before the change, as far as the log was read. */
	before: SqlParam;
	changed: boolean;
	step: number;
}
/** Cells that are counted exactly. */
const COUNTED = 1_000_000;
const hasOptions = (type: string, value: SqlParam, options: ReadonlySet<string>) =>
	value === null || (type === "select" ? [value as string] : (JSON.parse(value as string) as string[])).every((id) => options.has(id));

class Reverser {
	undone = 0;
	readonly refused: RowRefusal[] = [];
	readonly #store: Store;
	readonly #change: Change;
	readonly #pages: RowPages | undefined;
	#step = 0;
	/** The last entry of the log before the present target was begun: later ones are of this reversal. */
	#begun = 0;

	constructor(store: Store, change: Change, pages: RowPages | undefined) {
		this.#store = store;
		this.#change = change;
		this.#pages = pages;
	}
	get kept(): Reversal["kept"] {
		const moved = [...this.#movedSince].filter((id) => !this.#kept.has(id)).length;
		return { rows: this.#kept.size, cells: this.#keptCells, ...(this.#withoutOption > 0 && { cellsWithoutOption: this.#withoutOption }), other: this.#things.size + moved };
	}
	/** Of rows that are not new. */
	#keptCells = 0;
	/** Those of them whose former option was deleted. */
	#withoutOption = 0;
	readonly #movedSince = new Set<number>();
	/** Columns, options, and views that were changed since. */
	readonly #things = new Set<string>();
	readonly #left = new Map<number, Left>();
	readonly #lostColumns = new Set<number>();
	/** Cells taken back; only kept where one can come twice. */
	#counted: Set<number> | undefined;

	/** Undefined when enough are named. */
	#refuse(refusal: Omit<RowRefusal, "op">, op = this.#step): RowRefusal | undefined {
		if (this.refused.length >= NAMED_REFUSALS) return undefined;
		const named = { op, ...refusal };
		this.refused.push(named);
		return named;
	}
	countOnce(): void {
		this.#counted ??= new Set();
	}
	#count(key: number): void {
		if (this.#counted?.has(key)) return;
		if (this.#counted && this.#counted.size < COUNTED) this.#counted.add(key);
		this.undone++;
	}
	/** Now the value before the change is known, also of a cell that it wrote several times. */
	settle(): void {
		this.#change.step++;
		for (const [key, { id, rowId, n, columnId, now, made, before, changed, step }] of this.#left) {
			// The second: the change wrote the cell several times, but left it as it was.
			if (now === before || made === before) continue;
			const column = this.#store.columnByNumber(n)?.column;
			if (!changed && column && hasOptions(column.type, before, new Set(optionsOf(column).map((option) => option.id)))) {
				this.#change.setCells([n], [id], { all: [before] });
				this.#count(key);
				continue;
			}
			if (!this.#kept.has(id)) {
				this.#keptCells++;
				if (!changed) this.#withoutOption++;
			}
			const message = changed ? "This cell was changed since" : "The option this cell had was deleted since";
			this.#refuse({ rowId, columnId, code: "conflict", message, current: decode(this.#store.definition(n).type, now) }, step);
		}
	}

	reverse(seq: number): void {
		const entries = this.#store.db.all<{ n: number; step: number; kind: string }>("SELECT n, step, kind FROM tbl_log WHERE seq = ? ORDER BY n DESC", seq);
		this.#begun = this.#store.db.first<{ n: number }>("SELECT max(n) AS n FROM tbl_log")!.n;
		if (entries.some((entry) => entry.step !== entries[0]!.step)) this.countOnce();
		this.#newRows(entries, seq);
		for (let i = 0; i < entries.length; ) {
			const { step, kind } = entries[i]!;
			// See `#newRows`.
			if (kind === "i") {
				i++;
				continue;
			}
			// Cells and moves of one operation are taken back together, blocks one by one.
			let end = i + 1;
			// Moves all of them, because rows can have taken each other's places.
			const most = kind === "c" ? 2_000 : kind === "o" ? Number.POSITIVE_INFINITY : 1;
			while (end < entries.length && end - i < most && entries[end]!.step === step && entries[end]!.kind === kind) end++;
			const rows = this.#store.db.all<LogRow>("SELECT * FROM tbl_log WHERE n BETWEEN ? AND ? AND seq = ? ORDER BY n DESC", entries[end - 1]!.n, entries[i]!.n, seq);
			this.#step = step;
			this.#change.step++;
			this.#entries(kind, rows, seq);
			i = end;
		}
		this.#store.db.run("DELETE FROM tbl_marks WHERE seq = ?", seq);
		this.#change.touched.marks = true;
	}
	#entries(kind: string, rows: readonly LogRow[], seq: number): void {
		const [{ before }] = rows as [LogRow];
		switch (kind) {
			case "c":
				return this.#cells(rows);
			case "b":
				return this.#block(JSON.parse(before as string) as Block);
			case "o":
				return this.#moves(rows);
			case "d":
				return this.#deleted(JSON.parse(before as string) as number[], seq);
			case "u":
				return this.#restored(JSON.parse(before as string) as number[]);
			case "s":
				return this.#schema(rows[0]!, seq);
			default:
				throw new Error(`unknown log entry ${kind}`);
		}
	}

	#cells(rows: readonly LogRow[]): void {
		const byColumns = new Map<string, Map<number, LogRow[]>>();
		const byRow = new Map<number, LogRow[]>();
		for (const row of rows) {
			const cells = byRow.get(row.row!);
			if (cells) cells.push(row);
			else byRow.set(row.row!, [row]);
		}
		for (const [id, cells] of byRow) {
			cells.sort((a, b) => a.col! - b.col!);
			const key = cells.map((cell) => cell.col).join();
			let alike = byColumns.get(key);
			if (!alike) byColumns.set(key, (alike = new Map()));
			alike.set(id, cells);
		}
		for (const alike of byColumns.values()) {
			const ids = [...alike.keys()];
			const lists = [...alike.values()];
			const columns = lists[0]!.map((cell) => cell.col!);
			this.#back(columns, ids, columns.map((_, c) => lists.map((cells) => cells[c]!.before)), (c, i) => lists[i]![c]!.after, rows.length);
		}
	}
	#block({ c, i, b, a }: Block): void {
		this.#back(c, i, b, (column, row) => afterOf(a, column, row), Number.POSITIVE_INFINITY);
	}
	/** Writes `before` where the cell still is `after`. */
	#back(columns: readonly number[], all: readonly number[], before: SqlParam[][], after: (column: number, row: number) => SqlParam, total: number): void {
		const others = [...all.keys()].filter((i) => !this.#new.has(all[i]!));
		if (others.length === 0) return;
		const open: { n: number; c: number; columnId: ColumnId; type: string; options?: Set<string> }[] = [];
		for (const [c, n] of columns.entries()) {
			const placed = this.#store.columnByNumber(n);
			if (placed) {
				const { type } = placed.column;
				open.push({ n, c, columnId: placed.column.id, type, ...((type === "select" || type === "multi_select") && { options: new Set(optionsOf(placed.column).map((option) => option.id)) }) });
				continue;
			}
			if (this.#lostColumns.has(n)) continue;
			this.#lostColumns.add(n);
			const { id } = this.#store.db.first<{ id: string }>("SELECT id FROM tbl_columns WHERE n = ?", n)!;
			this.#things.add(`column:${id}`);
			const message = this.#store.columnById(id) ? "The type of the column was changed since" : "The column was deleted since";
			this.#refuse({ columnId: id, code: "conflict", message });
		}
		if (open.length === 0) return;
		for (const part of chunks(others, 1_000)) {
			const list = JSON.stringify(part.map((i) => all[i]!));
			const present = new Map(this.#store.db.all<Record<string, SqlParam>>(`SELECT id, rid, ${open.map(({ n }) => `c${n}`).join(", ")} FROM tbl_rows WHERE id IN (SELECT value FROM json_each(?))`, list).map((row) => [row.id as number, row]));
			const there = part.filter((i) => present.has(all[i]!));
			const values = open.map(({ n, c, columnId, type, options }) =>
				there.map((i) => {
					const row = present.get(all[i]!)!;
					const [now, old, made] = [row[`c${n}`]!, before[c]![i]!, after(c, i)];
					if (old === made) return now;
					const id = all[i]!;
					const key = cellKey(id, n);
					const left = this.#left.size > 0 ? this.#left.get(key) : undefined;
					if (left) {
						left.before = old;
						return now;
					}
					if (now !== made || (options && !hasOptions(type, old, options))) {
						this.#left.set(key, { id, rowId: row.rid as string, n, columnId, now, made, before: old, changed: now !== made, step: this.#step });
						return now;
					}
					this.#count(key);
					return old;
				}),
			);
			this.#change.setCells(open.map(({ n }) => n), there.map((i) => all[i]!), { each: values }, Math.max(total, 1));
		}
	}

	#moves(entries: readonly LogRow[]): void {
		const { db } = this.#store;
		const back = new Map<number, Move>();
		for (const { row, before, after } of entries) {
			if (this.#new.has(row!)) continue;
			const present = db.first<{ ord: string; rid: string }>("SELECT ord, rid FROM tbl_rows WHERE id = ?", row);
			if (!present) continue;
			// Its later moves in the same operation are taken back already.
			const earlier = back.get(row!);
			if ((earlier?.after ?? present.ord) !== after) {
				this.#movedSince.add(row!);
				this.#refuse({ rowId: present.rid, code: "conflict", message: "This row was moved since" });
				continue;
			}
			back.set(row!, { id: row!, before: present.ord, after: before as string });
		}
		// Somebody may have taken the free place.
		if (back.size > 0) this.#change.moveRows([...back.values()], true);
		this.undone += back.size;
	}
	/** Rows that the present target added, or brought back after an undo of that, also those that are gone. */
	#new = new Set<number>();
	/** Those of all targets that stay. */
	readonly #kept = new Set<number>();
	/**
	 * A new row goes as a whole, or stays exactly as it is when somebody wrote in it since. This is decided before anything else is taken
	 * back, and what the change itself did to the row later is not taken back on its own. After the undo of a deletion a row is not new.
	 */
	#newRows(entries: readonly { n: number; step: number; kind: string }[], seq: number): void {
		const { db } = this.#store;
		this.#new = new Set();
		const lists = entries.flatMap(({ n, step, kind }) => {
			if (kind !== "i" && kind !== "u") return [];
			const list = JSON.parse(db.first<{ before: string }>("SELECT before FROM tbl_log WHERE n = ?", n)!.before) as (number | [number, string])[];
			return [{ step, ids: list.map((entry) => (typeof entry === "number" ? entry : entry[0])) }];
		});
		if (lists.length === 0) return;
		const own = this.#chain(seq);
		let first = seq;
		for (const list of lists) {
			const { ids } = list;
			list.ids = [];
			for (const { id, born, gone } of db.all<{ id: number; born: number; gone: number | null }>("SELECT id, born, gone FROM tbl_rows WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids))) {
				if (!own.has(born)) continue;
				this.#new.add(id);
				if (gone !== null) continue;
				list.ids.push(id);
				first = Math.min(first, born);
			}
		}
		const changed = this.#changedByOthers(this.#new, first, own);
		const edited = new Map<number, RowRefusal>();
		for (const { step, ids } of lists) {
			const stay = changed.size > 0 ? ids.filter((id) => changed.has(id)) : [];
			const names = stay.length > 0 ? this.#store.publicIds(stay) : undefined;
			for (const id of stay) {
				this.#kept.add(id);
				const refusal = this.#refuse({ rowId: names!.get(id)!, code: "conflict", part: "cells", message: "This row was edited since it was added" }, step);
				if (refusal) edited.set(id, refusal);
			}
			this.#keepWritten(stay.length > 0 ? ids.filter((id) => !changed.has(id)) : ids, step);
		}
		if (edited.size > 0) for (const [id, author] of lastRowWriters(this.#store, new Set(edited.keys()), first, this.#begun, own)) edited.get(id)!.author = author;
		const there = lists.flatMap(({ ids }) => ids);
		const going = this.#kept.size > 0 ? there.filter((id) => !this.#kept.has(id)) : there;
		if (going.length > 0) this.#change.deleteRows(going);
		this.undone += going.length;
	}
	/**
	 * Keeps those of the new rows whose page is another one than the change that added them made. The revert of an agent's change keeps
	 * them also when what somebody wrote was taken back.
	 */
	#keepWritten(ids: readonly number[], step: number): void {
		if (!this.#pages || ids.length === 0) return;
		// Writing a page counts as editing the row, so most rows need no question.
		const rows = this.#store.db.all<{ id: number; rid: string; page: number | null; added: string | null; state: string | null }>(
			`SELECT r.id, r.rid, r.page, c.id AS added, c.state FROM tbl_rows r LEFT JOIN tbl_changes c ON c.seq = r.born
				WHERE (r.page IS NOT NULL OR r.edit_at <> r.made_at OR r.edit_by <> r.made_by) AND r.id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids),
		);
		for (const { id, rid, page, added, state } of rows) {
			const writer = this.#pages.lastWriter(rid);
			// Without a note only the content says that somebody wrote.
			if (!writer || (writer.author ? writer.changeId === added : page === null)) continue;
			if (added !== null && state === null && this.#pages.isAsAdded?.(rid, added)) continue;
			this.#kept.add(id);
			this.#refuse({ rowId: rid, code: "conflict", part: "page", message: "Somebody wrote on the page of this row since it was added", ...(writer.author && { author: writer.author }) }, step);
		}
	}
	/** The change, those it took back, those they took back, and so on. */
	#chain(seq: number): Set<number> {
		const sql = "WITH RECURSIVE chain (seq) AS (SELECT ? UNION SELECT j.value FROM chain JOIN tbl_changes c ON c.seq = chain.seq JOIN json_each(c.targets) j) SELECT seq FROM chain";
		return new Set(this.#store.db.all<{ seq: number }>(sql, seq).map((row) => row.seq));
	}
	/** Only rows that this change deleted, and nobody else since. */
	#deleted(ids: readonly number[], seq: number): void {
		const back = this.#store.db.all<{ id: number }>("SELECT id FROM tbl_rows WHERE gone = ? AND id IN (SELECT value FROM json_each(?))", seq, JSON.stringify(ids)).map(({ id }) => id).filter((id) => !this.#new.has(id));
		if (back.length > 0) this.#change.restoreRows(back);
		this.undone += back.length;
	}
	/**
	 * Of new rows: those in which a cell is not as the changes `own` left it, among which is the one that added the row. The log says it
	 * back to the change `first`, except for columns that others converted: there a cell is as good as written.
	 */
	#changedByOthers(ids: ReadonlySet<number>, first: number, own: ReadonlySet<number>): Set<number> {
		const [{ db }, changed] = [this.#store, new Set<number>()];
		if (ids.size === 0) return changed;
		/** By SQL column and row: what `own` left there. Undefined when they wrote again after the others. */
		const left = new Map<number, Map<number, SqlParam | undefined>>();
		eachCellBefore(db, first, (seq, row, col, before) => {
			if (!ids.has(row)) return false;
			let cells = left.get(col);
			if (own.has(seq)) {
				if (cells?.has(row)) cells.set(row, undefined);
				return false;
			}
			if (!cells) left.set(col, (cells = new Map()));
			if (cells.get(row) === undefined) cells.set(row, before);
			return false;
		});
		const columns = db.all<{ n: number; gone: number | null; born: number | null }>("SELECT n, gone, born FROM tbl_columns WHERE dropped IS NULL");
		for (const { n } of columns) {
			const cells = left.get(n);
			for (const part of cells ? chunks([...cells.keys()], 5_000) : []) {
				for (const { id, value } of db.all<{ id: number; value: SqlParam }>(`SELECT id, c${n} AS value FROM tbl_rows WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(part))) {
					const made = cells!.get(id);
					if (made !== undefined && made !== value) changed.add(id);
				}
			}
		}
		const later = columns.filter(({ gone, born }) => gone === null && born !== null && born > first && !own.has(born));
		if (later.length > 0) {
			const filled = later.map(({ n, born }) => `(born < ${born} AND c${n} IS NOT NULL)`).join(" OR ");
			for (const part of chunks([...ids], 5_000)) {
				for (const { id } of db.all<{ id: number }>(`SELECT id FROM tbl_rows WHERE id IN (SELECT value FROM json_each(?)) AND (${filled})`, JSON.stringify(part))) changed.add(id);
			}
		}
		return changed;
	}
	/** Rows that came back with the undo of a deletion. */
	#restored(ids: readonly number[]): void {
		const again = this.#store.db.all<{ id: number }>("SELECT id FROM tbl_rows WHERE gone IS NULL AND id IN (SELECT value FROM json_each(?))", JSON.stringify(ids)).map(({ id }) => id).filter((id) => !this.#new.has(id));
		if (again.length > 0) this.#change.deleteRows(again);
		this.undone += again.length;
	}

	#schema(entry: LogRow, seq: number): void {
		const store = this.#store;
		const [before, after] = [JSON.parse(entry.before as string) as SchemaState, JSON.parse(entry.after as string) as SchemaState];
		const now = store.state;
		const converted = (id: string) => id in before.numbers && id in after.numbers && before.numbers[id] !== after.numbers[id];
		let filled: ReadonlySet<number> | undefined;
		/** The change made them: what is in them is its own, or came later. The others had cells before, which come and go with them. */
		const born = new Set(store.db.all<{ n: number }>("SELECT n FROM tbl_columns WHERE born = ?", seq).map(({ n }) => n));
		const { schema, conflicts, converted: back } = reverseSchema(before.schema, after.schema, now.schema, {
			converted,
			written: (id) => {
				const n = now.numbers[id]!;
				// Converted since, perhaps to the same type again: these are other cells, and the log does not name them.
				if (n !== after.numbers[id]) return true;
				if (this.#keptHave([n, ...(id in before.numbers ? [before.numbers[id]!] : [])])) return true;
				if (id in before.numbers || !born.has(n)) return this.#written(n, seq);
				// All new columns in one pass over the rows: an import adds many.
				filled ??= this.#filled([...born].filter((other) => store.columnByNumber(other)));
				return filled.has(n);
			},
			// Deleted rows count, because they can come back; those this reversal deleted come back only with the option.
			uses: (id, optionId) => store.db.first(`SELECT 1 FROM tbl_rows WHERE instr(c${now.numbers[id]!}, ?) > 0 AND gone IS NOT ? LIMIT 1`, optionId, this.#change.seq) !== undefined,
		});
		schema.columns = schema.columns.map((column) => {
			const names = optionsOf(column).map((option) => optionKey(option.name));
			if (new Set(names).size === names.length) return column;
			conflicts.push({ thing: `column:${column.id}`, columnId: column.id, message: "An option of the column has the same name now" });
			return now.schema.columns.find((c) => c.id === column.id) ?? column;
		});
		if (schema.columns.length > TABLE_LIMITS.columns || schema.views.length > TABLE_LIMITS.views) {
			this.#things.add("schema");
			this.#refuse({ code: "too_large", message: "There is no room for the deleted column or view" });
			return;
		}
		for (const { thing, columnId, message } of conflicts) {
			this.#things.add(thing);
			this.#refuse({ ...(columnId !== undefined && { columnId }), code: "conflict", message });
		}
		const numbers: Record<string, number> = {};
		for (const { id } of schema.columns) {
			// A column that comes back, and one that gets its old type back, have their old cells.
			if (!(id in now.numbers) || back.has(id)) numbers[id] = before.numbers[id]!;
		}
		if (JSON.stringify(schema) === JSON.stringify(now.schema) && Object.keys(numbers).length === 0) return;
		this.#change.setSchema(schema, numbers);
		for (const n of Object.values(numbers)) this.#change.touchColumn(n);
		this.undone++;
	}
	/** Whether a new row that stays has a cell in one of the SQL columns: it would lose it with the column, or get another one. */
	#keptHave(columns: readonly number[]): boolean {
		if (this.#kept.size === 0) return false;
		const dropped = this.#store.droppedAmong(columns);
		const filled = columns.filter((n) => !dropped.includes(n)).map((n) => `c${n} IS NOT NULL`).join(" OR ");
		return [...chunks([...this.#kept], 5_000)].some((part) => this.#store.db.first(`SELECT 1 FROM tbl_rows WHERE gone IS NULL AND (${filled}) AND id IN (SELECT value FROM json_each(?)) LIMIT 1`, JSON.stringify(part)) !== undefined);
	}
	/** Those of the SQL columns that have a cell in a row that is there. */
	#filled(columns: readonly number[]): Set<number> {
		const found = this.#store.db.first<Record<string, number | null>>(`SELECT ${columns.map((n) => `max(c${n} IS NOT NULL) AS c${n}`).join(", ")} FROM tbl_rows WHERE gone IS NULL`)!;
		return new Set(columns.filter((n) => found[`c${n}`] === 1));
	}
	/**
	 * Whether a row has another cell in the SQL column than right after the change `seq`, not counting what the reversal of that change wrote
	 * itself. Rows that were deleted since do not count.
	 */
	#written(n: number, seq: number): boolean {
		const { db } = this.#store;
		if (db.first<{ changed: number }>("SELECT changed FROM tbl_columns WHERE n = ?", n)!.changed <= seq) return false;
		if (db.first(`SELECT 1 FROM tbl_rows WHERE born > ? AND gone IS NULL AND c${n} IS NOT NULL LIMIT 1`, seq)) return true;
		/** Of each row that was written: the cell after the change, and when the reversal began. */
		const [after, found] = [new Map<number, SqlParam>(), new Map<number, SqlParam>()];
		eachCellBefore(db, seq + 1, (_seq, row, col, before, entry) => {
			const cells = entry > this.#begun ? found : after;
			if (col === n && !cells.has(row)) cells.set(row, before);
			return false;
		});
		for (const part of chunks([...after.keys()], 5_000)) {
			const rows = db.all<{ id: number; value: SqlParam }>(`SELECT id, c${n} AS value FROM tbl_rows WHERE gone IS NULL AND born <= ? AND id IN (SELECT value FROM json_each(?))`, seq, JSON.stringify(part));
			if (rows.some(({ id, value }) => (found.has(id) ? found.get(id) : value) !== after.get(id))) return true;
		}
		return false;
	}
}
