import { expect, it } from "vitest";
import * as Y from "yjs";
import { type AuthorityEvent, DocumentAuthority } from "../src/authority.ts";
import { type AgentOp, type AgentRef, DOCUMENT_LIMITS as LIMITS, type ProposalDecision, type ProposalRef } from "../src/index.ts";
import type { ProposalAnswer } from "../src/proposal-store.ts";
import { createMemoryStorage } from "../src/storage.ts";
import { createTestModule } from "../src/testing.ts";

const ada = { sessionId: "ada", name: "Ada" };
const bob = { sessionId: "bob", name: "Bob" };
const replace = (expected: string, content: string) => ({ op: "replace", expected, content });
function setup(source = "one two three", type = "text", module = createTestModule(type)) {
	const storage = createMemoryStorage();
	const events: AuthorityEvent[] = [];
	let clock = 0,
		seq = 0;
	const options = {
		storage,
		module,
		now: () => ++clock,
		emit: (event: AuthorityEvent) => {
			events.push(event);
		},
	};
	const authority = DocumentAuthority.create(options, { id: "doc", title: "Review", source });
	const edit = (ops: AgentOp[], agent: AgentRef = ada, proposal?: string, changeId = "call_" + ++seq) =>
		authority.applyAgentEdit({ agent, turnId: "turn_" + seq, changeId, ops, ...(proposal && { proposal }) }) as ProposalAnswer;
	const mode = (mode: "direct" | "review") => authority.execute({ type: "agent.writes", mode });
	const read = (agent: AgentRef, proposal?: string) =>
		authority.agentRead({ maxBytes: 64000, ...(proposal && { proposal }) }, agent).content;
	const decide = (items: ProposalRef[], type: "proposal.accept" | "proposal.reject" = "proposal.accept") =>
		authority.execute({ type, items }) as unknown as ProposalDecision;
	const owner = (at: number, count: number, insert: string) => {
		const doc = new Y.Doc();
		Y.applyUpdate(doc, authority.encodeState());
		const text = doc.getText("body");
		doc.once("update", (bytes: Uint8Array) => authority.applyOwnerUpdate(bytes));
		doc.transact(() => {
			if (count) text.delete(at, count);
			if (insert) text.insert(at, insert);
		});
		doc.destroy();
	};
	return {
		authority,
		events,
		storage,
		edit,
		mode,
		read,
		decide,
		owner,
		live: () => authority.doc.getText("body").toString(),
		reload: () => new DocumentAuthority(options),
	};
}
it("defaults to Direct, advertises capability only where supported, and keeps both kinds across a switch and a reload", () => {
	for (const type of ["table", "unknown"]) {
		const { authority, mode } = setup("", type);
		expect(authority.summary().agentWrites).toBeUndefined();
		expect(() => mode("review")).toThrow();
	}
	const { authority, mode, edit, read, live, reload, decide } = setup();
	expect(authority.summary().agentWrites).toBe("direct");
	const first = edit([replace("one", "first")]);
	mode("review");
	expect(reload().summary().agentWrites).toBe("review");
	const proposed = edit([replace("three", "third")]);
	expect(proposed.change.summary).toMatch(/^Proposed, not applied/);
	expect(reload().changes()).toEqual([first.change]);
	expect(live()).toBe("first two three");
	expect(read(ada)).toContain("first two third");
	mode("direct");
	expect(read(ada)).toContain("first two three");
	expect(edit([replace("three", "third")], ada, undefined, proposed.change.id)).toEqual(proposed);
	expect(live()).toBe("first two three");
	expect(decide(proposed.proposals).decided).toHaveLength(1);
	expect(live()).toBe("first two third");
	expect(authority.changes().map((c) => c.status)).toEqual(["pending", "kept"]);
});
it("projects only one's own proposals, folds later turns into a stable id, and refuses the revision the owner used to see", () => {
	const { authority, mode, edit, read, live, decide, reload } = setup();
	mode("review");
	const first = edit([{ op: "append", content: "\n\nNew section." }]).proposals[0]!;
	expect(read(ada)).toContain("New section.");
	expect(read(bob)).not.toContain("New section.");
	expect(read(bob, first.id)).toContain("New section.");
	expect(() => edit([replace("two", "2")], bob, first.id)).toThrow();
	const second = edit([replace("New", "Better")]).proposals[0]!;
	expect(second).toEqual({ id: first.id, revision: first.revision + 1 });
	expect([...reload().proposalEntries()]).toHaveLength(1);
	expect(read(ada, first.id)).toContain("Better section.");
	expect(decide([first]).left[0]?.why).toMatch(/updated/);
	expect(live()).toBe("one two three");
	expect(decide([second]).decided).toEqual([first.id]);
	expect(live()).toBe("one two three\n\nBetter section.");
	expect(authority.changes()[0]).toMatchObject({ author: { agent: ada }, status: "kept", revertible: true, accepted: true });
	authority.execute({ type: "change.revert", changeId: first.id });
	expect(live()).toBe("one two three");
	expect(() => authority.execute({ type: "proposal.reopen", item: second })).toThrow();
});
it("keeps independent deletions separate and accepts only the places that still apply", () => {
	const { authority, mode, edit, owner, read, decide, live } = setup();
	mode("review");
	const items = edit([replace("one", "1"), replace("three", "3")]).proposals;
	expect(items).toHaveLength(2);
	owner(0, 3, "owner");
	const result = decide(items);
	expect(result.decided).toEqual([items[1]!.id]);
	expect(result.left.map((p) => p.id)).toEqual([items[0]!.id]);
	expect(live()).toBe("owner two 3");
	expect(read(ada)).toContain("outdated");
	const update = edit([replace("owner", "first")], ada, items[0]!.id).proposals[0]!;
	expect(update.id).toBe(items[0]!.id);
	expect(update.revision).toBe(2);
	expect([...authority.proposalEntries()]).toHaveLength(1);
	expect(decide([update]).decided).toHaveLength(1);
	expect(live()).toBe("first two 3");
});
it("decides in creation order, reports overlaps, rejects without touching the document, and undoes rejection across reloads", () => {
	const { mode, edit, decide, read, live, reload } = setup();
	mode("review");
	const first = edit([replace("two", "2")]).proposals[0]!;
	const later = edit([replace("two", "II")], bob).proposals[0]!;
	const result = decide([later, first]);
	expect(result.decided).toEqual([first.id]);
	expect(result.left[0]?.id).toBe(later.id);
	expect(live()).toBe("one 2 three");
	decide([later], "proposal.reject");
	expect(read(bob)).toContain("Rejected");
	const fresh = reload();
	fresh.execute({ type: "proposal.reopen", item: { id: later.id, revision: later.revision + 1 } });
	expect([...fresh.proposalEntries()][0]?.edit).toMatchObject({ status: "open", revision: later.revision + 2 });
	expect(live()).toBe("one 2 three");
});
it("never writes a partial edit or allows a script to bypass Review", () => {
	const { authority, mode, edit, live, events } = setup();
	mode("review");
	expect(() => edit([replace("one", "1"), replace("oops", "!")])).toThrow();
	expect(() =>
		authority.applyAgentScript({ agent: ada, changeId: "call_script", turnId: "turn" }, (copy) => {
			copy.getText("body").insert(0, "!");
			return { summary: "", anchors: [], output: "", advance: false };
		}),
	).toThrow(/Review/);
	expect([...authority.proposalEntries()]).toHaveLength(0);
	expect(events.map((e) => e.type)).toEqual(["summary"]);
	expect(live()).toBe("one two three");
});
it("refuses the 201st proposal without accepting or losing any of the first 200", () => {
	const { authority, mode, edit, live, reload, decide } = setup("original");
	mode("review");
	for (let i = 0; i < LIMITS.openProposals; i++) edit([replace("original", "change " + i)], { sessionId: "agent" + i, name: "Agent" });
	expect(() => edit([replace("original", "last")])).toThrow(/too many open proposals/);
	const waiting = [...reload().proposalEntries()];
	expect(waiting).toHaveLength(200);
	expect(authority.changes()).toEqual([]);
	expect(live()).toBe("original");
	const result = decide(waiting.map(({ edit }) => edit).reverse());
	expect(result.decided).toEqual([waiting[0]!.edit.id]);
	expect(result.left).toHaveLength(199);
	expect([...reload().proposalEntries()]).toHaveLength(199);
	expect(live()).toBe("change 0");
});

