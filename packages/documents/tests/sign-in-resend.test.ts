/** Case A16: edits kept while signed out (`unauthorized`) are delivered once signed in again. */
import { describe, expect, it, vi } from "vitest";
import { createMemoryLocalStore } from "../src/browser.ts";
import { createMemoryDocuments } from "../src/memory.ts";
import { createTestModule } from "../src/testing.ts";
import { DocumentError } from "../src/types.ts";

describe("Case A16: signed out then signed in sends pending edits", () => {
	it("keeps pending edits when unauthorized and delivers them once signed in again", async () => {
		const docs = createMemoryDocuments({
			modules: [createTestModule()],
			seed: [{ id: "doc_a", type: "text", title: "Spec", source: "Hello" }],
		});
		const local = createMemoryLocalStore();

		// Open online, then go offline and edit locally so the edit waits in `@pika/outbox`.
		const first = docs.addClient({ local });
		const s1 = first.client.open("doc_a");
		await expect.poll(() => s1.connection.get().state).toBe("live");
		first.setOnline(false);
		await expect.poll(() => s1.connection.get().state).not.toBe("live");
		s1.doc.transact(() => {
			const body = s1.doc.getText("body");
			body.insert(body.length, " after sign-in");
		}, s1.localOrigin);
		await expect.poll(async () => (await first.client.listLocal())[0]?.waiting ?? 0).toBeGreaterThan(0);
		await s1.close();

		// Simulate signed-out state: server rejects updates with `unauthorized` -> edit stays waiting.
		const spy = vi.spyOn(docs.authority("doc_a"), "applyOwnerUpdate").mockImplementation(() => {
			throw new DocumentError("unauthorized", "Signed out");
		});
		const whileOut = docs.addClient({ local });
		await expect.poll(() => spy.mock.calls.length).toBeGreaterThan(0);
		await new Promise((r) => setTimeout(r, 40));
		expect((await whileOut.client.listLocal()).map((d) => d.waiting)).toEqual([1]);

		// Sign back in: server accepts updates again -> opening/sending delivers the waiting edit cleanly.
		spy.mockRestore();
		const signedBackIn = docs.addClient({ local });
		const s2 = signedBackIn.client.open("doc_a");
		await expect.poll(() => s2.connection.get().state).toBe("live");
		await expect.poll(async () => (await signedBackIn.client.listLocal())[0]?.waiting ?? 0).toBe(0);
		expect(s2.doc.getText("body").toString()).toBe("Hello after sign-in");

		// Fresh reader sees the delivered words on the server.
		const verify = docs.client.open("doc_a");
		await expect.poll(() => verify.connection.get().state).toBe("live");
		expect(verify.doc.getText("body").toString()).toBe("Hello after sign-in");

		verify.close();
		await s2.close();
		local.outbox.dispose();
	});
});
