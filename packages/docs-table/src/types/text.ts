import { accept, type ColumnTypeModule, COUNTS, EMPTY, refuse } from "../column-type.ts";
import { textSortKey, wellFormed } from "../strings.ts";

const clean = (text: string) => wellFormed(text).replace(/\r\n?/g, "\n");

/** Kept as typed, with line breaks as \n. Sort key: string, `textSortKey`. */
export const textType: ColumnTypeModule<"text"> = {
	type: "text",
	editable: true,
	groupable: true,
	sortKeyKind: "string",
	operators: ["is", "is_not", "contains", "not_contains", "starts_with", "ends_with", "is_empty", "is_not_empty"],
	summaries: COUNTS,
	validate(value) {
		if (typeof value !== "string") return refuse("invalid", "A text is a string");
		return value === "" ? EMPTY : accept(clean(value));
	},
	parse: (text) => accept(clean(text)),
	format: (value) => value,
	toText: (value) => value,
	sortKey: (value) => (value === null ? null : textSortKey(value)),
};
