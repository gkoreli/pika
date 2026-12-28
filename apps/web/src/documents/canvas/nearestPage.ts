type Pages = readonly { id: string }[];

/** Distance is measured in the old order, so new pages before the open
 * one do not change its neighbours. Prefer the next page in a tie. */
export function nearestPage(before: Pages, open: string, after: Pages): string | undefined {
	if (!after.length) return;
	const ids = new Set(after.map((page) => page.id));
	if (ids.has(open)) return open;
	const at = before.findIndex((page) => page.id === open);
	if (at < 0) return after[0]!.id;
	for (let distance = 1; distance < before.length; distance++) {
		for (const index of [at + distance, at - distance]) {
			const page = before[index];
			if (page && ids.has(page.id)) return page.id;
		}
	}
	return after[Math.min(at, after.length - 1)]!.id;
}
