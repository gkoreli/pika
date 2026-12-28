/** The column types by name, and what callers use: every function takes the column, and an unknown type is shown but not edited. */
import type { Author, JsonValue } from "@pika/documents";
import {
	authorKey,
	type CellValue,
	type ColumnType,
	EMPTY_GROUP,
	isColumnType,
	type SummaryKind,
	TABLE_LIMITS,
	type TableColumn,
	type TextConventions,
} from "@pika/documents/table";
import { accept, type ColumnTypeModule, COUNTS, EMPTY, NOT_EDITABLE, type Parsed, refuse, type SortKey } from "./column-type.ts";
import { compareCodePoints } from "./strings.ts";
import { createdByType, createdTimeType, editedByType, editedTimeType } from "./types/automatic.ts";
import { checkboxType } from "./types/checkbox.ts";
import { dateType, dayOf } from "./types/date.ts";
import { fileType } from "./types/file.ts";
import { linkType } from "./types/link.ts";
import { multiSelectType } from "./types/multi-select.ts";
import { numberType } from "./types/number.ts";
import { selectType } from "./types/select.ts";
import { textType } from "./types/text.ts";
import { wallClock } from "./zone.ts";

export const COLUMN_TYPE_MODULES: { readonly [T in ColumnType]: ColumnTypeModule<T> } = {
	text: textType,
	number: numberType,
	select: selectType,
	multi_select: multiSelectType,
	date: dateType,
	checkbox: checkboxType,
	link: linkType,
	file: fileType,
	created_time: createdTimeType as ColumnTypeModule<"created_time">,
	edited_time: editedTimeType as ColumnTypeModule<"edited_time">,
	created_by: createdByType as ColumnTypeModule<"created_by">,
	edited_by: editedByType as ColumnTypeModule<"edited_by">,
};

/** Type and options of a column; a `ColumnTarget` is one too. */
export type ColumnLike = Pick<TableColumn, "type" | "options">;
/** The typed modules behind one signature. Values that come in here are checked by `validateCell` where they enter the system. */
interface AnyTypeModule {
	readonly type: string;
	readonly editable: boolean;
	readonly groupable: boolean;
	/** Null: it cannot be sorted. */
	readonly sortKeyKind: "string" | "number" | null;
	readonly operators: readonly string[];
	readonly summaries: readonly SummaryKind[];
	validate(value: JsonValue, options: unknown): Parsed<JsonValue>;
	parse(text: string, options: unknown, conventions: TextConventions): Parsed<JsonValue>;
	format(value: JsonValue, options: unknown, conventions: TextConventions): string;
	toText(value: JsonValue, options: unknown): string;
	sortKey(value: JsonValue, options: unknown): SortKey;
}
const plain = (value: JsonValue) => (typeof value === "string" ? value : JSON.stringify(value));
const UNKNOWN: Omit<AnyTypeModule, "type"> = {
	editable: false,
	groupable: false,
	sortKeyKind: null,
	operators: [],
	summaries: COUNTS,
	validate: (value) => accept(value),
	parse: () => NOT_EDITABLE,
	format: plain,
	toText: plain,
	sortKey: () => null,
};
/** Never fails: a type of a newer version gets a module that shows its JSON. */
export function columnType(type: string): AnyTypeModule {
	return isColumnType(type) ? (COLUMN_TYPE_MODULES[type] as unknown as AnyTypeModule) : { ...UNKNOWN, type };
}

function sized(result: Parsed<JsonValue>): Parsed<JsonValue> {
	if (!result.ok || result.value === null) return result;
	const bytes = new TextEncoder().encode(JSON.stringify(result.value)).byteLength;
	return bytes <= TABLE_LIMITS.cellBytes ? result : refuse("too_large", `A cell is at most ${TABLE_LIMITS.cellBytes} bytes`);
}
/** The canonical form of a value from outside, also of an automatic column. Whether it may be edited says `columnType(type).editable`. */
export function validateCell(column: ColumnLike, value: CellValue): Parsed<CellValue> {
	return value === null ? EMPTY : sized(columnType(column.type).validate(value, column.options));
}
/** Typed, pasted, or CSV text. Blank text empties the cell. */
export function parseCell(column: ColumnLike, text: string, conventions: TextConventions = {}): Parsed<CellValue> {
	const module = columnType(column.type);
	if (!module.editable) return NOT_EDITABLE;
	if (text === "" || (column.type !== "text" && text.trim() === "")) return EMPTY;
	if (text.length > TABLE_LIMITS.cellBytes) return refuse("too_large", `A cell is at most ${TABLE_LIMITS.cellBytes} bytes`);
	return sized(module.parse(text, column.options, conventions));
}
/** For people; "" when empty. */
export function formatCell(column: ColumnLike, value: CellValue, conventions: TextConventions = {}): string {
	return value === null ? "" : columnType(column.type).format(value, column.options, conventions);
}
/** The whole value for CSV, the clipboard, and the text to edit; "" when empty. `parseCell` without conventions reads it back, except files. */
export function cellToText(column: ColumnLike, value: CellValue): string {
	return value === null ? "" : columnType(column.type).toText(value, column.options);
}

export function sortKeyOf(column: ColumnLike, value: CellValue): SortKey {
	return columnType(column.type).sortKey(value, column.options);
}
/** In SQL: `ORDER BY key IS NULL, key ASC` or `DESC`, with the BINARY collation. */
export function compareSortKeys(a: SortKey, b: SortKey, direction: "asc" | "desc" = "asc"): number {
	if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
	const order = typeof a === "number" && typeof b === "number" ? Math.sign(a - b) : compareCodePoints(String(a), String(b));
	// Not -0.
	return direction === "asc" || order === 0 ? order : -order;
}
/** 0 means that the manual order of the rows decides. */
export function compareCells(column: ColumnLike, a: CellValue, b: CellValue, direction: "asc" | "desc" = "asc"): number {
	return compareSortKeys(sortKeyOf(column, a), sortKeyOf(column, b), direction);
}

/** The group of a cell: a key for `GroupHeader.key`, and its value. Undefined when the type cannot be grouped. */
export function groupOf(column: ColumnLike, value: CellValue, timeZone?: string): { key: string; value: CellValue } | undefined {
	if (!columnType(column.type).groupable) return undefined;
	if (value === null || value === false) return { key: EMPTY_GROUP, value: null };
	switch (column.type) {
		case "date": {
			const start = dayOf(value as { start: string });
			return { key: `=${start}`, value: { start } };
		}
		case "created_time":
		case "edited_time": {
			const start = wallClock(value as number, timeZone).slice(0, 10);
			return { key: `=${start}`, value: { start } };
		}
		// By id, which stays when options move.
		case "select":
			return { key: `=${value as string}`, value };
		case "created_by":
		case "edited_by":
			return { key: `=${authorKey(value as unknown as Author)}`, value };
		default:
			return { key: `=${sortKeyOf(column, value)}`, value };
	}
}
export function groupKeyOf(column: ColumnLike, value: CellValue, timeZone?: string): string | undefined {
	return groupOf(column, value, timeZone)?.key;
}
