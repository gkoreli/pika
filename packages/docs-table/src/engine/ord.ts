/** The manual order of rows: texts over 62 characters, compared by code point, between any two of which there is room for more. */

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = 62n;
const WIDTH = 10;
/** Room left between rows that are added at the end or the start. */
const STRIDE = BASE ** 5n;
const VALUE = new Map([...DIGITS].map((digit, i) => [digit, BigInt(i)]));

function toNumber(key: string, width: number): bigint {
	let value = 0n;
	for (let i = 0; i < width; i++) value = value * BASE + (i < key.length ? VALUE.get(key[i]!)! : 0n);
	return value;
}
function toKey(value: bigint, width: number): string {
	let key = "";
	for (let rest = value, i = 0; i < width; i++, rest /= BASE) key = DIGITS[Number(rest % BASE)]! + key;
	return key;
}

/** The key of row `i` in a block of at most 100,000 rows that all stand between `base` and every other key behind it, those made later included. */
export function keyBehind(base: string, i: number): string {
	// Room for some thousand rows between any two.
	return base + toKey(BigInt(i + 1) * BASE ** 2n, 5);
}

/** `count` keys in order, strictly between `low` and `high`; null is the open end. */
export function keysBetween(low: string | null, high: string | null, count: number): string[] {
	if (low !== null && high !== null && low >= high) throw new Error(`no order key fits between ${low} and ${high}`);
	const needed = BigInt(count + 1);
	for (let width = WIDTH; ; width += 4) {
		const from = low === null ? 0n : toNumber(low, width);
		const to = high === null ? BASE ** BigInt(width) : toNumber(high, width);
		if (to - from <= needed) continue;
		// In the middle when the table is empty, so that rows can go to both ends.
		if (low === null && high === null) {
			const start = to / 2n;
			if (start + STRIDE * needed < to) return Array.from({ length: count }, (_, i) => toKey(start + STRIDE * BigInt(i), width));
		}
		const step = low === null || high === null ? (STRIDE * needed <= to - from ? STRIDE : (to - from) / needed) : (to - from) / needed;
		const start = low === null && high !== null ? to - step * needed : from;
		return Array.from({ length: count }, (_, i) => toKey(start + step * BigInt(i + 1), width));
	}
}
