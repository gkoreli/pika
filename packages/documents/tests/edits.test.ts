/** The old and the new text of an agent's change: what the authority accepts, cuts, keeps, and lets go. */
import { afterEach, expect, it, vi } from "vitest";
import { DocumentAuthority } from "../src/authority.ts";
import { type AgentChange, DOCUMENT_LIMITS as LIMITS, DocumentError, type DocumentSession, type EditPair, type JsonObject } from "../src/index.ts";
import { createMemoryDocuments } from "../src/memory.ts";
import type { DocumentTypeModule } from "../src/module.ts";
import { createMemoryStorage, type DocumentStorage } from "../src/storage.ts";
import { createTestModule } from "../src/testing.ts";

const ada = { sessionId: "session-ada", name: "Ada" };
const open: DocumentSession[] = [];
afterEach(() => {
	for (const session of open.splice(0)) session.close();
});

/** The test type, with the pairs a test wants it to report. */
function moduleWith(edits: () => unknown): DocumentTypeModule {
	const module = createTestModule();
	return { ...module, apply: (doc, ops) => ({ ...module.apply(doc, ops), edits: edits() as EditPair[] }) };
}
function setup(edits: () => unknown = () => undefined) {
	const storage = createMemoryStorage();
	const options = { storage, module: moduleWith(edits), now: () => 1, emit: (event: { type: string }) => void (event.type === "change" && sent.push((event as unknown as { change: AgentChange }).change)) };
	const sent: AgentChange[] = [];
	const authority = DocumentAuthority.create(options, { id: "doc", title: "Test", source: "start" });
	let calls = 0;
	const edit = (changeId = `call_${++calls}`) => authority.applyAgentEdit({ agent: ada, turnId: "turn", changeId, ops: [{ op: "append", content: "!" }] }).change;
	return { storage, authority, sent, edit, reload: () => new DocumentAuthority(options) };
}
const replaced = (before: string, after: string, extra: object = {}): EditPair => ({ kind: "replaced", label: "Body", anchor: 0, before: { text: before }, after: { text: after }, ...extra });
const metaOf = (storage: DocumentStorage) => storage.getRecord("meta", "meta") as JsonObject;
const heldBy = (changes: AgentChange[]) => changes.reduce((sum, { edits }) => sum + (edits ? JSON.stringify(edits).length : 0), 0);

it("stores the pairs, sends them, and gives a repeated edit the same ones", () => {
	const pairs: EditPair[] = [replaced("old", "new"), { kind: "inserted", label: "Body", anchor: 0, after: { text: "more" } }, { kind: "deleted", label: "Body", before: { text: "less" } }];
	const { authority, sent, edit, reload } = setup(() => pairs);
	const change = edit("call_x");
	expect(change.edits).toEqual(pairs);
	expect(sent).toEqual([change]);
	pairs.length = 0;
	expect(edit("call_x")).toEqual(change);
	expect(authority.changes()).toEqual([change]);
	expect(reload().changes()).toEqual([change]);
});

it("leaves the field out for a type that reports none", () => {
	for (const none of [undefined, []]) expect(setup(() => none).edit()).not.toHaveProperty("edits");
});

it("refuses malformed pairs without a trace", () => {
	for (const bad of [
		"text",
		[null],
		[{ ...replaced("a", "b"), kind: "moved" }],
		[{ ...replaced("a", "b"), label: 1 }],
		[{ ...replaced("a", "b"), before: "a" }],
		[{ ...replaced("a", "b"), after: { text: 5 } }],
		[{ ...replaced("a", "b"), after: undefined }],
		[{ ...replaced("a", "b"), anchor: -1 }],
		[{ ...replaced("a", "b"), anchor: 0.5 }],
		[{ ...replaced("a", "b"), kind: "inserted" }],
		[{ ...replaced("a", "b"), kind: "deleted" }],
	]) {
		const { authority, edit } = setup(() => bad);
		expect(() => edit(), JSON.stringify(bad)).toThrow(DocumentError);
		expect(authority.changes()).toEqual([]);
		expect(authority.doc.getText("body").toString()).toBe("start");
	}
});

