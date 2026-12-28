/** An agent works on a private projection of the live document. A write is
 * captured from its own transaction, never from a state-vector difference:
 * the latter would also contain deletions from unrelated open proposals. */
import * as Y from "yjs";
import { requireAnchor, requireId } from "./authority-checks.ts";
import { requireEdits } from "./edit-pairs.ts";
import { byteLength, newId } from "./encoding.ts";
import type { AgentOp, ApplyResult, DocumentTypeModule, PlaceDelta, ReadRequest, ReadResult } from "./module.ts";
import { type ByAgent, stagePlaces } from "./placed-draft.ts";
import { checkProposal, forkDocument, proposalIds } from "./proposal-check.ts";
import { proposalParts } from "./proposal-parts.ts";
import { previewPlaces, unpackPlaces } from "./proposal-places.ts";
import { checkRoom, type OpenEdit, type ProposalAnswer, type ProposalStore, recordFor } from "./proposal-store.ts";
import { type CloudEdit, presentProposal, proposalAuthor } from "./proposals.ts";

import { type AgentChange, type AgentRef, DocumentError, DOCUMENT_LIMITS as LIMITS } from "./types.ts";

export interface ProposalRequest {
	agent: AgentRef;
	turnId: string;
	changeId: string;
	ops: AgentOp[];
	proposal?: string;
}

/** Agent reads and edits always begin on the same state. A caller cannot inject a patch or a live update. */
export class ProposalDraft {
	readonly doc: Y.Doc;
	readonly records;
	readonly own = new Map<string, OpenEdit>();
	readonly author: AgentChange["author"];
	readonly outOfDate = new Map<string, OpenEdit>();
	readonly live: Y.Doc;
	readonly module: DocumentTypeModule;
	readonly store: ProposalStore;
	readonly review: boolean;
	constructor(live: Y.Doc, module: DocumentTypeModule, store: ProposalStore, agent: AgentRef, review: boolean) {
		this.live = live;
		this.module = module;
		this.store = store;
		this.review = review;
		this.author = { kind: "agent", agent };
		this.records = store.list();
		this.doc = forkDocument(live, module);
		try {
			for (const record of this.records) {
				if (!this.mine(record)) continue;
				const entry = store.load(record);
				if (module.reviewPlaces) {
					const parts = unpackPlaces(entry.patch);
					const conflicts = review
						? previewPlaces(this.doc, module.reviewPlaces, parts).conflicts
						: module.reviewPlaces.inspect(this.doc, parts);
					if (conflicts.size) this.outOfDate.set(record.id, entry);
					else this.own.set(record.id, entry);
				} else if (checkProposal(this.doc, entry.patch, module).ok) {
					this.own.set(record.id, entry);
					if (review) Y.applyUpdate(this.doc, entry.patch.update);
				} else this.outOfDate.set(record.id, entry);
			}
		} catch (e) {
			this.doc.destroy();
			throw e;
		}
	}
	private mine(edit: CloudEdit) {
		return proposalAuthor(edit.author) === proposalAuthor(this.author);
	}
	read(request: ReadRequest): ReadResult {
		if (request.proposal) {
			const id = requireId(request.proposal);
			const record = this.records.find((e) => e.id === id);
			if (!record) throw new DocumentError("not_found", "This proposal is no longer open.");
			const { anchor: _anchor, ...place } = presentProposal(this.live, this.module, this.store.load(record));
			const title = "Proposal by " + record.author.agent.name + " (not applied)\n";
            if (place.parts) {
                const lines = [title + record.summary + "\n"];
                let bytes = byteLength(lines[0]!);
                for (const [i,part] of place.parts.entries()) {
                    const line = JSON.stringify({ key:part.key, label:part.label, kind:part.kind, why:part.why, current:part.why ? part.current?.text ?? (part.missing ? null : undefined) : undefined, elements:part.elements?.length })+"\n";
                    bytes += byteLength(line);
                    if(bytes>request.maxBytes-64){
                        lines.push((place.parts.length-i)+" more places. Read the document by address.");
                        break;
                    }
                    lines.push(line);
                }
                return {content:lines.join("")};
            }
            return { content: title + JSON.stringify(place) };
		}

		const lines = [
			this.review
				? "Review mode. You see the live document plus your own open proposals. Edits are proposed, not applied."
				: "Direct mode. You see only the live document. New edits apply immediately.",
		];
		for (const edit of this.records) {
			const stale = this.outOfDate.get(edit.id);
			if (stale) {
				const shown = presentProposal(this.live, this.module, stale);
				lines.push(
					"Your outdated proposal " +
						edit.id +
						" at " +
						edit.place.label +
						". Current: " +
						(shown.current?.text ?? shown.parts?.filter((p) => p.why).map((p) => p.current?.text ?? (p.missing ? "(place removed)" : "(changed)")).join(", ") ?? "(place removed)").slice(0, 240) +
						". Read the live content and pass proposal to update this card.",
				);
			} else if (this.mine(edit)) lines.push("Your open proposal " + edit.id + " at " + edit.place.label);
			else lines.push("Another agent proposed a change at " + edit.place.label);
		}
		for (const edit of this.store
			.list("rejected")
			.filter((e) => this.mine(e))
			.slice(-10))
			lines.push("Rejected: " + edit.id + " at " + edit.place.label);
		let head = "";
		const noticeLimit = Math.min(6144, Math.floor(request.maxBytes / 2));
		for (const [i, line] of lines.entries()) {
			if (byteLength(head + line) > noticeLimit - 90) {
				head += "… " + (lines.length - i) + " more proposal notices.\n";
				break;
			}
			head += line + "\n";
		}
		const response = this.module.read(this.doc, { ...request, maxBytes: Math.max(1, request.maxBytes - byteLength(head) - 1) });
		return { ...response, content: head + "\n" + response.content };
	}
	/** Compute a net change for a whole call. Places from earlier scripts
	 * are still on the private draft, but remain separate unless touched. */
	stageCanvas(input: ByAgent, now: number, result: ApplyResult): ProposalAnswer {
		const review = this.module.reviewPlaces!;
		const parts = review.compare(this.live, this.doc);
		const net = new Map(parts.map((p) => [p.key, p]));
		const related: OpenEdit[] = [];
		const prior = new Set<string>();
		const keep: PlaceDelta[] = [];
		for (const entry of [...this.own.values(), ...this.outOfDate.values()]) {
			const old = unpackPlaces(entry.patch);
			const conflicts = review.inspect(this.live, old);
			const touched =
				input.proposal === entry.edit.id ||
				old.some((p) => (conflicts.has(p.key) ? net.has(p.key) : JSON.stringify(p.payload) !== JSON.stringify(net.get(p.key)?.payload)));
			if (touched) {
				related.push(entry);
				if (entry.edit.id !== input.proposal) keep.push(...old.filter((p) => conflicts.has(p.key) && !net.has(p.key)));
			} else for (const p of old) prior.add(p.key);
		}
		if (input.proposal && !related.some((e) => e.edit.id === input.proposal))
			throw new DocumentError("conflict", "Only your own open proposal may be updated. Read the document again.");
		if (Y.encodeStateAsUpdate(this.doc).byteLength > LIMITS.documentBytes)
			throw new DocumentError("too_large", "The proposed document would be too large.");
		return stagePlaces(this.store, input, now, result, [...parts.filter((p) => !prior.has(p.key)), ...keep], related);
	}

