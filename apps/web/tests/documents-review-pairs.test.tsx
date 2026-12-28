// @vitest-environment jsdom
import { canvasReview } from "@pika/docs-canvas";
import type { Proposal, ProposalEdit, ProposalPart } from "@pika/documents";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ProposalCard } from "../src/documents/ProposalCard";

afterEach(cleanup);
type Pair = [string, string, string];
function card(parts: ProposalPart[]) {
	const edit: ProposalEdit = {
		id: "e",
		revision: 1,
		kind: "replaced",
		label: "Changes",
		state: "open",
		parts,
		...(parts.length === 1 && parts[0]),
	};
	const proposal: Proposal = {
		id: "p",
		document: { kind: "cloud", id: "d" },
		author: { kind: "agent", agent: { sessionId: "s", name: "Atlas" } },
		turnId: "t",
		createdAt: 1,
		updatedAt: 1,
		state: "open",
		edits: [edit],
	};
	return render(
		<ProposalCard primary proposal={proposal} edit={edit} actions={{ busy: false, ask: vi.fn(), decide: vi.fn() }} onReveal={vi.fn()} />,
	).container;
}

function check(root: HTMLElement, index: number, expected: Pair[]) {
	const row = root.querySelector<HTMLElement>(`[data-place-index="${index}"]`)!;
	const button = row.querySelector("button")!;
	const read = (node: Element, label: string) => {
		const values = [label, node.querySelector("del")?.textContent, node.querySelector("ins")?.textContent];
		expect(button.getAttribute("aria-label")).toContain(label + " · " + values[1] + " → " + values[2]);
		return values;
	};
	const closed = Array.from(row.querySelectorAll("[data-place-values]"), (node) =>
		read(node, (node.firstElementChild?.tagName === "DEL" ? row.querySelector("[data-place-name]") : node.firstElementChild)!.textContent!),
	);
	expect(closed.sort()).toEqual([...expected].sort());
	fireEvent.click(button);
	const opened = Array.from(root.querySelectorAll("[data-place-comparison]"), (node) => read(node, node.firstElementChild!.textContent!));
	expect(opened.sort()).toEqual([...expected].sort());
}

function model(deck: boolean, values: Pair[][], reverse: boolean) {
	const doc = new Y.Doc();
	const pages = new Y.Map<Y.Map<unknown>>();
	doc.getMap(deck ? "content" : "diagram").set(deck ? "slides" : "pages", pages);
	for (const [i, row] of values.entries()) {
		const page = new Y.Map<unknown>();
		pages.set("p" + i, page);
		page.set("order", "a" + i);
		const els = new Y.Map();
		for (const [name, , v] of reverse ? [...row].reverse() : row) {
			if (name === "Speaker notes") page.set("notes", new Y.Text(v + "\n"));
			else {
				page.set("els", els);
				const shape = new Y.Map();
				els.set("element", shape);
				shape.set("type", deck ? "text" : name === "Line" ? "edge" : "node");
				shape.set("text", new Y.Text(v + "\n"));
			}
		}
	}
	return doc;
}

it("keeps each proposal field with its own values in either patch order, when closed, opened and read aloud", () => {
	let seed = 29381;
	const number = () => String(90 + ((seed = (seed * 48271) % 2147483647) % 26));
	for (let trial = 0; trial < 12; trial++) {
		const rows: Pair[][] = Array.from({ length: 2 }, (_, i) => [
			["Text box", "120", trial ? number() : i ? "140" : "96"],
			["Speaker notes", "120", trial ? number() : i ? "96" : "140"],
		]);
		const before = model(
			true,
			rows.map((row) => row.map(([label, v]) => [label, v, v])),
			trial % 2 === 0,
		);
		const after = model(true, rows, trial % 2 !== 0);
		const engine = canvasReview("slides");
		const parts = engine.compare(before, after).map((p) => ({ ...p, ...engine.describe(before, p, false) }));
		const root = card(parts);
		rows.forEach((row, i) => check(root, i, row));
		cleanup();
	}
});
it("identifies every diagram label", () => {
	const rows: Pair[][] = [[["Line", "120", "140"]], [["Shape", "120", "96"]]];
	const before = model(
		false,
		rows.map((row) => row.map(([label, v]) => [label, v, v])),
		false,
	);
	const engine = canvasReview("diagram");
	const root = card(engine.compare(before, model(false, rows, false)).map((p) => ({ ...p, ...engine.describe(before, p, false) })));
	rows.forEach((row, i) => check(root, i, row));
});
it("reads each table record and column with its values", () => {
	const rows: Pair[] = [
		["East gate · Signups", "120", "140"],
		["Dock B · Signups", "120", "96"],
	];
	const root = card(
		rows.map(([label, a, b]) => ({
			key: label,
			kind: "replaced",
			label,
			anchor: { kind: "table.cell", label, data: { columnId: "col" }, quote: a },
			before: { text: a },
			after: { text: b },
		})),
	);
	for (const [index, pair] of rows.entries()) check(root, index, [pair]);
});

