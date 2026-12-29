import { bounds, overlaps } from "@pika/docs-canvas";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
	checkPage,
	contentOf,
	crossing,
	type DiagramElement,
	diagramModule,
	elementRev,
	findElement,
	MAX_FINDINGS,
	type Op,
	type Page,
	readDiagram,
	runOps,
	THEMES,
} from "../src/index.ts";
import { Sheet } from "../src/model/sheet.ts";
import { make, refused, seeded } from "./helpers.ts";

/** Work is counted and not timed: how often lines are led and pages are laid out, and how many fields are read. */
const counts = vi.hoisted(() => ({ routed: 0, arranged: 0 }));
vi.mock("../src/route/connect.ts", async (original) => {
	const real = await original<typeof import("../src/route/connect.ts")>();
	return {
		...real,
		connect: (...args: Parameters<typeof real.connect>) => {
			counts.routed += 1;
			return real.connect(...args);
		},
	};
});
vi.mock("../src/layout/arrange.ts", async (original) => {
	const real = await original<typeof import("../src/layout/arrange.ts")>();
	return {
		...real,
		arrangePage: (...args: Parameters<typeof real.arrangePage>) => {
			counts.arranged += 1;
			return real.arrangePage(...args);
		},
	};
});
beforeEach(() => {
	counts.routed = 0;
	counts.arranged = 0;
});

function fieldsRead(run: () => void): number {
	const spy = vi.spyOn(Y.Map.prototype, "get");
	try {
		run();
		return spy.mock.calls.length;
	} finally {
		spy.mockRestore();
	}
}

const grid = (count: number, y = 0) =>
	Array.from({ length: count }, (_, i) => ({
		as: `$n${i}`,
		text: `Shape ${i}`,
		x: (i % 20) * 200,
		y: y + Math.floor(i / 20) * 120,
		w: 120,
		h: 60,
	}));
const filled = (count: number) => {
	const doc = make();
	const { created } = doc.transact(() => runOps(doc, [{ op: "add", nodes: grid(count) }]));
	const ids = Object.values(created);
	const rev = (id: string) => elementRev(findElement(contentOf(doc), id).el);
	return { doc, ids, rev };
};

describe("an edit of many operations", () => {
	const kinds: Record<string, (id: string, base: string, i: number) => Op[]> = {
		"updates of text": (id, base, i) => [{ op: "update", id, base, set: { text: `Text ${i}` } }],
		"updates of a style": (id, base) => [{ op: "update", id, base, set: { fill: "accent2" } }],
		"updates of a place": (id, base, i) => [{ op: "update", id, base, set: { x: i * 3, y: -500 } }],
		deletions: (id, base) => [{ op: "delete", ids: [id], base }],
		"moves out of everything": (id, base) => [{ op: "move_into", ids: [id], into: null, base }],
		"moves into one container": (id, base, i) => [
			...(i === 0 ? [{ op: "add", nodes: [{ as: "$box", container: true, x: -100, y: -100, w: 9000, h: 9000 }] }] : []),
			{ op: "move_into", ids: [id], into: "$box", base },
		],
		"shapes that come, change and go": (_, __, i) => [
			{ op: "add", nodes: [{ as: `$a${i}`, text: "New", x: i * 10, y: 5000 }] },
			{ op: "update", id: `$a${i}`, set: { w: 200, h: 90 } },
			{ op: "delete", ids: [`$a${i}`] },
		],
	};
	it.each(Object.keys(kinds))("costs as much for each operation as a short one: %s", (kind) => {
		const cost = (count: number): number => {
			const { doc, ids, rev } = filled(240);
			const ops = ids.slice(0, count).flatMap((id, i) => kinds[kind]!(id, rev(id), i));
			return fieldsRead(() => doc.transact(() => diagramModule.apply(doc, ops as never)));
		};
		const [small, middle, large] = [cost(60), cost(120), cost(240)];
		// Reading the 240 shapes of the page once takes more than 2000 fields.
		expect((middle - small) / 60).toBeLessThan(200);
		expect((large - middle) / 120).toBeLessThan(200);
	});
	it("leads the lines once, and lays out only for operations that ask for it", () => {
		const { doc, ids, rev } = filled(20);
		const ops: Op[] = ids.flatMap((id, i) => [
			{ op: "add", edges: [{ from: id, to: ids[(i + 1) % ids.length] }] },
			{ op: "update", id, base: rev(id), set: { x: i * 200, y: 900 } },
		]);
		counts.routed = 0;
		doc.transact(() => diagramModule.apply(doc, ops as never));
		expect(counts).toEqual({ routed: 1, arranged: 0 });
		counts.routed = 0;
		doc.transact(() => diagramModule.apply(doc, [{ op: "add", nodes: [{ text: "a" }, { text: "b" }] }, { op: "layout" }]));
		expect(counts).toEqual({ routed: 1, arranged: 2 });
	});
	it("reads the diagram once for all conflicts", () => {
		const { doc, ids } = filled(100);
		const cost = (count: number) =>
			fieldsRead(() => {
				const ops = ids.slice(0, count).map((id) => ({ op: "delete", ids: [id], base: "a.b.c" }));
				expect(() => runOps(doc, ops)).toThrow(/Nothing was changed/);
			});
		expect((cost(100) - cost(50)) / 50).toBeLessThan(300);
	});
	it("still names the operation that is wrong, and leaves nothing behind", () => {
		const { doc, ids, rev } = filled(50);
		const ops: Op[] = ids.map((id) => ({ op: "update", id, base: rev(id), set: { fill: "accent" } }));
		const wrong = [...ops.slice(0, 33), { op: "ungroup", id: ids[0] }, ...ops.slice(33)];
		expect(refused(doc, wrong)).toMatchObject({
			message: `Operation 33 (ungroup): "${ids[0]}" is not a group or container`,
			details: { op: 33 },
		});
	});
});