it("stores only the fields it knows", () => {
	expect(setup(() => [{ ...replaced("a", "b"), html: "<b>", before: { text: "a", html: "<b>" } }]).edit().edits).toEqual([replaced("a", "b")]);
});

it("leaves out an index that no stored anchor has", () => {
	expect(setup(() => [replaced("a", "b", { anchor: 1 })]).edit().edits).toEqual([{ kind: "replaced", label: "Body", before: { text: "a" }, after: { text: "b" } }]);
	// More anchors than are stored: the list is cut first, and then the index is judged.
	const module = moduleWith(() => [replaced("a", "b", { anchor: LIMITS.opsPerEdit - 1 }), replaced("c", "d", { anchor: LIMITS.opsPerEdit })]);
	const many: DocumentTypeModule = {
		...module,
		apply(doc, ops) {
			const result = module.apply(doc, ops);
			return { ...result, anchors: Array.from({ length: LIMITS.opsPerEdit + 5 }, () => result.anchors[0]!) };
		},
	};
	const authority = DocumentAuthority.create({ storage: createMemoryStorage(), module: many, now: () => 1, emit: () => {} }, { id: "doc", title: "Test" });
	const { change } = authority.applyAgentEdit({ agent: ada, turnId: "turn", changeId: "call_1", ops: [{ op: "append", content: "!" }] });
	expect(change.anchors).toHaveLength(LIMITS.opsPerEdit);
	expect(change.edits?.map((pair) => pair.anchor)).toEqual([LIMITS.opsPerEdit - 1, undefined]);
	expect(change.edits?.[1]).not.toHaveProperty("anchor");
});

it("cuts a long text and says so, never inside a surrogate pair", () => {
	const whole = "长".repeat(LIMITS.editTextChars);
	const { edits } = setup(() => [replaced(whole, `${whole}x`), replaced(`${"x".repeat(LIMITS.editTextChars - 1)}😀`, "b")]).edit();
	expect(edits?.[0]).toMatchObject({ before: { text: whole }, after: { text: whole, cut: true } });
	expect(edits?.[0]?.before).not.toHaveProperty("cut");
	expect(edits?.[1]?.before).toEqual({ text: "x".repeat(LIMITS.editTextChars - 1), cut: true });
	expect(setup(() => [replaced("a", "b", { before: { text: "a", cut: true } })]).edit().edits?.[0]?.before).toEqual({ text: "a", cut: true });
});

it("empties the pairs beyond the budget of one change and keeps their places", () => {
	const text = "x".repeat(LIMITS.editTextChars);
	const { edits } = setup(() => [...Array.from({ length: 5 }, () => replaced(text, text)), { kind: "inserted", label: "End", anchor: 0, after: { text: "late" } }]).edit();
	expect(edits?.slice(0, 4)).toEqual(Array.from({ length: 4 }, () => replaced(text, text)));
	expect(edits?.[4]).toEqual({ kind: "replaced", label: "Body", anchor: 0, before: { text: "", cut: true }, after: { text: "", cut: true } });
	expect(edits?.[5]).toEqual({ kind: "inserted", label: "End", anchor: 0, after: { text: "", cut: true } });
});

it("drops the pairs of a change that is kept or reverted, also for a repeated edit", () => {
	const { authority, storage, sent, edit } = setup(() => [replaced("old", "new")]);
	for (const [id, type] of [["call_k", "change.keep"], ["call_r", "change.revert"]] as const) {
		expect(edit(id).edits).toHaveLength(1);
		authority.execute({ type, changeId: id });
		expect(sent.at(-1)).toMatchObject({ id, status: type === "change.keep" ? "kept" : "reverted" });
		expect(sent.at(-1)).not.toHaveProperty("edits");
		expect(storage.getRecord("change", id)).not.toHaveProperty("edits");
		expect(edit(id)).not.toHaveProperty("edits");
	}
	expect(metaOf(storage).pendingEditChars).toBe(0);
});

