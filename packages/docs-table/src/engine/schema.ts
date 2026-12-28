/** Columns, options, and views: what an operation makes of a schema, without the cells. */
import { DocumentError, type JsonObject, type JsonValue, newId } from "@pika/documents";
import {
	type ColumnOp,
	type FilterNode,
	isColumnType,
	isFilterGroup,
	type OptionOp,
	SELECT_COLORS,
	type SelectOption,
	SUMMARY_KINDS,
	TABLE_ID,
	TABLE_LIMITS,
	type TableColumn,
	type TableSchema,
	type TableView,
	type ViewOp,
	type ViewSettings,
} from "@pika/documents/table";
import { columnType } from "../registry.ts";
import { optionKey } from "../types/select.ts";

const invalid = (message: string) => new DocumentError("invalid_operation", message);
const tooMany = (what: string, limit: number) => new DocumentError("too_large", `${what}: at most ${limit}`, { limit });
const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

export function newSchema(): TableSchema {
	const column: TableColumn = { id: newId("col"), name: "Name", type: "text", options: {} };
	const view: TableView = { id: newId("viw"), name: "Table", type: "table", columns: [{ columnId: column.id }] };
	return { revision: 1, columns: [column], primaryColumnId: column.id, views: [view] };
}

function checkId(id: unknown): void {
	if (typeof id !== "string" || !TABLE_ID.test(id)) throw invalid("Malformed id");
}
function checkName(name: unknown): string {
	const text = typeof name === "string" ? name.trim() : "";
	if (text === "") throw invalid("A name is a text that is not empty");
	if (text.length > TABLE_LIMITS.nameChars) throw tooMany("Characters of a name", TABLE_LIMITS.nameChars);
	return text;
}

/** Options of an unknown type, and fields this build does not know, are kept. */
export function checkedOptions(type: string, options: unknown): TableColumn["options"] {
	if (!isObject(options)) throw invalid("The options of a column are an object");
	if (type === "select" || type === "multi_select") return { ...options, options: checkedSelectOptions(options.options) };
	if (type === "number") {
		const { format, decimals, unit, unitPosition } = options;
		if (format !== undefined && !["plain", "thousands", "percent"].includes(format as string)) throw invalid("The format of a number is plain, thousands, or percent");
		if (decimals !== undefined && !(Number.isInteger(decimals) && Number(decimals) >= 0 && Number(decimals) <= 10)) throw invalid("A number is shown with 0 to 10 decimals");
		if (unit !== undefined && (typeof unit !== "string" || unit.length > TABLE_LIMITS.nameChars)) throw invalid("A unit is a short text");
		if (unitPosition !== undefined && unitPosition !== "before" && unitPosition !== "after") throw invalid("A unit is before or after the number");
	}
	if (type === "date" && [options.time, options.end].some((flag) => flag !== undefined && typeof flag !== "boolean")) throw invalid("time and end are true or false");
	return options as TableColumn["options"];
}
function checkedSelectOptions(value: unknown): SelectOption[] {
	if (!Array.isArray(value)) throw invalid("A select column has a list of options");
	if (value.length > TABLE_LIMITS.optionsPerColumn) throw tooMany("Options of a column", TABLE_LIMITS.optionsPerColumn);
	const [ids, names] = [new Set<string>(), new Set<string>()];
	return value.map((option: unknown) => {
		if (!isObject(option) || typeof option.color !== "string") throw invalid("An option has an id, a name, and a color");
		checkId(option.id);
		const name = checkName(option.name);
		if (ids.has(option.id as string)) throw invalid("Two options have the same id");
		if (names.has(optionKey(name))) throw invalid(`There are two options ${JSON.stringify(name)}`);
		ids.add(option.id as string);
		names.add(optionKey(name));
		return { ...option, name } as SelectOption;
	});
}
export const optionsOf = (column: Pick<TableColumn, "type" | "options">): SelectOption[] =>
	column.type === "select" || column.type === "multi_select" ? (column.options as { options: SelectOption[] }).options : [];

export function newOptions(names: readonly string[], present: number): SelectOption[] {
	return names.map((name, i) => ({ id: newId("opt"), name, color: SELECT_COLORS[(present + i) % SELECT_COLORS.length]! }));
}

