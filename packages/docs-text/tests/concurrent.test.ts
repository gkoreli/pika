import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createTextAnchor, resolveAnchorRange, sourceOf, textModule, writeSource } from "../src/index.ts";
import { RichDocument, sameContent, writeEdit } from "../src/rich/index.ts";
import { corpus, random, seedOf } from "./support/corpus.ts";
import { randomEdit } from "./support/edits.ts";

function pair(source: string): [Y.Doc, Y.Doc] {
	const a = new Y.Doc();
	textModule.initialize(a, { title: "", source });
	const b = new Y.Doc();
	Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
	return [a, b];
}
function sync(a: Y.Doc, b: Y.Doc): void {
	Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
	Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
}
const text = (doc: Y.Doc) => sourceOf(doc).toString();
const put = (doc: Y.Doc, from: string, to: string) => {
	const at = text(doc).indexOf(from);
	if (at < 0) throw new Error(`no ${from}`);
	doc.transact(() => writeSource(doc, at, at + from.length, to));
};

describe("two people at once", () => {
	it("both edits of one paragraph hold", () => {
		const [a, b] = pair("The quick brown fox jumps.\n");
		put(a, "quick", "slow");
		put(b, "jumps", "sleeps");
		sync(a, b);
		expect(text(a)).toBe("The slow brown fox sleeps.\n");
		expect(text(b)).toBe(text(a));
	});

	it("splitting a paragraph and typing in its second half", () => {
		const [a, b] = pair("First part. Second part.\n");
		put(a, ". Second", ".\n\nSecond");
		put(b, "Second part", "Second long part");
		sync(a, b);
		expect(text(a)).toBe("First part.\n\nSecond long part.\n");
	});

	it("bold on overlapping ranges loses no text", () => {
		const [a, b] = pair("one two three\n");
		put(a, "one two", "**one two**");
		put(b, "two three", "**two three**");
		sync(a, b);
		expect(RichDocument.parse(text(a)).doc.textContent.replaceAll("*", "")).toBe("one two three");
	});

	it("an anchor holds on both sides", () => {
		const [a, b] = pair("One.\n\nThe quick fox.\n");
		const at = text(a).indexOf("quick");
		const anchor = createTextAnchor(a, at, at + 5);
		put(b, "quick", "qu-ick");
		put(a, "One.", "Zero. One.");
		sync(a, b);
		for (const doc of [a, b]) {
			const range = resolveAnchorRange(doc, anchor);
			expect(range && text(doc).slice(range.from, range.to)).toBe("qu-ick");
		}
	});

	it("random rich edits converge, and both views read the result alike", () => {
		const files = corpus().filter((file) => file.source.length < 8_000);
		expect(files.length).toBeGreaterThan(15);
		for (const { path, source, run } of files.flatMap((file) => Array.from({ length: 4 }, (_, run) => ({ ...file, run })))) {
			const rng = random(seedOf(`${path} ${run}`));
			const docs = pair(source);
			for (let round = 0; round < 3; round++) {
				const views = docs.map((doc) => RichDocument.parse(text(doc)));
				for (const [i, doc] of docs.entries()) {
					const edit = randomEdit(views[i].doc, rng, true);
					const written = edit?.tr.docChanged ? writeEdit(views[i], edit.tr.doc) : undefined;
					if (written) doc.transact(() => writeSource(doc, written.change.from, written.change.to, written.change.insert));
				}
				sync(docs[0], docs[1]);
				expect(text(docs[0]), `${path} run ${run}`).toBe(text(docs[1]));
			}
			const parsed = RichDocument.parse(text(docs[0]));
			parsed.doc.check();
			expect(sameContent(parsed.doc, RichDocument.parse(text(docs[1])).doc)).toBe(true);
		}
	}, 60_000);
});
