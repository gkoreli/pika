/** Helpers to keep an open Yjs document usable after another tab wipes unconfirmed local edits via `outbox.removeAll`. */
import * as Y from "yjs";

/** Picks a random uint32 Yjs clientID not yet present in `doc.store`. */
export function freshClientId(doc: Y.Doc): number {
	let id = (Math.floor(Math.random() * 0x7ffffffe) + 1) >>> 0;
	while (id === doc.clientID || doc.store.clients.has(id)) {
		id = ((id + 1) % 0x7fffffff) || 1;
	}
	return id;
}

/** Returns the next clock for `clientId` in `doc.store` (0 when absent). */
export function currentClockOf(doc: Y.Doc, clientId: number): number {
	const list = doc.store.clients.get(clientId);
	if (!list || list.length === 0) return 0;
	const last = list[list.length - 1]!;
	return last.id.clock + last.length;
}

/** Records confirmed `(client -> nextClock)` bounds from an encoded Yjs update. */
export function observeConfirmedClocks(confirmed: Map<number, number>, update: Uint8Array): void {
	const { to } = Y.parseUpdateMeta(update);
	for (const [client, clock] of to) {
		const prev = confirmed.get(client) ?? 0;
		if (clock > prev) confirmed.set(client, clock);
	}
}

function isWipedId(id: Y.ID | null, wiped: ReadonlyMap<number, number>): boolean {
	if (!id) return false;
	const minClock = wiped.get(id.client);
	return minClock !== undefined && id.clock >= minClock;
}

/**
 * Re-encodes `update` so it never references or resurrects structs in `wiped` (`client -> firstWipedClock`):
 * - Drops any struct whose own `id` falls in `wiped` (for full-state snapshots / bases).
 * - Rewrites any remaining item's `origin` / `rightOrigin` by walking past wiped neighbors in `doc.store`.
 * - Drops any `DeleteSet` range falling in `wiped`.
 * Returns `update` untouched when `wiped` is empty or nothing in `update` touches `wiped`.
 */
export function rewriteUpdatePastWiped(doc: Y.Doc, update: Uint8Array, wiped: ReadonlyMap<number, number>): Uint8Array {
	if (wiped.size === 0) return update;
	const { structs, ds } = Y.decodeUpdate(update);
	let touched = false;
	for (const s of structs) {
		if (isWipedId(s.id, wiped)) {
			touched = true;
			break;
		}
		if (s instanceof Y.Item && (isWipedId(s.origin, wiped) || isWipedId(s.rightOrigin, wiped))) {
			touched = true;
			break;
		}
	}
	if (!touched) {
		for (const client of ds.clients.keys()) {
			if (wiped.has(client)) {
				touched = true;
				break;
			}
		}
	}
	if (!touched) return update;

	const safeGetItem = (id: Y.ID): Y.AbstractStruct | undefined => {
		const structs = doc.store.clients.get(id.client);
		if (!structs || structs.length === 0) return undefined;
		const last = structs[structs.length - 1]!;
		if (id.clock >= last.id.clock + last.length) return undefined;
		return Y.getItem(doc.store, id);
	};
	const walkLeft = (id: Y.ID | null): Y.ID | null => {
		let cur = id;
		while (cur && isWipedId(cur, wiped)) {
			const item = safeGetItem(cur);
			const left = item instanceof Y.Item ? item.left : null;
			cur = left ? Y.createID(left.id.client, left.id.clock + left.length - 1) : null;
		}
		return cur;
	};
	const walkRight = (id: Y.ID | null): Y.ID | null => {
		let cur = id;
		while (cur && isWipedId(cur, wiped)) {
			const item = safeGetItem(cur);
			const right = item instanceof Y.Item ? item.right : null;
			cur = right ? right.id : null;
		}
		return cur;
	};
	const resolveParent = (s: Y.Item): { parent: Y.AbstractType<unknown> | Y.ID | string | null; parentSub: string | null } => {
		if (s.parent !== null) return { parent: s.parent, parentSub: s.parentSub };
		const live = safeGetItem(s.id);
		if (!(live instanceof Y.Item) || !live.parent) return { parent: null, parentSub: s.parentSub };
		if (live.parent instanceof Y.AbstractType) {
			return {
				parent: live.parent._item ? live.parent._item.id : Y.findRootTypeKey(live.parent),
				parentSub: live.parentSub ?? s.parentSub,
			};
		}
		return { parent: live.parent, parentSub: live.parentSub ?? s.parentSub };
	};

	const byClient = new Map<number, Y.AbstractStruct[]>();
	for (const s of structs) {
		if (isWipedId(s.id, wiped)) continue;
		if (s instanceof Y.Item && s.parent instanceof Y.ID && isWipedId(s.parent, wiped)) continue;
		const list = byClient.get(s.id.client);
		if (list) list.push(s);
		else byClient.set(s.id.client, [s]);
	}

	const encoder = new Y.UpdateEncoderV1();
	encoder.writeClient(byClient.size);
	for (const [client, list] of byClient) {
		// Insert Y.Skip structs if filtering created a clock gap within a client's run.
		const contiguous: Y.AbstractStruct[] = [];
		let expectedClock = list[0]!.id.clock;
		for (const s of list) {
			if (s.id.clock > expectedClock) {
				contiguous.push(new Y.Skip(Y.createID(client, expectedClock), s.id.clock - expectedClock));
			}
			contiguous.push(s);
			expectedClock = s.id.clock + s.length;
		}
		encoder.writeClient(contiguous.length);
		encoder.writeClient(client);
		encoder.writeClient(contiguous[0]!.id.clock);
		for (const s of contiguous) {
			if (s instanceof Y.Item) {
				const orig = walkLeft(s.origin);
				const rorig = walkRight(s.rightOrigin);
				const { parent, parentSub } = orig === null && rorig === null ? resolveParent(s) : { parent: s.parent, parentSub: s.parentSub };
				const clone = new Y.Item(
					s.id,
					null,
					orig,
					null,
					rorig,
					parent as Y.AbstractType<unknown> | Y.ID | null,
					parentSub,
					s.content,
				);
				clone.write(encoder, 0);
			} else if (s instanceof Y.GC || s instanceof Y.Skip) {
				s.write(encoder, 0);
			} else {
				s.write(encoder, 0, 0);
			}
		}
	}

	const filteredDs = new Map<number, { clock: number; len: number }[]>();
	for (const [client, items] of ds.clients) {
		const minClock = wiped.get(client);
		if (minClock === undefined) {
			filteredDs.set(client, items);
		} else {
			const kept: { clock: number; len: number }[] = [];
			for (const di of items) {
				if (di.clock >= minClock) continue;
				const len = Math.min(di.len, minClock - di.clock);
				if (len > 0) kept.push({ clock: di.clock, len });
			}
			if (kept.length > 0) filteredDs.set(client, kept);
		}
	}
	encoder.writeClient(filteredDs.size);
	for (const [client, items] of filteredDs) {
		encoder.resetDsCurVal();
		encoder.writeClient(client);
		encoder.writeClient(items.length);
		for (const di of items) {
			encoder.writeDsClock(di.clock);
			encoder.writeDsLen(di.len);
		}
	}
	return encoder.toUint8Array();
}
