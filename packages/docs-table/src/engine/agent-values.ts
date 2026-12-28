/** Names instead of ids: values, filters, and views as agents read and write them. */
import { type Author, DocumentError, type JsonValue } from "@pika/documents";
import {
	type AgentCell, type AgentFilter, type AgentTableDescription, type AgentViewSettings, authorKey, type CellValue, type ColumnRef, type FilterNode, isFilterGroup, resolveColumn,
	type SelectOption, type Sort, type TableColumn, type TableSchema, type TableView, type TextConventions,
} from "@pika/documents/table";
import { NOT_EDITABLE, type Parsed, refuse } from "../column-type.ts";
import { cellToText, columnType, parseCell, validateCell } from "../registry.ts";
import { optionKey, optionName, optionsNamed } from "../types/select.ts";
import { optionsOf, same } from "./schema.ts";

export function toAgent(column: TableColumn, value: CellValue): AgentCell {
	if (value === null) return null;
	switch (column.type) {
		case "multi_select":
			return (value as string[]).map((id) => optionName(optionsOf(column), id));
		case "select": case "date": case "link": case "created_time": case "edited_time": case "created_by": case "edited_by":
			return cellToText(column, value);
		default:
			return value;
	}
}
/** `conventions` tell how a text is read that could mean several things. */
export function fromAgent(column: TableColumn, cell: AgentCell, conventions?: TextConventions): Parsed<CellValue> {
	if (!columnType(column.type).editable) return NOT_EDITABLE;
	if (cell === null || cell === undefined) return { ok: true, value: null };
	const options = optionsOf(column);
	switch (column.type) {
		case "text":
		case "file":
			return validateCell(column, cell);
		case "select":
			if (options.some((option) => option.id === cell)) return { ok: true, value: cell };
			return typeof cell === "string" ? parseCell(column, cell) : refuse("invalid", "The value of a select is the name of an option");
		case "multi_select":
			if (typeof cell === "string") return parseCell(column, cell);
			if (!Array.isArray(cell) || !cell.every((name) => typeof name === "string")) return refuse("invalid", "The value of a multi select is a list of names of options");
			return optionsNamed(cell.map((name) => options.find((option) => option.id === name)?.name ?? name), { options });
		default:
			return typeof cell === "string" ? parseCell(column, cell, conventions) : validateCell(column, cell);
	}
}
/** Whether the agent knows the present value. Every way to write it counts. */
export function isExpected(column: TableColumn, value: CellValue, expected: AgentCell): boolean {
	if (same(toAgent(column, value), expected) || (value === null && (expected === "" || expected === false))) return true;
	const read = fromAgent(column, expected);
	return read.ok && same(read.value, value);
}

/** The key of each column in `cells`: its name, or its id where the name is not unique. */
export function keysOfColumns(columns: readonly TableColumn[]): Map<string, string> {
	const names = new Map<string, number>();
	for (const { name } of columns) names.set(name, (names.get(name) ?? 0) + 1);
	return new Map(columns.map(({ id, name }) => [id, names.get(name) === 1 ? name : id]));
}
export function resolveView(schema: TableSchema, ref: string): TableView {
	const byId = schema.views.find((view) => view.id === ref);
	const byName = byId ? [byId] : schema.views.filter((view) => view.name === ref.trim());
	if (byName.length === 1) return byName[0]!;
	if (byName.length > 1) throw new DocumentError("ambiguous", `${byName.length} views are named ${JSON.stringify(ref)}; use an id`, { candidates: byName.map((view) => view.id) });
	throw new DocumentError("address_not_found", `There is no view ${JSON.stringify(ref)}`, { views: schema.views.map(({ id, name }) => ({ id, name })) });
}
export function resolveOption(column: TableColumn, ref: string): SelectOption {
	const options = optionsOf(column);
	const found = options.find((option) => option.id === ref) ?? options.find((option) => optionKey(option.name) === optionKey(ref));
	if (!found) throw new DocumentError("address_not_found", `Column ${JSON.stringify(column.name)} has no option ${JSON.stringify(ref)}`, { options: options.slice(0, 100).map((option) => option.name) });
	return found;
}

