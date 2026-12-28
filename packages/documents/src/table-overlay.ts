/** The edits of this session that the server has not confirmed, laid over what it sent. */
import { sameValue } from "./equal.ts";
import type { CellRange, CellValue, ColumnId, PastedText, RowCells, RowId, RowPlace, TableOp, TableRow, WireRow } from "./table.ts";
import { applySplice, invert, type Layout, makeSplice, moveIndex, type Place, placesOf, type Scope, type Splice, sizeOf } from "./table-layout.ts";

export type RowContent = Omit<TableRow, "index">;
export type RangeEdit = Extract<TableOp, { range: unknown }>;
export const isRangeEdit = (op: TableOp): op is RangeEdit => op.op.startsWith("range.");

/** Something that shows rows. `live`: the server follows it on this connection, so an edit's effects arrive before its `ack`. */
export interface View {
	readonly live: boolean;
}
type Structure =
	| { op: "insert"; rows: { rowId: RowId; cells: RowCells }[]; place: RowPlace }
	| { op: "delete"; rowIds: RowId[] }
	| { op: "move"; rowIds: RowId[]; place: RowPlace; set?: RowCells }
	/** All rows of a range in the view it names, the loaded ones elsewhere. */
	| { op: "cut"; view: View; range: Omit<CellRange, "columnIds">; rowIds: RowId[] };

/** One edit, undo, or redo, from the call until every view shows the server's result. */
export interface Change {
	readonly changeId: string;
	/** Order in the session. */
	readonly seq: number;
	readonly ops: readonly TableOp[];
	/** Until the server has it. */
	paste?: PastedText;
	/** The change it reverses. */
	readonly target?: string;
	/** The same, when that one was unconfirmed at the time: only then is the reversal shown before the server answers. */
	readonly paired?: Change;
	confirmed: boolean;
	/** Views whose content from the server does not have it yet, although it is confirmed. */
	readonly missing: Set<View>;
	/** Views whose places from the server have it already, with the splices that brought it. */
	readonly applied: Map<View, Splice[]>;
	readonly structure: Structure[];
	readonly inserted: Map<RowId, RowCells>;
	readonly deleted: Set<RowId>;
	readonly cells: Map<RowId, RowCells>;
	/** Where its rows were put when they were shown first, by view and group. */
	readonly shownAt: Map<View, Map<Scope, number>>;
	/** What `cells` replaced, as far as it was loaded. */
	readonly before: Map<RowId, RowCells>;
	/** Rows its cells may put in another group before the server answers. A later pin or hold does not take them back. */
	readonly regrouped: Map<View, Set<RowId>>;
}

/** What the overlay asks a query about. */
export interface QueryShape extends View {
	/** The column that groups it, when its values tell the group. */
	groupColumnId(): ColumnId | undefined;
	/** It is pinned, or the query is held: a new value does not move it. */
	stays(rowId: RowId): boolean;
}
/** The rows of a range that are loaded, by their distance from its start. */
export type RangeRows = (range: Omit<CellRange, "columnIds">) => { view: View; rows: Map<number, RowContent> };

