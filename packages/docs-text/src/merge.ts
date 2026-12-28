/**
 * Three-way merge of a text that two sides changed, finer than lines: a Markdown paragraph is one long line. It works on
 * plain strings and loads nothing else, so that the workspace can use it without the document engine. Line ends are "\n".
 */
import { diffText, type TextChange } from "./diff.ts";

export type { TextChange } from "./diff.ts";

/** Letters of scripts that separate words with spaces. In others, each character stands for itself. */
const WORD = /[0-9A-Za-z_\u00c0-\u052f]/;
const isWord = (char: string | undefined): boolean => char !== undefined && WORD.test(char);
/** Largest table for comparing lines, in cells. Beyond it the lines between the common head and tail count as one change. */
const MAX_CELLS = 4_000_000;
/** Changes of the two sides that are closer than this on one line are in the same place: "lazy cat" and "sleepy dog". */
export const NEAR_CHARS = 3;

/** The changes that turn `before` into `after`: ascending, apart from each other, and of whole words. */
export function hunks(before: string, after: string): TextChange[] {
	return widen(before, letterHunks(before, after));
}

/** A save can outlive its acknowledgement. Check both alignments: unrelated
 * edits can make a diff attach the same paragraph to different blank lines.
 * If both histories (or neither) fit, neither skipping nor replaying is safe. */
export function editState(disk: string, base: string, sent: string): "applied" | "missing" | "unclear" {
	if (disk === sent || base === sent) return "applied";
	if (disk === base) return "missing";
	const after = untouched(disk, base, sent);
	const before = untouched(disk, sent, base);
	if (after === before) return "unclear";
	return after ? "applied" : "missing";
}

export function holds(disk: string, base: string, sent: string): boolean {
	return editState(disk, base, sent) === "applied";
}

function untouched(disk: string, base: string, sent: string): boolean {
	const undo = hunks(sent, base);
	// Equal rows can be inserted or removed at either end of a run. An
	// insertion can also fall on either side of a blank line. Include all
	// equivalent positions, without claiming the neighbouring words.
	const ranges = undo.map(({ from, to, insert }, index) => {
		let start = from;
		let end = to;
		if (!insert || from === to) {
			const unit = insert || sent.slice(from, to);
			const floor = undo[index - 1]?.to ?? 0;
			const ceiling = undo[index + 1]?.from ?? sent.length;
			while (start > floor && sent[start - 1] === unit[unit.length - 1 - ((from - start) % unit.length)]) start--;
			while (end < ceiling && sent[end] === unit[(end - to) % unit.length]) end++;
		}
		return { start, end, from, to, rows: insert.includes("\n") || sent.slice(from, to).includes("\n") };
	});
	let i = 0;
	for (const other of hunks(sent, disk)) {
		// An edit to a cell on the neighbouring row can share a suffix
		// (e.g. " | 42 |\n") with the inserted row. It cannot be another
		// alignment of that row unless it too inserts or removes a line.
		const rows = other.insert.includes("\n") || sent.slice(other.from, other.to).includes("\n");
		while (i < ranges.length && ranges[i]!.end < other.from) i++;
		for (let j = i; j < ranges.length && ranges[j]!.start <= other.to; j++) {
			const range = ranges[j]!;
			if (!range.rows || rows || (range.from <= other.to && range.to >= other.from)) return false;
		}
	}
	return true;
}

/** `text` with ascending changes made. */
export function applyChanges(text: string, changes: readonly TextChange[], from = 0, to = text.length): string {
	let out = "";
	let at = from;
	for (const change of changes) {
		out += text.slice(at, change.from) + change.insert;
		at = change.to;
	}
	return out + text.slice(at, to);
}

const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/**
 * The same without whole words: a letter typed into a word is one letter. Lines first, then words inside the runs that
 * differ, because `diffText` gives up on a long text with many edits.
 */
