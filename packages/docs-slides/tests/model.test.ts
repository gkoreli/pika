import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
	addSlide,
	cellText,
	contentOf,
	copyElements,
	DeckReader,
	deleteElements,
	deleteEntry,
	duplicateSlide,
	findElement,
	formatRuns,
	groupElements,
	insertElement,
	insertEntry,
	moveSlides,
	orderBetween,
	ordersBetween,
	pasteElements,
	plainText,
	readDeck,
	readRich,
	replaceText,
	restack,
	richFromPlain,
	setBox,
	setLayout,
	setPlaceholderText,
	setTheme,
	tableInit,
	themeById,
	ungroupElement,
	updateRich,
	validateDeck,
	diffText,
	newYText,
	fromMarkup,
	formatParagraphs,
} from "../src/index.ts";
import { deck, element, firstSlide, fork, sync, textOf, ytext } from "./helpers.ts";

const box = (doc: Y.Doc, text: string, x = 100, y = 100): string =>
	insertElement(contentOf(doc), firstSlide(doc).id, { type: "text", pos: [x, y], size: [300, 80], text: richFromPlain(text) });

describe("order keys", () => {
	it("stay between their neighbours through ten thousand random inserts", () => {
		const list = ordersBetween(null, null, 3);
		for (let i = 0; i < 10_000; i += 1) {
			const at = Math.floor(Math.random() * (list.length + 1));
			const key = orderBetween(list[at - 1] ?? null, list[at] ?? null);
			if ((list[at - 1] ?? "") >= key || (list[at] !== undefined && key >= list[at]!))
				throw new Error(`${list[at - 1]} ${key} ${list[at]}`);
			list.splice(at, 0, key);
		}
		expect([...list].sort()).toEqual(list);
	});
	it("stay short when something is always added at the end", () => {
		expect(ordersBetween(null, null, 2000).at(-1)!.length).toBeLessThanOrEqual(6);
	});
	it("work repeatedly at one place and at the front", () => {
		let high = orderBetween(null, null);
		for (let i = 0; i < 300; i += 1) {
			const next = orderBetween(null, high);
			expect(next < high).toBe(true);
			high = next;
		}
	});
});

