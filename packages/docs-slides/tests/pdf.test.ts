import { readFileSync } from "node:fs";
import { gunzipSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { type Deck, type Op, readDeck, svg, type SvgNode } from "../src/index.ts";
import { MissingGlyphs, type PdfOptions, type Picture, writePdf } from "@pika/docs-canvas/pdf";
import { readFont, subsetFont } from "../../docs-canvas/src/pdf/font.ts";
import { slidePictures } from "../src/pdf/deck.ts";
import { pikaDeck } from "../src/sample.ts";
import { applyOps, deck } from "./helpers.ts";

const file = (url: string): Uint8Array => new Uint8Array(readFileSync(new URL(url, import.meta.url)));
const files = new Map<string, Uint8Array>();
const once = (name: string, read: () => Uint8Array) => async (): Promise<Uint8Array> => {
	if (!files.has(name)) files.set(name, read());
	return files.get(name)!;
};
const latinFont = (part: string, weight: number, style: string) =>
	once(`${part}-${weight}-${style}`, () => file(`../node_modules/@fontsource/arimo/files/arimo-${part}-${weight}-${style}.woff`));
const han = (name: string) =>
	once(name, () => new Uint8Array(gunzipSync(file(`../../../apps/web/src/documents/modes/typst/engine/fonts/NotoSerifSC${name}.ttf.gz`))));
const signs = once("signs", () => file("../../../apps/web/src/documents/modes/typst/engine/fonts/DejaVuSansMono.ttf"));
/** Arimo stands in for all three families, as the letters go where the layout puts them. */
const options: PdfOptions = {
	fonts: (_family, key) => {
		const [weight, style] = [key.startsWith("bold") ? 700 : 400, /italic/i.test(key) ? "italic" : "normal"];
		return [
			latinFont("latin", weight, style),
			latinFont("greek", weight, style),
			signs,
			han(weight === 700 ? "-Bold" : "-Regular"),
			han("Rare-Regular"),
		];
	},
	loadImage: async () => ({ w: 2, h: 1, rgba: new Uint8Array([255, 0, 0, 128, 0, 0, 255, 255]) }),
};

const latin = (bytes: Uint8Array): string => Buffer.from(bytes).toString("latin1");
const streams = (bytes: Uint8Array): string[] =>
	[...latin(bytes).matchAll(/<<\/Length (\d+)\/Filter\/FlateDecode[^\n]*\nstream\n/g)].map((match) => {
		const start = match.index + match[0].length;
		return inflateSync(Buffer.from(bytes.subarray(start, start + Number(match[1])))).toString("latin1");
	});
const count = (text: string, what: RegExp): number => text.match(what)?.length ?? 0;
const names = (bytes: Uint8Array): string[] =>
	[...latin(bytes).matchAll(/\/Subtype\/Type0\/BaseFont\/([^/]+)/g)].map((match) => match[1]!).sort();
/** All characters that the maps from glyphs back to text know. */
const words = (bytes: Uint8Array): string =>
	streams(bytes)
		.filter((stream) => stream.includes("beginbfchar"))
		.flatMap((stream) => [...stream.replace("<0000><ffff>", "").matchAll(/^<[\da-f]{4}><([\da-f]+)>$/gm)])
		.map((match) => String.fromCharCode(...match[1]!.match(/.{4}/g)!.map((unit) => Number.parseInt(unit, 16))))
		.join("");

const page = (...elements: Record<string, unknown>[]): Op => ({ op: "add_slide", layout: "blank", elements }) as Op;
const box = (text: string, more: Record<string, unknown> = {}) => ({
	type: "text",
	x: 100,
	y: 100,
	w: 600,
	h: 100,
	inset: 0,
	text,
	...more,
});
function made(...ops: Op[]): Deck {
	const doc = deck();
	const result = applyOps(doc, ops);
	if (!result.ok) throw new Error(result.error);
	const read = readDeck(doc);
	return { ...read, slides: read.slides.slice(1) };
}
const pdfOf = (of: Deck): Promise<Uint8Array> => writePdf(slidePictures(of), options);
const drawn = (...nodes: SvgNode[]): Promise<Uint8Array> => {
	const picture: Picture = { size: { w: 100, h: 50 }, node: () => svg("svg", {}, ...nodes) };
	return writePdf([picture], options);
};

describe("a deck as PDF", () => {
	it("has a page of the slide's own size for every slide, and writes the same file again", async () => {
		const sample = made(...(pikaDeck("a") as Op[]));
		const bytes = await pdfOf(sample);
		const text = latin(bytes);
		expect(sample.slides).toHaveLength(10);
		expect(count(text, /\/Type\/Page\//g)).toBe(10);
		expect(text).toContain("/Count 10>>");
		expect(count(text, /\/MediaBox\[0 0 960 540\]/g)).toBe(10);
		expect(text).not.toContain("/Rotate");
		const table = Number(/startxref\n(\d+)/.exec(text)![1]);
		expect(text.startsWith("xref\n", table)).toBe(true);
		const offsets = [...text.slice(table).matchAll(/^(\d{10}) 00000 n/gm)].map((match) => Number(match[1]));
		expect(text.slice(table)).toContain(`/Size ${offsets.length + 1}/`);
		offsets.forEach((at, i) => {
			expect(text.startsWith(`${i + 1} 0 obj`, at)).toBe(true);
		});
		// Every object that is spoken of exists.
		for (const match of text.matchAll(/ (\d+) 0 R/g)) expect(Number(match[1])).toBeLessThanOrEqual(offsets.length);
		expect(await pdfOf(sample)).toEqual(bytes);
	});

	it("takes the size from the deck", async () => {
		const wide = made(page(box("a")));
		expect(latin(await pdfOf({ ...wide, size: { w: 960, h: 720 } }))).toContain("/MediaBox[0 0 720 540]");
		await expect(pdfOf({ ...wide, slides: [] })).rejects.toThrow(/at least one page/);
	});

	it("shares fonts and images between pages", async () => {
		const image = { type: "image", asset: "a", x: 0, y: 0, w: 100, h: 100 };
		const bytes = await pdfOf(made(page(box("One"), image), page(box("Two"), image), page(box("Three"))));
		expect(names(bytes)).toEqual([expect.stringMatching(/^[A-Z]{6}\+Arimo-Regular$/)]);
		expect(count(latin(bytes), /\/Subtype\/Image\/Width 2/g)).toBe(2);
		expect(count(latin(bytes), /\/SMask/g)).toBe(1);
		expect([...words(bytes)].sort().join("")).toBe("OTehnorw");
	});

	it("writes Chinese in regular and bold, and loads the rare characters only for one of them", async () => {
		const bytes = await pdfOf(made(page(box("交接 Friday **周二**"))));
		expect(
			names(bytes)
				.map((name) => name.slice(7))
				.sort(),
		).toEqual(["Arimo-Regular", "NotoSerifSC-Bold", "NotoSerifSC-Regular"]);
		for (const char of "交接周二Friday") expect(words(bytes)).toContain(char);
		expect(files.has("Rare-Regular")).toBe(false);
		// Two whole fonts have 8 MB.
		expect(bytes.length).toBeLessThan(60_000);
		const rare = await pdfOf(made(page(box("**㐀 二**"))));
		expect(names(rare).map((name) => name.slice(7))).toEqual(expect.arrayContaining(["NotoSerifSC-Bold", "NotoSerifSCRare-Regular"]));
		expect(rare.length).toBeLessThan(120_000);
		// It has no bold, so its lines are drawn thicker.
		expect(streams(rare).some((stream) => /^2 Tr /m.test(stream))).toBe(true);
	}, 30_000);

	it("names the slides whose characters no font has, and stops", async () => {
		const failed = pdfOf(
			made(page(box("fine")), page(box("a 🎉 b 👩‍👩‍👧")), page({ type: "table", x: 0, y: 0, w: 400, h: 90, cells: [["ก"]] })),
		);
		const error = await failed.then(
			() => null,
			(reason: unknown) => reason,
		);
		expect(error).toBeInstanceOf(MissingGlyphs);
		expect((error as MissingGlyphs).pages).toEqual([
			{ page: 2, chars: ["🎉", "👩‍👩‍👧"].sort() },
			{ page: 3, chars: ["ก"] },
		]);
	}, 30_000);

	it("leaves nothing out unseen, except for characters without a shape", async () => {
		await expect(pdfOf(made(page(box("a\ue000"))))).rejects.toThrow(/page 1/);
		const bytes = await pdfOf(made(page(box("a\u00adb\u200bc\u00a0d"))));
		expect([...words(bytes)].sort().join("")).toBe(" abcd");
	}, 30_000);

	it("takes small numbers and ticks from the font of signs, but refuses scripts that it could only write wrongly", async () => {
		expect(words(await pdfOf(made(page(box("H₂O ✓")))))).toContain("₂");
		await expect(pdfOf(made(page(box("مرحبا"))))).rejects.toThrow(/م.*page 1/);
	}, 30_000);

	it("makes links that can be clicked, where the words stand", async () => {
		const at = async (more: Record<string, unknown>, text = "[Pika](https://pika.dev/a?q=ü)") => {
			const found = latin(await pdfOf(made(page(box(text, more)))));
			const [, rect, uri] = /\/Subtype\/Link\/Rect\[([^\]]+)\].*?\/URI<([\da-f]+)>/.exec(found)!;
			return { rect: rect!.split(" ").map(Number), uri: Buffer.from(uri!, "hex").toString() };
		};
		const { rect, uri } = await at({});
		expect(uri).toBe("https://pika.dev/a?q=%C3%BC");
		const [l, b, r, t] = rect as [number, number, number, number];
		expect(l).toBeCloseTo(75, 1);
		expect(r).toBeGreaterThan(l + 20);
		expect(r).toBeLessThan(l + 60);
		expect(t).toBeLessThanOrEqual(540 - 75 + 1);
		expect(b).toBeGreaterThan(540 - 75 - 40);
		// Turned by a right angle the box stands on its end.
		const turned = (await at({ rot: 90 })).rect as [number, number, number, number];
		expect(turned[3] - turned[1]).toBeCloseTo(r - l, 1);
		expect(turned[2] - turned[0]).toBeCloseTo(t - b, 1);
	});

	it("keeps transparency and the round frame of an image", async () => {
		const bytes = await pdfOf(made(page({ type: "image", asset: "a", x: 0, y: 0, w: 200, h: 100, radius: 20, opacity: 0.5 })));
		expect(latin(bytes)).toContain("/ca 0.5/CA 0.5");
		expect(latin(bytes)).toContain("/SMask");
		const form = streams(bytes).find((stream) => stream.includes("W n"))!;
		expect(form).toMatch(/20 0 m\n180 0 l\n[\d. ]+ 200 20 c[\s\S]*h\nW n\n200 0 0 -100 0 100 cm\n\/I0 Do/);
	});

	it("has neither notes nor the prompts of empty placeholders", async () => {
		const doc = deck();
		applyOps(doc, [{ op: "add_slide", layout: "title", content: { title: "x" }, notes: "Q" } as Op]);
		const read = readDeck(doc);
		const bytes = await pdfOf({ ...read, slides: read.slides.slice(1) });
		expect(words(bytes)).toBe("x");
	});

	it("draws every kind of element", async () => {
		const at = (i: number) => ({ x: 20 + (i % 6) * 200, y: Math.floor(i / 6) * 160, w: 180, h: 140 });
		const shapes = ["rect", "roundRect", "ellipse", "triangle", "diamond", "parallelogram", "hexagon", "chevron", "rightArrow"];
		const data = {
			categories: ["1", "2", "3"],
			series: [
				{ name: "a", values: [1, 0, 3] },
				{ name: "b", values: [2, 1, 4] },
			],
		};
		const all = made(
			page(
				...shapes.map((shape, i) => ({
					type: "shape",
					shape,
					...at(i),
					rot: i * 7,
					stroke: "accent",
					dash: "dash",
					text: "*a* **b** <u>c</u>",
					opacity: 0.7,
				})),
				...["bar", "line", "area", "pie", "scatter"].map((chart, i) => ({ type: "chart", chart, ...at(9 + i), labels: true, data })),
				{ type: "line", route: "elbow", p1: [900, 400], p2: [1200, 600], startArrow: true, endArrow: true, dash: "dot" },
				{ type: "table", ...at(14), cells: [["a", "b"]] },
				{ type: "image", asset: "a", ...at(15), fit: "contain", radius: 12, rot: 20 },
			),
		);
		for (const stream of streams(await pdfOf(all))) expect(stream).not.toMatch(/NaN|undefined|Infinity|\de[-+]\d/);
		// An image that is not there is told in the picture.
		const { size, slides } = all;
		expect(size).toEqual({ w: 1280, h: 720 });
		await expect(
			writePdf(
				slidePictures({ ...all, slides }).map((picture) => ({ ...picture, node: () => picture.node(() => null) })),
				options,
			),
		).resolves.toBeInstanceOf(Uint8Array);
	});

	it("refuses what it does not know, and draws nothing for a bar without a height", async () => {
		await expect(drawn(svg("line", {}))).rejects.toThrow(/<line>/);
		await expect(drawn(svg("path", { d: "M0 0", filter: "x" }))).rejects.toThrow(/filter/);
		await expect(drawn(svg("g", { transform: "skewX(3)" }))).rejects.toThrow(/skewX/);
		const text = { x: 0, y: 9, "font-family": "Arial", "font-size": 9, fill: "#000000" };
		await expect(drawn(svg("text", { ...text, "text-anchor": "end" }, "a"))).rejects.toThrow(/text-anchor/);
		const last = streams(await drawn(svg("rect", { x: 1, y: 1, width: 9, height: 0, fill: "#ff0000" }))).at(-1)!;
		expect(last).not.toContain("re");
	});
});

describe("a font with fewer glyphs", () => {
	const outline = (bytes: Uint8Array, glyph: number): Uint8Array => {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
		const at = (tag: string): number => {
			for (let i = 0; i < view.getUint16(4); i += 1)
				if (latin(bytes.subarray(12 + i * 16, 16 + i * 16)) === tag) return view.getUint32(20 + i * 16);
			throw new Error(tag);
		};
		const long = view.getUint16(at("head") + 50) === 1;
		const offset = (g: number) => (long ? view.getUint32(at("loca") + g * 4) : view.getUint16(at("loca") + g * 2) * 2);
		return bytes.subarray(at("glyf") + offset(glyph), at("glyf") + offset(glyph + 1));
	};

	it("keeps the numbers, the outlines that are used, and the parts of composite glyphs", async () => {
		const font = await readFont(await latinFont("latin", 400, "normal")());
		const [eacute, e, b] = ["é", "e", "b"].map((char) => font.glyph(char.codePointAt(0)!)) as [number, number, number];
		const small = subsetFont(font, [eacute]);
		expect(new DataView(outline(font.bytes, eacute).slice().buffer).getInt16(0)).toBeLessThan(0);
		for (const glyph of [0, eacute, e]) {
			const whole = outline(font.bytes, glyph);
			expect(latin(outline(small, glyph)).startsWith(latin(whole))).toBe(true);
			expect(whole.length).toBeGreaterThan(0);
		}
		expect(outline(small, b)).toHaveLength(0);
		expect(small.length).toBeLessThan(font.bytes.length / 4);
	});

	it("is a sound file: the sum over all of it is the one that the format asks for", async () => {
		for (const load of [latinFont("latin", 700, "normal"), han("-Bold")]) {
			const small = subsetFont(await readFont(await load()), [5, 6]);
			const view = new DataView(small.buffer);
			let sum = 0;
			for (let at = 0; at < small.length; at += 4) sum = (sum + view.getUint32(at)) >>> 0;
			expect(sum).toBe(0xb1b0afba);
		}
	});
});