export function toFilter(schema: TableSchema, authors: readonly Author[], filter: AgentFilter): FilterNode {
	if (typeof filter !== "object" || filter === null) throw new DocumentError("invalid_request", "A filter is an object");
	if ("filters" in filter) {
		if (!Array.isArray(filter.filters)) throw new DocumentError("invalid_request", "A group of a filter has op and filters");
		return { op: filter.op, filters: filter.filters.map((child) => toFilter(schema, authors, child)) };
	}
	const column = resolveColumn(schema.columns, filter.column);
	let { value } = filter;
	if (value !== undefined && value !== null && ["any_of", "none_of", "all_of"].includes(filter.op)) {
		const names = Array.isArray(value) ? value : [value];
		if (column.type.endsWith("_by")) {
			value = names.flatMap((name) => {
				const found = authors.filter((author) => authorKey(author) === name || (author.kind === "owner" ? "Owner" : author.agent.name) === name);
				if (found.length === 0) throw new DocumentError("invalid_request", `Nobody is named ${JSON.stringify(name)}`);
				return found.map(authorKey);
			});
		} else value = names.map((name) => resolveOption(column, String(name)).id);
	}
	return { columnId: column.id, type: column.type, op: filter.op, ...(value !== undefined && { value }) } as FilterNode;
}
export function fromFilter(schema: TableSchema, authors: readonly Author[], node: FilterNode): AgentFilter {
	if (isFilterGroup(node)) return { op: node.op, filters: node.filters.map((child) => fromFilter(schema, authors, child)) };
	const column = schema.columns.find((c) => c.id === node.columnId);
	let value = node.value as JsonValue | undefined;
	if (column && Array.isArray(value) && column.type === node.type) {
		value = value.map((id) => {
			if (!column.type.endsWith("_by")) return optionName(optionsOf(column), String(id));
			const author = authors.find((a) => authorKey(a) === id);
			return author ? (author.kind === "owner" ? "Owner" : author.agent.name) : id;
		});
	}
	return { column: columnKey(schema, node.columnId), op: node.op, ...(value !== undefined && value !== null && { value }) };
}
const columnKey = (schema: TableSchema, id: string) => keysOfColumns(schema.columns).get(id) ?? id;

export function toSorts(schema: TableSchema, sorts: readonly { column: ColumnRef; direction?: "asc" | "desc" }[]): Sort[] {
	return sorts.map(({ column, direction = "asc" }) => ({ columnId: resolveColumn(schema.columns, column).id, direction }));
}
export function describeView(schema: TableSchema, authors: readonly Author[], view: TableView, rows: number): AgentTableDescription["views"][number] {
	return {
		id: view.id, name: view.name, type: view.type, rows,
		...(view.filter && { filter: fromFilter(schema, authors, view.filter) }),
		...(view.group && { group: columnKey(schema, view.group.columnId) }),
		...(view.sorts && view.sorts.length > 0 && { sorts: view.sorts.map(({ columnId, direction }) => ({ column: columnKey(schema, columnId), direction })) }),
	};
}
/** Settings the agent does not name stay, as widths do. */
export function toViewSettings(schema: TableSchema, authors: readonly Author[], settings: AgentViewSettings, present: TableView | undefined): Partial<Record<keyof TableView, unknown>> {
	const { filter, sorts, group, columns } = settings;
	const shown = columns?.map((ref) => resolveColumn(schema.columns, ref).id);
	const old = new Map((present?.columns ?? []).map((column) => [column.columnId, column]));
	return {
		...(filter !== undefined && { filter: filter && toFilter(schema, authors, filter) }),
		...(sorts !== undefined && { sorts: sorts && toSorts(schema, sorts) }),
		...(group !== undefined && { group: group === null ? null : { ...present?.group, columnId: resolveColumn(schema.columns, group).id } }),
		...(shown && {
			columns: [...shown, ...schema.columns.map((column) => column.id).filter((id) => !shown.includes(id))].map((columnId, i) => {
				const { hidden: _hidden, ...column } = old.get(columnId) ?? { columnId };
				return i < shown.length ? column : { ...column, hidden: true };
			}),
		}),
	};
}