describe("concurrent edits", () => {
	it("merges typing of two people in one text by character", () => {
		const a = deck();
		const id = box(a, "The quick fox");
		const b = fork(a);
		replaceText(ytext(a, id), 4, 4, "very ", {});
		replaceText(ytext(b, id), 13, 13, " jumps", {});
		sync(a, b);
		expect(textOf(a, id)).toBe("The very quick fox jumps");
	});
	it("keeps both a move and the text typed meanwhile", () => {
		const a = deck();
		const id = box(a, "hello");
		const b = fork(a);
		setBox(contentOf(a), id, { x: 500, y: 300 });
		replaceText(ytext(b, id), 5, 5, " world", {});
		sync(a, b);
		expect(element(a, id)).toMatchObject({ x: 500, y: 300 });
		expect(textOf(a, id)).toBe("hello world");
	});
	it("never mixes the x of one move with the y of another", () => {
		const a = deck();
		const id = box(a, "x");
		const b = fork(a);
		setBox(contentOf(a), id, { x: 10, y: 20 });
		setBox(contentOf(b), id, { x: 700, y: 600 });
		sync(a, b);
		const { x, y } = element(a, id);
		expect([
			[10, 20],
			[700, 600],
		]).toContainEqual([x, y]);
	});
	it("keeps a move and a rotation", () => {
		const a = deck();
		const id = box(a, "x");
		const b = fork(a);
		setBox(contentOf(a), id, { x: 10 });
		setBox(contentOf(b), id, { rot: 45 });
		sync(a, b);
		expect(element(a, id)).toMatchObject({ x: 10, rot: 45 });
	});
	it("keeps an edit inside a slide that somebody moves", () => {
		const a = deck();
		const content = contentOf(a);
		const two = addSlide(content, { layout: "content" });
		addSlide(content, { layout: "content" });
		const body = readDeck(a).slides[1]!.elements.find((el) => el.ph === "body")!.id;
		const b = fork(a);
		moveSlides(contentOf(a), [two], null);
		replaceText(ytext(b, body), 0, 0, "kept", {});
		sync(a, b);
		expect(readDeck(a).slides[0]!.id).toBe(two);
		expect(textOf(a, body)).toBe("kept");
	});
	it("keeps slides added at one place by two people, in the same order for both", () => {
		const a = deck();
		const b = fork(a);
		const after = firstSlide(a).id;
		const ids = [addSlide(contentOf(a), { layout: "content", after }), addSlide(contentOf(b), { layout: "two", after })];
		sync(a, b);
		expect(
			new Set(
				readDeck(a)
					.slides.slice(1)
					.map((slide) => slide.id),
			),
		).toEqual(new Set(ids));
		// And something still fits between them.
		addSlide(contentOf(a), { layout: "blank", after: readDeck(a).slides[1]!.id });
		expect(readDeck(a).slides).toHaveLength(4);
	});
	it("keeps a row and a column added at the same time, and text typed in a cell", () => {
		const a = deck();
		const id = insertElement(contentOf(a), firstSlide(a).id, {
			type: "table",
			pos: [0, 0],
			size: [400, 200],
			...tableInit([[richFromPlain("a"), richFromPlain("b")]]),
		});
		const cell = Object.keys((element(a, id) as any).cells)[0]!;
		const b = fork(a);
		insertEntry(findElement(contentOf(a), id).el.get("rows"), "r_", undefined, { h: 1 });
		insertEntry(findElement(contentOf(b), id).el.get("cols"), "c_", undefined, { w: 1 });
		replaceText(cellText(findElement(contentOf(b), id).el, cell), 1, 1, "!", {});
		sync(a, b);
		const table = element(a, id) as any;
		expect([table.rows.length, table.cols.length]).toEqual([2, 3]);
		expect(plainText(table.cells[cell])).toBe("a!");
	});
	it("ignores a text edit in an element that was deleted, on both sides", () => {
		const a = deck();
		const id = box(a, "x");
		const b = fork(a);
		deleteElements(contentOf(a), firstSlide(a).id, [id]);
		replaceText(ytext(b, id), 0, 0, "y", {});
		sync(a, b);
		expect(element(a, id)).toBeUndefined();
	});
	it("shows every element when two people group each other's groups", () => {
		const a = deck();
		const ids = [box(a, "1"), box(a, "2"), box(a, "3")];
		const slide = firstSlide(a).id;
		const b = fork(a);
		groupElements(contentOf(a), slide, ids.slice(0, 2));
		groupElements(contentOf(b), slide, ids.slice(1));
		sync(a, b);
		expect(readDeck(a).slides[0]!.elements.filter((el) => ids.includes(el.id))).toHaveLength(3);
		expect(validateDeck(a)).toEqual([]);
	});
	it("breaks a cycle of groups instead of looping", () => {
		const a = deck();
		const slide = firstSlide(a).id;
		const g1 = groupElements(contentOf(a), slide, [box(a, "1"), box(a, "2")]);
		const g2 = groupElements(contentOf(a), slide, [box(a, "3"), box(a, "4")]);
		const b = fork(a);
		findElement(contentOf(a), g1).el.set("parent", g2);
		findElement(contentOf(b), g2).el.set("parent", g1);
		sync(a, b);
		expect(readDeck(a).slides[0]!.elements.filter((el) => el.type === "text" && el.ph === null)).toHaveLength(4);
	});
	it("replays a thousand random edits of three replicas to one result", () => {
		const docs = [deck()];
		const id = box(docs[0]!, "start");
		docs.push(fork(docs[0]!), fork(docs[0]!));
		for (let i = 0; i < 1000; i += 1) {
			const doc = docs[Math.floor(Math.random() * 3)]!;
			const text = ytext(doc, id);
			const length = plainText(readRich(text)).length;
			const from = Math.floor(Math.random() * (length + 1));
			const kind = Math.random();
			if (kind < 0.5) replaceText(text, from, from, ["a", "字", "\n", "x y"][i % 4]!, i % 3 ? {} : { bold: true });
			else if (kind < 0.8) replaceText(text, from, Math.min(length, from + 3), "", {});
			else if (kind < 0.9) formatRuns(text, from, Math.min(length, from + 5), { italic: true });
			else setBox(contentOf(doc), id, { x: i, y: i });
			if (i % 50 === 0) sync(docs[i % 3]!, docs[(i + 1) % 3]!);
		}
		sync(docs[0]!, docs[1]!);
		sync(docs[1]!, docs[2]!);
		sync(docs[0]!, docs[2]!);
		expect(validateDeck(docs[0]!)).toEqual([]);
	});
});

