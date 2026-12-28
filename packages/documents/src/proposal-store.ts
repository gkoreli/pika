/** Side records never participate in the live edit log or its pending-change retention policy. */
import { requireId } from "./authority-checks.ts";
import { byteLength } from "./encoding.ts";
import type { ProposalPatch } from "./proposal-check.ts";
import type { CloudEdit, ProposalEntry, ProposalEvent } from "./proposals.ts";
import type { DocumentStorage } from "./storage.ts";
import { type AgentChange, DocumentError, type JsonValue, DOCUMENT_LIMITS as LIMITS, type ProposalRef } from "./types.ts";

interface RecordOfEdit extends CloudEdit {
	bytes: number;
	anchors: AgentChange["anchors"];
}
export interface ProposalAnswer {
	proposed: true;
	proposals: ProposalRef[];
	change: AgentChange;
	output: string;
}
export interface OpenEdit extends ProposalEntry {
	patch: ProposalPatch;
	edit: RecordOfEdit;
}
const json = (value: unknown) => value as JsonValue;
const patchKey = (id: string) => "proposal:" + id;
const baseKey = (id: string) => "proposal-base:" + id;

export class ProposalStore {
	readonly storage: DocumentStorage;
	readonly publish: (event: ProposalEvent) => void;
	constructor(storage: DocumentStorage, publish: (event: ProposalEvent) => void) {
		this.storage = storage;
		this.publish = publish;
	}
	answered(id: string) {
		return this.storage.getRecord("proposal-answer", id) as unknown as ProposalAnswer | undefined;
	}
	remember(id: string, answer: ProposalAnswer) {
		this.storage.putRecord("proposal-answer", id, json(answer));
		// Trim ids without loading the stored outputs on each call.
		const ids = (this.storage.getRecord("proposal-index", "receipts") as string[] | undefined) ?? [];
		ids.push(id);
		if (ids.length > LIMITS.openProposals + LIMITS.settledChanges) this.storage.deleteRecord("proposal-answer", ids.shift()!);
		this.storage.putRecord("proposal-index", "receipts", ids);
	}
	list(status: CloudEdit["status"] = "open"): RecordOfEdit[] {
		return this.storage.listRecords("proposal-" + status) as unknown as RecordOfEdit[];
	}
	load(edit: RecordOfEdit): OpenEdit {
		const update = this.storage.getBlob(patchKey(edit.id)),
			base = this.storage.getBlob(baseKey(edit.id));
		if (!update || !base) throw new DocumentError("unavailable", "Could not load this proposal. Reopen the document.");
		return { edit, patch: { base, update } };
	}
	initial(): Iterable<ProposalEntry> & { hasOpen: boolean } {
		// Tell the opening view about pending proposals in hello, while
		// still streaming the patches one at a time after the content.
		const open = this.list();
		const store = this;
		return {
			hasOpen: open.length > 0,
			*[Symbol.iterator]() {
				for (const record of open) yield store.load(record);
				for (const edit of store.list("rejected").sort((a, b) => a.updatedAt - b.updatedAt).slice(-10)) yield { edit };
			},
		};
	}
	remove(id: string) {
		this.storage.deleteRecord("proposal-open", id);
		this.storage.deleteBlob(patchKey(id));
		this.storage.deleteBlob(baseKey(id));
		this.publish({ type: "proposal", id });
	}
	save({ edit, patch }: OpenEdit) {
		const { id } = edit;
		this.storage.putBlob(patchKey(id), patch.update);
		this.storage.putBlob(baseKey(id), patch.base);
		this.storage.putRecord("proposal-open", id, json(edit));
		this.publish({ type: "proposal", id, entry: { edit, patch } });
	}
	reject(edit: RecordOfEdit, at: number, patch?: ProposalPatch) {
		if (patch) {
			this.storage.putBlob(patchKey(edit.id), patch.update);
			this.storage.putBlob(baseKey(edit.id), patch.base);
		}
		const rejected = { ...edit, updatedAt: at, status: "rejected" as const, revision: edit.revision + 1 };
		this.storage.deleteRecord("proposal-open", edit.id);
		this.storage.putRecord("proposal-rejected", edit.id, json(rejected));
		this.publish({ type: "proposal", id: edit.id, entry: { edit: rejected } });
	}
	/** The undo window advances on both acceptance and rejection. A reopened
	 * proposal may have a newer rejection, so expire only that exact revision. */
	settled(decisions: ProposalRef[]) {
		if (!decisions.length) return;
		const recent = (this.storage.getRecord("proposal-index", "decisions") as unknown as ProposalRef[] | undefined) ?? [];
		recent.push(...decisions);
		for (const { id, revision } of recent.splice(0, Math.max(0, recent.length - LIMITS.settledChanges))) {
			const rejected = this.storage.getRecord("proposal-rejected", id) as unknown as RecordOfEdit | undefined;
			if (rejected?.revision !== revision + 1) continue;
			this.storage.deleteRecord("proposal-rejected", id);
			this.remove(id);
		}
		this.storage.putRecord("proposal-index", "decisions", json(recent));
	}
	reopen(ref: ProposalRef) {
		const id = requireId(ref?.id);
		const old = this.storage.getRecord("proposal-rejected", id) as unknown as RecordOfEdit | undefined;
		if (!old || old.revision !== ref.revision) throw new DocumentError("conflict", "This rejection has changed or is too old to undo.");
		const { decisionSummary: _, ...rest } = old;
		const edit: RecordOfEdit = { ...rest, status: "open", revision: old.revision + 1 };
		checkRoom([...this.list(), edit]);
		this.storage.deleteRecord("proposal-rejected", id);
		this.save(this.load(edit));
	}
}
export function recordFor(edit: CloudEdit, patch: ProposalPatch, anchors: AgentChange["anchors"]): RecordOfEdit {
	if (patch.update.byteLength > LIMITS.updateBytes) throw new DocumentError("too_large", "The proposed update exceeds the per-edit limit.");
	return { ...edit, anchors, bytes: patch.base.byteLength + patch.update.byteLength + byteLength(JSON.stringify({ edit, anchors })) };
}
export function checkRoom(records: RecordOfEdit[]) {
	if (records.length > LIMITS.openProposals)
		throw new DocumentError("too_large", "There are too many open proposals. Ask the owner to decide some first.", {
			limit: LIMITS.openProposals,
		});
	if (records.reduce((n, e) => n + e.bytes, 0) > LIMITS.proposalBytes)
		throw new DocumentError("too_large", "The open proposals would exceed 8 MiB. Ask the owner to decide some first.", {
			limit: LIMITS.proposalBytes,
		});
}
