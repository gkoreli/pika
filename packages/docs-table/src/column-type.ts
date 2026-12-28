import type {
	CellRefusal,
	CellRefusalReason,
	CellValues,
	ColumnOptions,
	ColumnType,
	FilterOperator,
	SummaryKind,
	TextConventions,
} from "@pika/documents/table";
import type { JsonValue } from "@pika/documents";

/** `null` is the empty cell. */
export type Parsed<V> = { ok: true; value: V | null } | { ok: false; refusal: CellRefusal };
export type SortKey = string | number | null;

/** What the values of one column type mean. `value` arguments are canonical, as `validate` returns them. */
export interface ColumnTypeModule<T extends ColumnType> {
	readonly type: T;
	/** False for automatic columns: the server fills them. */
	readonly editable: boolean;
	readonly groupable: boolean;
	/** Which kind of `sortKey` it has. */
	readonly sortKeyKind: "string" | "number";
	readonly operators: readonly FilterOperator<T>[];
	readonly summaries: readonly SummaryKind[];
	/** Checks any JSON that is not null and returns its canonical form. */
	validate(value: JsonValue, options: ColumnOptions[T]): Parsed<CellValues[T]>;
	/** Typed, pasted, or CSV text that is not blank. Reads everything `toText` writes, and `format` where that shows the whole value. */
	parse(text: string, options: ColumnOptions[T], conventions: TextConventions): Parsed<CellValues[T]>;
	/** For people. It may show less than the value, such as fewer decimals. */
	format(value: CellValues[T], options: ColumnOptions[T], conventions: TextConventions): string;
	/** The whole value, the same everywhere: CSV, the clipboard, and the text to edit. */
	toText(value: CellValues[T], options: ColumnOptions[T]): string;
	/** The order of the type: by number, or by code point as in SQLite's BINARY. Null sorts last in both directions. */
	sortKey(value: CellValues[T] | null, options: ColumnOptions[T]): SortKey;
}

export const EMPTY = { ok: true, value: null } as const;
export function accept<V>(value: V): Parsed<V> {
	return { ok: true, value };
}
export function refuse(reason: CellRefusalReason, message: string, missing?: string[]): { ok: false; refusal: CellRefusal } {
	return { ok: false, refusal: { reason, message, ...(missing && { missing }) } };
}
export const NOT_EDITABLE = refuse("not_editable", "This column cannot be edited");
export const COUNTS = ["count", "filled", "empty"] as const;
