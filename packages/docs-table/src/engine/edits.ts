/** The operations of an edit. Each one is checked row by row, and written as far as it is allowed; one refusal takes all of it back. */
import { DocumentError, type DocumentErrorCode } from "@pika/documents";
import {
	type CellRange, type CellRefusal, type CellValue, type ColumnId, type ColumnOp, isStaleRevision, type OptionOp, type RangeOp, type RowCells, type RowId, type RowOp,
	type RowPlace, type RowRefusal, TABLE_ID, TABLE_LIMITS, type TableOp,
} from "@pika/documents/table";
import { columnType, validateCell } from "../registry.ts";
import type { PageWriter, RowPages } from "./agents.ts";
import type { Asked, Change, NewRow } from "./change.ts";
import { convertColumn } from "./convert.ts";
import type { After } from "./log.ts";
import { keysBetween } from "./ord.ts";
import { applySchemaOp, columnOf } from "./schema.ts";
import { chunks, type SqlParam } from "./sql.ts";
import type { PlacedColumn, Store } from "./store.ts";
import { AUTOMATIC, decode, encode } from "./values.ts";
import { type AskedCell, lastWriters } from "./writers.ts";

/** Refusals of one edit that are named. */
export const NAMED_REFUSALS = 1_000;

/** Thrown to take the transaction back. */
export class Refused extends Error {
	readonly refused: RowRefusal[];
	constructor(refused: RowRefusal[]) {
		super("refused");
		this.refused = refused;
	}
}
/** Finds the rows a range names. */
export type RowsIn = (range: Omit<CellRange, "columnIds">) => number[];

export interface PreparedRow {
	rowId: RowId;
	cells: ReadonlyMap<number, SqlParam>;
}
const codeOf = (refusal: CellRefusal): DocumentErrorCode => (refusal.reason === "too_large" ? "too_large" : "invalid_operation");

export class Editor {
	refused: RowRefusal[] = [];
	/** Refusals because of another value than the expected one. */
	#conflicts: { refusal: RowRefusal; cell: AskedCell }[] = [];
	readonly #store: Store;
	readonly #change: Change;
	readonly #rowsIn: RowsIn;
	readonly #rowLimit: number;
	readonly #pages: () => RowPages;
	readonly #by: PageWriter;
	/** Bytes of the pages that were copied. */
	#copied = 0;
	#op = 0;
	#rowsNamed = 0;
	/** Rows an earlier operation was to insert, but did not. */
	#missing = new Set<RowId>();

	constructor(store: Store, change: Change, rowsIn: RowsIn, rowLimit: number, pages: () => RowPages, by: PageWriter) {
		this.#store = store;
		this.#change = change;
		this.#rowsIn = rowsIn;
		this.#rowLimit = rowLimit;
		this.#pages = pages;
		this.#by = by;
	}

	/** `step`: that of the first operation in the log. */
	run(ops: readonly TableOp[], step = 0): void {
		this.refused = [];
		this.#conflicts = [];
		if (!Array.isArray(ops) || ops.length === 0) throw new DocumentError("invalid_request", "An edit needs at least one operation");
		if (new TextEncoder().encode(JSON.stringify(ops)).byteLength > TABLE_LIMITS.editBytes) throw new DocumentError("too_large", `An edit has at most ${TABLE_LIMITS.editBytes} bytes`, { limit: TABLE_LIMITS.editBytes });
		for (const [i, op] of ops.entries()) {
			this.#op = i;
			this.#change.step = step + i;
			try {
				this.#apply(op);
			} catch (error) {
				if (!(error instanceof DocumentError) || isStaleRevision(error)) throw error;
				const { limit } = error.details;
				this.#refuse({ code: error.code, message: error.message, ...(error.code === "too_large" && typeof limit === "number" && { limit }) });
				break;
			}
		}
		if (this.refused.length === 0) return;
		// Now, because the authors of this change are taken back with it.
		const authors = this.#conflicts.length > 0 ? lastWriters(this.#store, this.#conflicts.map(({ cell }) => cell)) : [];
		for (const [i, author] of authors.entries()) if (author) this.#conflicts[i]!.refusal.author = author;
		throw new Refused(this.refused);
	}
	/** Undefined when enough are named. */
	#refuse(refusal: Omit<RowRefusal, "op">): RowRefusal | undefined {
		if (this.refused.length >= NAMED_REFUSALS) return undefined;
		const named = { op: this.#op, ...refusal };
		this.refused.push(named);
		return named;
	}

