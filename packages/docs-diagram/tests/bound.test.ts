import { createHash } from "node:crypto";
import type { Box } from "@pika/docs-canvas";
import { afterEach, describe, expect, it } from "vitest";
import { connect, type DiagramElement, type EdgeElement, type NodeElement, type Port, readDiagram, runOps } from "../src/index.ts";
import { findRoute, routeMemory } from "../src/route/orthogonal.ts";
import { type Effort, LIMITS } from "../src/route/work.ts";
import { make, seeded } from "./helpers.ts";

/** Work is counted and not timed, so that these tests say the same on every machine. */

const limits = { ...LIMITS };
afterEach(() => {
	Object.assign(LIMITS, limits);
	routeMemory.clear();
});

const sample = (() => {
	const doc = make();
	runOps(doc, [{ op: "add", nodes: [{ as: "$a", x: 0, y: 0, w: 100, h: 60 }], edges: [{ from: "$a", to: "$a" }] }]);
	const { elements } = readDiagram(doc).pages[0]!;
	return {
		node: elements.find((el): el is NodeElement => el.type === "node")!,
		edge: elements.find((el): el is EdgeElement => el.type === "edge")!,
	};
})();
/** Elements without a document, because writing one with 1000 shapes is another matter. */
function pageOf(boxes: readonly Box[], lines: readonly (readonly [number, number])[]): DiagramElement[] {
	const base = (i: number) => ({ id: `e_${i}`, order: String(i).padStart(6, "0"), parent: null });
	const end = (i: number) => ({ el: `e_${i}`, port: null });
	return [
		...boxes.map((box, i): NodeElement => ({ ...sample.node, ...base(i), ...box })),
		...lines.map(([a, b], i): EdgeElement => ({ ...sample.edge, ...base(boxes.length + i), from: end(a), to: end(b), points: [] })),
	];
}
const linesOf = (elements: readonly DiagramElement[]): EdgeElement[] => elements.filter((el) => el.type === "edge");
function lead(elements: DiagramElement[]): Effort {
	const effort = { routed: 0, compared: 0 };
	connect(elements, new Map(), undefined, effort);
	return effort;
}
const course = (elements: readonly DiagramElement[]) => linesOf(elements).map(({ points, blocked }) => ({ points, blocked }));
const rightAngled = ({ points }: EdgeElement): boolean =>
	points.length > 1 && points.slice(1).every((q, i) => Math.abs(q.x - points[i]!.x) < 0.02 || Math.abs(q.y - points[i]!.y) < 0.02);
const across = (count: number, lines: number) => Array.from({ length: lines }, (_, i) => [i % count, (i + count / 2) % count] as const);
const grid = (count: number): Box[] =>
	Array.from({ length: count }, (_, i) => ({ x: (i % 10) * 200, y: Math.floor(i / 10) * 120, w: 120, h: 60 }));
function scattered(count: number, lines: number, seed: number): DiagramElement[] {
	const random = seeded(seed);
	const int = (n: number): number => Math.floor(random() * n);
	const boxes = Array.from({ length: count }, () => ({ x: int(1500), y: int(1000), w: 40 + int(100), h: 30 + int(60) }));
	return pageOf(
		boxes,
		Array.from({ length: lines }, () => [int(count), int(count)] as const),
	);
}

