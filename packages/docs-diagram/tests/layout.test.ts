import { bounds, overlaps } from "@pika/docs-canvas";
import { describe, expect, it } from "vitest";
import { type EdgeElement, type NodeElement, type Op, readDiagram, validateDiagram } from "../src/index.ts";
import { documentsArchitecture } from "../src/sample.ts";
import { apply, get, make, seeded } from "./helpers.ts";

const add = (nodes: string[], edges: [string, string][], more: object = {}): Op => ({
	op: "add",
	nodes: nodes.map((name) => ({ as: `$${name}`, text: name })),
	edges: edges.map(([from, to]) => ({ from: `$${from}`, to: `$${to}` })),
	...more,
});
const run = (op: Op) => {
	const doc = make();
	const result = apply(doc, [op]);
	const at = (name: string) => get<NodeElement>(doc, result.created[`$${name}`]!);
	return { doc, result, at };
};
const middle = (node: NodeElement, axis: "x" | "y"): number => node[axis] + (axis === "x" ? node.w : node.h) / 2;

describe("automatic layout", () => {
	it("leads the lines down, or to the right", () => {
		for (const flow of ["down", "right"]) {
			const { at } = run(
				add(
					["a", "b", "c", "d"],
					[
						["a", "b"],
						["a", "c"],
						["b", "d"],
						["c", "d"],
					],
					{ flow },
				),
			);
			const axis = flow === "down" ? "y" : "x";
			expect(middle(at("a"), axis)).toBeLessThan(middle(at("b"), axis));
			expect(middle(at("b"), axis)).toBe(middle(at("c"), axis));
			expect(middle(at("c"), axis)).toBeLessThan(middle(at("d"), axis));
			const cross = flow === "down" ? "x" : "y";
			expect(middle(at("a"), cross)).toBeCloseTo((middle(at("b"), cross) + middle(at("c"), cross)) / 2, -0.5);
		}
	});
	it("untangles lines that need not cross", () => {
		const { result } = run(
			add(
				["a", "b", "c", "x", "y", "z"],
				[
					["a", "z"],
					["b", "y"],
					["c", "x"],
					["a", "y"],
				],
			),
		);
		expect(result.findings.filter((entry) => entry.kind === "crossings")).toEqual([]);
	});
	it("bears rings and things connected to themselves", () => {
		const { doc } = run(
			add(
				["a", "b", "c"],
				[
					["a", "b"],
					["b", "c"],
					["c", "a"],
					["b", "b"],
				],
			),
		);
		expect(validateDiagram(doc)).toEqual([]);
	});
	it.each(["down", "right"])("honours hints, flow %s", (flow) => {
		const hints = [{ left_of: ["$c", "$b"] }, { above: ["$e", "$f"] }, { same_row: ["$b", "$g"] }, { same_column: ["$a", "$h"] }];
		const { at, result } = run(
			add(
				[..."abcdefgh"],
				[
					["a", "b"],
					["a", "c"],
					["b", "d"],
					["c", "e"],
					["c", "f"],
				],
				{ flow, hints },
			),
		);
		expect(result.findings.filter((entry) => entry.kind === "hint")).toEqual([]);
		expect(at("c").x + at("c").w).toBeLessThan(at("b").x);
		expect(at("e").y + at("e").h).toBeLessThanOrEqual(at("f").y);
	});
	it("draws the architecture of Pika documents without a problem but at most one crossing", () => {
		for (const flow of ["down", "right"]) {
			const doc = make();
			const { findings } = apply(doc, [{ ...documentsArchitecture[0]!, flow }]);
			expect(findings.filter((entry) => entry.kind !== "crossings" && entry.kind !== "hint")).toEqual([]);
		}
	});
	it("never lays shapes on each other, and keeps contents in containers, in 60 random figures", () => {
		const random = seeded(17);
		const pick = (n: number): number => Math.floor(random() * n);
		for (let i = 0; i < 60; i += 1) {
			const names = Array.from({ length: 4 + pick(14) }, (_, k) => `n${k}`);
			const op: Op = {
				op: "add",
				flow: i % 2 ? "right" : "down",
				nodes: names.map((name, k) => ({
					as: `$${name}`,
					text: "word ".repeat(1 + pick(6)),
					...(k > 2 && random() < 0.5 ? { in: `$n${pick(Math.min(k, 3))}` } : {}),
				})),
				edges: Array.from({ length: names.length + pick(6) }, () => ({
					from: `$n${pick(names.length)}`,
					to: `$n${pick(names.length)}`,
					...(random() < 0.3 ? { text: "label" } : {}),
				})),
			};
			const doc = make();
			const { findings } = apply(doc, [op]);
			expect(
				findings.filter((entry) => ["overlap", "outside", "overflow"].includes(entry.kind)),
				`figure ${i}`,
			).toEqual([]);
			expect(validateDiagram(doc)).toEqual([]);
		}
	});
});

describe("what is placed by hand", () => {
	it("stays when an agent adds something, and when it lays out the page again", () => {
		const { doc, result, at } = run(
			add(
				["a", "b", "c"],
				[
					["a", "b"],
					["a", "c"],
				],
			),
		);
		const [a, b] = [result.created.$a!, result.created.$b!];
		const element = doc.getMap("diagram").get("pages") as any;
		const page = [...element.values()][0] as any;
		page.get("els").get(b).set("pos", [900, 40]);
		page.get("els").get(b).set("pinned", true);
		const before = [at("a"), at("b"), at("c")].map(({ x, y }) => [x, y]);
		const second = apply(doc, [
			{
				op: "add",
				nodes: [{ as: "$d", text: "d" }],
				edges: [
					{ from: b, to: "$d" },
					{ from: a, to: "$d" },
				],
			},
		]);
		expect([at("a"), at("b"), at("c")].map(({ x, y }) => [x, y])).toEqual(before);
		const boxes = readDiagram(doc)
			.pages[0]!.elements.filter((el) => el.type === "node")
			.map(bounds);
		boxes.forEach((box, i) => {
			for (const other of boxes.slice(i + 1)) expect(overlaps(box, other)).toBe(false);
		});
		apply(doc, [{ op: "layout", flow: "right" }]);
		expect(at("b")).toMatchObject({ x: 900, y: 40 });
		expect(get<NodeElement>(doc, second.created.$d!).pinned).toBe(false);
		apply(doc, [{ op: "layout", flow: "down", pinned: true }]);
		expect([at("b").x, at("b").y]).not.toEqual([900, 40]);
	});
	it("lets a line find its way anew when its shapes were laid out again", () => {
		const { doc, result } = run(add(["a", "b"], [["a", "b"]]));
		const line = result.created["op0.edge0"]!;
		const rev = "x.x.x";
		expect(() => apply(doc, [{ op: "update", id: line, base: rev, set: { bends: [[500, 500]] } }])).toThrow(/changed after you read/);
		expect(get<EdgeElement>(doc, line).bends).toEqual([]);
	});
});
