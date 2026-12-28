import { expect, it } from "vitest";
import * as Y from "yjs";
import { canvasReview } from "../src/places.ts";

type Model = Map<string, { fill: number; x: number }>;
type Page = Y.Map<any>;
function mapped(data: Model, slides: boolean) {
	const doc = new Y.Doc();
	const pages = new Y.Map<Page>();
	doc.getMap(slides ? "content" : "diagram").set(slides ? "slides" : "pages", pages);
	if (!slides) {
		const page = new Y.Map<any>();
		pages.set("page", page);
		page.set("els", new Y.Map());
		page.set("order", "page");
	}
	for (const [id, fields] of data) {
		const pageId = slides ? id : "page";
		if (!pages.has(pageId)) {
			const page = new Y.Map<any>();
			pages.set(pageId, page);
			page.set("els", new Y.Map());
			page.set("order", pageId);
		}
		pages
			.get(pageId)!
			.get("els")!
			.set(id, new Y.Map(Object.entries(fields)));
	}
	return { doc, pages };
}

for (const type of ["slides", "diagram"] as const) {
	it(type + ": checks and writes the selected places against a flat reference model", () => {
		const review = canvasReview(type);
		const deck = type === "slides";
		let seed = 81917;
		const random = () => (seed = (seed * 16807) % 2147483647);
		for (let trial = 0; trial < 160; trial++) {
			const initial: Model = new Map(),
				proposed: Model = new Map(),
				live: Model = new Map();
			const allowed = new Set<string>(),
				stale = new Set<string>();
			for (let i = 0; i < 12; i++) {
				const id = "n" + i;
				const fill = random() % 3;
				const before = { fill, x: 0 };
				const present = random() % 5 !== 0;
				const deleted = random() % 6 === 0;
				const chosen = random() % 2 === 0;
				const changedFill = random() % 3 === 0;
				const moved = random() % 2 === 0;
				const removed = random() % 7 === 0;
				if (present) initial.set(id, before);
				if (!deleted) proposed.set(id, { fill: fill + 10, x: 0 });
				if (present && !removed) live.set(id, { fill: changedFill ? 50 : fill, x: moved ? 80 : 0 });
				if (!present && deleted) continue;
				if (present && (removed || changedFill || (deleted && moved))) stale.add(id);
				if (chosen && !stale.has(id)) allowed.add(id);
			}
			const before = mapped(initial, deck),
				after = mapped(proposed, deck),
				now = mapped(live, deck);
			const edits = JSON.parse(JSON.stringify(review.compare(before.doc, after.doc))) as ReturnType<typeof review.compare>;
			const conflicts = review.inspect(now.doc, edits);
			const keyOf = (key: string) => key.split(":").at(-1)!;
			expect(new Set([...conflicts.keys()].map(keyOf))).toEqual(stale);
			review.write(
				now.doc,
				edits.filter((part) => allowed.has(keyOf(part.key))),
			);
			for (const id of allowed) {
				const next = proposed.get(id);
				if (!next) live.delete(id);
				else live.set(id, { ...next, x: live.get(id)?.x ?? next.x });
			}
			const wanted = mapped(live, deck);
			expect(now.pages.toJSON()).toEqual(wanted.pages.toJSON());
			for (const { doc } of [before, after, now, wanted]) doc.destroy();
		}
	});
}
it("does not separate a line from an endpoint in either decision order", () => {
	const review = canvasReview("diagram");
	const sample = () =>
		mapped(
			new Map([
				["a", { fill: 1, x: 2 }],
				["b", { fill: 1, x: 3 }],
			]),
			false,
		);
	const before = sample(),
		after = sample();
	const els = after.pages.get("page")!.get("els")!;
	els.set(
		"edge",
		new Y.Map([
			["from", { el: "a" }],
			["to", { el: "b" }],
		]),
	);
	const [addition] = review.compare(before.doc, after.doc);
	before.pages.get("page")!.get("els")!.delete("a");
	expect(review.inspect(before.doc, [addition!]).has(addition!.key)).toBe(true);
	const drop = review.compare(after.doc, before.doc);
	expect(review.inspect(after.doc, drop).size).toBe(0);
	const justNode = drop.filter((item) => item.key.endsWith(":a"));
	expect(review.inspect(after.doc, justNode).size).toBe(1);
});

