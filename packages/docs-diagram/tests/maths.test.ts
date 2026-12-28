import { findMaths, layoutMaths, layoutText, MathError, plainText, richFromPlain, richToMarkup } from "@pika/docs-canvas";
import { describe, expect, it } from "vitest";
import { writeDrawio } from "../src/drawio/export.ts";
import { readDrawio } from "../src/drawio/import.ts";
import { checkPage, contentOf, insertNode, layoutNode, type NodeElement, pageMarkup, readDiagram, THEMES } from "../src/index.ts";
import { apply, get, make } from "./helpers.ts";

const style = { family: "arial", size: 16, bold: false } as const;
const lay = (source: string) => layoutMaths(source, style);
const words = (source: string): string =>
	lay(source)
		.pieces.flatMap((piece) => (piece.kind === "text" ? [piece.text] : []))
		.join("");
const node = (text: string): { doc: ReturnType<typeof make>; el: NodeElement } => {
	const doc = make();
	insertNode(contentOf(doc), readDiagram(doc).pages[0]!.id, { x: 0, y: 0, w: 200, h: 80, text: richFromPlain(text) });
	return { doc, el: readDiagram(doc).pages[0]!.elements[0] as NodeElement };
};

describe("maths in text", () => {
	it("is told apart from money", () => {
		const found = (text: string): string[] => findMaths(text).map((entry) => entry.source);
		expect(found("$x^2$ and $5 and $6 and $\\alpha$.")).toEqual(["x^2", "\\alpha"]);
		expect(found("costs $5 or $10")).toEqual([]);
		expect(found("$ x $")).toEqual([]);
	});
	it("knows letters, signs, scripts, fractions, and roots", () => {
		expect(words("\\alpha_i^2 \\le \\sum_{j=1}^n x_j")).toBe("αi2≤∑j=1nx".replace("i2", "2i").replace("j=1n", "nj=1") + "j");
		expect(words("O(n\\log n)")).toBe("O(nlogn)");
		expect(words("\\frac{a}{b}\\sqrt{x}\\mathbb{R}\\text{ if }f'")).toBe("abxℝ if f′");
		const [plain, raised, lowered] = [lay("x"), lay("x^2"), lay("x_2")];
		expect(raised.up).toBeGreaterThan(plain.up);
		expect(lowered.down).toBeGreaterThan(plain.down);
		const italic = (source: string) => lay(source).pieces.map((piece) => piece.kind === "text" && piece.italic);
		expect([italic("x"), italic("2"), italic("\\Omega")]).toEqual([[true], [false], [false]]);
	});
	it("says what it does not know", () => {
		for (const bad of ["\\foo", "x^", "{x", "x}", "x^2^3", "\\frac{a}"]) expect(() => lay(bad), bad).toThrow(MathError);
	});
	it("counts as its source for the caret, and does not break", () => {
		const base = {
			font: "body",
			size: 12,
			color: "text",
			bold: false,
			italic: false,
			align: "left",
			vAlign: "top",
			lineHeight: 1.2,
			gap: 0,
			list: null,
			inset: 0,
		} as const;
		const text = "take $a + b$ now";
		const layout = layoutText(richFromPlain(text), { w: 500, h: 50 }, base, THEMES[0]!, { maths: true });
		expect(layout.lines[0]!.carets).toHaveLength(text.length + 1);
		expect(layout.lines[0]!.end).toBe(text.length);
		const narrow = layoutText(richFromPlain(text), { w: 40, h: 50 }, base, THEMES[0]!, { maths: true });
		expect(
			narrow.lines.map((line) =>
				line.segments
					.map((part) => part.text)
					.join("")
					.trim(),
			),
		).toEqual(["take", "$a + b$", "now"]);
	});
	it("is drawn in shapes, and as it is written while it is edited", () => {
		const { doc, el } = node("Cost $\\frac{n}{2}$");
		const { pages, theme } = readDiagram(doc);
		expect(pageMarkup(pages[0]!, theme, { asset: () => null })).not.toContain("$");
		expect(
			layoutNode({ ...el, raw: true }, theme)
				.lines[0]!.segments.map((part) => part.text)
				.join(""),
		).toBe("Cost $\\frac{n}{2}$");
	});
	it("that is wrong stays readable, and the check names it", () => {
		const { doc } = node("$\\foo$");
		const { pages, theme } = readDiagram(doc);
		expect(pageMarkup(pages[0]!, theme, { asset: () => null })).toContain("$\\foo$");
		expect(checkPage(pages[0]!, theme)).toMatchObject([{ kind: "maths", message: expect.stringContaining("\\foo") }]);
	});
	it("comes through the markup of agents, and is read back the same", () => {
		const doc = make();
		const text = "**Cost** $\\alpha_1 * \\frac{n}{2} * k$ and \\*stars\\*";
		const { created } = apply(doc, [{ op: "add", nodes: [{ as: "$a", text }] }]);
		const el = get<NodeElement>(doc, created.$a!);
		expect(plainText(el.text)).toBe("Cost $\\alpha_1 * \\frac{n}{2} * k$ and *stars*");
		expect(richToMarkup(el.text, { maths: true })).toBe(text);
	});
	it("goes to draw.io and back", async () => {
		const { doc, el } = node("Cost $x^2$");
		const { xml } = await writeDrawio(readDiagram(doc), { asset: () => ({ bytes: new Uint8Array(), mimeType: "" }) });
		expect(xml).toContain('math="1"');
		expect(xml).toContain("\\(x^2\\)");
		expect((await readDrawio(xml)).pages[0]!.elements[0]!.fields.text).toEqual(el.text);
	});
});
