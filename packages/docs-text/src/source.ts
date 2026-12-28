import { anchorsOf, type DocAnchor, DocumentError, encodeTextRange, resolveTextRange, spliceText, type TextRangeData } from "@pika/documents";
import type * as Y from "yjs";
import { diffText, type TextChange } from "./diff.ts";
import { RichDocument } from "./rich/document.ts";

/** The one content root: the Markdown itself. Both views, agents, and exports read these characters. */
export const SOURCE_ROOT = "source";
export const MAX_SOURCE_CHARS = 2_000_000;

export function sourceOf(doc: Y.Doc): Y.Text {
	return doc.getText(SOURCE_ROOT);
}

const cache = new WeakMap<Y.Doc, RichDocument>();

/** The parsed document, updated from the last one that was asked for. */
export function parsedOf(doc: Y.Doc): RichDocument {
	const source = sourceOf(doc).toString();
	const last = cache.get(doc);
	if (last?.source === source) return last;
	const change = last && outerChange(last.source, source);
	const parsed = last && change ? last.update(change) : RichDocument.parse(source);
	cache.set(doc, parsed);
	return parsed;
}

/** The one change between two texts that covers all of their differences. */
export function outerChange(before: string, after: string): TextChange {
	const shorter = Math.min(before.length, after.length);
	let start = 0;
	while (start < shorter && before.charCodeAt(start) === after.charCodeAt(start)) start++;
	let end = 0;
	while (end < shorter - start && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++;
	return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) };
}

/**
 * Replaces `[from, to)` of the source. Only characters that differ are touched, so anchors in the others hold, and one
 * whose words are replaced gets the new ones. Text that was deleted in one place and written in another was moved: its
 * anchors go with it. Call it in a transaction.
 */
export function writeSource(doc: Y.Doc, from: number, to: number, insert: string): void {
	const text = sourceOf(doc);
	const before = text.toString();
	if (before.length - (to - from) + insert.length > MAX_SOURCE_CHARS) {
		throw new DocumentError("too_large", `A text document holds at most ${MAX_SOURCE_CHARS / 1_000_000} million characters`);
	}
	const changes = diffText(before.slice(from, to), insert).map((change) => ({ ...change, from: change.from + from, to: change.to + from }));
	const moved = changes.some((change) => change.to - change.from >= MOVED_CHARS) && changes.some((change) => change.insert.length >= MOVED_CHARS);
	const held = moved ? heldAnchors(doc, changes) : [];
	for (const change of [...changes].reverse()) {
		spliceText(text, change.from, change.to - change.from, change.insert);
	}
	if (held.length > 0) moveAnchors(doc, before, changes, held);
}

const MOVED_CHARS = 4;

interface Held {
	key: string;
	anchor: DocAnchor;
	from: number;
	to: number;
	/** What was deleted around the anchor. */
	deleted: TextChange;
}

function heldAnchors(doc: Y.Doc, changes: readonly TextChange[]): Held[] {
	const held: Held[] = [];
	for (const [key, anchor] of anchorsOf(doc)) {
		const range = resolveAnchorRange(doc, anchor);
		const deleted = range && changes.find((change) => change.from <= range.from && range.to <= change.to);
		if (range && deleted) held.push({ key, anchor, ...range, deleted });
	}
	return held;
}

function moveAnchors(doc: Y.Doc, before: string, changes: readonly TextChange[], held: readonly Held[]): void {
	const inserted: { at: number; text: string }[] = [];
	let shift = 0;
	for (const change of changes) {
		if (change.insert) inserted.push({ at: change.from + shift, text: change.insert });
		shift += change.insert.length - (change.to - change.from);
	}
	const text = sourceOf(doc);
	for (const { key, anchor, from, to, deleted } of held) {
		// The most text around the anchor that turns up exactly once in what was written.
		const line = {
			from: Math.max(deleted.from, before.lastIndexOf("\n", from - 1) + 1),
			to: Math.min(deleted.to, before.indexOf("\n", to) === -1 ? before.length : before.indexOf("\n", to)),
		};
		for (const around of [{ from: deleted.from, to: deleted.to }, line, { from, to }]) {
			const needle = before.slice(around.from, around.to);
			const lead = needle.length - needle.trimStart().length;
			const hits = inserted.flatMap(({ at, text: written }) => occurrences(written, needle.trim()).map((hit) => at + hit));
			if (hits.length !== 1) continue;
			const start = hits[0] + (from - around.from - lead);
			anchorsOf(doc).set(key, { ...anchor, data: { ...(anchor.data as TextRangeData), ...encodeTextRange(text, start, start + (to - from)) } });
			break;
		}
	}
}

function occurrences(text: string, needle: string): number[] {
	const hits: number[] = [];
	if (needle) for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) hits.push(at);
	return hits;
}

const QUOTE_CHARS = 1_500;

/** An anchor on source characters. Its quote is source too, because that is where a lost place is searched for. */
export function createTextAnchor(doc: Y.Doc, from: number, to: number): DocAnchor {
	const text = sourceOf(doc);
	return {
		kind: "text",
		data: encodeTextRange(text, from, to),
		quote: text.toString().slice(from, Math.min(to, from + QUOTE_CHARS)),
		label: labelAt(parsedOf(doc), from),
	};
}

export function resolveAnchorRange(doc: Y.Doc, anchor: DocAnchor): { from: number; to: number } | null {
	if (anchor.kind !== "text") return null;
	return resolveTextRange(doc, sourceOf(doc), anchor.data as TextRangeData, anchor.quote);
}

export const KIND_LABELS: Record<string, string> = {
	paragraph: "Paragraph",
	heading: "Heading",
	blockquote: "Quote",
	bullet_list: "List",
	ordered_list: "List",
	list_item: "List item",
	code_block: "Code",
	math_block: "Formula",
	divider: "Divider",
	table: "Table",
	raw_block: "Markdown source",
};

/** The heading an offset is under; empty before the first one. */
export function sectionAt(parsed: RichDocument, offset: number): string {
	let heading = "";
	for (const block of parsed.blocks) {
		if (block.from > offset) break;
		if (block.node.type.name === "heading") heading = block.node.textContent.trim().slice(0, 60);
	}
	return heading;
}

/** The section an offset is in and the kind of its block: "Installation · Paragraph". */
export function labelAt(parsed: RichDocument, offset: number): string {
	let kind = "";
	for (const block of parsed.blocks) {
		if (block.from > offset) break;
		kind = KIND_LABELS[block.node.type.name] ?? "";
	}
	return [sectionAt(parsed, offset), kind === "Heading" ? "" : kind].filter(Boolean).join(" · ") || "Document";
}
