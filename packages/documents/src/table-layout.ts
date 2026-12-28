/** Which row is at which place of a query, as far as it is loaded, and how splices change that. */
import type { GroupHeader, RowId, RowSplice, WindowBounds } from "./table.ts";

/** A group key, or undefined for the whole query. */
export type Scope = string | undefined;
export interface Layout {
	total: number;
	groups?: GroupHeader[];
	scopes: Map<Scope, Map<number, RowId>>;
}
export interface Place {
	groupKey?: string;
	/** In the group, or in the whole query when it has no groups. */
	index: number;
	/** In the whole query. */
	whole: number;
}
/** A `RowSplice` that knows its rows, as far as they are loaded, by their distance from `index`. */
export interface Splice extends Place {
	removed: number;
	inserted: number;
	out: ReadonlyMap<number, RowId>;
	in: ReadonlyMap<number, RowId>;
	/** Of the edit that made it. */
	seq: number;
}

const startIn = (splice: Splice, scope: Scope): number | undefined =>
	scope === undefined ? splice.whole : scope === splice.groupKey ? splice.index : undefined;

export function sizeOf(layout: Layout, scope: Scope): number {
	return scope === undefined ? layout.total : (layout.groups?.find((g) => g.key === scope)?.count ?? 0);
}

export function placesOf(layout: Layout): Map<RowId, Place> {
	const places = new Map<RowId, Place>();
	for (const [scope, rows] of layout.scopes) {
		const own = layout.groups?.find((g) => g.key === scope);
		for (const [index, id] of rows) {
			if (scope !== undefined) {
				if (own) places.set(id, { groupKey: own.key, index, whole: own.from + index });
			} else {
				const group = layout.groups?.find((g) => index >= g.from && index < g.from + g.count);
				places.set(id, group ? { groupKey: group.key, index: index - group.from, whole: index } : { index, whole: index });
			}
		}
	}
	return places;
}

export function makeSplice(layout: Layout, at: RowSplice, rows: ReadonlyMap<number, RowId>, seq: number): Splice {
	// Without a group key the index counts in the whole query.
	const group =
		at.groupKey === undefined
			? layout.groups?.find((g) => at.index >= g.from && at.index < g.from + Math.max(g.count, 1))
			: layout.groups?.find((g) => g.key === at.groupKey);
	const whole = at.groupKey === undefined ? at.index : (group?.from ?? 0) + at.index;
	const splice = { whole, index: whole - (group?.from ?? 0), ...(group && { groupKey: group.key }) };
	const out = new Map<number, RowId>();
	for (const [scope, loaded] of layout.scopes) {
		const start = startIn({ ...at, ...splice, out, in: rows, seq }, scope);
		if (start === undefined) continue;
		for (const [index, id] of loaded) if (index >= start && index < start + at.removed) out.set(index - start, id);
	}
	return { ...splice, removed: at.removed, inserted: at.inserted, out, in: rows, seq };
}

export function applySplice(layout: Layout, splice: Splice): Layout {
	const { removed, inserted } = splice;
	const grown = inserted - removed;
	const scopes = new Map<Scope, Map<number, RowId>>();
	for (const [scope, loaded] of layout.scopes) {
		const start = startIn(splice, scope);
		if (start === undefined) {
			scopes.set(scope, loaded);
			continue;
		}
		const next = new Map<number, RowId>();
		for (const [index, id] of loaded) {
			if (index < start) next.set(index, id);
			else if (index >= start + removed) next.set(index + grown, id);
		}
		for (const [offset, id] of splice.in) next.set(start + offset, id);
		scopes.set(scope, next);
	}
	const at = layout.groups?.findIndex((g) => g.key === splice.groupKey) ?? -1;
	const groups = layout.groups?.map((g, i) =>
		at < 0 || i < at || grown === 0 ? g : i === at ? { ...g, count: g.count + grown } : { ...g, from: g.from + grown },
	);
	return { total: layout.total + grown, scopes, ...(groups && { groups }) };
}

/** The splices that take `splices` back, in the order to apply them. */
export function invert(splices: readonly Splice[]): Splice[] {
	return splices.map((s) => ({ ...s, removed: s.inserted, inserted: s.removed, out: s.in, in: s.out })).reverse();
}

function sameSplice(a: Splice, b: Splice): boolean {
	if (a.index !== b.index || a.groupKey !== b.groupKey || a.removed !== b.removed || a.inserted !== b.inserted) return false;
	for (const [offset, id] of a.in) if ((b.in.get(offset) ?? id) !== id) return false;
	return true;
}

/** Rows of the layout before the splices, or inserted ones, whose id may be unknown. */
type Piece = { from: number; count: number } | { ids: (RowId | undefined)[] };