it("drops the pairs of a change that counts as kept because too many wait", () => {
	const { authority, storage, sent, edit } = setup(() => [replaced("old", "new")]);
	for (let i = 0; i <= LIMITS.pendingChanges; i++) edit();
	const [first, second] = authority.changes();
	expect(first).toMatchObject({ id: "call_1", status: "kept" });
	expect(first).not.toHaveProperty("edits");
	expect(sent.at(-1)).toEqual(first);
	expect(second?.edits).toHaveLength(1);
	expect(metaOf(storage).pendingEditChars).toBe(heldBy(authority.changes()));
}, 20_000);

const heavy = () => Array.from({ length: 4 }, () => replaced("x".repeat(LIMITS.editTextChars), "y".repeat(LIMITS.editTextChars)));

it("takes the pairs from the oldest pending changes when all together are too large", async () => {
	const { authority, storage, sent, edit } = setup(heavy);
	const one = JSON.stringify(edit().edits).length;
	const fits = Math.floor(LIMITS.pendingEditChars / one);
	for (let i = 1; i < fits; i++) edit();
	expect(authority.changes().every((change) => change.edits)).toBe(true);
	edit();
	edit();
	const changes = authority.changes();
	expect(changes.map((change) => change.edits !== undefined)).toEqual([false, false, ...Array.from({ length: fits }, () => true)]);
	expect(changes[0]).toMatchObject({ status: "pending", summary: "append", revertible: true });
	expect(sent.filter((change) => change.id === "call_1").at(-1)).toEqual(changes[0]);
	expect(changes[0]).not.toHaveProperty("edits");
	expect(metaOf(storage).pendingEditChars).toBe(heldBy(changes));
	expect(heldBy(changes)).toBeLessThanOrEqual(LIMITS.pendingEditChars);
	expect(() => authority.execute({ type: "change.keep", changeId: "call_1" })).not.toThrow();
	expect(metaOf(storage).pendingEditChars).toBe(heldBy(authority.changes()));
}, 20_000);

it("does not read the changes to count while there is room", () => {
	const { storage, edit } = setup(() => [replaced("old", "new")]);
	const list = vi.spyOn(storage, "listRecords");
	edit();
	edit();
	expect(list.mock.calls.filter(([kind]) => kind === "change")).toEqual([]);
});

it("counts the pairs of a document that was stored without the total", () => {
	const { authority, storage, edit, reload } = setup(heavy);
	for (let i = 0; i < 3; i++) edit();
	authority.execute({ type: "change.keep", changeId: "call_1" });
	const { pendingEditChars, ...old } = metaOf(storage);
	storage.putRecord("meta", "meta", old);
	const again = reload();
	again.execute({ type: "rename", title: "Other" });
	expect(metaOf(storage).pendingEditChars).toBe(pendingEditChars);
	expect(pendingEditChars).toBe(heldBy(again.changes()));
});

it("puts a total right that an older build left too high", () => {
	const { authority, storage, edit, reload } = setup(() => [replaced("old", "new")]);
	edit();
	storage.putRecord("meta", "meta", { ...metaOf(storage), pendingEditChars: LIMITS.pendingEditChars });
	const again = reload();
	again.applyAgentEdit({ agent: ada, turnId: "turn", changeId: "call_9", ops: [{ op: "append", content: "?" }] });
	expect(again.changes().every((change) => change.edits)).toBe(true);
	expect(metaOf(storage).pendingEditChars).toBe(heldBy(again.changes()));
	authority.destroy();
});

