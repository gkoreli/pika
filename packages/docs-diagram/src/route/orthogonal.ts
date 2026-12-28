import type { Box, Point } from "@pika/docs-canvas";
import { LIMITS, SpentError, Work } from "./work.ts";

/**
 * Right-angled routes around shapes: the cheapest way through a grid of the lines that matter, by length and bends.
 * The idea of searching such a grid is from Wybrow, Marriott and Stuckey, "Orthogonal Connector Routing" (2009).
 *
 * Only the shapes themselves are walls. The space around them is merely expensive, so that a route still exists between
 * shapes that nearly touch, where a wall around each of them would leave no way out.
 */

/** 0 right, 1 down, 2 left, 3 up. */
export type Direction = 0 | 1 | 2 | 3;
export const DIRECTIONS: readonly Point[] = [
	{ x: 1, y: 0 },
	{ x: 0, y: 1 },
	{ x: -1, y: 0 },
	{ x: 0, y: -1 },
];

export interface Port extends Point {
	/** The way out of the shape. Null for an end that is attached to nothing. */
	out: Direction | null;
	/** Added to the price of a route from here, to prefer another port when both are as good. */
	cost?: number;
}
export interface RouteRequest {
	/** The places a route may start and end at. The cheapest pair wins. */
	from: readonly Port[];
	to: readonly Port[];
	walls: readonly Box[];
	/** Points the route has to pass, in this order. */
	via?: readonly Point[];
	/** Stretches of other lines. Running along one of them is expensive, crossing it is not. */
	busy?: readonly (readonly [Point, Point])[];
	/** Distance the route keeps from shapes where there is room. */
	margin?: number;
}
export interface Route {
	points: Point[];
	/** Index of the ports that were chosen. */
	from: number;
	to: number;
	/** There was no way around the shapes, or it took too much work to find one, so the route ignores them. */
	blocked: boolean;
	/** A shape lies over an end or a bend, so that no route is free, whatever else there is. */
	covered: boolean;
	/** The search was given up: the points are the simple course that `plainRoute` gives. */
	plain: boolean;
	/** What finding it took. The same for a route that was remembered, so that a page always counts the same. */
	work: number;
}

const BEND = 60;
/** Price of a unit of length inside of the margin of a shape. */
const CLOSE = 4;
/** Price of a unit of length on top of another line. */
const SHARED = 12;
/** Work for one shape, end or line in all that is done with it once, and for a row of the grid beside its cells. */
const PER_ITEM = 32;
/** Eight cells of the grid are filled for one unit of work. */
const CELLS = 3;
/** Work for one step of the search. */
const PER_STEP = 64;
const PER_ROW = 8;
/** Work for one look at a shape. */
const PER_LOOK = 4;
/** Steps after which a search makes sure that there is a way at all, before it goes through the whole grid in vain. */
const LONG = 500;
/** Distance at which a line can run beside another one. */
const BESIDE = 10;
const EPS = 0.01;

const turn = (a: Direction, b: Direction): number => (a === b ? 0 : (a + 2) % 4 === b ? 2 : 1);

function gridLines(values: readonly number[]): Float64Array {
	const sorted = Float64Array.from(values.filter(Number.isFinite)).sort();
	return sorted.filter((value, i) => i === 0 || value - sorted[i - 1]! > EPS);
}

/** Index of the first line at a value or after it, but never past the last line. */
function lookup(lines: Float64Array, value: number): number {
	return Math.min(countBelow(lines, value - EPS), lines.length - 1);
}
/** How many of the lines are below the value. */
function countBelow(lines: Float64Array, value: number): number {
	let low = 0;
	let high = lines.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (lines[middle]! < value) low = middle + 1;
		else high = middle;
	}
	return low;
}
/** How many of the lines are not above the value. */
function countUpTo(lines: Float64Array, value: number): number {
	let low = 0;
	let high = lines.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (lines[middle]! > value) high = middle;
		else low = middle + 1;
	}
	return low;
}

