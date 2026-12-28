import { type Box, bounds, overlaps, plainText, toMarkup } from "@pika/docs-canvas";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
	along,
	arrangePage,
	checkPage,
	contentOf,
	courseOf,
	type DiagramElement,
	diagramPicture,
	type EdgeElement,
	findElement,
	layoutLabel,
	type NodeElement,
	pageMarkup,
	placeLabels,
	readDiagram,
	runOps,
	setBox,
	settle,
	THEMES,
	wordsOf,
	writeDrawio,
} from "../src/index.ts";
import { LIMITS } from "../src/route/work.ts";
import { make, seeded } from "./helpers.ts";

const theme = THEMES[0]!;
const LONG = "Collect今天晚上交接钥匙确认时间";
const limits = { ...LIMITS };
afterEach(() => void Object.assign(LIMITS, limits));

type Shape = Record<string, unknown>;
const at = (as: string, x: number, y: number, text: string, more: Shape = {}): Shape => ({ as, x, y, w: 96, h: 44, text, ...more });
function pageWith(nodes: Shape[], edges: Shape[]) {
	const doc = make();
	const { created } = doc.transact(() => runOps(doc, [{ op: "add", nodes, edges }]));
	const read = () => readDiagram(doc).pages[0]!;
	const edge = (name = "$l") => read().elements.find((el): el is EdgeElement => el.id === created[name])!;
	const box = (name = "$l"): Box => layoutLabel(edge(name), theme)!.box;
	return { doc, created, read, edge, box };
}
const inner = ({ x, y, w, h }: Box): Box => ({ x: x + 2, y: y + 2, w: w - 4, h: h - 4 });
const nodesIn = (elements: readonly DiagramElement[]) => elements.filter((el): el is NodeElement => el.type === "node");
/** Names of the shapes whose words lie under a label, and of the shapes themselves. */
const covered = (elements: readonly DiagramElement[], label: Box) => ({
	words: nodesIn(elements).flatMap((el) => {
		const words = wordsOf(el, theme);
		return words && overlaps(inner(label), words) ? [plainText(el.text)] : [];
	}),
	shapes: nodesIn(elements).flatMap((el) => (!el.container && overlaps(inner(label), bounds(el)) ? [plainText(el.text)] : [])),
});
const NOTHING = { words: [], shapes: [] };
/** Where the label stood before it knew its page. */
const wished = (edge: EdgeElement): Box => layoutLabel({ ...edge, label: undefined }, theme)!.box;
const rows = (edge: EdgeElement): string[] => {
	const text = plainText(edge.text);
	return layoutLabel(edge, theme)!.layout.lines.map((line) => text.slice(line.start, line.end));
};
const row = (gap: number, text: string, more: Shape = {}) =>
	pageWith([at("$a", 0, 0, "Library"), at("$b", 96 + gap, 0, "Key desk")], [{ as: "$l", from: "$a", to: "$b", text, ...more }]);

