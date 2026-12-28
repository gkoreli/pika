import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import {
	contentOf,
	copyElements,
	deleteEntry,
	duplicateSlide,
	elementRev,
	exportPptx,
	findElement,
	type Op,
	pasteElements,
	plainText,
	readDeck,
	readForAgent,
	renderElement,
	setCellFills,
	slideMarkup,
	type SvgNode,
	type TableElement,
	themeById,
	validateDeck,
	type YMap,
} from "../src/index.ts";
import { restoreDeck } from "../src/model/restore.ts";
import { applyOps, deck, element, firstSlide, fork, sync } from "./helpers.ts";
import { packageProblems } from "./pptx-rules.ts";

const { colors } = themeById("graphite");
const ok = (doc: Y.Doc, ops: Op[]) => {
	const result = applyOps(doc, ops);
	if (!result.ok) throw new Error(result.error);
	return result;
};
const CELLS = [
	["a", "b"],
	["c", "d"],
	["e", "f"],
];
/** A deck with a table of three rows and two columns, alone on its slide. */
function setup(more: object = {}) {
	const doc = deck();
	const element_ = { type: "table", x: 100, y: 100, w: 400, h: 150, cells: CELLS, ...more };
	const { created, findings } = ok(doc, [
		{ op: "add_slide", as: "$s", layout: "blank" },
		{ op: "add", slide: "$s", as: "$t", element: element_ },
	]);
	return { doc, id: created.$t!, slide: created.$s!, findings, ...at(doc, created.$t!) };
}
function at(doc: Y.Doc, id: string) {
	const table = () => element(doc, id) as TableElement;
	return {
		table,
		map: (): YMap => findElement(contentOf(doc), id).el,
		/** The key of a cell by its row and column, from 0. */
		key: (row: number, col: number): string => `${table().rows[row]!.id}:${table().cols[col]!.id}`,
		/** The fills as a grid. */
		grid: () => table().rows.map((row) => table().cols.map((col) => table().cellFills[`${row.id}:${col.id}`] ?? null)),
		rev: () => elementRev(findElement(contentOf(doc), id).el),
		update: (set: object, base = elementRev(findElement(contentOf(doc), id).el)) => applyOps(doc, [{ op: "update", id, base, set }]),
	};
}
/** A table as it was stored before there were fills. */
function old(more: object = {}) {
	const made = setup(more);
	made.map().delete("cellFills");
	return made;
}
function nodes(doc: Y.Doc, id: string): SvgNode[] {
	const all = readDeck(doc);
	const slide = all.slides.find((entry) => entry.elements.some((el) => el.id === id))!;
	const node = renderElement(element(doc, id), all, slide, { asset: () => null });
	return node.children.filter((child): child is SvgNode => typeof child !== "string");
}
/** x, width and colour of what is behind the cells, by row. */
const behind = (doc: Y.Doc, id: string) =>
	nodes(doc, id)
		.filter((node) => node.tag === "rect")
		.map(({ attrs }) => [attrs.y, attrs.x, attrs.width, attrs.fill]);
const inks = (doc: Y.Doc, id: string) =>
	Object.fromEntries(
		nodes(doc, id)
			.filter((node) => node.tag === "text")
			.map((node) => [String(node.children[0]), node.attrs.fill]),
	);

