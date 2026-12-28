const DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz";

export type Random = () => number;

const digit = (char: string | undefined): number => (char === undefined ? 0 : DIGITS.indexOf(char));

function midpoint(a: string, b: string | null): string {
	if (b !== null) {
		let n = 0;
		while (n < b.length && (a[n] ?? "0") === b[n]) n += 1;
		if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
	}
	const low = digit(a[0]);
	const high = b === null ? DIGITS.length : digit(b[0]);
	if (high - low > 1) return DIGITS[Math.round((low + high) / 2)]!;
	if (b !== null && b.length > 1) return b[0]!;
	return DIGITS[low]! + midpoint(a.slice(1), null);
}

/** Two digits, never ending in "0", so that two clients inserting at one place rarely produce the same key. */
const jitter = (random: Random): string => DIGITS[Math.floor(random() * 36)]! + DIGITS[1 + Math.floor(random() * 35)]!;

/** A key that sorts strictly between `a` and `b` (null: no bound). Keys compare as plain strings. */
export function orderBetween(a: string | null, b: string | null, random: Random = Math.random): string {
	if (a !== null && b !== null && a >= b) throw new Error(`orderBetween: "${a}" is not before "${b}"`);
	if (b === null) {
		const next = Number.parseInt((a ?? "1").slice(0, 4).padEnd(4, "0"), 36) + 36;
		if (next < 36 ** 4) return next.toString(36).padStart(4, "0") + jitter(random);
	}
	const middle = midpoint(a ?? "", b);
	const spread = middle + jitter(random);
	return b === null || spread < b ? spread : middle;
}

/** `count` increasing keys between `a` and `b`. */
export function ordersBetween(a: string | null, b: string | null, count: number, random: Random = Math.random): string[] {
	const out: string[] = [];
	let low = a;
	for (let i = 0; i < count; i += 1) {
		low = orderBetween(low, b, random);
		out.push(low);
	}
	return out;
}

export function byOrder(a: { order: string; id: string }, b: { order: string; id: string }): number {
	if (a.order !== b.order) return a.order < b.order ? -1 : 1;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function newId(prefix: string, taken: (id: string) => boolean, random: Random = Math.random): string {
	for (;;) {
		let id = prefix;
		for (let i = 0; i < 5; i += 1) id += DIGITS[Math.floor(random() * 36)]!;
		if (!taken(id)) return id;
	}
}
