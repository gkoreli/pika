import { describe, expect, it } from "vitest";
import {
	addSlide,
	caretAt,
	checkDeck,
	contentOf,
	fromMarkup,
	initDeck,
	layoutElementText,
	layoutText,
	offsetAt,
	type Op,
	plainText,
	readDeck,
	richFromPlain,
	selectionRects,
	setTheme,
	SHAPES,
	type ShapeKind,
	slideMarkup,
	type TextElement,
	textInsets,
	themeById,
	THEMES,
	type TextStyle,
	contrast,
} from "../src/index.ts";
import * as Y from "yjs";
import { applyOps, deck, firstSlide } from "./helpers.ts";

const style: TextStyle = {
	font: "body",
	size: 18,
	color: "text",
	bold: false,
	italic: false,
	align: "left",
	vAlign: "top",
	lineHeight: 1.3,
	gap: 0,
	list: null,
	inset: 0,
};
const theme = themeById("graphite");
const lay = (source: string, w = 200, h = 400, extra: Partial<TextStyle> = {}) =>
	layoutText(fromMarkup(source), { w, h }, { ...style, ...extra }, theme);
const lines = (source: string, w: number): string[] => {
	const text = plainText(fromMarkup(source));
	return lay(source, w).lines.map((line) => text.slice(line.start, line.end));
};
const findings = (ops: Op[]) => {
	const doc = deck();
	const result = applyOps(doc, [{ op: "add_slide", as: "$s", layout: "blank" }, ...ops]);
	if (!result.ok) throw new Error(result.error);
	return result.findings.map((entry) => entry.kind);
};

describe("text layout", () => {
	it("breaks at spaces, between CJK characters, and inside a word only when it must", () => {
		expect(lines("hello wonderful world", 120)).toEqual(["hello ", "wonderful ", "world"]);
		expect(lines("云端文档协作编辑", 24 * 5 + 1)).toEqual(["云端文档协", "作编辑"]);
		expect(lines("abcdefghijklmnopqrstuvwxyz", 100).length).toBeGreaterThan(1);
	});
	it("never starts a line with closing punctuation or ends one with an opening bracket", () => {
		expect(lines("云端文档协，作编", 24 * 5 + 1)).toEqual(["云端文档", "协，作编"]);
		expect(lines("云端文档（协作）", 24 * 5 + 1)).toEqual(["云端文档", "（协作）"]);
	});
	it("covers every offset exactly once", () => {
		const source = "Mixed 中文 and **bold** text 😀 family 👨‍👩‍👧 end\n- list one\n\nlast";
		const text = plainText(fromMarkup(source));
		const layout = lay(source, 130);
		let at = 0;
		for (const line of layout.lines) {
			expect(line.start).toBe(text[at] === "\n" && line.start === at + 1 ? at + 1 : at);
			expect(line.carets).toHaveLength(line.end - line.start + 1);
			at = line.end;
		}
		expect(at).toBe(text.length);
	});
	it("finds the offset of every caret it draws", () => {
		const source = "Hello 中文 world, this wraps\nsecond line";
		const layout = lay(source, 140);
		for (let i = 0; i <= plainText(fromMarkup(source)).length; i += 1) {
			const caret = caretAt(layout, i);
			expect(offsetAt(layout, caret.x, caret.y + caret.h / 2)).toBe(i);
		}
	});
	it("selects across lines", () => {
		const layout = lay("hello wonderful world", 120);
		expect(selectionRects(layout, 2, 18)).toHaveLength(3);
		expect(selectionRects(layout, 2, 6)).toHaveLength(1);
	});
	it("aligns, numbers lists, and reports what does not fit", () => {
		expect(lay("ab", 200, 100, { align: "right" }).lines[0]!.x).toBeGreaterThan(150);
		expect(lay("1. a\n1. b\n  1. c\n1. d", 300).lines.map((line) => line.marker!.text)).toEqual(["1.", "2.", "1.", "3."]);
		const tall = lay("a\nb\nc\nd", 200, 40, { vAlign: "middle" });
		expect(tall.overflowY).toBeGreaterThan(50);
		expect(tall.top).toBe(0);
	});
});