/** Edges, margins, and the middle of the gaps between neighbours, where a line looks best. */
function linesOf(walls: readonly Box[], points: readonly Point[], margin: number, axis: "x" | "y"): number[] {
	const size = axis === "x" ? "w" : "h";
	const out = points.map((p) => p[axis]);
	for (const wall of walls) out.push(wall[axis] - margin, wall[axis] + wall[size] + margin);
	const starts = Float64Array.from(walls, (wall) => wall[axis]).sort();
	for (const wall of walls) {
		const end = wall[axis] + wall[size];
		const next = countUpTo(starts, end + EPS);
		if (next < starts.length) out.push((end + starts[next]!) / 2);
	}
	for (const p of points) out.push(p[axis] - margin, p[axis] + margin);
	return out;
}

class Heap {
	readonly #keys: number[] = [];
	readonly #values: number[] = [];
	get size(): number {
		return this.#keys.length;
	}
	push(key: number, value: number): void {
		const keys = this.#keys;
		const values = this.#values;
		let i = keys.length;
		keys.push(key);
		values.push(value);
		while (i > 0) {
			const up = (i - 1) >> 1;
			if (keys[up]! <= key) break;
			keys[i] = keys[up]!;
			values[i] = values[up]!;
			i = up;
		}
		keys[i] = key;
		values[i] = value;
	}
	pop(): number {
		const keys = this.#keys;
		const values = this.#values;
		const top = values[0]!;
		const key = keys.pop()!;
		const value = values.pop()!;
		if (keys.length === 0) return top;
		let i = 0;
		for (;;) {
			let child = 2 * i + 1;
			if (child >= keys.length) break;
			if (child + 1 < keys.length && keys[child + 1]! < keys[child]!) child += 1;
			if (keys[child]! >= key) break;
			keys[i] = keys[child]!;
			values[i] = values[child]!;
			i = child;
		}
		keys[i] = key;
		values[i] = value;
		return top;
	}
}

/** The arrays that a search works with. There is one search at a time, so all of them share these. */
class Space {
	readonly cells: number;
	readonly right: Uint8Array;
	readonly down: Uint8Array;
	readonly seen: Uint8Array;
	readonly cost: Float64Array;
	readonly marks: Uint8Array;
	constructor(cells: number) {
		this.cells = cells;
		this.right = new Uint8Array(cells);
		this.down = new Uint8Array(cells);
		this.seen = new Uint8Array(cells);
		this.cost = new Float64Array(4 * cells);
		this.marks = new Uint8Array(4 * cells);
	}
}
/** Points of a grid that there is always space for. */
const LEAST_SPACE = 50_000;
let space = new Space(0);
function spaceFor(cells: number): Space {
	if (cells > space.cells) space = new Space(Math.min(LIMITS.cells, Math.max(LEAST_SPACE, 2 * cells)));
	return space;
}
/** Gives back what a dense page needed. Called when its lines are led. */
export function shrinkSpace(): void {
	if (space.cells > LEAST_SPACE) space = new Space(0);
}

class Grid {
	readonly xs: Float64Array;
	readonly ys: Float64Array;
	/** Price of a unit from a grid point to its right and lower neighbour. 0 is a wall. */
	readonly right: Uint8Array;
	readonly down: Uint8Array;
	readonly space: Space;

