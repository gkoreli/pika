import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { unzlibSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import { contentOf, type Deck, type Op, readDeck, setTheme, themeById } from "../src/index.ts";
import { type RasterFont, Rasterizer } from "../src/raster/index.ts";
import { pikaDeck } from "../src/sample.ts";
import { applyOps, deck } from "./helpers.ts";

const file = (path: string | URL): Uint8Array => new Uint8Array(readFileSync(path));
const repo = (path: string): Uint8Array => file(new URL(`../../../${path}`, import.meta.url));
const icon = repo("assets/pika-icon.png");
/** The repository has no Office fonts. Google Sans stands in for them: glyphs go where the layout puts them in any case. */
const STAND_INS: RasterFont[] = (
	[
		["arial", "google-sans"],
		["courier-new", "google-sans-code"],
	] as const
).flatMap(([family, stem]) =>
	["normal", "italic"].map((style) => ({
		family,
		weight: "variable" as const,
		italic: style === "italic",
		bytes: repo(`apps/web/src/assets/fonts/${stem}-latin-wght-${style}.woff2`),
	})),
);
const CHINESE = "/System/Library/Fonts/Hiragino Sans GB.ttc";

/** Pixels of an 8 bit RGBA PNG. */
function pixels(png: Uint8Array): { w: number; h: number; at(x: number, y: number): string } {
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
	const [w, h] = [view.getUint32(16), view.getUint32(20)];
	expect([...png.subarray(1, 4), png[24], png[25]]).toEqual([0x50, 0x4e, 0x47, 8, 6]);
	const data: number[] = [];
	for (let at = 8; at < png.length; at += 12 + view.getUint32(at))
		if (view.getUint32(at + 4) === 0x49444154) for (const byte of png.subarray(at + 8, at + 8 + view.getUint32(at))) data.push(byte);
	const raw = unzlibSync(new Uint8Array(data));
	const line = w * 4;
	const out = new Uint8Array(line * h);
	for (let y = 0; y < h; y += 1)
		for (let i = 0; i < line; i += 1) {
			const a = i < 4 ? 0 : out[y * line + i - 4]!;
			const b = y === 0 ? 0 : out[(y - 1) * line + i]!;
			const c = i < 4 || y === 0 ? 0 : out[(y - 1) * line + i - 4]!;
			const p = a + b - c;
			const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
			const guess = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][raw[y * (line + 1)]!]!;
			out[y * line + i] = raw[y * (line + 1) + 1 + i]! + guess;
		}
	return { w, h, at: (x, y) => `#${[0, 1, 2].map((i) => out[y * line + x * 4 + i]!.toString(16).padStart(2, "0")).join("")}` };
}

