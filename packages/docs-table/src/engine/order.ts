/** Which rows a query has, in which order and group: internal ids in one typed array. */
import { EMPTY_GROUP, TABLE_LIMITS } from "@pika/documents/table";
import type { SortKey } from "../column-type.ts";
import { compareSortKeys } from "../registry.ts";
import type { Compiled } from "./compile.ts";
import { optionsOf } from "./schema.ts";
import type { SqlParam } from "./sql.ts";
import type { Store } from "./store.ts";

export interface Group {
	key: string;
	raw: SortKey;
	rank: SortKey;
	count: number;
}
/** Without a grouping it is one group with the key "". */
export interface Order {
	ids: Uint32Array;
	groups: Group[];
	grouped: boolean;
}
export interface Place {
	group: Group;
	/** In the group. */
	index: number;
	whole: number;
}
export class TooManyGroups extends Error {}

/** From this many changed rows on, the whole list is computed again. */
export const PATCH_LIMIT = 500;
const WHOLE: Group = { key: EMPTY_GROUP, raw: null, rank: null, count: 0 };

const descending = (compiled: Compiled) => compiled.group?.grouping.direction === "desc";
export function compareGroups(a: Group, b: Group, desc: boolean): number {
	if ((a.raw === null) !== (b.raw === null)) return a.raw === null ? 1 : -1;
	const direction = desc ? "desc" : "asc";
	return compareSortKeys(a.rank, b.rank, direction) || compareSortKeys(a.raw, b.raw, direction);
}
/** Groups that are there without rows too. */
function standing(compiled: Compiled): Group[] {
	const { group } = compiled;
	if (!group?.grouping.showEmptyGroups || group.column.column.type !== "select") return [];
	const options = optionsOf(group.column.column).map((option, i) => ({ key: group.keyOf(option.id), raw: option.id, rank: i, count: 0 }));
	return [...options, { ...WHOLE }];
}
/** Adds the groups that always stand there, and takes out the other ones without rows. */
export function settledGroups(groups: Group[], compiled: Compiled): Group[] {
	if (!compiled.group) return groups;
	const always = standing(compiled);
	const kept = groups.filter((group) => group.count > 0 || always.some((other) => other.key === group.key));
	for (const group of always) if (!kept.some((other) => other.key === group.key)) insertGroup(kept, group, descending(compiled));
	return kept;
}
function limited(order: Order): Order {
	if (order.groups.length > TABLE_LIMITS.groups) throw new TooManyGroups();
	return order;
}
function insertGroup(groups: Group[], group: Group, desc: boolean): void {
	const at = groups.findIndex((other) => compareGroups(group, other, desc) < 0);
	groups.splice(at < 0 ? groups.length : at, 0, group);
}

/** Rows of one group stand together; the order of the groups is not that of SQL, see `sortedGroups`. */
export function orderSql({ keys, group }: Compiled): string {
	const by = (sql: string, desc: boolean) => [`${sql} IS NULL`, `${sql}${desc ? " DESC" : ""}`];
	return [
		...(group ? [group.raw] : []),
		...keys.flatMap((key) => by(key.sql, key.descending)),
		"r.ord",
		"r.id",
	].join(", ");
}

export function fullOrder(store: Store, compiled: Compiled): Order {
	const { group } = compiled;
	const ids = new Uint32Array(store.rowCount);
	const columns = group ? `r.id AS id, ${group.raw} AS g` : "r.id AS id";
	const rows = store.db.sql.exec(`SELECT ${columns} FROM ${compiled.from} WHERE ${compiled.where} ORDER BY ${orderSql(compiled)}`, ...compiled.params);
	const groups: Group[] = group ? [] : [{ ...WHOLE }];
	let n = 0;
	let last = groups[0];
	for (const row of rows) {
		ids[n++] = row.id as number;
		if (group && (last === undefined || last.raw !== row.g)) {
			const raw = row.g as SortKey;
			if (groups.length > TABLE_LIMITS.groups) continue;
			last = { key: group.keyOf(raw), raw, rank: group.rankOf(raw), count: 0 };
			groups.push(last);
		}
		last!.count++;
	}
	// Writing behind the end of a typed array is no error.
	if (n > ids.length) throw new Error(`a query has ${n} rows in a table of ${ids.length}`);
	const order = sortedGroups(ids.slice(0, n), groups, descending(compiled));
	return limited({ ids: order.ids, groups: settledGroups(order.groups, compiled), grouped: group !== undefined });
}

