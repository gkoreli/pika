/** The options of select columns, for the editors and for paste. */
import { type ColumnLike, foldText, optionKey } from "@pika/docs-table";
import { newId } from "@pika/documents";
import { type CellValue, SELECT_COLORS, type SelectOption } from "@pika/documents/table";

export const hasOptions = (column: Pick<ColumnLike, "type">): boolean => column.type === "select" || column.type === "multi_select";
export const optionsOf = (column: ColumnLike): readonly SelectOption[] =>
	hasOptions(column) ? (column.options as { options: SelectOption[] }).options : [];

export const withOptions = <C extends ColumnLike>(column: C, added: readonly SelectOption[]): C =>
	added.length === 0 ? column : { ...column, options: { ...column.options, options: [...optionsOf(column), ...added] } };

/** The ids in a cell of either type. */
export const idsOf = (value: CellValue | undefined): readonly string[] =>
	Array.isArray(value) ? (value as string[]) : typeof value === "string" ? [value] : [];

/** In the order of the cell. An id without an option is left out: the option was deleted. */
export const chosenOptions = (column: ColumnLike, value: CellValue | undefined): SelectOption[] =>
	idsOf(value).flatMap((id) => optionsOf(column).find((option) => option.id === id) ?? []);

/** `present`: how many options there are already, for a colour that is not the one before. */
export const newOption = (name: string, present: number): SelectOption => ({
	id: newId("opt"),
	name: name.trim().replace(/\s+/g, " "),
	color: SELECT_COLORS[present % SELECT_COLORS.length]!,
});

/** The options for a filter text, and the name it can become as a new one. */
export function filterOptions(options: readonly SelectOption[], text: string): { options: readonly SelectOption[]; create: string | null } {
	const name = text.trim();
	const wanted = foldText(name);
	const known = options.some((option) => optionKey(option.name) === optionKey(name));
	return { options: options.filter((option) => foldText(option.name).includes(wanted)), create: name && !known ? name : null };
}
