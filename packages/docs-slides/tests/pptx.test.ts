import { writeFileSync } from "node:fs";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
	addSlide,
	CHART_KINDS,
	chartInit,
	contentOf,
	exportPptx,
	findElement,
	FONT_NAMES,
	imageSize,
	initDeck,
	insertElement,
	type Op,
	readDeck,
	richFromPlain,
	setTheme,
	SHAPES,
	tableInit,
	THEMES,
} from "../src/index.ts";
import { pikaDeck } from "../src/sample.ts";
import * as Y from "yjs";
import { applyOps, deck, firstSlide } from "./helpers.ts";
import { packageProblems } from "./pptx-rules.ts";

const PNG = Uint8Array.from(
	atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
	(char) => char.charCodeAt(0),
);
const load = async () => ({ bytes: PNG, mimeType: "image/png" });

/** One of everything the export knows. */
function everything(): Y.Doc {
	const doc = deck('Every <feature> & "quote"');
	const slide = "$s";
	const page = (name: string, elements: object[]): Op => ({
		op: "add_slide",
		as: name,
		layout: "blank",
		elements,
		notes: "Line 1\n\nLine 3",
	});
	const data = {
		categories: ["1", "2", "3"],
		series: [
			{ name: "A & B", values: [3, null, -1] },
			{ name: "C", values: [1, 2, 3], color: "#aa3300" },
		],
	};
	const chart = (kind: string, extra: object) => ({ type: "chart", chart: kind, x: 40, y: 40, w: 500, h: 300, data, ...extra });
	const ends = [
		[900, 100, 1100, 300],
		[1100, 100, 900, 300],
		[900, 300, 1100, 100],
		[1100, 300, 900, 100],
		[900, 400, 1200, 400],
		[900, 420, 900, 600],
	];
	const result = applyOps(doc, [
		page(
			slide,
			SHAPES.map((shape, i) => ({
				type: "shape",
				shape,
				x: 20 + i * 90,
				y: 20,
				w: 80,
				h: 80,
				rot: i * 10,
				text: "x",
				stroke: "accent",
				dash: "dash",
				opacity: 0.5,
			})),
		),
		...["straight", "elbow"].flatMap((route): Op[] =>
			ends.map(([a, b, c, d]) => ({
				op: "add",
				slide,
				element: { type: "line", route, p1: [a, b], p2: [c, d], startArrow: true, endArrow: true, dash: "dot" },
			})),
		),
		...["top", "right", "bottom", "left"].flatMap((side, i): Op[] => [
			{
				op: "add",
				slide,
				as: `$a${i}`,
				element: { type: "shape", shape: i % 2 ? "ellipse" : "rect", x: 100 + i * 120, y: 500, w: 60, h: 60 },
			},
			{ op: "add", slide, element: { type: "line", route: "elbow", from: `$a${i}.${side}`, p2: [700, 300 + i * 40] } },
		]),
		{ op: "group", ids: ["$a0", "$a1"], as: "$g" },
		{ op: "group", ids: ["$g", "$a2"] },
		...CHART_KINDS.flatMap((kind, i): Op[] => [
			page(`$c${i}`, [chart(kind, { labels: true, yTitle: "Units" })]),
			{ op: "add", slide: `$c${i}`, element: chart(kind, { stacked: true, horizontal: true, x: 600, legend: false }) },
		]),
		page("$t", [
			{
				type: "table",
				x: 20,
				y: 20,
				w: 600,
				h: 200,
				banded: true,
				cells: [
					["**H**", ""],
					["[link](https://pika.dev/?a=1&b=2)", "- a\n- b"],
					["1", "`mono`"],
				],
				cellFills: [
					["accent", "none"],
					[null, "#fde68a"],
					["onAccent", null],
				],
			},
			{
				type: "text",
				x: 20,
				y: 300,
				w: 600,
				h: 300,
				text: "1. one\n  1. two\n- <u>u</u> <s>s</s> *i*\n<right>[mail](mailto:a@b.c) <size 30><c accent2>big</c></size>\n\n中文",
			},
			{ type: "image", x: 700, y: 20, w: 200, h: 100, asset: "a", radius: 10 },
			{ type: "image", x: 700, y: 200, w: 200, h: 100, asset: "a", fit: "contain", opacity: 0.5, rot: 30 },
		]),
		...["title", "section", "content", "two", "image", "statement", "heading"].map(
			(layout): Op => ({ op: "add_slide", layout, bg: "#ddeeff", content: layout === "statement" ? { body: "b" } : { title: "t" } }),
		),
	]);
	if (!result.ok) throw new Error(result.error);
	return doc;
}