	constructor(walls: readonly Box[], points: readonly Point[], margin: number, busy: NonNullable<RouteRequest["busy"]>, work: Work) {
		const beside = (axis: "x" | "y"): number[] =>
			busy.flatMap(([a, b]) => (Math.abs(a[axis] - b[axis]) < EPS ? [a[axis] - BESIDE, a[axis] + BESIDE] : []));
		work.spend((walls.length + points.length + busy.length) * PER_ITEM);
		const linesAlong = (axis: "x" | "y"): Float64Array => {
			const lines = gridLines(linesOf(walls, points, margin, axis));
			return busy.length === 0 ? lines : gridLines([...lines, ...beside(axis)]);
		};
		this.xs = linesAlong("x");
		this.ys = linesAlong("y");
		const { xs, ys } = this;
		const width = xs.length;
		const cells = width * ys.length;
		if (cells > LIMITS.cells) throw new SpentError();
		work.spend(cells >> CELLS);
		this.space = spaceFor(cells);
		const right = this.space.right.fill(1, 0, cells);
		const down = this.space.down.fill(1, 0, cells);
		this.right = right;
		this.down = down;
		// Walls last, so that the margin of one shape does not open another.
		for (const [by, price] of [
			[margin, CLOSE],
			[0, 0],
		] as const)
			for (const wall of walls) {
				const [x1, x2] = [countUpTo(xs, wall.x - by + EPS), countBelow(xs, wall.x + wall.w + by - EPS)];
				const [y1, y2] = [countUpTo(ys, wall.y - by + EPS), countBelow(ys, wall.y + wall.h + by - EPS)];
				// The steps into the area count as well as those in it.
				const [left, end] = [Math.max(0, x1 - 1), Math.min(x2, width - 1)];
				const [top, bottom] = [Math.max(0, y1 - 1), Math.min(y2, ys.length - 1)];
				work.spend(((Math.max(0, x2 - left) >> CELLS) + PER_ROW) * Math.max(0, y2 - top));
				for (let j = y1; j < y2; j += 1) if (left < end) right.fill(price, j * width + left, j * width + end);
				for (let j = top; j < bottom; j += 1) if (x1 < x2) down.fill(price, j * width + x1, j * width + x2);
			}
		for (const [a, b] of busy) {
			const upright = Math.abs(a.x - b.x) < EPS;
			const [lines, across, axis, cross] = upright ? ([ys, xs, "y", "x"] as const) : ([xs, ys, "x", "y"] as const);
			const [low, high] = [Math.min(a[axis], b[axis]), Math.max(a[axis], b[axis])];
			const prices = upright ? down : right;
			const first = Math.max(0, lookup(lines, low) - 1);
			const mark = (c: number): void => {
				let i = first;
				for (; i + 1 < lines.length && lines[i]! < high - EPS; i += 1) {
					if (lines[i + 1]! <= low + EPS) continue;
					const at = upright ? i * width + c : c * width + i;
					if (prices[at] !== 0) prices[at] = SHARED;
				}
				work.spend(i - first + PER_ROW);
			};
			// Closer than a line can run beside another is as bad as on top of it.
			const k = lookup(across, a[cross]);
			mark(k);
			for (let c = k - 1; c >= 0 && Math.abs(across[c]! - a[cross]) < BESIDE / 2; c -= 1) mark(c);
			for (let c = k + 1; c < across.length && Math.abs(across[c]! - a[cross]) < BESIDE / 2; c += 1) mark(c);
		}
	}

	at(p: Point): number {
		return lookup(this.ys, p.y) * this.xs.length + lookup(this.xs, p.x);
	}
	point(at: number): Point {
		return { x: this.xs[at % this.xs.length]!, y: this.ys[Math.floor(at / this.xs.length)]! };
	}
}

interface Leg {
	points: Point[];
	from: number;
	to: number;
	heading: Direction;
}

/** What the search knows of a state: nothing, that it has a price, that it was reached from another one, that it is done. */
const PRICED = 4;
const REACHED = 8;
const DONE = 16;

