import { bounds, type Box, centreOf, fromLocal, overlaps, type Point, toLocal, unionBounds } from "@pika/docs-canvas";
import type { DiagramElement, EdgeElement, EdgeEnd, NodeElement } from "../model/types.ts";
import { meet, outline } from "../render/shape.ts";
import { type Lane, nudge } from "./nudge.ts";
import { DIRECTIONS, type Direction, plainRoute, type Port, routeOrthogonal, shrinkSpace, simplify } from "./orthogonal.ts";
import { type Effort, LIMITS } from "./work.ts";

/** Works out how every line of a page runs, from what its ends are attached to. Writes `points` and `blocked`. */

const SIDES: readonly [number, number, Direction][] = [
	[1, 0.5, 0],
	[0.5, 1, 1],
	[0, 0.5, 2],
	[0.5, 0, 3],
];
/** Work for one look at each shape and each busy stretch when a line is led. */
const PER_LINE = 32;
/** Another place than the middle of a side has to be worth it, but far less than a bend is. */
const OFF_CENTRE = 8;
const LEAST_OVERLAP = 12;

interface Exit extends Port {
	/** Where the line touches the outline. The port itself is on the box around the shape. */
	touch: Point;
}

/** The side of the box that a place on the shape belongs to. */
function sideOf([fx, fy]: [number, number], node: Box): Direction {
	const far = [(1 - fx) * node.w, (1 - fy) * node.h, fx * node.w, fy * node.h];
	return far.indexOf(Math.min(...far)) as Direction;
}
/** A direction on a turned shape, as the nearest one on the page. */
const turned = (d: Direction, rot: number): Direction => ((((d + Math.round(rot / 90)) % 4) + 4) % 4) as Direction;

function exitAt(node: NodeElement, port: [number, number], inward: boolean, cost = 0): Exit {
	const side = sideOf(port, node);
	const out = turned(side, node.rot);
	const place = { x: port[0] * node.w, y: port[1] * node.h };
	const step = DIRECTIONS[side]!;
	const border = { x: step.x === 0 ? place.x : step.x > 0 ? node.w : 0, y: step.y === 0 ? place.y : step.y > 0 ? node.h : 0 };
	const deep = { x: border.x - step.x * node.w, y: border.y - step.y * node.h };
	const touch = fromLocal(meet(outline(node.shape, node.w, node.h).edge, deep, border) ?? border, node);
	const box = bounds(node);
	const onto: Point = {
		x: out === 0 ? box.x + box.w : out === 2 ? box.x : touch.x,
		y: out === 1 ? box.y + box.h : out === 3 ? box.y : touch.y,
	};
	return inward ? { ...touch, out: ((out + 2) % 4) as Direction, cost, touch } : { ...onto, out, cost, touch };
}

/** Where on the outline a line touches that is attached to this place of a shape. */
export const touchAt = (node: NodeElement, port: [number, number]): Point => exitAt(node, port, false).touch;

function exits(node: NodeElement, end: EdgeEnd, other: Box | null, inward: boolean): Exit[] {
	if (end.port) return [exitAt(node, end.port, inward)];
	const list = SIDES.map(([fx, fy]) => exitAt(node, [fx, fy], inward));
	if (!other || node.rot % 360 !== 0 || inward) return list;
	// Where two shapes face each other over part of a side, a straight line there is better than two bends.
	for (const [start, size, sides] of [
		["y", "h", [0, 2]],
		["x", "w", [1, 3]],
	] as const) {
		const low = Math.max(node[start], other[start]);
		const high = Math.min(node[start] + node[size], other[start] + other[size]);
		if (high - low < LEAST_OVERLAP) continue;
		const f = ((low + high) / 2 - node[start]) / node[size];
		// Even a middle that is off by a hair, or the line gets a tiny step.
		if (Math.abs(f - 0.5) * node[size] < 0.001) continue;
		for (const side of sides) {
			const [fx, fy] = SIDES[side]!;
			const exit = exitAt(node, start === "y" ? [fx, f] : [f, fy], false, OFF_CENTRE);
			if (exit.out === side) list.push(exit);
		}
	}
	return list;
}

