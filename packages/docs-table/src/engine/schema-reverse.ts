/** Taking back one change of the schema while later changes stay: field by field, and item by item in lists. */
import type { SelectOption, TableColumn, TableSchema, TableView } from "@pika/documents/table";
import { same } from "./schema.ts";

/** What could not be taken back, because it was changed since. */
export interface SchemaConflict {
	columnId?: string;
	message: string;
	/** What it is about: several can be about the same column, option, or view. */
	thing: string;
}
type Fields = Record<string, unknown>;
type Item = { id: string };

/** Fields that `before` → `after` changed go back, where `now` still has them as in `after`. */
function fieldsBack<T extends object>(before: T, after: T, now: T, skip: readonly string[], conflict: (field: string) => void): T {
	const [b, a, next] = [before as Fields, after as Fields, { ...now } as Fields];
	for (const field of new Set([...Object.keys(b), ...Object.keys(a)])) {
		if (skip.includes(field) || same(b[field], a[field])) continue;
		if (!same(next[field], a[field])) conflict(field);
		else if (field in b) next[field] = b[field];
		else delete next[field];
	}
	return next as T;
}

function listBack<T extends Item>(
	lists: { before: readonly T[]; after: readonly T[]; now: readonly T[] },
	item: (before: T, after: T, now: T) => T,
	/** Whether an item that the change added may go. */
	removable: (now: T, after: T) => boolean,
	/** The change altered an item that is gone now. */
	missing: (after: T) => void,
): T[] {
	const { before, after, now } = lists;
	const [old, made] = [new Map(before.map((i) => [i.id, i])), new Map(after.map((i) => [i.id, i]))];
	let next = now.flatMap((current) => {
		const [b, a] = [old.get(current.id), made.get(current.id)];
		if (a && !b) return removable(current, a) ? [] : [current];
		return a && b ? [item(b, a, current)] : [current];
	});
	for (const a of after) if (old.has(a.id) && !same(old.get(a.id), a) && !now.some((i) => i.id === a.id)) missing(a);
	// In one order before and in another after: the old order comes back if nobody changed the new one.
	const common = (list: readonly Item[]) => list.map((i) => i.id).filter((id) => old.has(id) && made.has(id));
	if (!same(common(before), common(after)) && same(common(next), common(after))) {
		const order = common(before).filter((id) => next.some((i) => i.id === id));
		const byId = new Map(next.map((i) => [i.id, i]));
		next = next.map((i) => (old.has(i.id) && made.has(i.id) ? byId.get(order.shift()!)! : i));
	}
	before.forEach((gone, i) => {
		if (made.has(gone.id) || next.some((other) => other.id === gone.id)) return;
		let at = 0;
		for (let p = i - 1; p >= 0 && at === 0; p--) at = next.findIndex((other) => other.id === before[p]!.id) + 1;
		next = [...next.slice(0, at), gone, ...next.slice(at)];
	});
	return next;
}

export function reverseSchema(
	before: TableSchema,
	after: TableSchema,
	now: TableSchema,
	cells: {
		/** The change gave the column other cells, of another type or with other options. */
		converted(columnId: string): boolean;
		/** It has other cells than right after the change. */
		written(columnId: string): boolean;
		uses(columnId: string, optionId: string): boolean;
	},
): { schema: TableSchema; conflicts: SchemaConflict[]; converted: Set<string> } {
	/** Columns that have their old type again. */
	const converted = new Set<string>();
	const conflicts: SchemaConflict[] = [];
	const primary = before.primaryColumnId !== after.primaryColumnId && now.primaryColumnId === after.primaryColumnId ? before.primaryColumnId : now.primaryColumnId;
	const gone = (what: string, name: string, thing: string, columnId?: string) => void conflicts.push({ thing, ...(columnId !== undefined && { columnId }), message: `${what} ${JSON.stringify(name)} was deleted since` });
	const columns = listBack<TableColumn>(
		{ before: before.columns, after: after.columns, now: now.columns },
		(b, a, n) => {
			const conflict = (field: string, thing = `column:${n.id}`) => conflicts.push({ thing, columnId: n.id, message: `The ${field} of column ${JSON.stringify(n.name)} was changed since` });
			// Type and options belong together, and the cells to both.
			if (cells.converted(n.id)) {
				if (n.type !== a.type || !same(n.options, a.options) || cells.written(n.id)) {
					conflicts.push({ thing: `column:${n.id}`, columnId: n.id, message: `Column ${JSON.stringify(n.name)} was edited since its type changed` });
					return fieldsBack(b, a, n, ["type", "options"], conflict);
				}
				converted.add(n.id);
				return { ...fieldsBack(b, a, n, ["type", "options"], conflict), type: b.type, options: b.options } as TableColumn;
			}
			const fields = fieldsBack(b, a, n, ["type", "options"], conflict);
			if (n.type !== a.type) {
				if (!same(b.options, a.options)) conflict("type");
				return fields;
			}
			const lists = [b, a, n].map((column) => (column.options as { options?: SelectOption[] }).options);
			const options = fieldsBack(b.options as object, a.options as object, n.options as object, ["options"], conflict) as Fields;
			if (lists.every((list) => list !== undefined)) {
				options.options = listBack<SelectOption>(
					{ before: lists[0]!, after: lists[1]!, now: lists[2]! },
					(x, y, z) => fieldsBack(x, y, z, [], (field) => conflict(`${field} of option ${JSON.stringify(z.name)}`, `option:${n.id}:${z.id}`)),
					(current) => {
						if (!cells.uses(n.id, current.id)) return true;
						conflicts.push({ thing: `option:${n.id}:${current.id}`, columnId: n.id, message: `Option ${JSON.stringify(current.name)} is in use since` });
						return false;
					},
					(option) => gone("Option", option.name, `option:${n.id}:${option.id}`, n.id),
				);
			}
			return { ...fields, options } as TableColumn;
		},
		(current, made) => {
			if (same(current, made) && !cells.written(current.id) && primary !== current.id) return true;
			conflicts.push({ thing: `column:${current.id}`, columnId: current.id, message: `Column ${JSON.stringify(current.name)} was edited since` });
			return false;
		},
		(column) => gone("Column", column.name, `column:${column.id}`, column.id),
	);
	const views = listBack<TableView>(
		{ before: before.views, after: after.views, now: now.views },
		(b, a, n) => fieldsBack(b, a, n, [], (field) => conflicts.push({ thing: `view:${n.id}`, message: `The ${field} of view ${JSON.stringify(n.name)} was changed since` })),
		(current, made) => {
			// One view must stay, or come back.
			const isAdded = ({ id }: TableView) => !before.views.some((view) => view.id === id) && after.views.some((view) => view.id === id);
			const left = now.views.some((view) => !isAdded(view)) || before.views.some((view) => !after.views.some((other) => other.id === view.id));
			if (same(current, made) && left) return true;
			conflicts.push({ thing: `view:${current.id}`, message: `View ${JSON.stringify(current.name)} was changed since` });
			return false;
		},
		(view) => gone("View", view.name, `view:${view.id}`),
	);
	const settled = columns.some((c) => c.id === primary) ? primary : now.primaryColumnId;
	if (before.primaryColumnId !== after.primaryColumnId && settled !== before.primaryColumnId) conflicts.push({ thing: "primary", message: "Another column names the rows since" });
	return {
		schema: { ...now, columns, views, primaryColumnId: settled },
		conflicts,
		converted,
	};
}
