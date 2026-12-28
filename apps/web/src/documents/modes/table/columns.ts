/** The columns as a view shows them: which, in which order, how wide. Everything here gives new settings for `view.update`. */
import { columnType } from "@pika/docs-table";
import type { ColumnId, SummaryKind, TableColumn, TableSchema, TableView, ViewColumn } from "@pika/documents/table";

export type ShownColumn = TableColumn & { readonly width: number; readonly summaries: readonly SummaryKind[] };

const WIDTHS: Record<string, number> = { text: 220, number: 120, date: 140, checkbox: 90, created_time: 150, edited_time: 150 };
const DEFAULT_WIDTH = 170;

/** False for automatic columns and for those of a newer version. Files are not text, so they have no editor here. */
export const isEditable = (column: Pick<TableColumn, "type">): boolean => columnType(column.type).editable;
export const takesText = (column: Pick<TableColumn, "type">): boolean =>
	isEditable(column) && column.type !== "checkbox" && column.type !== "file";

/** Every column of the table once, in the order of the view. One that the view does not list comes last, hidden on a board. */
export function viewColumns(schema: TableSchema, view: TableView): ViewColumn[] {
	const listed = view.columns.filter(
		({ columnId }, i) =>
			schema.columns.some((column) => column.id === columnId) && view.columns.findIndex((c) => c.columnId === columnId) === i,
	);
	const rest = schema.columns.filter((column) => !listed.some(({ columnId }) => columnId === column.id));
	return [...listed, ...rest.map(({ id }): ViewColumn => ({ columnId: id, ...(view.type === "board" && { hidden: true }) }))];
}

export function shownColumns(schema: TableSchema, view: TableView): ShownColumn[] {
	return viewColumns(schema, view).flatMap(({ columnId, hidden, width, summaries = [] }) => {
		const column = schema.columns.find((item) => item.id === columnId)!;
		return hidden ? [] : [{ ...column, width: width ?? WIDTHS[column.type] ?? DEFAULT_WIDTH, summaries } as ShownColumn];
	});
}

export function withViewColumn(
	schema: TableSchema,
	view: TableView,
	columnId: ColumnId,
	patch: Partial<Omit<ViewColumn, "columnId">>,
): ViewColumn[] {
	return viewColumns(schema, view).map((column) => (column.columnId === columnId ? { ...column, ...patch } : column));
}

/** `before: null` is the last place. */
export function withMovedColumn(schema: TableSchema, view: TableView, columnId: ColumnId, before: ColumnId | null): ViewColumn[] {
	const all = viewColumns(schema, view);
	const moved = all.find((column) => column.columnId === columnId);
	if (!moved || before === columnId) return all;
	const rest = all.filter((column) => column !== moved);
	const at = before === null ? rest.length : rest.findIndex((column) => column.columnId === before);
	return [...rest.slice(0, at), moved, ...rest.slice(at)];
}