function sortedGroups(ids: Uint32Array, groups: Group[], desc: boolean): { ids: Uint32Array; groups: Group[] } {
	let from = 0;
	const parts = groups.map((group) => ({ group, ids: ids.subarray(from, (from += group.count)) }));
	parts.sort((a, b) => compareGroups(a.group, b.group, desc));
	const sorted = new Uint32Array(ids.length);
	let n = 0;
	for (const part of parts) {
		sorted.set(part.ids, n);
		n += part.ids.length;
	}
	return { ids: sorted, groups: parts.map((part) => part.group) };
}

interface Keyed {
	id: number;
	matches: boolean;
	group: Group;
	keys: SqlParam[];
	ord: string;
}
function keysSql(compiled: Compiled): string {
	const { group, keys } = compiled;
	return ["r.id AS id", "r.ord AS ord", ...(group ? [`${group.raw} AS g`] : []), ...keys.map((key, i) => `${key.sql} AS s${i}`)].join(", ");
}
/** The group of each row and whether the query has it; also of rows it does not have. */
export function keysOf(store: Store, compiled: Compiled, ids: readonly number[]): Keyed[] {
	const { group, keys, params } = compiled;
	const rows = store.db.all<Record<string, SqlParam>>(
		`SELECT ${keysSql(compiled)}, (${compiled.where}) AS m FROM json_each(?${params.length + 1}) j CROSS JOIN ${compiled.from} WHERE r.id = j.value`,
		...params,
		JSON.stringify(ids),
	);
	return rows.map((row) => ({
		id: row.id as number,
		matches: row.m === 1,
		group: group ? { key: group.keyOf(row.g!), raw: row.g!, rank: group.rankOf(row.g!), count: 0 } : WHOLE,
		keys: keys.map((_, i) => row[`s${i}`]!),
		ord: row.ord as string,
	}));
}
function compareRows(a: Keyed, b: Keyed, compiled: Compiled): number {
	for (const [i, key] of compiled.keys.entries()) {
		const order = compareSortKeys(a.keys[i]!, b.keys[i]!, key.descending ? "desc" : "asc");
		if (order !== 0) return order;
	}
	return a.ord === b.ord ? a.id - b.id : a.ord < b.ord ? -1 : 1;
}

/**
 * The order after only the rows in `changed` changed: they are taken out, and each one is put back by binary search with the same
 * comparison as in SQL.
 */
export function patchOrder(store: Store, compiled: Compiled, order: Order, changed: ReadonlySet<number>): Order {
	const placer = new Placer(order, changed, compiled);
	const rows = keysOf(store, compiled, [...changed]).filter((row) => row.matches);
	rows.sort((a, b) => compareRows(a, b, compiled));
	const probe = `SELECT ${keysSql(compiled)} FROM ${compiled.from} WHERE r.id = ?${compiled.params.length + 1}`;
	const known = new Map<number, Keyed>();
	const at = (id: number): Keyed => {
		let row = known.get(id);
		if (!row) {
			const raw = store.db.first<Record<string, SqlParam>>(probe, ...compiled.params, id)!;
			row = { id, matches: true, group: WHOLE, keys: compiled.keys.map((_, i) => raw[`s${i}`]!), ord: raw.ord as string };
			known.set(id, row);
		}
		return row;
	};
	for (const row of rows) {
		const { group, start } = placer.group(row.group);
		let [low, high] = [0, group.count];
		while (low < high) {
			const middle = (low + high) >> 1;
			if (compareRows(at(placer.rest[start + middle]!), row, compiled) < 0) low = middle + 1;
			else high = middle;
		}
		placer.at(group, low, row.id);
	}
	return limited(placer.build());
}

/** Searching for each id is fast up to about this many. */
const SEARCHED = 40;
/** Where the ids of the set are, in ascending order. */
function positionsOf(ids: Uint32Array, wanted: ReadonlySet<number>): number[] {
	const positions: number[] = [];
	if (wanted.size <= SEARCHED) {
		for (const id of wanted) {
			const at = ids.indexOf(id);
			if (at >= 0) positions.push(at);
		}
		return positions.sort((a, b) => a - b);
	}
	for (let i = 0; i < ids.length; i++) if (wanted.has(ids[i]!)) positions.push(i);
	return positions;
}

/** Takes rows out of an order and puts rows in. Places are gaps between the rows that stay; several rows in one gap keep their order. */
export class Placer {
	/** The rows that stay. */
	readonly rest: Uint32Array;
	readonly #groups: Group[];
	readonly #starts = new Map<Group, number>();
	readonly #gaps = new Map<Group, Map<number, number[]>>();
	readonly #placed = new Map<number, { group: Group; gap: number[] }>();
	readonly #compiled: Compiled;
	readonly #grouped: boolean;