describe("the label of a line between two shapes", () => {
	it.each([
		["$a", "$b"],
		["$b", "$a"],
	])("stands above a level line that is too short for it, from %s to %s", (from, to) => {
		const { read, edge, box } = pageWith(
			[at("$a", 0, 0, "Library"), at("$b", 168, 0, "Key desk"), at("$c", 336, 0, "Evening team", { w: 114 })],
			[
				{ as: "$l", from, to, text: LONG },
				{ as: "$m", from: "$b", to: "$c", text: "Report" },
			],
		);
		expect(covered(read().elements, wished(edge())).words).toEqual(["Library", "Key desk"]);
		expect(covered(read().elements, box())).toEqual(NOTHING);
		expect(box().x + box().w / 2).toBeCloseTo(132);
		expect(box().y + box().h).toBeLessThanOrEqual(0);
		expect(box().y + box().h).toBeGreaterThan(-6);
		expect(edge("$m").label).toBeUndefined();
		// It wraps as it did, and leaves the line whole.
		expect(rows(edge())).toEqual(["Collect今天晚上交接钥匙确", "认时间"]);
		expect(pageMarkup(read(), theme, { asset: () => null })).toContain(`<path d="M${from === "$a" ? "96 22L161" : "168 22L103"}`);
		expect(checkPage(read(), theme)).toEqual([]);
	});
	it.each([
		["$a", "$b"],
		["$b", "$a"],
	])("stands right of an upright line that is too short for it, from %s to %s", (from, to) => {
		const { read, edge, box } = pageWith([at("$a", 0, 0, "Library"), at("$b", 0, 72, "Key desk")], [{ as: "$l", from, to, text: LONG }]);
		expect(covered(read().elements, wished(edge())).shapes).toEqual(["Library", "Key desk"]);
		expect(covered(read().elements, box())).toEqual(NOTHING);
		expect(box().x).toBeGreaterThanOrEqual(96);
		expect(box().x).toBeLessThan(102);
		expect(box().y + box().h / 2).toBeCloseTo(58);
	});
	it("does not lie on the head of its own line", () => {
		const { read, edge, box } = pageWith(
			[at("$a", 0, 0, "Library"), at("$b", 0, 80, "Key desk")],
			[{ as: "$l", from: "$a", to: "$b", text: LONG }],
		);
		expect(covered(read().elements, wished(edge()))).toEqual(NOTHING);
		expect(covered(read().elements, box())).toEqual(NOTHING);
		expect(box().x).toBeGreaterThan(48 + 4);
	});
	it("wraps to the room there is, on the line and off the head of it", () => {
		const { read, edge, box } = row(120, LONG);
		expect(covered(read().elements, box())).toEqual(NOTHING);
		expect(edge().label).toMatchObject({ at: 0.5, off: 0 });
		expect(rows(edge()).length).toBe(3);
		expect(rows(edge())[0]).toMatch(/^Collect/);
		expect(box().x).toBeGreaterThan(100);
		expect(box().x + box().w).toBeLessThan(216 - 8);
	});
	it("never breaks a word or makes a column of one or two characters", () => {
		for (const text of [LONG, "Announcement of the key", "钥匙交接确认时间安排", "Keys, and then a few more words about them"])
			for (let gap = 20; gap <= 260; gap += 10) {
				const { read, edge, box } = row(gap, text);
				const lines = rows(edge());
				expect(covered(read().elements, box()), `${text} in ${gap}`).toEqual(NOTHING);
				const words = text.split(/[^A-Za-z]+/).filter(Boolean);
				for (const word of words) expect(lines.some((line) => line.includes(word))).toBe(true);
				if (/^[\u4e00-\u9fff]+$/.test(text)) expect(lines[0]!.length).toBeGreaterThanOrEqual(3);
				if (edge().label && edge().label!.off === 0) expect(box().h).toBeLessThanOrEqual(box().w);
			}
	});
	it("stays exactly where it was when it fits", () => {
		for (const more of [{}, { labelAt: 0.3 }, { labelOff: 14 }, { labelAt: 0.7, labelOff: -20 }]) {
			const { edge, box } = row(300, "Report", more);
			expect(edge().label).toBeUndefined();
			expect(box()).toEqual(wished(edge()));
		}
	});
});