describe("check", () => {
	const text = (extra: object) => ({
		op: "add",
		slide: "$s",
		element: { type: "text", x: 100, y: 100, w: 300, h: 60, text: "Some words", ...extra },
	});
	it("finds nothing on a good slide", () => expect(findings([text({})])).toEqual([]));
	it("finds overflow", () => expect(findings([text({ text: "word ".repeat(40) })])).toEqual(["overflow"]));
	it("measures overflow in the font of the text", () => {
		// Thirteen narrow letters and two spaces at 24 units: 216 wide in Courier New, 83 in Arial.
		const words = { text: "iiiii iiiii iii", w: 200, h: 30, inset: 0, lineHeight: 1.2 };
		expect(findings([text({ ...words, font: "mono" })])).toEqual(["overflow"]);
		expect(findings([text(words)])).toEqual([]);
	});
	it("finds elements off the slide", () => expect(findings([text({ x: 1240 })])).toEqual(["off-slide"]));
	it("finds text on text", () => expect(findings([text({}), text({ x: 120, y: 110 })])).toEqual(["overlap"]));
	it("accepts text on a card", () =>
		expect(findings([{ op: "add", slide: "$s", element: { type: "shape", x: 50, y: 50, w: 500, h: 200 } }, text({})])).toEqual([]));
	it("finds poor contrast against the card behind", () => {
		expect(
			findings([{ op: "add", slide: "$s", element: { type: "shape", x: 50, y: 50, w: 500, h: 200, fill: "text" } }, text({})]),
		).toEqual(["contrast"]);
	});
	it("finds tiny text and a table that is too low", () => {
		expect(findings([text({ size: 8 })])).toEqual(["small-text"]);
		expect(
			findings([{ op: "add", slide: "$s", element: { type: "table", x: 10, y: 10, w: 300, h: 40, cells: [["a"], ["b"], ["c"]] } }]),
		).toEqual(["overflow"]);
	});
	it("gives every theme readable text on its background and surface", () => {
		for (const entry of THEMES)
			for (const bg of ["bg", "surface"] as const) {
				for (const ink of ["text", "muted"] as const)
					expect(contrast(entry.colors[ink], entry.colors[bg]), `${entry.id} ${ink} on ${bg}`).toBeGreaterThan(4.5);
			}
		for (const entry of THEMES)
			for (const fill of ["accent", "accent2", "accent3", "accent4", "accent5"] as const)
				expect(contrast(entry.colors.onAccent, entry.colors[fill]), `${entry.id} ${fill}`).toBeGreaterThan(4.5);
	});
});

