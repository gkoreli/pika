/** A moment as milliseconds, from a number or a date. A leaf: the client of the nodes needs it without the views of a transcript. */
export function parseEpochMs(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}