describe("a slide as an image", () => {
	let module: WebAssembly.Module;
	let raster: Rasterizer;
	let sample: Deck;
	const loadImage = async () => icon;
	beforeAll(async () => {
		module = new WebAssembly.Module(file(createRequire(import.meta.url).resolve("canvaskit-wasm/bin/canvaskit.wasm")) as BufferSource);
		raster = await Rasterizer.create(module, STAND_INS);
		const doc = deck();
		if (!applyOps(doc, pikaDeck("icon") as Op[]).ok) throw new Error("no sample");
		sample = readDeck(doc);
	});
	const one = async (elements: object[], theme = "graphite") => {
		const doc = deck();
		const made = applyOps(doc, [{ op: "add_slide", layout: "blank", elements }]);
		if (!made.ok) throw new Error(made.error);
		setTheme(contentOf(doc), themeById(theme));
		const all = readDeck(doc);
		return { deck: all, slide: all.slides[1]! };
	};

	it("draws the diagram, the picture and the chart of the sample deck", async () => {
		const seen = async (index: number) => {
			const { png, ...problems } = await raster.render(sample, sample.slides[index]!, { loadImage });
			expect(problems).toEqual({ missing: [], missingFamilies: [], unreadableImages: [] });
			return pixels(png);
		};
		const { accent, surface, bg, muted } = sample.theme.colors;
		const diagram = await seen(3);
		expect([diagram.w, diagram.h]).toEqual([1280, 720]);
		expect([diagram.at(530, 200), diagram.at(100, 200), diagram.at(20, 20), diagram.at(420, 236)]).toEqual([accent, surface, bg, muted]);
		expect((await seen(4)).at(800, 500)).toMatch(/^#[45]/);
		expect((await seen(5)).at(300, 190)).toBe(accent);
	});
	it("draws in another size", async () => {
		const small = pixels((await raster.render(sample, sample.slides[3]!, { loadImage, width: 320 })).png);
		expect([small.w, small.h, small.at(133, 50)]).toEqual([320, 180, sample.theme.colors.accent]);
		await expect(raster.render(sample, sample.slides[3]!, { loadImage, width: 0 })).rejects.toThrow(/width/);
	});
	it("names the characters that no font has, for this slide only", async () => {
		const { missing } = await raster.render(sample, sample.slides[9]!, { loadImage });
		expect(missing).toContain("中");
		expect(missing).not.toContain("p");
		expect((await raster.render(sample, sample.slides[1]!, { loadImage })).missing).toEqual([]);
	});
	it.skipIf(!existsSync(CHINESE))("takes Chinese from a fallback font", async () => {
		const own = await Rasterizer.create(module, [...STAND_INS, { family: "fallback", weight: 400, bytes: file(CHINESE) }]);
		const { png, ...problems } = await own.render(sample, sample.slides[9]!, { loadImage });
		expect(problems).toEqual({ missing: [], missingFamilies: [], unreadableImages: [] });
		const { at } = pixels(png);
		// The bar of "一", the sixth character of the title.
		expect(Array.from({ length: 40 }, (_, i) => at(330, 66 + i))).toContain(sample.theme.colors.text);
	});
	it("names a family that no font was given for", async () => {
		const { deck, slide } = await one([{ type: "text", x: 0, y: 0, w: 300, h: 60, text: "Hello" }], "paper");
		const { missing, missingFamilies } = await raster.render(deck, slide, { loadImage });
		expect(missingFamilies).toEqual([deck.theme.fonts.body]);
		expect(missing.join("")).toBe("Helo");
	});
	it("says which image it cannot read, and fails when one cannot be loaded", async () => {
		const { deck, slide } = await one([{ type: "image", asset: "a", x: 100, y: 100, w: 300, h: 200 }]);
		const { unreadableImages } = await raster.render(deck, slide, { loadImage: async () => new Uint8Array([1, 2, 3]) });
		expect(unreadableImages).toEqual(["a"]);
		await expect(raster.render(deck, slide, { loadImage: () => Promise.reject(new Error("gone")) })).rejects.toThrow("gone");
	});
	it("draws every shape, chart, line and turn that the renderer writes", async () => {
		const data = {
			categories: ["1", "2"],
			series: [
				{ name: "s", values: [1, 2] },
				{ name: "t", values: [2, -1] },
			],
		};
		const at = (i: number) => ({ x: (i % 6) * 200, y: Math.floor(i / 6) * 160, w: 180, h: 140 });
		const shapes = ["rect", "roundRect", "ellipse", "triangle", "diamond", "parallelogram", "hexagon", "chevron", "rightArrow"];
		const { deck, slide } = await one([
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
			{ type: "table", ...at(14), cells: [["a", "[b](https://pika.dev)"]] },
			{ type: "image", asset: "a", ...at(15), fit: "contain", radius: 12, rot: 20 },
		]);
		expect(await raster.render(deck, slide, { loadImage })).toMatchObject({ missing: [], missingFamilies: [], unreadableImages: [] });
	});
	it("draws the fills of single cells", async () => {
		const cells = [
			["", ""],
			["", ""],
		];
		const cellFills = [
			["accent", "none"],
			["#fde68a", null],
		];
		const { deck, slide } = await one([{ type: "table", x: 100, y: 100, w: 400, h: 200, cells, cellFills }]);
		const { at } = pixels((await raster.render(deck, slide, { loadImage })).png);
		const { accent, bg } = deck.theme.colors;
		expect([at(200, 150), at(400, 150), at(200, 250), at(400, 250)]).toEqual([accent, bg, "#fde68a", bg]);
	});
	it("refuses a file that is no font", async () => {
		await expect(Rasterizer.create(module, [{ family: "arial", weight: 400, bytes: new Uint8Array(20) }])).rejects.toThrow(/not a font/);
	});
	it("loads where there is no Node, and leaves `process` alone", async () => {
		const before = Object.getOwnPropertyDescriptor(globalThis, "process");
		const { Instance } = WebAssembly;
		const seen: string[] = [];
		// The loader makes the instance in the same breath in which it looks for Node.
		WebAssembly.Instance = class extends Instance {
			constructor(...args: ConstructorParameters<typeof Instance>) {
				seen.push(typeof process);
				super(...args);
			}
		} as typeof Instance;
		try {
			const made = Rasterizer.create(module, []);
			expect(Object.getOwnPropertyDescriptor(globalThis, "process")).toEqual(before);
			await made;
		} finally {
			WebAssembly.Instance = Instance;
		}
		expect(seen).toEqual(["undefined"]);
	});
	it("stays out of the main entry", () => {
		const root = new URL("../src/", import.meta.url);
		for (const name of readdirSync(root, { recursive: true, encoding: "utf8" }))
			if (name.endsWith(".ts") && !name.startsWith("raster"))
				expect(readFileSync(new URL(name, root), "utf8"), name).not.toMatch(/raster|canvaskit/i);
	});
});
