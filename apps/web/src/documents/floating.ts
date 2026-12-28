/** A floating selection bar and a comment field use the same order of preference. */
const GAP = 6;
export const MARGIN = 8;

interface Place {
	left: number;
	top: number;
}

export interface Room {
	at: DOMRect;
	box: { width: number; height: number };
	area: DOMRect;
	card?: DOMRect | undefined;
	/** Other bars of the canvas and marks that can be clicked. */
	avoid: readonly DOMRect[];
}

type Rect = Pick<DOMRect, "left" | "top" | "right" | "bottom">;
type Side = Place & { side: string };
const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(value, high));
const overlap = (a: Rect, b: Rect) =>
	Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

/**
 * Compare covered areas in order. Even a sliver of the selection matters
 * more than the entire card, and the card comes before every other obstacle.
 * Prefer nearby places on ties. Only search the edges if none is clear.
 */
export function placeClear({
	at,
	box,
	area,
	card,
	avoid,
	keep = [],
	last,
	hold = false,
}: Room & {
	/** Other editable elements, in viewport coordinates. */
	keep?: readonly DOMRect[] | undefined;
	last?: string | undefined;
	hold?: boolean;
}): Side & { blocked?: Rect[] } {
	const [left, right] = [Math.max(at.left, area.left), Math.min(at.right, area.right)];
	const [top, bottom] = [Math.max(at.top, area.top), Math.min(at.bottom, area.bottom)];
	const seen = { left, right, top, bottom };
	const others = [...avoid, ...keep];
	const [firstLeft, lastLeft] = [area.left + MARGIN, Math.max(area.left + MARGIN, area.right - box.width - MARGIN)];
	const [firstTop, lastTop] = [area.top + MARGIN, Math.max(area.top + MARGIN, area.bottom - box.height - MARGIN)];
	const place = (side: string, x: number, y: number): Side => ({
		side,
		left: clamp(x, firstLeft, lastLeft),
		top: clamp(y, firstTop, lastTop),
	});
	const bounds = (p: Place) => ({ ...p, right: p.left + box.width, bottom: p.top + box.height });
	const end = right - box.width;
	const places = [
		place("below", left, bottom + GAP),
		place("above", left, top - box.height - GAP),
		place("left", left - box.width - GAP, top),
		place("right", right + GAP, top),
		place("below-end", end, bottom + GAP),
		place("above-end", end, top - box.height - GAP),
	];
	const clear = (p: Side) => {
		const rect = bounds(p);
		return !overlap(rect, seen) && !(card && overlap(rect, card)) && !others.some((other) => overlap(rect, other));
	};
	// During a drag, keep the old side even across another element. A press
	// must still reach the canvas there. Re-evaluate on pointer release.
	const previous = places.find((p) => p.side === last);
	if (previous && clear(previous)) return previous;
	if (!last || (previous && !hold)) {
		const free = places.find(clear);
		if (free) return free;
	}

	const obstacles = card ? [card, ...others] : others;
	// A chain of shapes can block every immediate spot. Sweep outwards
	// from the selection to the first gap, as well as in from the edges.
	// Sort once per direction, even for a line split into many small boxes.
	const sorted = [...obstacles].sort((a, b) => b.bottom - a.bottom);
	const sweep = (side: string, x: number, y: number, down: boolean) => {
		let found = place(side, x, y);
		for (const other of sorted) {
			if (overlap(bounds(found), other)) found = place(side, x, down ? other.bottom + GAP : other.top - box.height - GAP);
		}
		return found;
	};
	const lower = sweep("bottom-edge", left, lastTop, false);
	const lowerEnd = sweep("bottom-edge-end", lastLeft, lastTop, false);
	const above = keep.length && sweep("past-above", left, top - box.height - GAP, false);
	sorted.sort((a, b) => a.top - b.top);
	if (above) {
		const below = sweep("past-below", left, bottom + GAP, true);
		// Prefer below for similar gaps, as for a selection on its own.
		if (top - above.top - box.height + GAP < below.top - bottom) places.push(above, below);
		else places.push(below, above);
	}
	places.push(lower, lowerEnd, sweep("top-edge", left, firstTop, true), sweep("top-edge-end", lastLeft, firstTop, true));
	places.push(place("left-edge", firstLeft, top), place("right-edge", lastLeft, top));
	if (card) {
		places.push(
			place("before-card", card.left - box.width - GAP, bottom + GAP),
			place("after-card", card.right + GAP, bottom + GAP),
			place("above-card", left, card.top - box.height - GAP),
			place("below-card", left, card.bottom + GAP),
		);
	}
	// A bar can fit between a card and a selection with no room for
	// the usual gap. Include the corners of those clear regions too:
	// neither a gap nor a nearby element can outrank the card.
	const xs = [firstLeft, lastLeft, left - box.width, right];
	const ys = [firstTop, lastTop, top - box.height, bottom];
	if (card) {
		xs.push(card.left - box.width, card.right);
		ys.push(card.top - box.height, card.bottom);
	}
	for (const [x, l] of xs.entries()) {
		for (const [y, t] of ys.entries()) places.push(place(`tight-${x}-${y}`, l, t));
	}
	const before = places.find((p) => p.side === last);
	if (before && clear(before)) return before;
	let best = places[0]!;
	let selectionArea = Infinity;
	let cardArea = Infinity;
	let otherArea = Infinity;
	for (const p of places) {
		const rect = bounds(p);
		const selected = overlap(rect, seen);
		const covered = card ? overlap(rect, card) : 0;
		if (selected > selectionArea || (selected === selectionArea && covered > cardArea)) continue;
		const rest = hold && p === before ? -1 : others.reduce((sum, other) => sum + overlap(rect, other), 0);
		if (selected === selectionArea && covered === cardArea && rest >= otherArea) continue;
		best = p;
		selectionArea = selected;
		cardArea = covered;
		otherArea = rest;
		if (!selected && !covered && !rest && !(hold && before)) return best;
	}
	const rect = bounds(best);
	const blocked = [seen, ...obstacles].filter((other) => overlap(rect, other));
	return blocked.length ? { ...best, blocked } : best;
}

export function placeFloating(room: Room): Place {
	const { left, top } = placeClear(room);
	return { left, top };
}
