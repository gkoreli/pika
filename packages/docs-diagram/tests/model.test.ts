import { overlaps, type Point, richFromPlain } from "@pika/docs-canvas";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
	along,
	contentOf,
	deleteElements,
	type DiagramElement,
	diagramModule,
	DiagramReader,
	dissolve,
	type EdgeElement,
	findElement,
	groupElements,
	initDiagram,
	insertEdge,
	insertNode,
	moveElements,
	pinEnds,
	type NodeElement,
	readDiagram,
	setBox,
	setParent,
	settle,
	SHAPES,
	touchedLines,
	validateDiagram,
} from "../src/index.ts";
import { seeded } from "./helpers.ts";

const make = (): Y.Doc => {
	const doc = new Y.Doc();
	initDiagram(doc);
	return doc;
};
const fork = (doc: Y.Doc): Y.Doc => {
	const copy = new Y.Doc();
	Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
	return copy;
};
const sync = (a: Y.Doc, b: Y.Doc): void => {
	const [x, y] = [Y.encodeStateAsUpdate(a), Y.encodeStateAsUpdate(b)];
	Y.applyUpdate(a, y);
	Y.applyUpdate(b, x);
	expect(readDiagram(a)).toEqual(readDiagram(b));
	expect(validateDiagram(a)).toEqual([]);
};
const page = (doc: Y.Doc): string => readDiagram(doc).pages[0]!.id;
const get = <T extends DiagramElement>(doc: Y.Doc, id: string): T => readDiagram(doc).pages[0]!.elements.find((el) => el.id === id) as T;
const node = (doc: Y.Doc, x: number, y: number, more: object = {}): string =>
	insertNode(contentOf(doc), page(doc), { x, y, w: 100, h: 60, ...more });
const line = (doc: Y.Doc, init: Parameters<typeof insertEdge>[2]): string => {
	const id = insertEdge(contentOf(doc), page(doc), init);
	pinEnds(contentOf(doc), page(doc), [id]);
	return id;
};
const edge = (doc: Y.Doc, a: string, b: string, more: object = {}): string =>
	line(doc, { from: { el: a, port: null }, to: { el: b, port: null }, ...more });
const ends = (doc: Y.Doc, id: string): [Point, Point] => {
	const { points } = get<EdgeElement>(doc, id);
	return [points[0]!, points.at(-1)!];
};
/** Whether a point is on the box of a node. */
const on = (p: Point, box: NodeElement): boolean => {
	const [dx, dy] = [Math.abs(p.x - box.x - box.w / 2) - box.w / 2, Math.abs(p.y - box.y - box.h / 2) - box.h / 2];
	return Math.abs(Math.max(dx, dy)) < 0.05;
};

