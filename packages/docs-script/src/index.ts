import { checkPages, MAX_FINDINGS, readDiagram, runOps as runGraph } from "@pika/docs-diagram";
import { checkSlides, MAX_FINDINGS as MAX_SLIDE_FINDINGS, plainText, readDeck, runOps, type Slide } from "@pika/docs-slides";
import {
	byteLength,
	DOCUMENT_LIMITS,
	type DocAnchor,
	DocumentError,
	type EditPair,
	type JsonValue,
	type ProposalEdit,
} from "@pika/documents";
import type { DocumentAuthority } from "@pika/documents/authority";
import type * as Y from "yjs";
import { DiagramDraft } from "./diagram.ts";
import { type Draft, resolveIds } from "./draft.ts";
import { limit, prepareScript, refuse, type ScriptVM } from "./runtime.ts";
import { SlideDraft } from "./slides.ts";

export { scriptHelp } from "./reference.ts";
export { prepareScript, type ScriptRequest, type ScriptVM } from "./runtime.ts";
export { executeTableScript, prepareTableDocumentScript, type ScriptTable } from "./table.ts";

import type { ScriptAnswer, ScriptCall } from "./contract.ts";

export type { ScriptAnswer, ScriptCall } from "./contract.ts";

function excerpt(slide: Slide) {
	const text = slide.elements
		.filter((el) => el.type === "text" || el.type === "shape")
		.map((el) => ("text" in el ? plainText(el.text) : ""))
		.filter(Boolean)
		.join(" · ");
	return `${slide.elements.length} elements${text ? " · " + text.slice(0, 240) : ""}`;
}

function slidePlaces(draft: SlideDraft, copy: Y.Doc, created: Record<string, string>, revision: number) {
	const deck = readDeck(copy);
	const current = new Map(deck.slides.map((s, i) => [s.id, { s, i }]));
	const previous = new Map(draft.deck.slides.map((s, i) => [s.id, { s, i }]));
	const edits: ProposalEdit[] = [];
	for (const [key, items] of draft.changed) {
		const id = created[key] ?? key;
		const before = previous.get(id),
			after = current.get(id);
		if (!before && !after) continue;
		const count = items.size;
		// A script still has one stop per slide. When that stop is a single
		// existing element, show its own words and reveal it, not a slide
		// excerpt which may cut off before the element in question.
		if (before && after && count === 1) {
			const [key] = items;
			const el = created[key!] ?? key!;
			const was = before.s.elements.find((element) => element.id === el);
			const now = after.s.elements.find((element) => element.id === el);
			if (was && now) {
				const name = now.ph || now.type;
				const label = `Slide ${after.i + 1} · ${name[0]!.toUpperCase() + name.slice(1)}`;
				const oldText = "text" in was ? plainText(was.text) : was.alt;
				const text = "text" in now ? plainText(now.text) : now.alt;
				edits.push({
					id, revision, label, kind: "replaced", state: "open",
					before: { text: oldText },
					after: { text },
					anchor: { kind: "element", label, data: { slide: id, el }, quote: text.slice(0, 120) },
				});
				continue;
			}
		}
		const label = `Slide ${(after ?? before)!.i + 1} · ${count} ${count === 1 ? "item" : "items"}`;
		edits.push({
			id,
			revision,
			label,
			kind: !after ? "deleted" : !before ? "inserted" : "replaced",
			state: "open",
			...(before && { before: { text: excerpt(before.s) } }),
			...(after && {
				after: { text: excerpt(after.s) },
				anchor: { kind: "slide", label, data: { slide: id }, quote: excerpt(after.s).slice(0, 120) },
			}),
		});
	}
	return edits;
}

function pagePlaces(draft: DiagramDraft, copy: Y.Doc, created: Record<string, string>, revision: number) {
	const pages = new Map(readDiagram(copy, false).pages.map((p) => [p.id, p]));
	const previous = new Map(draft.diagram.pages.map((p) => [p.id, p]));
	const edits: ProposalEdit[] = [];
	for (const [key, items] of draft.changed) {
		const id = created[key] ?? key,
			before = previous.get(id),
			after = pages.get(id);
		if (!before && !after) continue;
		const label = `${(after ?? before)!.name} · ${items.size} items`;
		edits.push({
			id,
			revision,
			label,
			state: "open",
			kind: after ? (before ? "replaced" : "inserted") : "deleted",
			...(before && { before: { text: before.name + " · " + before.elements.length + " items" } }),
			...(after && {
				after: { text: after.name + " · " + after.elements.length + " items" },
				anchor: { kind: "page", label, data: { page: id }, quote: "" },
			}),
		});
	}
	return edits;
}

// A compact guest handle can resolve to a much longer persistent id. Apply
// the output budget again before adding findings and the rest of the receipt.
function resolvedValue(value: JsonValue, created: Record<string, string>) {
	const resolved = resolveIds(value, created);
	const json = JSON.stringify(resolved);
	if (json.length <= 4096) return resolved;
	let n = 3600;
	while (JSON.stringify(json.slice(0, n)).length > 4096) n = Math.floor(n * 0.75);
	return { preview: json.slice(0, n), omittedCharacters: json.length - n };
}

