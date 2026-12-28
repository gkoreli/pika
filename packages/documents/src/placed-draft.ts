import { newId } from "./encoding.ts";
import type { ApplyResult, PlaceDelta } from "./module.ts";
import { choosePlaces, packPlaces, placeSummary, unpackPlaces } from "./proposal-places.ts";
import { checkRoom, type OpenEdit, type ProposalAnswer, type ProposalStore, recordFor } from "./proposal-store.ts";
import { type CloudEdit, decisionExcerpt } from "./proposals.ts";
import type { AgentRef, DocAnchor, ProposalDecision, ProposalRef } from "./types.ts";
import { DocumentError, DOCUMENT_LIMITS as LIMITS } from "./types.ts";

export const anchorsOfParts = (parts: readonly PlaceDelta[]): DocAnchor[] =>
	parts.flatMap((p) => (p.anchor && p.kind !== "deleted" ? [p.anchor] : [])).slice(0, LIMITS.opsPerEdit);

export interface ByAgent {
	agent: AgentRef;
	turnId: string;
	changeId: string;
	proposal?: string;
}

/** Later changes to the same places revise the owner's card. Avoid
 * treating a second, independent script as a revision of the first. */
export function stagePlaces(
	store: ProposalStore,
	by: ByAgent,
	now: number,
	result: ApplyResult,
	parts: PlaceDelta[],
	related: OpenEdit[],
): ProposalAnswer {
	if (!parts.length) throw new DocumentError("invalid_operation", "The proposal would change nothing.");
	const first = related.slice().sort((a, b) => a.edit.createdAt - b.edit.createdAt)[0]?.edit;
	const author = { kind: "agent" as const, agent: by.agent };
	const edit: CloudEdit = {
		id: first?.id ?? newId("proposal"),
		revision: (first?.revision ?? 0) + 1,
		author,
		turnId: by.turnId,
		createdAt: first?.createdAt ?? now,
		updatedAt: now,
		status: "open",
		summary: result.summary.slice(0, 500),
		place: placeSummary(parts),
	};
	const patch = packPlaces(parts);
	const record = recordFor(edit, patch, anchorsOfParts(parts));
	const removed = new Set(related.map((e) => e.edit.id));
	checkRoom([...store.list().filter((e) => !removed.has(e.id)), record]);
	for (const other of removed) if (other !== edit.id) store.remove(other);
	store.save({ edit: record, patch });
	const answer: ProposalAnswer = {
		proposed: true,
		proposals: [{ id: edit.id, revision: edit.revision }],
		change: {
			id: by.changeId,
			author,
			turnId: by.turnId,
			createdAt: now,
			summary: "Proposed, not applied: " + edit.summary,
			status: "pending",
			revertible: false,
			anchors: [],
		},
		output: result.output,
	};
	store.remember(by.changeId, answer);
	return answer;
}

/** Decide only what the owner saw. A partial decision has its own id
 * for history and undo. The still-open card keeps its id and advances. */
export function decidePlaces(
	store: ProposalStore,
	entry: OpenEdit,
	ref: ProposalRef,
	decision: ProposalDecision,
	now: number,
	accept?: (
		choices: PlaceDelta[],
		partialId: (count: number) => string,
		summaryOf: (valid: PlaceDelta[]) => string,
	) => { valid: PlaceDelta[]; conflicts: Map<string, string> },
): void {
	const { edit } = entry;
	const parts = unpackPlaces(entry.patch);
	const choices = choosePlaces(parts, ref.places);
	const partial = newId("proposal");
	const idOf = (n: number) => (n === parts.length ? edit.id : partial);
	// Each decision has its own undo target. The script summary describes
	// everything the agent requested, including places we did not write.
	const originalPlaces = edit.originalPlaces ?? parts.length;
	const summaryOf = (valid: PlaceDelta[]) => {
		const label = (p: PlaceDelta, short: boolean) => {
			const text = p.label.replace(/\s+/g, " ").trim();
			const split = text.indexOf(" · ");
			if (p.anchor?.kind === "table.cell" && split !== -1) {
				// The stored patch predates the record-first presentation on the card.
				const record = text.slice(split + 3);
				return short ? record : record + " · " + text.slice(0, split);
			}
			return text;
		};
		const shown = valid.slice(0, 2);
		const short = shown.length > 1 && label(shown[0]!, true) !== label(shown[1]!, true);
		const action = accept ? "Accepted" : "Rejected";
		const unit = originalPlaces === 1 ? "place" : "places";
		const lead = `${action} ${valid.length} of ${originalPlaces} ${unit} from ${edit.author.agent.name}: `;
		const join = valid.length > 2 ? ", " : " and ";
		const rest = valid.length > 2 ? " and " + (valid.length - 2) + " more" : "";
		// Keep the complete names for History up to recordChange's storage limit.
		const labels = shown.map((p) => label(p, short));
		const room = 500 - lead.length - rest.length - (labels.length - 1) * join.length;
		return lead + labels.map((text, i) => decisionExcerpt(text, room - Math.min(labels[1 - i]?.length ?? 0, Math.ceil(room / 2)))).join(join) + rest;
	};
	const { valid, conflicts } = accept ? accept(choices, idOf, summaryOf) : { valid: choices, conflicts: new Map<string, string>() };
	if (conflicts.size)
		decision.left.push({
			id: edit.id,
			why: conflicts.size + " " + (conflicts.size === 1 ? "place" : "places") + " left open. " + conflicts.values().next().value,
		});
	if (!valid.length) return;
	const chosen = new Set(valid.map((p) => p.key));
	const left = parts.filter((p) => !chosen.has(p.key));
	const id = idOf(valid.length);
	if (left.length) {
		const patch = packPlaces(left);
		const rest = recordFor({ ...edit, originalPlaces, revision: edit.revision + 1, place: placeSummary(left) }, patch, anchorsOfParts(left));
		checkRoom([...store.list().filter((r) => r.id !== edit.id), rest]);
		store.save({ edit: rest, patch });
	}
	if (!accept) {
		if (left.length) {
			const patch = packPlaces(valid);
			const split = recordFor({ ...edit, originalPlaces, id, place: placeSummary(valid) }, patch, anchorsOfParts(valid));
			store.reject({ ...split, decisionSummary: summaryOf(valid) }, now, patch);
		} else store.reject({ ...edit, decisionSummary: summaryOf(valid) }, now);
	} else if (!left.length) store.remove(edit.id);
	decision.decided.push(id);
	(decision.places ??= []).push({ id, revision: edit.revision, count: valid.length });
	store.settled([{ id, revision: edit.revision }]);
}
