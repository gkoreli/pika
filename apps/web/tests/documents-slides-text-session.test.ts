import { newYText, plainText, readRich, replaceText, richFromPlain } from "@pika/docs-slides";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { fieldEdit, mapDeletion, mapPosition, spliceRich, TextSession } from "../src/documents/modes/slides/text-session";

const open: TextSession[] = [];
afterEach(() => {
	for (const session of open.splice(0)) session.destroy();
	document.body.replaceChildren();
});

function setup(source: string, at: number, to = at) {
	const doc = new Y.Doc();
	const text = newYText(richFromPlain(source));
	doc.getMap("root").set("text", text);
	const field = document.createElement("textarea");
	document.body.append(field);
	const writes: boolean[] = [];
	const session = new TextSession({
		text,
		field,
		write: (run, composed) => {
			writes.push(composed);
			doc.transact(run, "me");
		},
		isLocal: (origin) => origin === "me",
		changed: () => {},
		range: { anchor: at, head: to },
	});
	open.push(session);
	field.focus();
	const event = (type: string) => field.dispatchEvent(new CompositionEvent(type));
	/** What a browser does to the field for every key of an input method. */
	const base = { value: "", from: 0, to: 0 };
	const compose = (typed: string) => {
		if (!session.composing) {
			Object.assign(base, { value: field.value, from: field.selectionStart, to: field.selectionEnd });
			event("compositionstart");
		}
		field.value = base.value.slice(0, base.from) + typed + base.value.slice(base.to);
		field.setSelectionRange(base.from + typed.length, base.from + typed.length);
		field.dispatchEvent(new InputEvent("input", { isComposing: true }));
	};
	const end = () => event("compositionend");
	const remote = (from: number, until: number, insert: string) => doc.transact(() => replaceText(text, from, until, insert, {}), "other");
	return { session, field, text, writes, compose, end, remote, stored: () => plainText(readRich(text)) };
}

describe("composition in slide text", () => {
	it("shows what is composed and writes it once, at the end", () => {
		const t = setup("你好世界", 2);
		t.compose("n");
		t.compose("nihao");
		expect(t.session.state).toMatchObject({ text: "你好nihao世界", composing: { from: 2, to: 7 }, range: { anchor: 7, head: 7 } });
		expect(t.stored()).toBe("你好世界");
		expect(t.writes).toEqual([]);
		t.compose("中文");
		t.end();
		expect(t.stored()).toBe("你好中文世界");
		expect(t.writes).toEqual([true]);
		expect(t.session.state).toMatchObject({ composing: null, range: { anchor: 4, head: 4 } });
	});

	it("writes what was composed so far when the page ends, once, and goes on when the page comes back", () => {
		const t = setup("你好世界", 2);
		t.compose("nihao");
		window.dispatchEvent(new Event("pagehide"));
		expect(t.stored()).toBe("你好nihao世界");
		expect(t.session.state).toMatchObject({ composing: null, range: { anchor: 7, head: 7 } });
		t.end();
		expect(t.writes).toEqual([true]);
		t.compose("中文");
		t.end();
		expect(t.stored()).toBe("你好nihao中文世界");
		t.session.destroy();
		window.dispatchEvent(new Event("pagehide"));
		expect(t.writes).toEqual([true, true]);
	});

	it("writes nothing when it is cancelled", () => {
		const t = setup("abc", 1);
		t.compose("ni");
		t.compose("");
		t.end();
		expect(t.writes).toEqual([]);
		expect(t.session.state).toMatchObject({ text: "abc", composing: null, range: { anchor: 1, head: 1 } });
	});

	it.each([false, true])("brings the selection back when it is cancelled over one (field goes away: %s)", (leaves) => {
		const t = setup("one two three", 7, 4);
		t.compose("ni");
		t.remote(4, 4, "AB");
		t.compose("");
		if (leaves) t.session.destroy();
		else t.end();
		expect(t.writes).toEqual([]);
		expect(t.stored()).toBe("one ABtwo three");
		expect(t.field.value).toBe("one ABtwo three");
		expect(t.session.state).toMatchObject({ composing: null, range: { anchor: 9, head: 6 } });
	});

	it("writes what was composed when others delete the element meanwhile, for the session to keep", () => {
		const t = setup("abc", 1);
		const inserted: unknown[] = [];
		const doc = t.text.doc!;
		t.compose("nihao");
		doc.transact(() => doc.getMap("root").delete("text"), "other");
		doc.on("afterTransaction", (transaction) =>
			Y.iterateDeletedStructs(transaction, transaction.deleteSet, (item) => inserted.push((item as Y.Item).content.getContent().join(""))),
		);
		t.end();
		expect(inserted).toEqual(["nihao"]);
		expect(t.writes).toEqual([true]);
	});

	it("does not bring back a selection that others deleted, and keeps a result that is part of the selection", () => {
		const gone = setup("one two three", 4, 7);
		gone.compose("ni");
		gone.remote(4, 7, "");
		gone.compose("");
		gone.end();
		expect(gone.stored()).toBe("one  three");
		expect(gone.session.state.range).toEqual({ anchor: 4, head: 4 });
		const shorter = setup("在东门见", 1, 3);
		shorter.compose("东");
		shorter.end();
		expect(shorter.stored()).toBe("在东见");
	});

	it("keeps the field untouched by remote edits and loses nothing on either side", () => {
		const t = setup("one two three", 4, 7);
		t.compose("er");
		t.remote(0, 0, "AB");
		t.remote(15, 15, "!");
		expect(t.field.value).toBe("one er three");
		t.compose("二");
		t.end();
		expect(t.stored()).toBe("ABone 二 three!");
		expect(t.field.value).toBe(t.stored());
		expect(t.session.state.range).toEqual({ anchor: 7, head: 7 });
	});

	it("keeps what somebody typed inside of the text that the composition replaces", () => {
		const t = setup("abcdef", 1, 5);
		t.compose("x");
		t.remote(3, 3, "NEW");
		t.end();
		expect(t.stored()).toContain("NEW");
		expect(t.stored()).toContain("x");
		expect(t.stored().replace("NEW", "").replace("x", "")).toBe("af");
	});

	it("survives that its place is deleted meanwhile", () => {
		const t = setup("hello world", 8);
		t.compose("你");
		t.remote(5, 11, "");
		t.end();
		expect(t.stored()).toBe("hello你");
	});

	it("keeps what was composed when the field goes away", () => {
		const t = setup("ab", 1);
		t.compose("你");
		t.session.destroy();
		open.length = 0;
		expect(t.stored()).toBe("a你b");
	});
});

