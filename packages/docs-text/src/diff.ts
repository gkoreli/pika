export interface TextChange {
	from: number;
	to: number;
	insert: string;
}

/**
 * The changes that turn one text into another, in ascending order and with offsets in `before`. Small, so that
 * whatever is anchored in the text they do not touch stays where it is. Myers' algorithm on characters; when more
 * than `LIMIT` edits would be needed, the middle is replaced as one.
 */
export function diffText(before: string, after: string): TextChange[] {
	let start = 0;
	const shorter = Math.min(before.length, after.length);
	while (start < shorter && before[start] === after[start]) start++;
	let end = 0;
	while (end < shorter - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
	// Never split a surrogate pair.
	if (start > 0 && isHigh(before.charCodeAt(start - 1))) start--;
	if (end > 0 && isLow(before.charCodeAt(before.length - end))) end--;
	const a = before.slice(start, before.length - end);
	const b = after.slice(start, after.length - end);
	if (a === "" && b === "") return [];
	if (a === "" || b === "") return [{ from: start, to: start + a.length, insert: b }];
	const tokensA = tokenize(a);
	const tokensB = tokenize(b);
	const steps = myers(tokensA, tokensB);
	if (!steps) return [{ from: start, to: start + a.length, insert: b }];
	const changes: TextChange[] = [];
	let at = start;
	for (const step of steps) {
		if (step.kind === "keep") {
			at += step.text.length;
			continue;
		}
		const last = changes[changes.length - 1];
		const open = last && last.to === at ? last : undefined;
		if (step.kind === "delete") {
			if (open) open.to += step.text.length;
			else changes.push({ from: at, to: at + step.text.length, insert: "" });
			at += step.text.length;
		} else if (open) open.insert += step.text;
		else changes.push({ from: at, to: at, insert: step.text });
	}
	return changes;
}

const LIMIT = 400;
const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Words, spaces, and single other characters: a replaced word is one change, not a scatter of letters it shares. */
function tokenize(text: string): string[] {
	return text.match(/[A-Za-z\d]+|\s|[^\sA-Za-z\d]/gu) ?? [];
}

type Step = { kind: "keep" | "delete" | "insert"; text: string };

function myers(a: readonly string[], b: readonly string[]): Step[] | undefined {
	const max = Math.min(a.length + b.length, LIMIT);
	// Every diagonal k is in [-max, max]. Leave a slot on either side for k - 1 and k + 1.
	const offset = max + 1;
	const v = new Int32Array(2 * max + 3);
	const trace: Int32Array[] = [];
	for (let d = 0; d <= max; d++) {
		trace.push(v.slice());
		for (let k = -d; k <= d; k += 2) {
			const down = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!);
			let x = down ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
			let y = x - k;
			while (x < a.length && y < b.length && a[x] === b[y]) {
				x++;
				y++;
			}
			v[offset + k] = x;
			if (x >= a.length && y >= b.length) return backtrack(a, b, trace, d, offset);
		}
	}
	return undefined;
}

function backtrack(a: readonly string[], b: readonly string[], trace: readonly Int32Array[], depth: number, offset: number): Step[] {
	const steps: Step[] = [];
	let x = a.length;
	let y = b.length;
	for (let d = depth; d > 0; d--) {
		const v = trace[d]!;
		const k = x - y;
		const down = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!);
		const previousK = down ? k + 1 : k - 1;
		const previousX = v[offset + previousK]!;
		const previousY = previousX - previousK;
		while (x > previousX && y > previousY) {
			steps.push({ kind: "keep", text: a[--x]! });
			y--;
		}
		if (down) steps.push({ kind: "insert", text: b[--y]! });
		else steps.push({ kind: "delete", text: a[--x]! });
	}
	while (x > 0 && y > 0) {
		steps.push({ kind: "keep", text: a[--x]! });
		y--;
	}
	return steps.reverse();
}
