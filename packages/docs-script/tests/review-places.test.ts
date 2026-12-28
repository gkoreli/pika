import { readFileSync } from "node:fs";
import { diagramModule, readDiagram } from "@pika/docs-diagram";
import { contentOf, findSlide, plainText, readDeck, slidesModule } from "@pika/docs-slides";
import { type DocumentTypeModule, groupProposals, type ProposalDecision, type ProposalRef, proposedDocument } from "@pika/documents";
import { DocumentAuthority } from "@pika/documents/authority";
import { createMemoryStorage } from "@pika/documents/storage";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { runDocumentScript } from "../src/index.ts";

const wasm = new WebAssembly.Module(readFileSync(new URL("../generated/quickjs.wasm", import.meta.url)));
const agent = { sessionId: "a", name: "Ada" };
function setup(module: DocumentTypeModule) {
	const storage = createMemoryStorage();
	const options = { module, storage, now: Date.now, emit: () => {} };
	const host = DocumentAuthority.create(options, { id: "doc", title: "Draft" });
	let n = 0;
	const mode = (mode: "review" | "direct") => host.execute({ type: "agent.writes", mode });
	mode("review");
	const script = (script: string, changeId = "chg_" + ++n, dryRun = false) =>
		runDocumentScript(wasm, () => host, { script, changeId, agent, turnId: "turn", seen: host.revision, dryRun });
	const list = () => groupProposals("doc", host.doc, module, [...host.proposalEntries()]).flatMap((g) => g.edits);
	const preview = () => proposedDocument(host.doc, module, [...host.proposalEntries()]);
	const decide = (ref: ProposalRef, places?: string[], accept = true) =>
		host.execute({
			type: accept ? "proposal.accept" : "proposal.reject",
			items: [{ id: ref.id, revision: ref.revision, ...(places && { places }) }],
		}) as unknown as ProposalDecision;
	const owner = (change: (doc: Y.Doc) => void) => {
		const doc = new Y.Doc();
		Y.applyUpdate(doc, host.encodeState());
		doc.once("update", (bytes: Uint8Array) => host.applyOwnerUpdate(bytes));
		doc.transact(() => change(doc));
		doc.destroy();
	};
	return { host, script, list, mode, preview, decide, owner, reload: () => new DocumentAuthority(options) };
}
it("keeps one script as one proposal across a reload, revision, partial rejection, undo and a stale slide", async () => {
	const { host, list, script, preview, decide, owner, reload } = setup(slidesModule);
	const code = 'doc.slide(1).notes="first";doc.addSlide({layout:"heading",title:"Next"});doc.addSlide({layout:"heading",title:"Last"})';
	await script(code, "preview", true);
	expect(list()).toEqual([]);
	const result = await script(code, "first");
	expect(result.status).toBe("proposed");
	expect((await script(code, "first")).replayed).toBe(true);
	expect(readDeck(host.doc).slides).toHaveLength(1);
	expect(host.changes()).toHaveLength(0);
	const before = list()[0]!;
	expect(before.parts).toHaveLength(3);
	expect([...reload().proposalEntries()]).toHaveLength(1);
	const shown = preview();
	const ids = readDeck(shown.doc).slides.map((s) => s.id);
	shown.doc.destroy();
	await script('doc.slide(2).placeholder("title").text="Second"');
	expect(list()).toHaveLength(1);
	expect(decide(before).decided).toEqual([]);
	const edit = list()[0]!;
	expect(edit.id).toBe(before.id);
	const second = edit.parts![1]!;
	const rejected = decide(edit, [second.key], false);
	expect([...reload().proposalEntries()].find((p) => p.edit.id === rejected.decided[0])?.edit.decisionSummary)
		.toContain("Rejected 1 of 3 places from Ada: Slide 2");
	expect(list()[0]!.parts).toHaveLength(2);
	host.execute({ type: "proposal.reopen", item: { id: rejected.decided[0]!, revision: edit.revision + 1 } });
	expect(list()).toHaveLength(2);
	expect([...reload().proposalEntries()].find((p) => p.edit.id === rejected.decided[0])?.edit.decisionSummary).toBeUndefined();
	owner((doc) => {
		const notes = findSlide(contentOf(doc), ids[0]!).get("notes") as Y.Text;
		notes.insert(0, "Owner");
	});
	const main = list().find((e) => e.id === edit.id)!;
	expect(main.parts!.filter((p) => p.why)).toHaveLength(1);
	const accepted = decide(main);
	expect(accepted.left[0]!.why).toMatch(/1 place/);
	expect(readDeck(host.doc).slides.map((s) => s.id)).toEqual([ids[0], ids[2]]);
	expect(host.changes()).toHaveLength(1);
	expect(host.changes()[0]?.summary).toContain("Accepted 1 of 3 places from Ada: Slide 3");
	expect(list().find((e) => e.id === edit.id)?.state).toBe("outdated");
	const other = list().find((e) => e.id !== edit.id)!;
	decide(other);
	const title = readDeck(host.doc).slides[1]!.elements.find((e) => e.ph === "title")!;
	expect("text" in title && plainText(title.text)).toBe("Second");
	host.execute({ type: "change.revert", changeId: accepted.decided[0]! });
	expect(readDeck(host.doc).slides.map((s) => s.id)).toEqual(ids.slice(0, 2));
});
it("never accepts a connector without its endpoints, then accepts the same line after both nodes", async () => {
	const { script, list, host, decide } = setup(diagramModule);
	await script('doc.page().graph({nodes:[{ref:"a",text:"Alpha"},{ref:"b",text:"Beta"}],edges:[{from:"a",to:"b",text:"read"}]})');
	const edit = list()[0]!;
	expect(edit.parts).toHaveLength(3);
	const edge = edit.parts!.find((p) => p.anchor?.quote === "read")!;
	expect(decide(edit, [edge.key]).decided).toEqual([]);
	expect(readDiagram(host.doc).pages[0]!.elements).toHaveLength(0);
	decide(
		edit,
		edit.parts!.filter((p) => p.key !== edge.key).map((p) => p.key),
	);
	expect(readDiagram(host.doc).pages[0]!.elements).toHaveLength(2);
	decide(list()[0]!);
	expect(diagramModule.validate(host.doc)).toEqual([]);
	expect(readDiagram(host.doc).pages[0]!.elements).toHaveLength(3);
});
it("gives document_edit the same Review boundary as document_script", () => {
	const { host, list, decide } = setup(slidesModule);
	host.applyAgentEdit({
		agent,
		turnId: "turn",
		changeId: "edit",
		ops: [
			{ op: "add_slide", layout: "blank" },
			{ op: "add_slide", layout: "blank" },
		],
	});
	expect(list()).toHaveLength(1);
	expect(readDeck(host.doc).slides).toHaveLength(1);
	expect(host.agentRead({ maxBytes: 12000 }, agent).content).toContain("Your open proposal");
	decide(list()[0]!);
	expect(readDeck(host.doc).slides).toHaveLength(3);
});