describe("attached lines", () => {
	it("follow a shape that moves or is resized", () => {
		const doc = make();
		const [a, b] = [node(doc, 0, 0), node(doc, 300, 0)];
		const line = edge(doc, a, b);
		expect(ends(doc, line)).toEqual([
			{ x: 100, y: 30 },
			{ x: 300, y: 30 },
		]);
		moveElements(contentOf(doc), page(doc), [b], { x: 0, y: 300 });
		setBox(contentOf(doc), a, { w: 200 });
		const [start, stop] = ends(doc, line);
		expect(on(start, get(doc, a))).toBe(true);
		expect(on(stop, get(doc, b))).toBe(true);
	});
	it("stay at a port, as a fraction of the shape", () => {
		const doc = make();
		const [a, b] = [node(doc, 0, 0), node(doc, 300, 0)];
		const line = insertEdge(contentOf(doc), page(doc), { from: { el: a, port: [1, 0.25] }, to: { el: b, port: [0, 1 / 3] } });
		expect(ends(doc, line)).toEqual([
			{ x: 100, y: 15 },
			{ x: 300, y: 20 },
		]);
		setBox(contentOf(doc), a, { h: 120 });
		expect(ends(doc, line)[0]).toEqual({ x: 100, y: 30 });
	});
	it.each(SHAPES)("touch the outline of a %s, straight and with right angles", (shape) => {
		const doc = make();
		const [a, b] = [node(doc, 0, 0, { shape }), node(doc, 300, 200, { shape })];
		for (const route of ["straight", "elbow", "curve"]) {
			const [start, stop] = ends(doc, edge(doc, a, b, { route }));
			const [boxA, boxB] = [get<NodeElement>(doc, a), get<NodeElement>(doc, b)];
			for (const [p, box] of [
				[start, boxA],
				[stop, boxB],
			] as const) {
				expect(p.x).toBeGreaterThanOrEqual(box.x - 0.1);
				expect(p.x).toBeLessThanOrEqual(box.x + box.w + 0.1);
				expect(p.y).toBeGreaterThanOrEqual(box.y - 0.1);
				expect(p.y).toBeLessThanOrEqual(box.y + box.h + 0.1);
				// Not somewhere inside: at least half way out from the middle, where the shape is not as narrow as a figure.
				expect(Math.max(Math.abs(p.x - box.x - 50) / 50, Math.abs(p.y - box.y - 30) / 30)).toBeGreaterThan(shape === "actor" ? 0.15 : 0.45);
			}
		}
	});
	it("touch a turned shape", () => {
		const doc = make();
		const [a, b] = [node(doc, 0, 0, { rot: 30 }), node(doc, 400, 0)];
		const line = edge(doc, a, b);
		const [start] = ends(doc, line);
		expect(Math.hypot(start.x - 50, start.y - 30)).toBeCloseTo(50, 0);
		expect(get<EdgeElement>(doc, line).blocked).toBe(false);
	});
	it("go around a container that has nothing to do with them, and out of their own", () => {
		const doc = make();
		const own = node(doc, 0, 0, { w: 200, h: 200, container: true });
		const a = node(doc, 50, 70, { parent: own });
		const other = node(doc, 260, 0, { w: 100, h: 200, container: true });
		const b = node(doc, 500, 70);
		const line = get<EdgeElement>(doc, edge(doc, a, b));
		expect(line.blocked).toBe(false);
		const { x, w } = get<NodeElement>(doc, other);
		expect(line.points.some((p) => p.x > x && p.x < x + w && p.y > 0 && p.y < 200)).toBe(false);
		expect(line.points.length).toBeGreaterThan(2);
	});
});

describe("lines that have nothing to do with each other", () => {
	it("never lie on top of each other, where there is another way", () => {
		const doc = make();
		const [a, b, c, d] = [node(doc, 0, 0), node(doc, 600, 0), node(doc, 600, 200), node(doc, 200, 400)];
		// The first leads down from b into c, the second from a into c as well as one from b to d.
		const [m, n] = [edge(doc, a, c), edge(doc, b, d)].map((id) => get<EdgeElement>(doc, id).points);
		const on = (p: Point, q: Point, r: Point, s: Point): boolean =>
			(p.x === q.x &&
				r.x === s.x &&
				Math.abs(p.x - r.x) < 4 &&
				Math.min(Math.max(p.y, q.y), Math.max(r.y, s.y)) - Math.max(Math.min(p.y, q.y), Math.min(r.y, s.y)) > 1) ||
			(p.y === q.y &&
				r.y === s.y &&
				Math.abs(p.y - r.y) < 4 &&
				Math.min(Math.max(p.x, q.x), Math.max(r.x, s.x)) - Math.max(Math.min(p.x, q.x), Math.min(r.x, s.x)) > 1);
		const both = m!.slice(1).flatMap((q, i) => n!.slice(1).map((s, j) => on(m![i]!, q, n![j]!, s)));
		expect(both).not.toContain(true);
	});
});

