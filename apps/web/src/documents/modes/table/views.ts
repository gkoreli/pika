/** New columns and views, as operations. Pure, so that every menu that does the same thing sends the same edit. */
import { columnType } from "@pika/docs-table";
import { newId } from "@pika/documents";
import {
	COLUMN_TYPES,
	type ColumnId,
	type ColumnTarget,
	type ColumnType,
	type SelectOption,
	TABLE_LIMITS,
	type TableColumn,
	type TableOp,
	type TableSchema,
	type TableView,
	type ViewId,
	type ViewType,
} from "@pika/documents/table";
import { withMovedColumn, withViewColumn } from "./columns";
import { hasOptions, optionsOf } from "./options";

export const TYPE_NAMES: Record<ColumnType, string> = {
	text: "Text",
	number: "Number",
	select: "Select",
	multi_select: "Multi-select",
	date: "Date",
	checkbox: "Checkbox",
	link: "Link",
	file: "Files",
	created_time: "Created",
	created_by: "Created by",
	edited_time: "Last edited",
	edited_by: "Last edited by",
};
/** A type of a newer version is named as it is stored. */
export const typeName = (type: string): string => TYPE_NAMES[type as ColumnType] ?? type;
/** What a column can be turned into. */
export const TARGET_TYPES = COLUMN_TYPES.filter((type) => columnType(type).editable) as ColumnTarget["type"][];

export function freeName(base: string, taken: readonly { name: string }[]): string {
	const names = new Set(taken.map(({ name }) => name));
	let name = base;
	for (let n = 2; names.has(name); n += 1) name = `${base} ${n}`;
	return name;
}
const copyName = (name: string): string => `${name.slice(0, TABLE_LIMITS.nameChars - 10)} copy`;

/** The settings of a column that becomes this type. Options are kept between the two kinds of select. */
export function targetOf(type: ColumnTarget["type"], column?: TableColumn): ColumnTarget {
	if (!hasOptions({ type })) return { type, options: {} } as ColumnTarget;
	return { type, options: { options: column ? [...optionsOf(column)] : ([] as SelectOption[]) } } as ColumnTarget;
}
export const newColumn = (type: ColumnType, name: string): TableColumn =>
	({ id: newId("col"), name, type, options: hasOptions({ type }) ? { options: [] } : {} }) as TableColumn;

/** Beside a column in the table and in the view; at the end without one. */
export function addColumn(
	schema: TableSchema,
	view: TableView,
	column: TableColumn,
	beside?: { columnId: ColumnId; side: "left" | "right" },
): TableOp[] {
	if (!beside) return [{ op: "column.add", column }];
	const at = schema.columns.findIndex((item) => item.id === beside.columnId);
	const after = beside.side === "right" ? beside.columnId : (schema.columns[at - 1]?.id ?? null);
	const next = { ...schema, columns: [...schema.columns, column] };
	const shown = { ...view, columns: withViewColumn(next, view, column.id, { hidden: false }) };
	const place = shown.columns.findIndex((item) => item.columnId === beside.columnId);
	const before = beside.side === "left" ? beside.columnId : (shown.columns[place + 1]?.columnId ?? null);
	return [
		{ op: "column.add", column, after },
		{ op: "view.update", viewId: view.id, settings: { columns: withMovedColumn(next, shown, column.id, before) } },
	];
}

/** A board shows its cards by the first select column. */
export function newView(schema: TableSchema, type: ViewType): TableView {
	const by = schema.columns.find((column) => column.type === "select");
	return {
		id: newId("viw"),
		name: freeName(type === "board" ? "Board" : "Table", schema.views),
		type,
		columns: schema.columns.map(({ id }) => ({ columnId: id, ...(type === "board" && id !== schema.primaryColumnId && { hidden: true }) })),
		...(type === "board" && by && { group: { columnId: by.id, showEmptyGroups: true } }),
	};
}
export const duplicateView = (schema: TableSchema, view: TableView): TableOp => ({
	op: "view.add",
	view: { ...view, id: newId("viw"), name: freeName(copyName(view.name), schema.views) },
	after: view.id,
});

/** What a list item stands behind when it moves into the gap before `index`, counted before the move. Undefined: it stays. */
export function afterOf(ids: readonly string[], id: string, index: number): string | null | undefined {
	const from = ids.indexOf(id);
	if (from < 0 || index === from || index === from + 1) return undefined;
	return ids.filter((item, i) => item !== id && i < index).at(-1) ?? null;
}
export function moveView(schema: TableSchema, viewId: ViewId, index: number): TableOp[] {
	const after = afterOf(
		schema.views.map((view) => view.id),
		viewId,
		index,
	);
	return after === undefined ? [] : [{ op: "view.move", viewId, after }];
}