/** The cheapest way from one of the starts to one of the ends. `heading` is how the leg before arrived. */
function search(grid: Grid, from: readonly Port[], to: readonly Port[], heading: Direction | null, work: Work): Leg | null {
	const { xs, ys, right, down } = grid;
	const width = xs.length;
	const height = ys.length;
	const cells = width * height;
	/** Holds only for states with a mark. */
	const { cost } = grid.space;
	/** The marks above, and in the lowest two bits the direction before the last step. */
	const marks = grid.space.marks.fill(0, 0, 4 * cells);
	const source = new Map<number, number>();
	const ends = to.map((port) => ({ at: grid.at(port), port }));
	/** Places and prices of the ends, and the direction a line enters them in, or -1 for any. */
	const goals = Float64Array.from(to.flatMap((port) => [port.x, port.y, port.cost ?? 0]));
	const enters = Int32Array.from(to, (port) => (port.out === null ? -1 : (port.out + 2) % 4));
	/** Never more than the true price: the way without obstacles, and the bends it needs at least. */
	const guess = (x: number, y: number, d: number): number => {
		let least = Number.POSITIVE_INFINITY;
		for (let i = 0; i < enters.length; i += 1) {
			const dx = goals[3 * i]! - x;
			const dy = goals[3 * i + 1]! - y;
			const ahead = d === 0 ? dx : d === 1 ? dy : d === 2 ? -dx : -dy;
			const aside = (d & 1) === 0 ? dy : dx;
			const enter = enters[i]!;
			const sideways = enter !== -1 && (enter & 1) !== (d & 1);
			let bends = ahead < -EPS ? 2 : aside > EPS || aside < -EPS ? (enter === -1 || sideways ? 1 : 2) : sideways ? 1 : 0;
			if (enter !== -1 && !sideways && enter !== d) bends = 2;
			const price = Math.abs(dx) + Math.abs(dy) + bends * BEND + goals[3 * i + 2]!;
			if (price < least) least = price;
		}
		return least;
	};
	const heap = new Heap();
	from.forEach((port, index) => {
		const at = grid.at(port);
		const { x, y } = grid.point(at);
		for (const d of [0, 1, 2, 3] as const) {
			if (port.out !== null && port.out !== d) continue;
			const bends = heading === null ? 0 : turn(heading, d);
			if (bends === 2) continue;
			const price = (port.cost ?? 0) + bends * BEND;
			const state = at * 4 + d;
			if (marks[state] !== 0 && price >= cost[state]!) continue;
			cost[state] = price;
			marks[state] = PRICED;
			source.set(state, index);
			heap.push(price + guess(x, y, d), state);
		}
	});
	/** False when shapes shut the ends off from all that was reached so far. Goes back from the ends, at a fraction of the price. */
	const isOpen = (): boolean => {
		const seen = grid.space.seen.fill(0, 0, cells);
		const open: number[] = [];
		const add = (at: number): void => {
			if (seen[at] !== 0) return;
			seen[at] = 1;
			open.push(at);
		};
		const go = (at: number, d: number): void => {
			const i = at % width;
			if (d === 0 ? i + 1 < width && right[at] !== 0 : d === 2 && i > 0 && right[at - 1] !== 0) add(d === 0 ? at + 1 : at - 1);
			else if (d === 1 ? at + width < cells && down[at] !== 0 : d === 3 && at >= width && down[at - width] !== 0)
				add(d === 1 ? at + width : at - width);
		};
		// A line comes to a port from where the port looks to.
		for (const { at, port } of ends)
			if (port.out === null) add(at);
			else go(at, port.out);
		for (let k = 0; k < open.length; k += 1) {
			const at = open[k]!;
			if ((marks[at * 4]! | marks[at * 4 + 1]! | marks[at * 4 + 2]! | marks[at * 4 + 3]!) !== 0) return true;
			for (let d = 0; d < 4; d += 1) go(at, d);
			work.spend(PER_ROW);
		}
		return false;
	};
	let best: { state: number; price: number; to: number } | null = null;
	for (let steps = 0; heap.size > 0; steps += 1) {
		if (steps === LONG && !best && !isOpen()) return null;
		const state = heap.pop();
		work.spend(PER_STEP);
		const mark = marks[state]!;
		if (mark >= DONE) continue;
		marks[state] = mark | DONE;
		const d = (state % 4) as Direction;
		const at = (state - d) / 4;
		const i = at % width;
		const j = (at - i) / width;
		const x = xs[i]!;
		const y = ys[j]!;
		const price = cost[state]!;
		if (best && price + guess(x, y, d) >= best.price) break;
		for (let index = 0; index < ends.length; index += 1) {
			const end = ends[index]!;
			if (end.at !== at) continue;
			// A line enters a shape against the way out of it.
			if (end.port.out !== null && turn(d, ((end.port.out + 2) % 4) as Direction) !== 0) continue;
			const total = price + (end.port.cost ?? 0);
			if (!best || total < best.price) best = { state, price: total, to: index };
		}
		for (let next = 0; next < 4; next += 1) {
			const bends = next === d ? 0 : 1;
			// No way back, and the first step out of a port goes straight.
			if ((next ^ d) === 2 || (bends === 1 && (mark & REACHED) === 0)) continue;
			let nx = x;
			let ny = y;
			let to = at;
			let unit = 0;
			if (next === 0) {
				if (i + 1 === width) continue;
				unit = right[at]!;
				to = at + 1;
				nx = xs[i + 1]!;
			} else if (next === 1) {
				if (j + 1 === height) continue;
				unit = down[at]!;
				to = at + width;
				ny = ys[j + 1]!;
			} else if (next === 2) {
				if (i === 0) continue;
				to = at - 1;
				unit = right[to]!;
				nx = xs[i - 1]!;
			} else {
				if (j === 0) continue;
				to = at - width;
				unit = down[to]!;
				ny = ys[j - 1]!;
			}
			if (unit === 0) continue;
			const reached = to * 4 + next;
			const total = price + ((next & 1) === 0 ? Math.abs(nx - x) : Math.abs(ny - y)) * unit + bends * BEND;
			const known = marks[reached]!;
			if (known !== 0 && total >= cost[reached]! - 1e-9) continue;
			cost[reached] = total;
			marks[reached] = (known & DONE) | PRICED | REACHED | d;
			heap.push(total + guess(nx, ny, next), reached);
		}
	}
	if (!best) return null;
	const points: Point[] = [];
	let state = best.state;
	for (;;) {
		const last = state % 4;
		const at = (state - last) / 4;
		points.push(grid.point(at));
		const mark = marks[state]!;
		if ((mark & REACHED) === 0) break;
		state = (at - (last === 0 ? 1 : last === 1 ? width : last === 2 ? -1 : -width)) * 4 + (mark & 3);
	}
	return { points: points.reverse(), from: source.get(state)!, to: best.to, heading: (best.state % 4) as Direction };
}

