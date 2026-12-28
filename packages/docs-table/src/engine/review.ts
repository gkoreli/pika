/** Freeze the effects of the script, including ids allocated in the
 * transaction. Never run code or evaluate a filter again on Accept. */
import { DocumentError, type PlaceDelta } from "@pika/documents";
import { TABLE_LIMITS, type TableColumn, type TablePlace, type TableSchema, tableAnchor } from "@pika/documents/table";
import { cellToText, validateCell } from "../registry.ts";
import { compareTable, inspectTable, type TableOpSnapshot as Op, type RowImage, type TableImage, tableKey } from "../review.ts";
import type { PageChange, RowPages } from "./agents.ts";
import type { Change, NewRow, Touched } from "./change.ts";
import { optionsOf } from "./schema.ts";
import { chunks, type SqlParam } from "./sql.ts";
import type { Store } from "./store.ts";
import { AUTOMATIC, decode } from "./values.ts";

interface Scope {
	ids: number[];
	fields?: Set<string>;
	pages?: Set<string>;
}
interface Raw {
	id: number;
	rid: string;
	ord: string;
	page: number | null;
	[key: `c${number}`]: SqlParam;
}
function image(store: Store, pages: RowPages | undefined, scope: Scope): TableImage {
	const { schema } = store;
	const columns = store.columns.filter(({ column: c }) => !AUTOMATIC[c.type] && (!scope.fields || scope.fields.has(c.id)));
	const rows = new Map<string, RowImage>();
	const sql =
		"SELECT id,rid,ord,page" +
		columns.map(({ n }) => ",c" + n).join("") +
		" FROM tbl_rows WHERE gone IS NULL AND id IN (SELECT value FROM json_each(?)) ORDER BY ord,id";
	let size = 0;
	for (const ids of chunks(scope.ids, 128)) {
		for (const row of store.db.all<Raw>(sql, JSON.stringify(ids))) {
			const cells: RowImage["cells"] = {};
			for (const { column, n } of columns) {
				const v = row[`c${n}`];
				if (v != null) {
					cells[column.id] = v;
					size += typeof v === "string" ? v.length + 16 : 24;
				}
			}
			const page = (scope.pages ? scope.pages.has(row.rid) : row.page) ? pages?.snapshot?.(row.rid) : undefined;
			size += page?.length ?? 0;
			if (size > TABLE_LIMITS.editBytes) throw new DocumentError("too_large", "The table proposal is too large. Choose fewer rows.");
			rows.set(row.rid, { ord: row.ord, cells, ...(page && { page }) });
		}
	}
	return { schema, rows };
}

function display(column: TableColumn | undefined, value: SqlParam) {
	return column ? cellToText(column, decode(column.type, value)) : String(value ?? "");
}
function describe(before: TableImage, after: TableImage, ops: Op[]): PlaceDelta[] {
	const old = new Map(before.schema.columns.map((c) => [c.id, c])),
		next = new Map(after.schema.columns.map((c) => [c.id, c]));
	const primary = after.schema.primaryColumnId;
	const words = (text: string) => (text.length > 250 ? { text: text.slice(0, 250), cut: true as const } : { text });
	return ops.map((op) => {
		let label: string, place: TablePlace | undefined, a: string | undefined, b: string | undefined;
		const rowName = (row: RowImage | undefined, columns = next) => display(columns.get(primary), row?.cells[primary] ?? null);
		const rowDetails = (row: RowImage, columns: Map<string, TableColumn>) =>
			Object.entries(row.cells)
				.map(([id, v]) => columns.get(id)?.name + " · " + display(columns.get(id), v))
				.join(", ");
		const name = "row" in op ? rowName(before.rows.get(op.row), old) || rowName(after.rows.get(op.row)) || "Row " + op.row.slice(-6) : "";
		switch (op.op) {
			case "cell":
				label = next.get(op.column)!.name + " · " + name;
				place = { kind: "cell", columnId: op.column, rowId: op.row };
				a = display(old.get(op.column), op.before);
				b = display(next.get(op.column), op.after);
				break;
			case "row":
				label = name;
				place = { kind: "row", rowId: op.row };
				if (op.before) a = rowDetails(op.before, old);
				if (op.after) b = rowDetails(op.after, next);
				break;
			case "column":
				label = "Column · " + (op.after ?? op.before)!.name;
				place = { kind: "column", columnId: op.column };
				a = op.before && op.before.name + " · " + op.before.type;
				b = op.after && op.after.name + " · " + op.after.type;
				break;
			case "view":
				label = "View · " + (op.after ?? op.before)!.name;
				a = op.before?.name;
				b = op.after?.name;
				break;
			case "page":
				label = name + " · Page";
				place = { kind: "row", rowId: op.row };
				break;
		}
		label = label.slice(0, 200);
		return {
			key: tableKey(op),
			kind: op.before === undefined ? "inserted" : op.after === undefined ? "deleted" : "replaced",
			label,
			payload: op,
			...(op.op === "row" && { detail: (b ?? a ?? "").slice(0, 250) }),
			...(place && { anchor: tableAnchor(place, { label, quote: (b ?? a ?? "").slice(0, 250) }) }),
			...(a !== undefined && { before: words(a) }),
			...(b !== undefined && { after: words(b) }),
		};
	});
}

