import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import {
	cellText,
	contentOf,
	elementRev,
	findElement,
	fromMarkup,
	type Op,
	plainText,
	readDeck,
	readForAgent,
	replaceText,
	richToMarkup,
	setBox,
	slideRev,
	findSlide,
} from "../src/index.ts";
import { applyOps, deck, element, elementCount, firstSlide, textOf, ytext } from "./helpers.ts";

const ok = (doc: Y.Doc, ops: Op[]) => {
	const result = applyOps(doc, ops);
	if (!result.ok) throw new Error(result.error);
	return result;
};
const rev = (doc: Y.Doc, id: string): string => elementRev(findElement(contentOf(doc), id).el);

describe("markup", () => {
	it("reads back what it writes", () => {
		for (const source of [
			"plain",
			"**bold** and *italic* and `code`",
			"- one\n  - two\n1. three",
			"<center>middle",
			"<c accent>x</c> <size 24>big</size> <u>u</u> <s>s</s>",
			"[link **bold**](https://pika.dev/a_b)",
			"**a *b* c**",
			"中文，**粗体**",
			"",
			"a\n\nb",
		]) {
			const rich = fromMarkup(source);
			expect(fromMarkup(richToMarkup(rich))).toEqual(rich);
		}
	});
	it("reads back any mix of attributes", () => {
		const pool = [
			{ bold: true },
			{ italic: true },
			{ font: "mono" },
			{ color: "accent" },
			{ underline: true },
			{ link: "https://a.b/c" },
		] as const;
		for (let i = 0; i < 2000; i += 1) {
			const runs = Array.from({ length: 4 }, (_, j) => ({
				text: ["a", " b", "*", "中 "][(i + j) % 4]!,
				attrs: Object.assign({}, ...pool.filter(() => Math.random() < 0.35)),
			}));
			const rich = fromMarkup(richToMarkup([{ runs, attrs: {} }]));
			expect(fromMarkup(richToMarkup(rich))).toEqual(rich);
			expect(plainText(rich)).toBe(runs.map((run) => run.text).join(""));
		}
	});
	it("keeps characters that look like marks", () => {
		for (const text of ["2 * 3 * 4", "a < b", "[x]", "- not a list", "1. no", "back\\slash", "`", "<u>"]) {
			const rich = [{ runs: [{ text, attrs: {} }], attrs: {} }];
			expect(plainText(fromMarkup(richToMarkup(rich)))).toBe(text);
			expect(fromMarkup(richToMarkup(rich))).toEqual(rich);
		}
	});
	it("takes a mark without its partner as text", () => {
		expect(plainText(fromMarkup("5 ** 2 and <size 24> x"))).toBe("5 ** 2 and <size 24> x");
	});
});

