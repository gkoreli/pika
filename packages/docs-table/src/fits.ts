/** Values that are not of the type of their column: while it was just converted, the new schema is there before the rows with the new values. */
import type { CellValue, TextConventions } from "@pika/documents/table";
import { type ColumnLike, formatCell } from "./registry.ts";

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;
const SHAPES: Record<string, (value: unknown) => boolean> = {
	text: (value) => typeof value === "string",
	number: (value) => typeof value === "number",
	select: (value) => typeof value === "string",
	multi_select: (value) => Array.isArray(value) && !value.some(isObject),
	date: (value) => isObject(value) && "start" in value,
	checkbox: (value) => typeof value === "boolean",
	link: (value) => isObject(value) && "url" in value,
	file: (value) => Array.isArray(value) && value.every(isObject),
};
export const fits = ({ type }: Pick<ColumnLike, "type">, value: CellValue | undefined): boolean =>
	value === undefined || value === null || (SHAPES[type]?.(value) ?? true);
/** `formatCell` for every value: one of the type before a conversion is shown as it is when it is plain, and as nothing otherwise. */
export const shownValue = (column: ColumnLike, value: CellValue, conventions?: TextConventions): string =>
	fits(column, value) ? formatCell(column, value, conventions) : typeof value === "object" ? "" : String(value);
