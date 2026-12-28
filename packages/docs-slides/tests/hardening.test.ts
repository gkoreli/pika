import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
	addSlide,
	arrange,
	cellText,
	contentOf,
	deleteElements,
	deleteEntry,
	elsOf,
	exportPptx,
	findElement,
	findSlide,
	formatRuns,
	fromMarkup,
	groupElements,
	insertElement,
	insertEntry,
	type LineElement,
	linePoints,
	moveSlides,
	type Op,
	plainText,
	readDeck,
	readForAgent,
	readRich,
	restack,
	richFromPlain,
	richToMarkup,
	setBox,
	setLayout,
	slideMarkup,
	slidesModule,
	tableInit,
	textAnchor,
	validateDeck,
} from "../src/index.ts";
import { applyOps, deck, element, firstSlide, fork, sync, textOf } from "./helpers.ts";

const shape = (doc: Y.Doc, text: string, x: number, y: number, extra: object = {}): string =>
	insertElement(contentOf(doc), firstSlide(doc).id, { type: "shape", pos: [x, y], size: [100, 60], text: richFromPlain(text), ...extra });
const slideXml = async (doc: Y.Doc, number = 1): Promise<string> =>
	strFromU8(
		unzipSync(await exportPptx(readDeck(doc), async () => ({ bytes: new Uint8Array(), mimeType: "image/png" })))[
			`ppt/slides/slide${number}.xml`
		]!,
	);
const names = (doc: Y.Doc): string[] =>
	firstSlide(doc)
		.elements.map((el) => textOf(doc, el.id))
		.filter((text) => /^[a-z]$/.test(text));
const ok = (doc: Y.Doc, ops: Op[]) => {
	const result = applyOps(doc, ops);
	if (!result.ok) throw new Error(result.error);
	return result;
};

describe("two people who wrote one order key", () => {
	const tied = () => {
		const doc = deck();
		const ids = ["a", "b", "c", "d"].map((text, i) => shape(doc, text, i * 150, 600)).sort();
		const els = elsOf(findSlide(contentOf(doc), firstSlide(doc).id));
		["z1", "z5", "z5", "z9"].forEach((order, i) => els.get(ids[i]!)!.set("order", order));
		return { doc, slide: firstSlide(doc).id, ids };
	};
	const order = (doc: Y.Doc, ids: string[]) =>
		firstSlide(doc)
			.elements.map((el) => ids.indexOf(el.id))
			.filter((i) => i !== -1);
	it("can move an element between the two", () => {
		const { doc, slide, ids } = tied();
		restack(contentOf(doc), slide, [ids[3]!], "backward");
		expect(order(doc, ids)).toEqual([0, 1, 3, 2]);
		restack(contentOf(doc), slide, [ids[3]!], "backward");
		expect(order(doc, ids)).toEqual([0, 3, 1, 2]);
		restack(contentOf(doc), slide, [ids[0]!], "forward");
		restack(contentOf(doc), slide, [ids[0]!], "forward");
		expect(order(doc, ids)).toEqual([3, 1, 0, 2]);
	});
	it("can group the two", () => {
		const { doc, slide, ids } = tied();
		groupElements(contentOf(doc), slide, [ids[0]!, ids[2]!]);
		expect(order(doc, ids)).toEqual([1, 0, 2, 3]);
	});
	it("can put a slide or a row right after the first", () => {
		const { doc } = tied();
		const content = contentOf(doc);
		const slides = [1, 2, 3].map(() => addSlide(content, { layout: "blank" })).sort();
		for (const id of slides) findSlide(content, id).set("order", "zz5");
		moveSlides(content, [slides[2]!], slides[0]!);
		expect(
			readDeck(doc)
				.slides.slice(1)
				.map((slide) => slide.id),
		).toEqual([slides[0], slides[2], slides[1]]);
		const table = findElement(content, insertElement(content, slides[0]!, { type: "table", ...tableInit([[[]], [[]]]) })).el;
		const rows = [...table.get("rows").keys()].sort();
		for (const id of rows) table.get("rows").set(id, { order: "m5", h: 1 });
		const made = insertEntry(table.get("rows"), "r_", rows[0], { h: 1 });
		expect((element(doc, readDeck(doc).slides[1]!.elements[0]!.id) as any).rows.map((row: any) => row.id)).toEqual([
			rows[0],
			made,
			rows[1],
		]);
	});
});

