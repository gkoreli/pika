import * as Y from "yjs";
import type { ParaAttrs, Paragraph, RichText, RunAttrs } from "./types.ts";

/**
 * Text in a `Y.Text`: run attributes sit on the characters, paragraph attributes on the "\n" that ends the paragraph.
 * Every text ends with one closing "\n" that no position counts: the stored text "a\nb\n" has the paragraphs "a" and
 * "b" and the length 3. Concurrent edits can delete the closing "\n"; readers accept that and the next edit restores it.
 */

const RUN_KEYS = ["bold", "italic", "underline", "strike", "color", "size", "font", "link"] as const;
const PARA_KEYS = ["align", "list", "indent"] as const;

export type Attrs = Record<string, unknown>;

/** A text can be bold or italic as a whole, in a title or by its own field. `false` then says that a run is not. */
const NEGATABLE: readonly string[] = ["bold", "italic"];

function pick<T>(attrs: Attrs | undefined, keys: readonly string[]): T {
	const out: Attrs = {};
	if (attrs)
		for (const key of keys) {
			const value = attrs[key] ?? null;
			if (value !== null && (value !== false || NEGATABLE.includes(key))) out[key] = value;
		}
	return out as T;
}

export function sameAttrs(a: object, b: object): boolean {
	const left = Object.entries(a);
	return left.length === Object.keys(b).length && left.every(([key, value]) => (b as Attrs)[key] === value);
}

export function readRich(text: Y.Text): RichText {
	const out: RichText = [];
	let current: Paragraph = { runs: [], attrs: {} };
	const push = (chunk: string, attrs: RunAttrs) => {
		if (chunk === "") return;
		const last = current.runs.at(-1);
		if (last && sameAttrs(last.attrs, attrs)) last.text += chunk;
		else current.runs.push({ text: chunk, attrs });
	};
	let closed = false;
	for (const op of text.toDelta() as { insert: unknown; attributes?: Attrs }[]) {
		if (typeof op.insert !== "string") continue;
		const attrs = pick<RunAttrs>(op.attributes, RUN_KEYS);
		const parts = op.insert.split("\n");
		parts.forEach((part, i) => {
			push(part, attrs);
			if (part !== "") closed = false;
			if (i === parts.length - 1) return;
			current.attrs = pick<ParaAttrs>(op.attributes, PARA_KEYS);
			out.push(current);
			current = { runs: [], attrs: {} };
			closed = true;
		});
	}
	if (!closed) out.push(current);
	return out;
}

export function plainText(rich: RichText): string {
	return rich.map((para) => para.runs.map((run) => run.text).join("")).join("\n");
}

export function richLength(rich: RichText): number {
	return plainText(rich).length;
}

export const isEmptyRich = (rich: RichText): boolean => rich.every((para) => para.runs.length === 0);

export function richFromPlain(text: string): RichText {
	return text.split("\n").map((line) => ({ runs: line === "" ? [] : [{ text: line, attrs: {} }], attrs: {} }));
}

type Delta = { insert: string; attributes?: Attrs };

export function richToDelta(rich: RichText): Delta[] {
	const out: Delta[] = [];
	for (const para of rich) {
		for (const run of para.runs) out.push(withAttrs(run.text, run.attrs as Attrs));
		out.push(withAttrs("\n", para.attrs as Attrs));
	}
	return out;
}
const withAttrs = (insert: string, attrs: Attrs): Delta =>
	Object.keys(attrs).length > 0 ? { insert, attributes: { ...attrs } } : { insert };

export function newYText(rich: RichText): Y.Text {
	const text = new Y.Text();
	text.applyDelta(richToDelta(rich.length > 0 ? rich : [{ runs: [], attrs: {} }]));
	return text;
}

/** Adds the closing "\n" when a concurrent edit removed it, so that every paragraph has a place for its attributes. */
function ensureClosed(text: Y.Text): void {
	const raw = text.toString();
	if (!raw.endsWith("\n")) text.insert(raw.length, "\n", {});
}

function nulled(attrs: Attrs, keys: readonly string[]): Attrs {
	const out: Attrs = {};
	for (const key of keys) out[key] = attrs[key] ?? null;
	return out;
}

