import { TABLE_LIMITS } from "@pika/documents/table";
import { accept, type ColumnTypeModule, COUNTS, EMPTY, refuse } from "../column-type.ts";
import { optionIndex, optionName, optionsNamed } from "./select.ts";

/** Names between commas, semicolons, or line breaks; one in double quotes may contain them, with quotes doubled. */
export function splitNames(text: string): string[] {
	const names: string[] = [];
	for (const [, quoted, plain] of text.matchAll(/\s*(?:"((?:[^"]|"")*)"\s*(?=[,;\n]|$)|([^,;\n]*))(?:[,;\n]|$)/g)) {
		names.push(quoted === undefined ? (plain ?? "") : quoted.replaceAll('""', '"'));
	}
	return names.filter((name) => name.trim() !== "");
}
export function joinNames(names: readonly string[]): string {
	return names.map((name) => (/^"|[,;\n]/.test(name) ? `"${name.replaceAll('"', '""')}"` : name)).join(", ");
}

/**
 * Ids of options in the order chosen. An unquoted text that fits no options one by one is also tried as a single name.
 * Sort key: string, the positions of the options as four digits each, so that the first option decides, then the second.
 */
export const multiSelectType: ColumnTypeModule<"multi_select"> = {
	type: "multi_select",
	editable: true,
	groupable: false,
	sortKeyKind: "string",
	operators: ["any_of", "all_of", "none_of", "is_empty", "is_not_empty"],
	summaries: COUNTS,
	validate(value, { options }) {
		if (!Array.isArray(value) || !value.every((id) => typeof id === "string")) {
			return refuse("invalid", "The value of a multi select is a list of option ids");
		}
		const ids = [...new Set(value)];
		if (ids.length === 0) return EMPTY;
		if (ids.length > TABLE_LIMITS.valuesPerCell) return refuse("too_large", `A cell has at most ${TABLE_LIMITS.valuesPerCell} options`);
		return ids.every((id) => options.some((option) => option.id === id)) ? accept(ids) : refuse("unknown_option", "This option does not exist");
	},
	parse(text, options) {
		const found = optionsNamed(splitNames(text), options);
		if (found.ok) return found;
		const whole = optionsNamed([text], options);
		return whole.ok ? whole : found;
	},
	format: (value, { options }) => value.map((id) => optionName(options, id)).join(", "),
	toText: (value, { options }) => joinNames(value.map((id) => optionName(options, id))),
	sortKey: (value, { options }) => value && value.map((id) => String(optionIndex(options, id)).padStart(4, "0")).join(" "),
};