it("counts nothing of an edit that failed", () => {
	const { storage, edit } = setup(() => [replaced("old", "new")]);
	edit();
	const before = metaOf(storage).pendingEditChars;
	const put = vi.spyOn(storage, "putRecord").mockImplementationOnce(() => {
		throw new Error("disk");
	});
	expect(() => edit()).toThrow("disk");
	put.mockRestore();
	edit();
	expect(metaOf(storage).pendingEditChars).toBe(2 * (before as number));
});

/** Exactly what the build before this field wrote. */
const OLD_CHANGE = (id: string, seq: number) => ({
	id,
	author: { kind: "agent", agent: ada },
	turnId: "turn",
	createdAt: 1,
	summary: "append",
	anchors: [],
	status: "pending",
	revertible: true,
	seq,
	output: "done",
});

it("loads, lists, keeps, and reverts changes stored before the field", () => {
	const { storage, edit, reload } = setup();
	const seqs = ["call_a", "call_b"].map((id) => {
		edit(id);
		return (storage.getRecord("change", id) as JsonObject).seq as number;
	});
	storage.putRecord("change", "call_a", OLD_CHANGE("call_a", seqs[0]!));
	storage.putRecord("change", "call_b", OLD_CHANGE("call_b", seqs[1]!));
	const { pendingEditChars: _none, ...meta } = metaOf(storage);
	storage.putRecord("meta", "meta", meta);

	const authority = reload();
	const { seq: _seq, output: _output, ...listed } = OLD_CHANGE("call_a", 0);
	expect(authority.changes()).toEqual([listed, { ...listed, id: "call_b" }]);
	authority.execute({ type: "change.keep", changeId: "call_a" });
	authority.execute({ type: "change.revert", changeId: "call_b" });
	expect(authority.changes()).toEqual([{ ...listed, status: "kept" }, { ...listed, id: "call_b", status: "reverted", revertible: false }]);
	expect(authority.doc.getText("body").toString()).toBe("start!");
	expect(metaOf(storage).pendingEditChars).toBe(0);
});

it("reads a kind it does not know, from storage and from a server", async () => {
	const later = { kind: "moved", label: "Body", before: { text: "a", lang: "en" }, from: 3 } as unknown as EditPair;
	const { storage, edit, reload } = setup(() => [replaced("old", "new")]);
	edit();
	storage.putRecord("change", "call_1", { ...(storage.getRecord("change", "call_1") as JsonObject), edits: [later] as never });
	const authority = reload();
	expect(authority.changes()[0]?.edits).toEqual([later]);
	expect(() => authority.execute({ type: "change.revert", changeId: "call_1" })).not.toThrow();

	const docs = createMemoryDocuments({ modules: [moduleWith(() => [replaced("old", "new")])], seed: [{ id: "doc", type: "text", title: "Test", source: "start" }] });
	const change = { ...docs.agent(ada).edit("doc", [{ op: "append", content: "!" }]).change, edits: [later] };
	vi.spyOn(docs.authority("doc"), "changes").mockReturnValue([change]);
	const session = docs.client.open("doc");
	open.push(session);
	await vi.waitFor(() => expect(session.changes.get()[0]?.edits).toEqual([later]));
	expect(session.connection.get().state).toBe("live");
});

it("sends the pairs to a client, and the change without them once it is settled", async () => {
	const docs = createMemoryDocuments({ modules: [moduleWith(() => [replaced("old", "new")])], seed: [{ id: "doc", type: "text", title: "Test", source: "start" }] });
	const session = docs.client.open("doc");
	open.push(session);
	await vi.waitFor(() => expect(session.connection.get().state).toBe("live"));
	const { change } = docs.agent(ada).edit("doc", [{ op: "append", content: "!" }]);
	await vi.waitFor(() => expect(session.changes.get()[0]?.edits).toEqual([replaced("old", "new")]));
	docs.authority("doc").execute({ type: "change.keep", changeId: change.id });
	await vi.waitFor(() => expect(session.changes.get()[0]?.status).toBe("kept"));
	expect(session.changes.get()[0]).not.toHaveProperty("edits");
});