describe("what a merge can leave behind", () => {
	it("keeps a text in sight when two people chose different layouts", () => {
		const a = deck();
		const id = addSlide(contentOf(a), { layout: "two" });
		const right = [...elsOf(findSlide(contentOf(a), id))].find(([, el]) => el.get("ph") === "right")![0];
		findElement(contentOf(a), right).el.get("text").insert(0, "keep me");
		const b = fork(a);
		setLayout(contentOf(a), id, "heading");
		setLayout(contentOf(b), id, "content");
		sync(a, b);
		for (const layout of ["title", "blank", "statement"]) {
			findSlide(contentOf(a), id).set("layout", layout);
			const el = element(a, right);
			expect(el.w, layout).toBeGreaterThan(300);
			expect(slidesModule.validate(a)).toEqual([]);
		}
	});
	it("places a text by its placeholder in another layout when this one has no such placeholder", () => {
		const doc = deck();
		const content = contentOf(doc);
		const id = insertElement(content, firstSlide(doc).id, { type: "text", ph: "right", text: richFromPlain("x") });
		const { right } = Object.fromEntries(readDeck(doc).layouts.two!.placeholders.map((ph) => [ph.id, ph]));
		expect(element(doc, id)).toMatchObject({ x: right!.x, y: right!.y, w: right!.w, h: right!.h });
	});
	it("ends a line where it was when the element at its end went away meanwhile", () => {
		const a = deck();
		const target = shape(a, "a", 500, 400);
		const b = fork(a);
		const { created } = ok(a, [
			{ op: "add", slide: firstSlide(a).id, as: "$l", element: { type: "line", from: `${target}.right`, p2: [900, 100] } },
		]);
		deleteElements(contentOf(b), firstSlide(b).id, [target]);
		sync(a, b);
		expect(element(a, created.$l!)).toMatchObject({ p1: [600, 430], p2: [900, 100] });
	});
	it("does not find a comment in a cell whose row or column is gone", () => {
		const a = deck();
		const content = contentOf(a);
		const table = insertElement(content, firstSlide(a).id, {
			type: "table",
			...tableInit([
				[[], []],
				[[], []],
			]),
		});
		const el = findElement(content, table).el;
		const b = fork(a);
		const row = insertEntry(el.get("rows"), "r_", undefined, { h: 1 });
		const col = [...el.get("cols").keys()][0];
		cellText(el, `${row}:${col}`).insert(0, "word");
		const anchor = textAnchor(a, table, 0, 4, `${row}:${col}`);
		deleteEntry(findElement(contentOf(b), table).el, "cols", col);
		sync(a, b);
		expect(slidesModule.resolveAnchor(a, anchor)).toEqual({ state: "detached" });
	});
	it("can be read, checked, drawn, validated and exported, whatever two people delete at once", async () => {
		for (let round = 0; round < 40; round += 1) {
			const a = deck();
			const slide = firstSlide(a).id;
			ok(a, [
				{
					op: "add",
					slide,
					element: {
						type: "table",
						x: 0,
						y: 0,
						w: 300,
						h: 100,
						cells: [
							["a", "b"],
							["c", "d"],
						],
					},
				},
				{
					op: "add",
					slide,
					element: {
						type: "chart",
						x: 0,
						y: 0,
						w: 300,
						h: 100,
						data: {
							categories: ["1", "2"],
							series: [
								{ name: "s", values: [1, 2] },
								{ name: "t", values: [3, 4] },
							],
						},
					},
				},
				{ op: "add", slide, as: "$a", element: { type: "shape", x: 0, y: 0, w: 30, h: 10, text: "x" } },
				{ op: "add", slide, element: { type: "line", from: "$a.top", p2: [5, 5], route: "elbow" } },
			]);
			const b = fork(a);
			for (const [side, doc] of [a, b].entries()) {
				const content = contentOf(doc);
				for (const el of firstSlide(doc).elements) {
					const map = findElement(content, el.id).el;
					for (const kind of el.type === "table" ? (["rows", "cols"] as const) : el.type === "chart" ? (["cats", "series"] as const) : [])
						if ((round >> (kind === "rows" || kind === "cats" ? 0 : 1)) & 1)
							deleteEntry(map, kind, [...map.get(kind).keys()].sort()[side]!);
				}
				if ((round >> 2) & 1) setLayout(content, slide, side ? "two" : "statement");
				if ((round >> 3) & 1)
					groupElements(
						content,
						slide,
						firstSlide(doc)
							.elements.slice(side, side + 3)
							.map((el) => el.id),
					);
				if ((round >> 4) & 1) deleteElements(content, slide, [firstSlide(doc).elements.at(side ? 0 : -2)!.id]);
			}
			sync(a, b);
			expect(validateDeck(a)).toEqual([]);
			const args = { check: true };
			expect(slidesModule.read(a, { maxBytes: 1e6, options: args }).content).not.toMatch(/NaN|undefined|Infinity/);
			expect(slideMarkup(readDeck(a), firstSlide(a), { asset: () => null })).not.toMatch(/NaN|undefined|Infinity/);
			expect(await slideXml(a)).not.toMatch(/NaN|undefined|Infinity/);
		}
	});
	it("is reported by validate, which never throws, even for values no reader can use", () => {
		const doc = deck();
		const content = contentOf(doc);
		const id = shape(doc, "a", 0, 0);
		const { el } = findElement(content, id);
		el.set("color", "nonsense");
		expect(slidesModule.validate(doc).join()).toMatch(/nonsense/);
		el.set("color", "text");
		el.set("font", "comic");
		expect(slidesModule.validate(doc).join()).toMatch(/comic/);
		el.delete("font");
		el.set("pos", null);
		el.set("size", ["x"]);
		expect(slidesModule.validate(doc).length).toBeGreaterThan(0);
	});
});

