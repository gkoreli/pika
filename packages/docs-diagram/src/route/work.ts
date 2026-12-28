/**
 * Limits of the work that leading the lines of one page may take. They count what is done and never look at a clock: every
 * client leads the lines for itself, and the same document has to give the same lines on a slow machine and on a fast one.
 * Changing one of them changes how dense pages look, so all clients have to change it together.
 */
export const LIMITS = {
	/** Points of the grid for one line. Its search keeps 39 bytes for each. */
	cells: 1_000_000,
	/** For one line. A step of the search counts as 64, and all else by about how long it takes beside that. */
	line: 100_000_000,
	/** For all lines of a page. A line may still go over it by what one line may take. */
	page: 1_000_000_000,
	/** Comparisons of lines with lines, and with the shapes beside them, that put them side by side. */
	pairs: 100_000_000,
	/** Comparisons that find places for the labels of a page. Those after it stay where they are wished, whatever they cover. */
	labels: 6_000_000,
	/** Bends set by hand that one line is led through. */
	bends: 200,
	/** Bytes of the routes that are remembered. */
	memory: 8_000_000,
};

/** What the lines of one page took so far, in the units of `LIMITS.page` and `LIMITS.pairs`. */
export interface Effort {
	routed: number;
	compared: number;
}

/** Thrown when a line has used up its work. Never leaves the search for that line. */
export class SpentError extends Error {}

/** The work for one line. */
export class Work {
	readonly #limit: number;
	spent = 0;
	constructor(limit: number) {
		this.#limit = limit;
	}
	spend(count: number): void {
		this.spent += count;
		if (this.spent > this.#limit) throw new SpentError();
	}
}