function clip(node: NodeElement, end: EdgeEnd, towards: Point): Point {
	const inner = end.port ? { x: end.port[0] * node.w, y: end.port[1] * node.h } : { x: node.w / 2, y: node.h / 2 };
	if (end.port) return exitAt(node, end.port, false).touch;
	const hit = meet(outline(node.shape, node.w, node.h).edge, inner, toLocal(towards, node));
	return fromLocal(hit ?? inner, node);
}

/**
 * Facing ports can coincide, or the entire stroke can lie inside the two
 * shapes after a move. Give it a visible course before placing labels and
 * measuring the page. Leave the stored ports and bends alone: as soon as
 * there is room again the original course applies.
 */
function aroundEnds(edge: EdgeElement, a: NodeElement | null, b: NodeElement | null, boxes: ReadonlyMap<string, Box>): void {
	delete edge.detour;
	const { points } = edge;
	const start = points[0];
	const collapsed = !start || points.every((p) => Math.hypot(p.x - start.x, p.y - start.y) < 1);
	const left = a && boxes.get(a.id);
	const right = b && boxes.get(b.id);
	if (!collapsed) {
		if (!left || !right || a?.container || b?.container) return;
		if (left.x + left.w < right.x || right.x + right.w < left.x || left.y + left.h < right.y || right.y + right.h < left.y) return;
		// A good route may already have taken the long way around.
		const inside = (p: Point, r: Box) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
		const covered = (p: Point) => inside(p, left) || inside(p, right);
		if (!points.every(covered)) return;
		for (let i = 1; i < points.length; i++) {
			const p = points[i - 1]!,
				q = points[i]!;
			if (!covered({ x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 })) return;
		}
	}

	const from = a ? centreOf(a) : edge.p1;
	const to = b ? centreOf(b) : edge.p2;
	const room = Math.max(36, 6 * edge.strokeWidth);
	const x = Math.max(left ? left.x + left.w : from.x, right ? right.x + right.w : to.x) + room;
	const y = Math.min(left?.y ?? from.y, right?.y ?? to.y) - room;
	const dx = Math.abs(from.x - to.x),
		dy = Math.abs(from.y - to.y);
	// A coincident pair needs two different sides so the strokes do not
	// double back over one another. Otherwise use the longer separation.
	const corner = Math.max(dx, dy) < 16;
	const rightward = dy >= dx;
	const out = corner || rightward ? { x, y: from.y } : { x: from.x, y };
	const back = corner || !rightward ? { x: to.x, y } : { x, y: to.y };
	edge.points = [
		a ? clip(a, { el: a.id, port: null }, out) : from,
		out,
		...(corner ? [{ x, y }] : []),
		back,
		b ? clip(b, { el: b.id, port: null }, back) : to,
	];
	edge.detour = true;
}

interface Course extends Lane {
	edge: EdgeElement;
	ends: [Point, Point];
	blocked: boolean;
	covered: boolean;
	/** Has the simple course of a line that nobody looks for a way for any more. */
	plain: boolean;
	/** Looks for the way again, off the given stretches. */
	run(busy: [Point, Point][]): Course;
}

const stretchesOf = (points: readonly Point[]): [Point, Point][] => points.slice(1).map((q, i) => [points[i]!, q]);

/** Length that two lines have in common, or run closer to each other than one can see. Looks at `a` from one point to another. */
function shared(a: readonly Point[], first: number, last: number, b: readonly Point[]): number {
	let sum = 0;
	for (let i = Math.max(0, first); i < Math.min(last, a.length - 1); i += 1)
		for (let j = 0; j + 1 < b.length; j += 1) {
			const [p, q, r, s] = [a[i]!, a[i + 1]!, b[j]!, b[j + 1]!];
			if (!(Math.abs(p.y - q.y) > 0.01 || Math.abs(r.y - s.y) > 0.01 || Math.abs(p.y - r.y) > 4))
				sum += Math.max(0, Math.min(Math.max(p.x, q.x), Math.max(r.x, s.x)) - Math.max(Math.min(p.x, q.x), Math.min(r.x, s.x)));
			if (!(Math.abs(p.x - q.x) > 0.01 || Math.abs(r.x - s.x) > 0.01 || Math.abs(p.x - r.x) > 4))
				sum += Math.max(0, Math.min(Math.max(p.y, q.y), Math.max(r.y, s.y)) - Math.max(Math.min(p.y, q.y), Math.min(r.y, s.y)));
		}
	return sum;
}

