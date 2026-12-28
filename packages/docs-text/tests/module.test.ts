import { type AgentOp, anchorsOf, DocumentError } from "@pika/documents";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createTextAnchor, resolveAnchorRange, sourceOf, textModule, writeSource } from "../src/index.ts";
import { corpus, random, seedOf } from "./support/corpus.ts";

function docOf(source: string): Y.Doc {
	const doc = new Y.Doc();
	textModule.initialize(doc, { title: "Test", source });
	return doc;
}
const read = (doc: Y.Doc, address?: string) => textModule.read(doc, { maxBytes: 100_000, ...(address && { address }) }).content;
const text = (doc: Y.Doc) => sourceOf(doc).toString();
const apply = (doc: Y.Doc, ...ops: AgentOp[]) => doc.transact(() => textModule.apply(doc, ops));

/** The address and revision of the block whose text contains `needle`. */
function find(doc: Y.Doc, needle: string, inside?: string): { address: string; base: string; content: string } {
	for (const match of read(doc, inside).matchAll(/^@(\S+) ~(\S+)\n([\s\S]*?)\n\n(?=@b|$)/gm)) {
		if (match[3].includes(needle)) return { address: match[1], base: match[2], content: match[3] };
	}
	throw new Error(`no block with ${needle}`);
}
function codeOf(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		if (error instanceof DocumentError) return error.code;
		throw error;
	}
	return "no error";
}

const SAMPLE = "# Title\n\nFirst   paragraph with *odd*  spacing.\n\n* one\n* two\n  * deep\n* three\n\n> quoted\n> text\n\n```js\nlet a;\n```\n\nLast.\n";