describe("agent operations", () => {
	const setup = () => {
		const doc = deck();
		const a = shape(doc, "a", 100, 500);
		return { doc, slide: firstSlide(doc).id, a };
	};
	it("refuse a line that ends at a line, a group, or something on another slide", () => {
		const { doc, slide, a } = setup();
		const line = { type: "line", from: `${a}.right`, p2: [5, 5] };
		const { created } = ok(doc, [
			{ op: "add", slide, as: "$l", element: line },
			{ op: "add_slide", as: "$s", layout: "blank", elements: [{ type: "text", as: "$x", x: 0, y: 0, w: 50, h: 50, text: "x" }] },
		]);
		for (const el of [created.$l, created.$x])
			expect(applyOps(doc, [{ op: "add", slide, element: { ...line, to: `${el}.left` } }]), el).toMatchObject({ ok: false });
	});
	it("detach a line where it is", () => {
		const { doc, slide, a } = setup();
		const { created } = ok(doc, [{ op: "add", slide, as: "$l", element: { type: "line", from: `${a}.right`, p2: [500, 500] } }]);
		const id = created.$l!;
		const base = () => readForAgent(doc, { element: id }).match(/rev=(\S+)/)![1];
		setBox(contentOf(doc), a, { x: 200 });
		ok(doc, [{ op: "update", id, base: base(), set: { from: null } }]);
		expect(element(doc, id)).toMatchObject({ from: null, p1: [300, 530] });
		ok(doc, [{ op: "update", id, base: base(), set: { from: `${a}.top` } }]);
		ok(doc, [{ op: "update", id, base: base(), set: { p1: [1, 2] } }]);
		expect(element(doc, id)).toMatchObject({ from: null, p1: [1, 2] });
	});
	it("refuse distances that are not numbers", () => {
		const { doc, a } = setup();
		const base = readForAgent(doc, { element: a }).match(/rev=(\S+)/)![1];
		for (const op of [
			{ op: "arrange", ids: [a], how: "row", gap: "wide", base },
			{ op: "duplicate", ids: [a], dx: "far" },
		])
			expect(applyOps(doc, [op])).toMatchObject({ ok: false, error: expect.stringMatching(/number/) });
	});
	it("read back a cell as they printed it", () => {
		const { doc, slide } = setup();
		const cells = [
			["one\ntwo", "a|b"],
			["literal <br>", "\\"],
		];
		const { created } = ok(doc, [
			{
				op: "add",
				slide,
				as: "$t",
				element: {
					type: "table",
					x: 0,
					y: 0,
					w: 300,
					h: 300,
					cells: [
						["", ""],
						["", ""],
					],
				},
			},
		]);
		const id = created.$t!;
		const el = findElement(contentOf(doc), id).el;
		const table = () => element(doc, id) as any;
		const keys = table().rows.map((row: any) => table().cols.map((col: any) => `${row.id}:${col.id}`));
		cells.forEach((row, r) => row.forEach((text, c) => cellText(el, keys[r][c]).insert(0, text)));
		const read = readForAgent(doc, { element: id });
		const printed = keys.map((row: string[]) => read.match(new RegExp(`  ${row[0]!.split(":")[0]}: (.*)`))![1]!.split(" | "));
		ok(doc, [{ op: "update", id, base: read.match(/rev=(\S+)/)![1], set: { cells: printed } }]);
		expect(keys.map((row: string[]) => row.map((key) => plainText(table().cells[key])))).toEqual(cells);
	});
	it("name the slide when a group is taken apart", () => {
		const { doc, slide, a } = setup();
		const b = shape(doc, "b", 300, 500);
		const { created } = ok(doc, [{ op: "group", ids: [a, b], as: "$g" }]);
		expect(ok(doc, [{ op: "ungroup", id: created.$g }])).toMatchObject({ slides: [slide], elements: expect.arrayContaining([a, b]) });
	});
	it("count an element once that is named twice", () => {
		const { doc, slide, a } = setup();
		const b = shape(doc, "b", 300, 500);
		expect(applyOps(doc, [{ op: "group", ids: [a, a] }])).toMatchObject({ ok: false });
		arrange(contentOf(doc), slide, [a, a, b], "row", 10);
		expect([element(doc, a).x, element(doc, b).x]).toEqual([100, 210]);
	});
});

