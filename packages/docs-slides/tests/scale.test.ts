import type { AgentOp } from "@pika/documents";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
	ARRANGEMENTS,
	checkDeck,
	contentOf,
	elementRev,
	type Finding,
	findElement,
	MAX_FINDINGS,
	type Op,
	readDeck,
	runOps,
	type SlideElement,
	slidesModule,
} from "../src/index.ts";
import { Sheet } from "../src/model/sheet.ts";
import { applyOps, deck, fork } from "./helpers.ts";

/** Work is counted and not timed: how many fields of the document are read. */
function fieldsRead(run: () => void): number {
	const spy = vi.spyOn(Y.Map.prototype, "get");
	try {
		run();
		return spy.mock.calls.length;
	} finally {
		spy.mockRestore();
	}
}
const revIn = (doc: Y.Doc, id: string): string => elementRev(findElement(contentOf(doc), id).el);
const seeded = (seed: number) => {
	let s = seed;
	return () => {
		s = (s * 48271) % 2147483647;
		return s / 2147483647;
	};
};

describe("an edit of many operations", () => {
	const SLIDES = 6;
	const EACH = 40;
	const filled = () => {
		const doc = deck();
		const elements = Array.from({ length: EACH }, (_, i) => ({ type: "text", x: 10 * i, y: 10 * i, w: 90, h: 40, text: `Text ${i}` }));
		runOps(
			doc,
			Array.from({ length: SLIDES }, (_, i) => ({ op: "add_slide", as: `$${i}`, layout: "blank", elements })),
		);
		const slides = readDeck(doc).slides.slice(1);
		return { doc, slides: slides.map((slide) => slide.id), ids: slides.flatMap((slide) => slide.elements.map((el) => el.id)) };
	};
	const kinds: Record<string, (id: string, base: string, i: number, slide: string) => Op[]> = {
		"updates of text": (id, base, i) => [{ op: "update", id, base, set: { text: `Other ${i}` } }],
		"updates of a style": (id, base) => [{ op: "update", id, base, set: { color: "accent" } }],
		"updates of a place": (id, base, i) => [{ op: "update", id, base, set: { x: i, w: 120 } }],
		deletions: (id, base) => [{ op: "delete", ids: [id], base }],
		"moves in the stack": (id) => [{ op: "stack", ids: [id], to: "front" }],
		arrangements: (id, base) => [{ op: "arrange", ids: [id], how: "center", base }],
		copies: (id) => [{ op: "duplicate", ids: [id], dx: 5 }],
		"tables that come, and fills of their cells": (_id, _base, i, slide) => [
			{
				op: "add",
				slide,
				as: `$t${i}`,
				element: { type: "table", x: 1, y: 1, w: 90, h: 50, cells: [["a", "b"]], cellFills: [["accent", null]] },
			},
			{ op: "update", id: `$t${i}`, set: { cellFills: [[null, "none"]] } },
		],
		"shapes and lines that come, change, are grouped and go": (id, _, i, slide) => [
			{ op: "add", slide, as: `$a${i}`, element: { type: "shape", x: 1, y: 1, w: 50, h: 50 } },
			{ op: "add", slide, as: `$l${i}`, element: { type: "line", from: `$a${i}.left`, to: `${id}.right` } },
			{ op: "update", id: `$l${i}`, set: { to: null } },
			{ op: "group", ids: [`$a${i}`, `$l${i}`], as: `$g${i}` },
			{ op: "update_slide", slide: "$own", notes: `${i}` },
			{ op: "ungroup", id: `$g${i}` },
			{ op: "delete", ids: [`$a${i}`] },
		],
	};
	it.each(Object.keys(kinds))("costs as much for each operation as a short one: %s", (kind) => {
		const cost = (count: number): number => {
			const { doc, slides, ids } = filled();
			const ops = ids.slice(0, count).flatMap((id, i) => kinds[kind]!(id, revIn(doc, id), i, slides[Math.floor(i / EACH)]!));
			ops.unshift({ op: "add_slide", as: "$own", layout: "blank" });
			return fieldsRead(() => doc.transact(() => slidesModule.apply(doc, ops as never)));
		};
		const [small, middle, large] = [cost(60), cost(120), cost(240)];
		// Reading the 240 elements of the deck once takes more than 6000 fields.
		expect((middle - small) / 60).toBeLessThan(450);
		expect((large - middle) / 120).toBeLessThan(450);
	});
	it("reads the deck once for all conflicts", () => {
		const { doc, ids } = filled();
		const cost = (count: number) =>
			fieldsRead(() => {
				const ops = ids.slice(0, count).map((id) => ({ op: "delete", ids: [id], base: "a.b.c" }));
				expect(() => runOps(doc, ops)).toThrow(/Nothing was changed/);
			});
		expect((cost(200) - cost(100)) / 100).toBeLessThan(300);
	});
	it("still names the operation that is wrong", () => {
		const { doc, ids } = filled();
		const ops: Op[] = ids.map((id) => ({ op: "update", id, base: revIn(doc, id), set: { color: "accent" } }));
		const wrong = [...ops.slice(0, 101), { op: "ungroup", id: ids[0] }, ...ops.slice(101)];
		expect(applyOps(doc, wrong)).toMatchObject({
			ok: false,
			error: `Operation 101 (ungroup): "${ids[0]}" is not a group`,
			details: { op: 101 },
		});
	});
});