function receipt(
	draft: Draft,
	vm: ScriptVM,
	value: JsonValue,
	created: Record<string, string>,
	places: ProposalEdit[],
	findings: unknown[],
	more: boolean,
	others: unknown[],
) {
	const omitted: Record<string, number> = {};
	const shown = [...draft.pictures].map((id) => created[id] ?? id);
	const result: Record<string, unknown> = {
		timeZone: vm.timeZone,
		value: resolvedValue(value, created),
		omitted,
		show: shown.slice(0, 4),
		replies: draft.replies.length,
		moreFindings: more,
	};
	if (shown.length > 4) omitted.pictures = shown.length - 4;
	if (draft instanceof DiagramDraft && draft.graphChanges.length) {
		const counts = { matched: 0, new: 0, unlisted: 0 };
		for (const change of draft.graphChanges) counts[change.status]++;
		result.graphCounts = counts;
		draft.graphChanges.sort((a, b) => Number(a.status === "matched") - Number(b.status === "matched"));
	}
	const lists: Record<string, unknown[]> = {
		places: places.map(({ id, label, revision, kind, state }) => ({ id, label, revision, kind, state })),
		otherChanges: others,
		problems: [...draft.issues.map((p) => ({ ...p, target: created[p.target] ?? p.target })), ...findings],
		notices: [...draft.notices].map(([message, count]) => ({ message, count })),
		...(draft instanceof DiagramDraft && { graph: draft.graphChanges.map((p) => ({ ...p, id: created[p.id] ?? p.id })) }),
		created: Object.values(created),
	};
	for (const [key, items] of Object.entries(lists)) {
		const accepted: unknown[] = [];
		result[key] = accepted;
		for (const item of items) {
			accepted.push(item);
			if (accepted.length > 50 || JSON.stringify(result).length > 7600) {
				accepted.pop();
				break;
			}
		}
		if (accepted.length < items.length) omitted[key] = items.length - accepted.length;
	}
	if (omitted.problems) result.moreFindings = true;
	if (draft.previous === "unknown") result.observation = "No retained snapshot. Read the document before a blind update.";
	return { output: JSON.stringify(result), advance: !omitted.otherChanges && draft.previous !== "unknown" };
}

function executeCanvas(draft: SlideDraft | DiagramDraft, copy: Y.Doc, vm: ScriptVM, input: ScriptCall, revision: number) {
	const value = vm.run(draft.dispatch);
	if (draft instanceof DiagramDraft) draft.checkWork();
	if (byteLength(JSON.stringify(draft.ops)) > DOCUMENT_LIMITS.updateBytes) limit("The operations exceed the document byte limit.");
	try {
		const applied = draft.ops.length ? (draft instanceof SlideDraft ? runOps(copy, draft.ops) : runGraph(copy, draft.ops)) : null;
		const created = { ...(draft instanceof SlideDraft ? draft.resolved : {}), ...applied?.created };
		const graphCheck =
			!applied && draft instanceof DiagramDraft && draft.pictures.size
				? checkPages(draft.pagesToShow(), draft.diagram.theme, { limit: MAX_FINDINGS })
				: undefined;
		const slideCheck =
			draft instanceof SlideDraft && (draft.materialized || (!applied && draft.pictures.size))
				? checkSlides(
						draft.materialized ? readDeck(copy) : draft.deck,
						draft.materialized ? [...draft.changed.keys()].map((id) => created[id] ?? id) : [...draft.pictures],
						{ limit: MAX_SLIDE_FINDINGS },
					)
				: undefined;
		const checked = slideCheck ?? graphCheck ?? applied;
		const places = draft instanceof SlideDraft ? slidePlaces(draft, copy, created, revision) : pagePlaces(draft, copy, created, revision);
		const anchors: DocAnchor[] = [];
		const edits = places.map(
			({ label, kind, anchor, before, after }): EditPair => ({
				label,
				kind,
				before,
				after,
				...(anchor && { anchor: anchors.push(anchor) - 1 }),
			}),
		);
		const noun = draft instanceof SlideDraft ? "slide" : "page";
		const summary = input.summary?.trim() || `Edited ${places.length} ${noun}${places.length === 1 ? "" : "s"}`;
		return {
			...receipt(draft, vm, value, created, places, checked?.findings ?? [], checked?.moreFindings ?? false, draft.otherChanges),
			edits,
			anchors,
			summary,
			replies: draft.replies,
		};
	} catch (error) {
		if (error instanceof DocumentError && typeof error.details.op === "number") {
			const line = draft.lines[error.details.op] ?? 1;
			throw new DocumentError(error.code, `Line ${line}: ${error.message}`, { ...error.details, line });
		}
		throw error;
	}
}

export async function runDocumentScript(wasm: WebAssembly.Module, open: () => DocumentAuthority, input: ScriptCall): Promise<ScriptAnswer> {
	const vm = await prepareScript(wasm, input);
	try {
		const authority = open();
		const answer = authority.applyAgentScript(input, (copy, old) => {
			const threads = authority.scriptComments(input.agent);
			if (authority.summary().type === "slides")
				return executeCanvas(new SlideDraft(copy, old, threads), copy, vm, input, authority.revision + 1);
			if (authority.summary().type === "diagram")
				return executeCanvas(new DiagramDraft(copy, old, threads), copy, vm, input, authority.revision + 1);
			return refuse("This document uses document_edit.");
		});
		const result = JSON.parse(answer.output) as Record<string, unknown>;
		return {
			...(answer.proposals && { proposals: answer.proposals }),
			status: answer.proposed
				? "proposed"
				: answer.replayed
					? "replayed"
					: input.dryRun
						? "preview"
						: answer.change || result.replies
							? "applied"
							: "read",
			result,
			...(answer.change && { changeId: answer.change.id }),
			...(answer.replayed && { replayed: true }),
			...(answer.seen !== undefined && { seen: answer.seen }),
		};
	} finally {
		vm.dispose();
	}
}
