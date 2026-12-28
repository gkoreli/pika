import { type SelectOption, type SelectOptions, TABLE_LIMITS } from "@pika/documents/table";
import { accept, type ColumnTypeModule, COUNTS, EMPTY, type Parsed, refuse } from "../column-type.ts";
import { wellFormed } from "../strings.ts";

const cleanName = (name: string) => wellFormed(name).normalize("NFC").trim().replace(/\s+/g, " ");
/** Two options of a column must differ in it. */
export function optionKey(name: string): string {
	return cleanName(name).toLowerCase();
}

/** Ids of options by name; names that are no option are refused together. */
export function optionsNamed(names: readonly string[], { options }: SelectOptions): Parsed<string[]> {
	const wanted = new Map(names.map((name) => [optionKey(name), cleanName(name)]));
	wanted.delete("");
	if ([...wanted.values()].some((name) => name.length > TABLE_LIMITS.nameChars)) {
		return refuse("too_large", `An option has at most ${TABLE_LIMITS.nameChars} characters`);
	}
	if (wanted.size > TABLE_LIMITS.valuesPerCell) return refuse("too_large", `A cell has at most ${TABLE_LIMITS.valuesPerCell} options`);
	const byKey = new Map(options.map((option) => [optionKey(option.name), option.id]));
	const missing = [...wanted].filter(([key]) => !byKey.has(key)).map(([, name]) => name);
	if (missing.length > 0) return refuse("unknown_option", `Not an option of this column: ${missing.join(", ")}`, missing);
	return wanted.size === 0 ? EMPTY : accept([...wanted.keys()].map((key) => byKey.get(key)!));
}
/** The id itself where the option is gone. */
export function optionName(options: readonly SelectOption[], id: string): string {
	return options.find((option) => option.id === id)?.name ?? id;
}
export function optionIndex(options: readonly SelectOption[], id: string): number {
	const index = options.findIndex((option) => option.id === id);
	return index < 0 ? options.length : index;
}

/** The id of an option; text is matched by name. Sort key: number, the position in the list of options. It changes when options move. */
export const selectType: ColumnTypeModule<"select"> = {
	type: "select",
	editable: true,
	groupable: true,
	sortKeyKind: "number",
	operators: ["any_of", "none_of", "is_empty", "is_not_empty"],
	summaries: COUNTS,
	validate(value, { options }) {
		if (typeof value !== "string") return refuse("invalid", "The value of a select is the id of an option");
		return options.some((option) => option.id === value) ? accept(value) : refuse("unknown_option", "This option does not exist");
	},
	parse(text, options) {
		const found = optionsNamed([text], options);
		return found.ok ? { ok: true, value: found.value?.[0] ?? null } : found;
	},
	format: (value, { options }) => optionName(options, value),
	toText: (value, { options }) => optionName(options, value),
	sortKey: (value, { options }) => (value === null ? null : optionIndex(options, value)),
};
