/** Own changes of columns, options, and views, shown before the server confirms them. Applying one twice changes nothing more. */

import type { SelectOption, TableColumn, TableOp, TableSchema, TableView } from "./table.ts";
import type { JsonObject } from "./types.ts";

/** Puts `item` behind the one with the id `after`; null is the first place, undefined or an unknown id the last. */
function place<T extends { id: string }>(list: readonly T[], item: T, after: string | null | undefined): T[] {
	const others = list.filter((other) => other.id !== item.id);
	const at = after === null ? 0 : others.findIndex((other) => other.id === after) + 1 || others.length;
	return [...others.slice(0, at), item, ...others.slice(at)];
}
function patched<T extends object>(value: T, patch: object): T {
	const next = { ...value, ...patch } as Record<string, unknown>;
	for (const key of Object.keys(next)) if (next[key] === null) delete next[key];
	return next as T;
}
const optionsOf = (column: TableColumn): SelectOption[] => (column.options as { options?: SelectOption[] }).options ?? [];

function withColumn(schema: TableSchema, id: string, change: (column: TableColumn) => TableColumn): TableSchema {
	return { ...schema, columns: schema.columns.map((column) => (column.id === id ? change(column) : column)) };
}
function withOptions(schema: TableSchema, id: string, change: (options: SelectOption[]) => SelectOption[]): TableSchema {
	return withColumn(
		schema,
		id,
		(column) => ({ ...column, options: { ...(column.options as JsonObject), options: change(optionsOf(column)) } }) as TableColumn,
	);
}
function withView(schema: TableSchema, id: string, change: (view: TableView) => TableView): TableSchema {
	return { ...schema, views: schema.views.map((view) => (view.id === id ? change(view) : view)) };
}

/** `column.convert` is left to the server, which alone can convert the cells. */
export function applySchemaOp(schema: TableSchema, op: TableOp): TableSchema {
	switch (op.op) {
		case "column.add":
			if (schema.columns.some((column) => column.id === op.column.id)) return schema;
			return { ...schema, columns: place(schema.columns, op.column, op.after) };
		case "column.update":
			return withColumn(
				schema,
				op.columnId,
				(column) =>
					({
						...column,
						...(op.name !== undefined && { name: op.name }),
						...(op.options && { options: patched(column.options, op.options) }),
					}) as TableColumn,
			);
		case "column.move": {
			const column = schema.columns.find((c) => c.id === op.columnId);
			return column ? { ...schema, columns: place(schema.columns, column, op.after) } : schema;
		}
		case "column.delete":
			return { ...schema, columns: schema.columns.filter((column) => column.id !== op.columnId) };
		case "column.set_primary":
			return { ...schema, primaryColumnId: op.columnId };
		case "option.add":
			return withOptions(schema, op.columnId, (options) => {
				const added = op.options.filter((option) => !options.some((o) => o.id === option.id));
				const at = op.after === null ? 0 : options.findIndex((o) => o.id === op.after) + 1 || options.length;
				return [...options.slice(0, at), ...added, ...options.slice(at)];
			});
		case "option.update":
			return withOptions(schema, op.columnId, (options) =>
				options.map((o) =>
					o.id === op.optionId
						? { ...o, ...(op.name !== undefined && { name: op.name }), ...(op.color !== undefined && { color: op.color }) }
						: o,
				),
			);
		case "option.move":
			return withOptions(schema, op.columnId, (options) => {
				const option = options.find((o) => o.id === op.optionId);
				return option ? place(options, option, op.after) : options;
			});
		case "option.delete":
			return withOptions(schema, op.columnId, (options) => options.filter((o) => o.id !== op.optionId));
		case "view.add":
			return schema.views.some((view) => view.id === op.view.id) ? schema : { ...schema, views: place(schema.views, op.view, op.after) };
		case "view.update":
			return withView(schema, op.viewId, (view) => ({
				...patched(view, op.settings ?? {}),
				...(op.name !== undefined && { name: op.name }),
			}));
		case "view.move": {
			const view = schema.views.find((v) => v.id === op.viewId);
			return view ? { ...schema, views: place(schema.views, view, op.after) } : schema;
		}
		case "view.delete":
			return { ...schema, views: schema.views.filter((view) => view.id !== op.viewId) };
		default:
			return schema;
	}
}