describe("undo", () => {
	it("takes back only the owner's edits", () => {
		const doc = deck();
		const id = box(doc, "text");
		const undo = new Y.UndoManager(contentOf(doc), { trackedOrigins: new Set(["me"]), captureTimeout: 0 });
		doc.transact(() => replaceText(ytext(doc, id), 4, 4, " mine", {}), "me");
		doc.transact(() => replaceText(ytext(doc, id), 0, 0, "agent ", {}), "agent");
		undo.undo();
		expect(textOf(doc, id)).toBe("agent text");
		undo.redo();
		expect(textOf(doc, id)).toBe("agent text mine");
	});
});

describe("rich text", () => {
	const make = (source: string): Y.Text => {
		const doc = new Y.Doc();
		const map = doc.getMap("t");
		map.set("t", newYText(fromMarkup(source)));
		return map.get("t") as Y.Text;
	};
	it("splits a list item into two items and joins it back with the attributes of the first", () => {
		const text = make("- one two");
		replaceText(text, 3, 3, "\n", {});
		expect(readRich(text).map((para) => para.attrs.list)).toEqual(["bullet", "bullet"]);
		formatParagraphs(text, 4, 4, { list: null });
		replaceText(text, 3, 4, "", {});
		expect(readRich(text)).toEqual([{ runs: [{ text: "one two", attrs: {} }], attrs: { list: "bullet" } }]);
	});
	it("reads a text whose closing newline two people deleted", () => {
		const text = make("ab");
		text.delete(2, 1);
		expect(plainText(readRich(text))).toBe("ab");
		replaceText(text, 2, 2, "c", {});
		expect(plainText(readRich(text))).toBe("abc");
	});
	it("changes only the words that differ", () => {
		expect(diffText("the quick brown fox", "the slow brown cat")).toEqual([
			{ from: 16, to: 19, insert: "cat" },
			{ from: 4, to: 9, insert: "slow" },
		]);
		expect(diffText("协作文档", "协同文档")).toEqual([{ from: 1, to: 2, insert: "同" }]);
	});
	it("turns any text into any other", () => {
		const pieces = ["a", "b ", "**bold**", "\n", "- item", "字词", "*i*", " "];
		const random = () => Array.from({ length: 12 }, () => pieces[Math.floor(Math.random() * pieces.length)]).join("");
		for (let i = 0; i < 300; i += 1) {
			const text = make(random());
			const next = fromMarkup(random());
			updateRich(text, next);
			expect(readRich(text)).toEqual(next);
		}
	});
});