describe("fills of cells, as an agent sets them", () => {
	it("come as a grid with the table", () => {
		const { table, grid } = setup({
			cellFills: [
				["accent", "accent"],
				[null, "#fde68a"],
				["none", null],
			],
		});
		expect(grid()).toEqual([
			["accent", "accent"],
			[null, "#fde68a"],
			["none", null],
		]);
		expect(Object.keys(table().cellFills)).toHaveLength(4);
	});
	it("are all set by a grid, and only where they are named by an object", () => {
		const { update, grid, key } = setup({
			cellFills: [
				["accent", null],
				[null, null],
				[null, "line"],
			],
		});
		expect(update({ cellFills: { [key(1, 1)]: "accent2", [key(0, 0)]: null } })).toMatchObject({ ok: true });
		expect(grid()).toEqual([
			[null, null],
			[null, "accent2"],
			[null, "line"],
		]);
		expect(
			update({
				cellFills: [
					[null, "none"],
					["bg", null],
					[null, null],
				],
			}),
		).toMatchObject({ ok: true });
		expect(grid()).toEqual([
			[null, "none"],
			["bg", null],
			[null, null],
		]);
		expect(update({ cellFills: null })).toMatchObject({ ok: true });
		expect(grid().flat()).toEqual(Array(6).fill(null));
	});
	it("can be set in the list that makes the table", () => {
		const doc = deck();
		const { created } = ok(doc, [
			{ op: "add", slide: firstSlide(doc).id, as: "$t", element: { type: "table", x: 0, y: 0, w: 300, h: 60, cells: [["a"]] } },
			{ op: "add_row", id: "$t" },
			{ op: "update", id: "$t", set: { cellFills: [["accent"], ["none"]] } },
		]);
		expect(at(doc, created.$t!).grid()).toEqual([["accent"], ["none"]]);
	});
	it("are refused with the reason, and nothing changes", () => {
		const { doc, update, grid, key, table } = setup({
			cellFills: [
				["accent", null],
				[null, null],
				[null, null],
			],
		});
		const before = grid();
		const wrong: [unknown, RegExp][] = [
			[[["accent", "accent"]], /"cellFills" must have 3 rows of 2/],
			[[["accent"], [null, null], [null, null]], /"cellFills" must have 3 rows of 2/],
			[
				[
					["accent", "blue"],
					[null, null],
					[null, null],
				],
				/"cellFills" in row 1, column 2 must be "#rrggbb" or one of: .*"none", or null/,
			],
			[{ [key(0, 0)]: "blue" }, /"cellFills" for r_\w+:c_\w+ must be "#rrggbb"/],
			[{ "r_x:c_x": "accent" }, /"cellFills" names "r_x:c_x", and there is no such cell/],
			[{ [table().rows[0]!.id]: null }, /there is no such cell/],
			[{ [`${key(0, 0)}:x`]: null }, /there is no such cell/],
			["accent", /"cellFills" must be a list of rows/],
			[["accent"], /"cellFills" must be a list of rows/],
		];
		for (const [cellFills, error] of wrong) expect(update({ cellFills })).toMatchObject({ ok: false, error: expect.stringMatching(error) });
		expect(grid()).toEqual(before);
		const add = (cellFills: unknown, type = "table") =>
			applyOps(doc, [{ op: "add", slide: firstSlide(doc).id, element: { type, x: 0, y: 0, w: 300, h: 90, cells: CELLS, cellFills } }]);
		expect(add([["accent"]])).toMatchObject({ ok: false, error: expect.stringMatching(/must have 3 rows of 2/) });
		expect(add({ "r_1:c_1": "accent" })).toMatchObject({
			ok: false,
			error: expect.stringMatching(/of a new table must be a list of rows/),
		});
	});
	it("are a part of the look: a new fill conflicts with a change of the look, and not of the words", () => {
		const { update, key, rev, map } = setup();
		const base = rev();
		expect(update({ cellFills: { [key(0, 0)]: "accent" } })).toMatchObject({ ok: true });
		expect(
			rev()
				.split(".")
				.map((part, i) => part === base.split(".")[i]),
		).toEqual([true, true, false]);
		expect(update({ banded: true }, base)).toMatchObject({ ok: false, code: "conflict", details: { conflicts: [{ field: "look" }] } });
		expect(update({ cells: CELLS }, base)).toMatchObject({ ok: true });
		const now = rev();
		// Somebody else writes in a cell.
		map().get("cells").get(key(1, 1)).insert(0, "new ");
		expect(update({ cellFills: { [key(0, 1)]: "accent" } }, now)).toMatchObject({ ok: true });
	});
	it("are read back by colour, and only when there are any", () => {
		const { doc, id, update, key } = setup();
		const line = () =>
			readForAgent(doc, { element: id })
				.split("\n")
				.find((entry) => entry.includes("cellFills"));
		expect(line()).toBeUndefined();
		update({ cellFills: { [key(2, 0)]: "none", [key(1, 1)]: "accent", [key(0, 0)]: "accent" } });
		expect(line()).toBe(`  cellFills: accent=${key(0, 0)},${key(1, 1)} none=${key(2, 0)}`);
	});
});

