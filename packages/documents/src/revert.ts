/**
 * Undoes one earlier change of a document and keeps everything written since.
 *
 * The history is replayed into a scratch document that forgets nothing, up to the change, then the change under a tracked
 * origin, then the rest. Yjs can then undo exactly that change. Undoing blindly would mix text ("ALPHA" -> "BRAVO" ->
 * "CHARLIE", undo the first: "ALPHACHARLIE"), so the places the change touched are checked first, and when somebody
 * worked on them since, the whole revert is refused.
 */
import * as Y from "yjs";
import type { RootKind } from "./module.ts";
import { rootOf } from "./restore.ts";
import { renewAnchors } from "./text.ts";

export interface RevertInput {
	/** A state from before the change. */
	base: Uint8Array;
	/** All updates after `base`, oldest first. */
	updates: Iterable<{ bytes: Uint8Array; isChange: boolean }>;
	roots: Readonly<Record<string, RootKind>>;
	/** State vector of the live document. */
	liveVector: Uint8Array;
}
export type RevertOutcome = { ok: true; update: Uint8Array } | { ok: false; detail: string };

type DeleteSet = ReturnType<typeof Y.createDeleteSetFromStructStore>;
type SequenceState = { inserted: boolean; removed: boolean; lost: boolean; foreign: boolean; edgeLost: boolean };

const OVERWRITTEN = "The content this change wrote has been changed since";
const NEARBY = "Somebody edited the same place since this change";

export function revertChange(input: RevertInput): RevertOutcome {
	const scratch = new Y.Doc({ gc: false });
	try {
		Y.applyUpdate(scratch, input.base);
		const scope = Object.entries(input.roots).map(([name, kind]) => rootOf(scratch, name, kind));
		const tracked = {};
		const undo = new Y.UndoManager([...scope, scratch.getMap("pika.anchors")] as Y.AbstractType<unknown>[], {
			trackedOrigins: new Set([tracked]),
			captureTimeout: 0,
		});
		let after: { vector: Map<number, number>; deleted: DeleteSet } | undefined;
		for (const { bytes, isChange } of input.updates) {
			Y.applyUpdate(scratch, bytes, isChange ? tracked : "other");
			if (isChange) after = { vector: stateOf(scratch), deleted: Y.createDeleteSetFromStructStore(scratch.store) };
		}
		if (!after) throw new Error("the change is not part of the given history");
		const step = undo.undoStack[0] as unknown as { insertions: DeleteSet; deletions: DeleteSet } | undefined;
		if (!step || undo.undoStack.length !== 1) return { ok: false, detail: "This change left nothing to undo" };

		const { vector, deleted } = after;
		let problem: string | undefined;
		scratch.transact((transaction) => {
			problem = findConflict(transaction, step.insertions, step.deletions, vector, deleted, scratch);
		}, "other");
		if (problem) return { ok: false, detail: problem };
		undo.undo();
		scratch.transact(() => renewAnchors(scratch), "other");
		return { ok: true, update: Y.encodeStateAsUpdate(scratch, input.liveVector) };
	} finally {
		scratch.destroy();
	}
}

function stateOf(doc: Y.Doc): Map<number, number> {
	return Y.decodeStateVector(Y.encodeStateVector(doc));
}

function findConflict(
	transaction: Y.Transaction,
	insertions: DeleteSet,
	deletions: DeleteSet,
	vectorAfter: Map<number, number>,
	deletedAfter: DeleteSet,
	doc: Y.Doc,
): string | undefined {
	const anchors: unknown = doc.getMap("pika.anchors");
	const items = new Set<Y.Item>();
	const collect = (struct: Y.Item | Y.GC) => {
		if (struct instanceof Y.Item && struct.parent !== anchors) items.add(struct);
	};
	// Also splits stored runs at the borders of the change, so that every item below belongs to it entirely or not at all.
	Y.iterateDeletedStructs(transaction, insertions, collect);
	Y.iterateDeletedStructs(transaction, deletions, collect);

	const isInserted = (item: Y.Item) => Y.isDeleted(insertions, item.id);
	const isRemoved = (item: Y.Item) => Y.isDeleted(deletions, item.id) && !isInserted(item);
	const isLater = (item: Y.Item) => item.id.clock >= (vectorAfter.get(item.id.client) ?? 0);
	const wasLive = (item: Y.Item) => !isLater(item) && !Y.isDeleted(deletedAfter, item.id);

	const parents = new Set<Y.AbstractType<unknown>>();
	let effect = false;
	for (const item of items) {
		const parent = item.parent as Y.AbstractType<unknown>;
		// Content of something the change itself added or removed is judged with that container.
		if (parent._item && items.has(parent._item)) continue;
		if (isInserted(item) && !wasLive(item)) continue; // written and removed again by the change itself
		if (isInserted(item) && !item.deleted) {
			effect = true;
			if (item.content instanceof Y.ContentType && hasLaterContent(item.content.type, isLater)) return NEARBY;
		}
		if (item.parentSub !== null) {
			const current = parent._map.get(item.parentSub);
			if (isInserted(item) && item.deleted) return OVERWRITTEN;
			if (isRemoved(item)) {
				effect = true;
				if (current && !current.deleted && !isInserted(current)) return OVERWRITTEN;
			}
			continue;
		}
		if (isRemoved(item)) effect = true;
		parents.add(parent);
	}
	for (const parent of parents) {
		const problem = checkSequence(parent, { isInserted, isRemoved, isLater, wasLive });
		if (problem) return problem;
	}
	return effect ? undefined : OVERWRITTEN;
}

function hasLaterContent(type: Y.AbstractType<unknown>, isLater: (item: Y.Item) => boolean): boolean {
	const check = (item: Y.Item): boolean =>
		!item.deleted && (isLater(item) || (item.content instanceof Y.ContentType && hasLaterContent(item.content.type, isLater)));
	for (let item = type._start; item; item = item.right) if (check(item)) return true;
	for (const item of type._map.values()) if (check(item)) return true;
	return false;
}

/** Looks at each gap between content that was there before and after the change, and is not part of it. */
function checkSequence(
	parent: Y.AbstractType<unknown>,
	is: Record<"isInserted" | "isRemoved" | "isLater" | "wasLive", (item: Y.Item) => boolean>,
): string | undefined {
	const isText = parent instanceof Y.Text;
	const fresh = (edgeLost: boolean): SequenceState => ({ inserted: false, removed: false, lost: false, foreign: false, edgeLost });
	const verdict = (gap: SequenceState): string | undefined => {
		if (!gap.removed) return undefined;
		if (gap.lost) return OVERWRITTEN;
		return isText && (gap.foreign || gap.edgeLost) ? NEARBY : undefined;
	};
	let gap = fresh(false);
	for (let item = parent._start; item; item = item.right) {
		if (is.isInserted(item)) {
			if (is.wasLive(item)) {
				gap.inserted = true;
				if (item.deleted) gap.lost = true;
			}
		} else if (is.isRemoved(item)) gap.removed = true;
		else if (is.isLater(item)) {
			if (!item.deleted) gap.foreign = true;
		} else if (is.wasLive(item)) {
			// An unchanged neighbour closes the gap. If it was deleted later, its place no longer has its context.
			gap.edgeLost ||= item.deleted;
			const problem = verdict(gap);
			if (problem) return problem;
			gap = fresh(item.deleted);
		}
	}
	return verdict(gap);
}