function open(bytes: Uint8Array): Record<string, string> {
	return Object.fromEntries(
		Object.entries(unzipSync(bytes)).map(([name, data]) => [name, /\.(xml|rels)$/.test(name) ? strFromU8(data) : ""]),
	);
}

const problemsOf = async (doc: Y.Doc): Promise<string[]> => packageProblems(await exportPptx(readDeck(doc), load));
/** A deck with one more, blank slide. */
function blank(): { doc: Y.Doc; slide: string; add: (init: Parameters<typeof insertElement>[2]) => string } {
	const doc = deck();
	const slide = addSlide(contentOf(doc), { layout: "blank" });
	return { doc, slide, add: (init) => insertElement(contentOf(doc), slide, { pos: [100, 100], size: [200, 100], ...init }) };
}

describe("rules of a package that no schema sees", () => {
	it("hold for the sample deck and for one of everything", async () => {
		const sample = deck();
		const made = applyOps(sample, pikaDeck("a") as Op[]);
		if (!made.ok) throw new Error(made.error);
		expect(await problemsOf(sample)).toEqual([]);
		expect(await problemsOf(everything())).toEqual([]);
	});
	it("hold when a line is attached to something that is not exported", async () => {
		const { doc, add } = blank();
		const image = add({ type: "image" });
		add({ type: "line", pos: undefined, size: undefined, from: { el: image, side: "right" }, p2: [600, 300] });
		const title = firstSlide(doc).elements[1]!;
		expect(title.ph).toBe("subtitle");
		insertElement(contentOf(doc), firstSlide(doc).id, { type: "line", from: { el: title.id, side: "bottom" }, p2: [600, 300] });
		expect(await problemsOf(doc)).toEqual([]);
	});
	it("attaches a line to an image only where the picture itself ends", async () => {
		const { doc, add } = blank();
		const image = add({ type: "image", asset: "a", fit: "contain" });
		add({ type: "line", from: { el: image, side: "right" }, p2: [600, 300] });
		expect(open(await exportPptx(readDeck(doc), load))["ppt/slides/slide2.xml"]).not.toContain("stCxn");
	});
	it("hold for charts without categories or series", async () => {
		const { doc, add } = blank();
		for (const chart of CHART_KINDS) {
			add({ type: "chart", chart, ...chartInit({ categories: [], series: [{ name: "s", values: [] }] }) });
			add({ type: "chart", chart, ...chartInit({ categories: ["1"], series: [] }) });
		}
		expect(await problemsOf(doc)).toEqual([]);
	});
	it("hold for a chart with more series than the alphabet squared", async () => {
		const { doc, add } = blank();
		const series = Array.from({ length: 720 }, (_, i) => ({ name: `s${i}`, values: [i] }));
		add({ type: "chart", chart: "line", ...chartInit({ categories: ["1"], series }) });
		expect(await problemsOf(doc)).toEqual([]);
	});
	it("hold when two people deleted the last rows or columns of a table", async () => {
		for (const kind of ["rows", "cols"]) {
			const { doc, add } = blank();
			const table = findElement(contentOf(doc), add({ type: "table", ...tableInit([[richFromPlain("a")]]) })).el;
			table.get(kind).clear();
			expect(await problemsOf(doc)).toEqual([]);
		}
	});
	it("hold when two people filled one placeholder", async () => {
		const { doc } = blank();
		for (const ph of ["title", "subtitle"])
			insertElement(contentOf(doc), firstSlide(doc).id, { type: "text", ph, text: richFromPlain("again") });
		const all = firstSlide(doc).elements.find((el) => el.ph === "subtitle")!;
		findElement(contentOf(doc), all.id).el.get("text").insert(0, "first");
		expect(await problemsOf(doc)).toEqual([]);
	});
	it("hold for links with spaces, and links that are none", async () => {
		const { doc, add } = blank();
		for (const link of ["https://pika.dev/a b?q=<x>", "https://", "https://pika.dev/\u4e2d"])
			add({ type: "text", text: [{ runs: [{ text: "x", attrs: { link } }], attrs: {} }] });
		expect(await problemsOf(doc)).toEqual([]);
	});
	it("refuse text sizes that PowerPoint cannot store", () => {
		for (const size of [0, 5000])
			expect(applyOps(deck(), [{ op: "add_slide", content: { title: `<size ${size}>x</size>` } }])).toMatchObject({ ok: false });
	});
});