describe("fills of cells on the slide", () => {
	it("lie over header and banded rows, which show again without them", () => {
		const { doc, id, update, key } = setup({ banded: true });
		// 150 high in three rows: the first is the header, the third is banded.
		const plain = [
			[0, 0, 400, colors.surface],
			[100, 0, 400, colors.surface],
		];
		expect(behind(doc, id)).toEqual(plain);
		update({ cellFills: { [key(0, 0)]: "none", [key(1, 0)]: "none", [key(1, 1)]: "#fde68a", [key(2, 1)]: "accent" } });
		expect(behind(doc, id)).toEqual([
			[0, 200, 200, colors.surface],
			[50, 200, 200, "#fde68a"],
			[100, 0, 200, colors.surface],
			[100, 200, 200, colors.accent],
		]);
		const tags = nodes(doc, id).map((node) => node.tag);
		expect(tags.lastIndexOf("rect")).toBeLessThan(tags.indexOf("path"));
		update({ cellFills: { [key(0, 0)]: null, [key(1, 0)]: null, [key(1, 1)]: null, [key(2, 1)]: null } });
		expect(behind(doc, id)).toEqual(plain);
	});
	it("give the words on an accent the colour for it, unless the table or the words have one", () => {
		const { doc, id, update } = setup({
			cells: [
				["a", "<c accent2>b</c>"],
				["c", "d"],
				["e", "f"],
			],
			cellFills: [
				["accent", "accent"],
				["accent3", "#fde68a"],
				["none", null],
			],
		});
		const { onAccent, text, accent2, muted } = colors;
		expect(inks(doc, id)).toEqual({ a: onAccent, b: accent2, c: onAccent, d: text, e: text, f: text });
		update({ color: "text" });
		expect(inks(doc, id)).toEqual({ a: text, b: accent2, c: text, d: text, e: text, f: text });
		update({ color: "muted" });
		expect(inks(doc, id).a).toBe(muted);
		update({ color: null });
		expect(inks(doc, id).a).toBe(onAccent);
	});
	it("are the background that the contrast is checked against", () => {
		const dark = (cellFills: unknown, more = {}) =>
			setup({ cellFills, color: "#ffffff", headerRow: false, cells: [["a"]], ...more }).findings.filter(
				(entry) => entry.kind === "contrast",
			);
		expect(dark([[null]])).toHaveLength(1);
		expect(dark([["#000000"]])).toEqual([]);
		expect(dark([["#ffff00"]])[0]!.message).toContain("on #ffff00");
		// "none" in a header shows what is behind the table.
		expect(dark([["none"]], { headerRow: true })[0]!.message).toContain(`on ${colors.bg}`);
		expect(dark([["#ffff00"]], { opacity: 0.5 })).toEqual([]);
		expect(
			setup({
				cellFills: [
					["accent", "accent"],
					[null, null],
					[null, null],
				],
			}).findings,
		).toEqual([]);
	});
	it("go to PowerPoint as fills of the cells, with the same ink", async () => {
		const { doc } = setup({
			banded: true,
			cellFills: [
				["accent", "none"],
				[null, "#fde68a"],
				["none", null],
			],
		});
		const bytes = await exportPptx(readDeck(doc), async () => ({ bytes: new Uint8Array(), mimeType: "image/png" }));
		expect(packageProblems(bytes)).toEqual([]);
		const xml = strFromU8(unzipSync(bytes)["ppt/slides/slide2.xml"]!);
		const cells = [...xml.matchAll(/<a:tc>.*?<\/a:tc>/g)].map(([cell]) => ({
			fill: cell.match(/<\/a:lnB>(.*?)<\/a:tcPr>/)![1],
			ink: cell.match(/<a:rPr.*?<a:solidFill>(.*?)<\/a:solidFill>/)![1],
		}));
		const scheme = (name: string) => `<a:schemeClr val="${name}"/>`;
		const solid = (color: string) => `<a:solidFill>${color}</a:solidFill>`;
		expect(cells.map((cell) => cell.fill)).toEqual([
			solid(scheme("accent1")),
			"<a:noFill/>",
			"<a:noFill/>",
			solid('<a:srgbClr val="FDE68A"/>'),
			"<a:noFill/>",
			solid(scheme("bg2")),
		]);
		expect(cells[0]!.ink).not.toBe(scheme("tx1"));
		expect(cells.slice(1).map((cell) => cell.ink)).toEqual(Array(5).fill(scheme("tx1")));
	});
});

