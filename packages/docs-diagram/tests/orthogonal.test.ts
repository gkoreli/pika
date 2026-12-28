import type { Box, Point } from "@pika/docs-canvas";
import { describe, expect, it } from "vitest";
import { type Port, type Route, findRoute, routeOrthogonal } from "../src/index.ts";

const sides = (box: Box): Port[] => [
	{ x: box.x + box.w, y: box.y + box.h / 2, out: 0 },
	{ x: box.x + box.w / 2, y: box.y + box.h, out: 1 },
	{ x: box.x, y: box.y + box.h / 2, out: 2 },
	{ x: box.x + box.w / 2, y: box.y, out: 3 },
];
const box = (x: number, y: number, w = 100, h = 60): Box => ({ x, y, w, h });
const connect = (a: Box, b: Box, more: Box[] = [], via: Point[] = []): Route =>
	routeOrthogonal({ from: sides(a), to: sides(b), walls: [a, b, ...more], via });
const bends = (route: Route): number => route.points.length - 2;
const crosses = (points: readonly Point[], wall: Box): boolean =>
	points.slice(1).some((q, i) => {
		const p = points[i]!;
		return (
			Math.max(p.x, q.x) > wall.x + 0.1 &&
			Math.min(p.x, q.x) < wall.x + wall.w - 0.1 &&
			Math.max(p.y, q.y) > wall.y + 0.1 &&
			Math.min(p.y, q.y) < wall.y + wall.h - 0.1
		);
	});
const rightAngled = (points: readonly Point[]): boolean =>
	points.slice(1).every((q, i) => Math.abs(q.x - points[i]!.x) < 0.02 || Math.abs(q.y - points[i]!.y) < 0.02);

function randomBoxes(count: number, random: () => number): Box[] {
	const out: Box[] = [];
	while (out.length < count) {
		const next = box(
			Math.round(random() * 1400),
			Math.round(random() * 900),
			40 + Math.round(random() * 120),
			30 + Math.round(random() * 80),
		);
		if (!out.some((b) => next.x < b.x + b.w + 2 && b.x < next.x + next.w + 2 && next.y < b.y + b.h + 2 && b.y < next.y + next.h + 2))
			out.push(next);
	}
	return out;
}
function seeded(seed: number): () => number {
	let s = seed;
	return () => {
		s = (s * 48271) % 2147483647;
		return s / 2147483647;
	};
}