describe("stale edits", () => {
	const table = (doc: Y.Doc) => {
		const slide = firstSlide(doc).id;
		const { created } = ok(doc, [
			{
				op: "add",
				slide,
				as: "$t",
				element: {
					type: "table",
					x: 0,
					y: 0,
					w: 400,
					h: 100,
					cells: [
						["a", "b"],
						["c", "d"],
					],
				},
			},
		]);
		return element(doc, created.$t!) as any;
	};
	const boxes = (doc: Y.Doc) =>
		Object.values(
			ok(
				doc,
				["$a", "$b"].map((as, i) => ({
					op: "add",
					slide: firstSlide(doc).id,
					as,
					element: { type: "shape", x: 100 + i * 200, y: 500 + i * 50, w: 80, h: 80, text: as },
				})),
			).created,
		);
	it("do not delete a row or column that somebody wrote in", () => {
		const doc = deck();
		const { id, rows, cols } = table(doc);
		for (const op of [
			{ op: "delete_row", id, row: rows[1].id },
			{ op: "delete_col", id, col: cols[1].id },
		]) {
			expect(applyOps(doc, [op])).toMatchObject({ ok: false, code: "expected_required" });
			const base = rev(doc, id);
			cellText(findElement(contentOf(doc), id).el, `${rows[1].id}:${cols[1].id}`).insert(0, "new ");
			expect(applyOps(doc, [{ ...op, base }])).toMatchObject({
				ok: false,
				code: "conflict",
				details: { conflicts: [{ address: id, field: "content" }] },
			});
		}
		ok(doc, [{ op: "delete_row", id, row: rows[1].id, base: rev(doc, id) }]);
		expect((element(doc, id) as any).rows).toHaveLength(1);
	});
	it("do not arrange what somebody moved meanwhile", () => {
		const doc = deck();
		const [a, b] = boxes(doc) as [string, string];
		const op = { op: "arrange", ids: [a, b], how: "top" };
		expect(applyOps(doc, [op])).toMatchObject({ ok: false, code: "expected_required" });
		const base = { [a]: rev(doc, a), [b]: rev(doc, b) };
		replaceText(ytext(doc, a), 0, 0, "text does not matter ", {});
		ok(doc, [{ ...op, base }]);
		setBox(contentOf(doc), b, { y: 600 });
		expect(applyOps(doc, [{ ...op, base }])).toMatchObject({
			ok: false,
			code: "conflict",
			details: { conflicts: [{ address: b, field: "place" }] },
		});
	});
	it("do not delete a group with a member that somebody changed, or move one with a member that somebody moved", () => {
		const doc = deck();
		const [a, b] = boxes(doc) as [string, string];
		const { created } = ok(doc, [{ op: "group", ids: [a, b], as: "$g" }]);
		const id = created.$g!;
		const base = rev(doc, id);
		replaceText(ytext(doc, a), 0, 0, "new ", {});
		expect(applyOps(doc, [{ op: "delete", ids: [id], base }])).toMatchObject({
			ok: false,
			code: "conflict",
			details: { conflicts: [{ field: "content" }] },
		});
		setBox(contentOf(doc), a, { x: 5 });
		expect(applyOps(doc, [{ op: "update", id, base, set: { x: 9 } }])).toMatchObject({ ok: false, code: "conflict" });
	});
	it("do not replace a theme that somebody changed", () => {
		const doc = deck();
		const base = () => readForAgent(doc).match(/^deck .* rev=(\S+)/)![1]!;
		expect(applyOps(doc, [{ op: "theme", id: "ink" }])).toMatchObject({ ok: false, code: "expected_required" });
		const old = base();
		ok(doc, [{ op: "theme", colors: { accent: "#123456" }, base: old }]);
		expect(applyOps(doc, [{ op: "theme", id: "ink", base: old }])).toMatchObject({
			ok: false,
			code: "conflict",
			details: { conflicts: [{ address: "theme" }] },
		});
		ok(doc, [{ op: "theme", id: "ink", base: base() }]);
		expect(readDeck(doc).theme.id).toBe("ink");
	});
	it("compare a base also where none is needed", () => {
		const doc = deck("one two");
		const { id } = firstSlide(doc).elements[0]!;
		const base = rev(doc, id);
		replaceText(ytext(doc, id), 0, 0, "zero ", {});
		expect(applyOps(doc, [{ op: "replace_text", id, find: "two", replace: "2", base }])).toMatchObject({ ok: false, code: "conflict" });
		ok(doc, [{ op: "replace_text", id, find: "two", replace: "2" }]);
		const t = table(doc);
		const old = rev(doc, t.id);
		ok(doc, [{ op: "add_col", id: t.id, cells: ["x"] }]);
		expect(applyOps(doc, [{ op: "add_row", id: t.id, cells: ["1", "2"], base: old }])).toMatchObject({ ok: false, code: "conflict" });
	});
	it("need no base for what the same batch made", () => {
		const doc = deck();
		ok(doc, [
			{ op: "add_slide", as: "$s", layout: "blank" },
			{ op: "add", slide: "$s", as: "$t", element: { type: "table", x: 0, y: 0, w: 400, h: 100, cells: [["a"], ["b"]] } },
			{ op: "add_row", id: "$t", as: "$r" },
			{ op: "delete_row", id: "$t", row: "$r" },
			{ op: "arrange", ids: ["$t"], how: "center" },
		]);
	});
});