describe("many operations in one edit and one edit for each", () => {
	/** Without the stored places of attached ends: an edit writes them once, at its end. */
	const shown = (doc: Y.Doc) =>
		readDiagram(doc).pages.map((page) => page.elements.map((el) => (el.type === "edge" ? { ...el, p1: null, p2: null } : el)));
	it("lead to the same diagram", () => {
		let ran = 0;
		for (let seed = 1; seed <= 25; seed += 1) {
			const pick = seeded(seed * 1009);
			const int = (n: number): number => Math.floor(pick() * n);
			let one = make();
			const seedOps: Op[] = [
				{ op: "add", nodes: grid(8).map((node, i) => (i > 5 ? { ...node, container: true, w: 300, h: 220, y: 400 } : node)) },
			];
			runOps(one, seedOps, seeded(3));
			const all = new Y.Doc();
			Y.applyUpdate(all, Y.encodeStateAsUpdate(one));
			const start = new Map(
				readDiagram(one, false).pages[0]!.elements.map((el) => [el.id, elementRev(findElement(contentOf(one), el.id).el)]),
			);
			const names = new Map<string, string>();
			const batch: Op[] = [];
			const source = seeded(seed);
			const drawn: number[] = [];
			let cursor = 0;
			const random = (): number => {
				if (cursor === drawn.length) drawn.push(source());
				return drawn[cursor++]!;
			};
			for (let i = 0; i < 40; i += 1) {
				const { elements } = readDiagram(one, false).pages[0]!;
				const some = (test: (el: DiagramElement) => boolean): string | undefined => {
					const list = elements.filter(test);
					return list[int(list.length)]?.id;
				};
				const node = some((el) => el.type === "node");
				const other = some((el) => el.type === "node");
				const holder = some((el) => el.type === "node" && el.container);
				const group = some((el) => el.type === "group");
				const any = some(() => true);
				if (!node || !other || !any) break;
				const op: Op = [
					{ op: "add", nodes: [{ as: `$a${i}`, text: `New ${i}`, x: int(900), y: int(600) }] },
					{ op: "add", nodes: [{ as: `$a${i}`, text: `New ${i}` }] },
					{ op: "add", edges: [{ as: `$a${i}`, from: node, to: other }] },
					{ op: "update", id: node, set: { x: int(900), y: int(600), w: 80 + int(200), h: 50 + int(150) } },
					{ op: "update", id: node, set: { text: "Some other words", fit: true } },
					{ op: "delete", ids: [any] },
					{ op: "move_into", ids: [any, node], into: holder ?? null },
					{ op: "move_into", ids: [any], into: null },
					{ op: "group", ids: [node, any], as: `$a${i}` },
					{ op: "ungroup", id: group ?? holder ?? node },
					{ op: "layout", ids: [node, other] },
				][int(11)]!;
				const based = (id: string) => elementRev(findElement(contentOf(one), id).el);
				const ids = op.id === undefined ? ((op.ids as string[] | undefined) ?? []) : [op.id as string];
				const alone = { ...op, base: op.id === undefined ? Object.fromEntries(ids.map((id) => [id, based(id)])) : based(op.id as string) };
				const copy = new Y.Doc();
				Y.applyUpdate(copy, Y.encodeStateAsUpdate(one));
				const saved = cursor;
				let created: Record<string, string>;
				try {
					created = runOps(copy, [alone], random).created;
				} catch {
					cursor = saved;
					continue;
				}
				one = copy;
				for (const [name, id] of Object.entries(created)) names.set(id, name);
				const named = JSON.parse(JSON.stringify(op), (_, value) => names.get(value) ?? value) as Op;
				const bases = Object.fromEntries(ids.flatMap((id) => (start.has(id) ? [[id, start.get(id)]] : [])));
				batch.push({ ...named, base: op.id === undefined ? bases : start.get(op.id as string) });
			}
			runOps(all, batch, seeded(seed));
			ran += batch.length;
			expect(shown(all), `seed ${seed}`).toEqual(shown(one));
		}
		expect(ran).toBeGreaterThan(500);
		// 25 randomized Yjs seed sequences run in parallel with other `test:documents` suites under Linux CI CPU contention.
	}, 20_000);
});

