import { plainText, richFromPlain } from "@pika/docs-canvas";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { writeDrawio } from "../src/drawio/export.ts";
import { packPage, toBase64, unpackPage } from "../src/drawio/file.ts";
import { type Imported, readDrawio, writeImported } from "../src/drawio/import.ts";
import { readColor, readLabel, writeLabel } from "../src/drawio/label.ts";
import { parseXml } from "../src/drawio/xml.ts";
import {
	contentOf,
	type DiagramElement,
	type EdgeElement,
	insertEdge,
	insertNode,
	type NodeElement,
	readDiagram,
	SHAPES,
	themeById,
	validateDiagram,
} from "../src/index.ts";
import { documentsArchitecture } from "../src/sample.ts";
import { apply, make } from "./helpers.ts";

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const asset = () => ({ bytes: PNG, mimeType: "image/png" });
const store = (imported: Imported): Map<string, string> => new Map([...imported.images.keys()].map((key) => [key, `asset-${key}`]));

function open(imported: Imported): { doc: Y.Doc; elements: DiagramElement[] } {
	const doc = new Y.Doc();
	writeImported(doc, imported, store(imported));
	expect(validateDiagram(doc)).toEqual([]);
	return { doc, elements: readDiagram(doc).pages[0]!.elements };
}
const page = (cells: string): string => `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel>`;
const file = (cells: string): string => `<mxfile><diagram id="a" name="Overview">${page(cells)}</diagram></mxfile>`;
const words = (el: DiagramElement): string => (el.type === "group" ? "" : plainText(el.text));
const named = <T extends DiagramElement>(elements: DiagramElement[], text: string): T => {
	const found = elements.find((el) => words(el) === text);
	if (!found) throw new Error(`Nothing is called "${text}": ${elements.map(words).join(" | ")}`);
	return found as T;
};

const SAMPLE = `
<mxCell id="lane" value="Server" style="swimlane;whiteSpace=wrap;html=1;fillColor=#dae8fc;" vertex="1" parent="1"><mxGeometry x="100" y="100" width="300" height="200" as="geometry"/></mxCell>
<mxCell id="in" value="&lt;b&gt;Edge&lt;/b&gt;&lt;br&gt;sign-in" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#fff2cc;strokeColor=#d6b656;fontSize=16;" vertex="1" parent="lane"><mxGeometry x="20" y="60" width="120" height="60" as="geometry"/></mxCell>
<UserObject id="db" label="Store" link="https://example.com" owner="me"><mxCell style="shape=cylinder3;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="500" y="140" width="80" height="80" as="geometry"/></mxCell></UserObject>
<mxCell id="line" value="SQL" style="edgeStyle=orthogonalEdgeStyle;html=1;exitX=1;exitY=0.5;endArrow=block;endFill=0;dashed=1;" edge="1" parent="1" source="in" target="db"><mxGeometry x="0.5" y="-12" relative="1" as="geometry"><Array as="points"><mxPoint x="450" y="300"/></Array></mxGeometry></mxCell>
<mxCell id="more" value="0..1" style="edgeLabel;html=1;" vertex="1" connectable="0" parent="line"><mxGeometry x="-0.8" relative="1" as="geometry"/></mxCell>
<mxCell id="odd" value="Cube" style="shape=cube;whiteSpace=wrap;html=1;shadow=1;" vertex="1" parent="1"><mxGeometry x="500" y="300" width="80" height="60" as="geometry"/></mxCell>`;