export function letterHunks(before: string, after: string): TextChange[] {
	if (before === after) return [];
	const shorter = Math.min(before.length, after.length);
	let start = 0;
	while (start < shorter && before.charCodeAt(start) === after.charCodeAt(start)) start++;
	// `lastIndexOf` takes a negative position for 0.
	start = start === 0 ? 0 : before.lastIndexOf("\n", start - 1) + 1;
	let end = 0;
	while (end < shorter - start && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++;
	// The common tail begins behind a line end that both have.
	const tail = before.indexOf("\n", before.length - end);
	end = end === 0 || tail < 0 ? 0 : before.length - tail - 1;
	const a = linesOf(before.slice(start, before.length - end));
	const b = linesOf(after.slice(start, after.length - end));
	const changes: TextChange[] = [];
	let at = start;
	let [i, j] = [0, 0];
	for (const [x, y] of [...commonLines(a, b), [a.length, b.length] as const]) {
		const old = a.slice(i, x).join("");
		for (const change of diffText(old, b.slice(j, y).join(""))) changes.push({ from: at + change.from, to: at + change.to, insert: change.insert });
		at += old.length + (a[x]?.length ?? 0);
		[i, j] = [x + 1, y + 1];
	}
	return changes;
}

/** Pairs of equal lines, a longest common part. */
function commonLines(a: readonly string[], b: readonly string[]): [number, number][] {
	const [rows, columns] = [a.length, b.length];
	if (rows === 0 || columns === 0 || rows * columns > MAX_CELLS) return [];
	const width = columns + 1;
	const common = new Uint32Array((rows + 1) * width);
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = columns - 1; j >= 0; j--) {
			common[i * width + j] = a[i] === b[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
		}
	}
	const pairs: [number, number][] = [];
	for (let i = 0, j = 0; i < rows && j < columns; ) {
		if (a[i] === b[j]) pairs.push([i++, j++]);
		else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) i++;
		else j++;
	}
	return pairs;
}

/** Widens changes to whole words, so that "sunny" to "rainy" is not "sun" to "rai", and joins those that then touch. */
function widen(before: string, changes: readonly TextChange[]): TextChange[] {
	const out: TextChange[] = [];
	for (const [index, change] of changes.entries()) {
		let { from, to, insert } = change;
		const last = out.at(-1);
		const floor = last?.to ?? 0;
		// Never into the next change: what stands there is not what the other text has.
		const ceiling = changes[index + 1]?.from ?? before.length;
		while (from > floor && isWord(before[from - 1]) && ((to > from && isWord(before[from])) || isWord(insert[0]))) {
			from--;
			insert = before[from]! + insert;
		}
		while (to < ceiling && isWord(before[to]) && ((to > from && isWord(before[to - 1])) || isWord(insert.at(-1)))) {
			insert += before[to]!;
			to++;
		}
		if (last && from === last.to) {
			last.to = to;
			last.insert += insert;
		} else out.push({ from, to, insert });
	}
	return out;
}

export type MergePart =
	| { kind: "text"; text: string }
	/** Both sides changed this place, and not in the same way. */
	| { kind: "conflict"; base: string; mine: string; theirs: string };

/** Nothing that either side wrote is dropped: it is in a text, or in a conflict with both sides. */
export function merge(base: string, mine: string, theirs: string, near = NEAR_CHARS): MergePart[] {
	const all = [
		...hunks(base, mine).map((change) => ({ ...change, mine: true })),
		...hunks(base, theirs).map((change) => ({ ...change, mine: false })),
	].sort((a, b) => a.from - b.from || a.to - b.to);
	const parts: MergePart[] = [];
	const push = (text: string) => {
		if (!text) return;
		const last = parts.at(-1);
		if (last?.kind === "text") last.text += text;
		else parts.push({ kind: "text", text });
	};
	let at = 0;
	for (let i = 0; i < all.length; ) {
		const first = all[i++]!;
		const group = [first];
		let to = first.to;
		for (; i < all.length; i++) {
			const next = all[i]!;
			const gap = next.from - to;
			const other = group.some((change) => change.mine !== next.mine);
			if (!(gap < 0 || (other && (gap === 0 || (gap <= near && !base.slice(to, next.from).includes("\n")))))) break;
			group.push(next);
			to = Math.max(to, next.to);
		}
		push(base.slice(at, first.from));
		at = to;
		const [ours, others] = [group.filter((change) => change.mine), group.filter((change) => !change.mine)];
		const x = applyChanges(base, ours, first.from, to);
		const y = applyChanges(base, others, first.from, to);
		if (others.length === 0 || x === y) push(x);
		else if (ours.length === 0) push(y);
		else parts.push({ kind: "conflict", base: base.slice(first.from, to), mine: x, theirs: y });
	}
	push(base.slice(at));
	return parts;
}

export const conflictsIn = (parts: readonly MergePart[]): number => parts.filter((part) => part.kind === "conflict").length;

/** The merged text, with one side's words in the places of conflict. */
export const pick = (parts: readonly MergePart[], side: "mine" | "theirs"): string => parts.map((part) => (part.kind === "text" ? part.text : part[side])).join("");