	#apply(op: TableOp): void {
		switch (op.op) {
			case "cells.set":
			case "rows.insert":
			case "rows.delete":
			case "rows.move":
				return this.#rowOp(op);
			case "range.clear":
			case "range.set":
			case "range.fill":
			case "range.delete_rows":
				return this.#rangeOp(op);
			case "column.convert":
				return convertColumn(this.#store, this.#change, op.columnId, op.to, op.token);
			case "option.delete":
				return this.#deleteOption(op);
			case "column.add":
				this.#unusedColumn(op);
				break;
			case "column.update": case "column.move": case "column.delete": case "column.set_primary":
			case "option.add": case "option.update": case "option.move":
			case "view.add": case "view.update": case "view.move": case "view.delete":
				break;
			default:
				throw new DocumentError("invalid_operation", `Unknown operation ${JSON.stringify((op as { op: unknown }).op)}`);
		}
		this.#change.setSchema(applySchemaOp(this.#store.schema, op));
	}

	// ------------------------------------------------------------------ rows

	#count(rows: number): void {
		this.#rowsNamed += rows;
		if (this.#rowsNamed > this.#rowLimit) throw new DocumentError("too_large", `An edit names at most ${this.#rowLimit} rows`, { limit: this.#rowLimit });
	}
	#rowOp(op: RowOp): void {
		switch (op.op) {
			case "cells.set": {
				this.#count(op.rows.length);
				const ids = this.#live(op.rows.map((row) => row.rowId));
				this.#expect(op.rows, ids);
				const changed = new Map<number, Map<number, SqlParam>>();
				for (const { rowId, cells } of op.rows) {
					const checked = this.#cells(rowId, cells);
					const id = ids.get(rowId);
					if (id === undefined) continue;
					const known = changed.get(id);
					if (known) for (const [n, value] of checked) known.set(n, value);
					else changed.set(id, checked);
				}
				return this.setCells(changed);
			}
			case "rows.insert": {
				this.#count(op.rows.length);
				const rows = op.rows.map(({ rowId, cells }) => ({ rowId, cells: this.#cells(rowId, cells) }));
				// Before anything is written, because they can be too large.
				const copies = this.#copies(op.rows);
				this.insert(rows, op.place);
				if (this.refused.length > 0 || copies.length === 0) return;
				const made = this.#store.find(copies.map(({ rowId }) => rowId));
				for (const { rowId, content } of copies) {
					this.#pages().put(rowId, content, this.#by);
					this.#change.setPage(made.get(rowId)!.id, true);
				}
				return;
			}
			case "rows.delete": {
				this.#count(op.rowIds.length);
				const ids = [...new Set(this.#live(op.rowIds).values())];
				if (ids.length > 0) this.#change.deleteRows(ids);
				return;
			}
			case "rows.move": {
				this.#count(op.rowIds.length);
				const found = this.#live(op.rowIds);
				const ids = [...new Set(op.rowIds.flatMap((rowId) => found.get(rowId) ?? []))];
				if (op.set) {
					const cells = this.#cells(undefined, op.set);
					this.setCells(new Map(ids.map((id) => [id, cells])));
				}
				return this.#move(ids, op.place);
			}
		}
	}
	#copies(rows: Extract<RowOp, { op: "rows.insert" }>["rows"]): { rowId: RowId; content: Uint8Array }[] {
		const copying = rows.flatMap(({ rowId, pageOf }) => (pageOf === undefined ? [] : [{ rowId, pageOf }]));
		if (copying.length === 0) return [];
		const sources = this.#live(copying.map(({ pageOf }) => pageOf));
		if (this.refused.length > 0) return [];
		const paged = this.#store.withPage([...sources.values()]);
		return copying.flatMap(({ rowId, pageOf }) => (paged.has(sources.get(pageOf)!) ? [{ rowId, content: this.copyOf(pageOf) }] : []));
	}
	/** The page of a row, to be put on a new one. */
	copyOf(rowId: RowId): Uint8Array {
		const limit = TABLE_LIMITS.copiedPageBytes;
		if (this.#copied <= limit) {
			const content = this.#pages().contentOf(rowId);
			this.#copied += content.byteLength;
			if (this.#copied <= limit) return content;
		}
		throw new DocumentError("too_large", `Copying the page of row ${rowId} would exceed the ${limit / (1024 * 1024)} MiB limit for all pages copied in one edit.`, { limit });
	}
	/** Compares as stored, before the operation writes. What differs is written all the same, so that later operations find what they expect. */
	#expect(rows: Extract<RowOp, { op: "cells.set" }>["rows"], ids: ReadonlyMap<RowId, number>): void {
		const expecting = rows.filter(({ expected }) => expected !== undefined);
		if (expecting.length === 0) return;
		if (expecting.some(({ expected }) => typeof expected !== "object" || expected === null || Array.isArray(expected))) throw new DocumentError("invalid_request", "Malformed expected values");
		const { db } = this.#store;
		const columns = new Map<ColumnId, PlacedColumn>();
		for (const columnId of new Set(expecting.flatMap(({ expected }) => Object.keys(expected!)))) {
			const placed = this.#store.columnById(columnId);
			if (placed) columns.set(columnId, placed);
		}
		const numbers = [...columns.values()].map(({ n }) => n);
		const present = new Map<number, Record<string, SqlParam>>();
		for (const part of chunks(expecting.flatMap(({ rowId }) => ids.get(rowId) ?? []), 1_000)) {
			const sql = `SELECT ${["id", ...numbers.map((n) => `c${n}`)].join(", ")} FROM tbl_rows WHERE id IN (SELECT value FROM json_each(?))`;
			for (const row of db.all<Record<string, SqlParam>>(sql, JSON.stringify(part))) present.set(row.id as number, row);
		}
		const until = this.#lastEntry();
		for (const { rowId, cells, expected } of expecting) {
			const row = ids.get(rowId);
			for (const [columnId, value] of Object.entries(expected!)) {
				const placed = columns.get(columnId);
				if (!placed) {
					// Named already when it is to be written too.
					if (!Object.hasOwn(cells, columnId)) this.#cell(rowId, columnId, undefined, value);
					continue;
				}
				const { column, n } = placed;
				if (AUTOMATIC[column.type]) {
					this.#refuse({ rowId, columnId, code: "invalid_operation", reason: "not_editable", message: `Column ${JSON.stringify(column.name)} has no value that can be expected` });
					continue;
				}
				if (row === undefined) continue;
				const stored = present.get(row)![`c${n}`]!;
				// A value that the column cannot have, as a deleted option, is not there.
				const wanted = validateCell(column, value);
				if (wanted.ok && encode(column.type, wanted.value) === stored) continue;
				const refusal = this.#refuse({ rowId, columnId, code: "conflict", message: "The cell has another value than the expected one", current: decode(column.type, stored) });
				if (refusal) this.#conflicts.push({ refusal, cell: { row, col: n, until } });
			}
		}
	}
	/** Internal ids by public id. Rows that are not there are refused. */
	#live(rowIds: readonly RowId[]): Map<RowId, number> {
		const found = this.#store.find([...new Set(rowIds)]);
		const live = new Map<RowId, number>();
		for (const rowId of new Set(rowIds)) {
			const row = found.get(rowId);
			if (row && !row.gone) live.set(rowId, row.id);
			else if (this.#missing.has(rowId)) continue;
			else if (row) this.#refuse({ rowId, code: "deleted", message: "This row was deleted" });
			else this.#refuse({ rowId, code: "address_not_found", message: "This row does not exist" });
		}
		return live;
	}
	/** Checked and as they are stored, by SQL column. */
	#cells(rowId: RowId | undefined, cells: RowCells): Map<number, SqlParam> {
		const checked = new Map<number, SqlParam>();
		for (const [columnId, value] of Object.entries(cells)) {
			const stored = this.#cell(rowId, columnId, this.#store.columnById(columnId), value);
			if (stored) checked.set(stored.n, stored.value);
		}
		return checked;
	}
	#cell(rowId: RowId | undefined, columnId: ColumnId, placed: PlacedColumn | undefined, value: CellValue): { n: number; value: SqlParam } | undefined {
		const at = { ...(rowId !== undefined && { rowId }), columnId };
		if (!placed) {
			this.#refuse({ ...at, code: "address_not_found", message: "This column does not exist" });
			return undefined;
		}
		if (!columnType(placed.column.type).editable) {
			this.#refuse({ ...at, code: "invalid_operation", reason: "not_editable", message: `Column ${JSON.stringify(placed.column.name)} cannot be edited` });
			return undefined;
		}
		const result = validateCell(placed.column, value);
		if (!result.ok) {
			this.#refuse({ ...at, code: codeOf(result.refusal), reason: result.refusal.reason, message: result.refusal.message });
			return undefined;
		}
		return { n: placed.n, value: encode(placed.column.type, result.value) };
	}

	#lastEntry(): number {
		return this.#store.db.first<{ n: number | null }>("SELECT max(n) AS n FROM tbl_log")!.n ?? 0;
	}
	#write(columns: readonly number[], ids: readonly number[], after: After): void {
		this.#change.setCells(columns, ids, after);
	}
	/** Rows with cells in the same columns are written together. */
	setCells(changed: ReadonlyMap<number, ReadonlyMap<number, SqlParam>>): void {
		const alike = new Map<string, { columns: number[]; ids: number[]; each: SqlParam[][] }>();
		let total = 0;
		for (const [id, cells] of changed) {
			const columns = [...cells.keys()].sort((a, b) => a - b);
			const key = columns.join();
			let group = alike.get(key);
			if (!group) alike.set(key, (group = { columns, ids: [], each: columns.map(() => []) }));
			group.ids.push(id);
			for (const [c, n] of columns.entries()) group.each[c]!.push(cells.get(n)!);
			total += columns.length;
		}
		for (const { columns, ids, each } of alike.values()) this.#change.setCells(columns, ids, { each }, total);
	}
	insert(rows: readonly PreparedRow[], place: RowPlace): void {
		if (rows.length === 0) return;
		const used = this.#store.find(rows.map((row) => row.rowId));
		const seen = new Set<RowId>();
		const free = rows.filter(({ rowId }) => {
			const bad = typeof rowId !== "string" || !TABLE_ID.test(rowId) ? "Malformed id" : used.has(rowId) || seen.has(rowId) ? "A row with this id exists already, or did once" : undefined;
			seen.add(rowId);
			if (bad === undefined) return true;
			this.#refuse({ rowId, code: "invalid_operation", message: bad });
			if (!used.has(rowId)) this.#missing.add(rowId);
			return false;
		});
		if (free.length === 0) return;
		const { asked, keys } = this.#keys(place, free.length, new Set());
		const ids = this.#change.insertRows(free.map((row, i): NewRow => ({ ...row, ord: keys[i]! })));
		this.#change.touched.asked.push({ ids, place: asked });
	}
	#move(ids: readonly number[], place: RowPlace): void {
		if (ids.length === 0) return;
		const { asked, keys } = this.#keys(place, ids.length, new Set(ids));
		const present = new Map(
			[...chunks(ids, 5_000)].flatMap((part) => this.#store.db.all<{ id: number; ord: string }>("SELECT id, ord FROM tbl_rows WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(part)).map((row) => [row.id, row.ord] as const)),
		);
		this.#change.moveRows(ids.map((id, i) => ({ id, before: present.get(id)!, after: keys[i]! })));
		this.#change.touched.asked.push({ ids: [...ids], place: asked });
	}
	/** Order keys for a place. Deleted rows keep theirs, so that they come back where they were. */
	#keys(place: RowPlace, count: number, moving: ReadonlySet<number>): { asked: Asked["place"]; keys: string[] } {
		const { db } = this.#store;
		const ord = (sql: string, ...params: SqlParam[]) => db.first<{ ord: string | null }>(sql, ...params)?.ord ?? null;
		if (place === "start") return { asked: "start", keys: keysBetween(null, ord("SELECT min(ord) AS ord FROM tbl_rows"), count) };
		if (typeof place !== "object" || place === null) throw new DocumentError("invalid_operation", "A place names the row before and the row behind it");
		const neighbours = this.#store.find([place.after, place.before].filter((id) => id !== null && id !== undefined));
		const live = (rowId: RowId | null, down: boolean): { id: number; ord: string } | undefined => {
			const row = rowId === null ? undefined : neighbours.get(rowId);
			if (!row || row.gone) return undefined;
			// Tables from before keys were kept apart can have rows that share one: nothing fits between them.
			const alone = (row: { id: number; ord: string } | undefined) => {
				if (row) this.#change.tellApart(row.ord);
				return row && db.first<{ id: number; ord: string }>("SELECT id, ord FROM tbl_rows WHERE id = ?", row.id);
			};
			let found = alone(db.first("SELECT id, ord FROM tbl_rows WHERE id = ?", row.id));
			// A neighbour that moves along is none: the next one is.
			while (found && moving.has(found.id)) {
				const order = down ? " DESC" : "";
				found = alone(db.first(`SELECT id, ord FROM tbl_rows WHERE gone IS NULL AND ord ${down ? "<" : ">"} ? ORDER BY ord${order}, id${order} LIMIT 1`, found.ord));
			}
			return found;
		};
		const before = live(place.before, false);
		// Last, because telling the other one apart can move it.
		const after = live(place.after, true);
		const asked = { after: after?.id ?? null, before: before?.id ?? null };
		if (after) return { asked, keys: keysBetween(after.ord, ord("SELECT min(ord) AS ord FROM tbl_rows WHERE ord > ?", after.ord), count) };
		if (before) return { asked, keys: keysBetween(ord("SELECT max(ord) AS ord FROM tbl_rows WHERE ord < ?", before.ord), before.ord, count) };
		// The row to go behind was the first one, and moves along.
		if (place.after !== null && moving.has(neighbours.get(place.after)?.id ?? -1)) return { asked: "start", keys: keysBetween(null, ord("SELECT min(ord) AS ord FROM tbl_rows"), count) };
		return { asked, keys: keysBetween(ord("SELECT max(ord) AS ord FROM tbl_rows"), null, count) };
	}

	// ------------------------------------------------------------------ ranges

	#rangeOp(op: RangeOp): void {
		const ids = this.#rowsIn(op.range);
		const live = new Set<number>();
		for (const part of chunks(ids, 5_000)) {
			for (const { id } of this.#store.db.all<{ id: number }>("SELECT id FROM tbl_rows WHERE gone IS NULL AND id IN (SELECT value FROM json_each(?))", JSON.stringify(part))) live.add(id);
		}
		// Rows that others deleted, which the query still shows, have nothing to clear, fill, or delete.
		const there = ids.filter((id) => live.has(id));
		if (op.op === "range.delete_rows") {
			if (there.length > 0) this.#change.deleteRows(there);
			return;
		}
		const columnIds = op.range.columnIds;
		if (!Array.isArray(columnIds) || new Set(columnIds).size !== columnIds.length) throw new DocumentError("invalid_operation", "A range names each column once");
		const columns = columnIds.flatMap((columnId) => {
			const placed = this.#store.columnById(columnId);
			return this.#cell(undefined, columnId, placed, null) ? [placed!] : [];
		});
		if (columns.length < columnIds.length) return;
		const numbers = columns.map(({ n }) => n);
		if (op.op === "range.clear") {
			this.#write(numbers, there, { all: numbers.map(() => null) });
			return;
		}
		if (op.op === "range.fill") return this.#fill(op, ids, there, numbers);
		if (ids.length > TABLE_LIMITS.rowsPerRange) throw new DocumentError("too_large", `At most ${TABLE_LIMITS.rowsPerRange} rows can be pasted at once`, { limit: TABLE_LIMITS.rowsPerRange });
		const { values } = op;
		const width = Array.isArray(values) && Array.isArray(values[0]) ? values[0].length : 0;
		if (width === 0 || values.some((row) => row.length !== width) || columns.length % width !== 0 || ids.length % values.length !== 0) {
			throw new DocumentError("invalid_operation", "The range is not a multiple of the values");
		}
		const names = this.#store.publicIds(ids);
		for (const id of ids) if (!live.has(id)) this.#refuse({ rowId: names.get(id)!, code: "deleted", message: "This row was deleted" });
		const stored = values.map((row, r) => columns.map((placed, c) => this.#cell(names.get(ids[r]!), placed.column.id, placed, row[c % width]!)?.value ?? null));
		this.#write(numbers, ids, { each: numbers.map((_, c) => ids.map((_id, i) => stored[i % values.length]![c]!)) });
	}
	/** The first row of the range gets the first row of the source. */
	#fill({ range, source }: Extract<RangeOp, { op: "range.fill" }>, ids: readonly number[], there: readonly number[], numbers: readonly number[]): void {
		const from = this.#rowsIn({ ...range, from: source.from, to: source.to });
		if (from.length === 0 || from.length > TABLE_LIMITS.rowsPerRange) throw new DocumentError("invalid_operation", "There are no rows to repeat, or too many");
		if (numbers.length === 0) return;
		const rows = new Map(
			[...chunks(from, 1_000)].flatMap((part) =>
				this.#store.db.all<Record<string, SqlParam>>(`SELECT id, ${numbers.map((n) => `c${n}`).join(", ")} FROM tbl_rows WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(part)).map((row) => [row.id as number, row] as const),
			),
		);
		const values = from.map((id) => numbers.map((n) => rows.get(id)![`c${n}`]!));
		if (values.length === 1) {
			this.#write(numbers, there, { all: values[0]! });
			return;
		}
		const position = new Map(ids.map((id, i) => [id, i % values.length]));
		this.#write(numbers, there, { each: numbers.map((_, c) => there.map((id) => values[position.get(id)!]![c]!)) });
	}

	// ------------------------------------------------------------------ columns and options

	#unusedColumn({ column }: Extract<ColumnOp, { op: "column.add" }>): void {
		if (this.#store.db.first("SELECT 1 FROM tbl_columns WHERE id = ?", String(column?.id))) throw new DocumentError("invalid_operation", "A column with this id exists already, or did once");
	}
	/** Deleted rows lose the option too: an undo can bring them back. */
	#deleteOption(op: Extract<OptionOp, { op: "option.delete" }>): void {
		const next = applySchemaOp(this.#store.schema, op);
		const { type } = columnOf(next, op.columnId);
		const { n } = this.#store.columnById(op.columnId)!;
		const { optionId, replaceWith = null } = op;
		if (type === "select") {
			const ids = this.#store.db.all<{ id: number }>(`SELECT id FROM tbl_rows WHERE c${n} = ?`, optionId).map((row) => row.id);
			this.#change.setCells([n], ids, { all: [replaceWith] });
		} else {
			const rows = this.#store.db.all<{ id: number; value: string }>(`SELECT id, c${n} AS value FROM tbl_rows WHERE instr(c${n}, ?) > 0`, JSON.stringify(optionId));
			const values = rows.map(({ value }) => {
				const left = (JSON.parse(value) as string[]).flatMap((id) => (id === optionId ? (replaceWith ?? []) : id));
				return left.length === 0 ? null : JSON.stringify([...new Set(left)]);
			});
			this.#change.setCells([n], rows.map((row) => row.id), { each: [values] });
		}
		// After the cells, so that a reversal brings the option back before them.
		this.#change.setSchema(next);
	}
}
