import { accept, type ColumnTypeModule, COUNTS, EMPTY, refuse } from "../column-type.ts";
import { foldText } from "../strings.ts";

const CHECKED = new Set(["true", "yes", "y", "1", "x", "on", "checked", "✓", "✔", "☑", "是"]);
const UNCHECKED = new Set(["false", "no", "n", "0", "off", "unchecked", "☐", "否"]);

/** Checked, or empty. Sort key: number, 0 or 1. Unchecked has a key too, or the direction of a sort would change nothing. */
export const checkboxType: ColumnTypeModule<"checkbox"> = {
	type: "checkbox",
	editable: true,
	groupable: true,
	sortKeyKind: "number",
	operators: ["is"],
	summaries: COUNTS,
	validate(value) {
		if (typeof value !== "boolean") return refuse("invalid", "A checkbox is true or false");
		return value ? accept(true) : EMPTY;
	},
	parse(text) {
		const word = foldText(text.trim());
		if (CHECKED.has(word)) return accept(true);
		return UNCHECKED.has(word) ? EMPTY : refuse("invalid", `${JSON.stringify(text)} is neither yes nor no`);
	},
	format: () => "✓",
	toText: () => "true",
	sortKey: (value) => (value ? 1 : 0),
};