it.each(["slide", "diagram", "table.cell"])("scrolls the expanded %s place with its last difference and one Show less", (kind) => {
	const before = { text: "The entrance is on the left. ".repeat(16) + "Room C" };
	const after = { text: "The entrance is on the right. ".repeat(16) + "Room Q" };
	const part: ProposalPart = {
		key: "A",
		label: "Hall A",
		kind: "replaced",
		before,
		after,
		anchor: { kind, data: {}, label: "Hall A", quote: before.text },
		...(kind !== "table.cell" && { comparisons: ["Title", "Instructions"].map((label) => ({ label, before, after })) }),
	};
	const root = card([part, { ...part, key: "B", label: "Hall B" }]);
	fireEvent.click(root.querySelector("[data-place-key=A] button")!);
	const detail = root.querySelector<HTMLElement>("[data-place-detail]")!;
	expect(detail.lastElementChild?.textContent).toBe("Show more");
	fireEvent.click(detail.lastElementChild!);
	expect(detail.classList.contains("overflow-y-auto")).toBe(true);
	expect(detail.querySelector(".overflow-y-auto")).toBeNull();
	expect(detail.querySelectorAll("button")).toHaveLength(1);
	expect(detail.querySelectorAll("ins")[kind === "table.cell" ? 0 : 1]?.textContent).toBe(after.text);
	expect(detail.lastElementChild?.textContent).toBe("Show less");
	fireEvent.click(detail.lastElementChild!);
	expect(detail.lastElementChild?.textContent).toBe("Show more");
});

it("keeps a long place name to one line with the whole name in the tooltip and for screen readers", () => {
	const longName = "Slide 2 · Quarterly Infrastructure Capacity Planning and Cross-Regional Failover Readiness Review 2026 — Appendix B";
	const longTarget = "Very Long Element Name That Must Also Appear In Tooltip";
	const longField = "Very Long Field Label Above Comparison That Must Stay On One Line";
	const single: ProposalPart = {
		key: "s1",
		label: longName,
		targets: [longTarget],
		kind: "replaced",
		before: { text: "Old words" },
		after: { text: "New words" },
		anchor: { kind: "slide", data: {}, label: longName, quote: "Old words" },
	};
	const singleRoot = card([single]);
	const placeButton = singleRoot.querySelector<HTMLButtonElement>("[data-single-place]")!;
	expect(placeButton.classList.contains("truncate")).toBe(true);
	expect(placeButton.classList.contains("break-words")).toBe(false);
	expect(placeButton.getAttribute("title")).toBe(`${longName} · ${longTarget}`);
	expect(placeButton.getAttribute("aria-label")).toContain(longName);
	expect(placeButton.getAttribute("aria-label")).toContain(longTarget);
	expect(placeButton.textContent).toBe(`${longName} · ${longTarget}`);
	cleanup();

	const withComparison: ProposalPart = {
		...single,
		comparisons: [{ label: longField, before: { text: "Old" }, after: { text: "New" } }],
	};
	const multiRoot = card([withComparison, { ...withComparison, key: "s2", label: "Slide 3" }]);
	fireEvent.click(multiRoot.querySelector("[data-place-key=s1] button")!);
	const detailPlace = multiRoot.querySelector<HTMLElement>("[data-detail-place]")!;
	expect(detailPlace.classList.contains("truncate")).toBe(true);
	expect(detailPlace.getAttribute("title")).toBe(longName);
	expect(detailPlace.textContent).toBe(longName);
	const fieldLabel = multiRoot.querySelector<HTMLElement>("[data-place-comparison] > div")!;
	expect(fieldLabel.classList.contains("truncate")).toBe(true);
	expect(fieldLabel.getAttribute("title")).toBe(longField);
	expect(fieldLabel.textContent).toBe(longField);
});
