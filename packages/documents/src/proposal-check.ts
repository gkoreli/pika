/** A proposed edit is the update event of one private transaction. Its snapshot
 * describes what the author saw, including characters already deleted then. */
import * as Y from "yjs";
import type { DocumentTypeModule } from "./module.ts";
import type { ProposalPlace } from "./types.ts";
import { rootOf } from "./restore.ts";

export interface ProposalPatch {
	base: Uint8Array;
	update: Uint8Array;
}
type Model = Pick<DocumentTypeModule, "roots" | "validate" | "proposalPlace">;
export type ProposalCheck = { ok: true; place?: ProposalPlace } | { ok: false; why: string };

export function forkDocument(live: Y.Doc, model: Model): Y.Doc {
	const doc = new Y.Doc({ gc: false });
	for (const [key, kind] of Object.entries(model.roots)) rootOf(doc, key, kind);
	Y.applyUpdate(doc, Y.encodeStateAsUpdate(live));
	// Concurrent insertions into the same gap sort by client id. A whole
	// paragraph must follow the owner's continuation of the preceding line.
	doc.clientID += 2 ** 32;
	while (doc.store.clients.has(doc.clientID)) doc.clientID++;
	return doc;
}

export function proposalIds(bytes: Uint8Array) {
	const { structs, ds } = Y.decodeUpdate(bytes);
	const added = Y.createDeleteSet();
	const depends = new Set(ds.clients.keys());
	for (const s of structs) {
		if (s instanceof Y.Skip) continue;
		const runs = added.clients.get(s.id.client) ?? [];
		runs.push({ clock: s.id.clock, len: s.length });
		added.clients.set(s.id.client, runs);
		if (s instanceof Y.Item) {
			for (const id of [s.origin, s.rightOrigin, s.parent instanceof Y.ID ? s.parent : null]) if (id) depends.add(id.client);
		}
	}
	for (const id of added.clients.keys()) depends.delete(id);
	return { added, removed: ds, depends };
}

const MISSING = "The place this proposal changes was deleted.";
const CHANGED = "The content it replaces has changed.";
const NEAR = "The text has changed.";

type Origin = "added" | "removed" | "later" | "original" | "ignored";
function sequence(parent: Y.AbstractType<unknown>, origin: (item: Y.Item) => Origin) {
	const text = parent instanceof Y.Text;
	// null means no neighbor at that edge, false means one that is still there.
	const gap = (leftLost: boolean | null) => ({
		leftLost,
		inserted: false,
		removed: false,
		before: false,
		after: false,
		lineBreak: false,
		words: "",
	});
	let between = gap(null);
	function problem(rightLost: boolean | null) {
		const { leftLost, inserted, removed, before, after, words } = between;
		if (removed && text && (before || after || leftLost || rightLost)) return NEAR;
		if (!inserted) return;
		if ((leftLost || rightLost) && leftLost !== false && rightLost !== false) return MISSING;
		if (text && between.lineBreak) return NEAR;
		if (text && ((before && !words.startsWith("\n")) || (after && !words.endsWith("\n")))) return NEAR;
	}
	for (let item = parent._start; item; item = item.right) {
		switch (origin(item)) {
			case "original": {
				const why = problem(item.deleted);
				if (why) return why;
				between = gap(item.deleted);
				break;
			}
			case "added":
				between.inserted = true;
				if (item.content instanceof Y.ContentString) between.words += item.content.str;
				break;
			case "removed":
				between.removed = true;
				break;
			case "later":
				if (!item.deleted) {
					if (item.content instanceof Y.ContentString && item.content.str.includes("\n")) between.lineBreak = true;
					if (between.inserted) between.after = true;
					else between.before = true;
				}
				break;
		}
	}
	return problem(null);
}

/** Only inspects a disposable copy. Splitting merged runs at the snapshot
 * boundary matters when the owner continues typing with the same client. */