describe("operations", () => {
	it("makes a slide from a layout without coordinates, and leaves no empty placeholders", () => {
		const doc = deck();
		const result = ok(doc, [
			{ op: "add_slide", as: "$s", layout: "two", content: { title: "Sync", left: "- a\n- b" }, notes: "Say hello" },
		]);
		const slide = readDeck(doc).slides[1]!;
		expect(slide.id).toBe(result.created.$s);
		expect(slide.elements.map((el) => el.ph)).toEqual(["title", "left"]);
		expect(slide.notes).toBe("Say hello");
		expect(result.findings).toEqual([]);
	});
	it("names placeholders of a new slide for the operations after it, filled or not", () => {
		const doc = deck();
		const { created } = ok(doc, [
			{
				op: "add_slide",
				as: "$s",
				layout: "image",
				content: { body: "Filled" },
				placeholders: { title: "$t", body: "$b", image: "$i" },
				elements: [{ as: "$l", type: "line", from: "$t.bottom", to: "$b.top" }],
			},
			{ op: "update", id: "$t", set: { text: "Later" } },
			{ op: "update", id: "$t", set: { size: 50, color: "accent" } },
			{ op: "update", id: "$i", set: { asset: "a_1", fit: "contain" } },
			{ op: "replace_text", id: "$b", find: "Filled", replace: "Changed" },
		]);
		expect(Object.keys(created)).toEqual(["$s", "$t", "$b", "$i", "$l"]);
		expect(element(doc, created.$t!)).toMatchObject({ ph: "title", style: { size: 50, color: "accent" }, inherited: true });
		expect([textOf(doc, created.$t!), textOf(doc, created.$b!)]).toEqual(["Later", "Changed"]);
		expect(element(doc, created.$i!)).toMatchObject({ ph: "image", asset: "a_1", fit: "contain" });
		expect(element(doc, created.$l!)).toMatchObject({ from: { el: created.$t }, to: { el: created.$b } });
	});
	it("keeps a named placeholder that stays empty, and only that", () => {
		const doc = deck();
		const { created, findings } = ok(doc, [{ op: "add_slide", layout: "two", placeholders: { right: "$r" } }]);
		expect(readDeck(doc).slides[1]!.elements.map((el) => [el.id, el.ph])).toEqual([[created.$r, "right"]]);
		expect(findings).toMatchObject([{ kind: "empty", element: created.$r }]);
	});
	it("refuses names for placeholders that are no names, or that the layout does not have", () => {
		const doc = deck();
		const error = (placeholders: unknown, content?: object) => {
			const result = applyOps(doc, [{ op: "add_slide", layout: "two", content, placeholders }]);
			return result.ok ? null : result.error;
		};
		expect(error({ body: "$b" })).toBe('Operation 0 (add_slide): Layout "two" has no placeholder "body". It has: title, left, right');
		expect(error(undefined, { body: "x" })).toBe(error({ body: "$b" }));
		expect(error({ title: "t" })).toMatch(/"as" must be a name that starts with "\$"/);
		for (const wrong of [["$t"], "$t", null, 5, { title: 5 }, { title: null }])
			expect(error(wrong)).toMatch(/"placeholders" must be an object of names/);
		// As with "as": the last one that takes a name has it.
		const { created } = ok(doc, [{ op: "add_slide", as: "$x", layout: "two", placeholders: { title: "$x", left: "$x" } }]);
		expect(element(doc, created.$x!).ph).toBe("left");
	});
	it("reports the second of two agents that replace one title, and changes nothing", () => {
		const doc = deck("Old");
		const id = firstSlide(doc).elements[0]!.id;
		const base = rev(doc, id);
		ok(doc, [{ op: "update", id, base, set: { text: "From A" } }]);
		const result = applyOps(doc, [
			{ op: "add_slide", layout: "blank" },
			{ op: "update", id, base, set: { text: "From B" } },
		]);
		expect(result).toMatchObject({ ok: false, code: "conflict", details: { conflicts: [{ address: id, field: "content" }] } });
		expect(textOf(doc, id)).toBe("From A");
		expect(readDeck(doc).slides).toHaveLength(1);
	});
	it("does not call it a conflict when the owner only moved the element", () => {
		const doc = deck("Old");
		const id = firstSlide(doc).elements[0]!.id;
		const base = rev(doc, id);
		setBox(contentOf(doc), id, { x: 5 });
		ok(doc, [{ op: "update", id, base, set: { text: "New" } }]);
		expect(element(doc, id).x).toBe(5);
		expect(applyOps(doc, [{ op: "update", id, base, set: { x: 9 } }])).toMatchObject({
			ok: false,
			code: "conflict",
			details: { conflicts: [{ field: "place" }] },
		});
	});
	it("refuses to delete a slide whose text changed after it was read, or one that is gone", () => {
		const doc = deck("Old");
		const slide = firstSlide(doc);
		const base = slideRev(findSlide(contentOf(doc), slide.id));
		replaceText(ytext(doc, slide.elements[0]!.id), 0, 0, "x", {});
		expect(applyOps(doc, [{ op: "delete_slide", slide: slide.id, base }])).toMatchObject({
			ok: false,
			code: "conflict",
			details: { conflicts: [{ field: "elements" }] },
		});
		expect(applyOps(doc, [{ op: "delete_slide", slide: "s_none", base }])).toMatchObject({ ok: false, code: "address_not_found" });
	});
	it("asks for the rev when it is missing", () => {
		const doc = deck();
		const id = firstSlide(doc).elements[0]!.id;
		expect(applyOps(doc, [{ op: "update", id, set: { text: "x" } }])).toMatchObject({
			ok: false,
			error: expect.stringMatching(/"base" is missing/),
		});
	});
	it("applies all operations or none, in one transaction with the origin", () => {
		const doc = deck();
		const before = JSON.stringify(readDeck(doc));
		let updates = 0;
		const origins: unknown[] = [];
		doc.on("update", (_: Uint8Array, origin: unknown) => {
			updates += 1;
			origins.push(origin);
		});
		const slide = firstSlide(doc).id;
		const bad = applyOps(doc, [
			{ op: "add", slide, element: { type: "text", x: 0, y: 0, w: 100, h: 50, text: "a" } },
			{ op: "add", slide, element: { type: "text", x: 0, y: 0, w: 100, h: 50, text: "a", colour: "red" } },
		]);
		expect(bad).toMatchObject({ ok: false, details: { op: 1 }, error: expect.stringMatching(/"colour" is not a field of text/) });
		expect([updates, JSON.stringify(readDeck(doc))]).toEqual([0, before]);
		ok(doc, [{ op: "add_slide" }, { op: "add_slide" }]);
		expect([updates, origins]).toEqual([1, ["agent"]]);
	});
	it("connects things made in the same batch", () => {
		const doc = deck();
		const slide = firstSlide(doc).id;
		ok(doc, [
			{ op: "add", slide, as: "$a", element: { type: "shape", shape: "roundRect", x: 100, y: 500, w: 160, h: 80, text: "A" } },
			{ op: "add", slide, as: "$b", element: { type: "shape", x: 500, y: 500, w: 160, h: 80, text: "B" } },
			{ op: "add", slide, element: { type: "line", from: "$a.right", to: "$b.left", endArrow: true } },
			{ op: "arrange", ids: ["$a", "$b"], how: "row", gap: 40 },
		]);
		expect(firstSlide(doc).elements.at(-1)).toMatchObject({ type: "line", p1: [260, 540], p2: [300, 540] });
	});
	it("replaces a phrase, and says when it is not unique", () => {
		const doc = deck("one two one");
		const id = firstSlide(doc).elements[0]!.id;
		ok(doc, [{ op: "replace_text", id, find: "two", replace: "2" }]);
		expect(textOf(doc, id)).toBe("one 2 one");
		expect(applyOps(doc, [{ op: "replace_text", id, find: "one", replace: "1" }])).toMatchObject({
			ok: false,
			error: expect.stringMatching(/more than once/),
		});
	});
	it("edits tables and charts", () => {
		const doc = deck();
		const slide = firstSlide(doc).id;
		const { created } = ok(doc, [
			{
				op: "add",
				slide,
				as: "$t",
				element: {
					type: "table",
					x: 0,
					y: 0,
					w: 400,
					h: 100,
					cells: [
						["a", "b"],
						["1", "2"],
					],
				},
			},
			{ op: "add_row", id: "$t", cells: ["3", "**4**"] },
			{
				op: "add",
				slide,
				as: "$c",
				element: {
					type: "chart",
					chart: "line",
					x: 0,
					y: 0,
					w: 400,
					h: 200,
					data: { categories: ["x", "y"], series: [{ name: "s", values: [1, null] }] },
				},
			},
		]);
		const table = element(doc, created.$t!) as any;
		expect(table.rows).toHaveLength(3);
		const before = (element(doc, created.$c!) as any).series[0].id;
		ok(doc, [
			{
				op: "update",
				id: created.$c,
				base: rev(doc, created.$c!),
				set: {
					data: {
						categories: ["x", "z"],
						series: [
							{ name: "s", values: [5, 6] },
							{ name: "t", values: [7, 8] },
						],
					},
				},
			},
		]);
		const chart = element(doc, created.$c!) as any;
		expect(chart.series[0].id).toBe(before);
		expect(chart.cats.map((cat: any) => cat.label)).toEqual(["x", "z"]);
		expect(Object.values(chart.vals).sort()).toEqual([5, 6, 7, 8]);
	});
	it("rejects unsafe links and unknown colours", () => {
		const doc = deck();
		expect(applyOps(doc, [{ op: "add_slide", content: { title: "[x](javascript:alert)" } }])).toMatchObject({
			ok: false,
			error: expect.stringMatching(/must start with https/),
		});
		expect(applyOps(doc, [{ op: "add_slide", bg: "blue" }])).toMatchObject({ ok: false, error: expect.stringMatching(/#rrggbb/) });
	});
	it("prints a slide with ids, places, revs and text", () => {
		const doc = deck("Hello **x**");
		const slide = firstSlide(doc);
		const text = readForAgent(doc, { slides: [slide.id] });
		expect(text).toContain(
			`${slide.elements[0]!.id} text ph=title x=96 y=176 w=1088 h=184 (from layout) rev=${rev(doc, slide.elements[0]!.id)}`,
		);
		expect(text).toContain("| Hello \\*\\*x\\*\\*");
		expect(readForAgent(doc, { outline: true })).toMatch(/1\. Hello/);
		expect(elementCount(doc, slide.id)).toBe(2);
	});
});