/** Throws when it is too deep or too long. What it means is checked when a query uses it. */
export function checkFilter(node: FilterNode | undefined): void {
	let conditions = 0;
	const visit = (n: FilterNode, depth: number) => {
		if (typeof n !== "object" || n === null) throw invalid("A filter is an object");
		if (!isFilterGroup(n)) {
			if (++conditions > TABLE_LIMITS.filterConditions) throw tooMany("Conditions of a filter", TABLE_LIMITS.filterConditions);
			return;
		}
		if (depth > TABLE_LIMITS.filterDepth) throw tooMany("Levels of a filter", TABLE_LIMITS.filterDepth);
		if (!Array.isArray(n.filters) || (n.op !== "and" && n.op !== "or")) throw invalid("A group of a filter has op and filters");
		for (const child of n.filters) visit(child, depth + 1);
	};
	if (node !== undefined) visit(node, 1);
}
export function checkSorts(sorts: unknown): void {
	if (sorts === undefined) return;
	if (!Array.isArray(sorts) || !sorts.every((sort) => isObject(sort) && typeof sort.columnId === "string")) throw invalid("Sorts are a list of columns with a direction");
	if (sorts.length > TABLE_LIMITS.sorts) throw tooMany("Sorts", TABLE_LIMITS.sorts);
}
function checkedView(view: TableView): TableView {
	checkId(view.id);
	if (typeof view.type !== "string" || view.type === "") throw invalid("A view has a type");
	if (!Array.isArray(view.columns) || !view.columns.every((c) => isObject(c) && typeof c.columnId === "string")) throw invalid("A view has a list of columns");
	if (view.columns.some((c) => c.summaries?.some((kind) => !SUMMARY_KINDS.includes(kind)))) throw invalid("Unknown kind of summary");
	checkFilter(view.filter);
	checkSorts(view.sorts);
	if (view.group !== undefined && !(isObject(view.group) && typeof view.group.columnId === "string")) throw invalid("A grouping names a column");
	return { ...view, name: checkName(view.name) };
}

/** `after: null` is the first place, undefined the last. */
function placed<T extends { id: string }>(list: readonly T[], items: readonly T[], after: string | null | undefined, what: string): T[] {
	const moving = new Set(items.map((item) => item.id));
	const others = list.filter((item) => !moving.has(item.id));
	if (after === undefined) return [...others, ...items];
	const at = after === null ? 0 : others.findIndex((item) => item.id === after) + 1;
	if (after !== null && at === 0) throw new DocumentError("address_not_found", `There is no ${what} ${after} to put it behind`);
	return [...others.slice(0, at), ...items, ...others.slice(at)];
}
/** Fields that are null in the patch go. */
function patched<T extends object>(value: T, patch: object): T {
	const next = Object.entries({ ...value, ...patch }).filter(([, field]) => field !== null && field !== undefined);
	return Object.fromEntries(next) as T;
}

export function columnOf(schema: TableSchema, id: string): TableColumn {
	const column = schema.columns.find((c) => c.id === id);
	if (!column) throw new DocumentError("address_not_found", `There is no column ${id}`);
	return column;
}
function viewOf(schema: TableSchema, id: string): TableView {
	const view = schema.views.find((v) => v.id === id);
	if (!view) throw new DocumentError("address_not_found", `There is no view ${id}`);
	return view;
}
export function withColumn(schema: TableSchema, column: TableColumn): TableSchema {
	return { ...schema, columns: schema.columns.map((c) => (c.id === column.id ? column : c)) };
}
export function withOptions(schema: TableSchema, column: TableColumn, options: SelectOption[]): TableSchema {
	return withColumn(schema, { ...column, options: { ...column.options, options: checkedSelectOptions(options) } } as TableColumn);
}

