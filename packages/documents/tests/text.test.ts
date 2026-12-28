import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { anchorsOf, encodeTextRange, replaceText, resolveTextRange, spliceText, type TextRangeData } from "../src/text.ts";

/** A text in which "[" and "]" stand around the marked words. */
function marked(source: string) {
	const doc = new Y.Doc();
	const text = doc.getText("t");
	const [from, to] = [source.indexOf("["), source.indexOf("]") - 1];
	text.insert(0, source.replace(/[[\]]/g, ""));
	const quote = text.toString().slice(from, to);
	anchorsOf(doc).set("thread:t", { kind: "range", data: { ...encodeTextRange(text, from, to), file: "main" }, quote, label: "Line 1" });
	/** The text now, with the brackets around what is marked now. */
	const now = () => {
		const { data } = anchorsOf(doc).get("thread:t")!;
		const place = resolveTextRange(doc, text, data as TextRangeData, quote);
		const all = text.toString();
		return place ? `${all.slice(0, place.from)}[${all.slice(place.from, place.to)}]${all.slice(place.to)}` : all;
	};
	const replace = (expected: string, next: string) => {
		const at = text.toString().indexOf(expected);
		if (at < 0) throw new Error(`no ${expected}`);
		doc.transact(() => replaceText(text, at, at + expected.length, next));
		return now();
	};
	const insertAt = (at: number, content: string) => {
		doc.transact(() => text.insert(at, content));
		return now();
	};
	return { doc, text, now, replace, insertAt };
}

describe("a mark whose words are replaced", () => {
	it("has the new words at its end and at its beginning", () => {
		expect(marked("a [Join Friday] b").replace("Friday", "Tuesday")).toBe("a [Join Tuesday] b");
		expect(marked("a [Join Friday] b").replace("Join Friday", "Join next Tuesday")).toBe("a [Join next Tuesday] b");
		expect(marked("a [Friday evening] b").replace("Friday", "Tuesday")).toBe("a [Tuesday evening] b");
		expect(marked("a [Join Friday]").replace("Friday", "Fridays")).toBe("a [Join Fridays]");
		expect(marked("请[周五参加].").replace("参加", "报名")).toBe("请[周五报名].");
		expect(marked("[Join 😀] b").replace("😀", "😁")).toBe("[Join 😁] b");
	});
	it("does not take in words around it that were replaced in the same edit", () => {
		expect(marked("[Join Friday] at the East gate").replace("Join Friday at the East gate", "Join Tuesday at the West gate")).toBe("[Join Tuesday] at the West gate");
		expect(marked("Meet at East gate, [Friday evening]").replace("Meet at East gate, Friday", "Meet at West gate, Tuesday")).toBe("Meet at West gate, [Tuesday evening]");
		expect(marked("[Join Friday]\nOld line\nEnd").replace("Friday\nOld line", "Tuesday\nNew words")).toBe("[Join Tuesday]\nNew words\nEnd");
		expect(marked("[Join Friday] at East").replace("Friday at East", "at West")).toBe("[Join ]at West");
	});
	it("does not take in what is written directly behind or before it", () => {
		const t = marked("a [Join Friday] b");
		expect(t.replace("Join Friday", "Join Friday night")).toBe("a [Join Friday] night b");
		expect(t.replace("Friday", "Tuesday")).toBe("a [Join Tuesday] night b");
		expect(t.insertAt(14, "!")).toBe("a [Join Tuesday]! night b");
		expect(t.replace("Join", "Meet")).toBe("a [Meet Tuesday]! night b");
		expect(t.insertAt(2, "we ")).toBe("a we [Meet Tuesday]! night b");
		expect(marked("[Join Friday 3] b").replace("Friday 3", "Tuesday 3 pm")).toBe("[Join Tuesday 3] pm b");
	});
	it("shrinks with a deletion, and is detached when all of its words are gone", () => {
		expect(marked("a [Join Friday] b").replace(" Friday", "")).toBe("a [Join] b");
		expect(marked("a [Join Friday] b").replace(" Join Friday", "")).toBe("a b");
	});
	it("keeps the other data of the anchor, and leaves the ones it did not touch alone", () => {
		const t = marked("a [Join Friday] b");
		const before = anchorsOf(t.doc).get("thread:t");
		t.replace("a", "c");
		t.replace("b", "d");
		expect(anchorsOf(t.doc).get("thread:t")).toBe(before);
		t.replace("Friday", "Tuesday");
		expect(anchorsOf(t.doc).get("thread:t")).toMatchObject({ kind: "range", quote: "Join Friday", label: "Line 1", data: { file: "main", suffix: " d" } });
	});
	it("marks the new words when exactly the marked ones were replaced, and is detached when more was", () => {
		expect(marked("Please [join Friday] at noon.").replace("join Friday", "come tomorrow")).toBe("Please [come tomorrow] at noon.");
		expect(marked("Please [join Friday] at noon.").replace("Please join Friday at", "We meet tomorrow by")).toBe("We meet tomorrow by noon.");
		expect(marked("Please [join Friday] at noon.").replace("join Friday ", "")).toBe("Please at noon.");
	});

	it("moves with changes that a caller has compared itself, given from the last to the first", () => {
		const { doc, text, now } = marked("Hi all. [Join Friday] at noon.");
		doc.transact(() => {
			spliceText(text, 23, 4, "one");
			spliceText(text, 13, 6, "tomorrow");
			spliceText(text, 0, 2, "Hello");
		});
		expect(now()).toBe("Hello all. [Join tomorrow] at one.");
	});

	it("comes back with an undo that knows the anchors", () => {
		for (const [source, word] of [["a [Join Friday] b", "Friday"], ["a [Friday evening] b", "Friday"]] as const) {
			const t = marked(source);
			const undo = new Y.UndoManager([t.text, anchorsOf(t.doc)] as Y.AbstractType<unknown>[], { trackedOrigins: new Set([null]) });
			const after = t.replace(word, "Tuesday");
			undo.undo();
			expect(t.now()).toBe(source);
			undo.redo();
			expect(t.now()).toBe(after);
		}
	});
	it("ends between the words that stay, whatever is replaced", () => {
		let seed = 11;
		const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
		const words = (n: number) => Array.from({ length: n }, () => ["a", "bb", "中", "😀", "\n", "x,"][random(6)]).join(" ");
		for (let i = 0; i < 500; i++) {
			const [head, middle, tail] = [words(3), words(4), words(3)];
			const t = marked(`${head} [${middle}] ${tail}`);
			const all = t.text.toString();
			// Never inside a character of two units.
			const whole = (at: number) => (/[\udc00-\udfff]/.test(all[at] ?? "") ? at - 1 : at);
			const from = whole(random(all.length));
			const to = whole(from + random(all.length - from + 1));
			const next = words(random(5));
			t.doc.transact(() => replaceText(t.text, from, to, next));
			expect(t.text.toString()).toBe(all.slice(0, from) + next + all.slice(to));
			const now = t.now();
			if (!now.includes("[")) continue;
			// Marked words outside the replaced stretch stay marked, and unmarked ones stay unmarked.
			const [start, end] = [now.indexOf("["), now.indexOf("]") - 1];
			const [a, b] = [head.length + 1, head.length + 1 + middle.length];
			if (from > a) expect(start).toBe(a);
			if (to < b) expect(end).toBe(b + next.length - (to - from));
			if (from >= b) expect(end).toBeLessThanOrEqual(from);
			if (to <= a) expect(start).toBeGreaterThanOrEqual(from + next.length);
		}
	});
});
