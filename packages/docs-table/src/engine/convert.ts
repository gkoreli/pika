/** Another type for a column: what would be lost, and the cells of the new column. */
import { DocumentError } from "@pika/documents";
import {
	type CellRefusal, type CellValue, type ColumnChangePreview, type ColumnId, type ColumnTarget, isColumnType, type SelectOption, TABLE_LIMITS, type TableColumn,
} from "@pika/documents/table";
import { convertCell } from "../convert.ts";
import { cellToText, columnType } from "../registry.ts";
import { splitNames } from "../types/multi-select.ts";
import { optionKey } from "../types/select.ts";
import type { Change } from "./change.ts";
import { canonical, checkedOptions, newOptions, withColumn } from "./schema.ts";
import type { SqlParam } from "./sql.ts";
import type { PlacedColumn, Store } from "./store.ts";
import { AUTOMATIC, encode, hash } from "./values.ts";

const SAMPLES = 10;
const REMEMBERED = 20_000;

interface Converted {
	value: CellValue;
	lost?: CellRefusal;
}
class Conversion {
	readonly added: SelectOption[] = [];
	/** Set when the options are stored: from then on none are added. */
	complete = false;
	readonly #from: TableColumn;
	#to: ColumnTarget;
	#names = new Set<string>();
	#known = new Map<string, Converted>();