describe("reading a draw.io file", () => {
	it("keeps shapes, containers, places, looks and lines, and says what is lost", async () => {
		const imported = await readDrawio(file(SAMPLE));
		const { doc, elements } = open(imported);
		expect(readDiagram(doc).pages.map((entry) => entry.name)).toEqual(["Overview"]);
		const lane = named<NodeElement>(elements, "Server");
		const edge = named<NodeElement>(elements, "Edge\nsign-in");
		const db = named<NodeElement>(elements, "Store");
		expect(lane).toMatchObject({ container: true, x: 100, y: 100, w: 300, h: 200 });
		expect(edge).toMatchObject({ parent: lane.id, shape: "roundRect", x: 120, y: 160, fill: "#fff2cc", stroke: "#d6b656" });
		expect(edge.style.size).toBe(12);
		expect(edge.text[0]!.runs[0]!.attrs.bold).toBe(true);
		expect(db).toMatchObject({ shape: "cylinder", x: 500, y: 140 });
		const line = named<EdgeElement>(elements, "SQL");
		expect(line).toMatchObject({
			from: { el: edge.id, port: [1, 0.5] },
			to: { el: db.id, port: null },
			route: "elbow",
			endHead: "triangle",
			dash: "dash",
			labelAt: 0.75,
			labelOff: -12,
		});
		expect(line.bends).toMatchObject([{ x: 450, y: 300 }]);
		expect(named<NodeElement>(elements, "0..1").shape).toBe("text");
		expect(imported.lost.join("\n")).toMatch(/links of whole shapes[\s\S]*custom properties[\s\S]*swimlanes[\s\S]*"cube"/);
		expect(imported.lost).toContain("shadows");
	});

	it("reads compressed pages, and compressing is its own opposite", async () => {
		const xml = page(
			'<mxCell id="2" value="漢字 &amp;amp; ü" style="html=1;" vertex="1" parent="1"><mxGeometry width="80" height="40" as="geometry"/></mxCell>',
		);
		const packed = await packPage(xml);
		expect(packed).not.toContain("<");
		expect(await unpackPage(packed)).toBe(xml);
		const { elements } = open(await readDrawio(`<mxfile><diagram name="P">${packed}</diagram></mxfile>`));
		expect(words(elements[0]!)).toBe("漢字 & ü");
	});

	it("reads what other tools of draw.io wrote: a bare model and an editable SVG", async () => {
		const cell = '<mxCell id="2" value="A" vertex="1" parent="1"><mxGeometry width="80" height="40" as="geometry"/></mxCell>';
		expect(open(await readDrawio(page(cell))).elements).toHaveLength(1);
		const content = file(cell).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
		expect(open(await readDrawio(`<svg content="${content}"><g/></svg>`)).elements).toHaveLength(1);
	});

	it("keeps nested groups and containers in place", async () => {
		const box = (id: string, parent: string, x: number, style = "") =>
			`<mxCell id="${id}" value="${id}" style="${style}" vertex="1" parent="${parent}"><mxGeometry x="${x}" y="10" width="50" height="30" as="geometry"/></mxCell>`;
		const { elements } = open(
			await readDrawio(
				file(box("outer", "1", 100, "container=1;") + box("g", "outer", 20, "group") + box("a", "g", 5) + box("b", "g", 70)),
			),
		);
		expect(named(elements, "a")).toMatchObject({ x: 125, y: 30 });
		expect(named(elements, "b")).toMatchObject({ x: 190, y: 30 });
		const group = elements.find((el) => el.type === "group")!;
		expect(group.parent).toBe(named(elements, "outer").id);
		expect(named(elements, "a").parent).toBe(group.id);
	});

	it("refuses what it cannot read, and survives parents in a ring", async () => {
		await expect(readDrawio("<svg/>")).rejects.toThrow(/not a draw.io file/);
		await expect(readDrawio("<mxfile><diagram>")).rejects.toThrow(/well-formed/);
		await expect(readDrawio("<mxfile><diagram>!!!!</diagram></mxfile>")).rejects.toThrow(/compressed page/);
		await expect(readDrawio("<mxfile/>")).rejects.toThrow(/no pages/);
		const ring = '<mxCell id="a" vertex="1" parent="b"/><mxCell id="b" vertex="1" parent="a"/>';
		expect(open(await readDrawio(file(ring))).elements).toEqual([]);
		expect(() => parseXml("<a>".repeat(500))).toThrow(/deeply/);
	});
});

describe("labels", () => {
	it("read colours in every notation that draw.io writes", () => {
		expect(
			["#ABC", "#A0B0C0", "rgb(1, 2, 3)", "light-dark(#ffffff, #000000)", "light-dark(rgb(0,0,0),#fff)", "nonsense"].map(readColor),
		).toEqual(["#aabbcc", "#a0b0c0", "#010203", "#ffffff", "#000000", null]);
	});
	it("come back as they were", () => {
		const theme = themeById("paper-sans");
		const base = {
			font: "body",
			size: 11,
			color: "text",
			bold: false,
			italic: false,
			align: "center",
			vAlign: "middle",
			lineHeight: 1.2,
			gap: 0,
			list: null,
			inset: 4,
		} as const;
		const rich = [
			{
				runs: [
					{ text: "Bold", attrs: { bold: true } },
					{ text: " a < b & c", attrs: {} },
				],
				attrs: {},
			},
			{ runs: [{ text: "red", attrs: { color: "#ff0000", size: 9 } }], attrs: { align: "left" as const } },
			{ runs: [{ text: "one", attrs: {} }], attrs: { list: "bullet" as const } },
			{ runs: [{ text: "two", attrs: { italic: true } }], attrs: { list: "bullet" as const } },
		];
		expect(readLabel(writeLabel(rich, base, theme), () => {})).toEqual(rich);
		expect(writeLabel(richFromPlain("One line"), base, theme)).toBe("One line");
	});
});