	stage(input: ProposalRequest, now: number): ProposalAnswer {
		if (this.module.reviewPlaces)
			return this.stageCanvas(
				input,
				now,
				this.doc.transact(() => this.module.apply(this.doc, input.ops)),
			);
		const { proposal, ops, turnId, changeId } = input;
		if (proposal !== undefined) {
			requireId(proposal);
			if (!this.own.has(proposal) && !this.outOfDate.has(proposal))
				throw new DocumentError("conflict", "Only your own open proposal may be updated. Read the document again.");
		}
		const base = Y.encodeSnapshot(Y.snapshot(this.live));
		const outputs: string[] = [];
		const revised = new Map<string, OpenEdit>();
		const remove = new Set<string>();
		// Index once. Re-decoding every earlier update for every operation
		// makes a 100-part rewrite quadratic in the size of the patches.
		const writers = new Map<number, OpenEdit>();
		const remember = (entry: OpenEdit) => {
			for (const client of proposalIds(entry.patch.update).added.clients.keys()) writers.set(client, entry);
		};
		for (const entry of this.own.values()) remember(entry);
		let bytes = 0;
		for (const op of ops)
			for (const apply of proposalParts(this.doc, this.module, op)) {
				// A distinct client per patch prevents an edit later in this call
				// from needing a missing clock of an unrelated earlier edit.
				do {
					this.doc.clientID++;
				} while (this.doc.store.clients.has(this.doc.clientID));
				let delta: Uint8Array | undefined;
				const capture = (u: Uint8Array) => {
					delta = u;
				};
				this.doc.on("update", capture);
				let result: ApplyResult;
				try {
					result = this.doc.transact(apply);
				} finally {
					this.doc.off("update", capture);
				}
				if (result.output) outputs.push(result.output);
				if (!delta) continue;
				bytes += delta.byteLength;
				if (bytes > LIMITS.updateBytes) throw new DocumentError("too_large", "This edit is larger than the per-edit limit.");
				const related: OpenEdit[] = [];
				for (const client of proposalIds(delta).depends) {
					const source = writers.get(client);
					if (source && this.own.has(source.edit.id) && !related.includes(source)) related.push(source);
				}
				const target = proposal && !revised.size ? (this.outOfDate.get(proposal) ?? this.own.get(proposal)) : undefined;
				if (target && this.own.has(target.edit.id) && !related.includes(target)) related.push(target);
				related.sort((a, b) => a.edit.createdAt - b.edit.createdAt);
				const old = related[0]?.edit ?? target?.edit;
				for (const entry of [...related, ...(target ? [target] : [])]) {
					remove.add(entry.edit.id);
					this.own.delete(entry.edit.id);
					revised.delete(entry.edit.id);
				}
				const id = old?.id ?? newId("proposal");
				const patch = { base, update: related.length ? Y.mergeUpdates([...related.map((p) => p.patch.update), delta]) : delta };
				const after = forkDocument(this.live, this.module);
				try {
					Y.applyUpdate(after, patch.update);
					if (after.store.pendingStructs || after.store.pendingDs)
						throw new DocumentError("conflict", "This edit depends on another proposal. Read the document again.");
					const place = describe(this.live, after, this.module, result, op);
					const summary = old ? describeChange(place) : result.summary.slice(0, 500);
					const edit: CloudEdit = {
						id,
						revision: (old?.revision ?? 0) + 1,
						author: this.author,
						turnId,
						createdAt: old?.createdAt ?? now,
						updatedAt: now,
						status: "open",
						summary,
						place,
					};
					const netAnchor = (old || !result.anchors.length) && this.module.proposalPlace?.(after, this.live)?.anchor;
					const anchors = netAnchor ? [requireAnchor(netAnchor)] : result.anchors.slice(0, LIMITS.opsPerEdit).map(requireAnchor);
					const entry = { edit: recordFor(edit, patch, anchors), patch };
					remember(entry);
					this.own.set(id, entry);
					revised.set(id, entry);
					if (revised.size > LIMITS.opsPerEdit)
						throw new DocumentError("too_large", "One proposal call can change at most 100 independent places.");
				} finally {
					after.destroy();
				}
			}
		if (!revised.size) throw new DocumentError("invalid_operation", "This edit changes nothing.");
		if (Y.encodeStateAsUpdate(this.doc).length > LIMITS.documentBytes)
			throw new DocumentError("too_large", "The proposed document would be too large.");
		const fresh = [...revised.values()];
		checkRoom([...this.records.filter((r) => !remove.has(r.id)), ...fresh.map((p) => p.edit)]);
		for (const id of remove) if (!revised.has(id)) this.store.remove(id);
		for (const entry of fresh) this.store.save(entry);
		const proposals = fresh.map(({ edit: { id, revision } }) => ({ id, revision }));
		const summary = "Proposed, not applied: " + (fresh.length === 1 ? fresh[0]!.edit.summary : fresh.length + " edits");
		const answer: ProposalAnswer = {
			proposed: true,
			proposals,
			change: { id: changeId, author: this.author, turnId, createdAt: now, summary, status: "pending", revertible: false, anchors: [] },
			output: (proposals.map((p) => p.id + " revision " + p.revision).join(", ") + "\n" + outputs.join("\n")).slice(0, 8000),
		};
		this.store.remember(changeId, answer);
		return answer;
	}
}
function describeChange(place: CloudEdit["place"]) {
	const excerpt = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 100);
	return (
		place.label +
		" · " +
		[place.before?.text, place.after?.text]
			.filter((s): s is string => s !== undefined)
			.map(excerpt)
			.join(" → ")
	);
}
function describe(live: Y.Doc, after: Y.Doc, module: DocumentTypeModule, result: ApplyResult, op: AgentOp): CloudEdit["place"] {
	const place = module.proposalPlace?.(live, after) ?? {
		label: result.anchors[0]?.label ?? op.address ?? result.summary,
		kind: "replaced" as const,
		before: { text: String(op.expected ?? op.address ?? "") },
		after: { text: result.summary },
	};
	const { anchor, ...pair } = place;
	const { anchor: _index, ...bounded } = requireEdits([pair], 0)[0]!;
	return { ...bounded, ...(anchor && { anchor: requireAnchor(anchor) }) };
}