/** Replaces `[from, to)` by plain text. Every character gets exactly `attrs`; new paragraphs copy the one they split. */
export function replaceText(text: Y.Text, from: number, to: number, insert: string, attrs: RunAttrs): void {
	ensureClosed(text);
	const before = readRich(text);
	if (from < 0 || to < from || to > richLength(before)) throw new Error(`Text range ${from}-${to} is outside 0-${richLength(before)}`);
	const para = before[paragraphIndex(before, from)]!;
	const joins = paragraphIndex(before, to) > paragraphIndex(before, from);
	if (to > from) text.delete(from, to - from);
	if (joins) formatParagraphs(text, from, from, nulled(para.attrs as Attrs, PARA_KEYS));
	let at = from;
	insert.split("\n").forEach((part, i) => {
		if (i > 0) {
			text.insert(at, "\n", nulled(para.attrs as Attrs, PARA_KEYS));
			at += 1;
		}
		if (part !== "") {
			text.insert(at, part, { ...nulled(attrs as Attrs, RUN_KEYS) });
			at += part.length;
		}
	});
}

export function paragraphIndex(rich: RichText, offset: number): number {
	let at = 0;
	for (let i = 0; i < rich.length; i += 1) {
		at += rich[i]!.runs.reduce((sum, run) => sum + run.text.length, 0);
		if (offset <= at) return i;
		at += 1;
	}
	return rich.length - 1;
}

export function paragraphStart(rich: RichText, index: number): number {
	let at = 0;
	for (let i = 0; i < index; i += 1) at += rich[i]!.runs.reduce((sum, run) => sum + run.text.length, 0) + 1;
	return at;
}

export function formatRuns(text: Y.Text, from: number, to: number, attrs: Attrs): void {
	const raw = text.toString();
	let at = from;
	while (at < to) {
		const newline = raw.indexOf("\n", at);
		const end = newline === -1 ? to : Math.min(newline, to);
		if (end > at) text.format(at, end - at, attrs);
		at = end + 1;
	}
}

/** Sets attributes of every paragraph that touches `[from, to]`. */
export function formatParagraphs(text: Y.Text, from: number, to: number, attrs: Attrs): void {
	ensureClosed(text);
	const rich = readRich(text);
	const first = paragraphIndex(rich, from);
	const last = paragraphIndex(rich, to);
	for (let i = first; i <= last; i += 1) {
		const end = paragraphStart(rich, i + 1) - 1;
		text.format(end, 1, attrs);
	}
}

/** Attributes a character typed at `offset` takes: those of the character before it in the same paragraph. */
export function attrsAt(rich: RichText, offset: number): RunAttrs {
	const index = paragraphIndex(rich, offset);
	const local = offset - paragraphStart(rich, index);
	let at = 0;
	const runs = rich[index]!.runs;
	for (const run of runs) {
		at += run.text.length;
		if (local <= at) {
			const { link, ...rest } = run.attrs;
			return link !== undefined && local === at ? rest : run.attrs;
		}
	}
	return runs.at(-1)?.attrs ?? {};
}

/** The attributes every character of the range shares. */
export function commonAttrs(rich: RichText, from: number, to: number): { run: RunAttrs; para: ParaAttrs } {
	const first = paragraphIndex(rich, from);
	const last = paragraphIndex(rich, to);
	let para: Attrs | null = null;
	let run: Attrs | null = null;
	const meet = (a: Attrs | null, b: Attrs): Attrs =>
		a === null ? { ...b } : Object.fromEntries(Object.entries(a).filter(([k, v]) => b[k] === v));
	for (let i = first; i <= last; i += 1) {
		para = meet(para, rich[i]!.attrs as Attrs);
		let at = paragraphStart(rich, i);
		for (const piece of rich[i]!.runs) {
			const end = at + piece.text.length;
			if (end > from && at < to) run = meet(run, piece.attrs as Attrs);
			at = end;
		}
	}
	return { run: (run ?? attrsAt(rich, from)) as RunAttrs, para: (para ?? {}) as ParaAttrs };
}