/** Lines that come from one place, or lead to one, may run together. One in and one out would read as one line. */
const related = (a: Lane, b: Lane): boolean => a.from === b.from || a.to === b.to;

const frameOf = (points: readonly Point[]): Box => {
	const { x, y, w, h } = unionBounds(points.map((p) => ({ ...p, w: 0, h: 0 })));
	return { x: x - 4, y: y - 4, w: w + 8, h: h + 8 };
};

/**
 * Two lines on top of each other read as one line that branches. Stretches between bends are put side by side later, but
 * the first and the last one of a line are held by its shape, so such a line looks for another way.
 */
function untangle(lanes: Course[], effort: Effort): void {
	const frames = lanes.map((lane) => frameOf(lane.points));
	const stretches = lanes.map((lane) => stretchesOf(lane.points));
	for (const [i, lane] of lanes.entries()) {
		if (effort.compared > LIMITS.pairs || effort.routed > LIMITS.page) return;
		// Another way would be blocked as well, and such a one is not taken.
		if (lane.covered) continue;
		/** Length that the held ends of the line have in common with others, and their held ends with it. */
		const clash = ({ points: a }: Course, frame: Box): number => {
			let sum = 0;
			for (const [j, other] of lanes.entries()) {
				// Lines whose frames are apart have nothing in common.
				if (j === i || !overlaps(frame, frames[j]!) || related(lane, other)) continue;
				const b = other.points;
				sum += shared(a, 0, 1, b) + shared(a, a.length - 2, a.length - 1, b);
				sum += shared(b, 0, 1, a) + shared(b, b.length - 2, b.length - 1, a);
				effort.compared += 2 * (a.length + b.length);
			}
			effort.compared += lanes.length;
			return sum;
		};
		const before = clash(lane, frames[i]!);
		if (before === 0) continue;
		const next = lane.run(stretches.flatMap((list, j) => (j === i || related(lane, lanes[j]!) ? [] : list)));
		if (next.blocked) continue;
		const frame = frameOf(next.points);
		if (clash(next, frame) >= before) continue;
		lanes[i] = next;
		frames[i] = frame;
		stretches[i] = stretchesOf(next.points);
	}
}

/**
 * The bends that a line goes through. One that a shape at an end of the line was moved over is left out, or the line would
 * run through that shape; it counts again when the shape is moved away. In a container there may be bends.
 */
export function bendsInUse(edge: EdgeElement, a: NodeElement | null, b: NodeElement | null): Point[] {
	const covers = (node: NodeElement | null, p: Point): boolean => {
		if (!node || node.container) return false;
		const { x, y } = toLocal(p, node);
		return x >= 0 && y >= 0 && x <= node.w && y <= node.h;
	};
	return edge.bends.filter((p) => !covers(a, p) && !covers(b, p)).map(({ x, y }) => ({ x, y }));
}

/**
 * Lines that have to be led anew when these shapes are somewhere else: those attached to them, and those they now lie on.
 * On a large page the others may keep their course while something is dragged.
 */
export function touchedLines(elements: readonly DiagramElement[], moved: ReadonlySet<string>): Set<string> {
	const boxes = elements.flatMap((el) => (el.type === "node" && moved.has(el.id) && !el.container ? [bounds(el)] : []));
	const out = new Set<string>();
	for (const el of elements) {
		if (el.type !== "edge") continue;
		const tied = [el.from, el.to].some((end) => end !== null && moved.has(end.el));
		if (tied || moved.has(el.id) || stretchesOf(el.points).some((ends) => boxes.some((box) => overlaps(frameOf(ends), box))))
			out.add(el.id);
	}
	return out;
}