it("keeps long titles and names, with a compact page prefix only on multi-page diagrams", () => {
	const words = "工作坊的场地预约与材料准备".repeat(6);
	const review = canvasReview("diagram");
	const before = mapped(new Map(), false);
	const after = mapped(new Map(), false);
	for (const { pages } of [before, after]) pages.get("page")!.set("name", "Production");
	const shapes = after.pages.get("page")!.get("els") as Y.Map<Page>;
	shapes.set("a", new Y.Map([["type", "node"], ["text", words]]));
	shapes.set("b", new Y.Map([["type", "edge"]]));
	const parts = review.compare(before.doc, after.doc);
	expect(parts[0]).toMatchObject({ label: words, anchor: { label: words }, detail: "New shape" });
	expect(parts[1]).toMatchObject({ label: "Line", detail: "New line" });
	for (const { pages } of [before, after]) {
		const earlier = new Y.Map();
		pages.set("first", earlier);
		earlier.set("order", "a");
		earlier.set("els", new Y.Map());
	}
	const [shape, line] = review.compare(before.doc, after.doc);
	expect(shape).toMatchObject({ label: "Production · " + words, anchor: { label: "P2 · " + words } });
	expect(line).toMatchObject({ label: "Production · Line", anchor: { label: "P2 · Line" } });
	const deck = mapped(new Map(), true);
	const changed = mapped(new Map([["a", { fill: 1, x: 2 }]]), true);
	changed.pages.get("a")!.get("els").get("a").set("text", words);
	expect(canvasReview("slides").compare(deck.doc, changed.doc)[0]?.label).toBe("Slide 1 · " + words);
	for (const { doc } of [before, after, deck, changed]) doc.destroy();
});

it("shows the change beyond a long common prefix and a simultaneous change of shape", () => {
	const review = canvasReview("slides");
	const make = (end: string, shape: string) => {
		const { doc, pages } = mapped(new Map([["a", { fill: 1, x: 2 }]]), true);
		const box = pages.get("a")!.get("els").get("a");
		box.set("text", new Y.Text("Same words. ".repeat(240) + end + "\n"));
		box.set("shape", shape);
		return doc;
	};
	const before = make("Original", "rect");
	const after = make("Proposed", "ellipse");
	const live = make("Current", "rect");
	const part = review.compare(before, after)[0]!;
	expect(review.describe(before, part, false)).toMatchObject({
		before: { text: expect.stringContaining("Original"), cut: true },
		after: { text: expect.stringContaining("Proposed"), cut: true },
		formatting: true,
	});
	expect(review.describe(live, part, true)).toMatchObject({
		current: { text: expect.stringContaining("Current"), cut: true },
		after: { text: expect.stringContaining("Proposed"), cut: true },
	});
	for (const doc of [before, after, live]) doc.destroy();
});

it("includes speaker notes alongside every edited element of a slide", () => {
	const review = canvasReview("slides");
	const make = (fill: number, notes: string) => {
		const { doc, pages } = mapped(new Map([["s", { fill, x: 0 }]]), true);
		const page = pages.get("s")!;
		page.get("els").set("box", new Y.Map<unknown>(Object.entries({ type: "text", fill })));
		page.set("notes", new Y.Text(notes + "\n"));
		return doc;
	};
	const live = make(1, "Brief the stewards");
	const draft = make(2, "Brief the guides");
	const [place] = review.compare(live, draft);
	expect(review.describe(live, place!, false)).toMatchObject({
		targets: ["Element", "Text box", "Speaker notes"],
		anchor: { data: { slide: "s", notes: "1" } },
		notes: { before: "Brief the stewards", after: "Brief the guides" },
	});
	live.destroy();
	draft.destroy();
});
