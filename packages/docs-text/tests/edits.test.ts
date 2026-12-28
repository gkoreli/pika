/** The old and the new text that each operation of an agent reports, as the owner reads them. */
import { type AgentOp, type ApplyResult, DOCUMENT_LIMITS, type EditPair } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { corpus, random, seedOf } from "./support/corpus.ts";
import { resolveAnchorRange, sourceOf, textModule } from "../src/index.ts";

function docOf(source: string): Y.Doc {
	const doc = new Y.Doc();
	textModule.initialize(doc, { title: "Test", source });
	return doc;
}
const apply = (doc: Y.Doc, ...ops: AgentOp[]): ApplyResult => doc.transact(() => textModule.apply(doc, ops));
function find(doc: Y.Doc, needle: string, inside?: string): { address: string; base: string } {
	const { content } = textModule.read(doc, { maxBytes: 1_000_000, ...(inside && { address: inside }) });
	for (const match of content.matchAll(/^@(\S+) ~(\S+)\n([\s\S]*?)\n\n(?=@b|$)/gm)) if (match[3].includes(needle)) return { address: match[1], base: match[2] };
	throw new Error(`no block with ${needle}`);
}
/** The pair of one replaced phrase. */
function phrase(source: string, expected: string, content: string, block = expected): EditPair {
	const doc = docOf(source);
	const { edits } = apply(doc, { op: "replace_text", address: find(doc, block).address, expected, content });
	expect(edits).toHaveLength(1);
	return edits![0];
}
const texts = ({ kind, before, after }: EditPair) => [kind, before?.text, after?.text];

describe("a phrase", () => {
	it("comes with its whole sentence in English", () => {
		const source = "# Plan\n\nFirst one. The **quick** fox [jumps](http://x.y) 3.5 m! Last one.\n";
		expect(phrase(source, "**quick** fox", "**slow** fox")).toEqual({
			kind: "replaced",
			label: "Plan · Paragraph",
			anchor: 0,
			before: { text: "The quick fox jumps 3.5 m!" },
			after: { text: "The slow fox jumps 3.5 m!" },
		});
		expect(texts(phrase(source, "Last", "Final"))).toEqual(["replaced", "Last one.", "Final one."]);
	});

	it("comes with its whole sentence in Chinese", () => {
		const source = "今天**很**好。明天去北京！你说：“来吗？”后天回来。\n";
		expect(texts(phrase(source, "北京", "上海"))).toEqual(["replaced", "明天去北京！", "明天去上海！"]);
		expect(texts(phrase(source, "来吗", "去吗"))).toEqual(["replaced", "你说：“来吗？”", "你说：“去吗？”"]);
		expect(texts(phrase(source, "后天", "周五"))).toEqual(["replaced", "后天回来。", "周五回来。"]);
	});

	it("takes all sentences it touches, and the same ones on both sides", () => {
		const source = "One a. Two b. Three c. Four d.\n";
		expect(texts(phrase(source, "b. Three", "x. Drei"))).toEqual(["replaced", "Two b. Three c.", "Two x. Drei c."]);
		expect(texts(phrase(source, "Two b", "Two. B"))).toEqual(["replaced", "Two b.", "Two. B."]);
		expect(texts(phrase(source, "b. Three", "and three"))).toEqual(["replaced", "Two b. Three c.", "Two and three c."]);
		expect(texts(phrase(source, "Two b. ", "Two b. New. "))).toEqual(["replaced", "Three c.", "New. Three c."]);
	});

	it("keeps to its paragraph, item, or cell, and reads over a soft line ending", () => {
		expect(texts(phrase("One\ntwo three\nfour.\n\nNext\n", "three", "3"))).toEqual(["replaced", "One two three four.", "One two 3 four."]);
		expect(texts(phrase("- one\n- two\n  - deep one\n- three\n", "deep", "low"))).toEqual(["replaced", "deep one", "low one"]);
		expect(texts(phrase("| a | b |\n| - | - |\n| c d | e |\n", "c d", "c x"))).toEqual(["replaced", "c d", "c x"]);
		expect(texts(phrase("Rose is  \nred today.\n", "red", "blue"))).toEqual(["replaced", "Rose is\nred today.", "Rose is\nblue today."]);
	});

	it("shows the sentence when only the markup changed", () => {
		expect(texts(phrase("One. Two words. Three.\n", "words", "**words**"))).toEqual(["replaced", "Two words.", "Two words."]);
		expect(texts(phrase("One. See [here](http://a.b). Three.\n", "http://a.b", "http://c.d"))).toEqual(["replaced", "See here.", "See here."]);
	});

	it("that is taken out leaves the sentence, or is a deletion when nothing is left", () => {
		const cut = phrase("# Plan\n\nOne. Two very long. Three.\n", " very", "");
		expect(texts(cut)).toEqual(["replaced", "Two very long.", "Two long."]);
		expect(cut).toMatchObject({ label: "Plan · Paragraph" });
		expect(cut).not.toHaveProperty("anchor");
		expect(phrase("# Plan\n\nOne two.\n\nLast.\n", "One two.", "")).toEqual({ kind: "deleted", label: "Plan · Paragraph", before: { text: "One two." } });
	});

	it("never tears a surrogate pair apart", () => {
		expect(texts(phrase("Mood 😀 now.\n", "😀", "😁"))).toEqual(["replaced", "Mood 😀 now.", "Mood 😁 now."]);
	});
});