describe("typing in slide text", () => {
	it("moves the caret with remote edits", () => {
		const t = setup("hello", 3);
		t.remote(0, 0, "XX");
		expect(t.session.state.range).toEqual({ anchor: 5, head: 5 });
		t.remote(7, 7, "end");
		expect(t.session.state.range).toEqual({ anchor: 5, head: 5 });
		expect(t.field.selectionStart).toBe(5);
	});

	it("finds which of several equal letters was typed", () => {
		expect(fieldEdit("helo", "hello", 3)).toEqual({ from: 2, to: 2, insert: "l" });
		expect(fieldEdit("helo", "hello", 4)).toEqual({ from: 3, to: 3, insert: "l" });
		expect(fieldEdit("abc", "abc", 1)).toBeNull();
		expect(fieldEdit("aaa", "aa", 1)).toEqual({ from: 1, to: 2, insert: "" });
	});

	it("maps positions and deletions through edits of others", () => {
		const insertAt2 = [{ retain: 2 }, { insert: "XY" }];
		expect([1, 2, 3].map((at) => mapPosition(insertAt2, at, false))).toEqual([1, 2, 5]);
		expect(mapPosition(insertAt2, 2, true)).toBe(4);
		expect(mapPosition([{ retain: 1 }, { delete: 4 }], 3, false)).toBe(1);
		expect(mapDeletion([insertAt2], 1, 4)).toEqual([
			[1, 2],
			[4, 6],
		]);
	});

	it("splices formatted text over a paragraph break", () => {
		const rich = [
			{ runs: [{ text: "ab", attrs: { bold: true } }], attrs: { list: "bullet" as const } },
			{ runs: [{ text: "cd", attrs: {} }], attrs: {} },
		];
		expect(spliceRich(rich, { from: 1, to: 4, insert: "你" }, { bold: true })).toEqual([
			{
				runs: [
					{ text: "a", attrs: { bold: true } },
					{ text: "你", attrs: { bold: true } },
					{ text: "d", attrs: {} },
				],
				attrs: { list: "bullet" },
			},
		]);
	});
});
