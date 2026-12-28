import { groupProposals, type ProposalRef, proposedDocument } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { sourceOf, textModule, writeSource } from "../src/index.ts";

const ada = { name: "Ada", sessionId: "ada" };
const source = "First **answer** here. Another sentence.\n\nThis stays.\n\nLast paragraph.\n";
async function setup() {
	const docs = createMemoryDocuments({ modules: [textModule], seed: [{ id: "doc", type: "text", title: "Test", source }] });
	const session = docs.client.open("doc");
	for (let i = 0; i < 200 && session.connection.get().state !== "live"; i++) await new Promise((r) => setTimeout(r, 5));
	const review = session.review!;
	await review.setMode("review");
	const agent = docs.agent(ada);
	const edits = () => groupProposals("doc", session.doc, textModule, review.entries.get()).flatMap((p) => p.edits);
	return { docs, session, review, agent, edits, live: () => sourceOf(session.doc).toString() };
}
it("keeps the owners' Markdown live and renders only the display text of the net change, even after a revision", async () => {
	const { docs, session, review, agent, edits, live } = await setup();
	try {
		const address = /^@(\S+) ~/m.exec(agent.read("doc").content)![1]!;
		const first = agent.edit("doc", [{ op: "replace_text", address, expected: "answer", content: "draft" }]);
		expect(first.change.summary).toContain("Proposed");
		await expect.poll(() => edits().length).toBe(1);
		const before = edits()[0]!;
		expect(before.before?.text).toContain("First answer");
		expect(before.after?.text).toContain("First draft");
		expect(before.before?.text).not.toContain("**");
		agent.edit("doc", [{ op: "replace_text", address, expected: "draft", content: "revision" }]);
		await expect.poll(() => edits()[0]?.revision).toBe(2);
		const revised = edits()[0]!;
		expect(revised.id).toBe(before.id);
		expect(revised.after?.text).toContain("First revision");
		expect(live()).toBe(source);
		const shown = proposedDocument(session.doc, textModule, review.entries.get());
		const preview = review.preview(Y.encodeStateAsUpdate(shown.doc));
		try {
			expect(preview.readOnly).toBe(true);
			expect(sourceOf(preview.doc).toString()).toBe(source.replace("answer", "revision"));
			expect(docs.authority("doc").revision).toBe(0);
		} finally {
			preview.close();
			shown.doc.destroy();
		}
		const at = live().indexOf("Another");
		session.doc.transact(() => writeSource(session.doc, at, at + 7, "A new"), session.localOrigin);
		// A word elsewhere in the same sentence belongs on both sides.
		const here = live().indexOf("here");
		session.doc.transact(() => writeSource(session.doc, here, here + 4, "today"), session.localOrigin);
		const current = edits()[0]!;
		expect(current.before?.text).toContain("First answer today.");
		expect(current.after?.text).toContain("First revision today.");
		const result = await review.decide("accept", [revised]);
		expect(result.left).toEqual([]);
		expect(live()).toBe(source.replace("answer", "revision").replace("Another", "A new").replace("here", "today"));
	} finally {
		session.close();
	}
});
it("accepts unaffected paragraphs of one whole-document rewrite and keeps the stale part open", async () => {
	const { session, review, agent, edits, live } = await setup();
	try {
		agent.edit("doc", [
			{ op: "replace_document", expected: source, content: source.replace("answer", "version").replace("Last", "Final") },
		]);
		await expect.poll(() => edits().length).toBe(2);
		const choices: ProposalRef[] = edits();
		const at = live().indexOf("answer");
		session.doc.transact(() => writeSource(session.doc, at, at + 6, "owner"), session.localOrigin);
		const result = await review.decide("accept", choices);
		expect(result.decided).toHaveLength(1);
		expect(result.left).toHaveLength(1);
		expect(live()).toBe(source.replace("answer", "owner").replace("Last", "Final"));
		expect(edits()[0]?.state).toBe("outdated");
	} finally {
		session.close();
	}
});