function inspect(doc: Y.Doc, patch: ProposalPatch): string | undefined {
	const { added, removed } = proposalIds(patch.update);
	const snap = Y.decodeSnapshot(patch.base);
	for (const id of added.clients.keys()) if (doc.store.clients.has(id)) return CHANGED;
	let gone = false;
	doc.transact((tr) => {
		Y.iterateDeletedStructs(tr, removed, (s) => {
			if (s.deleted && !Y.isDeleted(added, s.id)) gone = true;
		});
	});
	if (gone) return CHANGED;
	Y.applyUpdate(doc, patch.update);
	if (doc.store.pendingStructs || doc.store.pendingDs) return MISSING;
	const origin = (item: Y.Item): Origin => {
		if (Y.isDeleted(added, item.id)) return Y.isDeleted(removed, item.id) ? "ignored" : "added";
		if (Y.isDeleted(removed, item.id)) return "removed";
		if (item.id.clock >= (snap.sv.get(item.id.client) ?? 0)) return "later";
		return Y.isDeleted(snap.ds, item.id) ? "ignored" : "original";
	};
	return doc.transact((tr) => {
		for (const [client, clock] of snap.sv) {
			if (clock && clock < Y.getState(doc.store, client)) Y.getItemCleanStart(tr, Y.createID(client, clock));
		}
		Y.iterateDeletedStructs(tr, snap.ds, () => {});
		const touched = new Set<Y.Item>();
		const include = (s: Y.GC | Y.Item) => {
			if (s instanceof Y.Item) touched.add(s);
		};
		Y.iterateDeletedStructs(tr, added, include);
		Y.iterateDeletedStructs(tr, removed, include);
		const parents = new Set<Y.AbstractType<unknown>>();
		let effect = false;
		for (const item of touched) {
			const parent = item.parent as Y.AbstractType<unknown> | null;
			if (!parent) return MISSING;
			if (parent._item && touched.has(parent._item)) continue;
			for (let p = parent._item; p; p = (p.parent as Y.AbstractType<unknown>)._item) if (p.deleted) return MISSING;
			const kind = origin(item);
			if (kind === "ignored") continue;
			effect = true;
			if (kind === "added" && item.deleted) return CHANGED;
			if (kind === "removed" && item.content instanceof Y.ContentType) {
				// Deleting the container would also delete any later descendants.
				const queue = [item.content.type];
				for (const type of queue) {
					const nested = (child: Y.Item) => {
						if (child.content instanceof Y.ContentType) queue.push(child.content.type);
						return origin(child) === "later";
					};
					for (let i = type._start; i; i = i.right) if (nested(i)) return CHANGED;
					for (const i of type._map.values()) if (nested(i)) return CHANGED;
				}
			}
			if (item.parentSub !== null) {
				for (let i = parent._map.get(item.parentSub) ?? null; i; i = i.left) if (origin(i) === "later") return CHANGED;
			} else parents.add(parent);
		}
		if (!effect) return "The proposal has no remaining effect.";
		for (const parent of parents) {
			const why = sequence(parent, origin);
			if (why) return why;
		}
		return;
	});
}

export function checkProposal(live: Y.Doc, patch: ProposalPatch, model: Model, withPlace = false): ProposalCheck {
	const doc = forkDocument(live, model);
	try {
		const why = inspect(doc, patch);
		if (why) return { ok: false, why };
		const problems = model.validate(doc);
		if (problems.length) {
			const prior = model.validate(live).slice();
			for (const message of problems) {
				const i = prior.indexOf(message);
				if (i < 0) return { ok: false, why: message };
				prior.splice(i, 1);
			}
		}
		// A neighbour elsewhere in the paragraph may have changed. Describe
		// the actual result, so the preview never strikes the owner's new text.
		const place = withPlace && model.proposalPlace?.(live, doc);
		return { ok: true, ...(place && { place }) };
	} finally {
		doc.destroy();
	}
}