describe("a label among other things", () => {
	const past = (more: Shape = {}) =>
		pageWith(
			[at("$a", 0, 0, "Library"), at("$b", 0, 400, "Key desk"), at("$c", 60, 200, "In the way")],
			[{ as: "$l", from: "$a", to: "$b", p1: [48, 44], route: "straight", text: LONG, ...more }],
		);
	it("keeps off a third shape, and stays on its line where that is free", () => {
		const { read, edge, box } = past();
		expect(covered(read().elements, wished(edge()))).toEqual({ words: ["In the way"], shapes: ["In the way"] });
		expect(covered(read().elements, box())).toEqual(NOTHING);
		expect(edge().label!.off).toBe(0);
	});
	it("respects a stored place that is free, and keeps it stored when it is not", () => {
		expect(past({ labelAt: 0.2 }).edge().label).toBeUndefined();
		expect(past({ labelOff: -100 }).edge().label).toBeUndefined();
		const { doc, created, read, edge, box } = past({ labelAt: 0.45, labelOff: 30 });
		expect(edge()).toMatchObject({ labelAt: 0.45, labelOff: 30 });
		expect(edge().label).toBeDefined();
		expect(covered(read().elements, box())).toEqual(NOTHING);
		const raw = findElement(contentOf(doc), created.$l!).el;
		expect([raw.get("labelAt"), raw.get("labelOff"), raw.get("label")]).toEqual([0.45, 30, undefined]);
		// The shape in the way is gone, and the label is back.
		doc.transact(() => findElement(contentOf(doc), created.$c!).page.get("els").delete(created.$c!));
		expect(edge().label).toBeUndefined();
	});
	it("may lie on the ground of a container, and not on its title or members", () => {
		const { read, edge, box } = pageWith(
			[
				{ as: "$box", container: true, text: "The whole building", x: 0, y: 0, w: 400, h: 300 },
				at("$a", 20, 60, "Library", { in: "$box" }),
				at("$b", 280, 60, "Key desk", { in: "$box" }),
				at("$c", 20, 190, "Cellar", { in: "$box" }),
				at("$d", 280, 190, "Attic", { in: "$box" }),
			],
			[
				{ as: "$l", from: "$a", to: "$b", text: "Report" },
				{ as: "$m", from: "$c", to: "$d", text: "Long words between them", labelOff: 200 },
			],
		);
		expect(edge().label).toBeUndefined();
		expect(covered(read().elements, wished(edge("$m"))).words).toEqual(["The whole building"]);
		expect(covered(read().elements, box("$m"))).toEqual(NOTHING);
	});
	it("keeps off other labels", () => {
		const { read, box } = pageWith(
			[at("$a", 0, 0, "Library"), at("$b", 168, 0, "Key desk")],
			[
				{ as: "$l", from: "$a", to: "$b", text: LONG },
				{ as: "$m", from: "$a", to: "$b", text: LONG, route: "straight" },
				{ as: "$n", from: "$b", to: "$a", text: LONG, route: "straight" },
			],
		);
		const boxes = ["$l", "$m", "$n"].map(box);
		for (const [i, label] of boxes.entries()) {
			expect(covered(read().elements, label)).toEqual(NOTHING);
			for (const other of boxes.slice(i + 1)) expect(overlaps(inner(label), inner(other))).toBe(false);
		}
	});
	it("covers shapes rather than words when all is taken", () => {
		const nodes = Array.from({ length: 144 }, (_, i) => ({
			x: (i % 12) * 100 - 600,
			y: Math.floor(i / 12) * 100 - 600,
			w: 100,
			h: 100,
			text: "Tile with words",
		}));
		const { read, edge, box } = pageWith(nodes, [{ as: "$l", p1: [-50, 50], p2: [150, 50], route: "straight", text: "Some words" }]);
		expect(covered(read().elements, wished(edge())).words).not.toEqual([]);
		expect(covered(read().elements, box()).words).toEqual([]);
	});
});