describe("render", () => {
	it("gives text the rectangle that each preset has in PowerPoint", () => {
		// Worked out by hand from the guides in presetShapeDefinitions.xml (ECMA-376 Part 1, DrawingML), with the default
		// adjust values: left, top, right, bottom in a box that is wide (240 x 100), square (120 x 120), and tall (100 x 240).
		const e = 0.146_447;
		const hand: Record<ShapeKind, [number, number, number, number][]> = {
			rect: [
				[0, 0, 0, 0],
				[0, 0, 0, 0],
				[0, 0, 0, 0],
			],
			// 0.29289 of the radius, which is 20 here.
			roundRect: [
				[5.858, 5.858, 5.858, 5.858],
				[5.858, 5.858, 5.858, 5.858],
				[5.858, 5.858, 5.858, 5.858],
			],
			ellipse: [
				[240 * e, 100 * e, 240 * e, 100 * e],
				[120 * e, 120 * e, 120 * e, 120 * e],
				[100 * e, 240 * e, 100 * e, 240 * e],
			],
			triangle: [
				[60, 50, 60, 0],
				[30, 60, 30, 0],
				[25, 120, 25, 0],
			],
			diamond: [
				[60, 25, 60, 25],
				[30, 30, 30, 30],
				[25, 60, 25, 60],
			],
			// (1 + 5 x 25000 / maxAdj) / 12 with maxAdj = 100000 x width / short side: 0.126736, 0.1875, 0.1875.
			parallelogram: [
				[30.417, 12.674, 30.417, 12.674],
				[22.5, 22.5, 22.5, 22.5],
				[18.75, 45, 18.75, 45],
			],
			// (2 + 2 x short side / width) / 24: 0.118056, 0.166667, 0.166667.
			hexagon: [
				[28.333, 11.806, 28.333, 11.806],
				[20, 20, 20, 20],
				[16.667, 40, 16.667, 40],
			],
			// Between the points, or all of the box when nothing is left between them.
			chevron: [
				[50, 0, 50, 0],
				[0, 0, 0, 0],
				[0, 0, 0, 0],
			],
			rightArrow: [
				[0, 25, 25, 25],
				[0, 30, 30, 30],
				[0, 60, 25, 60],
			],
		};
		for (const shape of SHAPES)
			for (const [i, [w, h]] of (
				[
					[240, 100],
					[120, 120],
					[100, 240],
				] as const
			).entries())
				textInsets(shape, w, h, 20).forEach((value, side) =>
					expect(value, `${shape} ${w} x ${h}, side ${side}`).toBeCloseTo(hand[shape][i]![side]!, 2),
				);
	});
	it("breaks words in a narrow shape where PowerPoint does, and reports it", () => {
		// Seen in PowerPoint 16 for Mac: "parallelogra m" and "ch ev ro n" in shapes of 190 x 150.
		const seen = {
			parallelogram: ["parallelogra", "m"],
			chevron: ["ch", "ev", "ro", "n"],
			hexagon: ["hexagon"],
			rightArrow: ["rightArrow"],
		};
		for (const [shape, words] of Object.entries(seen)) {
			const doc = deck();
			const element = { type: "shape", shape, x: 100, y: 400, w: 190, h: 150, size: 14, text: shape };
			const result = applyOps(doc, [{ op: "add_slide", layout: "blank", elements: [element] }]);
			const el = readDeck(doc).slides[1]!.elements[0] as TextElement;
			expect(layoutElementText(el, theme).lines.map((line) => shape.slice(line.start, line.end))).toEqual(words);
			expect(result.ok && result.findings.map((entry) => entry.kind)).toEqual(words.length > 1 ? ["overflow"] : []);
		}
	});
	it("escapes text and draws every kind of element", () => {
		const doc = deck('a < b & "c" \u0001');
		const slide = firstSlide(doc).id;
		const chart = (kind: string, categories = ["1", "2", "3"]) => ({
			op: "add",
			slide,
			element: {
				type: "chart",
				chart: kind,
				labels: true,
				x: 0,
				y: 0,
				w: 300,
				h: 200,
				data: {
					categories,
					series: [
						{ name: "s", values: [3, null, -1] },
						{ name: "t", values: [1, 2, 3] },
					],
				},
			},
		});
		const result = applyOps(doc, [
			...["bar", "line", "area", "pie", "scatter"].map((kind) => chart(kind)),
			{ op: "add", slide, element: { type: "table", x: 0, y: 0, w: 300, h: 200, cells: [["x"]] } },
			{ op: "add", slide, element: { type: "line", p1: [0, 0], p2: [100, 100], route: "elbow", startArrow: true, endArrow: true } },
		]);
		expect(result.ok).toBe(true);
		for (const id of THEMES.map((entry) => entry.id)) {
			setTheme(contentOf(doc), themeById(id));
			const markup = slideMarkup(readDeck(doc), firstSlide(doc), { asset: () => null });
			expect(markup).toContain("a &lt; b &amp; ");
			expect(markup).not.toMatch(/NaN|undefined|Infinity|\u0001/);
		}
	});
	it("draws an empty chart, and one with a single value", () => {
		const doc = deck();
		const slide = firstSlide(doc).id;
		for (const kind of ["bar", "line", "area", "pie", "scatter"])
			for (const values of [[], [0], [5]]) {
				const result = applyOps(doc, [
					{
						op: "add",
						slide,
						element: {
							type: "chart",
							chart: kind,
							x: 0,
							y: 0,
							w: 300,
							h: 200,
							data: { categories: values.map(() => "1"), series: [{ name: "s", values }] },
						},
					},
				]);
				expect(result.ok).toBe(true);
			}
		expect(slideMarkup(readDeck(doc), firstSlide(doc), { asset: () => null })).not.toMatch(/NaN|undefined|Infinity/);
	});
	it("keeps the numbers of an axis inside of the chart", () => {
		for (const extra of [{ chart: "bar", horizontal: true }, { chart: "scatter" }]) {
			const doc = deck();
			const data = { categories: ["0", "190000"], series: [{ name: "s", values: [0, 190_000] }] };
			const element = { type: "chart", x: 0, y: 0, w: 1120, h: 470, size: 15, data, ...extra };
			applyOps(doc, [{ op: "add", slide: firstSlide(doc).id, element }]);
			const markup = slideMarkup(readDeck(doc), firstSlide(doc), { asset: () => null });
			const [, x, size] = [...markup.matchAll(/<text x="([\d.]+)"[^>]*font-size="([\d.]+)"[^>]*>200k</g)].at(-1)!;
			expect(
				Number(x) + layoutText(fromMarkup("200k"), { w: 500, h: 50 }, { ...style, size: Number(size) * 0.75 }, theme).width,
			).toBeLessThanOrEqual(1120.1);
		}
	});
	it("makes a 4:3 deck whose layouts fit", () => {
		const doc = new Y.Doc();
		initDeck(doc, { aspect: "4:3", title: "T" });
		const { size, layouts } = readDeck(doc);
		for (const layout of Object.values(layouts)) for (const ph of layout.placeholders) expect(ph.x + ph.w).toBeLessThanOrEqual(size.w);
		expect(checkDeck(readDeck(doc)).map((entry) => entry.kind)).toEqual(["empty"]);
	});
});

describe("title and section slides", () => {
	it("have room for two lines in every box, in every theme", () => {
		for (const theme of THEMES)
			for (const layout of ["title", "section"]) {
				const doc = deck();
				setTheme(contentOf(doc), theme);
				const id = addSlide(contentOf(doc), { layout });
				const now = readDeck(doc);
				const boxes = now.slides.find((slide) => slide.id === id)!.elements.filter((el): el is TextElement => el.type === "text");
				expect(boxes).toHaveLength(2);
				for (const el of boxes) {
					const laid = layoutElementText({ ...el, text: richFromPlain("Beta sentence here.\nGamma sentence here.") }, now.theme);
					expect(laid.lines).toHaveLength(2);
					expect(laid.overflowY, `${theme.id} ${layout} ${el.ph}`).toBe(0);
				}
			}
	});
});
