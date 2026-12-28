/** The words of a comment that the server does not take stay on this device until they are discarded. */
import { describe, expect, it, vi } from "vitest";
import { createMemoryLocalStore, docAddress, entryForItem, type LocalStore, type UnsavedItem } from "../src/browser.ts";
import { DocumentError, type DocumentSession } from "../src/index.ts";
import { createMemoryDocuments } from "../src/memory.ts";
import { createTestModule, testAnchor } from "../src/testing.ts";

const documents = () =>
	createMemoryDocuments({ modules: [createTestModule()], seed: [{ id: "doc", type: "text", title: "T", source: "Some words here" }] });
const live = (session: DocumentSession) => vi.waitFor(() => expect(session.connection.get().state).toBe("live"));
const refused = (session: DocumentSession) =>
	(session.refusedComments?.get() ?? []).map(({ kind, text, quote, code }) => ({ kind, text, quote, code }));
const entriesOf = async (local: LocalStore, id = "doc") => (await local.outbox.list()).find((l) => l.address === docAddress(id))?.entries ?? [];
const waiting = async (local: LocalStore) => (await local.list())[0]?.waiting ?? 0;

/** One thread, with a reply and an edit of it made offline, and then deleted by another device. */
async function deletedThread() {
	const backend = documents();
	const local = createMemoryLocalStore();
	const device = backend.addClient({ local });
	const session = device.client.open("doc");
	await live(session);
	const { id, messages } = session.createThread(testAnchor(session.doc, "words"), "First");
	await session.flush();
	device.setOnline(false);
	session.reply(id, "My reply");
	session.editMessage(id, messages[0]!.id, "First, changed");
	session.resolve(id);
	backend.authority("doc").execute({ type: "thread.delete", threadId: id });
	return { backend, local, device, session };
}
const BOTH = [
	{ kind: "reply", text: "My reply", quote: "words", code: "not_found" },
	{ kind: "edit", text: "First, changed", quote: "words", code: "not_found" },
];

describe("a comment that the server refuses", () => {
	it("is listed with its words, also after a reload, and is not sent again", async () => {
		const { backend, local, device, session } = await deletedThread();
		device.setOnline(true);
		await vi.waitFor(() => expect(refused(session)).toEqual(BOTH), { timeout: 5_000 });
		await session.flush();
		session.close();
		for (let visit = 0; visit < 2; visit++) {
			const again = backend.addClient({ local }).client.open("doc");
			await live(again);
			expect(refused(again)).toEqual(BOTH);
			expect(again.connection.get().unsavedUpdates).toBe(0);
			again.close();
		}
		expect(await waiting(local)).toBe(2);
	});

	it("is there when it was refused with nobody looking at the document", async () => {
		const { backend, local, session } = await deletedThread();
		session.close();
		// Only the list is open: the client sends what waits by itself.
		const { client } = backend.addClient({ local });
		await client.listLocal();
		await vi.waitFor(
			async () =>
				expect((await entriesOf(local)).filter((e) => { const item = e.data as UnsavedItem; return e.state === "pending" && "command" in item && item.command.type !== "thread.create"; })).toEqual(
					[],
				),
			{ timeout: 5_000 },
		);
		const again = client.open("doc");
		await live(again);
		expect(refused(again)).toEqual(BOTH);
		again.close();
	});

	it("does not make the background ask the server again each time it looks", async () => {
		const page = new EventTarget();
		vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
		const { backend, local, session } = await deletedThread();
		await session.stored();
		session.close();
		// Only what this client loads is counted, and a load is a visit to the document.
		const load = vi.fn(local.loadSnapshot);
		const { client } = backend.addClient({ local: { ...local, loadSnapshot: load } });
		await vi.waitFor(async () => expect((await client.listLocal())[0]?.edits).toBe(2), { timeout: 5_000 });
		await new Promise((resolve) => setTimeout(resolve, 50));
		const visits = load.mock.calls.length;
		page.dispatchEvent(new Event("online"));
		await new Promise((resolve) => setTimeout(resolve, 100));
		vi.unstubAllGlobals();
		expect([visits > 0, load.mock.calls.length]).toEqual([true, visits]);
	});

	it("goes when the owner discards it", async () => {
		const { backend, local, device, session } = await deletedThread();
		device.setOnline(true);
		await vi.waitFor(() => expect(refused(session)).toHaveLength(2), { timeout: 5_000 });
		session.discardRefusedComment!(session.refusedComments!.get()[0]!.id);
		expect(refused(session)).toEqual(BOTH.slice(1));
		await session.stored();
		session.close();
		const again = backend.addClient({ local }).client.open("doc");
		await live(again);
		expect(refused(again)).toEqual(BOTH.slice(1));
		again.close();
	});

	it("can be a new one", async () => {
		const session = documents().addClient().client.open("doc");
		await live(session);
		session.createThread(testAnchor(session.doc, "words"), "x".repeat(17 * 1024));
		await vi.waitFor(() => expect(refused(session)).toMatchObject([{ kind: "new", quote: "words", code: "too_large" }]));
		session.close();
	});
});