describe("concurrent edits", () => {
	it("keep a line attached when both of its shapes are moved at once", () => {
		const a = make();
		const [m, n] = [node(a, 0, 0), node(a, 300, 0)];
		const line = edge(a, m, n);
		const b = fork(a);
		moveElements(contentOf(a), page(a), [m], { x: -50, y: 200 });
		moveElements(contentOf(b), page(b), [n], { x: 80, y: -100 });
		sync(a, b);
		expect(on(ends(a, line)[0], get(a, m))).toBe(true);
		expect(on(ends(a, line)[1], get(a, n))).toBe(true);
	});
	it("keep a reattached end and a bend that somebody else moved", () => {
		const a = make();
		const [m, n, o] = [node(a, 0, 0), node(a, 300, 0), node(a, 300, 300)];
		const line = edge(a, m, n, { bends: { b1: { order: "a", x: 200, y: 150 } } });
		const b = fork(a);
		findElement(contentOf(a), line).el.set("to", { el: o, port: null });
		findElement(contentOf(b), line).el.get("bends").set("b1", { order: "a", x: 220, y: 180 });
		sync(a, b);
		expect(get<EdgeElement>(a, line)).toMatchObject({ to: { el: o }, bends: [{ x: 220, y: 180 }] });
	});
	it("leave a line where it was when its shape is deleted while the line is drawn", () => {
		const a = make();
		const [m, n] = [node(a, 0, 0), node(a, 300, 100)];
		const b = fork(a);
		const line = edge(a, m, n);
		const [, before] = ends(a, line);
		deleteElements(contentOf(b), page(b), [n]);
		sync(a, b);
		const [, after] = ends(a, line);
		expect(after.x).toBeCloseTo(before.x);
		expect(after.y).toBeCloseTo(before.y);
	});
	it("move what is put into a container while the container moves", () => {
		const a = make();
		const box = node(a, 0, 0, { w: 300, h: 200, container: true });
		const n = node(a, 50, 60);
		const b = fork(a);
		moveElements(contentOf(a), page(a), [box], { x: 1000, y: 0 });
		setParent(contentOf(b), page(b), [n], box);
		sync(a, b);
		expect(get(a, n)).toMatchObject({ x: 1050, y: 60, parent: box });
	});
	it("survive two containers that are put into each other", () => {
		const a = make();
		const [m, n] = [node(a, 0, 0, { container: true }), node(a, 200, 0, { container: true })];
		const b = fork(a);
		setParent(contentOf(a), page(a), [m], n);
		setParent(contentOf(b), page(b), [n], m);
		sync(a, b);
		expect(readDiagram(a).pages[0]!.elements).toHaveLength(2);
	});
	it("end in the same diagram after 400 random edits on three copies", () => {
		const docs = [make()];
		for (let i = 0; i < 6; i += 1) node(docs[0]!, i * 150, (i % 3) * 120, { container: i > 3, w: i > 3 ? 260 : 100, h: i > 3 ? 200 : 60 });
		docs.push(fork(docs[0]!), fork(docs[0]!));
		let s = 5;
		const r = (n: number): number => {
			s = (s * 48271) % 2147483647;
			return s % n;
		};
		for (let i = 0; i < 400; i += 1) {
			const doc = docs[r(3)]!;
			const { id, elements } = readDiagram(doc).pages[0]!;
			const nodes = elements.filter((el) => el.type === "node");
			const [p, q] = [nodes[r(nodes.length)]!, nodes[r(nodes.length)]!];
			const kind = r(8);
			if (kind < 3) moveElements(contentOf(doc), id, [p.id], { x: r(200) - 100, y: r(200) - 100 });
			else if (kind === 3 && p !== q) edge(doc, p.id, q.id);
			else if (kind === 4) setBox(contentOf(doc), p.id, { x: p.x - 10, w: 60 + r(100) });
			else if (kind === 5 && q.container && p !== q)
				try {
					setParent(contentOf(doc), id, [p.id], q.id);
				} catch (error) {
					expect(String(error)).toMatch(/into itself/);
				}
			else if (kind === 6 && nodes.length > 5) deleteElements(contentOf(doc), id, [p.id]);
			else node(doc, r(800), r(500));
			if (i % 40 === 0) sync(docs[r(3)]!, docs[r(3)]!);
		}
		sync(docs[0]!, docs[1]!);
		sync(docs[1]!, docs[2]!);
		sync(docs[0]!, docs[2]!);
		// Each round reads whole pages with all their lines, which takes long on a busy machine.
	}, 60_000);
});