describe("right-angled routes", () => {
	it("goes straight between shapes that face each other", () => {
		expect(connect(box(0, 0), box(300, 0)).points).toEqual([
			{ x: 100, y: 30 },
			{ x: 300, y: 30 },
		]);
	});
	it("takes one bend to a shape diagonally below", () => {
		expect(bends(connect(box(0, 0), box(300, 200)))).toBe(1);
	});
	it("goes around a shape in between, at a distance", () => {
		const wall = box(200, -40, 60, 140);
		const route = connect(box(0, 0), box(400, 0), [wall]);
		expect(crosses(route.points, { x: wall.x - 15, y: wall.y - 15, w: wall.w + 30, h: wall.h + 30 })).toBe(false);
		expect(route.blocked).toBe(false);
	});
	it("runs in the middle of the gap between two shapes", () => {
		const route = routeOrthogonal({
			from: [{ x: 100, y: 30, out: 0 }],
			to: [{ x: 300, y: 230, out: 2 }],
			walls: [box(0, 0), box(300, 200)],
		});
		expect(route.points[1]!.x).toBe(200);
	});
	it("finds a way between shapes that nearly touch", () => {
		const [a, b] = [box(0, 0), box(104, 0)];
		const route = connect(a, b);
		expect(route).toMatchObject({
			blocked: false,
			points: [
				{ x: 100, y: 30 },
				{ x: 104, y: 30 },
			],
		});
	});
	it("passes the points set by hand, in their order, and never turns back on itself", () => {
		const via = [
			{ x: 200, y: -100 },
			{ x: 350, y: 180 },
		];
		const { points } = connect(box(0, 0), box(500, 0), [], via);
		const on = (p: Point): number =>
			points.slice(1).findIndex((q, i) => {
				const o = points[i]!;
				return (
					Math.abs((q.x - o.x) * (p.y - o.y) - (q.y - o.y) * (p.x - o.x)) < 0.1 &&
					p.x >= Math.min(o.x, q.x) - 0.1 &&
					p.x <= Math.max(o.x, q.x) + 0.1 &&
					p.y >= Math.min(o.y, q.y) - 0.1 &&
					p.y <= Math.max(o.y, q.y) + 0.1
				);
			});
		expect(on(via[0]!)).toBeGreaterThanOrEqual(0);
		expect(on(via[1]!)).toBeGreaterThan(on(via[0]!));
		points.slice(2).forEach((r, i) => {
			const [p, q] = [points[i]!, points[i + 1]!];
			expect((q.x - p.x) * (r.x - q.x) + (q.y - p.y) * (r.y - q.y)).toBeGreaterThanOrEqual(-0.01);
		});
	});
	it("says so when a shape lies over an end", () => {
		const [a, b] = [box(0, 0), box(300, 0)];
		const route = connect(a, b, [box(60, -50, 100, 160)]);
		expect(route.blocked).toBe(true);
		expect(route.points.length).toBeGreaterThan(1);
	});
	it("loops from a shape to itself", () => {
		const a = box(0, 0);
		const [right, , , top] = sides(a);
		const route = routeOrthogonal({ from: [right!], to: [top!], walls: [a] });
		expect(crosses(route.points, a)).toBe(false);
		expect(bends(route)).toBe(3);
	});
	it("never crosses a shape and always leaves and enters straight, in 400 random figures", () => {
		const random = seeded(7);
		for (let i = 0; i < 400; i += 1) {
			const boxes = randomBoxes(12, random);
			const [a, b, ...rest] = boxes as [Box, Box, ...Box[]];
			const route = connect(a, b, rest);
			const [first, last] = [sides(a)[route.from]!, sides(b)[route.to]!];
			expect(route.blocked, `figure ${i}`).toBe(false);
			expect(rightAngled(route.points)).toBe(true);
			expect(
				boxes.some((wall) => crosses(route.points, wall)),
				`figure ${i}`,
			).toBe(false);
			expect(route.points[0]).toMatchObject({ x: first.x, y: first.y });
			expect(route.points.at(-1)).toMatchObject({ x: last.x, y: last.y });
		}
	});
	it("is the same in both directions in price", () => {
		const random = seeded(11);
		const price = (r: Route) =>
			bends(r) * 60 + r.points.slice(1).reduce((sum, q, i) => sum + Math.abs(q.x - r.points[i]!.x) + Math.abs(q.y - r.points[i]!.y), 0);
		for (let i = 0; i < 60; i += 1) {
			const boxes = randomBoxes(2, random) as [Box, Box];
			const [a, b] = boxes;
			if (Math.abs(a.x - b.x) < 200 || Math.abs(a.y - b.y) < 200) continue;
			expect(price(connect(a, b))).toBeCloseTo(price(connect(b, a)), 1);
		}
	});
	it("remembers only what does not depend on shapes far away", () => {
		const random = seeded(23);
		for (let i = 0; i < 60; i += 1) {
			const boxes = randomBoxes(14, random);
			const [a, b, ...rest] = boxes as [Box, Box, ...Box[]];
			// The same ends among more and more shapes, so that an entry of an earlier round could answer wrongly.
			for (let count = 0; count <= rest.length; count += 3) {
				const request = { from: sides(a), to: sides(b), walls: [a, b, ...rest.slice(0, count)] };
				const { local: _local, ...fresh } = findRoute(request);
				expect(routeOrthogonal(request)).toEqual(fresh);
				expect(routeOrthogonal(request)).toEqual(fresh);
			}
		}
	});
	it("stays fast with 100 connectors among 100 shapes", () => {
		const boxes = randomBoxes(100, seeded(3));
		const start = performance.now();
		for (let i = 0; i < 100; i += 1)
			connect(
				boxes[i]!,
				boxes[(i * 37 + 11) % 100]!,
				boxes.filter((b) => b !== boxes[i] && b !== boxes[(i * 37 + 11) % 100]),
			);
		const ms = performance.now() - start;
		if (process.env.TIMES) console.log(`100 routes among 100 shapes: ${Math.round(ms)} ms`);
		// Far above what it takes, for slow machines. It is here to notice a search that explodes.
		expect(ms).toBeLessThan(20_000);
	}, 30_000);
});