it("lists what waits when the document was deleted elsewhere, at each visit once", async () => {
	const { backend, local, session } = await deletedThread();
	session.createThread(testAnchor(session.doc, "Some"), "Never sent");
	await session.stored();
	session.close();
	await backend.client.delete("doc");
	for (let visit = 0; visit < 2; visit++) {
		// Without a list the background does not take part.
		const again = backend.addClient({ local: { ...local, list: async () => [] } }).client.open("doc");
		await vi.waitFor(() => expect(again.connection.get().state).toBe("rejected"));
		expect(refused(again).map(({ kind, text, code }) => [kind, text, code])).toEqual([
			["reply", "My reply", "deleted"],
			["edit", "First, changed", "deleted"],
			// It resolved the thread.
			["other", "", "deleted"],
			["new", "Never sent", "deleted"],
		]);
		again.close();
	}
	expect(await waiting(local)).toBeGreaterThan(0);
});

describe("a comment that is only on this device, counted and discarded", () => {
	const reopen = async (backend: ReturnType<typeof documents>, local: LocalStore, state: "live" | "rejected") => {
		// Without a list the background does not take part.
		const session = backend.addClient({ local: { ...local, list: async () => [] } }).client.open("doc");
		await vi.waitFor(() => expect(session.connection.get().state).toBe(state));
		return session;
	};
	const texts = (session: DocumentSession) => session.refusedComments!.get().map(({ text }) => text);
	const edits = async (local: LocalStore) => (await local.list())[0]?.edits;

	it("counts the same here and in the list of documents", async () => {
		const { local, device, session } = await deletedThread();
		expect([session.waitingEdits!.get(), await edits(local)]).toEqual([3, 3]);
		device.setOnline(true);
		await vi.waitFor(() => expect(refused(session)).toHaveLength(2), { timeout: 5_000 });
		await session.flush();
		await session.stored();
		// The resolve has no words, and its comment is gone: nothing is kept of it.
		expect([session.waitingEdits!.get(), refused(session).length, await edits(local)]).toEqual([0, 2, 2]);
		session.close();
	});

	it("is listed once when refused under its own id", async () => {
		const { backend, local, session } = await deletedThread();
		await session.stored();
		session.close();
		const [reply] = (await entriesOf(local)).filter((e) => { const item = e.data as UnsavedItem; return "command" in item && item.command.type === "thread.reply"; });
		const h = local.outbox.open(docAddress("doc"));
		await h.ready;
		await h.giveBack([reply!.id], "Gone", { data: { ...(reply!.data as UnsavedItem), code: "not_found" } });
		await h.close();
		const offline = backend.addClient({ local });
		offline.setOnline(false);
		const again = offline.client.open("doc");
		await vi.waitFor(() => expect(texts(again)).toEqual(["My reply"]));
		// The edit and the resolve still wait.
		expect([again.waitingEdits!.get(), await edits(local)]).toEqual([2, 3]);
		again.close();
		await backend.client.delete("doc");
		const gone = await reopen(backend, local, "rejected");
		expect(texts(gone)).toEqual(["My reply", "First, changed", ""]);
		gone.close();
	});

	it("does not come back after it was discarded in one of two tabs that both heard of the refusal", async () => {
		const { backend, local, session } = await deletedThread();
		await session.stored();
		session.close();
		const tabs = await Promise.all([reopen(backend, local, "live"), reopen(backend, local, "live")]);
		for (const tab of tabs) {
			await vi.waitFor(() => expect(texts(tab)).toEqual(["My reply", "First, changed"]));
			await tab.flush();
			await tab.stored();
		}
		expect(await edits(local)).toBe(2);
		for (const { id } of tabs[0]!.refusedComments!.get()) tabs[0]!.discardRefusedComment!(id);
		await tabs[0]!.stored();
		for (const tab of tabs) tab.close();
		const again = await reopen(backend, local, "live");
		expect([texts(again), await edits(local)]).toEqual([[], undefined]);
		again.close();
	});

	it("goes with each discard from a deleted document, which goes with the last one", async () => {
		const { backend, local, session } = await deletedThread();
		session.createThread(testAnchor(session.doc, "Some"), "Never sent");
		await session.stored();
		session.close();
		await backend.client.delete("doc");
		const left = [["My reply", "First, changed", "", "Never sent"], ["First, changed", "", "Never sent"], ["", "Never sent"], ["Never sent"]];
		for (const expected of left) {
			const visit = await reopen(backend, local, "rejected");
			expect(texts(visit)).toEqual(expected);
			await visit.stored();
			expect(await edits(local)).toBe(expected.length);
			// They are in the list, so not in their threads as well.
			expect(JSON.stringify(visit.threads.get())).not.toContain("Never sent");
			visit.discardRefusedComment!(visit.refusedComments!.get()[0]!.id);
			await visit.stored();
			visit.close();
		}
		expect([await local.list(), await entriesOf(local)]).toEqual([[], []]);
	});

	it("keeps a deleted document that the owner still has a draft of, without the discarded comments", async () => {
		const { backend, local, session } = await deletedThread();
		await session.stored();
		session.close();
		await backend.client.delete("doc");
		const { client } = backend.addClient({ local });
		client.keepDeleted!(() => new Set(["doc"]));
		const visit = client.open("doc");
		await vi.waitFor(() => expect(visit.connection.get().state).toBe("rejected"));
		for (const { id } of visit.refusedComments!.get()) visit.discardRefusedComment!(id);
		await visit.stored();
		await vi.waitFor(async () => expect(await client.listLocal()).toMatchObject([{ id: "doc", waiting: 0, deleted: true }]));
		visit.close();
	});

	it.each(["unauthorized", "too_large"] as const)("counts what waits and what was refused when the server ends the document with %s", async (code) => {
		const { backend, local, session } = await deletedThread();
		session.createThread(testAnchor(session.doc, "Some"), "Waits");
		await session.stored();
		session.close();
		vi.spyOn(backend.authority("doc"), "applyOwnerUpdate").mockImplementation(() => {
			throw new DocumentError(code, "No");
		});
		const again = await reopen(backend, local, "rejected");
		await again.stored();
		expect([again.connection.get().error?.code, texts(again), again.waitingEdits!.get(), await edits(local)]).toEqual([code, ["My reply", "First, changed"], 1, 3]);
		again.close();
	});

	it("counts the place of a comment from an older build as typed text: it cannot be told from it", async () => {
		const local = createMemoryLocalStore();
		const command = { type: "thread.create", threadId: "thr_1", messageId: "msg_1", anchor: { kind: "text", label: "", data: {} }, text: "Old" } as never;
		const hOld = local.outbox.open(docAddress("old"));
		await hOld.ready;
		await hOld.put(entryForItem("a", { update: new Uint8Array([0, 0]) }));
		await hOld.put(entryForItem("b", { command }));
		await hOld.close();
		const hNew = local.outbox.open(docAddress("new"));
		await hNew.ready;
		await hNew.put(entryForItem("a", { update: new Uint8Array([0, 0]), place: true }));
		await hNew.put(entryForItem("b", { command }));
		await hNew.close();
		expect(await local.list()).toEqual([{ id: "old", waiting: 2 }, { id: "new", waiting: 2, edits: 1 }]);
	});
});