describe("lines of a dense page", () => {
	it("take little work among 1000 shapes on one spot, which are one obstacle", () => {
		const elements = pageOf(
			Array.from({ length: 1000 }, () => ({ x: 0, y: 0, w: 100, h: 60 })),
			across(1000, 500),
		);
		const effort = lead(elements);
		expect(linesOf(elements).every((edge) => !edge.blocked && rightAngled(edge))).toBe(true);
		expect(effort.routed).toBeLessThan(LIMITS.page / 3);
		expect(effort.compared).toBeLessThan(LIMITS.pairs / 10);
	});
	it("get a simple course among 1000 shapes that are each a little beside the one before", () => {
		const elements = pageOf(
			Array.from({ length: 1000 }, (_, i) => ({ x: i, y: i, w: 100, h: 60 })),
			across(1000, 500),
		);
		const effort = lead(elements);
		expect(linesOf(elements).every((edge) => edge.blocked && rightAngled(edge))).toBe(true);
		expect(effort.routed).toBeLessThan(LIMITS.page / 10);
	});
	it("stop at the limit of the page: the lines after it are blocked, and those before it are as without a limit", () => {
		const page = () => pageOf(grid(60), across(60, 60));
		const free = page();
		const whole = lead(free);
		expect(linesOf(free).some((edge) => edge.blocked)).toBe(false);
		LIMITS.page = 400_000;
		LIMITS.line = 200_000;
		const bound = page();
		const effort = lead(bound);
		expect(whole.routed).toBeGreaterThan(2 * LIMITS.page);
		// What looking at the shapes takes comes on top of the search for the last line.
		expect(effort.routed).toBeLessThan(LIMITS.page + LIMITS.line + 60 * 100);
		const lines = linesOf(bound);
		const first = lines.findIndex((edge) => edge.blocked);
		expect(first).toBeGreaterThan(0);
		expect(first).toBeLessThan(lines.length);
		expect(lines.every((edge, i) => edge.blocked === i >= first && rightAngled(edge))).toBe(true);
	});
	it("stop at the limit of one line and at that of its grid, without a word to the lines after it", () => {
		const hard = (): DiagramElement[] => {
			const [boxes, lines] = [grid(60), [[0, 59] as const, [0, 1] as const]];
			return pageOf(boxes, lines);
		};
		for (const change of [{ line: 30_000 }, { cells: 500 }]) {
			Object.assign(LIMITS, limits, change);
			routeMemory.clear();
			const elements = hard();
			lead(elements);
			expect(linesOf(elements).map((edge) => edge.blocked)).toEqual([true, false]);
		}
	});
	it("are compared with each other only up to a limit", () => {
		const page = () => scattered(30, 80, 5);
		expect(lead(page()).compared).toBeGreaterThan(5000);
		LIMITS.pairs = 1000;
		// One line may still be compared with all others, and one bundle with all shapes.
		expect(lead(page()).compared).toBeLessThan(1000 + 5000);
	});
	it("give up on a port that is shut in without going through the whole page", () => {
		const target: Box = { x: 2000, y: 1000, w: 100, h: 60 };
		const ring: Box[] = [
			{ x: 1900, y: 900, w: 300, h: 40 },
			{ x: 1900, y: 1120, w: 300, h: 40 },
			{ x: 1900, y: 940, w: 40, h: 180 },
			{ x: 2160, y: 940, w: 40, h: 180 },
		];
		const from: Port[] = [{ x: -10, y: 30, out: 2 }];
		const to: Port[] = [{ x: 2000, y: 1030, out: 2 }];
		const shut = findRoute({ from, to, walls: [...grid(80), target, ...ring] });
		expect(shut).toMatchObject({ blocked: true, plain: false });
		// A search that goes on until there is nothing left to look at takes 894,090.
		expect(shut.work).toBeLessThan(200_000);
	});
	it("go through every one of 5000 bends set by hand, and look for no way between them", () => {
		const elements = pageOf(grid(20), [[0, 19]]);
		const [edge] = linesOf(elements);
		const random = seeded(9);
		edge!.bends = Array.from({ length: 5000 }, (_, i) => ({
			id: `b_${i}`,
			order: "a",
			x: 3000 + Math.floor(random() * 900),
			y: Math.floor(random() * 900),
		}));
		const { routed } = lead(elements);
		expect(edge!.blocked).toBe(true);
		expect(routed).toBeLessThan(1_000_000);
		expect(rightAngled(edge!)).toBe(true);
		const passed = new Set(edge!.points.map((p) => `${p.x},${p.y}`));
		expect(edge!.bends.every((p) => passed.has(`${p.x},${p.y}`))).toBe(true);
	});
});

describe("the memory of routes", () => {
	const pages = (): DiagramElement[][] => [
		scattered(40, 50, 3),
		// The same shapes with one more far away, and with one less.
		[...scattered(40, 50, 3), { ...sample.node, id: "e_far", x: 4000, y: 4000 }],
		scattered(40, 50, 3).filter((el) => el.id !== "e_7"),
		pageOf(grid(60), across(60, 40)),
		scattered(12, 60, 8),
	];
	it.each([
		["ample limits", {}],
		["limits that some lines reach", { line: 300_000, page: 3_000_000 }],
		["hardly any space", { memory: 20_000 }],
	])("never changes a line, in whatever order pages are read: %s", (_, change) => {
		Object.assign(LIMITS, change);
		const alone = pages().map((elements) => {
			routeMemory.clear();
			const effort = lead(elements);
			return { lines: course(elements), effort };
		});
		const random = seeded(4);
		for (let round = 0; round < 4; round += 1) {
			routeMemory.clear();
			const order = [...pages().keys(), ...pages().keys()].sort(() => random() - 0.5);
			for (const i of order) {
				const elements = pages()[i]!;
				const effort = lead(elements);
				expect({ lines: course(elements), effort }, `page ${i} in ${order}`).toEqual(alone[i]);
			}
		}
		// Hundreds of pages are routed: 2 s on a quiet machine, 6.5 s at a load of 28, and nothing in it is about time.
	}, 20_000);
	it("is bound by its size", () => {
		LIMITS.memory = 100_000;
		for (let seed = 1; seed < 8; seed += 1) {
			lead(scattered(40, 50, seed));
			expect(routeMemory.size).toBeLessThanOrEqual(LIMITS.memory);
		}
		expect(routeMemory.size).toBeGreaterThan(LIMITS.memory / 2);
	});
});

describe("lines of ordinary pages", () => {
	it("are point for point what they were before the work had limits", () => {
		const hash = createHash("sha256");
		for (let seed = 1; seed <= 40; seed += 1) {
			const elements = scattered(5 + (seed % 9) * 5, 4 + (seed % 7) * 6, seed * 31);
			connect(elements);
			hash.update(JSON.stringify(course(elements)));
		}
		expect(hash.digest("hex").slice(0, 16)).toBe("182658ae10dce3df");
	});
});
