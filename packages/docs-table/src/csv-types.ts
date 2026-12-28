/**
 * What the columns of a CSV file seem to be. A type is suggested only when `parseCell` reads every filled cell with it, and when the text
 * would not lose anything a person cares about, such as the zeros at the start of 00123. All else stays text.
 */
import { newId } from "@pika/documents";
import { type CsvPreview, SELECT_COLORS, type SelectOption, TABLE_LIMITS, type TableColumn, type TextConventions } from "@pika/documents/table";
import { type ColumnLike, parseCell } from "./registry.ts";
import { joinNames, splitNames } from "./types/multi-select.ts";
import { optionKey } from "./types/select.ts";

/** Rows that decide whether the first one is a header. */
const HEADER_ROWS = 200;
/** A column with so many cells, each option twice on average, can be a select. */
const SELECT_CELLS = 4;
const SELECT_OPTIONS = 50;
const OPTION_CHARS = 50;

const NUMBER: ColumnLike = { type: "number", options: {} };
const DATE: ColumnLike = { type: "date", options: {} };
const CHECKBOX: ColumnLike = { type: "checkbox", options: {} };
const LINK: ColumnLike = { type: "link", options: {} };

const reads = (column: ColumnLike, cells: readonly string[], conventions: TextConventions) => cells.every((cell) => parseCell(column, cell, conventions).ok);

/** Digits that name something: leading zeros, long ids, phone numbers, and 12e4, which is more often a code than 120000. */
const NAME = /^[+\-−]?\s*0\d|^[+\-−]?\s*\d{10}|^\+\d{7,}$|^\+?\d{3}(?: \d{3}){2,}$|^\d+e[+-]?\d+$/i;
/** 0.123 cannot have the point between thousands. */
const FRACTION = { ".": /^[+\-−]?\s*0,/, ",": /^[+\-−]?\s*0\./ };
function readsNumbers(cells: readonly string[], decimal: "." | ","): boolean {
	return cells.every((cell) => {
		const text = cell.trim();
		return !NAME.test(text) && !FRACTION[decimal].test(text) && parseCell(NUMBER, text, { decimal }).ok;
	});
}
/** 12 and 12% in one column would become 12 and 0.12. */
const percents = (cells: readonly string[]) => cells.filter((cell) => /[%％]\s*$/.test(cell)).length;
const readsDifferently = (cells: readonly string[]) =>
	cells.some((cell) => JSON.stringify(parseCell(NUMBER, cell, { decimal: "." })) !== JSON.stringify(parseCell(NUMBER, cell, { decimal: "," })));
const needsOrder = (cells: readonly string[], conventions: TextConventions) => {
	const { dateOrder: _order, ...rest } = conventions;
	return cells.some((cell) => {
		const result = parseCell(DATE, cell, rest);
		return !result.ok && result.refusal.reason === "ambiguous";
	});
};

/** The only reading that some column allows, unless another column allows only the other one. */
function onlyReading<T extends string>(columns: readonly (readonly string[])[], a: T, b: T, fits: (cells: readonly string[], reading: T) => boolean): T | undefined {
	const found = new Set<T>();
	for (const cells of columns) {
		if (cells.length === 0) continue;
		const [asA, asB] = [fits(cells, a), fits(cells, b)];
		if (asA !== asB) found.add(asA ? a : b);
	}
	return found.size === 1 ? [...found][0] : undefined;
}
/** Adds date order and decimal sign where the cells leave no other. */
export function suggestConventions(columns: readonly (readonly string[])[], given: TextConventions): TextConventions {
	const decimal = given.decimal ?? onlyReading(columns, ".", ",", readsNumbers);
	const dateOrder = given.dateOrder ?? onlyReading(columns, "dmy", "mdy", (cells, order) => reads(DATE, cells, { ...given, dateOrder: order }));
	return { ...given, ...(decimal && { decimal }), ...(dateOrder && { dateOrder }) };
}