/** This runs just before rollback. The returned closure reads the other
 * side after rollback, still inside the authority's outer transaction. */
export function capture(store: Store, pages: RowPages | undefined, touched: Touched, initial: TableSchema) {
	const fields = new Set([store.schema.primaryColumnId, ...store.columns.filter((c) => touched.columns.has(c.n)).map((c) => c.column.id)]);
	const scope: Scope = {
		ids: [...touched.rows],
		...(touched.order.size === 0 && { fields }),
		...(!touched.order.size && { pages: pages?.pageChanges?.() ?? new Set<string>() }),
	};
	const after = image(store, pages, scope);
	// An edited page that became empty still carries the deletion in its
	// Yjs state. Keep that update just like one which inserted words.
	for (const id of pages?.pageChanges?.() ?? []) {
		const row = after.rows.get(id);
		if (row && !row.page && pages?.snapshot) row.page = pages.snapshot(id);
	}
	// A conversion or option removal must not leave cells encoded for the old definition.
	// Store the whole converted field with its schema, including values outside the touched rows.
	const converted = new Map<string, [string, SqlParam][]>();
	for (const col of initial.columns) {
		const next = store.columnById(col.id)?.column;
		if (!next || col.type !== next.type || optionsOf(col).some((old) => !optionsOf(next).some((x) => x.id === old.id)))
			converted.set(col.id, columnValues(store, col.id));
	}
	return () => {
		const before = image(store, pages, scope);
		const ops = compareTable(before, after).filter((op) => op.op !== "cell" || !converted.has(op.column));
		for (const op of ops)
			if (op.op === "column" && converted.has(op.column)) {
				op.was = columnValues(store, op.column);
				if (op.after) op.converted = converted.get(op.column)!.filter(([id]) => !after.rows.has(id) || before.rows.has(id));
			}
		return describe(before, after, ops);
	};
}

function columnValues(store: Store, id: string): [string, SqlParam][] {
	const n = store.columnById(id)?.n;
	if (!n || AUTOMATIC[store.columnById(id)!.column.type]) return [];
	const total = store.db.first<{ bytes: number }>(`SELECT sum(length(CAST(c${n} AS BLOB))) AS bytes FROM tbl_rows WHERE gone IS NULL`);
	if (total && total.bytes > TABLE_LIMITS.editBytes) throw new DocumentError("too_large", "The proposed column change is too large.");
	return store.db
		.all<{ rid: string; v: SqlParam }>(`SELECT rid,c${n} AS v FROM tbl_rows WHERE gone IS NULL AND c${n} IS NOT NULL ORDER BY id`)
		.map((r) => [r.rid, r.v]);
}
export function checkOperations(store: Store, pages: RowPages | undefined, ops: Op[]) {
	const found = store.find(ops.flatMap((o) => ("row" in o ? [o.row] : [])));
	const whole = ops.some((o) => o.op === "row" && o.before);
	const live = image(store, pages, {
		ids: [...found.values()].map((v) => v.id),
		...(!whole && {
			fields: new Set(ops.flatMap((o) => (o.op === "cell" ? [o.column] : []))),
			pages: new Set(ops.flatMap((o) => (o.op === "page" ? [o.row] : []))),
		}),
	});
	const conflicts = new Map<string, string>();
	for (const o of ops) {
		const key = tableKey(o);
		if (o.op === "row" && !o.before && found.has(o.row)) conflicts.set(key, "That row id was already used.");
		if (o.op === "column" && !o.before && store.db.first("SELECT 1 FROM tbl_columns WHERE id = ?", o.column))
			conflicts.set(key, "That column id was already used.");
		if (o.op === "column" && o.was && JSON.stringify(o.was) !== JSON.stringify(columnValues(store, o.column)))
			conflicts.set(key, "The values in this column changed.");
		if (o.op === "column" && !o.after && o.column === live.schema.primaryColumnId) conflicts.set(key, "This is now the title column.");
	}
	const active = ops.filter((o) => !conflicts.has(tableKey(o)));
	for (const [key, why] of inspectTable(live, active)) conflicts.set(key, why);
	const projected = new Map(live.schema.columns.map((c) => [c.id, c]));
	for (const op of active)
		if (op.op === "column" && !conflicts.has(tableKey(op))) {
			if (op.after) projected.set(op.column, op.after);
			else projected.delete(op.column);
		}
	// New option ids can only be accepted along with (or after) their column change.
	for (const op of active) {
		if (conflicts.has(tableKey(op))) continue;
		const cells: [string, SqlParam][] =
			op.op === "cell" ? [[op.column, op.after]] : op.op === "row" && op.after ? Object.entries(op.after.cells) : [];
		for (const [col, value] of cells) {
			const column = projected.get(col);
			if (!column || !validateCell(column, decode(column.type, value)).ok) {
				conflicts.set(tableKey(op), "Accept the column and its options first.");
				break;
			}
		}
	}
	// A script can fit when proposed and exceed a limit only because
	// somebody has since inserted another row, column or view.
	const good = ops.filter((o) => !conflicts.has(tableKey(o)));
	let free = TABLE_LIMITS.rows - store.rowCount + good.filter((o) => o.op === "row" && !o.after).length;
	for (const op of good) {
		if (op.op === "row" && op.after && free-- <= 0) conflicts.set(tableKey(op), "The table is now full.");
	}
	return conflicts;
}

