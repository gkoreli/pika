/** Helpers for document types that keep content in a `Y.Text`. Offsets are UTF-16 code units; line ends are "\n". */
import * as Y from "yjs";
import { fromBase64, toBase64 } from "./encoding.ts";
import { type DocAnchor, DocumentError, type JsonObject, type ProposalPlace } from "./types.ts";

const CONTEXT_CHARS = 48;

export function normalizeNewlines(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
/** Letters of scripts that separate words with spaces. In others, each character stands for itself. */
const WORD = /[0-9A-Za-z_\u00c0-\u052f]/;
const MAX_WORD = 64;

/** True when cutting `text` at `at` would split a word or a surrogate pair. */
function splitsWord(text: string, at: number): boolean {
	if (at <= 0 || at >= text.length) return false;
	return isLowSurrogate(text.charCodeAt(at)) || (WORD.test(text[at - 1]!) && WORD.test(text[at]!));
}

/**
 * Replaces `[from, to)`, touching only the words between the common beginning and the common end.
 * Whole words, because turning "one two three" into "one three" must delete "two " and not "wo t": a comment on "two"
 * would otherwise hold on to the "t".
 */
export function replaceText(text: Y.Text, from: number, to: number, replacement: string): void {
	const next = normalizeNewlines(replacement);
	const old = text.toString().slice(from, to);
	let start = 0;
	while (start < old.length && start < next.length && old[start] === next[start]) start++;
	if (start === old.length && start === next.length) return;
	for (let i = 0; i < MAX_WORD && (splitsWord(old, start) || splitsWord(next, start)); i++) start--;
	if (isLowSurrogate(old.charCodeAt(start)) || isLowSurrogate(next.charCodeAt(start))) start--;
	let end = 0;
	while (end < old.length - start && end < next.length - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
	for (let i = 0; i < MAX_WORD && end > 0 && (splitsWord(old, old.length - end) || splitsWord(next, next.length - end)); i++) end--;
	if (end > 0 && isLowSurrogate(old.charCodeAt(old.length - end))) end--;
	spliceText(text, from + start, old.length - start - end, next.slice(start, next.length - end));
}

/**
 * Deletes `removed` characters at `at` and inserts `inserted` there, exactly so: for a caller that has compared the texts
 * itself. An anchor that loses its end, its beginning, or exactly its words gets the new words in their place. Call it in a transaction, and
 * with several changes the last one first.
 */
export function spliceText(text: Y.Text, at: number, removed: number, inserted: string): void {
	const moves = removed > 0 && inserted ? movedAnchors(text, at, text.toString().slice(at, at + removed), inserted) : [];
	if (removed > 0) text.delete(at, removed);
	if (inserted) text.insert(at, inserted);
	for (const { key, anchor, from, to } of moves) {
		anchorsOf(text.doc!).set(key, { ...anchor, data: { ...(anchor.data as JsonObject), ...encodeTextRange(text, from, to) } });
	}
}

interface Moved {
	key: string;
	anchor: DocAnchor;
	from: number;
	to: number;
}

/**
 * The anchors in `text` that `removed`, at `at`, changes, and their ranges once `inserted` is in its place: those that lose
 * their end or their beginning, and those whose words are exactly the removed ones. One that loses all of its words as part
 * of a larger piece is not among them: nothing tells which of the new words stand for what was marked.
 */
function movedAnchors(text: Y.Text, at: number, removed: string, inserted: string): Moved[] {
	const { doc } = text;
	if (!doc) return [];
	const end = at + removed.length;
	const moved: Moved[] = [];
	let rewording: Rewording | null | undefined;
	for (const [key, anchor] of anchorsOf(doc)) {
		const data = anchor.data as Partial<TextRangeData> | null;
		if (typeof data?.start !== "string" || typeof data.end !== "string") continue;
		const [from, to] = [positionIn(doc, text, data.start), positionIn(doc, text, data.end)];
		if (from === undefined || to === undefined) continue;
		if (from === at && to === end && from < to) {
			moved.push({ key, anchor, from, to: from + inserted.length });
			continue;
		}
		const losesEnd = from < at && at < to && to <= end;
		const losesStart = at <= from && from < end && end < to;
		if (!losesEnd && !losesStart) continue;
		if (rewording === undefined) rewording = compareWords(removed, inserted);
		if (!rewording) break;
		const place = losesEnd ? endAfter(rewording, to - at) : startAfter(rewording, from - at);
		if (place === undefined) continue;
		if (losesEnd) moved.push({ key, anchor, from, to: at + place });
		else moved.push({ key, anchor, from: at + place, to: to + inserted.length - removed.length });
	}
	return moved;
}

interface Word {
	from: number;
	to: number;
	text: string;
}
/** The words of two texts, and for each old word that stays the index of its new one. */
interface Rewording {
	old: Word[];
	next: Word[];
	kept: (number | undefined)[];
	length: number;
}
/** Above this many compared pairs of words, the anchors stay on the characters that are left. */
const MAX_WORD_PAIRS = 1_000_000;

/** Words, single characters of other scripts, signs, and line ends. */
const wordsOf = (text: string): Word[] =>
	[...text.matchAll(/[0-9A-Za-z_\u00c0-\u052f]+|\n|[^\s]/gu)].map(({ 0: word, index }) => ({ from: index, to: index + word.length, text: word }));

function compareWords(removed: string, inserted: string): Rewording | null {
	const [old, next] = [wordsOf(removed), wordsOf(inserted)];
	if (old.length * next.length > MAX_WORD_PAIRS) return null;
	const width = next.length + 1;
	const common = new Uint32Array((old.length + 1) * width);
	for (let i = old.length - 1; i >= 0; i--) {
		for (let j = next.length - 1; j >= 0; j--) {
			common[i * width + j] =
				old[i]!.text === next[j]!.text ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
		}
	}
	const kept: (number | undefined)[] = old.map(() => undefined);
	for (let [i, j] = [0, 0]; i < old.length && j < next.length; ) {
		if (old[i]!.text === next[j]!.text) kept[i++] = j++;
		else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) i++;
		else j++;
	}
	return { old, next, kept, length: inserted.length };
}

/** Where marked words that ended at `to` of the old text end in the new one: behind what stands for the last of them. */
function endAfter({ old, next, kept }: Rewording, to: number): number | undefined {
	const last = old.findLastIndex((word) => word.from < to);
	if (last < 0) return undefined;
	const same = kept[last];
	if (same !== undefined) return next[same]!.to;
	const after = kept.slice(last).find((index) => index !== undefined) ?? next.length;
	return after > 0 ? next[after - 1]!.to : 0;
}

/** The same for their beginning at `from`. */
function startAfter({ old, next, kept, length }: Rewording, from: number): number | undefined {
	const first = old.findIndex((word) => word.to > from);
	if (first < 0) return undefined;
	const same = kept[first];
	if (same !== undefined) return next[same]!.from;
	const before = kept.slice(0, first).findLast((index) => index !== undefined) ?? -1;
	return next[before + 1]?.from ?? length;
}

/** The only place where `needle` occurs in `[from, to)`. Throws `conflict` when it is missing, `ambiguous` when it repeats. */
export function findUnique(text: string, needle: string, options: { address: string; from?: number; to?: number }): number {
	const { address, from = 0, to = text.length } = options;
	if (!needle) throw new DocumentError("expected_required", "The expected content must not be empty", { address });
	const area = text.slice(from, to);
	const first = area.indexOf(needle);
	if (first < 0) {
		throw DocumentError.conflict(`The expected content is not at ${address}`, [
			{ address, expected: needle.slice(0, 2_000), current: area.slice(0, 8_000) },
		]);
	}
	if (area.indexOf(needle, first + 1) >= 0) {
		throw new DocumentError("ambiguous", `The expected content occurs more than once at ${address}; include more of what is around it`, {
			address,
		});
	}
	return from + first;
}

export interface TextRangeData extends JsonObject {
	start: string;
	end: string;
	prefix: string;
	suffix: string;
}

/** A range that follows the characters. Merge the result into the `data` of an anchor. */
export function encodeTextRange(text: Y.Text, from: number, to: number): TextRangeData {
	const content = text.toString();
	return {
		start: toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, from, 0))),
		end: toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, to, to > from ? -1 : 0))),
		prefix: content.slice(Math.max(0, from - CONTEXT_CHARS), from),
		suffix: content.slice(to, to + CONTEXT_CHARS),
	};
}