describe("the index of a page", () => {
	it("notices a write that went past it", () => {
		const { doc, ids } = filled(3);
		const page = (): Page => readDiagram(doc).pages[0]!;
		const sheet = new Sheet(contentOf(doc), page().id);
		sheet.setContainer(ids[0]!, true);
		sheet.setParent([ids[1]!], ids[0]!);
		sheet.confirm(page());
		findElement(contentOf(doc), ids[1]!).el.delete("parent");
		expect(() => sheet.confirm(page())).toThrow(/past its sheet/);
	});
});

describe("a check with a limit", () => {
	const theme = THEMES[0]!;
	it("gives what comparing all pairs gives", () => {
		const random = seeded(11);
		const doc = make();
		const nodes = Array.from({ length: 60 }, (_, i) => ({
			as: `$${i}`,
			x: random() * 1500,
			y: random() * 1200,
			w: 100,
			h: 60,
			rot: i % 9 ? 0 : 30,
		}));
		const edges = nodes.map((_, i) => ({ from: `$${i}`, to: `$${(i * 7 + 3) % 60}`, route: i % 3 ? "straight" : "elbow" }));
		runOps(doc, [{ op: "add", nodes, edges }], random);
		const page = readDiagram(doc).pages[0]!;
		const boxes = page.elements.flatMap((el) => (el.type === "node" ? [{ id: el.id, box: bounds(el) }] : []));
		const lines = page.elements.flatMap((el) => (el.type === "edge" ? [el] : []));
		const over = boxes.flatMap((a, i) =>
			boxes
				.slice(i + 1)
				.filter((b) => overlaps({ x: a.box.x + 1, y: a.box.y + 1, w: a.box.w - 2, h: a.box.h - 2 }, b.box))
				.map((b) => [a.id, b.id]),
		);
		const crossed = lines.flatMap((a, i) => lines.slice(i + 1).filter((b) => crossing(a.points, b.points) > 0));
		const findings = checkPage(page, theme);
		expect(over.length).toBeGreaterThan(5);
		expect(findings.filter((entry) => entry.kind === "overlap").map((entry) => [entry.other, entry.element])).toEqual(over);
		expect(crossed.length).toBeGreaterThan(20);
		expect(findings.find((entry) => entry.kind === "crossings")!.message).toMatch(new RegExp(`^${crossed.length} pairs`));
		expect(checkPage(page, theme, [], { limit: findings.length })).toEqual(findings);
	});
	it("gives some of each kind, in the order of the whole list, and says that there are more", () => {
		const doc = make();
		const pile = Array.from({ length: 60 }, () => ({ x: 0, y: 0, w: 100, h: 60 }));
		const { findings, moreFindings } = runOps(doc, [
			{
				op: "add",
				nodes: [...pile, { as: "$long", x: 500, y: 0, w: 60, h: 40, text: "word ".repeat(40) }],
				edges: [{ from: "$long", p2: [900, 30] }],
			},
		]);
		expect(moreFindings).toBe(true);
		expect(findings).toHaveLength(MAX_FINDINGS);
		expect([...new Set(findings.map((entry) => entry.kind))]).toEqual(["overlap", "overflow", "loose"]);
		const whole = checkPage(readDiagram(doc).pages[0]!, theme).map((entry) => JSON.stringify(entry));
		const at = findings.map((entry) => whole.indexOf(JSON.stringify(entry)));
		expect(at).toEqual([...at].sort((a, b) => a - b));
		expect(at[0]).toBeGreaterThanOrEqual(0);
	});
	it("says so in the last line of an edit and of a reading, and only then", () => {
		const doc = make();
		const add = (count: number) => [{ op: "add", nodes: Array.from({ length: count }, () => ({ x: 0, y: 0, w: 100, h: 60 })) }];
		const last = (text: string) => text.split("\n").at(-1);
		expect(diagramModule.apply(doc, add(10)).output).not.toMatch(/more problems/);
		expect(last(diagramModule.apply(doc, add(10)).output)).toMatch(/^There are more problems than these 50\./);
		expect(last(diagramModule.read(doc, { maxBytes: 1e6, options: { check: true } }).content)).toMatch(/^There are more problems/);
	});
	it("compares little on a page with 1000 shapes on one spot and 500 lines between them", () => {
		const shape = (i: number) => ({ id: `e_${i}`, order: String(i).padStart(5, "0"), parent: null });
		const doc = make();
		runOps(doc, [{ op: "add", nodes: [{ as: "$a", x: 0, y: 0, w: 100, h: 60 }], edges: [{ from: "$a", to: "$a" }] }]);
		const { elements } = readDiagram(doc).pages[0]!;
		const [node, edge] = [elements.find((el) => el.type === "node")!, elements.find((el) => el.type === "edge")!];
		// The lines are led by hand, so that only the check is counted.
		const page: Page = {
			id: "p_1",
			order: "a",
			name: "",
			elements: [
				...Array.from({ length: 1000 }, (_, i) => ({ ...node, ...shape(i) })),
				...Array.from({ length: 500 }, (_, i) => ({
					...edge,
					...shape(1000 + i),
					from: { el: `e_${i}`, port: null },
					to: { el: `e_${i + 500}`, port: null },
					points: [
						{ x: 100, y: 30 },
						{ x: 120 + (i % 50), y: 30 },
						{ x: 120 + (i % 50), y: 80 },
						{ x: 50, y: 80 },
						{ x: 50, y: 60 },
					],
				})),
			],
		};
		const work = { compared: 0 };
		expect(checkPage(page, theme, [], { limit: MAX_FINDINGS, work })).toHaveLength(MAX_FINDINGS);
		// All pairs would be 1,125,000 comparisons of shapes with shapes and lines, and lines with lines.
		expect(work.compared).toBeLessThan(60_000);
	});
	it("counts crossing lines only up to a limit", () => {
		const doc = make();
		const line = (p1: number[], p2: number[]) => ({ p1, p2, route: "straight" });
		const edges = Array.from({ length: 80 }, (_, i) =>
			i < 40 ? line([0, i * 10 + 5], [500, i * 10 + 5]) : line([(i - 40) * 10 + 5, 0], [(i - 40) * 10 + 5, 500]),
		);
		const { findings } = runOps(doc, [{ op: "add", edges }]);
		expect(findings.find((entry) => entry.kind === "crossings")!.message).toMatch(/^more than 1000 pairs of lines cross: /);
		expect(checkPage(readDiagram(doc).pages[0]!, theme).at(-1)!.message).toMatch(/^1600 pairs of lines cross: /);
	});
});
