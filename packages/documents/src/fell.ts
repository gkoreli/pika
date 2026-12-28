/** Detects owner-written Y.Text strings that fell into a deleted container when a Yjs update is applied. */
import * as Y from "yjs";

export interface FallenRun {
	readonly text: string;
	readonly origin?: string;
	readonly tail: string;
	readonly refs: Y.ID[];
}

const idKey = (id: Y.ID): string => `${id.client}:${id.clock}`;

/** Returns inserted string runs whose structs became GC and were not deleted by the same update. */
export function fallenInUpdate(doc: Y.Doc, decoded: ReturnType<typeof Y.decodeUpdate>, before: Map<number, number>): FallenRun[] {
	const ownItems = new Map<string, Y.Item>();
	for (const s of decoded.structs) if (s instanceof Y.Item) ownItems.set(idKey(s.id), s);
	const isOwn = (id: Y.ID | null | undefined): Y.Item | undefined => {
		if (!id) return undefined;
		const exact = ownItems.get(idKey(id));
		if (exact) return exact;
		for (const s of decoded.structs) {
			if (s instanceof Y.Item && s.id.client === id.client && s.id.clock <= id.clock && id.clock < s.id.clock + s.length) return s;
		}
		return undefined;
	};
	const refsOf = (struct: Y.Item): Y.ID[] => {
		const found = new Map<string, Y.ID>();
		const seen = new Set<Y.Item>();
		let cur: Y.Item | undefined = struct;
		while (cur && !seen.has(cur)) {
			seen.add(cur);
			const parentId: Y.ID | null = cur.parent instanceof Y.ID ? cur.parent : null;
			for (const id of [parentId, cur.origin, cur.rightOrigin]) {
				if (id && !isOwn(id)) found.set(idKey(id), id);
			}
			cur = isOwn(parentId) ?? isOwn(cur.origin) ?? isOwn(cur.rightOrigin);
		}
		return [...found.values()];
	};
	const runs: FallenRun[] = [];
	const byTail = new Map<string, number>();
	for (const struct of decoded.structs) {
		if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentString)) continue;
		const { client, clock } = struct.id;
		const start = Math.max(clock, before.get(client) ?? 0);
		const end = Math.min(clock + struct.length, Y.getState(doc.store, client));
		if (start >= end) continue;
		let runStart = -1;
		let text = "";
		const flush = (runEnd: number) => {
			if (runStart < 0) return;
			const origin = runStart === clock ? struct.origin : Y.createID(client, runStart - 1);
			const keptOrigin = origin && !Y.isDeleted(decoded.ds, origin) ? idKey(origin) : undefined;
			const tail = `${client}:${runEnd - 1}`;
			const prevIdx = keptOrigin !== undefined ? byTail.get(keptOrigin) : undefined;
			if (prevIdx !== undefined) {
				const prev = runs[prevIdx]!;
				runs[prevIdx] = { ...prev, text: prev.text + text, tail };
				byTail.delete(keptOrigin!);
				byTail.set(tail, prevIdx);
			} else {
				byTail.set(tail, runs.length);
				runs.push({ text, ...(keptOrigin && { origin: keptOrigin }), tail, refs: refsOf(struct) });
			}
			runStart = -1;
			text = "";
		};
		for (let at = start; at < end; ) {
			const cur = Y.getItem(doc.store, Y.createID(client, at)) as Y.Item | Y.GC;
			const stop = Math.min(end, cur.id.clock + cur.length);
			if (cur instanceof Y.GC) {
				for (; at < stop; at++) {
					if (Y.isDeleted(decoded.ds, Y.createID(client, at))) flush(at);
					else {
						if (runStart < 0) runStart = at;
						text += struct.content.str[at - clock]!;
					}
				}
			} else {
				flush(at);
				at = stop;
			}
		}
		flush(end);
	}
	runs.sort((a, b) => Number(a.origin !== undefined) - Number(b.origin !== undefined));
	return runs;
}