describe("blocks", () => {
	it("are given whole when they are replaced", () => {
		const doc = docOf("# Plan\n\nOne *a*. Two b.\n\nLast.\n");
		const { address, base } = find(doc, "One");
		expect(apply(doc, { op: "replace", address, base, content: "One *a*. Two c.\n\n## Next `x`\n\n- p\n- q" }).edits).toEqual([
			{ kind: "replaced", label: "Plan · Paragraph", anchor: 0, before: { text: "One a. Two b." }, after: { text: "One a. Two c.\nNext x\np\nq" } },
		]);
	});

	it("inserted have no text before", () => {
		const doc = docOf("# Plan\n\nLast.\n");
		expect(apply(doc, { op: "insert", at: "end", content: "> **New** quote.\n\n1. first\n2. second" }).edits).toEqual([
			{ kind: "inserted", label: "Plan · Quote", anchor: 0, after: { text: "New quote.\nfirst\nsecond" } },
		]);
	});

	it("deleted have no text after and no anchor, only the place where they were", () => {
		const doc = docOf("# Plan\n\nGone **now**.\n\n# Other\n\nLast.\n");
		const { address, base } = find(doc, "Gone");
		const result = apply(doc, { op: "delete", address, base });
		expect(result.anchors).toEqual([]);
		expect(result.edits).toEqual([{ kind: "deleted", label: "Plan · Paragraph", before: { text: "Gone now." } }]);
	});

	it("can be single items of a list", () => {
		const doc = docOf("- one\n- two\n  - deep\n- three\n");
		const list = find(doc, "one").address;
		const two = find(doc, "two", list);
		expect(apply(doc, { op: "replace", address: two.address, base: two.base, content: "- **2**\n  - low" }).edits?.map(texts)).toEqual([["replaced", "two\ndeep", "2\nlow"]]);
		expect(apply(doc, { op: "insert", after: find(doc, "one", list).address, content: "- between" }).edits?.map(texts)).toEqual([["inserted", undefined, "between"]]);
		const three = find(doc, "three", list);
		expect(apply(doc, { op: "delete", address: three.address, base: three.base }).edits?.map(texts)).toEqual([["deleted", "three", undefined]]);
	});

	it("read as text: code, formulas, tables, pictures, and references", () => {
		const doc = docOf("[r]: http://x.y\n\nA.\n");
		const content = "```js\nlet a;\n\nlet b;\n```\n\n$$\nx^2\n$$\n\n| a | **b** |\n| - | - |\n| c | |\n\nSee ![a cat](cat.png), $y$, [this][r] &amp; \\*that\\*.";
		expect(apply(doc, { op: "insert", at: "end", content }).edits?.[0].after?.text).toBe("let a;\n\nlet b;\nx^2\na\tb\nc\t\nSee a cat, y, this & *that*.");
	});
});

describe("a whole document", () => {
	const rewrite = (source: string, content: string) => {
		const doc = docOf(source);
		const base = /~(\S+),/.exec(textModule.read(doc, { maxBytes: 100_000 }).content)?.[1];
		return apply(doc, { op: "replace_document", base, content }).edits;
	};
	it("is given whole, before and after", () => {
		expect(rewrite("# A\n\nOne.\n", "# B\n\nOne.\n\n- two\n")).toEqual([{ kind: "replaced", label: "B", anchor: 0, before: { text: "A\nOne." }, after: { text: "B\nOne.\ntwo" } }]);
	});
	it("is an insertion when it was empty, and a deletion when it is emptied", () => {
		expect(rewrite("", "New.\n")).toEqual([{ kind: "inserted", label: "Paragraph", anchor: 0, after: { text: "New." } }]);
		expect(rewrite("# A\n\nOne.\n", "")).toEqual([{ kind: "deleted", label: "A", before: { text: "A\nOne." } }]);
	});
});

