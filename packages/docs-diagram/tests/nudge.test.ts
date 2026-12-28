import { describe, expect, it } from "vitest";
import { nudge } from "../src/index.ts";

const z = (y1: number, x: number, y2: number) => [
	{ x: 0, y: y1 },
	{ x, y: y1 },
	{ x, y: y2 },
	{ x: 200, y: y2 },
];

describe("routes on the same line", () => {
	it("are put side by side, without a new crossing", () => {
		const [a, b] = nudge(
			[
				{ points: z(0, 100, 100), from: "a", to: "b" },
				{ points: z(50, 100, 150), from: "c", to: "d" },
			],
			[],
		);
		expect(Math.abs(a![1]!.x - b![1]!.x)).toBe(10);
		expect(a![1]!.x).toBe(a![2]!.x);
		expect(a![0]).toEqual({ x: 0, y: 0 });
		expect(a![3]).toEqual({ x: 200, y: 100 });
	});
	it("stay together when they lead to the same port", () => {
		const lanes = [
			{ points: z(0, 100, 100), from: "a", to: "t" },
			{ points: z(50, 100, 100), from: "c", to: "t" },
		];
		expect(nudge(lanes, [])).toEqual(lanes.map((lane) => lane.points));
	});
	it("stay between the shapes beside them, however little space there is", () => {
		const walls = [
			{ x: 60, y: -20, w: 37, h: 200 },
			{ x: 103, y: -20, w: 50, h: 200 },
		];
		const lanes = [0, 1, 2].map((i) => ({ points: z(i * 10, 100, 150 + i), from: `a${i}`, to: `b${i}` }));
		const xs = nudge(lanes, walls)
			.map((points) => points[1]!.x)
			.sort((p, q) => p - q);
		expect(xs[0]).toBeGreaterThan(97);
		expect(xs[2]).toBeLessThan(103);
		expect(new Set(xs).size).toBe(3);
	});
	it("do not move a bend that was set by hand", () => {
		const [a, b] = nudge(
			[
				{ points: z(0, 100, 100), from: "a", to: "b", fixed: [{ x: 100, y: 50 }] },
				{ points: z(50, 100, 150), from: "c", to: "d" },
			],
			[],
		);
		expect(a![1]!.x).toBe(100);
		expect(b).toEqual(z(50, 100, 150));
	});
});
