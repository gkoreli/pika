/**
 * A table as CSV, piece by piece, all of it as it was when the export began. The order of the rows is kept in memory. Cells are read when
 * their turn comes; what was changed meanwhile is taken from the log, so an export costs nothing until something changes, and then as much
 * as changed. Deleted rows are still there, because the history is not trimmed while an export goes on.
 *
 * Not exact in one point: "edited at" and "edited by" follow somebody who writes on the page of a row, since pages have no log here.
 */
import { DocumentError } from "@pika/documents";
import { type CellValue, type CsvExport, type CsvExportInfo, isKnownView, type SelectOption, type TableQueryInput } from "@pika/documents/table";
import { cellToText } from "../registry.ts";
import { type Compiled, compile } from "./compile.ts";
import { fullOrder, type Order, TooManyGroups } from "./order.ts";
import { optionsOf } from "./schema.ts";
import type { SqlParam } from "./sql.ts";
import type { PlacedColumn, Store } from "./store.ts";
import { AUTOMATIC, decode } from "./values.ts";
import { eachBefore, logFrom } from "./versions.ts";

const PIECE_BYTES = 64 * 1024;
const ROWS_AT_ONCE = 500;
export interface ExportOptions {
	/** 64 KiB when absent. */
	pieceBytes?: number;
}
/** Characters of the cells that are read at once; a single row can have more. */
const CHARS_AT_ONCE = 2_000_000;
/** An export that nobody reads any more must not hold up the trimming of the history. */
const IDLE_MS = 5 * 60_000;

const FORMULA = /^[=+\-@\t\r]/;
const isFormula = (value: CellValue, text: string) => typeof value !== "number" && FORMULA.test(text);
const quoted = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);
/** A row whose only cell is empty would be an empty line, which is no row. */
const lineOf = (cells: readonly string[]) => (cells.length === 1 && cells[0] === "" ? '""\n' : `${cells.map(quoted).join(",")}\n`);

/** The columns a person sees, in their order: a view can hide the one that names the rows, or show it further back. */
function shownColumns(store: Store, query: TableQueryInput | undefined): PlacedColumn[] {
	const { columns, schema } = store;
	if (!query) return [...columns];
	let ids: string[];
	if ("definition" in query) ids = query.definition.columnIds ?? schema.columns.map((column) => column.id);
	else {
		const view = schema.views.find((v) => v.id === query.viewId);
		if (!view) throw new DocumentError("not_found", "This view does not exist");
		if (!isKnownView(view)) throw new DocumentError("unsupported_type", `Views of type ${JSON.stringify(view.type)} cannot be exported`);
		const listed = new Set(view.columns.map((column) => column.columnId));
		const others = schema.columns.map((column) => column.id).filter((id) => !listed.has(id));
		const shown = view.columns.filter((column) => !column.hidden).map((column) => column.columnId);
		// A card is always named.
		ids = view.type === "table" ? [...shown, ...others] : [...new Set([schema.primaryColumnId, ...shown])];
	}
	const placed = [...new Set(ids)].flatMap((id) => store.columnById(id) ?? []);
	if (placed.length === 0) throw new DocumentError("invalid_operation", "There are no columns to export");
	return placed;
}
function compiled(store: Store, query: TableQueryInput | undefined, now: number, withoutGroup = false): Compiled {
	const found = compile(store, query ?? { definition: {} }, { now, withoutGroup });
	store.ensureDerived(found.needs);
	return found;
}
function orderOf(store: Store, query: TableQueryInput | undefined, now: number): Order {
	try {
		return fullOrder(store, compiled(store, query, now));
	} catch (error) {
		if (!(error instanceof TooManyGroups)) throw error;
		return fullOrder(store, compiled(store, query, now, true));
	}
}

/** Give back what `next` returns; call `return` when the reader goes away. It is open from the start, so that a wrong query fails at once. */
export class TableExport implements IterableIterator<Uint8Array> {
	usedAt: number;
	readonly #store: Store;
	readonly #id: number;
	readonly #now: () => number;
	readonly #closed: (closed: TableExport) => void;
	readonly #columns: PlacedColumn[];
	readonly #ids: Uint32Array;
	readonly #safe: boolean;
	readonly #pieceBytes: number;
	#at = 0;
	#text: string;
	/** The last entry of the log that was looked at. */
	#seen: number;
	#changed = false;
	#ended = false;
	#failure: DocumentError | undefined;