	constructor(from: TableColumn, to: ColumnTarget) {
		this.#from = from;
		this.#to = to;
		for (const option of this.#options) this.#names.add(optionKey(option.name));
	}
	get target(): ColumnTarget {
		return this.#to;
	}
	get #options(): SelectOption[] {
		return this.#to.type === "select" || this.#to.type === "multi_select" ? this.#to.options.options : [];
	}
	convert(value: CellValue): Converted {
		const key = typeof value === "string" ? value : JSON.stringify(value);
		const known = this.#known.get(key);
		if (known) return known;
		const result = this.#convert(value);
		if (this.#known.size >= REMEMBERED) this.#known.clear();
		this.#known.set(key, result);
		return result;
	}
	#convert(value: CellValue): Converted {
		if (this.#isFull && this.#from.type === "text") {
			// Told quickly: comparing every cell with every option takes too long.
			const names = this.#to.type === "multi_select" ? splitNames(value as string) : [value as string];
			const missing = names.filter((name) => !this.#names.has(optionKey(name)));
			if (missing.length > 0 && !this.#names.has(optionKey(value as string))) return { value: null, lost: { reason: "unknown_option", message: "The column has no room for more options", missing } };
		}
		const result = convertCell(this.#from, value, this.#to);
		const missing = result.lost?.reason === "unknown_option" ? result.lost.missing : undefined;
		if (!missing || this.complete || this.#options.length + missing.length > TABLE_LIMITS.optionsPerColumn) return result;
		const made = newOptions(missing, this.#options.length);
		this.added.push(...made);
		for (const option of made) this.#names.add(optionKey(option.name));
		this.#to = { type: this.#to.type, options: { ...this.#to.options, options: [...this.#options, ...made] } } as ColumnTarget;
		return convertCell(this.#from, value, this.#to);
	}
	get #isFull(): boolean {
		return this.#options.length >= TABLE_LIMITS.optionsPerColumn;
	}
}

function* cellsOf(store: Store, { column, n }: PlacedColumn, deleted: boolean): Generator<{ ids: number[]; rowIds: string[]; values: CellValue[] }> {
	const automatic = AUTOMATIC[column.type];
	for (let last = 0; ; ) {
		const rows = store.db.all<{ id: number; rid: string }>(`SELECT r.id, r.rid FROM tbl_rows r WHERE r.id > ? AND ${automatic ? "1" : `r.c${n} IS NOT NULL`}${deleted ? "" : " AND r.gone IS NULL"} ORDER BY r.id LIMIT 2000`, last);
		if (rows.length === 0) return;
		last = rows.at(-1)!.id;
		const ids = rows.map((row) => row.id);
		yield { ids, rowIds: rows.map((row) => row.rid), values: store.read(ids, [{ column, n }]).map(({ row }) => row.cells[column.id] ?? null) };
	}
}

function checkedTarget(target: ColumnTarget): ColumnTarget {
	if (typeof target?.type !== "string" || !isColumnType(target.type) || !columnType(target.type).editable) throw new DocumentError("invalid_operation", "A column cannot get this type");
	return { type: target.type, options: checkedOptions(target.type, target.options) } as ColumnTarget;
}
function source(store: Store, columnId: ColumnId): PlacedColumn {
	const placed = store.columnById(columnId);
	if (!placed) throw new DocumentError("address_not_found", `There is no column ${columnId}`);
	if (!isColumnType(placed.column.type)) throw new DocumentError("invalid_operation", `Columns of type ${placed.column.type} cannot be edited here`);
	return placed;
}
/** Another one after every change of the column or its cells, and for another target. */
function tokenOf(store: Store, { column, n }: PlacedColumn, target: ColumnTarget): string {
	const { db, open = Number.MAX_SAFE_INTEGER } = store;
	const automatic = AUTOMATIC[column.type] !== undefined;
	const { at } = automatic
		? db.first<{ at: number | null }>("SELECT max(seq) AS at FROM tbl_changes WHERE seq < ?", open)!
		: db.first<{ at: number }>("SELECT changed AS at FROM tbl_columns WHERE n = ?", n)!;
	const wanted = hash(canonical([column.type, column.options, target]));
	if (automatic ? db.first("SELECT 1 FROM tbl_log WHERE seq = ? LIMIT 1", open) === undefined : at !== open) return `${n}.${at ?? 0}.${wanted}`;
	// Written in the change that is being made. Its number is used again when it is taken back, so the cells themselves are named.
	let content = "";
	for (const { ids, values } of cellsOf(store, { column, n }, false)) content = hash(content + JSON.stringify([ids, values]));
	return `${n}.own${content}.${wanted}`;
}

/** Texts are read without conventions, and moments in UTC: the contract has no place to say others. */
export function previewColumnChange(store: Store, columnId: ColumnId, next: ColumnTarget): ColumnChangePreview {
	const placed = source(store, columnId);
	const target = checkedTarget(next);
	const conversion = new Conversion(placed.column, target);
	let [converted, lost] = [0, 0];
	const samples: { rowId: string; value: CellValue; result: Converted }[] = [];
	const lossy: typeof samples = [];
	for (const { rowIds, values } of cellsOf(store, placed, false)) {
		for (const [i, value] of values.entries()) {
			const result = conversion.convert(value);
			if (result.lost) lost++;
			else converted++;
			const list = result.lost ? lossy : samples;
			if (list.length < SAMPLES) list.push({ rowId: rowIds[i]!, value, result });
		}
	}
	return {
		converted,
		lost,
		empty: store.rowCount - converted - lost,
		samples: [...lossy, ...samples].slice(0, SAMPLES).map(({ rowId, value, result }) => ({
			rowId, before: cellToText(placed.column, value), after: cellToText(conversion.target, result.value), ...(result.lost && { refusal: result.lost }),
		})),
		newOptions: conversion.added.map((option) => option.name),
		token: tokenOf(store, placed, target),
	};
}

/** The cells go into a new SQL column. The old one stays as it is for undo and for versions. */
export function convertColumn(store: Store, change: Change, columnId: ColumnId, next: ColumnTarget, token: string): void {
	const placed = source(store, columnId);
	const target = checkedTarget(next);
	if (token !== tokenOf(store, placed, target)) throw new DocumentError("conflict", "The column changed since the preview; look at it again", { reason: "stale_token" });
	const conversion = new Conversion(placed.column, target);
	// First all options, in the order of the preview.
	if (target.type === "select" || target.type === "multi_select") for (const { values } of cellsOf(store, placed, false)) for (const value of values) conversion.convert(value);
	conversion.complete = true;
	const [n] = store.freshNumbers(1) as [number];
	const { type, options } = conversion.target;
	change.setSchema(withColumn(store.schema, { ...placed.column, type, options } as TableColumn), { [columnId]: n });
	// Deleted rows too: an undo can bring them back.
	for (const { ids, values } of cellsOf(store, placed, true)) {
		change.fillColumn(n, ids, values.map((value): SqlParam => encode(type, conversion.convert(value).value)));
	}
}