it("gives each operation its own pair, and each pair its own anchor", () => {
	const doc = docOf("# Plan\n\nAlpha one. Beta two.\n\nGone.\n\nMoved.\n\nLast.\n");
	const [alpha, gone, moved] = [find(doc, "Alpha"), find(doc, "Gone"), find(doc, "Moved")];
	const { anchors, edits } = apply(
		doc,
		{ op: "replace_text", address: alpha.address, expected: "one", content: "1" },
		{ op: "delete", address: gone.address, base: gone.base },
		{ op: "move", address: moved.address, base: moved.base, at: "end" },
		{ op: "insert", at: "end", content: "New." },
		{ op: "replace_text", address: alpha.address, expected: "two", content: "2" },
	);
	expect(edits?.map(texts)).toEqual([
		["replaced", "Alpha one.", "Alpha 1."],
		["deleted", "Gone.", undefined],
		["inserted", undefined, "New."],
		["replaced", "Beta two.", "Beta 2."],
	]);
	const places = edits?.map(({ anchor }) => {
		const range = anchor === undefined ? undefined : resolveAnchorRange(doc, anchors[anchor]);
		return range && sourceOf(doc).toString().slice(range.from, range.to);
	});
	expect(places).toEqual(["1", undefined, "New.", "2"]);
});

it("differs in the replaced word and nothing else, on real documents", () => {
	let compared = 0;
	for (const { path, source } of corpus().filter((file) => file.source.length < 30_000)) {
		const rng = random(seedOf(path));
		const doc = docOf(source);
		const blocks = [...textModule.read(doc, { maxBytes: 1_000_000 }).content.matchAll(/^@(b\S+) ~\S+\n([\s\S]*?)\n\n(?=@b|$)/gm)];
		for (let i = 0; i < 20; i++) {
			const [, address, content] = rng.pick(blocks);
			const word = /[A-Za-z]{5,}/.exec(content)?.[0];
			if (!word || content.split(word).length !== 2) continue;
			const copy = new Y.Doc();
			Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
			const [pair] = apply(copy, { op: "replace_text", address, expected: word, content: "Zebra" }).edits ?? [];
			// A word of a link target or of the language of code is not text: then the two are the same.
			const { before, after } = pair;
			expect(before?.text, path).toBeTruthy();
			expect([before?.text, before?.text.replace(word, "Zebra")], `${path}: ${word}`).toContain(after?.text);
			if (before?.text !== after?.text) compared++;
		}
	}
	expect(compared).toBeGreaterThan(400);
});

it("finds sentences in a long run of dots without going over it again and again", () => {
	const dots = ".".repeat(200_000);
	expect(texts(phrase(`${dots}x word\n`, "word", "term"))).toEqual(["replaced", `${dots}x word`, `${dots}x term`]);
}, 5_000);

it("says replaced when a divider makes way for text", () => {
	const doc = docOf("One.\n\n---\n\nTwo.\n");
	const { address, base } = find(doc, "---");
	expect(apply(doc, { op: "replace", address, base, content: "Text." }).edits?.map(texts)).toEqual([["replaced", "", "Text."]]);
});

it("reports no pair for a block that only moved", () => {
	const doc = docOf("One.\n\nTwo.\n");
	const { address, base } = find(doc, "One");
	const result = apply(doc, { op: "move", address, base, at: "end" });
	expect(result.anchors).toHaveLength(1);
	expect(result).not.toHaveProperty("edits");
});

it("goes through the server with a very long block cut, and comes back the same for a repeated edit", () => {
	const docs = createMemoryDocuments({ modules: [textModule], seed: [{ id: "doc", type: "text", title: "Test", source: `${"长".repeat(3_000)}\n` }] });
	const { address, base } = find(docs.authority("doc").doc, "长");
	const call = () => docs.agent({ sessionId: "s", name: "Ada" }).edit("doc", [{ op: "replace", address, base, content: "短。" }], { changeId: "call_1" }).change;
	const change = call();
	expect(change.edits).toEqual([{ kind: "replaced", label: "Paragraph", anchor: 0, before: { text: "长".repeat(DOCUMENT_LIMITS.editTextChars), cut: true }, after: { text: "短。" } }]);
	expect(call()).toEqual(change);
});