/** Leaves out points in the middle of a straight stretch, and points that are there twice. */
export function simplify(points: readonly Point[], keep: readonly Point[] = []): Point[] {
	const same = (a: Point, b: Point): boolean => Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS;
	const out: Point[] = [];
	for (const p of points) {
		const last = out.at(-1);
		if (last && same(last, p)) continue;
		const prior = out.at(-2);
		if (last && prior && !keep.some((k) => same(k, last))) {
			const along = (last.x - prior.x) * (p.y - last.y) - (last.y - prior.y) * (p.x - last.x);
			const onward = (last.x - prior.x) * (p.x - last.x) + (last.y - prior.y) * (p.y - last.y);
			if (Math.abs(along) < EPS && onward > 0) out.pop();
		}
		out.push({ x: p.x, y: p.y });
	}
	return out;
}

/**
 * Moves a stretch between two bends to the middle of the space it has, where that costs nothing: when the line goes on in
 * the same direction after it, every place in between is equally short.
 */
function centre(points: Point[], walls: readonly Box[], margin: number, fixed: readonly Point[], work: Work): Point[] {
	const out = points.map((p) => ({ ...p }));
	for (let i = 1; i + 2 < out.length; i += 1) {
		const [a, b, c, d] = [out[i - 1]!, out[i]!, out[i + 1]!, out[i + 2]!];
		const upright = Math.abs(b.x - c.x) < EPS;
		const [axis, cross, size, span] = upright ? (["x", "y", "w", "h"] as const) : (["y", "x", "h", "w"] as const);
		const now = b[axis];
		let [low, high] = [Math.min(a[axis], d[axis]), Math.max(a[axis], d[axis])];
		if (now < low - EPS || now > high + EPS || (a[axis] - now) * (d[axis] - now) > 0) continue;
		const [from, to] = [Math.min(b[cross], c[cross]), Math.max(b[cross], c[cross])];
		if (fixed.some((p) => Math.abs(p[axis] - now) < EPS && p[cross] > from - EPS && p[cross] < to + EPS)) continue;
		work.spend(walls.length * PER_LOOK);
		for (const wall of walls) {
			// The whole stretch moves, so whatever lies beside it is a limit.
			if (wall[cross] >= to + margin - EPS || wall[cross] + wall[span] <= from - margin + EPS) continue;
			if (wall[axis] + wall[size] <= now + EPS) low = Math.max(low, wall[axis] + wall[size]);
			else if (wall[axis] >= now - EPS) high = Math.min(high, wall[axis]);
			else [low, high] = [now, now];
		}
		const middle = (low + high) / 2;
		b[axis] = middle;
		c[axis] = middle;
	}
	return out;
}

type Found = Pick<Route, "points" | "from" | "to">;