it("keeps a 3,000-operation script as one decision with stable slide ids", async () => {
	const { script, host, list, preview, decide } = setup(slidesModule);
	const t0 = performance.now();
	await script(
		'for(let i=0;i<40;i++){const s=doc.addSlide({layout:"blank"});s.grid(Array.from({length:74},(_,j)=>({shape:"rect",fill:j%2?"accent":"surface"})),{cols:12,gap:1,at:{x:8,y:8,w:1264,h:704}})}',
	);
	const t1 = performance.now();
	const edits = list();
	expect(edits).toHaveLength(1);
	expect(edits[0]!.parts).toHaveLength(40);
	const proposed = preview();
	const expected = readDeck(proposed.doc).slides.map((s) => s.id);
	proposed.doc.destroy();
	const t2 = performance.now();
	const decision = decide(edits[0]!);
	const t3 = performance.now();
	expect(decision.decided).toHaveLength(1);
	expect(readDeck(host.doc).slides.map((s) => s.id)).toEqual(expected);
	expect(host.changes()).toHaveLength(1);
	console.log("3,000 operations, ms", { script: t1 - t0, open: t2 - t1, accept: t3 - t2 });
}, 30000);

it("retains a deleted slide only in the review strip, never in the accepted deck", async () => {
	const { host, script, mode, list, decide, preview } = setup(slidesModule);
	mode("direct");
	await script('doc.addSlide({layout:"heading", title:"Studio rules"})');
	mode("review");
	expect((await script("doc.slide(2).remove()")).status).toBe("proposed");
	const [proposal] = list();
	expect(proposal!.parts?.[0]).toMatchObject({ kind: "deleted", label: expect.stringContaining("Studio rules") });
	const strip = proposedDocument(host.doc, slidesModule, [...host.proposalEntries()], true);
	const exact = preview();
	expect(readDeck(strip.doc).slides).toHaveLength(2);
	expect(readDeck(exact.doc).slides).toHaveLength(1);
	strip.doc.destroy();
	exact.doc.destroy();
	expect(decide(proposal!).left).toEqual([]);
	expect(readDeck(host.doc).slides).toHaveLength(1);
});