/**
 * After an undo in this document: ties the anchors whose characters it wrote again to the new ones. Only this copy of the
 * document knows which character stands for which; in every other one the anchor would stay at the deleted ones.
 */
export function renewAnchors(doc: Y.Doc): void {
	const anchors = anchorsOf(doc);
	for (const [key, anchor] of [...anchors]) {
		const data = anchor.data as Partial<TextRangeData> | null;
		if (typeof data?.start !== "string" || typeof data.end !== "string") continue;
		const [start, end] = [data.start, data.end].map((encoded) => Y.decodeRelativePosition(fromBase64(encoded)));
		const [from, to] = [start!, end!].map((position) => Y.createAbsolutePositionFromRelativePosition(position, doc));
		const elsewhere = [start!, end!].map((position) => Y.createAbsolutePositionFromRelativePosition(position, doc, false)?.index);
		if (!from || !to || from.type !== to.type || !(from.type instanceof Y.Text) || from.index >= to.index) continue;
		if (from.index === elsewhere[0] && to.index === elsewhere[1]) continue;
		anchors.set(key, { ...anchor, data: { ...(anchor.data as JsonObject), ...encodeTextRange(from.type, from.index, to.index) } });
	}
}

function positionIn(doc: Y.Doc, text: Y.Text, encoded: string): number | undefined {
	const absolute = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(fromBase64(encoded)), doc);
	return absolute?.type === text ? absolute.index : undefined;
}

