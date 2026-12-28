import { isHex } from "./text/color.ts";
import { COLOR_TOKENS } from "./text/types.ts";

/** Checks of what an agent writes. Each returns the value to store, or throws what is wrong with it. */

export type Check = (value: unknown) => unknown;
export const number =
	(low: number, high: number): Check =>
	(value) => {
		if (typeof value !== "number" || !Number.isFinite(value) || value < low || value > high)
			throw new Error(`must be a number from ${low} to ${high}`);
		return value;
	};
export const flag: Check = (value) => {
	if (typeof value !== "boolean") throw new Error("must be true or false");
	return value;
};
export const word: Check = (value) => {
	if (typeof value !== "string") throw new Error("must be a string");
	return value;
};
export const one =
	(list: readonly string[]): Check =>
	(value) => {
		if (typeof value !== "string" || !list.includes(value)) throw new Error(`must be one of: ${list.join(", ")}`);
		return value;
	};
export const paint: Check = (value) => {
	if (isHex(value) || COLOR_TOKENS.includes(value as never)) return value;
	throw new Error(`must be "#rrggbb" or one of: ${COLOR_TOKENS.join(", ")}`);
};
export const paintOrNone: Check = (value) => (value === "none" ? value : paint(value));
export const point: Check = (value) => {
	if (!Array.isArray(value) || value.length !== 2 || !value.every(Number.isFinite)) throw new Error("must be [x, y]");
	return value;
};

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join()}]`;
	if (value !== null && typeof value === "object")
		return `{${Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([key, entry]) => `${key}:${canonical(entry)}`)
			.join()}}`;
	return JSON.stringify(value) ?? "null";
}

/** Four letters that change when the value does. */
export function hash(value: unknown): string {
	let h = 0x811c9dc5;
	const text = canonical(value);
	for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
	return ((h >>> 0) % 36 ** 4).toString(36).padStart(4, "0");
}
