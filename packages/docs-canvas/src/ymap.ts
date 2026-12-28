import * as Y from "yjs";
import { byOrder, newId, ordersBetween, type Random } from "./order.ts";
import { readRich, updateRich } from "./text/rich.ts";

/** Reads and writes that every canvas document needs: flat maps of fields, and maps of entries with an order key. */
export type YMap = Y.Map<any>;

/**
 * `count` keys for the place after `after` (null: at the front, undefined: at the end), ignoring `moving`.
 * Two clients can write the same key at once. Nothing fits between such a pair, so `rekey` moves the second one up.
 */
export function keysAfter(
	list: { id: string; order: string }[],
	after: string | null | undefined,
	count: number,
	rekey: (id: string, order: string) => void,
	random?: Random,
	moving: ReadonlySet<string> = new Set(),
): string[] {
	const rest = list.filter((entry) => !moving.has(entry.id));
	if (after === undefined) return ordersBetween(rest.at(-1)?.order ?? null, null, count, random);
	if (after === null) return ordersBetween(null, rest[0]?.order ?? null, count, random);
	const index = rest.findIndex((entry) => entry.id === after);
	if (index === -1) throw new Error(`Cannot place anything after "${after}": it is not there`);
	const low = rest[index]!.order;
	const above = rest.slice(index + 1);
	const tied = above.filter((entry) => entry.order === low);
	const keys = ordersBetween(low, above[tied.length]?.order ?? null, count + tied.length, random);
	tied.forEach((entry, i) => rekey(entry.id, keys[count + i]!));
	return keys.slice(0, count);
}

export const rekeyIn =
	(maps: Y.Map<YMap>) =>
	(id: string, order: string): void => {
		maps.get(id)!.set("order", order);
	};

/** `null` removes the field, so that the element falls back to its layout or default. */
export function setField(el: YMap, key: string, value: unknown): void {
	if (value === null || value === undefined) {
		if (el.has(key)) el.delete(key);
	} else if (JSON.stringify(el.get(key)) !== JSON.stringify(value)) el.set(key, value);
}

export function insertEntry(
	map: YMap,
	prefix: string,
	after: string | null | undefined,
	value: Record<string, unknown>,
	random?: Random,
): string {
	const list = [...map].map(([id, entry]) => ({ id, order: (entry as { order: string }).order })).sort(byOrder);
	const id = newId(prefix, (key) => map.has(key), random);
	const [order] = keysAfter(list, after, 1, (tied, key) => map.set(tied, { ...map.get(tied), order: key }), random);
	map.set(id, { ...value, order });
	return id;
}

export const patchEntry = (map: YMap, id: string, patch: Record<string, unknown>): void => {
	const now = map.get(id);
	if (!now) throw new Error(`No entry "${id}"`);
	map.set(id, { ...now, ...patch });
};

export function rawFields(el: YMap): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of el) {
		if (value instanceof Y.Text) out[key] = readRich(value);
		else if (value instanceof Y.Map) out[key] = Object.fromEntries([...value].map(([k, v]) => [k, v instanceof Y.Text ? readRich(v) : v]));
		else out[key] = value;
	}
	return out;
}

function copyOf(value: unknown): unknown {
	return value instanceof Y.AbstractType ? value.clone() : value;
}

export function copyInto(live: Y.Map<unknown>, old: Y.Map<unknown>): void {
	for (const key of [...live.keys()]) if (!old.has(key)) live.delete(key);
	for (const [key, value] of old) {
		const now = live.get(key);
		// Texts are edited word by word, so that comments on words that did not change stay where they are.
		if (now instanceof Y.Text && value instanceof Y.Text) updateRich(now, readRich(value));
		else if (now instanceof Y.Map && value instanceof Y.Map) copyInto(now, value);
		else if (value instanceof Y.AbstractType || JSON.stringify(now) !== JSON.stringify(value)) live.set(key, copyOf(value));
	}
}
