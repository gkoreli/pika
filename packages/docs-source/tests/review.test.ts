import { groupProposals, proposedDocument } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { expect, it } from "vitest";
import { typstMain, typstModule, webModule, webSource } from "../src/index.ts";

for (const module of [typstModule, webModule]) {
	it("keeps both sides of a Direct " + module.type + " edit on the card and links to its new words", () => {
		const line = module.type === "typst" ? "Some words." : "<p>Some words.</p>";
		const source = module.type === "typst" ? "= Heading\n" + line : "<main>\n" + line + "\n</main>";
		const docs = createMemoryDocuments({ modules: [module], seed: [{ id: "doc", type: module.type, title: "Test", source }] });
		const agent = docs.agent({ sessionId: "ada", name: "Ada" });
		const { change } = agent.edit("doc", [{ op: "replace", expected: "words", content: "suggestions" }]);
		expect(change.edits).toMatchObject([{ kind: "replaced", before: { text: line }, after: { text: line.replace("words", "suggestions") }, anchor: 0 }]);
		expect(change.anchors[0]?.quote).toContain("suggestions");
	});

	it("previews " + module.type + " separately and applies the stored edit at the right line after an owner insertion", () => {
		const source =
			module.type === "typst" ? "= Heading\nKeep this.\nSome words.\n" : "<main>\n<h1>Headline</h1>\n<p>Some words.</p>\n</main>";
		const docs = createMemoryDocuments({ modules: [module], seed: [{ id: "doc", type: module.type, title: "Test", source }] });
		const authority = docs.authority("doc");
		authority.execute({ type: "agent.writes", mode: "review" });
		const agent = docs.agent({ sessionId: "ada", name: "Ada" });
		agent.edit("doc", [{ op: "replace", expected: "words", content: "suggestions" }]);
		const entries = [...authority.proposalEntries()];
		const place = groupProposals("doc", authority.doc, module, entries)[0]!.edits[0]!;
		expect(place.before?.text).toContain("Some words.");
		expect(place.after?.text).toContain("Some suggestions.");
		const { doc, skipped } = proposedDocument(authority.doc, module, entries);
		const text = (d: typeof doc) => (module.type === "typst" ? typstMain(d)!.text! : webSource(d));
		expect(text(authority.doc).toString()).toBe(source);
		expect(text(doc).toString()).toBe(source.replace("words", "suggestions"));
		expect(skipped).toEqual([]);
		doc.destroy();
		const owner = proposedDocument(authority.doc, module, []).doc;
		owner.once("update", (bytes: Uint8Array) => authority.applyOwnerUpdate(bytes));
		text(owner).insert(0, "Some words.\n");
		owner.destroy();
		expect(authority.execute({ type: "proposal.accept", items: [place] })).toMatchObject({ left: [] });
		expect(text(authority.doc).toString()).toBe("Some words.\n" + source.replace("words", "suggestions"));
	});
}
it("keeps file creation and subsequent edits together as one Typst proposal", () => {
	const docs = createMemoryDocuments({ modules: [typstModule], seed: [{ id: "doc", type: "typst", title: "T", source: "= Main" }] });
	const authority = docs.authority("doc");
	authority.execute({ type: "agent.writes", mode: "review" });
	const agent = docs.agent({ name: "Ada", sessionId: "ada" });
	agent.edit("doc", [{ op: "create_file", address: "other.typ", content: "Draft" }]);
	agent.edit("doc", [{ op: "replace", address: "other.typ", expected: "Draft", content: "Revised" }]);
	const entries = [...authority.proposalEntries()];
	expect(entries).toHaveLength(1);
	expect(entries[0]!.edit.place.after?.text).toBe("Revised");
	expect(authority.execute({ type: "proposal.accept", items: [entries[0]!.edit] })).toMatchObject({ left: [] });
	expect(agent.read("doc", { address: "other.typ" }).content).toContain("Revised");
});

it("shows the replacement when the owner rewrote a whole line, but never accepts it by context", () => {
	const original = "Prelude\nAll original words.\nEpilogue";
	const docs = createMemoryDocuments({ modules: [webModule], seed: [{ id: "doc", type: "web", title: "Page", source: original }] });
	const authority = docs.authority("doc");
	authority.execute({ type: "agent.writes", mode: "review" });
	docs.agent({ sessionId: "ada", name: "Ada" }).edit("doc", [{ op: "replace", expected: "original", content: "suggested" }]);
	const owner = proposedDocument(authority.doc, webModule, []).doc;
	owner.once("update", (bytes: Uint8Array) => authority.applyOwnerUpdate(bytes));
	owner.transact(() => {
		webSource(owner).delete(8, "All original words.".length);
		webSource(owner).insert(8, "My own version.");
	});
	owner.destroy();
	const place = groupProposals("doc", authority.doc, webModule, [...authority.proposalEntries()])[0]!.edits[0]!;
	expect(place).toMatchObject({ state: "outdated", current: { text: "My own version." } });
	expect(authority.execute({ type: "proposal.accept", items: [place] })).toMatchObject({ decided: [] });
});