describe("PowerPoint export", () => {
	it("writes a consistent package: every part is typed, every relation leads somewhere, ids are unique", async () => {
		const bytes = await exportPptx(readDeck(everything()), load, "T & T");
		// For the schema check, which needs the ISO 29500 files and is not part of the repository.
		if (process.env.PPTX_OUT) writeFileSync(process.env.PPTX_OUT, bytes);
		const files = open(bytes);
		const names = Object.keys(files);
		const types = files["[Content_Types].xml"]!;
		const defaults = [...types.matchAll(/Extension="(\w+)"/g)].map((match) => match[1]);
		const overrides = [...types.matchAll(/PartName="\/([^"]+)"/g)].map((match) => match[1]!);
		for (const part of overrides) expect(names).toContain(part);
		for (const name of names) {
			if (name === "[Content_Types].xml") continue;
			expect(defaults).toContain(name.split(".").at(-1));
			if (name.endsWith(".xml")) expect(overrides).toContain(name);
		}
		const targets = new Set<string>();
		for (const name of names.filter((entry) => entry.endsWith(".rels"))) {
			const base = name.replace("_rels/", "").replace(/\.rels$/, "");
			for (const [, target, mode] of files[name]!.matchAll(/Target="([^"]+)"(?: TargetMode="(\w+)")?/g)) {
				if (mode === "External") continue;
				const path = new URL(target!, `http://x/${base}`).pathname.slice(1);
				expect(names, `${name} -> ${target}`).toContain(path);
				targets.add(path);
			}
			const source = files[base];
			if (source) for (const [, id] of source.matchAll(/r:(?:id|embed)="(rId\d+)"/g)) expect(files[name]).toContain(`Id="${id}"`);
		}
		for (const name of names.filter((entry) => !/\.rels$|Content_Types/.test(entry)))
			expect([...targets], `${name} is not used`).toContain(name);
		for (const name of names.filter((entry) => /slides\/slide\d+\.xml$/.test(entry))) {
			const ids = [...files[name]!.matchAll(/<p:cNvPr id="(\d+)"/g)].map((match) => match[1]);
			expect(new Set(ids).size, name).toBe(ids.length);
			expect(files[name]).not.toMatch(/NaN|undefined|Infinity/);
		}
	});
	it("keeps text, tables, charts and groups native, and colours tied to the theme", async () => {
		const all = Object.entries(open(await exportPptx(readDeck(everything()), load)));
		const slides = all
			.filter(([name]) => name.includes("slides/slide"))
			.map(([, xml]) => xml)
			.join("");
		expect(slides).toContain("<a:tbl>");
		expect(slides).toContain("<p:grpSp>");
		expect(slides).toContain('prst="chevron"');
		expect(slides).toContain('<a:schemeClr val="accent1"/>');
		expect(slides).toMatch(/<a:stCxn id="\d+" idx="\d"\/>/);
		expect(all.filter(([name]) => /charts\/chart\d+\.xml$/.test(name))).toHaveLength(10);
		expect(all.filter(([name]) => name.endsWith(".xlsx"))).toHaveLength(10);
	});
	describe("the workbook behind a chart", () => {
		const books = async (data: Parameters<typeof chartInit>[0]) => {
			const { doc, add } = blank();
			for (const chart of CHART_KINDS) add({ type: "chart", chart, ...chartInit(data) });
			const bytes = await exportPptx(readDeck(doc), load);
			expect(packageProblems(bytes)).toEqual([]);
			const files = unzipSync(bytes);
			return CHART_KINDS.map((kind, i) => ({ kind, parts: open(files[`ppt/embeddings/data${i + 1}.xlsx`]!) }));
		};
		const row = (parts: Record<string, string>, number: number) =>
			parts["xl/worksheets/sheet1.xml"]!.match(new RegExp(`<row r="${number}".*?(</row>|/>)`))![0];
		const s = (name: string, ...values: (number | null)[]) => ({ name, values });

		it("has the parts that Office writes, with labels as shared texts and x values as numbers", async () => {
			for (const { kind, parts } of await books({ categories: ["1", "2.5"], series: [s(" s ", 1, null), s("2024", 3, 4)] })) {
				expect(Object.keys(parts).sort(), kind).toEqual([
					"[Content_Types].xml",
					"_rels/.rels",
					"docProps/app.xml",
					"docProps/core.xml",
					"xl/_rels/workbook.xml.rels",
					"xl/sharedStrings.xml",
					"xl/styles.xml",
					"xl/tables/table1.xml",
					"xl/theme/theme1.xml",
					"xl/workbook.xml",
					"xl/worksheets/_rels/sheet1.xml.rels",
					"xl/worksheets/sheet1.xml",
				]);
				expect(row(parts, 2), kind).toMatch(kind === "scatter" ? /<c r="A2"><v>1<\/v>/ : /<c r="A2" t="s">/);
				expect(row(parts, 1), kind).toMatch(/<c r="A1" t="s">.*<c r="B1" t="s">.*<c r="C1" t="s">/);
				expect(row(parts, 2), kind).toContain('<c r="C2"><v>3</v>');
				expect(row(parts, 3), kind).not.toContain('r="B3"');
				expect(parts["xl/tables/table1.xml"], kind).toContain(`name="${kind === "scatter" ? "x" : "Category"}"`);
				expect(parts["xl/tables/table1.xml"], kind).toContain('name="2024"');
			}
		});
		it("has no blank cells, and no attributes that a sheet does not know", async () => {
			for (const { kind, parts } of await books({ categories: ["1", " "], series: [s(" s ", 1, null), s("  ", 3, 4)] }))
				for (const name of ["xl/worksheets/sheet1.xml", "xl/sharedStrings.xml"]) {
					expect(parts[name], kind).not.toContain("xml:space");
					expect(parts[name], kind).not.toMatch(/<t>\s*<\/t>|<t\/>|<v>\s*<\/v>|<v\/>/);
				}
		});
		it("goes without a table where the names cannot be those of columns, and keeps the names", async () => {
			const long = "n".repeat(256);
			for (const series of [[s("A", 1), s("a", 2)], [s("", 1), s("B", 2)], [s(long, 1)], []])
				for (const { kind, parts } of await books({ categories: ["1"], series })) {
					expect(Object.keys(parts), kind).not.toContain("xl/tables/table1.xml");
					expect(parts["xl/worksheets/sheet1.xml"], kind).not.toContain("tableParts");
				}
			for (const { parts } of await books({ categories: [], series: [s("A")] }))
				expect(Object.keys(parts)).not.toContain("xl/tables/table1.xml");
		});
		it("keeps names that are the corner's, look like codes, need escapes, or have lines", async () => {
			const names = ["category", "X", "_x0041_", 'a & "b" <c>', "two\nlines", "中文", "x 2"];
			for (const { kind, parts } of await books({ categories: ["1", "x"], series: names.map((name) => s(name, 1, 2)) })) {
				expect(Object.keys(parts), kind).toContain("xl/tables/table1.xml");
				expect(parts["xl/tables/table1.xml"], kind).toContain(`name="${kind === "scatter" ? "x 3" : "Category 2"}"`);
			}
		});
	});
	it("asks PowerPoint for the fonts, sizes and letter spacing that we lay out with", async () => {
		const doc = everything();
		for (const theme of THEMES) {
			setTheme(contentOf(doc), theme);
			const parts = Object.entries(open(await exportPptx(readDeck(doc), load))).filter(([name]) => name.endsWith(".xml"));
			for (const [name, xml] of parts) {
				expect(xml, name).not.toMatch(/ kern=|normAutofit|spAutoFit/);
				// A comma that hangs past the edge would keep a word on a line where we have to break before it.
				expect(xml, name).not.toContain('hangingPunct="1"');
				for (const [, face] of xml.matchAll(/<a:latin typeface="([^"]*)"/g))
					expect([...Object.values(FONT_NAMES), "+mj-lt", "+mn-lt"], name).toContain(face);
			}
			const fonts = parts.find(([name]) => name === "ppt/theme/theme1.xml")![1].match(/<a:latin typeface="[^"]*"/g);
			expect(fonts).toEqual([theme.fonts.heading, theme.fonts.body].map((family) => `<a:latin typeface="${FONT_NAMES[family]}"`));
		}
	});
	it("names the images PowerPoint cannot read instead of leaving them out", async () => {
		const doc = deck();
		insertElement(contentOf(doc), firstSlide(doc).id, { type: "image", asset: "a", pos: [0, 0], size: [10, 10] });
		await expect(exportPptx(readDeck(doc), async () => ({ bytes: PNG, mimeType: "image/webp" }))).rejects.toThrow(
			/slide 1, image e_\w+ \(image\/webp\)/,
		);
	});
	it("exports a 4:3 deck in its own size", async () => {
		const doc = new Y.Doc();
		initDeck(doc, { aspect: "4:3", title: "x" });
		expect(open(await exportPptx(readDeck(doc), load))["ppt/presentation.xml"]).toContain('<p:sldSz cx="9144000" cy="6858000"/>');
	});
	it("reads the size of an image from its header", () => expect(imageSize(PNG)).toEqual([1, 1]));
});
