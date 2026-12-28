import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { richFromPlain, type SvgNode, svg } from "@pika/docs-canvas";
import { MissingGlyphs, type PdfOptions, writePdf } from "@pika/docs-canvas/pdf";
import { describe, expect, it } from "vitest";
import { contentOf, extentOf, insertNode, readDiagram, renderPage } from "../src/index.ts";
import { documentsArchitecture } from "../src/sample.ts";
import { apply, make } from "./helpers.ts";

const files = path.join(path.dirname(createRequire(import.meta.url).resolve("@fontsource/arimo/package.json")), "files");
const loaded = new Map<string, Uint8Array>();
const fonts: PdfOptions["fonts"] = (_family, key) =>
	["latin", "greek"].map((part) => async () => {
		const name = `arimo-${part}-${key.startsWith("bold") ? 700 : 400}-${/italic/i.test(key) ? "italic" : "normal"}.woff`;
		if (!loaded.has(name)) loaded.set(name, new Uint8Array(readFileSync(path.join(files, name))));
		return loaded.get(name)!;
	});
const loadImage: PdfOptions["loadImage"] = async () => ({ w: 1, h: 1, rgba: new Uint8Array([255, 0, 0, 128]) });
const options = { fonts, loadImage };
const pdfOf = (doc: ReturnType<typeof make>): Promise<Uint8Array> => {
	const { pages, theme } = readDiagram(doc);
	const { w, h } = extentOf(pages[0]!, theme);
	return writePdf([{ size: { w, h }, node: (asset) => renderPage(pages[0]!, theme, { asset }) }], options);
};
const latin = (bytes: Uint8Array): string => Buffer.from(bytes).toString("latin1");
/** Everything in the file that is compressed, as text. */
const streams = (bytes: Uint8Array): string[] =>
	[...latin(bytes).matchAll(/<<\/Length (\d+)\/Filter\/FlateDecode[^\n]*\nstream\n/g)].map((match) => {
		const start = match.index + match[0].length;
		return inflateSync(Buffer.from(bytes.subarray(start, start + Number(match[1])))).toString("latin1");
	});
const one = (node: SvgNode): Promise<Uint8Array> => writePdf([{ size: { w: 100, h: 50 }, node: () => node }], options);

describe("a figure as PDF", () => {
	it("is one page as large as the figure, with its fonts and its words inside", async () => {
		const doc = make();
		apply(doc, documentsArchitecture);
		const { pages, theme } = readDiagram(doc);
		const { w, h } = extentOf(pages[0]!, theme);
		const bytes = await pdfOf(doc);
		const text = latin(bytes);
		expect(text).toContain(`/MediaBox[0 0 ${w * 0.75} ${h * 0.75}]`);
		expect(text.match(/\/FontFile2 /g)).toHaveLength(2);
		expect(text).toMatch(/\/BaseFont\/[A-Z]{6}\+Arimo/);
		expect(text).not.toContain("/Subtype/Image");
		// The map from glyphs back to letters is what makes the words of a PDF findable.
		expect(streams(bytes).some((stream) => stream.includes("beginbfchar") && stream.includes("<0057>"))).toBe(true);
		// Every offset in the table of contents points at its object.
		const table = Number(/startxref\n(\d+)/.exec(text)![1]);
		const offsets = [...text.slice(table).matchAll(/^(\d{10}) 00000 n/gm)].map((match) => Number(match[1]));
		expect(offsets.length).toBeGreaterThan(10);
		offsets.forEach((at, i) => {
			expect(text.startsWith(`${i + 1} 0 obj`, at)).toBe(true);
		});
		expect(await pdfOf(doc)).toEqual(bytes);
	});

	it("keeps opacity and the transparency of images", async () => {
		const doc = make();
		const content = contentOf(doc);
		insertNode(content, readDiagram(doc).pages[0]!.id, { shape: "image", asset: "a", x: 0, y: 0, w: 50, h: 50, opacity: 0.5 });
		const text = latin(await pdfOf(doc));
		expect(text).toContain("/SMask");
		expect(text).toContain("/ca 0.5/CA 0.5");
	});

	it("refuses to leave letters out", async () => {
		const doc = make();
		insertNode(contentOf(doc), readDiagram(doc).pages[0]!.id, { x: 0, y: 0, w: 90, h: 50, text: richFromPlain("a 图 b") });
		await expect(pdfOf(doc)).rejects.toThrow(MissingGlyphs);
		await expect(pdfOf(doc)).rejects.toThrow(/图/);
	});

	it("draws all commands of a path, and refuses what it does not know", async () => {
		const last = (bytes: Uint8Array): string => streams(bytes).at(-1)!;
		const path = last(
			await one(svg("svg", {}, svg("path", { d: "M10 10h20v10l-5-5q5 5 10 0t10 0c1 1 2 2 3 0s2-2 3 0a5 5 0 0110 0z", fill: "#ff0000" }))),
		);
		expect(path).toContain("10 10 m\n30 10 l\n30 20 l\n25 15 l");
		expect(path.match(/ c$/gm)).toHaveLength(6);
		const circle = last(await one(svg("svg", {}, svg("circle", { cx: 50, cy: 25, r: 10, fill: "#000000" }))));
		expect(circle).toContain("50 15 c");
		expect(circle).toContain("60 25 c");
		await expect(one(svg("svg", {}, svg("line", {})))).rejects.toThrow(/<line>/);
		await expect(one(svg("svg", {}, svg("path", { d: "M0 0", filter: "x" })))).rejects.toThrow(/filter/);
	});
});