describe("many operations in one edit and one edit for each", () => {
	it("lead to the same deck", () => {
		let ran = 0;
		for (let seed = 1; seed <= 25; seed += 1) {
			const pick = seeded(seed * 1013);
			const int = (n: number): number => Math.floor(pick() * n);
			const one = deck();
			const shape = () => ({ type: "shape", x: int(900), y: int(500), w: 50 + int(200), h: 40 + int(100), text: "Card" });
			const { slides } = runOps(one, [{ op: "add_slide", layout: "blank", elements: Array.from({ length: 6 }, shape) }], seeded(5));
			const slide = slides[0]!;
			const all = fork(one);
			const names = new Map<string, string>();
			const start = new Map(readDeck(one).slides[1]!.elements.map((el) => [el.id, revIn(one, el.id)]));
			const batch: Op[] = [];
			const random = seeded(seed);
			for (let i = 0; i < 40; i += 1) {
				const { elements } = readDeck(one).slides[1]!;
				const some = (test: (el: SlideElement) => boolean): string | undefined => {
					const list = elements.filter(test);
					return list[int(list.length)]?.id;
				};
				const [box, other] = [some((el) => el.type === "shape"), some((el) => el.type === "shape")];
				const [any, more] = [some(() => true), some(() => true)];
				const line = some((el) => el.type === "line");
				const group = some((el) => el.type === "group");
				if (!box || !any) break;
				const op: Op = [
					{ op: "add", slide, as: `$a${i}`, element: shape() },
					{ op: "add", slide, as: `$a${i}`, element: { type: "line", from: `${box}.right`, to: `${other}.left` } },
					{ op: "update", id: any, set: { x: int(900), y: int(500), w: 60 + int(300) } },
					{ op: "update", id: group ?? any, set: { x: int(900), w: 60 + int(300) } },
					{ op: "update", id: line ?? box, set: line ? { from: null, to: `${other}.top` } : { text: "Other words" } },
					{ op: "delete", ids: [any] },
					{ op: "stack", ids: [any, more], to: ["front", "back", "forward", "backward"][int(4)] },
					{ op: "group", ids: [any, more], as: `$a${i}` },
					{ op: "ungroup", id: group ?? any },
					{ op: "arrange", ids: [any, more], how: ARRANGEMENTS[int(ARRANGEMENTS.length)] },
				][int(10)]!;
				const ids = op.id === undefined ? ((op.ids as string[] | undefined) ?? []) : [op.id as string];
				const base = (rev: (id: string) => string | undefined) =>
					op.id === undefined ? Object.fromEntries(ids.map((id) => [id, rev(id)])) : rev(op.id as string);
				const alone = { ...op, base: base((id) => revIn(one, id)) };
				try {
					runOps(fork(one), [alone], seeded(1));
				} catch {
					continue;
				}
				for (const [name, id] of Object.entries(runOps(one, [alone], random).created)) names.set(id, name);
				const named = JSON.parse(JSON.stringify(op), (_, value) =>
					typeof value === "string" ? value.replace(/^e_\w+/, (id) => names.get(id) ?? id) : value,
				) as Op;
				batch.push({ ...named, base: base((id) => start.get(id)) });
			}
			runOps(all, batch, seeded(seed));
			ran += batch.length;
			expect(readDeck(all), `seed ${seed}`).toEqual(readDeck(one));
		}
		expect(ran).toBeGreaterThan(400);
	});
});