type Suggestion = Pick<CsvPreview["columns"][number], "ambiguous"> & { column: ColumnLike };
/** Types that a text has only by its form. */
function typed(cells: readonly string[], conventions: TextConventions): Suggestion | undefined {
	if (cells.length === 0) return undefined;
	const { decimal, dateOrder } = conventions;
	// 0 and 1 can be anything: they stay numbers.
	if (!cells.every((cell) => /^\d+$/.test(cell.trim())) && reads(CHECKBOX, cells, conventions)) return { column: CHECKBOX };
	const percent = percents(cells);
	if ((percent === 0 || percent === cells.length) && readsNumbers(cells, decimal ?? ".")) {
		const options = percent > 0 ? { format: "percent" as const } : {};
		return { column: { type: "number", options }, ...(!decimal && readsNumbers(cells, ",") && readsDifferently(cells) && { ambiguous: "decimal" }) };
	}
	const asDates = (order: "dmy" | "mdy") => reads(DATE, cells, { ...conventions, dateOrder: order });
	const unordered = !dateOrder && needsOrder(cells, conventions);
	if (unordered ? asDates("dmy") && asDates("mdy") : reads(DATE, cells, conventions)) {
		const values = cells.map((cell) => parseCell(DATE, cell, { dateOrder: "dmy", ...conventions })).map((result) => (result.ok ? (result.value as { start: string; end?: string }) : undefined));
		const [time, end] = [values.some((value) => value?.start.includes("T")), values.some((value) => value?.end !== undefined)];
		return { column: { type: "date", options: { ...(time && { time }), ...(end && { end }) } }, ...(unordered && { ambiguous: "dateOrder" }) };
	}
	// "file.txt" and an address of mail are read as links too, but another text would come out of them.
	if (cells.every((cell) => /^\s*(?:https?:\/\/|mailto:|tel:|\[.*\]\()/is.test(cell)) && reads(LINK, cells, conventions)) return { column: LINK };
	return undefined;
}

/** Undefined when an option would not have exactly the text of the cells. */
function optionsFrom(names: readonly string[], cells: number): SelectOption[] | undefined {
	const byKey = new Map<string, string>();
	for (const name of names) {
		const key = optionKey(name);
		const known = byKey.get(key);
		if (name.length > OPTION_CHARS || name !== name.trim() || /\s{2}|[^\S ]/.test(name) || name.normalize("NFC") !== name || (known !== undefined && known !== name)) return undefined;
		byKey.set(key, name);
		if (byKey.size > SELECT_OPTIONS || byKey.size * 2 > names.length) return undefined;
	}
	if (cells < SELECT_CELLS || byKey.size === 0) return undefined;
	return [...byKey.values()].map((name, i) => ({ id: newId("opt"), name, color: SELECT_COLORS[i % SELECT_COLORS.length]! }));
}
function chosen(cells: readonly string[]): ColumnLike | undefined {
	// Codes and phone numbers that come again are still no options.
	if (cells.length < SELECT_CELLS || cells.every((cell) => /^[\d\s+\-−().,/]+$/.test(cell))) return undefined;
	const lists = cells.map(splitNames);
	if (lists.some((names) => names.length > 1)) {
		const same = lists.every((names, i) => names.length <= TABLE_LIMITS.valuesPerCell && new Set(names.map(optionKey)).size === names.length && joinNames(names) === cells[i]);
		const options = same ? optionsFrom(lists.flat(), cells.length) : undefined;
		if (options) return { type: "multi_select", options: { options } };
	}
	const options = optionsFrom(cells, cells.length);
	return options && { type: "select", options: { options } };
}

/** `columns`: the filled cells of each. */
export function suggestColumns(names: readonly string[], columns: readonly (readonly string[])[], conventions: TextConventions): CsvPreview["columns"] {
	return columns.map((cells, i) => {
		const name = names[i]!;
		const { column, ambiguous } = typed(cells, conventions) ?? { column: undefined };
		const picked = column ?? chosen(cells);
		const fits = picked !== undefined && (ambiguous !== undefined || reads(picked, cells, conventions));
		const { type, options } = fits ? picked : { type: "text", options: {} };
		return { name, suggested: { id: newId("col"), name, type, options } as TableColumn, ...(fits && ambiguous && { ambiguous }) };
	});
}

/** `columns`: the cell of the first row, or "", and then those of the other rows that have one. */
export function suggestHeader(columns: readonly (readonly string[])[]): boolean {
	const parts = columns.map((cells) => ({ first: cells[0] ?? "", rest: cells.slice(1, HEADER_ROWS + 1).filter((cell) => cell.trim() !== "") }));
	const named = parts.filter(({ first }) => first.trim() !== "");
	if (named.length === 0) return false;
	const typeOf = (cells: readonly string[]) => typed(cells, suggestConventions([cells], {}))?.column.type;
	// A word above numbers, dates, or links.
	if (named.some(({ first, rest }) => {
		const type = typeOf(rest);
		return type !== undefined && typeOf([first]) !== type;
	})) return true;
	return named.every(({ first, rest }) => typeOf([first]) === undefined && !rest.includes(first));
}