describe("check", () => {
	const kinds = (elements: object[]) => {
		const doc = deck();
		return ok(doc, [{ op: "add_slide", as: "$s", layout: "blank", elements } as Op]).findings.map((entry) => entry.kind);
	};
	const card = { type: "shape", x: 100, y: 100, w: 400, h: 300, text: "Card", vAlign: "bottom" };
	it("accepts a badge in an empty corner of a card, and finds one on its words", () => {
		const badge = { type: "shape", shape: "ellipse", x: 110, y: 110, w: 40, h: 40, fill: "accent", inset: 0, text: "1" };
		expect(kinds([card, badge])).toEqual([]);
		expect(kinds([card, { ...badge, x: 280, y: 355 }])).toEqual(["overlap"]);
	});
	it("does not see a shape that shows nothing", () => {
		const text = { type: "text", x: 120, y: 120, w: 200, h: 50, text: "Words" };
		expect(kinds([text, { type: "shape", x: 100, y: 100, w: 400, h: 200, fill: "none" }])).toEqual([]);
		expect(kinds([text, { type: "shape", x: 100, y: 100, w: 400, h: 200, opacity: 0 }])).toEqual([]);
	});
	it("knows where turned words are", () => {
		// A tall narrow box, turned: the words at its top end up at the right side of the slide's middle.
		const turned = { type: "text", x: 400, y: 100, w: 100, h: 500, rot: 90, text: "Turned" };
		const at = (x: number) => ({ type: "text", x, y: 330, w: 60, h: 40, inset: 0, text: "Here" });
		expect(kinds([turned, at(640)])).toEqual(["overlap"]);
		expect(kinds([turned, at(410)])).toEqual([]);
	});
	it("finds unreadable words in tables and charts", () => {
		const table = { type: "table", x: 100, y: 100, w: 400, h: 200, cells: [["a"], ["b"]] };
		expect(kinds([{ ...table, color: "bg" }])).toEqual(["contrast"]);
		expect(kinds([{ ...table, size: 7 }])).toEqual(["small-text"]);
		const data = { categories: ["a"], series: [{ name: "s", values: [1] }] };
		expect(kinds([{ type: "chart", x: 100, y: 100, w: 400, h: 200, size: 7, data }])).toEqual(["small-text"]);
	});
	it("finds a chart whose values belong to a series that is gone, and a pie of zeros", () => {
		const doc = deck();
		const slide = addSlide(contentOf(doc), { layout: "blank" });
		insertElement(contentOf(doc), slide, {
			type: "chart",
			pos: [0, 0],
			size: [300, 200],
			cats: { k_1: { order: "a", label: "x" } },
			series: { d_1: { order: "a", name: "s" } },
			vals: { "d_gone:k_1": 5 },
		} as never);
		expect(
			ok(doc, [{ op: "update_slide", slide, base: readForAgent(doc, { slides: [slide] }).match(/^slide .* rev=(\S+)/m)![1], notes: "x" }])
				.findings,
		).toMatchObject([{ kind: "chart" }]);
		expect(
			kinds([
				{ type: "chart", chart: "pie", x: 0, y: 0, w: 300, h: 200, data: { categories: ["a"], series: [{ name: "s", values: [0] }] } },
			]),
		).toEqual(["chart"]);
	});
});