/** The simple course from outline to outline, with all bends set by hand. */
function plainPoints(points: readonly Point[], [start, stop]: [Point, Point]): Point[] {
	const straight = (...three: Point[]): boolean => simplify(three).length < 3;
	const [first, last] = [points[0]!, points.at(-1)!];
	return [
		start,
		...(straight(start, first, points[1] ?? stop) ? [] : [first]),
		...points.slice(1, -1),
		...(points.length < 2 || straight(points.at(-2)!, last, stop) ? [] : [last]),
		stop,
	];
}

/**
 * `titles` are the places of container names, by container. Lines go around them. With `only`, all other lines stay as they are.
 * The work has a limit. Lines that come after it is spent get a simple course and are `blocked`. `effort` is counted up.
 */
export function connect(
	elements: readonly DiagramElement[],
	titles: ReadonlyMap<string, Box> = new Map(),
	only?: ReadonlySet<string>,
	effort: Effort = { routed: 0, compared: 0 },
): void {
	const byId = new Map(elements.map((el) => [el.id, el]));
	const nodeAt = (end: EdgeEnd | null): NodeElement | null => {
		const el = end ? byId.get(end.el) : undefined;
		return el?.type === "node" ? el : null;
	};
	const ancestors = (id: string): Set<string> => {
		const found = new Set<string>();
		for (let up = byId.get(id)?.parent ?? null; up !== null && !found.has(up); up = byId.get(up)?.parent ?? null) found.add(up);
		return found;
	};
	const nodes = elements.filter((el) => el.type === "node");
	const boxes = new Map(nodes.map((node) => [node.id, bounds(node)]));
	/**
	 * The last shape on the spot of each shape. All shapes on one spot are one obstacle. The last of them stands for them,
	 * because the order of obstacles can decide where two of them touch.
	 */
	const lastOn = new Map<string, NodeElement>();
	const spotOf = ({ x, y, w, h }: Box): string => `${x},${y},${w},${h}`;
	for (const node of nodes) lastOn.set(spotOf(boxes.get(node.id)!), node);
	const obstacles = nodes.map((node) => {
		const box = boxes.get(node.id)!;
		return { node, box, last: lastOn.get(spotOf(box))! };
	});
	const wallsWithout = (open: ReadonlySet<string>): Box[] => {
		const walls: Box[] = [];
		for (const { node, box, last } of obstacles) if (!open.has(node.id) && (last === node || open.has(last.id))) walls.push(box);
		for (const [id, title] of titles) if (open.has(id)) walls.push(title);
		return walls;
	};
	const lanes: Course[] = [];

	for (const edge of elements) {
		if (edge.type !== "edge" || (only && !only.has(edge.id))) continue;
		const [a, b] = [nodeAt(edge.from), nodeAt(edge.to)];
		const bends = bendsInUse(edge, a, b);
		const [first, last] = [bends[0] ?? null, bends.at(-1) ?? null];
		edge.blocked = false;
		if (edge.route === "straight") {
			const middle = (node: NodeElement | null, end: EdgeEnd | null, free: Point): Point =>
				node ? (end!.port ? clip(node, end!, free) : centreOf(node)) : free;
			const [start, stop] = [middle(a, edge.from, edge.p1), middle(b, edge.to, edge.p2)];
			edge.points = [a ? clip(a, edge.from!, first ?? stop) : edge.p1, ...bends, b ? clip(b, edge.to!, last ?? start) : edge.p2];
			continue;
		}
		// What holds one of the ends is no obstacle, and neither is what a hidden end lies in.
		const [overA, overB] = [a ? ancestors(a.id) : null, b ? ancestors(b.id) : null];
		const inA = a && b && overB!.has(a.id);
		const inB = a && b && overA!.has(b.id);
		const from: Exit[] = a
			? exits(a, edge.from!, first || !b || inA ? null : boxes.get(b.id)!, inA === true)
			: [{ ...edge.p1, out: null, touch: edge.p1 }];
		const to: Exit[] = b
			? exits(b, edge.to!, last || !a || inB ? null : boxes.get(a.id)!, inB === true)
			: [{ ...edge.p2, out: null, touch: edge.p2 }];
		const open = new Set([...(overA ?? []), ...(overB ?? [])]);
		const via = bends;
		const name = (end: EdgeEnd | null, exit: Exit, side: number): string =>
			end ? `${end.el}@${Math.round(exit.x)},${Math.round(exit.y)}` : `${edge.id}/${side}`;
		const run = (busy: [Point, Point][]): Course => {
			const request = { from, to, walls: [] as Box[], via, busy };
			const spent = effort.routed > LIMITS.page;
			if (!spent) request.walls = wallsWithout(open);
			const { points, blocked, covered, plain, work, ...chosen } = spent ? plainRoute(request) : routeOrthogonal(request);
			if (!spent) effort.routed += work + PER_LINE * (nodes.length + busy.length) + 2 * nodes.length * via.length;
			const [start, stop] = [from[chosen.from]!, to[chosen.to]!];
			return {
				edge,
				run,
				points,
				blocked,
				covered,
				plain,
				from: name(edge.from, start, 1),
				to: name(edge.to, stop, 2),
				fixed: via,
				ends: [start.touch, stop.touch],
			};
		};
		lanes.push(run([]));
	}
	const led = lanes.filter((lane) => !lane.plain);
	untangle(led, effort);
	shrinkSpace();
	const apart = nudge(
		led,
		nodes.filter((node) => !node.container).map((node) => boxes.get(node.id)!),
		10,
		effort,
	);
	led.forEach(({ edge, ends, fixed, blocked }, i) => {
		edge.blocked = blocked;
		edge.points = simplify([ends[0], ...apart[i]!, ends[1]], fixed);
	});
	for (const { edge, ends, points, plain } of lanes) {
		if (!plain) continue;
		edge.blocked = true;
		edge.points = plainPoints(points, ends);
	}
	for (const edge of elements) {
		if (edge.type !== "edge" || (only && !only.has(edge.id))) continue;
		aroundEnds(edge, nodeAt(edge.from), nodeAt(edge.to), boxes);
	}
}