describe("writing a draw.io file", () => {
	for (const compressed of [false, true])
		it(`gives back the same figure, ${compressed ? "compressed" : "plain"}`, async () => {
			const doc = make();
			apply(doc, documentsArchitecture);
			const before = readDiagram(doc);
			const { xml, lost } = await writeDrawio(before, { asset, compressed });
			expect(lost).toEqual([]);
			expect(xml.includes("<mxGraphModel")).toBe(!compressed);
			const { elements } = open(await readDrawio(xml));
			const was = before.pages[0]!.elements;
			expect(elements).toHaveLength(was.length);
			for (const el of was) {
				if (el.type !== "node") continue;
				const now = named<NodeElement>(elements, words(el));
				expect(now.shape, words(el)).toBe(el.shape);
				expect(now.container).toBe(el.container);
				for (const key of ["x", "y", "w", "h"] as const) expect(now[key], `${words(el)} ${key}`).toBeCloseTo(el[key], 1);
				expect(now.style.size).toBeCloseTo(el.style.size, 1);
			}
			const ends = (all: DiagramElement[]): string[] => {
				const name = (id: string | undefined): string => words(all.find((el) => el.id === id)!);
				return all
					.flatMap((el) =>
						el.type === "edge" ? [`${name(el.from?.el)}>${name(el.to?.el)} ${words(el)} ${el.startHead} ${el.endHead} ${el.dash}`] : [],
					)
					.sort();
			};
			expect(ends(elements)).toEqual(ends(was));
		});

	it("keeps every shape, turned and nested ones, images, bends and free ends", async () => {
		const doc = make();
		const content = contentOf(doc);
		const pageId = readDiagram(doc).pages[0]!.id;
		const shapes = SHAPES.filter((shape) => shape !== "icon");
		const ids = shapes.map((shape, i) =>
			insertNode(content, pageId, {
				shape,
				x: i * 160,
				y: 20,
				w: 100,
				h: 90,
				rot: i * 10,
				opacity: 0.5,
				...(shape === "image" ? { asset: "a1" } : { text: richFromPlain(shape) }),
			}),
		);
		insertEdge(content, pageId, {
			from: { el: ids[0]!, port: [0.25, 1] },
			to: null,
			p2: [90, 400],
			route: "curve",
			startHead: "diamondOpen",
			bends: { b1: { order: "a", x: 40, y: 300 } },
			text: richFromPlain("free"),
		});
		const written = await writeDrawio(readDiagram(doc), { asset });
		expect(written.xml).toContain(`data:image/png,${toBase64(PNG)}`);
		const imported = await readDrawio(written.xml);
		expect(imported.lost).toEqual([]);
		expect([...imported.images.values()]).toEqual([asset()]);
		const { elements } = open(imported);
		const before = readDiagram(doc).pages[0]!.elements;
		shapes.forEach((shape, i) => {
			const now = elements.find((el): el is NodeElement => el.type === "node" && el.shape === shape)!;
			expect(now, shape).toMatchObject({ x: i * 160, y: 20, w: 100, h: 90, rot: i * 10, opacity: 0.5 });
			const was = before.find((el): el is NodeElement => el.id === ids[i])!;
			expect(now.strokeWidth).toBe(was.strokeWidth);
			expect(words(now)).toBe(words(was));
		});
		expect(named<EdgeElement>(elements, "free")).toMatchObject({
			from: { port: [0.25, 1] },
			to: null,
			p2: { x: 90, y: 400 },
			route: "curve",
			startHead: "diamondOpen",
			bends: [{ x: 40, y: 300 }],
		});
	});

	it("fills a document that has its first page, and refuses one with content", async () => {
		const imported = await readDrawio(file(SAMPLE));
		const doc = make();
		writeImported(doc, imported, new Map());
		expect(readDiagram(doc).pages[0]!.elements.length).toBeGreaterThan(4);
		expect(() => writeImported(doc, imported, new Map())).toThrow(/empty diagram/);
	});
});