export type SchemaOp = Exclude<ColumnOp, { op: "column.convert" }> | OptionOp | ViewOp;
/** The revision stays: the caller counts it. Whether an id was used by a deleted column is not known here. */
export function applySchemaOp(schema: TableSchema, op: SchemaOp): TableSchema {
	switch (op.op) {
		case "column.add": {
			const { column } = op;
			if (!isObject(column)) throw invalid("A column is an object");
			checkId(column.id);
			if (schema.columns.some((c) => c.id === column.id)) throw invalid(`Column ${column.id} exists already`);
			if (typeof column.type !== "string" || column.type === "") throw invalid("A column has a type");
			if (schema.columns.length >= TABLE_LIMITS.columns) throw tooMany("Columns", TABLE_LIMITS.columns);
			const added = { ...(column as TableColumn), name: checkName(column.name), options: checkedOptions(column.type as string, column.options) } as TableColumn;
			return { ...schema, columns: placed(schema.columns, [added], op.after, "column") };
		}
		case "column.update": {
			const column = columnOf(schema, op.columnId);
			if (op.options && !isColumnType(column.type)) throw invalid(`Columns of type ${column.type} cannot be edited here`);
			if (op.options && "options" in op.options) throw invalid("Use option.add, option.update, option.move, and option.delete");
			const options = op.options ? checkedOptions(column.type, patched(column.options, op.options)) : column.options;
			return withColumn(schema, { ...column, ...(op.name !== undefined && { name: checkName(op.name) }), options } as TableColumn);
		}
		case "column.move":
			return { ...schema, columns: placed(schema.columns, [columnOf(schema, op.columnId)], op.after, "column") };
		case "column.delete":
			columnOf(schema, op.columnId);
			if (op.columnId === schema.primaryColumnId) throw invalid("The column that names the rows cannot be deleted; choose another one first");
			return { ...schema, columns: schema.columns.filter((c) => c.id !== op.columnId) };
		case "column.set_primary":
			return { ...schema, primaryColumnId: columnOf(schema, op.columnId).id };
		case "option.add":
		case "option.update":
		case "option.move":
		case "option.delete":
			return applyOptionOp(schema, op);
		case "view.add": {
			if (!isObject(op.view)) throw invalid("A view is an object");
			if (schema.views.some((v) => v.id === op.view.id)) throw invalid(`View ${op.view.id} exists already`);
			if (schema.views.length >= TABLE_LIMITS.views) throw tooMany("Views", TABLE_LIMITS.views);
			return { ...schema, views: placed(schema.views, [checkedView(op.view)], op.after, "view") };
		}
		case "view.update": {
			const view = viewOf(schema, op.viewId);
			const { id: _id, name: _name, type: _type, ...settings } = (op.settings ?? {}) as Partial<ViewSettings> & JsonObject;
			const next = checkedView({ ...patched(view, settings), ...(op.name !== undefined && { name: op.name }) });
			return { ...schema, views: schema.views.map((v) => (v.id === view.id ? next : v)) };
		}
		case "view.move":
			return { ...schema, views: placed(schema.views, [viewOf(schema, op.viewId)], op.after, "view") };
		case "view.delete":
			viewOf(schema, op.viewId);
			if (schema.views.length === 1) throw invalid("The last view cannot be deleted");
			return { ...schema, views: schema.views.filter((v) => v.id !== op.viewId) };
	}
}
function applyOptionOp(schema: TableSchema, op: OptionOp): TableSchema {
	const column = columnOf(schema, op.columnId);
	if (columnType(column.type).type !== "select" && column.type !== "multi_select") throw invalid("This column has no options");
	const options = optionsOf(column);
	if (op.op === "option.add") {
		if (!Array.isArray(op.options) || op.options.some((option) => options.some((o) => o.id === option.id))) throw invalid("An option with this id exists already");
		return withOptions(schema, column, placed(options, op.options, op.after, "option"));
	}
	const option = options.find((o) => o.id === op.optionId);
	if (!option) throw new DocumentError("address_not_found", `There is no option ${op.optionId}`);
	if (op.op === "option.move") return withOptions(schema, column, placed(options, [option], op.after, "option"));
	if (op.op === "option.update") {
		const next = { ...option, ...(op.name !== undefined && { name: op.name }), ...(op.color !== undefined && { color: op.color }) };
		return withOptions(schema, column, options.map((o) => (o.id === option.id ? next : o)));
	}
	if (op.replaceWith !== undefined && (op.replaceWith === option.id || !options.some((o) => o.id === op.replaceWith))) {
		throw new DocumentError("address_not_found", `There is no other option ${op.replaceWith}`);
	}
	return withOptions(schema, column, options.filter((o) => o.id !== option.id));
}

export const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);
/** JSON with sorted keys. */
export function canonical(value: unknown): string {
	return (
		JSON.stringify(value, (_key, v: JsonValue) => (isObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v)) ?? "undefined"
	);
}