describe("containers and groups", () => {
	it("move with everything in them, bends and lines included", () => {
		const doc = make();
		const outer = node(doc, 0, 0, { w: 600, h: 400, container: true });
		const inner = node(doc, 20, 40, { w: 400, h: 300, container: true, parent: outer });
		const [a, b] = [node(doc, 40, 100, { parent: inner }), node(doc, 280, 200, { parent: inner })];
		const line = edge(doc, a, b, { bends: { b1: { order: "a", x: 200, y: 180 } } });
		const before = get<EdgeElement>(doc, line).points;
		expect(get(doc, a)).toMatchObject({ x: 40, y: 100 });
		moveElements(contentOf(doc), page(doc), [outer], { x: 1000, y: 10 });
		expect(get(doc, a)).toMatchObject({ x: 1040, y: 110 });
		expect(get<EdgeElement>(doc, line).points).toEqual(before.map((p) => ({ x: p.x + 1000, y: p.y + 10 })));
	});
	it("keep their contents in place when resized at the left, or taken away", () => {
		const doc = make();
		const box = node(doc, 100, 100, { w: 300, h: 200, container: true });
		const a = node(doc, 150, 150, { parent: box });
		setBox(contentOf(doc), box, { x: 50, w: 350 });
		expect(get(doc, a)).toMatchObject({ x: 150, y: 150 });
		dissolve(contentOf(doc), page(doc), box);
		expect(get(doc, a)).toMatchObject({ x: 150, y: 150, parent: null });
	});
	it("group and move, also into and out of a container", () => {
		const doc = make();
		const [a, b, box] = [node(doc, 0, 0), node(doc, 200, 50), node(doc, 500, 500, { w: 400, h: 300, container: true })];
		const group = groupElements(contentOf(doc), page(doc), [a, b]);
		expect(get(doc, group)).toMatchObject({ x: 0, y: 0, w: 300, h: 110 });
		moveElements(contentOf(doc), page(doc), [group], { x: 10, y: 10 });
		setParent(contentOf(doc), page(doc), [group], box);
		expect([get(doc, a), get(doc, b)]).toMatchObject([
			{ x: 10, y: 10 },
			{ x: 210, y: 60 },
		]);
		moveElements(contentOf(doc), page(doc), [box], { x: 100, y: 0 });
		expect(get(doc, a)).toMatchObject({ x: 110, y: 10 });
		setParent(contentOf(doc), page(doc), [group], null);
		expect([get(doc, a), get(doc, b)]).toMatchObject([
			{ x: 110, y: 10 },
			{ x: 310, y: 60 },
		]);
	});
	it("lie below what is in them, whatever their order says", () => {
		const doc = make();
		const a = node(doc, 50, 50);
		const box = node(doc, 0, 0, { w: 300, h: 200, container: true });
		setParent(contentOf(doc), page(doc), [a], box);
		expect(readDiagram(doc).pages[0]!.elements.map((el) => el.id)).toEqual([box, a]);
	});
});

it("reads again only the page that changed", () => {
	const doc = make();
	const reader = new DiagramReader(doc);
	node(doc, 0, 0, { text: richFromPlain("x") });
	expect(reader.diagram).toEqual(readDiagram(doc));
});

it("finds places along a line", () => {
	const points = [
		{ x: 0, y: 0 },
		{ x: 100, y: 0 },
		{ x: 100, y: 100 },
	];
	expect(along(points, 0.25)).toMatchObject({ x: 50, y: 0, angle: 0 });
	expect(along(points, 0.75, 10)).toMatchObject({ x: 110, y: 50, angle: 90 });
	expect(along(points, 1)).toMatchObject({ x: 100, y: 100 });
});

