/** Equality of JSON-like values. An absent field equals an undefined one. */
export function deepEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
	}
	if (Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) return false;
	const [left, right] = [a as Record<string, unknown>, b as Record<string, unknown>];
	for (const key in left) if (!deepEqual(left[key], right[key])) return false;
	for (const key in right) if (right[key] !== undefined && left[key] === undefined) return false;
	return true;
}

/** An empty cell and an unchecked checkbox are the same value. */
export function sameValue(a: unknown, b: unknown): boolean {
	const plain = (value: unknown) => (value === undefined || value === false ? null : value);
	return deepEqual(plain(a), plain(b));
}