	constructor(store: Store, id: number, { query, safeForSpreadsheets = false, byteOrderMark = false }: CsvExport, now: () => number, closed: (closed: TableExport) => void, { pieceBytes = PIECE_BYTES }: ExportOptions = {}) {
		this.#pieceBytes = pieceBytes;
		this.#store = store;
		this.#id = id;
		this.#now = now;
		this.#closed = closed;
		this.usedAt = now();
		this.#columns = shownColumns(store, query);
		this.#ids = orderOf(store, query, now()).ids;
		this.#safe = safeForSpreadsheets;
		this.#seen = this.#lastEntry();
		this.#text = (byteOrderMark ? "\uFEFF" : "") + lineOf(this.#columns.map(({ column }) => this.#shown(column.name, column.name)));
	}
	[Symbol.iterator](): this {
		return this;
	}
	get isIdle(): boolean {
		return this.#now() - this.usedAt > IDLE_MS;
	}
	next(): IteratorResult<Uint8Array> {
		if (this.#failure) throw this.#failure;
		if (this.#ended) return { done: true, value: undefined };
		this.usedAt = this.#now();
		if (this.#text.length < this.#pieceBytes && this.#at < this.#ids.length) {
			this.#follow();
			while (this.#text.length < this.#pieceBytes && this.#at < this.#ids.length) this.#text += this.#rows();
		}
		if (this.#text === "") return this.return();
		const piece = new Uint8Array(this.#pieceBytes);
		const { read, written } = new TextEncoder().encodeInto(this.#text, piece);
		this.#text = this.#text.slice(read);
		return { done: false, value: piece.subarray(0, written) };
	}
	return(): IteratorResult<Uint8Array> {
		if (!this.#ended) {
			this.#ended = true;
			this.#text = "";
			if (this.#changed) this.#store.db.run("DELETE FROM tbl_export_past WHERE export = ?", this.#id);
			this.#closed(this);
		}
		return { done: true, value: undefined };
	}
	/** The next piece is an error: half a file must not look like a whole one. */
	fail(error: DocumentError): void {
		if (this.#ended) return;
		this.return();
		this.#failure = error;
	}

	#lastEntry(): number {
		// Also when the newest entries were trimmed.
		return this.#store.db.first<{ n: number | null }>("SELECT max(n) AS n FROM tbl_log")!.n ?? 0;
	}
	/** Keeps what the cells were before the changes since the last piece. */
	#follow(): void {
		const { db } = this.#store;
		// Also without a new entry: making room for a column is none.
		if (this.#store.droppedAmong(this.#columns.map(({ n }) => n)).length > 0) {
			this.fail(new DocumentError("conflict", "A column was deleted while the table was exported; export it again"));
			throw this.#failure!;
		}
		const last = this.#lastEntry();
		if (last <= this.#seen) return;
		const wanted = new Set(this.#columns.map(({ column, n }) => AUTOMATIC[column.type]?.dep ?? n));
		db.transaction(() => {
			for (const entry of logFrom(db, this.#seen + 1)) {
				eachBefore(entry, (row, col, before) => {
					// 0 is whether the row is there, which does not matter here.
					if (col === 0 || !wanted.has(col)) return;
					db.run("INSERT OR IGNORE INTO tbl_export_past (export, row, col, before) VALUES (?, ?, ?, ?)", this.#id, row, col, before);
				});
			}
		});
		this.#changed = true;
		this.#seen = last;
	}
	#rows(): string {
		const { db } = this.#store;
		const long = this.#columns.filter(({ column }) => !AUTOMATIC[column.type]).map(({ n }) => `ifnull(length(c${n}), 0)`);
		let ids: number[];
		for (let count = Math.min(ROWS_AT_ONCE, Math.ceil(this.#pieceBytes / 100)); ; count = Math.ceil(count / 4)) {
			ids = [...this.#ids.subarray(this.#at, this.#at + count)];
			if (count === 1 || long.length === 0) break;
			const { chars } = db.first<{ chars: number }>(`SELECT sum(${long.join(" + ")}) AS chars FROM tbl_rows WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids))!;
			if (chars <= CHARS_AT_ONCE) break;
		}
		this.#at += ids.length;
		const list = JSON.stringify(ids);
		const cells = this.#columns.map(({ column, n }, i) => `${AUTOMATIC[column.type]?.sql ?? `r.c${n}`} AS v${i}`);
		const rows = db.all<Record<string, SqlParam>>(`SELECT r.id AS id, ${cells.join(", ")} FROM json_each(?) j CROSS JOIN tbl_rows r ON r.id = j.value ORDER BY j.key`, list);
		if (rows.length !== ids.length) throw new Error("rows of an export are gone");
		const past = new Map<number, Map<number, SqlParam>>();
		if (this.#changed) {
			for (const { row, col, before } of db.all<{ row: number; col: number; before: SqlParam }>("SELECT row, col, before FROM tbl_export_past WHERE export = ? AND row IN (SELECT value FROM json_each(?))", this.#id, list)) {
				const known = past.get(row);
				if (known) known.set(col, before);
				else past.set(row, new Map([[col, before]]));
			}
		}
		return rows.map((row) => {
			const old = past.get(row.id as number);
			return lineOf(this.#columns.map(({ column, n }, i) => {
				const col = AUTOMATIC[column.type]?.dep ?? n;
				const value = this.#value(column.type, old?.has(col) ? old.get(col)! : row[`v${i}`]!);
				return this.#shown(value, cellToText(column, value));
			}));
		}).join("");
	}
	#value(type: string, stored: SqlParam): CellValue {
		if (!AUTOMATIC[type]) return decode(type, stored);
		return type.endsWith("_time") ? stored : (this.#store.authorOf(stored as number) as unknown as CellValue);
	}
	#shown(value: CellValue, text: string): string {
		return this.#safe && isFormula(value, text) ? `'${text}` : text;
	}
}

/** SQL for whether the text of a cell counts as a formula, see `isFormula`. Undefined: never. */
function formulaSql(store: Store, { column, n }: PlacedColumn): string | undefined {
	const cell = `r.c${n}`;
	const starts = (sql: string) => `substr(${sql}, 1, 1) IN ('=', '+', '-', '@', char(9), char(13))`;
	const list = (ids: readonly (string | number)[]) => `(${ids.map((id) => (typeof id === "number" ? id : `'${id}'`)).join(", ")})`;
	switch (column.type) {
		case "text":
			return starts(cell);
		case "select":
		case "multi_select": {
			// Written as the first of several names, which can be quoted.
			const alone = (option: SelectOption) => cellToText(column, column.type === "select" ? option.id : [option.id]);
			const ids = optionsOf(column).filter((option) => FORMULA.test(alone(option))).map((option) => option.id);
			if (ids.length === 0) return undefined;
			return `${column.type === "select" ? cell : `${cell}->>'$[0]'`} IN ${list(ids)}`;
		}
		case "file": {
			const name = `${cell}->>'$[0].name'`;
			return `(${starts(name)} AND instr(${name}, ',') = 0 AND instr(${name}, ';') = 0 AND instr(${name}, char(10)) = 0)`;
		}
		case "created_by":
		case "edited_by": {
			const authors = store.db.all<{ n: number }>("SELECT n FROM tbl_authors").map((author) => author.n);
			const found = authors.filter((author) => FORMULA.test(cellToText(column, store.authorOf(author) as unknown as CellValue)));
			return found.length === 0 ? undefined : `${AUTOMATIC[column.type]!.sql} IN ${list(found)}`;
		}
		case "number":
		case "date":
		case "checkbox":
		case "link":
		case "created_time":
		case "edited_time":
			return undefined;
		default:
			return `(json_type(${cell}) = 'text' AND ${starts(`${cell}->>'$'`)})`;
	}
}
export function inspectExport(store: Store, { query }: Pick<CsvExport, "query">, now: number): CsvExportInfo {
	const { from, where, params } = compiled(store, query, now);
	const formulas = shownColumns(store, query).flatMap((column) => formulaSql(store, column) ?? []);
	const sums = formulas.map((sql, i) => `, sum(ifnull(${sql}, 0)) AS f${i}`).join("");
	const row = store.db.first<Record<string, number | null>>(`SELECT count(*) AS n${sums} FROM ${from} WHERE ${where}`, ...params)!;
	return { rows: row.n!, formulaCells: formulas.reduce((sum, _, i) => sum + (row[`f${i}`] ?? 0), 0) };
}
