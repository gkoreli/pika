/** A comment whose words are replaced marks the new ones. */
import { type AgentRef, anchorsOf } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createTextAnchor, resolveAnchorRange, sourceOf, textModule, writeSource } from "../src/index.ts";

const ada: AgentRef = { sessionId: "session-ada", name: "Ada" };
const text = (doc: Y.Doc) => sourceOf(doc).toString();

/** A document with a comment on the words in brackets. */
function commented(source: string, clientId?: number): Y.Doc {
	const doc = new Y.Doc();
	if (clientId !== undefined) doc.clientID = clientId;
	textModule.initialize(doc, { title: "", source: source.replace(/[[\]]/g, "") });
	anchorsOf(doc).set("thread:1", createTextAnchor(doc, source.indexOf("["), source.indexOf("]") - 1));
	return doc;
}
function marked(doc: Y.Doc, anchor = anchorsOf(doc).get("thread:1")!): string {
	const range = resolveAnchorRange(doc, anchor);
	const all = text(doc);
	return range ? `${all.slice(0, range.from)}[${all.slice(range.from, range.to)}]${all.slice(range.to)}` : all;
}
const rewrite = (doc: Y.Doc, next: string) => doc.transact(() => writeSource(doc, 0, text(doc).length, next));
const put = (doc: Y.Doc, from: string, to: string) => {
	const at = text(doc).indexOf(from);
	if (at < 0) throw new Error(`no ${from}`);
	doc.transact(() => writeSource(doc, at, at + from.length, to));
};

describe("a comment on replaced words", () => {
	for (const [source, expected, content, result] of [
		["The [first release] is near.\n", "first release", "first public version", "The [first public version] is near.\n"],
		["Please [Join Friday] at noon.\n", "Join Friday", "Join tomorrow", "Please [Join tomorrow] at noon.\n"],
		["Please [Join Friday] at noon.\n", "Join", "Meet", "Please [Meet Friday] at noon.\n"],
		["Please [Join Friday] at noon.\n", "Friday", "tomorrow", "Please [Join tomorrow] at noon.\n"],
		["The [release] is near.\n", "release", "version", "The [version] is near.\n"],
	] as const) {
		it(`marks "${content}" after an agent wrote it for "${expected}" in "${source.trim()}", and the old words after the revert`, async () => {
			const plain = source.replace(/[[\]]/g, "");
			const docs = createMemoryDocuments({ modules: [textModule], seed: [{ id: "doc", type: "text", title: "Test", source: plain }] });
			const sessions = [docs.client.open("doc"), docs.addClient().client.open("doc")] as const;
			const [session] = sessions;
			const seen = () => sessions.map((each) => each.threads.get()[0] && marked(each.doc, each.threads.get()[0]!.anchor));
			try {
				await expect.poll(() => sessions.map((each) => each.connection.get().state)).toEqual(["live", "live"]);
				session.createThread(createTextAnchor(session.doc, source.indexOf("["), source.indexOf("]") - 1), "Why?");
				await expect.poll(seen).toEqual([source, source]);
				const address = /^@(\S+) ~/m.exec(docs.agent(ada).read("doc").content)![1]!;
				docs.agent(ada).edit("doc", [{ op: "replace_text", address, expected, content }]);
				await expect.poll(seen).toEqual([result, result]);
				await expect.poll(() => session.changes.get().length).toBe(1);
				expect(await session.revertChange(session.changes.get()[0]!.id)).toEqual({ ok: true });
				await expect.poll(seen).toEqual([source, source]);
			} finally {
				for (const each of sessions) each.close();
			}
		});
	}

	it("goes with words that were moved, and not to those that took their place", () => {
		// Exactly the marked word is replaced by another one, and is written elsewhere.
		const swapped = commented("One [Alpha] two Bravo three.\n");
		rewrite(swapped, "One Bravo two Alpha three.\n");
		expect(marked(swapped)).toBe("One Bravo two [Alpha] three.\n");
		const back = commented("One Alpha two [Bravo] three.\n");
		rewrite(back, "One Bravo two Alpha three.\n");
		expect(marked(back)).toBe("One [Bravo] two Alpha three.\n");
	});

	it("follows several changes of one rewrite", () => {
		const doc = commented("Hi all. [Join Friday] at noon.\n");
		rewrite(doc, "Hello all. Join tomorrow at one.\n");
		expect(marked(doc)).toBe("Hello all. [Join tomorrow] at one.\n");
	});
});

describe("two people at once", () => {
	for (const [first, second] of [[1, 2], [2, 1]] as const) {
		const both = (source: string) => {
			const a = commented(source, first);
			const b = new Y.Doc();
			b.clientID = second;
			Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
			return { a, b, sync: () => {
				Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
				Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
				expect(marked(a)).toBe(marked(b));
				return marked(a);
			} };
		};
		it(`replacing the end and writing elsewhere hold both (${first} and ${second})`, () => {
			const { a, b, sync } = both("Please [Join Friday] at noon.\n");
			put(a, "Friday", "tomorrow");
			put(b, "noon", "one");
			put(b, "Please", "Now");
			expect(sync()).toBe("Now [Join tomorrow] at one.\n");
		});
		it(`replacing the end and the beginning (${first} and ${second})`, () => {
			const { a, b, sync } = both("Please [Join us Friday] at noon.\n");
			put(a, "Friday", "tomorrow");
			put(b, "Join", "Meet");
			// The comment has one place, and the one written last holds: here the end that the other did not know is lost.
			expect(sync()).toBe(first === 1 ? "Please [Meet us ]tomorrow at noon.\n" : "Please [Meet us tomorrow] at noon.\n");
		});
	}
});