it("enforces the combined open byte budget both when proposing and undoing a rejection", () => {
	const model = createTestModule();
	const { authority, mode, edit, decide, live } = setup("small", "text", {
		...model,
		apply(doc, ops) {
			// Production modules bound their quotes independently of the source file.
			return { ...model.apply(doc, ops), anchors: [] };
		},
	});
	mode("review");
	const big = "x".repeat(3 * 1024 * 1024);
	const first = edit([{ op: "append", content: big }]).proposals[0]!;
	edit([{ op: "append", content: big }], bob);
	const third = { name: "Third", sessionId: "third" };
	expect(() => edit([{ op: "append", content: big }], third)).toThrow(/8 MiB/);
	expect([...authority.proposalEntries()]).toHaveLength(2);
	decide([first], "proposal.reject");
	edit([{ op: "append", content: big }], third);
	expect(() => authority.execute({ type: "proposal.reopen", item: { id: first.id, revision: first.revision + 1 } })).toThrow(/8 MiB/);
	expect(live()).toBe("small");
});
it("keeps Review private between nodes and cloud conversations that happen to use the same session name", () => {
	const { mode, edit, read } = setup();
	mode("review");
	const local = { ...ada, nodeId: "local" };
	const cloud = { ...ada, conversationId: ada.sessionId };
	edit([replace("one", "private draft")], local);
	expect(read(local)).toContain("private draft");
	expect(read(cloud)).not.toContain("private draft");
	expect(read({ ...ada, nodeId: "other" })).not.toContain("private draft");
});