describe("the places of labels on a page", () => {
	const crowd = (seed: number) => {
		const random = seeded(seed);
		const int = (n: number): number => Math.floor(random() * n);
		return pageWith(
			Array.from({ length: 24 }, (_, i) => ({
				as: `$${i}`,
				...{ x: int(1100), y: int(800), w: 70 + int(80), h: 36 + int(50), text: `Shape ${i}` },
				...{ shape: ["rect", "ellipse", "diamond", "text"][int(4)], rot: i % 11 ? 0 : 30 },
			})),
			Array.from({ length: 24 }, (_, i) => ({
				as: `$l${i}`,
				...{ from: `$${i}`, to: `$${int(24)}`, text: i % 2 ? LONG : "Report" },
				route: ["elbow", "straight", "curve"][i % 3],
			})),
		);
	};
	it("are the same at every reading, change nothing else, and cover no words that could be free", () => {
		let [moved, before, after] = [0, 0, 0];
		for (let seed = 1; seed <= 12; seed += 1) {
			const { doc, read } = crowd(seed);
			const { elements } = read();
			const stored = JSON.stringify(contentOf(doc).toJSON());
			expect(read().elements).toEqual(elements);
			expect(JSON.stringify(contentOf(doc).toJSON())).toBe(stored);
			for (const el of elements) {
				if (el.type !== "edge") continue;
				const [now, then] = [layoutLabel(el, theme)!.box, wished(el)];
				const [words, old] = [covered(elements, now).words.length, covered(elements, then).words.length];
				before += old;
				after += words;
				if (el.label) moved += 1;
				else expect(now).toEqual(then);
				if (old === 0 && !el.label) expect(words).toBe(0);
			}
			// A label that was placed can be taken there: the same place, when it is wished, is kept.
			const copies = elements.map((el) =>
				el.type === "edge" && el.label?.w === 160 ? { ...el, labelAt: el.label.at, labelOff: el.label.off } : { ...el },
			);
			settle(copies, theme);
			for (const [i, el] of copies.entries())
				if (el.type === "edge" && !el.label)
					expect(layoutLabel(el, theme)!.box).toEqual(layoutLabel(elements[i] as EdgeElement, theme)!.box);
		}
		expect(moved).toBeGreaterThan(40);
		expect(before).toBeGreaterThan(20);
		expect(after).toBe(0);
	});
	it("are left out of the room that the automatic layout keeps", () => {
		const { read } = row(72, LONG);
		const page = read();
		const natural = { ...page, elements: page.elements.map((el) => (el.type === "edge" ? { ...el, label: undefined } : el)) };
		const squeezed = {
			...page,
			elements: page.elements.map((el) => (el.type === "edge" ? { ...el, label: { at: 0.5, off: 0, w: 60 } } : el)),
		};
		const boxes = arrangePage(natural, theme, { flow: "right", pinned: true });
		expect(arrangePage(squeezed, theme, { flow: "right", pinned: true })).toEqual(boxes);
	});
	it("are those of the picture, and of the draw.io file", async () => {
		const { doc, read, edge, box } = row(72, LONG);
		const words = /<text[^>]*>/g;
		const placed = pageMarkup(read(), theme, { asset: () => null }).match(words);
		const page = read();
		const old = { ...page, elements: page.elements.map((el) => (el.type === "edge" ? { ...el, label: undefined } : el)) };
		expect(pageMarkup(old, theme, { asset: () => null }).match(words)).not.toEqual(placed);
		// The picture is cut to what is in it, so it grows upwards with the label.
		expect(pageMarkup(page, theme, { asset: () => null })).toContain(`translate(1 ${-Math.floor(box().y)})`);
		const { xml } = await writeDrawio(readDiagram(doc), { asset: () => ({ bytes: new Uint8Array(), mimeType: "" }) });
		const [, x, y] = /<mxGeometry x="([-\d.]+)" y="([-\d.]+)" relative="1"/.exec(xml)!;
		const spot = along(courseOf(edge()), (Number(x) + 1) / 2, Number(y));
		expect(spot.x).toBeCloseTo(box().x + box().w / 2, 1);
		expect(spot.y).toBeCloseTo(box().y + box().h / 2, 1);
	});
});

