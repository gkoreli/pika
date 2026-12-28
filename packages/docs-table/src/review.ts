/** Stable public ids only. A SQL row or column number from a rolled-back
 * transaction can belong to somebody else by the time the owner decides. */
import { TABLE_LIMITS, type TableColumn, type TableSchema, type TableView } from "@pika/documents/table";
import type { SqlParam } from "./engine/sql.ts";

export interface RowImage {
	ord: string;
	cells: Record<string, SqlParam>;
	page?: string;
}
export interface TableImage {
	schema: TableSchema;
	rows: Map<string, RowImage>;
}
export type TableOpSnapshot =
	| { op: "cell"; row: string; column: string; type: string; before: SqlParam; after: SqlParam }
	| { op: "row"; row: string; types?: Record<string, string>; before?: RowImage; after?: RowImage }
	| { op: "page"; row: string; before: string; after: string }
	| {
			op: "column";
			column: string;
			before?: TableColumn;
			after?: TableColumn;
			position: number;
			oldPosition: number;
			was?: [string, SqlParam][];
			converted?: [string, SqlParam][];
	  }
	| { op: "view"; view: string; before?: TableView; after?: TableView; position: number; oldPosition: number };
export const tableKey = (op: TableOpSnapshot) =>
	op.op === "view"
		? "view:" + op.view
		: op.op === "column"
			? "column:" + op.column
			: op.op + ":" + op.row + (op.op === "cell" ? ":" + op.column : "");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const matching = (a: RowImage, b: RowImage) =>
	a.page === b.page &&
	[...new Set([...Object.keys(a.cells), ...Object.keys(b.cells)])].every((id) => (a.cells[id] ?? null) === (b.cells[id] ?? null));

export function compareTable(before: TableImage, after: TableImage): TableOpSnapshot[] {
	const result: TableOpSnapshot[] = [];
	const types = new Map(after.schema.columns.map((c) => [c.id, c.type]));
	for (const key of ["columns", "views"] as const) {
		const a = before.schema[key],
			b = after.schema[key];
		const common = new Set(a.map((c) => c.id).filter((id) => b.some((c) => c.id === id)));
		const previous = a.filter((c) => common.has(c.id)),
			next = b.filter((c) => common.has(c.id));
		for (const id of new Set([...a, ...b].map((c) => c.id))) {
			const oldPosition = a.findIndex((c) => c.id === id),
				position = b.findIndex((c) => c.id === id);
			const old = a[oldPosition],
				current = b[position];
			if (same(old, current) && previous.findIndex((c) => c.id === id) === next.findIndex((c) => c.id === id)) continue;
			const change = { ...(old && { before: old }), ...(current && { after: current }), position, oldPosition };
			result.push((key === "columns" ? { ...change, op: "column", column: id } : { ...change, op: "view", view: id }) as TableOpSnapshot);
		}
	}
	for (const row of new Set([...before.rows.keys(), ...after.rows.keys()])) {
		const a = before.rows.get(row),
			b = after.rows.get(row);
		if (!a || !b) {
			result.push({
				op: "row",
				row,
				...(a && { before: a }),
				...(b && { after: b, types: Object.fromEntries(Object.keys(b.cells).map((id) => [id, types.get(id)!])) }),
			});
			continue;
		}
		for (const column of new Set([...Object.keys(a.cells), ...Object.keys(b.cells)])) {
			const old = a.cells[column] ?? null,
				value = b.cells[column] ?? null;
			const type = types.get(column);
			if (type && old !== value) result.push({ op: "cell", row, column, type, before: old, after: value });
		}
		if (a.page !== b.page) result.push({ op: "page", row, before: a.page ?? "", after: b.page ?? "" });
	}
	return result;
}

/** Conflicts are local, including when several choices affect one row.
 * Never rerun a predicate against rows added since the dry run. */
export function inspectTable(live: TableImage, ops: readonly TableOpSnapshot[]) {
	const stale = new Map<string, string>();
	const columns = new Map(live.schema.columns.map((c) => [c.id, c]));
	for (const op of ops) {
		if (op.op !== "column" && op.op !== "view") continue;
		const current = op.op === "column" ? columns.get(op.column) : live.schema.views.find((c) => c.id === op.view);
		if (!same(current, op.before)) stale.set(tableKey(op), "The column or view changed.");
		else if (op.op === "column") {
			if (op.after) columns.set(op.column, op.after);
			else columns.delete(op.column);
		}
	}
	// Count only deletions that still fit. A new column that no longer fits
	// must also block its dependent cells, without blocking unrelated rows.
	let excess = columns.size - TABLE_LIMITS.columns;
	if (excess > 0)
		for (const op of [...ops].reverse()) {
			if (op.op !== "column" || op.before || stale.has(tableKey(op))) continue;
			columns.delete(op.column);
			stale.set(tableKey(op), "The table has no room for another column.");
			if (--excess === 0) break;
		}
	for (const op of ops) {
		const id = tableKey(op);
		if (op.op === "view") {
			if (op.after?.columns.some((c) => !columns.has(c.columnId) && !op.before?.columns.some((old) => old.columnId === c.columnId)))
				stale.set(id, "Accept the columns this view needs first.");
			continue;
		}
		if (op.op === "column") continue;
		const row = live.rows.get(op.row);
		if (op.op === "row" && !op.before) {
			if (row) stale.set(id, "The row already exists.");
			else if (Object.keys(op.after!.cells).some((col) => !columns.has(col) || (op.types && columns.get(col)?.type !== op.types[col])))
				stale.set(id, "Accept the columns this row needs first.");
		} else if (!row) stale.set(id, "The row was deleted.");
		else if (op.op === "row" && !matching(row, op.before!)) stale.set(id, "The row changed.");
		else if (op.op === "page" && (row.page ?? "") !== op.before) stale.set(id, "The row page changed.");
		else if (op.op === "cell") {
			if (columns.get(op.column)?.type !== op.type) stale.set(id, "The column is missing or its type changed.");
			else if ((row.cells[op.column] ?? null) !== op.before) stale.set(id, "The cell changed.");
		}
	}
	const views = ops.filter((op) => op.op === "view" && !stale.has(tableKey(op)));
	let count = live.schema.views.length;
	for (const op of views) count += Number(!op.before) - Number(!op.after);
	for (const op of views.reverse()) {
		if (count > TABLE_LIMITS.views && !op.before) {
			stale.set(tableKey(op), "The table has no room for another view.");
			count--;
		} else if (count < 1 && !op.after) {
			stale.set(tableKey(op), "Keep at least one view.");
			count++;
		}
	}
	return stale;
}
