/** Changing the type of a column, cell by cell. */
import type { Author } from "@pika/documents";
import type { CellRefusal, CellValue, ColumnTarget, FileValue, SelectOptions, TextConventions } from "@pika/documents/table";
import { type Parsed, refuse } from "./column-type.ts";
import { cellToText, type ColumnLike, parseCell, validateCell } from "./registry.ts";
import { optionName, optionsNamed } from "./types/select.ts";
import { wallClock } from "./zone.ts";

/** With `lost`, `value` is what remains: null, or a part. */
export interface Conversion {
	value: CellValue;
	lost?: CellRefusal;
}
const converted = (result: Parsed<CellValue>): Conversion => (result.ok ? { value: result.value } : { value: null, lost: result.refusal });
const partly = (value: CellValue, message: string): Conversion => ({ value, lost: refuse("invalid", message).refusal });

/** The names a value stands for as options. Undefined for a text, which is split like pasted text. */
function namesOf(from: ColumnLike, value: CellValue): string[] | undefined {
	switch (from.type) {
		case "text":
			return undefined;
		case "select":
			return [optionName((from.options as SelectOptions).options, value as string)];
		case "multi_select":
			return (value as string[]).map((id) => optionName((from.options as SelectOptions).options, id));
		case "created_by":
		case "edited_by": {
			const author = value as unknown as Author;
			return [author.kind === "owner" ? "Owner" : author.agent.name];
		}
		default:
			return [cellToText(from, value)];
	}
}

/**
 * In general the target reads the text of the value. Apart from that:
 * - options are matched by name. Names that are missing come back as `unknown_option`: add them to the target and convert again;
 * - several options become one: the first stays, and the cell counts as lost. Files keep their names in a text, which counts as lost too;
 * - a checked box is the number 1, and a moment is the date and time in `conventions.timeZone`, or UTC.
 */
export function convertCell(from: ColumnLike, value: CellValue, to: ColumnTarget, conventions: TextConventions = {}): Conversion {
	if (value === null || value === false) return { value: null };
	if (from.type === to.type && to.type !== "select" && to.type !== "multi_select") return converted(validateCell(to, value));
	const text = cellToText(from, value);
	if (from.type === "file") {
		if (to.type !== "text") return converted(refuse("not_text", "Files cannot become another type"));
		return partly((value as FileValue[]).map((file) => file.name).join(", "), "Only the names of the files remain");
	}
	if (to.type === "file") return converted(refuse("not_text", "Only files can be in a file column"));
	if (to.type === "select" || to.type === "multi_select") {
		const names = namesOf(from, value);
		if (!names) return converted(parseCell(to, text, conventions));
		const found = optionsNamed(to.type === "select" ? names.slice(0, 1) : names, to.options);
		if (!found.ok || to.type === "multi_select") return converted(found);
		const first = found.value?.[0] ?? null;
		return names.length > 1 ? partly(first, "Only the first option remains") : { value: first };
	}
	if (from.type === "select" || from.type === "multi_select") {
		const names = namesOf(from, value)!;
		return converted(parseCell(to, names.length === 1 ? names[0]! : text, conventions));
	}
	if (from.type === "checkbox" && to.type === "number") return { value: 1 };
	if ((from.type === "created_time" || from.type === "edited_time") && to.type === "date") {
		return { value: { start: wallClock(value as number, conventions.timeZone) } };
	}
	// A percentage of 100 is the number 1.
	if (from.type === "number" && to.type === "checkbox") return converted(parseCell(to, String(value)));
	return converted(parseCell(to, text, from.type === "text" ? conventions : { ...(conventions.timeZone && { timeZone: conventions.timeZone }) }));
}
