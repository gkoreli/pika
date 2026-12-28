/** How a cell is stored. One SQL value per cell, chosen so that SQLite can filter and sort it where that is possible. */
import type { JsonValue } from "@pika/documents";
import type { CellValue, DateValue, FileValue, LinkValue, TableColumn } from "@pika/documents/table";
import { formatCell, sortKeyOf } from "../registry.ts";
import { foldText } from "../strings.ts";
import { cellToText } from "../registry.ts";
import type { SqlParam } from "./sql.ts";

export type ColumnDef = Pick<TableColumn, "type" | "options">;

export const AUTOMATIC: Readonly<Record<string, { sql: string; dep: number }>> = {
	created_time: { sql: "r.made_at", dep: 0 },
	created_by: { sql: "r.made_by", dep: 0 },
	edited_time: { sql: "r.edit_at", dep: -2 },
	edited_by: { sql: "r.edit_by", dep: -3 },
};

/**
 * Text, number, and option id as they are; 1 for a checked box; a date as `start` or `start end`, which is also its sort key;
 * everything else as JSON.
 */
export function encode(type: string, value: CellValue): SqlParam {
	if (value === null) return null;
	switch (type) {
		case "text":
		case "select":
		case "number":
			return value as string | number;
		case "checkbox":
			return value === true ? 1 : null;
		case "date": {
			const { start, end } = value as DateValue;
			return end === undefined ? start : `${start} ${end}`;
		}
		default:
			return JSON.stringify(value);
	}
}
export function decode(type: string, stored: SqlParam): CellValue {
	if (stored === null) return null;
	switch (type) {
		case "text":
		case "select":
		case "number":
			return stored;
		case "checkbox":
			return true;
		case "date": {
			const [start, end] = (stored as string).split(" ");
			return end === undefined ? { start: start! } : { start: start!, end };
		}
		default:
			return JSON.parse(stored as string) as JsonValue;
	}
}

/** Types whose search text SQL cannot make from the stored value. */
export const FOLDED: ReadonlySet<string> = new Set(["text", "link", "file", "number"]);
/** Types whose sort key SQL cannot make from the stored value. */
export const KEYED: ReadonlySet<string> = new Set(["text", "link", "file", "multi_select"]);

const quick = (text: string) => (/^[\x01-\x7f]*$/.test(text) ? text.toLowerCase() : foldText(text).replaceAll("\0", "\x01"));
/**
 * What filters and search look into. Title and address of a link, and the names of files, stand on lines of their own with a line break at
 * both ends. A number is there as it is typed, and as it is shown when that differs.
 */
export function foldOf(column: ColumnDef, stored: SqlParam): string | null {
	if (stored === null) return null;
	const value = decode(column.type, stored);
	switch (column.type) {
		case "text":
			return quick(stored as string);
		case "link": {
			const { url, title } = value as LinkValue;
			return quick(`\n${url}\n${title === undefined ? "" : `${title}\n`}`);
		}
		case "file":
			return quick(`\n${(value as FileValue[]).map((file) => file.name.replaceAll("\n", " ")).join("\n")}\n`);
		case "number": {
			const [plain, shown] = [cellToText(column, value), formatCell(column, value)];
			return quick(plain === shown ? plain : `${plain}\n${shown}`);
		}
		default:
			throw new Error(`a column of type ${column.type} has no search text`);
	}
}
export function keyOf(column: ColumnDef, stored: SqlParam): string | null {
	const key = stored === null ? null : (sortKeyOf(column, decode(column.type, stored)) as string);
	return key === null ? null : key.replaceAll("\0", "\x01");
}

/** 53 bits (cyrb53). It only tells whether a row or a column is what it was; nobody attacks their own table. */
export function hash(text: string): string {
	let [a, b] = [0xdeadbeef, 0x41c6ce57];
	for (let i = 0; i < text.length; i++) {
		const unit = text.charCodeAt(i);
		a = Math.imul(a ^ unit, 2654435761);
		b = Math.imul(b ^ unit, 1597334677);
	}
	a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
	b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
	return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}