function through(request: RouteRequest, walls: readonly Box[], margin: number, work: Work): Found | null {
	const via = request.via ?? [];
	const grid = new Grid(walls, [...request.from, ...request.to, ...via], margin, request.busy ?? [], work);
	const stops = [request.from, ...via.map((p): Port[] => [{ ...p, out: null }]), request.to];
	const points: Point[] = [];
	let heading: Direction | null = null;
	let from = 0;
	let to = 0;
	for (let i = 0; i + 1 < stops.length; i += 1) {
		const leg = search(grid, stops[i]!, stops[i + 1]!, heading, work);
		if (!leg) return null;
		if (i === 0) from = leg.from;
		to = leg.to;
		heading = leg.heading;
		points.push(...leg.points);
	}
	return { points: simplify(centre(simplify(points, via), walls, margin, via, work), via), from, to };
}

const NEAR = 150;
interface Area {
	x1: number;
	x2: number;
	y1: number;
	y2: number;
}
const areaOf = (stops: readonly Point[], reach: number): Area => ({
	x1: Math.min(...stops.map((p) => p.x)) - reach,
	x2: Math.max(...stops.map((p) => p.x)) + reach,
	y1: Math.min(...stops.map((p) => p.y)) - reach,
	y2: Math.max(...stops.map((p) => p.y)) + reach,
});
const reaches = (w: Box, a: Area, margin: number): boolean =>
	w.x < a.x2 + margin && w.x + w.w > a.x1 - margin && w.y < a.y2 + margin && w.y + w.h > a.y1 - margin;
const within = (p: Point, a: Area): boolean => p.x >= a.x1 && p.x <= a.x2 && p.y >= a.y1 && p.y <= a.y2;

/** Routes by what they depend on, the oldest first. Bounded by size: on a dense page one key lists hundreds of shapes and lines. */
class Memory {
	readonly #routes = new Map<string, Route>();
	#size = 0;

