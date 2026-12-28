import { attrsAt, paragraphIndex, plainText, readRich, replaceText } from "../text/rich.ts";
import type { RichText, RunAttrs } from "../text/types.ts";
import type * as Y from "yjs";

export interface TextRange {
	/** Where the selection started; it stays while the other end moves. */
	anchor: number;
	head: number;
}
export const rangeStart = (range: TextRange): number => Math.min(range.anchor, range.head);
export const rangeEnd = (range: TextRange): number => Math.max(range.anchor, range.head);

export interface TextEdit {
	from: number;
	to: number;
	insert: string;
}

/**
 * The one edit between two values of a field. `caret` is where the caret is afterwards: it tells which of several equal
 * letters was typed, so that a second "l" in "hello" goes where it was typed and takes the format of that place.
 */
export function fieldEdit(before: string, after: string, caret: number): TextEdit | null {
	if (before === after) return null;
	const most = Math.min(before.length, after.length);
	let tail = 0;
	while (tail < most && tail < after.length - caret && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
	let head = 0;
	while (head < most - tail && before[head] === after[head]) head += 1;
	return { from: head, to: before.length - tail, insert: after.slice(head, after.length - tail) };
}

type Delta = { retain?: number; insert?: unknown; delete?: number }[];

const sizeOf = (insert: unknown): number => (typeof insert === "string" ? insert.length : 1);

/** Where a position is after a change made by somebody else. Text inserted exactly there goes in front of it when `after`. */
export function mapPosition(delta: Delta, position: number, after: boolean): number {
	let old = 0;
	let now = position;
	for (const op of delta) {
		if (op.retain !== undefined) old += op.retain;
		else if (op.insert !== undefined) {
			if (old < position || (old === position && after)) now += sizeOf(op.insert);
		} else if (op.delete !== undefined) {
			now -= Math.max(0, Math.min(position, old + op.delete) - old);
			old += op.delete;
		}
		if (old > position) break;
	}
	return now;
}

/** What is left of `[from, to)`: text somebody else inserted in between is not part of it. */
export function mapDeletion(deltas: Delta[], from: number, to: number): [number, number][] {
	let ranges: [number, number][] = [[from, to]];
	for (const delta of deltas) {
		const next: [number, number][] = [];
		for (const [a, b] of ranges) {
			let start = a;
			let old = 0;
			for (const op of delta) {
				if (op.retain !== undefined) old += op.retain;
				else if (op.delete !== undefined) old += op.delete;
				else if (old > start && old < b) {
					next.push([mapPosition(delta, start, true), mapPosition(delta, old, false)]);
					start = old;
				}
			}
			next.push([mapPosition(delta, start, true), mapPosition(delta, b, false)]);
		}
		ranges = next.filter(([a, b]) => b > a);
	}
	return ranges;
}

export interface TextState {
	rich: RichText;
	text: string;
	range: TextRange;
	/** The part an input method is still composing. */
	composing: { from: number; to: number } | null;
}

/**
 * Connects a `<textarea>` to a `Y.Text`. The field does what only the system can do: input methods, dictation, accents,
 * word movement, autocorrection. The text itself is drawn by the slide.
 *
 * While an input method composes, nothing is written to the document, and edits of others are kept back from the field,
 * because touching it would end the composition. When it ends, the result goes to where its place is by then.
 */
export class TextSession {
	state: TextState;
	readonly text: Y.Text;
	readonly field: HTMLTextAreaElement;
	/** Format for the next typed character, set by a command without a selection. */
	pending: RunAttrs | null = null;

	readonly #write: (run: () => void, composed: boolean) => void;
	readonly #isLocal: (origin: unknown) => boolean;
	readonly #changed: () => void;
	/** The text and the selection when the composition began. */
	#base: { rich: RichText; text: string; range: TextRange } | null = null;
	#remote: Delta[] = [];
	#typing = false;

	constructor(options: {
		text: Y.Text;
		field: HTMLTextAreaElement;
		/** `composed` when it is the result of a composition, which is a step of undo of its own. */
		write: (run: () => void, composed: boolean) => void;
		isLocal: (origin: unknown) => boolean;
		changed: () => void;
		range?: TextRange;
	}) {
		this.text = options.text;
		this.field = options.field;
		this.#write = options.write;
		this.#isLocal = options.isLocal;
		this.#changed = options.changed;
		const rich = readRich(this.text);
		const text = plainText(rich);
		const range = options.range ?? { anchor: text.length, head: text.length };
		this.state = { rich, text, range, composing: null };
		this.#show();
		this.text.observe(this.#onText);
		this.field.addEventListener("input", this.#onInput);
		this.field.addEventListener("compositionstart", this.#onCompositionStart);
		this.field.addEventListener("compositionend", this.#onCompositionEnd);
		this.field.ownerDocument.addEventListener("selectionchange", this.#onSelection);
		this.field.addEventListener("select", this.#onSelection);
		// A page that ends sends no compositionend.
		this.field.ownerDocument.defaultView?.addEventListener("pagehide", this.#onCompositionEnd);
	}

	destroy(): void {
		// A blur can come before the end of the composition. What was composed so far is kept, as in any text field.
		if (this.#base) this.#onCompositionEnd();
		this.text.unobserve(this.#onText);
		this.field.removeEventListener("input", this.#onInput);
		this.field.removeEventListener("compositionstart", this.#onCompositionStart);
		this.field.removeEventListener("compositionend", this.#onCompositionEnd);
		this.field.ownerDocument.removeEventListener("selectionchange", this.#onSelection);
		this.field.removeEventListener("select", this.#onSelection);
		this.field.ownerDocument.defaultView?.removeEventListener("pagehide", this.#onCompositionEnd);
	}

	/** Somebody deleted the element that the text belongs to. */
	get gone(): boolean {
		return this.text._item?.deleted === true;
	}

	get composing(): boolean {
		return this.#base !== null;
	}

	select(range: TextRange): void {
		const { length } = this.state.text;
		const clamp = (value: number) => Math.max(0, Math.min(length, value));
		const next = { anchor: clamp(range.anchor), head: clamp(range.head) };
		if (next.anchor !== this.state.range.anchor || next.head !== this.state.range.head) this.pending = null;
		this.state = { ...this.state, range: next };
		this.#show();
		this.#changed();
	}

	/** Replaces the selection, or the given range, and puts the caret behind the new text. */
	insert(insert: string, range = this.state.range): void {
		const from = rangeStart(range);
		this.#apply({ from, to: rangeEnd(range), insert });
		this.select({ anchor: from + insert.length, head: from + insert.length });
	}

	#attrs(rich: RichText, edit: TextEdit): RunAttrs {
		return (
			this.pending ?? attrsAt(rich, edit.to > edit.from && edit.from === paragraphStartOf(rich, edit.from) ? edit.from + 1 : edit.from)
		);
	}

	#apply(edit: TextEdit): void {
		const attrs = this.#attrs(this.state.rich, edit);
		this.#typing = true;
		try {
			this.#write(() => replaceText(this.text, edit.from, edit.to, edit.insert, attrs), false);
		} finally {
			this.#typing = false;
		}
		this.pending = null;
		this.#read();
	}

	#read(): void {
		const rich = readRich(this.text);
		this.state = { ...this.state, rich, text: plainText(rich) };
	}

	#show(): void {
		const { text, range } = this.state;
		if (this.field.value !== text) this.field.value = text;
		const [start, end] = [rangeStart(range), rangeEnd(range)];
		if (this.field.selectionStart !== start || this.field.selectionEnd !== end)
			this.field.setSelectionRange(start, end, range.head < range.anchor ? "backward" : "forward");
	}

	readonly #onText = (event: Y.YTextEvent): void => {
		if (this.#typing) return;
		if (this.#base) {
			this.#remote.push(event.delta as Delta);
			return;
		}
		const { range } = this.state;
		this.#read();
		const limit = (value: number) => Math.min(value, this.state.text.length);
		// Undo and formatting are local, but they move text in the same way.
		const own = this.#isLocal(event.transaction.origin);
		const delta = event.delta as Delta;
		this.state = {
			...this.state,
			range: { anchor: limit(mapPosition(delta, range.anchor, own)), head: limit(mapPosition(delta, range.head, own)) },
		};
		this.#show();
		this.#changed();
	};

	readonly #caret = (): TextRange => {
		const { selectionStart, selectionEnd, selectionDirection } = this.field;
		return selectionDirection === "backward"
			? { anchor: selectionEnd, head: selectionStart }
			: { anchor: selectionStart, head: selectionEnd };
	};

	readonly #onInput = (): void => {
		if (this.gone) return;
		if (this.#base) {
			this.#preview();
			return;
		}
		const edit = fieldEdit(this.state.text, this.field.value, this.field.selectionStart);
		if (edit) this.#apply(edit);
		this.state = { ...this.state, range: this.#caret() };
		this.#show();
		this.#changed();
	};

	readonly #onCompositionStart = (): void => {
		this.#base = { rich: this.state.rich, text: this.state.text, range: this.#caret() };
		this.#remote = [];
		this.#changed();
	};

	/** Shows what is being composed, without writing it. */
	#preview(): void {
		const base = this.#base!;
		const edit = fieldEdit(base.text, this.field.value, this.field.selectionStart);
		if (!edit) {
			this.state = { ...this.state, rich: base.rich, text: base.text, range: this.#caret(), composing: null };
		} else {
			const attrs = this.#attrs(base.rich, edit);
			this.state = {
				rich: spliceRich(base.rich, edit, attrs),
				text: this.field.value,
				range: this.#caret(),
				composing: { from: edit.from, to: edit.from + edit.insert.length },
			};
		}
		this.#changed();
	}

	readonly #onCompositionEnd = (): void => {
		const base = this.#base;
		if (!base) return;
		if (this.gone) {
			// There is nothing to show. The session keeps what is written into something that others deleted.
			this.#base = null;
			this.#remote = [];
			const insert = fieldEdit(base.text, this.field.value, this.field.selectionStart)?.insert;
			if (insert) this.#write(() => this.text.insert(this.text.length, insert), true);
			return;
		}
		const edit = fieldEdit(base.text, this.field.value, this.field.selectionStart);
		// Cancelled over a selection: the browser has deleted that by now, but nothing took its place, so it stays.
		const [start, end] = [rangeStart(base.range), rangeEnd(base.range)];
		const cancelled = end > start && this.field.value === base.text.slice(0, start) + base.text.slice(end);
		const caret = cancelled ? base.range : this.#caret();
		this.#base = null;
		const remote = this.#remote;
		this.#remote = [];
		if (edit && !cancelled) {
			const attrs = this.#attrs(base.rich, edit);
			let at = edit.from;
			for (const delta of remote) at = mapPosition(delta, at, true);
			this.#typing = true;
			try {
				this.#write(() => {
					for (const [from, to] of mapDeletion(remote, edit.from, edit.to).reverse()) replaceText(this.text, from, to, "", {});
					if (edit.insert) replaceText(this.text, at, at, edit.insert, attrs);
				}, true);
			} finally {
				this.#typing = false;
			}
			this.pending = null;
			this.#read();
			const moved = at + (caret.head - edit.from);
			this.state = { ...this.state, range: { anchor: moved, head: moved }, composing: null };
		} else {
			this.#read();
			let { anchor, head } = caret;
			for (const delta of remote) {
				// What others wrote directly in front of a selection does not belong to it.
				const [forward, backward] = [anchor < head, head < anchor];
				anchor = mapPosition(delta, anchor, forward);
				head = mapPosition(delta, head, backward);
			}
			this.state = { ...this.state, range: { anchor, head }, composing: null };
		}
		this.#show();
		this.#changed();
	};

	readonly #onSelection = (): void => {
		if (this.field.ownerDocument.activeElement !== this.field || this.field.value !== this.state.text) return;
		const range = this.#caret();
		if (range.anchor === this.state.range.anchor && range.head === this.state.range.head) return;
		// A field without a direction reports "forward"; keep ours when it is the same stretch of text.
		if (rangeStart(range) === rangeStart(this.state.range) && rangeEnd(range) === rangeEnd(this.state.range)) return;
		if (!this.#base) this.pending = null;
		this.state = { ...this.state, range };
		this.#changed();
	};
}

function paragraphStartOf(rich: RichText, offset: number): number {
	let at = 0;
	const index = paragraphIndex(rich, offset);
	for (let i = 0; i < index; i += 1) at += rich[i]!.runs.reduce((sum, run) => sum + run.text.length, 0) + 1;
	return at;
}

/** A copy of the text with one edit. The composition has no line breaks. */
export function spliceRich(rich: RichText, edit: TextEdit, attrs: RunAttrs): RichText {
	const cut = (from: number, to: number): RichText => {
		const out: RichText = [];
		let at = 0;
		for (const para of rich) {
			const runs = [];
			const start = at;
			for (const run of para.runs) {
				const text = run.text.slice(Math.max(0, from - at), Math.max(0, to - at));
				if (text) runs.push({ text, attrs: run.attrs });
				at += run.text.length;
			}
			if (start <= to && at >= from) out.push({ runs, attrs: para.attrs });
			at += 1;
		}
		return out;
	};
	const before = cut(0, edit.from);
	const after = cut(edit.to, Number.MAX_SAFE_INTEGER);
	const first = before.pop()!;
	const last = after.shift() ?? { runs: [], attrs: first.attrs };
	const middle = edit.insert ? [{ text: edit.insert, attrs }] : [];
	return [...before, { runs: [...first.runs, ...middle, ...last.runs], attrs: first.attrs }, ...after];
}