/**
 * The range now, or null when it is detached.
 * If its characters were deleted and written again (undo, a move, a restored version), the quote finds them,
 * but only where it is unambiguous: a comment never jumps to a place that merely looks alike.
 */
export function resolveTextRange(doc: Y.Doc, text: Y.Text, range: TextRangeData, quote: string): { from: number; to: number } | null {
	const from = positionIn(doc, text, range.start);
	const to = positionIn(doc, text, range.end);
	if (from !== undefined && to !== undefined && to > from) return { from, to };
	if (!quote) return null;
	const content = text.toString();
	const hits: number[] = [];
	for (let at = content.indexOf(quote); at >= 0; at = content.indexOf(quote, at + 1)) {
		hits.push(at);
		if (hits.length > 1_000) return null;
	}
	const fits = (at: number) => content.slice(0, at).endsWith(range.prefix) && content.startsWith(range.suffix, at + quote.length);
	const exact = hits.filter(fits);
	const partly = hits.filter(
		(at) =>
			(range.prefix !== "" && content.slice(0, at).endsWith(range.prefix.slice(-16))) ||
			(range.suffix !== "" && content.startsWith(range.suffix.slice(0, 16), at + quote.length)),
	);
	const hit = exact.length === 1 ? exact[0] : exact.length === 0 && partly.length === 1 ? partly[0] : undefined;
	return hit === undefined ? null : { from: hit, to: hit + quote.length };
}

/**
 * Current anchors of threads (`thread:<id>`) and agent changes (`change:<id>:<n>`). They live in the document, so a type
 * that moves content can move its anchors in the same transaction, offline too, and an undo brings both back.
 */
export function anchorsOf(doc: Y.Doc): Y.Map<DocAnchor> {
	return doc.getMap<DocAnchor>("pika.anchors");
}

/** A line of source, with its anchor in the live text. */
export function textProposalPlace(text: Y.Text, now: string, label: string, kind: string, file?: string): ProposalPlace | undefined {
	const old = text.toString();
	if (old === now) return;
	let from = 0,
		end = 0;
	while (from < Math.min(old.length, now.length) && old[from] === now[from]) from++;
	while (end < Math.min(old.length, now.length) - from && old[old.length - 1 - end] === now[now.length - 1 - end]) end++;
	// A complete line keeps enough context for an updated file, even when
	// only one number changed or both adjacent words are the same.
	from = from ? old.lastIndexOf("\n", from - 1) + 1 : 0;
	const next = old.indexOf("\n", old.length - end);
	const to = next < 0 ? old.length : next;
	const left = old.slice(from, to),
		right = now.slice(from, now.length - (old.length - to));
	if (kind === "range") {
		let line = 1;
		for (let i = 0; i < from; i++) if (old[i] === "\n") line++;
		label += ", line " + line;
	}
	const anchor: DocAnchor = {
		kind,
		label,
		data: { ...encodeTextRange(text, from, to), ...(file && { file }) },
		quote: left.slice(0, 1000),
	};
	return {
		label,
		anchor,
		kind: !left ? "inserted" : !right ? "deleted" : "replaced",
		...(left && { before: { text: left } }),
		...(right && { after: { text: right } }),
	};
}
