/** What a field or an editor that is still open writes after the document was refused as a whole. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryLocalStore, type LocalStore } from "../src/browser.ts";
import { DocumentError, type DocumentSession } from "../src/index.ts";
import { createMemoryDocuments } from "../src/memory.ts";
import { createTestModule, testAnchor } from "../src/testing.ts";

const open: DocumentSession[] = [];
afterEach(() => {
	for (const session of open.splice(0)) session.close();
});
const until = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 3_000, interval: 5 });
const quiet = (local: LocalStore): LocalStore => ({ ...local, list: async () => [] });
const bodyOf = (session: DocumentSession) => session.doc.getText("body");
const type = (session: DocumentSession, text: string) => session.doc.transact(() => bodyOf(session).insert(bodyOf(session).length, text), session.localOrigin);
const state = (session: DocumentSession, wanted: string) => until(() => expect(session.connection.get().state).toBe(wanted));

async function start() {
	const backend = createMemoryDocuments({ modules: [createTestModule()], seed: [{ id: "doc", type: "text", title: "T", source: "There" }] });
	const local = createMemoryLocalStore();
	const visit = () => {
		const session = backend.addClient({ local: quiet(local) }).client.open("doc");
		open.push(session);
		return session;
	};
	const session = visit();
	await state(session, "live");
	return { backend, local, visit, session };
}

describe("what is written after a document was refused", () => {
	it("is on this device when the document was deleted elsewhere and this device had forgotten it", async () => {
		const { backend, local, visit, session } = await start();
		type(session, " sent");
		await session.flush();
		await backend.client.delete("doc");
		await state(session, "rejected");
		await session.stored();
		expect(await local.list()).toEqual([]);
		type(session, " late");
		type(session, " later");
		expect(session.connection.get().unsavedUpdates).toBe(2);
		expect(session.waitingEdits!.get()).toBeUndefined();
		await session.stored();
		session.close();
		for (let visits = 0; visits < 2; visits++) {
			expect(await local.list()).toEqual([{ id: "doc", summary: expect.objectContaining({ title: "T" }), waiting: 2, deleted: true }]);
			const again = visit();
			await state(again, "rejected");
			expect(bodyOf(again).toString()).toBe("There sent late later");
			expect(again.connection.get().unsavedUpdates).toBe(2);
			await again.stored();
			again.close();
		}
	});

	it("stands after what waited before the deletion", async () => {
		const { backend, local, visit, session } = await start();
		await session.stored();
		// Written, but not stored on the server before the deletion.
		type(session, " waits");
		await backend.client.delete("doc");
		await state(session, "rejected");
		type(session, " late");
		await session.stored();
		session.close();
		const again = visit();
		await state(again, "rejected");
		expect(bodyOf(again).toString()).toMatch(/^There.* late$/);
		expect((await local.list())[0]).toMatchObject({ deleted: true });
	});

	it("is on this device, and is sent when the server takes the document again", async () => {
		const { backend, visit, session } = await start();
		vi.spyOn(backend.authority("doc"), "applyOwnerUpdate").mockImplementationOnce(() => {
			throw new DocumentError("too_large", "The document is too large");
		});
		type(session, " refused");
		await state(session, "rejected");
		const other = backend.addClient().client.open("doc");
		open.push(other);
		await state(other, "live");
		type(session, " late");
		await session.stored();
		session.close();
		const again = visit();
		await state(again, "live");
		await again.flush();
		expect(backend.authority("doc").doc.getText("body").toString()).toBe("There refused late");
	});

	it("is not the place of a comment, which the session does not take any more", async () => {
		const { backend, local, session } = await start();
		await backend.client.delete("doc");
		await state(session, "rejected");
		await session.stored();
		expect(() => session.createThread(testAnchor(session.doc, "There"), "Words")).toThrow(DocumentError);
		expect(() => session.reply("thr", "Words")).toThrow(DocumentError);
		await session.stored();
		expect(await local.list()).toEqual([]);
		expect(session.connection.get().unsavedUpdates).toBe(0);
	});
});