describe("fills of cells in the document", () => {
	it("are both kept when two people fill different cells at once, also the first ones of a table", () => {
		const { doc, id, key, grid } = setup();
		const other = fork(doc);
		setCellFills(findElement(contentOf(doc), id).el, { [key(0, 0)]: "accent" });
		setCellFills(findElement(contentOf(other), id).el, { [key(1, 1)]: "none" });
		sync(doc, other);
		expect(grid()).toEqual([
			["accent", null],
			[null, "none"],
			[null, null],
		]);
	});
	it.each(["rows", "cols"] as const)("go away with their %s, also when one is filled at that moment", (kind) => {
		const { doc, id, key, table, map } = setup({
			cellFills: [
				["accent", "accent2"],
				["accent3", "accent4"],
				[null, null],
			],
		});
		const other = fork(doc);
		const gone = table()[kind][0]!.id;
		setCellFills(findElement(contentOf(other), id).el, { [key(0, 0)]: "line" });
		const kept = kind === "rows" ? { [key(1, 0)]: "accent3", [key(1, 1)]: "accent4" } : { [key(0, 1)]: "accent2", [key(1, 1)]: "accent4" };
		deleteEntry(map(), kind, gone);
		expect(Object.fromEntries(map().get("cellFills"))).toEqual(kept);
		sync(doc, other);
		expect(table().cellFills).toEqual(kept);
		expect(validateDeck(doc)).toEqual([]);
	});
	it("go away with delete_row and delete_col", () => {
		const { doc, id, key, rev, map } = setup({
			cellFills: [
				["accent", "accent2"],
				["accent3", "accent4"],
				[null, null],
			],
		});
		const left = key(1, 1);
		ok(doc, [{ op: "delete_row", id, row: key(0, 0).split(":")[0], base: rev() }]);
		ok(doc, [{ op: "delete_col", id, col: key(0, 0).split(":")[1], base: rev() }]);
		expect(Object.fromEntries(map().get("cellFills"))).toEqual({ [left]: "accent4" });
	});
	it("are copied, and the copy has its own", () => {
		const fills = [
			["accent", "none"],
			[null, "#fde68a"],
			[null, null],
		];
		const { doc, id, slide, grid } = setup({ cellFills: fills });
		const clip = JSON.parse(JSON.stringify(copyElements(contentOf(doc), slide, [id])));
		const [pasted] = pasteElements(contentOf(doc), firstSlide(doc).id, clip);
		const { created } = ok(doc, [{ op: "duplicate", ids: [id] }]);
		const page = duplicateSlide(contentOf(doc), slide);
		const copies = [pasted!, Object.values(created)[0]!, readDeck(doc).slides.find((entry) => entry.id === page)!.elements[0]!.id];
		for (const copy of copies) {
			const there = at(doc, copy);
			expect(there.grid()).toEqual(fills);
			there.update({ cellFills: { [there.key(0, 0)]: "accent5" } });
			expect(there.grid()[0]).toEqual(["accent5", "none"]);
		}
		expect(grid()).toEqual(fills);
	});
	it("come back with an old state", () => {
		const { doc, update, key, grid } = setup({
			cellFills: [
				["accent", null],
				[null, null],
				[null, null],
			],
		});
		const before = fork(doc);
		update({ cellFills: { [key(0, 0)]: null, [key(1, 0)]: "line" } });
		restoreDeck(doc, before);
		expect(grid()).toEqual([
			["accent", null],
			[null, null],
			[null, null],
		]);
	});
	it("are reported when no reader knows the colour", () => {
		const { doc, id, key, map } = setup({
			cellFills: [
				["none", null],
				[null, null],
				[null, null],
			],
		});
		expect(validateDeck(doc)).toEqual([]);
		map().get("cellFills").set(key(1, 0), "blue");
		expect(validateDeck(doc)).toEqual([{ target: id, message: 'Unknown colour "blue"' }]);
	});
	it("are none in a table from before, which reads as it did and can be filled", () => {
		const { doc, id, table, update, key, grid, map, rev } = old({ banded: true });
		expect(table().cellFills).toEqual({});
		expect(behind(doc, id).map(([, x, width]) => [x, width])).toEqual([
			[0, 400],
			[0, 400],
		]);
		expect(readForAgent(doc)).not.toContain("cellFills");
		expect(slideMarkup(readDeck(doc), readDeck(doc).slides[1]!, { asset: () => null })).toContain(">a<");
		const before = rev();
		update({ cellFills: { [key(0, 0)]: null } });
		ok(doc, [{ op: "delete_row", id, row: key(2, 0).split(":")[0], base: rev() }]);
		expect(map().has("cellFills")).toBe(false);
		expect(rev().split(".")[2]).toBe(before.split(".")[2]);
		update({ cellFills: { [key(0, 0)]: "accent" } });
		expect(grid()).toEqual([
			["accent", null],
			[null, null],
		]);
	});
	it("can still be read and changed after a client without the field has pasted them as a plain object", () => {
		const { map, update, key, grid, table } = setup();
		map().set("cellFills", { [key(0, 0)]: "accent", [key(1, 0)]: "none" });
		expect(grid()).toEqual([
			["accent", null],
			["none", null],
			[null, null],
		]);
		update({ cellFills: { [key(0, 0)]: null, [key(2, 1)]: "line" } });
		expect(grid()).toEqual([
			[null, null],
			["none", null],
			[null, "line"],
		]);
		deleteEntry(map(), "rows", table().rows[1]!.id);
		expect(grid()).toEqual([
			[null, null],
			[null, "line"],
		]);
		expect(plainText(table().cells[key(0, 0)]!)).toBe("a");
	});
});