describe("slides and elements", () => {
	it("moves content to the matching placeholder when the layout changes, and loses nothing", () => {
		const doc = deck();
		const content = contentOf(doc);
		const id = addSlide(content, { layout: "two" });
		setPlaceholderText(content, id, "title", richFromPlain("T"));
		setPlaceholderText(content, id, "left", richFromPlain("L"));
		setPlaceholderText(content, id, "right", richFromPlain("R"));
		setLayout(content, id, "content");
		const slide = readDeck(doc).slides[1]!;
		expect(slide.elements.map((el) => [el.ph, "text" in el && plainText(el.text)])).toEqual([
			["title", "T"],
			["body", "L"],
			[null, "R"],
		]);
		expect(slide.elements[2]).toMatchObject({ x: 664, w: 536 });
		setLayout(content, id, "blank");
		expect(readDeck(doc).slides[1]!.elements).toHaveLength(3);
	});
	it("pastes into another deck with new ids, groups and attached lines", () => {
		const doc = deck();
		const slide = firstSlide(doc).id;
		const ids = [box(doc, "a", 0, 0), box(doc, "b", 400, 0)];
		const line = insertElement(contentOf(doc), slide, {
			type: "line",
			p1: [0, 0],
			p2: [0, 0],
			from: { el: ids[0], side: "right" },
			to: { el: ids[1], side: "left" },
		});
		const group = groupElements(contentOf(doc), slide, [...ids, line]);
		const clip = JSON.parse(JSON.stringify(copyElements(contentOf(doc), slide, [group])));
		const other = deck("Other");
		const [pasted] = pasteElements(contentOf(other), firstSlide(other).id, clip, [10, 10]);
		const elements = firstSlide(other).elements;
		const copy = elements.find((el) => el.type === "line")!;
		expect(elements.find((el) => el.id === pasted)!.type).toBe("group");
		expect(copy).toMatchObject({ p1: [310, 50], p2: [410, 50], parent: pasted });
	});
	it("moves and scales a group with its members, and ungroups it", () => {
		const doc = deck();
		const slide = firstSlide(doc).id;
		const ids = [box(doc, "a", 0, 0), box(doc, "b", 300, 100)];
		const group = groupElements(contentOf(doc), slide, ids);
		expect(element(doc, group)).toMatchObject({ x: 0, y: 0, w: 600, h: 180 });
		setBox(contentOf(doc), group, { x: 100, w: 1200 });
		expect(element(doc, ids[1]!)).toMatchObject({ x: 700, y: 100, w: 600, h: 80 });
		expect(ungroupElement(contentOf(doc), slide, group).sort()).toEqual([...ids].sort());
		expect(element(doc, ids[0]!).parent).toBeNull();
	});
	it("changes the order in the stack", () => {
		const doc = deck();
		const slide = firstSlide(doc).id;
		const [a, b, c] = [box(doc, "a"), box(doc, "b"), box(doc, "c")];
		const order = () =>
			firstSlide(doc)
				.elements.map((el) => el.id)
				.filter((id) => [a, b, c].includes(id));
		restack(contentOf(doc), slide, [a], "forward");
		expect(order()).toEqual([b, a, c]);
		restack(contentOf(doc), slide, [c], "back");
		expect(order()).toEqual([c, b, a]);
		restack(contentOf(doc), slide, [c, b], "front");
		expect(order()).toEqual([a, c, b]);
		restack(contentOf(doc), slide, [b], "backward");
		expect(order()).toEqual([a, b, c]);
	});
	it("leaves a line in its place when the shape it is attached to goes away", () => {
		const doc = deck();
		const slide = firstSlide(doc).id;
		const a = box(doc, "a", 0, 0);
		const line = insertElement(contentOf(doc), slide, { type: "line", p1: [0, 0], p2: [900, 500], from: { el: a, side: "right" } });
		deleteElements(contentOf(doc), slide, [a]);
		expect(element(doc, line)).toMatchObject({ p1: [300, 40], from: null });
	});
	it("duplicates a slide with its texts, and the copy is independent", () => {
		const doc = deck("Title");
		const first = firstSlide(doc).id;
		const copy = duplicateSlide(contentOf(doc), first);
		const [a, b] = readDeck(doc).slides;
		expect(b!.id).toBe(copy);
		replaceText(ytext(doc, b!.elements[0]!.id), 0, 5, "Copy", {});
		expect([textOf(doc, a!.elements[0]!.id), textOf(doc, b!.elements[0]!.id)]).toEqual(["Title", "Copy"]);
	});
	it("deletes the cells with their row, and refuses to delete the last row", () => {
		const doc = deck();
		const id = insertElement(contentOf(doc), firstSlide(doc).id, {
			type: "table",
			pos: [0, 0],
			size: [400, 200],
			...tableInit([[[]], [[]]]),
		});
		const el = findElement(contentOf(doc), id).el;
		deleteEntry(el, "rows", (element(doc, id) as any).rows[0].id);
		expect(el.get("cells").size).toBe(1);
		expect(() => deleteEntry(el, "rows", (element(doc, id) as any).rows[0].id)).toThrow(/last/);
	});
	it("reads again only the slides that changed", () => {
		const doc = deck();
		const two = addSlide(contentOf(doc), { layout: "content" });
		const reader = new DeckReader(doc);
		const before = reader.deck;
		setPlaceholderText(contentOf(doc), two, "title", richFromPlain("new"));
		expect(reader.deck.slides[0]).toBe(before.slides[0]);
		expect(reader.deck.slides[1]).not.toBe(before.slides[1]);
		expect(reader.deck).toEqual(readDeck(doc));
		moveSlides(contentOf(doc), [two], null);
		expect(reader.deck).toEqual(readDeck(doc));
		setTheme(contentOf(doc), themeById("ink"));
		expect(reader.deck).toEqual(readDeck(doc));
	});
	it("reports a document that is not a deck", () => {
		expect(validateDeck(new Y.Doc())[0]!.message).toMatch(/Not a slide deck/);
	});
});