describe("agent edits", () => {
	it("changes a phrase and nothing else", () => {
		const doc = docOf(SAMPLE);
		apply(doc, { op: "replace_text", address: find(doc, "First").address, expected: "paragraph", content: "sentence" });
		expect(text(doc)).toBe(SAMPLE.replace("First   paragraph", "First   sentence"));
	});

	it("replaces, inserts, deletes, and moves blocks and leaves the other bytes alone", () => {
		const doc = docOf(SAMPLE);
		const first = find(doc, "First");
		apply(doc, { op: "replace", address: first.address, base: first.base, content: "New.\n\n## Two blocks" });
		expect(text(doc)).toBe(SAMPLE.replace("First   paragraph with *odd*  spacing.", "New.\n\n## Two blocks"));
		apply(doc, { op: "insert", after: find(doc, "quoted").address, content: "After the quote." }, { op: "insert", at: "end", content: "End." });
		expect(text(doc)).toContain("> text\n\nAfter the quote.\n\n```js");
		expect(text(doc)).toMatch(/Last\.\n\nEnd\.\n$/);
		const code = find(doc, "let a");
		apply(doc, { op: "delete", address: code.address, expected: code.content });
		expect(text(doc)).toContain("After the quote.\n\nLast.");
		const last = find(doc, "Last.");
		apply(doc, { op: "move", address: last.address, base: last.base, before: find(doc, "# Title").address });
		expect(text(doc)).toMatch(/^Last\.\n\n# Title\n\nNew\./);
	});

	it("reads and edits list items on their own, at any depth", () => {
		const doc = docOf(SAMPLE);
		const list = find(doc, "one").address;
		expect(find(doc, "deep", list).content).toBe("* two\n  * deep");
		apply(doc, { op: "insert", after: find(doc, "one", list).address, content: "* between\n  more" });
		expect(text(doc)).toContain("* one\n* between\n  more\n* two\n  * deep\n* three\n\n>");
		const two = find(doc, "deep", list).address;
		const deep = find(doc, "deep", two);
		expect(deep.content).toBe("* deep");
		apply(doc, { op: "replace", address: deep.address, base: deep.base, content: "* deeper\n  still" });
		expect(text(doc)).toContain("* two\n  * deeper\n    still\n* three");
		const still = find(doc, "deeper", two);
		expect(still.content).toBe("* deeper\n  still");
		apply(doc, { op: "delete", address: still.address, base: still.base });
		expect(text(doc)).toContain("* two\n* three");
	});

	it("keeps an address through edits before, inside, and at the ends of its block", () => {
		const doc = docOf("A.\n\nHello world.\n\nZ.\n");
		const { address } = find(doc, "Hello");
		const body = sourceOf(doc);
		body.insert(0, "Before. ");
		body.delete(text(doc).indexOf("Hello"), 1);
		body.insert(text(doc).indexOf("world."), "big ");
		body.insert(text(doc).indexOf("\n\nZ"), " More.");
		expect(find(doc, "ello", address).content).toBe("ello big world. More.");
		body.delete(text(doc).indexOf("ello"), "ello big world. More.\n\n".length);
		expect(codeOf(() => read(doc, address))).toBe("address_not_found");
	});

	it("refuses stale, unguarded, ambiguous, and unbalanced edits without a trace", () => {
		const doc = docOf(SAMPLE);
		const { address, base } = find(doc, "First");
		expect(codeOf(() => apply(doc, { op: "replace", address, content: "x" }))).toBe("expected_required");
		expect(codeOf(() => apply(doc, { op: "replace", address, expected: "other", content: "x" }))).toBe("conflict");
		expect(codeOf(() => apply(doc, { op: "replace_text", address, expected: "a", content: "x" }))).toBe("ambiguous");
		expect(codeOf(() => apply(doc, { op: "nonsense" }))).toBe("invalid_operation");
		expect(text(doc)).toBe(SAMPLE);
		const copy = docOf(SAMPLE);
		const same = find(copy, "First");
		expect(codeOf(() => apply(copy, { op: "replace", address: same.address, base, content: "```\nopen" }))).toBe("invalid_operation");
	});

	it("rewrites the document and keeps what is the same", () => {
		const doc = docOf(SAMPLE);
		const { address } = find(doc, "quoted");
		const base = /~(\S+),/.exec(read(doc))?.[1];
		apply(doc, { op: "replace_document", base, content: SAMPLE.replace("Title", "Name").replace("Last.", "Final.") });
		expect(find(doc, "quoted", address).content).toBe("> quoted\n> text");
	});

	it("reads a document in parts that add up to the whole", () => {
		const doc = docOf(`${SAMPLE}\n${"长".repeat(3_000)}\n\nEnd.\n`);
		let cursor: string | undefined;
		let all = "";
		for (let i = 0; i < 100; i++) {
			const part = textModule.read(doc, { maxBytes: 2_000, ...(cursor && { cursor }) });
			expect(new TextEncoder().encode(part.content).length).toBeLessThanOrEqual(2_000);
			all += part.content;
			cursor = part.next;
			if (!cursor) break;
		}
		expect(all).toBe(read(doc));
	});

	it("keeps the help short enough", () => {
		expect(new TextEncoder().encode(textModule.help).length).toBeLessThanOrEqual(6 * 1024);
	});
});

describe("agent edits on real documents", () => {
	it("replaces any block and leaves every other byte", () => {
		let replaced = 0;
		for (const { path, source } of corpus().filter((file) => file.source.length < 30_000)) {
			const rng = random(seedOf(path));
			for (let i = 0; i < 4; i++) {
				const doc = docOf(source);
				const blocks = [...read(doc).matchAll(/^@(b\S+) ~(\S+)$/gm)];
				const [, address, base] = rng.pick(blocks);
				const before = text(doc);
				const { content } = textModule.read(doc, { address, maxBytes: 100_000 });
				expect(content.length, path).toBeGreaterThan(0);
				const result = apply(doc, { op: "replace", address, base, content: "Replaced paragraph." });
				const after = text(doc);
				const at = after.indexOf("Replaced paragraph.");
				// Blocks that only a line ending separated may get the blank line that keeps them apart.
				const [head, tail] = [after.slice(0, at), after.slice(at + "Replaced paragraph.".length)];
				expect(before.startsWith(head) || before.startsWith(head.slice(0, -1)), path).toBe(true);
				expect(before.endsWith(tail) || before.endsWith(tail.slice(1)), path).toBe(true);
				expect(result.anchors, path).toHaveLength(1);
				replaced++;
			}
		}
		expect(replaced).toBeGreaterThan(110);
	});
});

describe("anchors", () => {
	const SOURCE = "One.\n\nThe quick **brown** fox jumps.\n\n- item with words\n- other\n\nTail.\n";
	const anchorOn = (doc: Y.Doc, phrase: string) => {
		const at = text(doc).indexOf(phrase);
		return createTextAnchor(doc, at, at + phrase.length);
	};
	const excerpt = (doc: Y.Doc, anchor: ReturnType<typeof anchorOn>) => {
		const range = resolveAnchorRange(doc, anchor);
		return range && text(doc).slice(range.from, range.to);
	};

	it("follow the phrase through edits before, inside, and around it", () => {
		const doc = docOf(SOURCE);
		const anchor = anchorOn(doc, "quick **brown** fox");
		const body = sourceOf(doc);
		body.insert(0, "Intro.\n\n");
		body.insert(text(doc).indexOf("brown"), "dark ");
		body.insert(text(doc).indexOf("quick"), "very ");
		body.insert(text(doc).indexOf(" jumps"), "es");
		expect(excerpt(doc, anchor)).toBe("quick **dark brown** fox");
		const answer = textModule.resolveAnchor(doc, anchor);
		expect(answer).toMatchObject({ state: "attached", excerpt: "quick **dark brown** fox" });
	});

	it("detach when the phrase is gone, and only then", () => {
		const doc = docOf(SOURCE);
		const anchor = anchorOn(doc, "quick");
		sourceOf(doc).delete(text(doc).indexOf("uick "), 5);
		expect(excerpt(doc, anchor)).toBe("q");
		sourceOf(doc).delete(text(doc).indexOf("q"), 1);
		expect(textModule.resolveAnchor(doc, anchor)).toEqual({ state: "detached" });
	});

	it("move along with a block, whoever moves it", () => {
		const doc = docOf(SOURCE);
		anchorsOf(doc).set("thread:1", anchorOn(doc, "brown"));
		anchorsOf(doc).set("thread:2", anchorOn(doc, "words"));
		const block = find(doc, "quick");
		apply(doc, { op: "move", address: block.address, base: block.base, after: find(doc, "Tail").address });
		expect(text(doc)).toBe("One.\n\n- item with words\n- other\n\nTail.\n\nThe quick **brown** fox jumps.\n");
		expect(excerpt(doc, anchorsOf(doc).get("thread:1") as never)).toBe("brown");
		expect(excerpt(doc, anchorsOf(doc).get("thread:2") as never)).toBe("words");
		const source = text(doc);
		doc.transact(() => writeSource(doc, 0, source.length, `Tail.\n\n${source.replace("\n\nTail.", "")}`));
		expect(excerpt(doc, anchorsOf(doc).get("thread:1") as never)).toBe("brown");
	});
});

describe("summary of an edit", () => {
	it("names the section, and none where there is no heading", () => {
		const doc = docOf("Alpha here.\n\n# Setup · Mac\n\nBeta here.\n");
		const edit = (needle: string, content: string) => {
			const { address, base } = find(doc, needle);
			return apply(doc, { op: "replace", address, base, content }).summary;
		};
		expect(edit("Alpha", "Alpha there.")).toBe("Rewrote a paragraph");
		expect(edit("Beta", "Beta there.")).toBe("Rewrote a paragraph in “Setup · Mac”");
	});
});