function ordered<T extends { id: string }>(all: T[], changes: { before?: T; after?: T; position: number; oldPosition: number }[]) {
	const out = all.slice();
	for (const change of changes.sort((a, b) => a.position - b.position)) {
		const index = out.findIndex((c) => c.id === (change.after ?? change.before)!.id);
		if (index >= 0) out.splice(index, 1);
		if (change.after) out.splice(change.position === change.oldPosition && index >= 0 ? index : change.position, 0, change.after);
	}
	return out;
}
export function applyOperations(store: Store, pages: RowPages | undefined, change: Change, ops: Op[], by: Pick<PageChange, "changeId" | "author">) {
	const columns = ops.filter((o) => o.op === "column"),
		views = ops.filter((o) => o.op === "view");
	if (columns.length || views.length) {
		const current = store.schema;
		const schema = { ...current, columns: ordered(current.columns, columns), views: ordered(current.views, views) };
		if (!schema.views.length || schema.views.length > TABLE_LIMITS.views || schema.columns.length > TABLE_LIMITS.columns)
			throw new DocumentError("conflict", "Those changes no longer fit this table.");
		const converts = columns.filter((c) => c.converted);
		const allocate = columns.filter((c) => c.converted || !c.before);
		const physical = store.freshNumbers(allocate.length);
		change.setSchema(schema, Object.fromEntries(allocate.map((c, i) => [c.column, physical[i]!])));
		for (const c of converts) {
			const converted = c.converted!;
			const ids = store.find(converted.map(([id]) => id));
			change.fillColumn(
				store.columnById(c.column)!.n,
				converted.map(([id]) => ids.get(id)!.id),
				converted.map(([, v]) => v),
			);
		}
	}
	const inserted: NewRow[] = [];
	const updates = new Map<number, { ids: number[]; values: SqlParam[] }>();
	const deletes: number[] = [];
	const found = store.find(ops.flatMap((o) => ("row" in o ? [o.row] : [])));
	const writes = new Map<string, string>();
	for (const op of ops) {
		if (op.op === "row") {
			if (op.after) {
				const cells = new Map(Object.entries(op.after.cells).map(([k, v]) => [store.columnById(k)!.n, v]));
				inserted.push({ rowId: op.row, ord: op.after.ord, cells });
				if (op.after.page) writes.set(op.row, op.after.page);
			} else deletes.push(found.get(op.row)!.id);
		} else if (op.op === "page") writes.set(op.row, op.after);
		else if (op.op === "cell") {
			const n = store.columnById(op.column)!.n;
			const group = updates.get(n) ?? { ids: [], values: [] };
			group.ids.push(found.get(op.row)!.id);
			group.values.push(op.after);
			updates.set(n, group);
		}
	}
	if (deletes.length) change.deleteRows(deletes);
	if (inserted.length) change.insertRows(inserted);
	for (const [n, { ids, values }] of updates) change.setCells([n], ids, { each: [values] });
	if (writes.size) {
		if (!pages?.applySnapshot) throw new DocumentError("invalid_operation", "Row pages are unavailable.");
		const ids = store.find([...writes.keys()]);
		for (const [id, after] of writes) change.setPage(ids.get(id)!.id, pages.applySnapshot(id, after, by));
	}
}