export function createChange(
	input: Pick<Change, "changeId" | "seq"> & { ops?: readonly TableOp[]; paste?: PastedText; target?: string; paired?: Change },
	rowsOf: RangeRows,
	contentOf: (rowId: RowId) => RowContent | undefined,
): Change {
	const change: Change = {
		...input,
		ops: input.ops ?? [],
		confirmed: false,
		missing: new Set(),
		applied: new Map(),
		structure: [],
		inserted: new Map(),
		deleted: new Set(),
		cells: new Map(),
		shownAt: new Map(),
		before: new Map(),
		regrouped: new Map(),
	};
	const set = (rowId: RowId, cells: RowCells) => change.cells.set(rowId, { ...change.cells.get(rowId), ...cells });
	for (const op of change.ops) {
		if (op.op === "cells.set") for (const row of op.rows) set(row.rowId, row.cells);
		else if (op.op === "rows.insert") {
			change.structure.push({ op: "insert", rows: op.rows, place: op.place });
			for (const row of op.rows) change.inserted.set(row.rowId, row.cells);
		} else if (op.op === "rows.delete") {
			change.structure.push({ op: "delete", rowIds: op.rowIds });
			for (const id of op.rowIds) change.deleted.add(id);
		} else if (op.op === "rows.move") {
			change.structure.push(
				op.set ? { op: "move", rowIds: op.rowIds, place: op.place, set: op.set } : { op: "move", rowIds: op.rowIds, place: op.place },
			);
			if (op.set) for (const id of op.rowIds) set(id, op.set);
		} else if (op.op === "range.delete_rows") {
			const { view, rows } = rowsOf(op.range);
			const rowIds = [...rows.values()].map((row) => row.id);
			change.structure.push({ op: "cut", view, range: op.range, rowIds });
			for (const id of rowIds) change.deleted.add(id);
		} else if (op.op === "range.clear" || op.op === "range.set" || op.op === "range.fill") {
			const { rows } = rowsOf(op.range);
			const source = op.op === "range.fill" ? rowsOf({ ...op.range, ...op.source }).rows : undefined;
			for (const [offset, row] of rows) {
				const from = op.op === "range.fill" ? source?.get(offset % (op.source.to - op.source.from)) : undefined;
				if (op.op === "range.fill" && !from) continue;
				const line = op.op === "range.set" ? op.values[offset % op.values.length] : undefined;
				set(
					row.id,
					Object.fromEntries(
						op.range.columnIds.map((id, i): [string, CellValue] => [
							id,
							line ? (line[i % line.length] ?? null) : (from?.cells[id] ?? null),
						]),
					),
				);
			}
		}
	}
	for (const [rowId, cells] of change.cells) {
		const shown = contentOf(rowId)?.cells;
		if (shown) change.before.set(rowId, Object.fromEntries(Object.keys(cells).map((id) => [id, shown[id] ?? null])));
	}
	return change;
}

/** The edit at the end of a chain of reversals, and whether the chain takes it back. */
function rootOf(change: Change): { edit: Change; back: boolean } {
	let edit = change;
	let back = false;
	while (edit.paired) {
		edit = edit.paired;
		back = !back;
	}
	return { edit, back };
}
export const changesPlaces = (change: Change): boolean => rootOf(change).edit.structure.length > 0;
/** The new and the old cells of a row in a change. */
function cellsIn(change: Change, rowId: RowId): { after?: RowCells; before?: RowCells } {
	const { edit, back } = rootOf(change);
	const [after, before] = [edit.cells.get(rowId), edit.before.get(rowId)];
	return back ? { after: before, before: after } : { after, before };
}

const isEmpty = (value: CellValue) => value === null || value === false;

/** The cells a confirmed change left in its rows, `null` for an empty one. */
export function valuesOf(change: Change): Map<RowId, RowCells> {
	const { edit, back } = rootOf(change);
	return new Map(
		[...new Set([...edit.inserted.keys(), ...edit.cells.keys()])].map((id) => {
			const cells = { ...(!back && edit.inserted.get(id)), ...cellsIn(change, id).after };
			return [id, Object.fromEntries(Object.entries(cells).map(([column, value]) => [column, isEmpty(value) ? null : value]))];
		}),
	);
}

export class Overlay {
	#changes: Change[] = [];
	#byRow = new Map<RowId, Change[]>();
	readonly #mayHaveBeenSent: (changeId: string) => boolean;

	constructor(mayHaveBeenSent: (changeId: string) => boolean = () => false) {
		this.#mayHaveBeenSent = mayHaveBeenSent;
	}

	get changes(): readonly Change[] {
		return this.#changes;
	}
	unconfirmed(): Change[] {
		return this.#changes.filter((c) => !c.confirmed);
	}
	/** The one the server works on, if it has any. */
	oldestSent(): Change | undefined {
		return this.#changes.find((c) => !c.confirmed && this.#mayHaveBeenSent(c.changeId));
	}
	find(changeId: string): Change | undefined {
		return this.#changes.find((c) => c.changeId === changeId);
	}