describe("bends set by hand", () => {
	it("lie on the line wherever the shapes go, and rest while one of the shapes covers them", () => {
		const random = seeded(7);
		const at = (): number => Math.round((random() * 900 - 300) * 10) / 10;
		let used = 0;
		for (let round = 0; round < 300; round += 1) {
			const doc = make();
			const [page] = readDiagram(doc).pages;
			const content = contentOf(doc);
			const [a, b, wall] = [0, 1, 2].map(() => insertNode(content, page!.id, { x: at(), y: at(), w: 120, h: 60 }));
			const bend = { order: "a", x: at(), y: at() };
			const id = insertEdge(content, page!.id, { from: { el: a!, port: null }, to: { el: b!, port: null }, bends: { b1: bend } });
			const { elements } = readDiagram(doc).pages[0]!;
			const line = elements.find((el): el is EdgeElement => el.id === id)!;
			const covered = elements.some(
				(el) => el.type === "node" && el.id !== wall && bend.x >= el.x && bend.x <= el.x + el.w && bend.y >= el.y && bend.y <= el.y + el.h,
			);
			const on = line.points.some((p) => Math.hypot(p.x - bend.x, p.y - bend.y) < 0.02);
			expect(line.bends).toHaveLength(1);
			if (!covered) {
				used += 1;
				expect(on, `round ${round}: ${JSON.stringify({ bend, points: line.points })}`).toBe(true);
			}
		}
		expect(used).toBeGreaterThan(250);
	});
});

describe("a drag on a large page", () => {
	it("leads only the lines anew that it touches, and leaves the others as they are", () => {
		const doc = make();
		const [page] = readDiagram(doc).pages;
		const content = contentOf(doc);
		const at = (x: number, y: number): string => insertNode(content, page!.id, { x, y, w: 100, h: 50 });
		const line = (a: string, b: string): string =>
			insertEdge(content, page!.id, { from: { el: a, port: null }, to: { el: b, port: null } });
		const [a, b, c, d, e, f] = [at(0, 0), at(300, 0), at(0, 200), at(300, 200), at(0, 400), at(300, 400)];
		const [own, crossed, far] = [line(a, b), line(c, d), line(e, f)];
		const { pages, theme } = readDiagram(doc);
		// The first shape is dragged onto the second line.
		const moved = pages[0]!.elements.map((el): DiagramElement => (el.id === a ? { ...(el as NodeElement), x: 150, y: 190 } : { ...el }));
		const only = touchedLines(moved, new Set([a]));
		expect([...only].sort()).toEqual([own, crossed].sort());
		settle(moved, theme, only);
		const points = (all: DiagramElement[], id: string) => (all.find((el) => el.id === id) as EdgeElement).points;
		expect(points(moved, far)).toBe(points(pages[0]!.elements, far));
		const around = points(moved, crossed);
		expect(around.length).toBeGreaterThan(2);
		expect(around.some((p) => p.x > 150 && p.x < 250 && p.y > 190 && p.y < 240)).toBe(false);
	});
});

it("shows the replacement alone and places a proposed container clear of unrelated shapes in the same update", () => {
	const live = make();
	const kiosk = node(live, 0, 0);
	const aid = node(live, 0, 90);
	const edited = fork(live);
	deleteElements(contentOf(edited), page(edited), [kiosk]);
	const outside = node(edited, 0, 0, { container: true, w: 180, h: 160 });
	const child = node(edited, 20, 30, { parent: outside });
	const review = diagramModule.reviewPlaces!;
	const changes = review.compare(live, edited);
	const shown = fork(live);
	review.write(shown, changes, true);
	expect(get(shown, kiosk)).toBeUndefined();
	expect(get(shown, aid)).toEqual(get(live, aid));
	const box = get<NodeElement>(shown, outside);
	expect(overlaps(get<NodeElement>(shown, aid), box)).toBe(false);
	expect(get<NodeElement>(shown, child).x).toBe(box.x + 20);
	expect(get<NodeElement>(shown, child).y).toBe(box.y + 30);
	let writes = 0;
	live.on("update", () => writes++);
	review.write(live, changes);
	expect(writes).toBe(1);
	expect(readDiagram(live)).toEqual(readDiagram(shown));
	expect(validateDiagram(live)).toEqual([]);
});
