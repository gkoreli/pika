import type { Box, Point } from "@pika/docs-canvas";
import { type Effort, LIMITS } from "./work.ts";

/** A route that may be moved a little, so that it does not lie on another one. */
export interface Lane {
	points: Point[];
	/** Routes that share a name here start or end at the same place and may run together, like the branches of a tree. */
	from: string;
	to: string;
	/** Points that stay: bends set by hand. */
	fixed?: readonly Point[];
}

const EPS = 0.01;

interface Stretch {
	lane: number;
	/** The stretch goes from point `i` to point `i + 1`. */
	i: number;
	at: number;
	low: number;
	high: number;
	/** Where the line comes from and goes to, across the stretch. It decides the order, so that no crossing is added. */
	lean: number;
}

function stretches(lanes: readonly Lane[], axis: "x" | "y"): Stretch[] {
	const cross = axis === "x" ? "y" : "x";
	return lanes.flatMap(({ points, fixed = [] }, lane) =>
		points.flatMap((b, i): Stretch[] => {
			// The first and the last stretch belong to the ports.
			if (i === 0 || i + 2 >= points.length) return [];
			const [a, c, d] = [points[i - 1]!, points[i + 1]!, points[i + 2]!];
			if (Math.abs(b[axis] - c[axis]) > EPS) return [];
			const [low, high] = [Math.min(b[cross], c[cross]), Math.max(b[cross], c[cross])];
			if (fixed.some((p) => Math.abs(p[axis] - b[axis]) < EPS && p[cross] > low - EPS && p[cross] < high + EPS)) return [];
			return [{ lane, i, at: b[axis], low, high, lean: Math.sign(a[axis] - b[axis]) + Math.sign(d[axis] - b[axis]) }];
		}),
	);
}

/** Room beside a stretch before it meets a shape, on both sides. */
function room(stretch: Stretch, walls: readonly Box[], axis: "x" | "y"): [number, number] {
	const [cross, size, span] = axis === "x" ? (["y", "w", "h"] as const) : (["x", "h", "w"] as const);
	let [low, high] = [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
	for (const wall of walls) {
		if (wall[cross] > stretch.high + EPS || wall[cross] + wall[span] < stretch.low - EPS) continue;
		if (wall[axis] + wall[size] <= stretch.at + EPS) low = Math.max(low, wall[axis] + wall[size]);
		else if (wall[axis] >= stretch.at - EPS) high = Math.min(high, wall[axis]);
	}
	return [low, high];
}

/** Two names are the same when their numbers are, and numbers are compared faster. */
function numbered(names: readonly string[]): number[] {
	const numbers = new Map<string, number>();
	return names.map((name) => {
		const known = numbers.get(name) ?? numbers.size;
		numbers.set(name, known);
		return known;
	});
}

/**
 * Puts stretches of different routes that lie on each other side by side, `gap` apart or closer where space is short.
 * What is not done when `effort` has reached its limit stays as it is.
 */
export function nudge(lanes: readonly Lane[], walls: readonly Box[], gap = 10, effort: Effort = { routed: 0, compared: 0 }): Point[][] {
	const froms = numbered(lanes.map((lane) => lane.from));
	const tos = numbered(lanes.map((lane) => lane.to));
	const out = lanes.map((lane) => ({ ...lane, points: lane.points.map((p) => ({ ...p })) }));
	for (const axis of ["x", "y"] as const) {
		const all = stretches(out, axis).sort((a, b) => a.at - b.at || a.low - b.low);
		const group = all.map((_, i) => i);
		const root = (i: number): number => {
			let at = i;
			while (group[at] !== at) {
				group[at] = group[group[at]!]!;
				at = group[at]!;
			}
			return at;
		};
		const together = (a: Stretch, b: Stretch): boolean =>
			a.lane === b.lane || froms[a.lane] === froms[b.lane] || tos[a.lane] === tos[b.lane];
		for (let i = 0; i < all.length && effort.compared <= LIMITS.pairs; i += 1) {
			let j = i + 1;
			for (; j < all.length && all[j]!.at - all[i]!.at < gap / 2; j += 1) {
				const [a, b] = [all[i]!, all[j]!];
				if (a.low < b.high - EPS && b.low < a.high - EPS && !together(a, b)) group[root(j)] = root(i);
			}
			effort.compared += j - i;
		}
		const sets = new Map<number, Stretch[]>();
		all.forEach((stretch, i) => {
			const key = root(i);
			const set = sets.get(key);
			if (set) set.push(stretch);
			else sets.set(key, [stretch]);
		});
		for (const set of sets.values()) {
			if (set.length < 2 || effort.compared > LIMITS.pairs) continue;
			effort.compared += set.length * walls.length;
			set.sort((a, b) => a.lean - b.lean || a.at - b.at || a.lane - b.lane);
			const limits = set.map((stretch) => room(stretch, walls, axis));
			const low = Math.max(...limits.map(([value]) => value));
			const high = Math.min(...limits.map(([, value]) => value));
			const step = Math.min(gap, (high - low) / (set.length + 1));
			if (!(step > 0)) continue;
			const width = step * (set.length - 1);
			const wanted = set.reduce((sum, stretch) => sum + stretch.at, 0) / set.length - width / 2;
			const first = Math.max(low + step, Math.min(high - step - width, wanted));
			set.forEach((stretch, k) => {
				const points = out[stretch.lane]!.points;
				points[stretch.i]![axis] = first + k * step;
				points[stretch.i + 1]![axis] = first + k * step;
			});
		}
	}
	return out.map((lane) => lane.points);
}
