/** An operation is normally one decision. For a rewrite, use the separate
 * passages the module itself changed. Never split a move of anchors, a map
 * change or a formatted-text transaction into a collection of string edits. */
import * as Y from "yjs";
import type { AgentOp, ApplyResult, DocumentTypeModule } from "./module.ts";
import { forkDocument } from "./proposal-check.ts";
import { DocumentError, DOCUMENT_LIMITS as LIMITS } from "./types.ts";

type Passage = { from: number; to: number; insert: string };

function passages(text: string, delta: Y.YTextEvent["delta"]): Passage[][] {
	const result: Passage[][] = [];
	let at = 0;
	for (const op of delta) {
		if (op.attributes || (op.insert !== undefined && typeof op.insert !== "string")) return [];
		if (op.retain) {
			at += op.retain;
			continue;
		}
		let group = result.at(-1);
		const last = group?.at(-1);
		if (!group || !last || /[\n。！？]|[.?!]\s/.test(text.slice(last.to, at))) {
			group = [];
			result.push(group);
		}
		if (last && at === last.to) {
			last.insert += op.insert ?? "";
			last.to += op.delete ?? 0;
		} else group.push({ from: at, to: at + (op.delete ?? 0), insert: op.insert ?? "" });
		at += op.delete ?? 0;
	}
	return result;
}

export function proposalParts(doc: Y.Doc, module: DocumentTypeModule, op: AgentOp): Array<() => ApplyResult> {
	const one = () => module.apply(doc, [op]);
	if (op.op !== "replace_document" && op.op !== "rewrite") return [one];
	const trial = forkDocument(doc, module);
	try {
		let parts: Passage[][] = [];
		let target: Y.Text | undefined;
		// Only read the event while its transaction is active. A relative
		// position at the end names even an empty text inside a source file.
		trial.once("afterTransaction", (tr: Y.Transaction) => {
			if (tr.changed.size !== 1) return;
			for (const [type, events] of tr.changedParentTypes) {
				const event = events[0];
				if (!(type instanceof Y.Text) || !(event instanceof Y.YTextEvent)) continue;
				const end = Y.createRelativePositionFromTypeIndex(type, type.length);
				const prior = Y.createAbsolutePositionFromRelativePosition(end, doc)?.type;
				if (!(prior instanceof Y.Text)) return;
				target = prior;
				parts = passages(prior.toString(), event.delta);
				return;
			}
		});
		const result = trial.transact(() => module.apply(trial, [op]));
		if (!target || parts.length < 2) return [one];
		if (parts.length > LIMITS.opsPerEdit)
			throw new DocumentError("too_large", "This rewrite changes more than 100 passages. Propose one section at a time.");
		const text = target;
		// The original offsets hold while we work from the end.
		return parts.reverse().map((changes, index) => () => {
			for (const { from, to, insert } of changes.slice().reverse()) {
				if (to > from) text.delete(from, to - from);
				if (insert) text.insert(from, insert);
			}
			return { anchors: [], summary: result.summary, output: index === 0 ? result.output : "" };
		});
	} finally {
		trial.destroy();
	}
}