	constructor(order: Order, remove: ReadonlySet<number>, compiled: Compiled) {
		this.#compiled = compiled;
		this.#grouped = order.grouped;
		const rest = new Uint32Array(order.ids.length);
		const out = positionsOf(order.ids, remove);
		let [n, i, next] = [0, 0, 0];
		this.#groups = order.groups.map((group) => {
			const start = n;
			const end = i + group.count;
			while (i < end) {
				const stop = Math.min(end, out[next] ?? end);
				rest.set(order.ids.subarray(i, stop), n);
				n += stop - i;
				i = stop;
				if (stop < end) {
					i++;
					next++;
				}
			}
			const left = { ...group, count: n - start };
			this.#starts.set(left, start);
			return left;
		});
		this.rest = rest.subarray(0, n);
	}

	/** The group with the key of `like`; it is made when there is none. */
	group(like: Group): { group: Group; start: number } {
		let group = this.#grouped ? this.#groups.find((g) => g.key === like.key) : this.#groups[0]!;
		if (!group) {
			group = { ...like, count: 0 };
			insertGroup(this.#groups, group, descending(this.#compiled));
			this.#starts.set(group, 0);
		}
		return { group, start: this.#starts.get(group)! };
	}
	#gap(group: Group, index: number): number[] {
		let gaps = this.#gaps.get(group);
		if (!gaps) this.#gaps.set(group, (gaps = new Map()));
		let gap = gaps.get(index);
		if (!gap) gaps.set(index, (gap = []));
		return gap;
	}
	/** Last in the gap before the row that is `index` in the group. */
	at(group: Group, index: number, id: number): void {
		const gap = this.#gap(group, index);
		gap.push(id);
		this.#placed.set(id, { group, gap });
	}
	atStart(like: Group, id: number): void {
		const { group } = this.group(like);
		const gap = this.#gap(group, 0);
		gap.unshift(id);
		this.#placed.set(id, { group, gap });
	}
	atEnd(like: Group, id: number): void {
		const { group } = this.group(like);
		this.at(group, group.count, id);
	}
	#staying(anchor: number): { group: Group; index: number } | undefined {
		const whole = this.rest.indexOf(anchor);
		if (whole < 0) return undefined;
		for (const group of this.#groups) {
			const start = this.#starts.get(group)!;
			if (whole >= start && whole < start + group.count) return { group, index: whole - start };
		}
		throw new Error("a row is in no group");
	}
	groupKeyOf(anchor: number): string | undefined {
		return (this.#placed.get(anchor) ?? this.#staying(anchor))?.group.key;
	}
	/** Right behind `anchor`, which is there. */
	behind(anchor: number, id: number): void {
		const placed = this.#placed.get(anchor);
		if (placed) {
			placed.gap.splice(placed.gap.lastIndexOf(anchor) + 1, 0, id);
			this.#placed.set(id, placed);
			return;
		}
		const { group, index } = this.#staying(anchor)!;
		const gap = this.#gap(group, index + 1);
		gap.unshift(id);
		this.#placed.set(id, { group, gap });
	}
	/** Right before `anchor`, which is there. */
	before(anchor: number, id: number): void {
		const placed = this.#placed.get(anchor);
		if (placed) {
			placed.gap.splice(placed.gap.indexOf(anchor), 0, id);
			this.#placed.set(id, placed);
			return;
		}
		const { group, index } = this.#staying(anchor)!;
		this.at(group, index, id);
	}

	build(): Order {
		const ids = new Uint32Array(this.rest.length + this.#placed.size);
		let n = 0;
		const groups = this.#groups.map((group) => {
			const start = this.#starts.get(group)!;
			const from = n;
			let taken = 0;
			for (const [index, gap] of [...(this.#gaps.get(group) ?? [])].sort(([a], [b]) => a - b)) {
				ids.set(this.rest.subarray(start + taken, start + index), n);
				n += index - taken;
				taken = index;
				for (const id of gap) ids[n++] = id;
			}
			ids.set(this.rest.subarray(start + taken, start + group.count), n);
			n += group.count - taken;
			return { ...group, count: n - from };
		});
		return { ids, groups: settledGroups(groups, this.#compiled), grouped: this.#grouped };
	}
}

/** Of all rows, their order, and their groups, in 64 bits. Row ids are never used again, so it means the same after an eviction. */
export function digestOf({ ids, groups, grouped }: Order): string {
	let [a, b] = [0xdeadbeef, 0x41c6ce57];
	const add = (n: number) => {
		a = Math.imul(a ^ n, 2654435761);
		a ^= a >>> 15;
		b = Math.imul(b ^ n, 1597334677);
		b ^= b >>> 13;
	};
	for (const id of ids) add(id);
	add(ids.length);
	if (grouped) {
		for (const { key, count } of groups) {
			for (let i = 0; i < key.length; i++) add(key.charCodeAt(i));
			add(-1);
			add(count);
		}
	}
	return (a >>> 0).toString(36) + (b >>> 0).toString(36).padStart(7, "0");
}

export function placeAt(order: Order, whole: number): Place {
	let start = 0;
	for (const group of order.groups) {
		if (whole < start + group.count) return { group, index: whole - start, whole };
		start += group.count;
	}
	throw new Error(`index ${whole} is outside the query`);
}
export function placeOf(order: Order, id: number): Place | undefined {
	const whole = order.ids.indexOf(id);
	return whole < 0 ? undefined : placeAt(order, whole);
}
/** Where the rows of a group, or all, are in `ids`. */
export function spanOf(order: Order, groupKey: string | undefined): { start: number; count: number } | undefined {
	if (groupKey === undefined) return { start: 0, count: order.ids.length };
	if (!order.grouped) return undefined;
	let start = 0;
	for (const group of order.groups) {
		if (group.key === groupKey) return { start, count: group.count };
		start += group.count;
	}
	return undefined;
}

/**
 * The rows of `changed` that are not at the same place in both orders, or only in one. All other rows must be in both, in one order.
 * Rows between the same two unchanged neighbours count as moved only as far as needed to explain their order.
 */
export function displaced(a: Order, b: Order, changed: ReadonlySet<number>): Set<number> {
	const result = new Set<number>();
	if (changed.size === 0) return result;
	const slots = (order: Order) => {
		const found = new Map<number, { slot: number; key: string; position: number }>();
		let [group, end] = [0, order.groups[0]?.count ?? 0];
		for (const [i, position] of positionsOf(order.ids, changed).entries()) {
			while (position >= end) end += order.groups[++group]!.count;
			found.set(order.ids[position]!, { slot: position - i, key: order.groups[group]!.key, position });
		}
		return found;
	};
	const [before, after] = [slots(a), slots(b)];
	const staying: { id: number; position: number }[] = [];
	for (const [id, { slot, key }] of before) {
		const there = after.get(id);
		if (there && there.slot === slot && there.key === key) staying.push({ id, position: there.position });
		else result.add(id);
	}
	for (const id of after.keys()) if (!before.has(id)) result.add(id);
	const keep = longestRise(staying.map((row) => row.position));
	for (const [i, { id }] of staying.entries()) if (!keep.has(i)) result.add(id);
	return result;
}
/** Indices of a longest increasing subsequence. */
function longestRise(values: readonly number[]): Set<number> {
	const ends: number[] = [];
	const previous = new Int32Array(values.length);
	for (const [i, value] of values.entries()) {
		let [low, high] = [0, ends.length];
		while (low < high) {
			const middle = (low + high) >> 1;
			if (values[ends[middle]!]! < value) low = middle + 1;
			else high = middle;
		}
		previous[i] = low > 0 ? ends[low - 1]! : -1;
		ends[low] = i;
	}
	const kept = new Set<number>();
	for (let i = ends.at(-1) ?? -1; i >= 0; i = previous[i]!) kept.add(i);
	return kept;
}

export interface Splice {
	groupKey: string;
	index: number;
	removed: number;
	inserted: number;
}
/** How `b` comes out of `a` when only rows of `changed` went, came, or moved. */
export function splicesBetween(a: Order, b: Order, changed: ReadonlySet<number>): Splice[] {
	const splices: Splice[] = [];
	const keys = [...a.groups.filter((group) => !b.groups.some((other) => other.key === group.key)), ...b.groups].map((group) => group.key);
	for (const groupKey of keys) {
		const part = (order: Order) => {
			const span = order.grouped ? spanOf(order, groupKey) : spanOf(order, undefined);
			return span ? order.ids.subarray(span.start, span.start + span.count) : new Uint32Array(0);
		};
		const [old, next] = [part(a), part(b)];
		let [i, j] = [0, 0];
		while (i < old.length || j < next.length) {
			const [fromOld, fromNext] = [i, j];
			while (i < old.length && changed.has(old[i]!)) i++;
			while (j < next.length && changed.has(next[j]!)) j++;
			const [removed, inserted] = [i - fromOld, j - fromNext];
			let equal = removed === inserted;
			for (let k = 0; equal && k < removed; k++) equal = old[fromOld + k] === next[fromNext + k];
			if (!equal) splices.push({ groupKey, index: fromNext, removed, inserted });
			if (i < old.length || j < next.length) {
				if (old[i] !== next[j]) throw new Error("a row moved that did not change");
				i++;
				j++;
			}
		}
	}
	return splices;
}