/** What splices make of each group, however they were cut: equal outlines, equal places. */
function outline(splices: readonly Splice[]): Map<Scope, Piece[]> {
	const groups = new Map<Scope, Piece[]>();
	for (const splice of splices) {
		const next: Piece[] = [];
		const add = (piece: Piece) => {
			const last = next.at(-1);
			if ("ids" in piece) {
				if (piece.ids.length === 0) return;
				if (last && "ids" in last) next[next.length - 1] = { ids: [...last.ids, ...piece.ids] };
				else next.push(piece);
			} else if (piece.count > 0) {
				if (last && !("ids" in last) && last.from + last.count === piece.from)
					next[next.length - 1] = { from: last.from, count: last.count + piece.count };
				else next.push(piece);
			}
		};
		const part = (piece: Piece, from: number, to: number): Piece =>
			"ids" in piece
				? { ids: piece.ids.slice(from, to) }
				: { from: piece.from + from, count: Math.max(0, Math.min(to, piece.count) - from) };
		const inserted = Array.from({ length: splice.inserted }, (_, offset) => splice.in.get(offset));
		let at = 0;
		let placed = false;
		for (const piece of groups.get(splice.groupKey) ?? [{ from: 0, count: Number.POSITIVE_INFINITY }]) {
			const count = "ids" in piece ? piece.ids.length : piece.count;
			if (at < splice.index) add(part(piece, 0, splice.index - at));
			if (!placed && at + count > splice.index) {
				add({ ids: inserted });
				placed = true;
			}
			const rest = Math.max(0, splice.index + splice.removed - at);
			if (rest < count) add(part(piece, rest, count));
			at += count;
		}
		groups.set(splice.groupKey, next);
	}
	return groups;
}
function sameOutline(a: Map<Scope, Piece[]>, b: Map<Scope, Piece[]>): boolean {
	const untouched: Piece[] = [{ from: 0, count: Number.POSITIVE_INFINITY }];
	return [...new Set([...a.keys(), ...b.keys()])].every((scope) => {
		const [left, right] = [a.get(scope) ?? untouched, b.get(scope) ?? untouched];
		return (
			left.length === right.length &&
			left.every((piece, i) => {
				const other = right[i]!;
				if ("ids" in piece) {
					return (
						"ids" in other &&
						piece.ids.length === other.ids.length &&
						piece.ids.every((id, k) => id === undefined || (other.ids[k] ?? id) === id)
					);
				}
				return !("ids" in other) && piece.from === other.from && piece.count === other.count;
			})
		);
	});
}

/** Whether both take the same layout to the same places. */
export const samePlaces = (a: readonly Splice[], b: readonly Splice[]): boolean => sameOutline(outline(a), outline(b));

/** How to get from the layout after `before` to the one after `after`, both applied to the same layout. */
export function difference(before: readonly Splice[], after: readonly Splice[]): { splices: Splice[]; since: number } {
	if (before.length > 0 && samePlaces(before, after)) return { splices: [], since: Number.POSITIVE_INFINITY };
	let same = 0;
	while (same < before.length && same < after.length && sameSplice(before[same]!, after[same]!)) same++;
	const [gone, come] = [before.slice(same), after.slice(same)];
	const splices: Splice[] = [];
	for (const splice of [...invert(gone), ...come]) {
		if (splice.removed === 0 && splice.inserted === 0) continue;
		// An edit and its undo that arrive together change nothing.
		const last = splices.at(-1);
		if (last && sameSplice(invert([last])[0]!, splice)) splices.pop();
		else splices.push(splice);
	}
	return { splices, since: Math.min(...splices.map((s) => s.seq)) };
}

/** Where a row at `index` is after the splices; null when they removed it. */
export function moveIndex(splices: readonly Splice[], scope: Scope, index: number): number | null {
	let at = index;
	for (const splice of splices) {
		const start = startIn(splice, scope);
		if (start === undefined || at < start) continue;
		if (at < start + splice.removed) return null;
		at += splice.inserted - splice.removed;
	}
	return at;
}

/** The bounds before the splices of what is in `window` after them. */
export function boundsBefore(splices: readonly Splice[], window: WindowBounds): WindowBounds {
	let { from, to } = window;
	for (const splice of [...splices].reverse()) {
		const start = startIn(splice, window.groupKey);
		if (start === undefined) continue;
		const back = (bound: number) => (bound < start + splice.inserted ? start : bound - splice.inserted + splice.removed);
		if (from >= start) from = back(from);
		if (to > start) to = to === start + splice.inserted ? start : back(to);
	}
	return { ...window, from, to: Math.max(from, to) };
}

/** The groups of both lists, with the counts of `old`, so that splices can be applied that create or empty a group. */
export function mergeGroups(old: readonly GroupHeader[], next: readonly GroupHeader[]): GroupHeader[] {
	const merged: GroupHeader[] = next.map((g) => ({ ...g, count: old.find((o) => o.key === g.key)?.count ?? 0 }));
	old.forEach((group, i) => {
		if (merged.some((g) => g.key === group.key)) return;
		const before = old[i - 1];
		merged.splice(before ? merged.findIndex((g) => g.key === before.key) + 1 : 0, 0, group);
	});
	let from = 0;
	return merged.map((group) => {
		const placed = { ...group, from };
		from += group.count;
		return placed;
	});
}