/** The part of a text: paragraphs of `[from, to)`. */
export function sliceRich(rich: RichText, from: number, to: number): RichText {
	const out: RichText = [];
	let at = 0;
	for (const para of rich) {
		const runs = [];
		const start = at;
		for (const run of para.runs) {
			const a = Math.max(from, at) - at;
			const b = Math.min(to, at + run.text.length) - at;
			if (b > a) runs.push({ text: run.text.slice(a, b), attrs: run.attrs });
			at += run.text.length;
		}
		if (at >= from && start <= to) out.push({ runs, attrs: para.attrs });
		at += 1;
	}
	return out.length > 0 ? out : [{ runs: [], attrs: {} }];
}

/** Replaces `[from, to)` by rich text, keeping its run attributes and the paragraph attributes of its full paragraphs. */
export function insertRich(text: Y.Text, from: number, to: number, rich: RichText): number {
	replaceText(text, from, to, plainText(rich), {});
	let at = from;
	rich.forEach((para, i) => {
		for (const run of para.runs) {
			if (Object.keys(run.attrs).length > 0) text.format(at, run.text.length, run.attrs as Attrs);
			at += run.text.length;
		}
		if (rich.length > 1) formatParagraphs(text, at, at, nulled(para.attrs as Attrs, PARA_KEYS));
		if (i < rich.length - 1) at += 1;
	});
	return at;
}

const tokens = (text: string): string[] => text.match(/[\p{L}\p{N}]+(?<![\u2e80-\uffff])|[\s\S]/gu) ?? [];

/** Edits that turn `before` into `after`, word by word (character by character in CJK text), last one first. */
export function diffText(before: string, after: string): { from: number; to: number; insert: string }[] {
	const a = tokens(before);
	const b = tokens(after);
	let head = 0;
	while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
	let tail = 0;
	while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
	const x = a.slice(head, a.length - tail);
	const y = b.slice(head, b.length - tail);
	const start = a.slice(0, head).join("").length;
	if (x.length === 0 && y.length === 0) return [];
	if (x.length * y.length > 4_000_000 || x.length === 0 || y.length === 0)
		return [{ from: start, to: start + x.join("").length, insert: y.join("") }];
	const width = y.length + 1;
	const table = new Uint16Array((x.length + 1) * width);
	for (let i = x.length - 1; i >= 0; i -= 1)
		for (let j = y.length - 1; j >= 0; j -= 1)
			table[i * width + j] =
				x[i] === y[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
	const edits: { from: number; to: number; insert: string }[] = [];
	let i = 0;
	let j = 0;
	let at = start;
	let open: { from: number; to: number; insert: string } | null = null;
	while (i < x.length || j < y.length) {
		if (i < x.length && j < y.length && x[i] === y[j]) {
			open = null;
			at += x[i]!.length;
			i += 1;
			j += 1;
			continue;
		}
		if (!open) {
			open = { from: at, to: at, insert: "" };
			edits.push(open);
		}
		if (j < y.length && (i === x.length || table[i * width + j + 1]! >= table[(i + 1) * width + j]!)) {
			open.insert += y[j];
			j += 1;
		} else {
			at += x[i]!.length;
			open.to = at;
			i += 1;
		}
	}
	return edits.reverse();
}

/** Turns the text into `next` with small edits, so that somebody typing in another word loses nothing. */
export function updateRich(text: Y.Text, next: RichText): void {
	ensureClosed(text);
	for (const edit of diffText(plainText(readRich(text)), plainText(next))) {
		replaceText(text, edit.from, edit.to, edit.insert, attrsAt(readRich(text), edit.from));
	}
	let at = 0;
	const now = readRich(text);
	next.forEach((para, i) => {
		const start = at;
		for (const run of para.runs) {
			for (const piece of sliceRich(now, at, at + run.text.length)) {
				let inner = at;
				for (const old of piece.runs) {
					if (!sameAttrs(old.attrs, run.attrs)) text.format(inner, old.text.length, nulled(run.attrs as Attrs, RUN_KEYS));
					inner += old.text.length;
				}
			}
			at += run.text.length;
		}
		if (!sameAttrs(now[i]!.attrs, para.attrs)) formatParagraphs(text, start, start, nulled(para.attrs as Attrs, PARA_KEYS));
		at += 1;
	});
}