describe("the index of a slide", () => {
	it("notices a write that went past it", () => {
		const doc = deck();
		const slide = () => readDeck(doc).slides[0]!;
		const sheet = new Sheet(contentOf(doc), slide().id);
		const ids = [1, 2, 3].map(() => sheet.insert({ type: "shape", pos: [0, 0], size: [50, 50] }));
		sheet.group(ids.slice(0, 2));
		sheet.restack([ids[2]!], "back");
		sheet.confirm(slide());
		findElement(contentOf(doc), ids[0]!).el.delete("parent");
		expect(() => sheet.confirm(slide())).toThrow(/past its sheet/);
	});
});

describe("a check with a limit", () => {
	const text = (more: object = {}) => ({ type: "text", x: 100, y: 100, w: 300, h: 60, text: "Words", ...more });
	const filled = (elements: object[]) => {
		const doc = deck();
		const result = applyOps(doc, [{ op: "add_slide", as: "$s", layout: "blank", elements }]);
		if (!result.ok) throw new Error(result.error);
		return { doc, ...result };
	};
	const keys = (findings: Finding[]) => findings.map((entry) => JSON.stringify(entry));

	it("gives some of each kind, in the order of the whole list, and says that there are more", () => {
		const { doc, findings, moreFindings } = filled([
			...Array.from({ length: 60 }, () => text()),
			text({ x: 600, h: 20, text: "word ".repeat(60) }),
			text({ x: 1240, y: 600, w: 100 }),
			text({ x: 600, y: 600, size: 7 }),
		]);
		expect(moreFindings).toBe(true);
		expect(findings).toHaveLength(MAX_FINDINGS);
		expect(new Set(findings.map((entry) => entry.kind))).toEqual(new Set(["overlap", "overflow", "off-slide", "small-text"]));
		const whole = keys(checkDeck(readDeck(doc)));
		const at = keys(findings).map((entry) => whole.indexOf(entry));
		expect(at[0]).toBeGreaterThanOrEqual(0);
		expect(at).toEqual([...at].sort((a, b) => a - b));
	});
	it("gives the whole list when that is short enough", () => {
		const { doc, slides, findings, moreFindings } = filled([text(), text(), text({ size: 7 }), text({ x: -50 })]);
		expect(findings.length).toBeGreaterThan(4);
		expect([findings, moreFindings]).toEqual([checkDeck(readDeck(doc), slides), false]);
		expect(checkDeck(readDeck(doc), slides, { limit: findings.length })).toEqual(findings);
	});
	it("says so in the last line of an edit and of a reading, and only then", () => {
		const doc = deck();
		const add = (as: string, count: number): AgentOp[] => [
			{ op: "add_slide", as, layout: "blank", elements: Array.from({ length: count }, () => text()) },
		];
		const last = (output: string) => output.split("\n").at(-1);
		expect(slidesModule.apply(doc, add("$a", 10)).output).not.toMatch(/more problems/);
		expect(last(slidesModule.apply(doc, add("$b", 12)).output)).toMatch(/^There are more problems than these 50\./);
		expect(last(slidesModule.read(doc, { maxBytes: 1e6, options: { check: true } }).content)).toMatch(/^There are more problems/);
	});
	it.each([
		["with words", {}],
		["that are empty", { type: "shape", text: "" }],
	])("compares little with 1000 elements on one spot, %s", (_, more) => {
		const { doc } = filled(Array.from({ length: 1000 }, () => text(more)));
		const work = { compared: 0 };
		checkDeck(readDeck(doc), undefined, { limit: MAX_FINDINGS, work });
		// All pairs would be 499,500.
		expect(work.compared).toBeLessThan(5000);
	});
});
