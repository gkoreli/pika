import type * as Y from "yjs";
import type { DocumentTypeModule, PlaceDelta, PlacedReview } from "./module.ts";
import { forkDocument, type ProposalPatch } from "./proposal-check.ts";
import type { ProposalEdit, ProposalPart, ProposalRef } from "./types.ts";
import { DocumentError } from "./types.ts";

/** A versioned description of the result, never the program. Both the
 * client and authority make the same selection against their current doc. */
export function packPlaces(parts: readonly PlaceDelta[]): ProposalPatch {
	return { base: Uint8Array.of(1), update: new TextEncoder().encode(JSON.stringify(parts)) };
}
export function unpackPlaces(patch: ProposalPatch): PlaceDelta[] {
	if (patch.base.length !== 1 || patch.base[0] !== 1) throw new DocumentError("unsupported_type", "Unknown proposal format");
	return JSON.parse(new TextDecoder().decode(patch.update)) as PlaceDelta[];
}
export function placeSummary(parts: readonly ProposalPart[]) {
	const first = parts[0]!;
	return {
		label: parts.length === 1 ? first.label : parts.length + " places",
		kind: parts.length === 1 ? first.kind : ("replaced" as const),
		...(first.anchor && { anchor: first.anchor }),
		...(parts.length === 1 && first.before && { before: first.before }),
		...(parts.length === 1 && first.after && { after: first.after }),
	};
}
export function describePlaces(ref: ProposalRef, parts: readonly PlaceDelta[], conflicts: ReadonlyMap<string, string>): ProposalEdit {
	const places = parts.map(({ payload: _, ...place }) => {
		const why = conflicts.get(place.key);
		return why ? { ...place, why } : place;
	});
	const why = conflicts.size === places.length ? conflicts.values().next().value : undefined;
	return {
		id: ref.id,
		revision: ref.revision,
		...placeSummary(places),
		...(places.length === 1 && places[0]!.formatting && { formatting: true }),
		...(places.length === 1 && places[0]!.current && { current: places[0]!.current }),
		...(places.length === 1 && places[0]!.missing && { missing: true }),
		parts: places,
		state: why ? "outdated" : "open",
		...(why && { why }),
	};
}
export function choosePlaces(parts: PlaceDelta[], choice?: readonly string[]): PlaceDelta[] {
	if (choice === undefined) return parts;
	if (!Array.isArray(choice) || !choice.length || choice.length > parts.length)
		throw new DocumentError("invalid_request", "Choose at least one place in the proposal.");
	const set = new Set(choice);
	const selected = parts.filter((p) => set.has(p.key));
	if (selected.length !== choice.length) throw new DocumentError("conflict", "These places have changed. Review them again.");
	return selected;
}
export function previewPlaces(doc: Y.Doc, review: PlacedReview, parts: PlaceDelta[], showRemoved = false) {
	const conflicts = review.inspect(doc, parts);
	const valid = parts.filter((p) => !conflicts.has(p.key));
	if (valid.length) review.write(doc, valid, showRemoved);
	return { valid, conflicts };
}
export function acceptedPlaces(live: Y.Doc, module: DocumentTypeModule, choices: PlaceDelta[]) {
	const copy = forkDocument(live, module);
	try {
		let update: Uint8Array | undefined;
		copy.once("update", (bytes: Uint8Array) => {
			update = bytes;
		});
		const result = previewPlaces(copy, module.reviewPlaces!, choices);
		if (update) {
			const old = new Set(module.validate(live));
			const next = module.validate(copy).filter((v) => !old.has(v));
			if (next.length) {
				const why = "These places cannot stand alone. " + next[0]!.slice(0, 250);
				for (const part of result.valid) result.conflicts.set(part.key, why);
				result.valid.length = 0;
				update = undefined;
			}
		}
		return { ...result, update };
	} finally {
		copy.destroy();
	}
}