for (const [type, module] of [
	["slides", slidesModule],
	["diagram", diagramModule],
] as const) {
	it(type + ": exposes the actual words and preserves the owner's edit through every accept path", () => {
		const { host, mode, list, decide, owner } = setup(module);
		const slides = type === "slides";
		const page = (doc: Y.Doc) =>
			[...(doc.getMap(slides ? "content" : "diagram").get(slides ? "slides" : "pages") as Y.Map<Y.Map<unknown>>).values()][0]!;
		const elements = (doc: Y.Doc) => page(doc).get("els") as Y.Map<Y.Map<unknown>>;
		mode("direct");
		host.applyAgentEdit({
			agent,
			turnId: "turn",
			changeId: "setup",
			ops: slides
				? [
						{
							op: "add",
							slide: [...(contentOf(host.doc).get("slides") as Y.Map<unknown>).keys()][0]!,
							element: { type: "shape", x: 10, y: 10, w: 100, h: 80, text: "Before" },
						},
					]
				: [{ op: "add", nodes: [{ text: "Before" }] }],
		});
		const id = [...elements(host.doc)].find(([, el]) => String(el.get("text")).includes("Before"))![0];
		const text = (doc: Y.Doc) => elements(doc).get(id)!.get("text") as Y.Text;
		mode("review");
		host.applyAgentEdit({ agent, turnId: "turn", changeId: "words", ops: [{ op: "replace_text", id, find: "Before", replace: "After" }] });
		const seen = list()[0]!;
		expect(seen).toMatchObject({ before: { text: "Before" }, after: { text: "After" }, state: "open" });
		owner((doc) => {
			text(doc).insert(0, "Owner ");
		});
		const stale = list()[0]!;
		expect(stale).toMatchObject({ current: { text: "Owner Before" }, after: { text: "After" }, state: "outdated" });
		expect(host.agentRead({ maxBytes: 10000 }, agent).content).toContain("Current: Owner Before");
		expect(host.agentRead({ maxBytes: 10000, proposal: stale.id }, agent).content).toContain('"current":"Owner Before"');
		expect(decide(seen, [seen.parts![0]!.key]).decided).toEqual([]);
		expect(decide(stale).decided).toEqual([]);
		host.applyAgentEdit({
			agent: { ...agent, sessionId: "another" },
			turnId: "turn",
			changeId: "other",
			ops: slides ? [{ op: "add_slide", layout: "blank" }] : [{ op: "add", nodes: [{ text: "Different" }] }],
		});
		const result = host.execute({
			type: "proposal.accept",
			items: list().map(({ id, revision }) => ({ id, revision })),
		}) as unknown as ProposalDecision;
		expect(result.decided).toHaveLength(1);
		expect(list().map((e) => e.id)).toEqual([seen.id]);
		expect(String(text(host.doc))).toContain("Owner Before");
	});
}

it("keeps the complete diagram name in History past the end of its visible excerpt", async () => {
	const { script, list, host, decide } = setup(diagramModule);
	const name = "Deliver half the labelled archive cases to the north entrance before registration. ".repeat(3).trim();
	await script('doc.page().graph({nodes:[{ref:"a",text:' + JSON.stringify(name) + '}],edges:[]})');
	decide(list()[0]!);
	expect(host.changes()[0]?.summary).toBe("Accepted 1 of 1 place from Ada: " + name);
});
