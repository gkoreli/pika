/** Writes the content of an old state into the live document as new edits, leaving equal parts and their anchors alone. */
import * as Y from "yjs";
import type { RootKind } from "./module.ts";
import { replaceText } from "./text.ts";

type Shared = Y.Text | Y.Map<unknown> | Y.Array<unknown>;

export function rootOf(doc: Y.Doc, name: string, kind: RootKind): Shared {
	if (kind === "text") return doc.getText(name);
	return kind === "map" ? doc.getMap(name) : doc.getArray(name);
}

function plain(value: unknown): unknown {
	if (value instanceof Y.Text) return { text: value.toDelta() };
	if (value instanceof Y.Map) return { map: Object.fromEntries([...value.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, plain(v)])) };
	if (value instanceof Y.Array) return { array: value.toArray().map(plain) };
	if (value instanceof Y.AbstractType) throw new Error(`cannot restore a ${value.constructor.name}`);
	return { value };
}
const same = (a: unknown, b: unknown) => JSON.stringify(plain(a)) === JSON.stringify(plain(b));

function copyOf(value: unknown): unknown {
	return value instanceof Y.AbstractType ? value.clone() : structuredClone(value);
}

function isPlainText(text: Y.Text): boolean {
	return (text.toDelta() as { insert: unknown; attributes?: unknown }[]).every((d) => typeof d.insert === "string" && !d.attributes);
}

function copyInto(live: unknown, old: unknown): boolean {
	if (same(live, old)) return true;
	if (live instanceof Y.Text && old instanceof Y.Text) {
		if (isPlainText(live) && isPlainText(old)) replaceText(live, 0, live.length, old.toString());
		else {
			live.delete(0, live.length);
			live.applyDelta(old.toDelta());
		}
		return true;
	}
	if (live instanceof Y.Map && old instanceof Y.Map) {
		for (const key of [...live.keys()]) if (!old.has(key)) live.delete(key);
		for (const [key, value] of old.entries()) {
			if (!live.has(key) || !copyInto(live.get(key), value)) live.set(key, copyOf(value));
		}
		return true;
	}
	if (live instanceof Y.Array && old instanceof Y.Array) {
		const now = live.toArray();
		const then = old.toArray();
		let start = 0;
		while (start < now.length && start < then.length && same(now[start], then[start])) start++;
		let end = 0;
		while (end < now.length - start && end < then.length - start && same(now[now.length - 1 - end], then[then.length - 1 - end])) end++;
		const removed = now.length - start - end;
		if (removed > 0) live.delete(start, removed);
		const added = then.slice(start, then.length - end).map(copyOf);
		if (added.length > 0) live.insert(start, added);
		return true;
	}
	return false;
}

export function restoreContent(live: Y.Doc, old: Y.Doc, roots: Readonly<Record<string, RootKind>>): void {
	for (const [name, kind] of Object.entries(roots)) copyInto(rootOf(live, name, kind), rootOf(old, name, kind));
}