describe("PowerPoint geometry and looks", () => {
	it("draws an elbow where the slide has it, whatever the direction", async () => {
		const doc = deck();
		const lines: LineElement[] = [];
		for (const [dx, dy] of [
			[200, 120],
			[-200, 120],
			[200, -120],
			[-200, -120],
			[120, 200],
			[-120, 200],
			[120, -200],
			[-120, -200],
			[200, 0],
			[0, 200],
			[0, -200],
			[-200, 0],
		] as const)
			for (const from of ["left", "right", "top", "bottom", null])
				for (const to of ["left", "right", "top", "bottom", null]) {
					const slide = addSlide(contentOf(doc), { layout: "blank" });
					const at = (side: string | null, x: number, y: number) => {
						if (side === null) return {};
						const [w, h] = side === "left" ? [0, 5] : side === "right" ? [10, 5] : side === "top" ? [5, 0] : [5, 10];
						const el = insertElement(contentOf(doc), slide, { type: "shape", pos: [x - w!, y - h!], size: [10, 10] });
						return { el, side };
					};
					const a = at(from, 600, 350);
					const b = at(to, 600 + dx, 350 + dy);
					insertElement(contentOf(doc), slide, {
						type: "line",
						route: "elbow",
						p1: [600, 350],
						p2: [600 + dx, 350 + dy],
						from: "el" in a ? a : undefined,
						to: "el" in b ? b : undefined,
					});
					lines.push(readDeck(doc).slides.at(-1)!.elements.at(-1) as LineElement);
				}
		const files = unzipSync(await exportPptx(readDeck(doc), async () => ({ bytes: new Uint8Array(), mimeType: "" })));
		const corners = (points: number[][]) =>
			points
				.map(([x, y]) => `${Math.round(x!)},${Math.round(y!)}`)
				.filter((point, i, list) => point !== list[i - 1])
				// A corner on a straight stretch is none.
				.filter(
					(point, i, list) =>
						i === 0 ||
						i === list.length - 1 ||
						!(["0", "1"] as const).some((k) =>
							[list[i - 1], point, list[i + 1]].every((p) => p!.split(",")[Number(k)] === point.split(",")[Number(k)]),
						),
				);
		lines.forEach((line, i) => {
			const xml = strFromU8(files[`ppt/slides/slide${i + 2}.xml`]!).match(/<p:cxnSp>.*<\/p:cxnSp>/)![0];
			const number = (pattern: RegExp) => Number(xml.match(pattern)?.[1] ?? 0) / 9525;
			const [x, y, w, h] = [
				number(/<a:off x="(-?\d+)"/),
				number(/<a:off x="-?\d+" y="(-?\d+)"/),
				number(/<a:ext cx="(\d+)"/),
				number(/<a:ext cx="\d+" cy="(\d+)"/),
			];
			const rot = (Number(xml.match(/ rot="(\d+)"/)?.[1] ?? 0) / 60_000 / 180) * Math.PI;
			// The path each preset has in ISO 29500, presetShapeDefinitions.xml, in a box of w x h.
			const path = {
				line: [
					[0, 0],
					[w, h],
				],
				bentConnector2: [
					[0, 0],
					[w, 0],
					[w, h],
				],
				bentConnector3: [
					[0, 0],
					[w / 2, 0],
					[w / 2, h],
					[w, h],
				],
			}[xml.match(/prst="(\w+)"/)![1]!]!;
			const drawn = path.map(([px, py]) => {
				const dx = (px! - w / 2) * (xml.includes('flipH="1"') ? -1 : 1);
				const dy = (py! - h / 2) * (xml.includes('flipV="1"') ? -1 : 1);
				return [x + w / 2 + dx * Math.cos(rot) - dy * Math.sin(rot), y + h / 2 + dx * Math.sin(rot) + dy * Math.cos(rot)];
			});
			expect(corners(drawn), `${line.p1} ${line.from?.side} ${line.p2} ${line.to?.side}`).toEqual(corners(linePoints(line)));
		});
	});
	it("sets the line spacing by the height of the font PowerPoint gets", async () => {
		// Heights in 1/1000 em from the hhea tables of the fonts: Arial 905+212+33, Georgia 917+219, Courier New 833+300.
		for (const [font, name, height] of [
			["body", "arial", 1150],
			["body", "georgia", 1136],
			["mono", "arial", 1133],
		] as const) {
			const doc = deck();
			contentOf(doc).get("theme").set("font.body", name);
			const el = shape(doc, "a", 100, 500, { font, lineHeight: 1.5 });
			expect(element(doc, el)).toMatchObject({ style: { lineHeight: 1.5 } });
			expect(await slideXml(doc)).toContain(`<a:spcPct val="${Math.round((1500 * 100_000) / height)}"/>`);
		}
	});
	it("keeps the opacity of words, outlines, lines and tables", async () => {
		const doc = deck();
		ok(doc, [
			{
				op: "add_slide",
				layout: "blank",
				elements: [
					{ type: "shape", x: 10, y: 10, w: 100, h: 50, text: "x", stroke: "line", opacity: 0.4 },
					{ type: "line", p1: [10, 100], p2: [50, 200], opacity: 0.4 },
					{ type: "table", x: 200, y: 10, w: 100, h: 50, cells: [["a"]], opacity: 0.4 },
				],
			},
		]);
		const xml = await slideXml(doc, 2);
		const colours = [...xml.matchAll(/<a:schemeClr val="\w+"(\/>|>.*?<\/a:schemeClr>)/g)].map((match) => match[0]);
		expect(colours.length).toBeGreaterThan(8);
		for (const colour of colours) expect(colour).toContain('<a:alpha val="40000"/>');
	});
	it("keeps the opacity of a chart", async () => {
		const doc = deck();
		const data = { categories: ["a"], series: [{ name: "s", values: [1] }] };
		ok(doc, [
			{ op: "add", slide: firstSlide(doc).id, element: { type: "chart", x: 0, y: 0, w: 300, h: 200, labels: true, opacity: 0.4, data } },
		]);
		const files = unzipSync(await exportPptx(readDeck(doc), async () => ({ bytes: new Uint8Array(), mimeType: "" })));
		const xml = strFromU8(files["ppt/charts/chart1.xml"]!);
		expect(xml).not.toMatch(/<a:s(chemeClr|rgbClr) val="\w+"\/>/);
	});
	it("keeps the stack as it is when something lies between the members of a group", async () => {
		const doc = deck();
		const [a, b] = ["a", "b"].map((text, i) => shape(doc, text, i * 50, 500)) as [string, string];
		const other = shape(doc, "c", 20, 510);
		groupElements(contentOf(doc), firstSlide(doc).id, [a, b]);
		expect(await slideXml(doc)).toContain("<p:grpSp>");
		restack(contentOf(doc), firstSlide(doc).id, [b], "front");
		expect(names(doc)).toEqual(["a", "c", "b"]);
		expect(element(doc, other).parent).toBeNull();
		const drawn = [...(await slideXml(doc)).matchAll(/<a:t>([abc])<\/a:t>/g)].map((match) => match[1]);
		expect(drawn).toEqual(["a", "c", "b"]);
	});
});

describe("text that is not bold inside of bold text", () => {
	it("is kept in the document, drawn, and written for agents", () => {
		const doc = new Y.Doc();
		const text = doc.getText("t");
		text.applyDelta([{ insert: "What Pika does\n" }]);
		formatRuns(text, 0, 4, { bold: false, italic: false });
		const rich = readRich(text);
		expect(rich[0]!.runs[0]).toEqual({ text: "What", attrs: { bold: false, italic: false } });
		expect(fromMarkup(richToMarkup(rich))).toEqual(rich);
		expect(richToMarkup(rich)).toContain("regular");
		formatRuns(text, 0, 4, { bold: null, italic: null });
		expect(readRich(text)[0]!.runs).toEqual([{ text: "What Pika does", attrs: {} }]);
	});
});