describe("lines whose ends meet", () => {
	it("draws Pass beside the touching shapes on reopening, and takes the direct course again when they separate", async () => {
		const { doc, read, created, edge, box } = pageWith(
			[at("$a", 0, 0, "Library"), at("$b", 0, 100, "Key desk今天晚上交接钥匙确认时间地点负责人", { h: 100 }), at("$c", 0, 200, "Lobby")],
			[
				{ from: "$a", to: "$b", text: "Collect交接钥匙" },
				{ as: "$l", from: "$b", to: "$c", text: "Pass" },
			],
		);
		const saved = Y.encodeStateAsUpdate(doc);
		const opened = new Y.Doc();
		Y.applyUpdate(opened, saved);
		expect(edge().detour).toBe(true);
		expect(edge().points.some((p) => p.x > 96)).toBe(true);
		expect(covered(read().elements, box())).toEqual(NOTHING);
		const markup = pageMarkup(read(), theme, { asset: () => null });
		expect(pageMarkup(readDiagram(opened).pages[0]!, theme, { asset: () => null })).toEqual(markup);
		for (const svg of [markup, toMarkup(diagramPicture(opened).node(() => null))]) {
			expect(svg).toContain(`<g data-el="${created.$l}"><path d="M`);
			expect(svg).toContain(">Pass</text>");
		}
		const { xml } = await writeDrawio(readDiagram(opened), { asset: () => ({ bytes: new Uint8Array(), mimeType: "" }) });
		expect(xml).toContain('<Array as="points">');
		expect(Y.encodeStateAsUpdate(opened)).toEqual(saved);
		setBox(contentOf(doc), created.$c!, { y: 310 });
		expect(edge().detour).toBeUndefined();
		expect(edge().points).toEqual([
			{ x: 48, y: 200 },
			{ x: 48, y: 310 },
		]);
	});

	it("draws every line and its label in the SVG for touching, nested, overlapping and separated shapes", () => {
		const page = row(50, "Pass").read();
		const [a, b] = nodesIn(page.elements) as [NodeElement, NodeElement];
		const line = page.elements.find((el) => el.type === "edge")!;
		const random = seeded(1709);
		const int = (n: number) => Math.floor(random() * n);
		const shape = () => (["rect", "ellipse", "diamond"] as const)[int(3)]!;
		for (let i = 0; i < 480; i++) {
			a.shape = shape();
			b.shape = shape();
			b.w = 24 + int(200);
			b.h = 24 + int(180);
			b.rot = i % 4 === 0 ? int(360) : 0;
			[b.x, b.y] = (
				[
					[a.w, 0],
					[0, a.h],
					[0, 0],
					[(a.w - b.w) / 2, (a.h - b.h) / 2],
					[int(320) - 160, int(300) - 150],
				] as const
			)[i % 5]!;
			line.route = (["straight", "elbow", "curve"] as const)[i % 3]!;
			line.from!.port = i % 2 === 0 ? [0.5, 1] : null;
			line.to!.port = i % 2 === 0 ? [0.5, 0] : null;
			settle(page.elements, theme);
			const svg = pageMarkup(page, theme, { asset: () => null });
			expect(svg).not.toMatch(/NaN|Infinity/);
			const drawn = [...svg.matchAll(/<g data-el="([^"]+)"><path d="M[^"]+[LQ][^"]+"[^>]*\/>.*?>(Pass)<\/text>/g)].map((m) => [m[1], m[2]]);
			expect(drawn, `arrangement ${i}`).toEqual([[line.id, plainText(line.text)]]);
		}
	});
});

describe("the work for labels", () => {
	const sample = row(72, LONG).read().elements;
	const [node, line] = [sample.find((el) => el.type === "node") as NodeElement, sample.find((el) => el.type === "edge") as EdgeElement];
	const many = (count: number, place: (i: number) => { x: number; y: number }, gap: number): DiagramElement[] =>
		Array.from({ length: count }, (_, i): DiagramElement[] => {
			const { x, y } = place(i);
			const base = (kind: string) => ({ id: `${kind}${i}`, order: `${i}`, parent: null });
			const points = [
				{ x: x + 96, y: y + 22 },
				{ x: x + 96 + gap, y: y + 22 },
			];
			return [
				{ ...node, ...base("n"), x, y },
				{ ...line, ...base("l"), points },
			];
		}).flat();
	const work = (elements: DiagramElement[]): number => {
		const done = { compared: 0 };
		placeLabels(elements, theme, done);
		return done.compared;
	};
	const grid = (gap: number, rowHeight: number) => (i: number) => ({ x: (i % 25) * (96 + gap), y: Math.floor(i / 25) * rowHeight });
	it("is little on a large page where all labels fit", () => {
		expect(work(many(1000, grid(200, 100), 200))).toBeLessThan(150_000);
	});
	it("grows with the number of labels that have to leave", () => {
		const [small, large] = [250, 1000].map((count) => work(many(count, grid(72, 120), 72)));
		expect(large! / small!).toBeLessThan(8);
		expect(large).toBeLessThan(LIMITS.labels / 2);
	});
	it("has a limit, and after it a label stays where it is wished", () => {
		const elements = many(1000, (i) => ({ x: i % 7, y: i % 5 }), 72);
		expect(work(elements)).toBeLessThan(LIMITS.labels + 1_100_000);
		LIMITS.labels = 0;
		const spent = many(10, grid(72, 120), 72);
		work(spent);
		expect(spent.every((el) => el.type !== "edge" || el.label === undefined)).toBe(true);
	});
});
