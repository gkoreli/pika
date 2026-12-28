import type { Box } from "../geometry.ts";

/** A line to draw while something is aligned: at `at` on its axis, from `from` to `to` on the other one. */
export interface Guide {
	axis: "x" | "y";
	at: number;
	from: number;
	to: number;
	/** An equal distance between neighbours, drawn as a measured gap. */
	gap?: boolean;
}

type Axis = "x" | "y";
const SIZE = { x: "w", y: "h" } as const;
const other = (axis: Axis): Axis => (axis === "x" ? "y" : "x");

const stops = (box: Box, axis: Axis): number[] => [box[axis], box[axis] + box[SIZE[axis]] / 2, box[axis] + box[SIZE[axis]]];

interface Found {
	shift: number;
	guides: Guide[];
}

function alignments(moving: Box, own: number[], targets: readonly Box[], axis: Axis, reach: number): Found | null {
	let best = reach;
	let shift: number | null = null;
	for (const target of targets)
		for (const line of stops(target, axis))
			for (const stop of own) {
				const distance = line - stop;
				if (Math.abs(distance) < Math.abs(best) || (shift === null && Math.abs(distance) <= reach)) {
					best = distance;
					shift = distance;
				}
			}
	if (shift === null) return null;
	const cross = other(axis);
	const guides: Guide[] = [];
	for (const stop of own) {
		const at = stop + shift;
		const on = targets.filter((target) => stops(target, axis).some((line) => Math.abs(line - at) < 0.01));
		if (on.length === 0) continue;
		const all = [...on, moving];
		guides.push({
			axis,
			at,
			from: Math.min(...all.map((box) => box[cross])),
			to: Math.max(...all.map((box) => box[cross] + box[SIZE[cross]])),
		});
	}
	return { shift, guides };
}

/** Equal distances: in the middle between two neighbours, or as far from one as that one is from the next. */
function gaps(moving: Box, targets: readonly Box[], axis: Axis, reach: number): Found | null {
	const size = SIZE[axis];
	const cross = other(axis);
	const row = targets
		.filter((box) => box[cross] < moving[cross] + moving[SIZE[cross]] && moving[cross] < box[cross] + box[SIZE[cross]])
		.sort((a, b) => a[axis] - b[axis]);
	const at = moving[cross] + moving[SIZE[cross]] / 2;
	let best: Found | null = null;
	const offer = (start: number, spans: [number, number][]) => {
		const shift = start - moving[axis];
		if (Math.abs(shift) > reach || (best && Math.abs(best.shift) <= Math.abs(shift))) return;
		best = { shift, guides: spans.map(([from, to]) => ({ axis: cross, at, from, to, gap: true })) };
	};
	for (let i = 0; i < row.length; i += 1) {
		const a = row[i]!;
		const aEnd = a[axis] + a[size];
		for (const b of row.slice(i + 1)) {
			const space = b[axis] - aEnd;
			if (space <= 0) continue;
			const middle = aEnd + (space - moving[size]) / 2;
			if (space > moving[size])
				offer(middle, [
					[aEnd, middle],
					[middle + moving[size], b[axis]],
				]);
			const bEnd = b[axis] + b[size];
			offer(bEnd + space, [
				[aEnd, b[axis]],
				[bEnd, bEnd + space],
			]);
			offer(a[axis] - space - moving[size], [
				[a[axis] - space, a[axis]],
				[aEnd, b[axis]],
			]);
			break;
		}
	}
	return best;
}

export interface Snapped {
	dx: number;
	dy: number;
	guides: Guide[];
}

/** Snaps a moved box to the edges and centres of the others and of the page, and to equal gaps. `reach` is in units. */
export function snapMove(moving: Box, others: readonly Box[], page: { w: number; h: number } | null, reach: number): Snapped {
	const targets = page ? [...others, { x: 0, y: 0, ...page }] : others;
	const pick = (axis: Axis): Found | null => {
		const line = alignments(moving, stops(moving, axis), targets, axis, reach);
		const gap = gaps(moving, others, axis, reach);
		return gap && (!line || Math.abs(gap.shift) < Math.abs(line.shift) - 0.01) ? gap : line;
	};
	const x = pick("x");
	const y = pick("y");
	const guides = [...(x?.guides ?? []), ...(y?.guides ?? [])];
	return { dx: x?.shift ?? 0, dy: y?.shift ?? 0, guides };
}

/** Snaps the dragged edges of a box that is resized. */
export function snapEdges(
	box: Box,
	edges: { x?: "start" | "end"; y?: "start" | "end" },
	others: readonly Box[],
	page: { w: number; h: number } | null,
	reach: number,
): Snapped {
	const targets = page ? [...others, { x: 0, y: 0, ...page }] : others;
	const pick = (axis: Axis): Found | null => {
		const edge = edges[axis];
		if (!edge) return null;
		return alignments(box, [edge === "start" ? box[axis] : box[axis] + box[SIZE[axis]]], targets, axis, reach);
	};
	const x = pick("x");
	const y = pick("y");
	return { dx: x?.shift ?? 0, dy: y?.shift ?? 0, guides: [...(x?.guides ?? []), ...(y?.guides ?? [])] };
}