	add(change: Change, first = false): void {
		if (first) this.#changes.unshift(change);
		else this.#changes.push(change);
		const { edit } = rootOf(change);
		for (const id of new Set([...edit.cells.keys(), ...edit.inserted.keys(), ...edit.deleted])) {
			const list = this.#byRow.get(id) ?? [];
			if (first) list.unshift(change);
			else list.push(change);
			this.#byRow.set(id, list);
		}
	}
	remove(change: Change): void {
		this.#changes = this.#changes.filter((c) => c !== change);
		const { edit } = rootOf(change);
		for (const id of new Set([...edit.cells.keys(), ...edit.inserted.keys(), ...edit.deleted])) {
			const list = (this.#byRow.get(id) ?? []).filter((c) => c !== change);
			if (list.length > 0) this.#byRow.set(id, list);
			else this.#byRow.delete(id);
		}
	}
	/** The change stays only for the views that did not follow the server when it was confirmed. */
	confirm(change: Change, views: Iterable<View>): void {
		change.confirmed = true;
		for (const view of views) if (!view.live) change.missing.add(view);
		if (change.missing.size === 0) this.remove(change);
	}
	/** The view got its whole content anew, with everything confirmed, or it was closed. */
	arrived(view: View): void {
		for (const change of [...this.#changes]) {
			// The splices no longer fit the new places. A range that was sent for the places before is in the new ones already, or will be refused.
			const cut = this.#mayHaveBeenSent(change.changeId) && change.structure.some((op) => op.op === "cut" && op.view === view);
			if (cut || change.applied.has(view)) change.applied.set(view, []);
			if (change.missing.delete(view) && change.missing.size === 0) this.remove(change);
		}
	}
	#active(change: Change, view: View): boolean {
		return !change.confirmed || change.missing.has(view);
	}

	/** Undefined when neither the server nor an unconfirmed edit has the row. */
	content(rowId: RowId, base: WireRow | undefined, view: View): RowContent | undefined {
		const changes = this.#byRow.get(rowId);
		if (!changes) return base;
		let cells: Record<ColumnId, CellValue> | undefined = base && { ...base.cells };
		const mine = new Set<ColumnId>();
		const under = new Map<Change, RowCells>();
		for (const change of changes) {
			if (!this.#active(change, view)) continue;
			const inserted = change.paired ? undefined : change.inserted.get(rowId);
			if (!cells && inserted) {
				cells = Object.fromEntries(Object.entries(inserted).filter(([, value]) => !isEmpty(value)));
				if (!change.confirmed) for (const id of Object.keys(inserted)) mine.add(id);
			}
			if (!cells) continue;
			const { after, before } = cellsIn(change, rowId);
			const covered: RowCells = {};
			for (const id of Object.keys((change.paired ? before : after) ?? {})) {
				const present = cells[id] ?? null;
				let next = after?.[id];
				if (change.paired) {
					const replaced = before![id];
					// Changed by somebody else since: that stays.
					if (!sameValue(present, replaced)) continue;
					const was = under.get(change.paired)?.[id];
					if (was !== undefined && !sameValue(was, replaced)) next = was;
				}
				if (next === undefined) continue;
				covered[id] = present;
				if (isEmpty(next)) delete cells[id];
				else cells[id] = next;
				if (!change.confirmed) mine.add(id);
			}
			under.set(change, covered);
		}
		if (!cells) return undefined;
		return { ...base, id: rowId, cells, ...(mine.size > 0 && { unconfirmed: [...mine] }) };
	}

	/** Whether the row exists after the unconfirmed edits; undefined when they do not say. */
	exists(rowId: RowId, view: View): boolean | undefined {
		let answer: boolean | undefined;
		for (const change of this.#byRow.get(rowId) ?? []) {
			if (!this.#active(change, view)) continue;
			const { edit, back } = rootOf(change);
			if (edit.inserted.has(rowId)) answer = !back;
			else if (edit.deleted.has(rowId)) answer = back;
		}
		return answer;
	}

	/** The splices of the unconfirmed inserts, moves, deletes, and new groups in a query, and the places after them. */
	place(view: QueryShape, base: Layout): { layout: Layout; splices: Splice[] } {
		const column = base.groups && view.groupColumnId();
		const changes = this.#changes.filter((c) => this.#active(c, view) && (changesPlaces(c) || (column !== undefined && writes(c, column))));
		const skipped = new Set<Change>();
		for (const change of [...changes].reverse()) {
			const target = change.paired;
			if (!target || skipped.has(change) || change.applied.has(view) || target.applied.has(view) || !changes.includes(target)) continue;
			skipped.add(change).add(target);
		}
		let layout = base;
		const splices: Splice[] = [];
		const add = (splice: Splice) => {
			layout = applySplice(layout, splice);
			splices.push(splice);
		};
		const due = changes.filter((c) => !skipped.has(c) && !c.applied.has(view));
		const regroups = column === undefined ? undefined : regroupsOf(due, view, base, column);
		for (const change of due) {
			if (change.paired) {
				if (changesPlaces(change)) for (const s of invert(change.paired.applied.get(view) ?? [])) add(makeSplice(layout, s, s.in, change.seq));
			} else for (const op of change.structure) for (const splice of placeOf(op, layout, placesAfter(layout, splices), view, change)) add(splice);
			const groups = regroups?.get(change);
			if (groups) for (const splice of regroup(groups, layout, placesAfter(layout, splices), change.seq)) add(splice);
		}
		return { layout, splices };
	}
}

const writes = (change: Change, column: ColumnId) => [...rootOf(change).edit.cells.values()].some((cells) => column in cells);

/**
 * The groups that the cells of each change give its rows. The server places them, so this is only for a view that it does not follow, and it
 * lasts until the change is answered. The last change of a row counts, so that a row that comes back is where it was.
 */
function regroupsOf(changes: readonly Change[], view: QueryShape, { groups = [] }: Layout, column: ColumnId): Map<Change, Map<RowId, string>> {
	const found = new Map<Change, Map<RowId, string>>();
	const later = new Set<RowId>();
	for (const change of [...changes].reverse()) {
		const { edit } = rootOf(change);
		const rows = new Map<RowId, string>();
		const moved = new Set(edit.structure.flatMap((op) => (op.op === "move" && op.set && column in op.set ? op.rowIds : [])));
		const free = edit.regrouped.get(view) ?? new Set<RowId>();
		for (const rowId of edit.cells.keys()) {
			const value = cellsIn(change, rowId).after?.[column];
			if (value === undefined || moved.has(rowId)) continue;
			if (!view.live && !view.stays(rowId)) free.add(rowId);
			const group = groups.find((g) => sameValue(g.value, value));
			if (!group || !free.has(rowId) || later.has(rowId)) continue;
			rows.set(rowId, group.key);
			later.add(rowId);
		}
		if (free.size > 0) edit.regrouped.set(view, free);
		if (rows.size > 0) found.set(change, rows);
		// What moves the row itself starts from where the changes before put it.
		for (const op of edit.structure) for (const id of op.op === "insert" ? op.rows.map((row) => row.rowId) : op.rowIds) later.delete(id);
	}
	return found;
}
/** Only the server knows the place in the new group: the rows go to its end. */
function regroup(groups: ReadonlyMap<RowId, string>, layout: Layout, places: ReadonlyMap<RowId, Place>, seq: number): Splice[] {
	const byGroup = new Map<string, RowId[]>();
	const from: Place[] = [];
	for (const [id, key] of groups) {
		const place = places.get(id);
		if (!place || place.groupKey === key) continue;
		from.push(place);
		byGroup.set(key, [...(byGroup.get(key) ?? []), id]);
	}
	const splices = cut(layout, from, seq);
	let now = splices.reduce(applySplice, layout);
	for (const [groupKey, ids] of byGroup) {
		const splice = makeSplice(now, { index: sizeOf(now, groupKey), removed: 0, inserted: ids.length, groupKey }, new Map(ids.map((id, i) => [i, id])), seq);
		now = applySplice(now, splice);
		splices.push(splice);
	}
	return splices;
}
/** Also of rows that the splices put in a group without a window, which the layout only counts. */
function placesAfter(layout: Layout, splices: readonly Splice[]): Map<RowId, Place> {
	const places = placesOf(layout);
	for (const [i, { groupKey, index, in: rows }] of splices.entries()) {
		const group = groupKey === undefined ? undefined : layout.groups?.find((g) => g.key === groupKey);
		if (!group) continue;
		for (const [offset, id] of rows) {
			if (places.has(id)) continue;
			const at = moveIndex(splices.slice(i + 1), group.key, index + offset);
			if (at !== null) places.set(id, { groupKey: group.key, index: at, whole: group.from + at });
		}
	}
	return places;
}

/** Consecutive places as splices, the last ones first, so that each index holds. */
function cut(layout: Layout, places: Place[], seq: number): Splice[] {
	const sorted = [...places].sort((a, b) => b.whole - a.whole);
	const runs: { first: Place; count: number }[] = [];
	for (const place of sorted) {
		const run = runs.at(-1);
		if (run && run.first.whole === place.whole + 1 && run.first.groupKey === place.groupKey) {
			run.first = place;
			run.count++;
		} else runs.push({ first: place, count: 1 });
	}
	let now = layout;
	return runs.map(({ first, count }) => {
		const at = { index: first.index, removed: count, inserted: 0, ...(first.groupKey !== undefined && { groupKey: first.groupKey }) };
		const splice = makeSplice(now, at, new Map(), seq);
		now = applySplice(now, splice);
		return splice;
	});
}

/** "unknown": the rows it names are not loaded. "elsewhere": they are in other groups. */
function indexAt(places: Map<RowId, Place>, place: RowPlace, scope: Scope): number | "end" | "unknown" | "elsewhere" {
	if (place === "start") return 0;
	const [after, before] = [place.after ? places.get(place.after) : undefined, place.before ? places.get(place.before) : undefined];
	if (after && after.groupKey === scope) return after.index + 1;
	if (before && before.groupKey === scope) return before.index;
	if (!place.after && !place.before) return "end";
	return (place.after && !after) || (place.before && !before) ? "unknown" : "elsewhere";
}

function placeOf(op: Structure, layout: Layout, places: ReadonlyMap<RowId, Place>, view: QueryShape, { seq, shownAt }: Change): Splice[] {
	const found = (ids: readonly RowId[]) => ids.flatMap((id) => places.get(id) ?? []);
	if (op.op === "cut" && op.view === view) {
		const { from, to, groupKey } = op.range;
		return [
			makeSplice(layout, { index: from, removed: to - from, inserted: 0, ...(groupKey !== undefined && { groupKey }) }, new Map(), seq),
		];
	}
	if (op.op === "delete" || op.op === "cut") return cut(layout, found(op.rowIds), seq);

	const groupColumn = view.groupColumnId();
	/** Undefined when the group cannot be told here. */
	const groupOf = (cells: RowCells): { key: Scope } | undefined => {
		if (!layout.groups) return { key: undefined };
		const group = groupColumn && layout.groups.find((g) => sameValue(g.value, cells[groupColumn]));
		return group ? { key: group.key } : undefined;
	};
	const byGroup = new Map<Scope, RowId[]>();
	const put = (id: RowId, group: { key: Scope } | undefined) => {
		if (group) byGroup.set(group.key, [...(byGroup.get(group.key) ?? []), id]);
	};
	if (op.op === "insert") {
		for (const row of op.rows) if (!places.has(row.rowId)) put(row.rowId, groupOf(row.cells));
	} else {
		const changesGroup = groupColumn !== undefined && op.set !== undefined && groupColumn in op.set;
		for (const id of op.rowIds) {
			const place = places.get(id);
			if (place) put(id, changesGroup ? groupOf(op.set!) : { key: place.groupKey });
		}
	}
	const splices = op.op === "move" ? cut(layout, found([...byGroup.values()].flat()), seq) : [];
	let now = splices.reduce(applySplice, layout);
	for (const [scope, ids] of byGroup) {
		const found = indexAt(placesOf(now), op.place, scope);
		const size = sizeOf(now, scope);
		let index = found === "end" || found === "elsewhere" ? size : found;
		if (found === "unknown" || found === "elsewhere") {
			// The changes of others came in between: it stays where the user has it until the server answers.
			const first = shownAt.get(view)?.get(scope);
			if (first !== undefined) index = Math.min(first, size);
		} else {
			const known = shownAt.get(view) ?? new Map<Scope, number>();
			if (!known.has(scope)) shownAt.set(view, known.set(scope, index as number));
		}
		if (index === "unknown") return [];
		const splice = makeSplice(
			now,
			{ index, removed: 0, inserted: ids.length, ...(scope !== undefined && { groupKey: scope }) },
			new Map(ids.map((id, i) => [i, id])),
			seq,
		);
		now = applySplice(now, splice);
		splices.push(splice);
	}
	return splices;
}