export interface Spot extends Point {
	/** Direction of the line there, in degrees. */
	angle: number;
}

/** The place at a fraction of the length of a line, `off` units to its left. */
export function along(points: readonly Point[], fraction: number, off = 0): Spot {
	const lengths = points.slice(1).map((q, i) => Math.hypot(q.x - points[i]!.x, q.y - points[i]!.y));
	let left = Math.max(0, Math.min(1, fraction)) * lengths.reduce((sum, length) => sum + length, 0);
	for (const [i, length] of lengths.entries()) {
		if (left > length && i < lengths.length - 1) {
			left -= length;
			continue;
		}
		const [p, q] = [points[i]!, points[i + 1]!];
		const t = length === 0 ? 0 : left / length;
		const [ux, uy] = length === 0 ? [1, 0] : [(q.x - p.x) / length, (q.y - p.y) / length];
		return { x: p.x + (q.x - p.x) * t + uy * off, y: p.y + (q.y - p.y) * t - ux * off, angle: (Math.atan2(uy, ux) * 180) / Math.PI };
	}
	return { ...(points[0] ?? { x: 0, y: 0 }), angle: 0 };
}

/** The opposite of `along`: the nearest place on a line, and how far the point is from it. */
export function project(points: readonly Point[], point: Point): { at: number; off: number; distance: number; segment: number } {
	const lengths = points.slice(1).map((q, i) => Math.hypot(q.x - points[i]!.x, q.y - points[i]!.y));
	const total = lengths.reduce((sum, length) => sum + length, 0);
	let best = { at: 0, off: 0, distance: Infinity, segment: 0 };
	let before = 0;
	for (const [i, length] of lengths.entries()) {
		const p = points[i]!;
		if (length > 0) {
			const [ux, uy] = [(points[i + 1]!.x - p.x) / length, (points[i + 1]!.y - p.y) / length];
			const [dx, dy] = [point.x - p.x, point.y - p.y];
			const t = Math.max(0, Math.min(length, dx * ux + dy * uy));
			const distance = Math.hypot(dx - t * ux, dy - t * uy);
			if (distance < best.distance) best = { at: (before + t) / total, off: dx * uy - dy * ux, distance, segment: i };
		}
		before += length;
	}
	return best;
}