	/** About the bytes it holds. A key has one byte for each character, and a point is an object with two numbers. */
	get size(): number {
		return this.#size;
	}
	static #sizeOf = (key: string, route: Route): number => key.length + 200 + 40 * route.points.length;
	get(key: string): Route | null {
		const known = this.#routes.get(key);
		return known ? copyOf(known) : null;
	}
	set(key: string, route: Route): void {
		const size = Memory.#sizeOf(key, route);
		if (size > LIMITS.memory / 8) return;
		this.#size += size;
		this.#routes.set(key, copyOf(route));
		for (const [oldest, old] of this.#routes) {
			if (this.#size <= LIMITS.memory) break;
			this.#size -= Memory.#sizeOf(oldest, old);
			this.#routes.delete(oldest);
		}
	}
	clear(): void {
		this.#routes.clear();
		this.#size = 0;
	}
}
const copyOf = (route: Route): Route => ({ ...route, points: route.points.map((p) => ({ ...p })) });
/** Only for tests: what is in it never changes a result. */
export const routeMemory = new Memory();

/** Remembers routes by their ends and the shapes near them, so that a change far away costs nothing. */
export function routeOrthogonal(all: RouteRequest): Route {
	const { from, to, via = [], margin = 16 } = all;
	if (via.length > LIMITS.bends) return plainRoute(all);
	const area = areaOf([...from, ...to, ...via], NEAR);
	const beside = ([a, b]: readonly [Point, Point]): boolean =>
		reaches({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }, area, 0);
	const request = { ...all, busy: (all.busy ?? []).filter(beside) };
	const near = request.walls.filter((wall) => reaches(wall, area, margin));
	const key = JSON.stringify([
		margin,
		[from, to].map((ports) => ports.map((p) => [p.x, p.y, p.out, p.cost ?? 0])),
		via.map((p) => [p.x, p.y]),
		near.map((w) => [w.x, w.y, w.w, w.h]),
		request.busy.map(([a, b]) => [a.x, a.y, b.x, b.y]),
	]);
	const known = routeMemory.get(key);
	if (known) return known;
	// Any other route depends on shapes that are not in the key, so it is kept under all of them.
	const wide = `${key}${JSON.stringify(request.walls.map((w) => [w.x, w.y, w.w, w.h]))}`;
	const seen = routeMemory.get(wide);
	if (seen) return seen;
	const { local, ...route } = findRoute(request);
	routeMemory.set(local ? key : wide, route);
	return route;
}

/** The route without the memory. `local`: only the shapes near its ends had a say in it. */
export function findRoute(request: RouteRequest): Route & { local: boolean } {
	const work = new Work(LIMITS.line);
	const margin = request.margin ?? 16;
	const stops = [...request.from, ...request.to, ...(request.via ?? [])];
	if (stops.length > LIMITS.bends + 16) return { ...plainRoute(request), local: true };
	const inside = (box: Box, p: Point): boolean =>
		p.x > box.x + EPS && p.x < box.x + box.w - EPS && p.y > box.y + EPS && p.y < box.y + box.h - EPS;
	// A shape that lies over a port or a bend set by hand cannot be gone around.
	const walls = request.walls.filter((box) => !stops.some((p) => inside(box, p)));
	const covered = walls.length < request.walls.length;
	let local = true;
	const give = (route: Found, crossing: boolean) => ({
		...route,
		blocked: covered || crossing,
		covered,
		plain: false,
		work: work.spent,
		local,
	});
	try {
		// Most routes stay near their ends. A shape that does not reach into that area cannot be in the way of one that does.
		for (const reach of [NEAR, 4 * NEAR]) {
			local = reach === NEAR;
			const area = areaOf(stops, reach);
			const near = walls.filter((wall) => reaches(wall, area, margin));
			// With all shapes at hand, a route that stays in the area is still what the first round finds when far ones are added.
			if (near.length === walls.length && reach !== NEAR) break;
			const route = through(request, near, margin, work);
			if (route?.points.every((p) => within(p, area))) return give(route, false);
		}
		const route = through(request, walls, margin, work);
		if (route) return give(route, false);
		const open = through(request, [], margin, work);
		if (!open) throw new Error("A route without obstacles must exist");
		return give(open, true);
	} catch (error) {
		if (!(error instanceof SpentError)) throw error;
		return { ...plainRoute(request), work: work.spent, local };
	}
}

/** A simple right-angled course that looks at no shape, for when a way around them takes too much work. */
export function plainRoute({ from, to, via = [] }: RouteRequest): Route {
	const course = (a: Port, b: Port): { points: Point[]; price: number } => {
		const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
		const between: Point[][] = [
			[{ x: b.x, y: a.y }],
			[{ x: a.x, y: b.y }],
			[
				{ x: middle.x, y: a.y },
				{ x: middle.x, y: b.y },
			],
			[
				{ x: a.x, y: middle.y },
				{ x: b.x, y: middle.y },
			],
		];
		let best: { points: Point[]; price: number } | null = null;
		for (const corners of between) {
			const points = simplify([a, ...corners, b]);
			const towards = (p: Point, q: Point): number => (Math.abs(q.x - p.x) > Math.abs(q.y - p.y) ? (q.x > p.x ? 0 : 2) : q.y > p.y ? 1 : 3);
			let price = (a.cost ?? 0) + (b.cost ?? 0) + points.length * BEND;
			for (let i = 1; i < points.length; i += 1)
				price += Math.abs(points[i]!.x - points[i - 1]!.x) + Math.abs(points[i]!.y - points[i - 1]!.y);
			// Through the shape it belongs to is worse than any number of bends.
			if (points.length < 2 || (a.out !== null && towards(points[0]!, points[1]!) !== a.out)) price += 10 * BEND;
			if (points.length < 2 || (b.out !== null && towards(points.at(-1)!, points.at(-2)!) !== b.out)) price += 10 * BEND;
			if (!best || price < best.price) best = { points, price };
		}
		return best!;
	};
	const cheapest = (starts: readonly Port[], ends: readonly Port[]): { points: Point[]; from: number; to: number } => {
		let best: { points: Point[]; price: number; from: number; to: number } | null = null;
		for (const [i, a] of starts.entries())
			for (const [k, b] of ends.entries()) {
				const { points, price } = course(a, b);
				if (!best || price < best.price) best = { points, price, from: i, to: k };
			}
		return best!;
	};
	const stops: (readonly Port[])[] = [from, ...via.map((p): Port[] => [{ x: p.x, y: p.y, out: null }]), to];
	const legs = stops.slice(1).map((next, i) => cheapest(stops[i]!, next));
	const points = legs.flatMap((leg, i) => (i === 0 ? leg.points : leg.points.slice(1)));
	return { points, from: legs[0]!.from, to: legs.at(-1)!.to, blocked: true, covered: false, plain: true, work: 0 };
}
