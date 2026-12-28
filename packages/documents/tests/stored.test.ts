/** What a caller needs to give up its own copy of a comment: ids that make it once, and to hear when it is stored. */
import { createMemoryDevice, type Device, type Entry } from "@pika/outbox";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createDocumentsClient, createIndexedDbLocalStore, createMemoryLocalStore, docAddress, entryForItem, type LocalStore, trimDocEntry, type UnsavedItem } from "../src/browser.ts";
import type { DocumentSession } from "../src/index.ts";
import { createMemoryDocuments } from "../src/memory.ts";
import { createTestModule, testAnchor } from "../src/testing.ts";
import { FakeBrowser } from "@pika/outbox/testing";

const IDS = { threadId: "thr_mine", messageId: "msg_mine" };
const documents = () =>
	createMemoryDocuments({ modules: [createTestModule()], seed: [{ id: "doc", type: "text", title: "T", source: "Some words here" }] });
const live = (session: DocumentSession) => vi.waitFor(() => expect(session.connection.get().state).toBe("live"));
/** Resolves with "waiting" when the promise does not settle now. */
const now = (promise: Promise<unknown>) =>
	Promise.race([
		promise.then(
			() => "stored",
			() => "lost",
		),
		new Promise((resolve) => setTimeout(() => resolve("waiting"), 30)),
	]);

describe("a comment with ids of the caller", () => {
	it("is one comment when it is made again, also after a reload and by another device", async () => {
		const backend = documents();
		const local = createMemoryLocalStore();
		for (let visit = 0; visit < 2; visit++) {
			const session = backend.addClient({ local }).client.open("doc");
			await live(session);
			session.createThread(testAnchor(session.doc, "words"), "Mine", IDS);
			session.reply(IDS.threadId, "And this", "msg_reply");
			session.reply(IDS.threadId, "And this", "msg_reply");
			await session.flush();
			session.close();
		}
		expect(backend.authority("doc").threads()).toMatchObject([
			{ id: IDS.threadId, messages: [{ id: IDS.messageId, text: "Mine" }, { id: "msg_reply" }] },
		]);
	});

	it("acts once per comment entry id: repeated message.edit does not overwrite a newer edit, and repeated thread.create does not resurrect a deleted thread (Step 7)", async () => {
		const backend = documents();
		const local1 = createMemoryLocalStore();
		const local2 = createMemoryLocalStore();
		const c1 = backend.addClient({ local: local1 });
		const c2 = backend.addClient({ local: local2 });
		const s1 = c1.client.open("doc");
		const s2 = c2.client.open("doc");
		await Promise.all([live(s1), live(s2)]);

		// 1. Repeated message.edit: c1 edits to "v1", server applies it, answer is lost; c2 edits to "v2"; c1 reconnects and resends same entry id.
		const created = s1.createThread(testAnchor(s1.doc, "words"), "initial", { threadId: "thr_e", messageId: "msg_e" });
		await s1.flush();
		await vi.waitFor(() => expect(s2.threads.get().some((t) => t.id === created.id)).toBe(true));

		// Delay c1 so we can drop its connection AFTER the server applies editMessage("v1") and BEFORE the ack returns.
		c1.setDelay(30);
		s1.editMessage(created.id, "msg_e", "v1");
		await vi.waitFor(() => expect(backend.authority("doc").threads().find((t) => t.id === created.id)?.messages[0]?.text).toBe("v1"));
		// Disconnect c1 before the delayed ack arrives, then c2 edits to "v2".
		c1.setOnline(false);
		c1.setDelay(0);
		s2.editMessage(created.id, "msg_e", "v2");
		await s2.flush();
		expect(backend.authority("doc").threads().find((t) => t.id === created.id)?.messages[0]?.text).toBe("v2");

		// c1 reconnects and resends the same entry id: server must ack without overwriting "v2" back to "v1"!
		c1.setOnline(true);
		await live(s1);
		await s1.flush();
		expect(backend.authority("doc").threads().find((t) => t.id === created.id)?.messages[0]?.text).toBe("v2");

		// 2. Repeated thread.create after deletion: c1 creates thr_del, server applies it, ack is lost; c2 deletes thr_del; c1 reconnects and resends same entry id.
		c1.setDelay(30);
		s1.createThread(testAnchor(s1.doc, "words"), "ephemeral", { threadId: "thr_del", messageId: "msg_del" });
		await vi.waitFor(() => expect(backend.authority("doc").threads().some((t) => t.id === "thr_del")).toBe(true));
		c1.setOnline(false);
		c1.setDelay(0);
		await vi.waitFor(() => expect(s2.threads.get().some((t) => t.id === "thr_del")).toBe(true));
		s2.deleteThread("thr_del");
		await s2.flush();
		expect(backend.authority("doc").threads().some((t) => t.id === "thr_del")).toBe(false);

		// c1 reconnects and resends the same entry id: server must ack without resurrecting thr_del!
		c1.setOnline(true);
		await live(s1);
		await s1.flush();
		expect(backend.authority("doc").threads().some((t) => t.id === "thr_del")).toBe(false);

		// 3. A failed command (nack) is NOT recorded as yes: a repeated reply after the thread is created succeeds.
		const auth = backend.authority("doc");
		expect(() => auth.execute({ type: "thread.reply", threadId: "thr_later", messageId: "msg_later", text: "hi" }, "entry_retry")).toThrow();
		auth.execute({ type: "thread.create", threadId: "thr_later", messageId: "msg_first", anchor: testAnchor(s2.doc, "words"), text: "hello" }, "entry_create");
		expect(() => auth.execute({ type: "thread.reply", threadId: "thr_later", messageId: "msg_later", text: "hi" }, "entry_retry")).not.toThrow();
		expect(auth.threads().find((t) => t.id === "thr_later")?.messages).toHaveLength(2);

		s1.close();
		s2.close();
	});
});

const entriesOf = async (local: LocalStore, docId: string): Promise<readonly Entry[]> =>
	(await local.outbox.list()).find((l) => l.address === docAddress(docId))?.entries ?? [];

describe("stored", () => {
	const fakeDevice = (onWrite: (apply: () => Promise<void>) => Promise<void>): Device => {
		const mem = createMemoryDevice("test");
		return {
			...mem,
			casWrite: async (address, holderId, ops) => {
				let res: Awaited<ReturnType<Device["casWrite"]>> = { ok: true };
				await onWrite(async () => {
					res = await mem.casWrite(address, holderId, ops);
				});
				return res;
			},
		};
	};

	/** A new comment is one atomic write carrying both its place and the comment (Step 8 / Find 10). */
	const holding = () => {
		const held: { resolve(): void; reject(error: Error): void }[] = [];
		const local = createMemoryLocalStore(
			fakeDevice((apply) => new Promise<void>((resolve, reject) => held.push({ resolve: () => void apply().then(resolve, reject), reject }))),
		);
		return { store: local, held };
	};

	it("waits for this device, also offline, writing place and comment in one atomic write", async () => {
		const { store, held } = holding();
		const backend = documents();
		const device = backend.addClient({ local: store });
		const session = device.client.open("doc");
		await live(session);
		device.setOnline(false);
		session.createThread({ kind: "body", data: null, quote: "", label: "" }, "Offline", IDS);
		const stored = session.stored();
		expect(await now(stored)).toBe("waiting");
		await vi.waitFor(() => expect(held.length).toBe(1));
		// Still only one write, not two.
		expect(held.length).toBe(1);
		held[0]!.resolve();
		expect(await now(stored)).toBe("stored");
		const entries = await entriesOf(store, "doc");
		expect(entries.some((e) => "update" in (e.data as UnsavedItem))).toBe(true);
		expect(entries.some((e) => "command" in (e.data as UnsavedItem))).toBe(true);
		session.close();
	});

	it("awaits closing the background sender holder before a foreground open claims the document (Step 8)", async () => {
		const browser = new FakeBrowser();
		try {
			const page = browser.page();
			const local = page.run(() => createIndexedDbLocalStore("https://pika.test/u/bg-wait/"));
			const backend = documents();
			// Leave one offline edit so BackgroundSender starts a background holder when the next client connects.
			const c1 = page.run(() => backend.addClient({ local }));
			const s1 = page.run(() => c1.client.open("doc"));
			await live(s1);
			c1.setOnline(false);
			page.run(() => s1.doc.transact(() => s1.doc.getText("body").insert(0, "bg "), s1.localOrigin));
			await s1.stored();
			page.run(() => s1.close());
			await browser.settle();

			// Pause the network so the background holder opens and holds the lock while trying to connect.
			const c2 = page.run(() => backend.addClient({ local }));
			c2.pause();
			await browser.settle();

			// Opening the document in the foreground interrupts the background holder and waits for its lock release before claiming.
			const s2 = page.run(() => c2.client.open("doc"));
			c2.resume();
			await live(s2);
			await s2.flush();
			expect(backend.authority("doc").doc.getText("body").toString()).toBe("bg Some words here");
			expect(s2.holder!.get().otherCount.get()).toBe(0);
			page.run(() => s2.close());
			await browser.settle();
		} finally {
			browser.dispose();
		}
	});

	it("BackgroundSender closes its holder once after saving the snapshot so confirmed entries are removed", async () => {
		const browser = new FakeBrowser();
		try {
			const page = browser.page();
			const local = page.run(() => createIndexedDbLocalStore("https://pika.test/u/bg-snap/"));
			const backend = documents();
			const c1 = page.run(() => backend.addClient({ local }));
			const s1 = page.run(() => c1.client.open("doc"));
			await live(s1);
			c1.setOnline(false);
			page.run(() => s1.createThread({ kind: "body", data: null, quote: "", label: "" }, "Sent in background", IDS));
			await s1.stored();
			page.run(() => s1.close());
			await browser.settle();

			// Next client triggers BackgroundSender; pause IDB briefly after the server acks so saveSnapshot is still in flight when end() runs.
			const c2 = page.run(() => backend.addClient({ local }));
			await browser.advance(2_000);
			await vi.waitFor(() => expect(backend.authority("doc").threads().length).toBe(1));
			await browser.advance(2_000);
			const listings = await page.run(() => local.outbox.list());
			const entries = listings.find((l) => l.address === "doc:doc")?.entries ?? [];
			expect(entries.filter((e) => e.state === "confirmed")).toEqual([]);
			void c2;
		} finally {
			browser.dispose();
		}
	});

	it("BackgroundSender moves on to the next document instead of waiting forever on another window's entries", async () => {
		const browser = new FakeBrowser();
		try {
			const scope = "https://pika.test/u/bg-other-window/";
			const backend = createMemoryDocuments({
				modules: [createTestModule()],
				seed: [
					{ id: "doc", type: "text", title: "First", source: "One" },
					{ id: "doc2", type: "text", title: "Second", source: "Two" },
				],
			});

			// Tab 1 holds doc open offline (living lock) and leaves an unsaved edit on doc2 (closed).
			const page1 = browser.page();
			const local1 = page1.run(() => createIndexedDbLocalStore(scope));
			const c1 = page1.run(() => backend.addClient({ local: local1 }));

			const s1 = page1.run(() => c1.client.open("doc"));
			await live(s1);
			const s2 = page1.run(() => c1.client.open("doc2"));
			await live(s2);
			c1.setOnline(false);
			page1.run(() => s1.doc.transact(() => s1.doc.getText("body").insert(0, "held by tab1 "), s1.localOrigin));
			await s1.stored();
			page1.run(() => s2.doc.transact(() => s2.doc.getText("body").insert(0, "for doc2 "), s2.localOrigin));
			await s2.stored();
			page1.run(() => s2.close());
			await browser.settle();

			// Tab 2 starts online: BackgroundSender sees both doc and doc2 waiting, must not stall on doc, and must send doc2.
			const page2 = browser.page();
			const local2 = page2.run(() => createIndexedDbLocalStore(scope));
			const c2 = page2.run(() => backend.addClient({ local: local2 }));
			await browser.advance(2_000);
			expect(backend.authority("doc2").doc.getText("body").toString()).toContain("for doc2 ");
			page1.run(() => s1.close());
			await browser.settle();
			void c2;
		} finally {
			browser.dispose();
		}
	});

	it("BackgroundSender rebinds otherCount when its session holder reopens", async () => {
		const browser = new FakeBrowser();
		try {
			const { BackgroundSender } = await import("../src/background-sender.ts");
			const scope = "https://pika.test/u/bg-rebind-other/";
			const backend = createMemoryDocuments({
				modules: [createTestModule()],
				seed: [
					{ id: "doc", type: "text", title: "First", source: "One" },
					{ id: "doc2", type: "text", title: "Second", source: "Two" },
				],
			});

			// Tab 1 leaves one offline edit on doc and one on doc2, then closes both.
			const page1 = browser.page();
			const local1 = page1.run(() => createIndexedDbLocalStore(scope));
			const c1 = page1.run(() => backend.addClient({ local: local1 }));
			const s1 = page1.run(() => c1.client.open("doc"));
			const s2 = page1.run(() => c1.client.open("doc2"));
			await Promise.all([live(s1), live(s2)]);
			c1.setOnline(false);
			page1.run(() => s1.doc.transact(() => s1.doc.getText("body").insert(0, "for doc "), s1.localOrigin));
			page1.run(() => s2.doc.transact(() => s2.doc.getText("body").insert(0, "for doc2 "), s2.localOrigin));
			await Promise.all([s1.stored(), s2.stored()]);
			page1.run(() => {
				s1.close();
				s2.close();
			});
			await browser.settle();

			// Tab 2 starts BackgroundSender with a remote whose connections stay pending in "connecting".
			const page2 = browser.page();
			const local2 = page2.run(() => createIndexedDbLocalStore(scope));
			const connectedIds: string[] = [];
			const remote = {
				connect(id: string) {
					connectedIds.push(id);
					return { send() {}, close() {} };
				},
			} as unknown as Parameters<typeof createDocumentsClient>[0]["remote"];
			const sender = page2.run(
				() =>
					new BackgroundSender({
						remote,
						local: local2,
						isOpen: () => false,
						onSummary() {},
						onLocal() {},
					}),
			);
			page2.run(() => sender.look());
			await browser.settle();
			expect(connectedIds).toEqual(["doc"]);

			// Tab 2 freezes and loses its lock while BackgroundSender is waiting on doc.
			page2.hide();
			page2.freeze();
			page2.loseLocks();
			await browser.settle();

			// Tab 1 reopens doc offline and claims the dead holder's entry (so Tab 1 now owns doc's entry).
			const s1Again = page1.run(() => c1.client.open("doc"));
			await browser.settle();

			// Tab 2 wakes: BackgroundSender's LiveSession reopens a new holder whose otherCount becomes 1.
			// BackgroundSender must observe the new holder's otherCount, mark doc unreachable, and move on to doc2.
			page2.wake();
			page2.show();
			await browser.advance(2_000);
			expect(connectedIds).toEqual(["doc", "doc2"]);
			await sender.interrupt("doc2");
			page1.run(() => s1Again.close());
			await browser.settle();
		} finally {
			browser.dispose();
		}
	});

	it("counts the answer timeout from the oldest unanswered entry even when other messages keep arriving (Rule 6)", async () => {
		const browser = new FakeBrowser();
		try {
			const page = browser.page();
			const local = page.run(() => createIndexedDbLocalStore("https://pika.test/u/confirm-oldest/"));
			const { encodeFrame, FRAME_UPDATE, WIRE_VERSION } = await import("../src/wire.ts");
			let handlersRef: { onMessage(data: string | Uint8Array): void } | undefined;
			let closedCount = 0;
			const fakeRemote = {
				connect(_id: string, handlers: { onOpen(): void; onMessage(data: string | Uint8Array): void; onClose(code: number, reason: string): void }) {
					handlersRef = handlers;
					queueMicrotask(() => {
						page.run(() => {
							handlers.onOpen();
							handlers.onMessage(
								JSON.stringify({
									t: "hello",
									v: WIRE_VERSION,
									clientId: "c1",
									summary: { id: "doc", type: "text", title: "T", createdAt: 1, updatedAt: 1, openThreads: 0 },
									threads: [],
									changes: [],
									batches: [],
									agents: [],
									agentWrites: "direct",
									hasOpenProposals: false,
								}),
							);
							handlers.onMessage(encodeFrame({ kind: FRAME_UPDATE, n: 0, payload: new Uint8Array([0, 0]) }));
						});
					});
					return {
						send: () => {
							// Swallow all client edits (never ack).
						},
						close: () => {
							closedCount++;
						},
					};
				},
			} as unknown as import("../src/remote.ts").DocumentsRemote;

			const session = page.run(() => createDocumentsClient({ local, remote: fakeRemote }).open("doc"));
			await browser.advance(50);
			expect(session.connection.get().state).toBe("live");

			page.run(() => session.createThread({ kind: "body", data: null, quote: "", label: "" }, "Unanswered", IDS));
			// Keep sending unrelated pong messages every 3s for 15s: they must NOT postpone the unanswered entry's timeout.
			for (let i = 0; i < 5; i++) {
				await browser.advance(3_000);
				page.run(() => handlersRef?.onMessage(JSON.stringify({ t: "pong" })));
			}
			expect(closedCount).toBeGreaterThanOrEqual(1);
			page.run(() => session.close());
			await browser.settle();
		} finally {
			browser.dispose();
		}
	});

	it("waits for the server when this device does not store it, and rejects when the session ends first", async () => {
		const { store, held } = holding();
		const backend = documents();
		const device = backend.addClient({ local: store });
		const session = device.client.open("doc");
		await live(session);
		device.pause();
		session.createThread({ kind: "body", data: null, quote: "", label: "" }, "Only here", IDS);
		const stored = session.stored();
		await vi.waitFor(() => expect(held.length).toBeGreaterThanOrEqual(1));
		for (const write of held) write.reject(new Error("full"));
		expect(await now(stored)).toBe("waiting");
		const again = session.stored();
		session.close();
		expect([await now(stored), await now(again)]).toEqual(["lost", "lost"]);
	});

	it("orders a comment on offline words after the words in one outbox queue", async () => {
		const backend = documents();
		const local = createMemoryLocalStore();
		const first = backend.addClient({ local });
		const session = first.client.open("doc");
		await live(session);
		first.setOnline(false);
		session.doc.transact(() => session.doc.getText("body").insert(session.doc.getText("body").length, " newly added"), session.localOrigin);
		session.createThread(testAnchor(session.doc, "newly added"), "About new words", IDS);
		await session.stored();
		session.close();

		const second = backend.addClient({ local });
		const reopened = second.client.open("doc");
		await live(reopened);
		await reopened.flush();
		reopened.close();
		expect(backend.authority("doc").doc.getText("body").toString()).toBe("Some words here newly added");
		expect(backend.authority("doc").threads()).toMatchObject([
			{ id: IDS.threadId, anchor: { quote: "newly added" }, messages: [{ id: IDS.messageId, text: "About new words" }] },
		]);
	});

	it("trims auxiliary paste text and row-page base when quota is tight", async () => {
		const browser = new FakeBrowser();
		try {
			const page = browser.page();
			const local = page.run(() => createIndexedDbLocalStore("https://pika.test/u/alice/"));
			const pasted = entryForItem("e1", {
				table: { changeId: "c1", ops: [{ op: "cells.set", rows: [{ rowId: "r1", cells: { col1: "a" } }] }], paste: { text: "x".repeat(500), rows: 1, columns: 1, column: "Name" } },
			});
			const pageEntry = entryForItem("e2", {
				page: { rowId: "r1", update: new Uint8Array([1, 2]), base: new Uint8Array(500) },
			});
			expect(trimDocEntry({ ...pasted, v: 1, address: docAddress("doc"), lastBy: "h1", rev: 1, seq: 1, at: 1 })?.data).toEqual({
				table: { changeId: "c1", ops: [{ op: "cells.set", rows: [{ rowId: "r1", cells: { col1: "a" } }] }], paste: { rows: 1, columns: 1, column: "Name" } },
			});
			expect(trimDocEntry({ ...pageEntry, v: 1, address: docAddress("doc"), lastBy: "h1", rev: 2, seq: 2, at: 1 })?.data).toEqual({
				page: { rowId: "r1", update: new Uint8Array([1, 2]) },
			});
			const h1 = page.run(() => local.outbox.open(docAddress("doc")));
			await h1.ready;
			browser.isSlow = true;
			browser.room = 550;
			void page.run(() => h1.put(pasted)).catch(() => {});
			page.end();
			browser.quicken();
			const page2 = browser.page();
			const second = page2.run(() => createIndexedDbLocalStore("https://pika.test/u/alice/"));
			const h2 = page2.run(() => second.outbox.open(docAddress("doc")));
			await h2.ready;
			const loaded = h2.entries.get();
			expect(loaded).toHaveLength(1);
			expect((loaded[0]!.data as Extract<UnsavedItem, { table: unknown }>).table).toEqual({
				changeId: "c1",
				ops: [{ op: "cells.set", rows: [{ rowId: "r1", cells: { col1: "a" } }] }],
				paste: { rows: 1, columns: 1, column: "Name" },
			});
		} finally {
			browser.dispose();
		}
	});

	it("follows outbox.persisted in both directions so persistedLocally recovers after storage works again", async () => {
		const backend = documents();
		let fail = false;
		const local = createMemoryLocalStore(
			fakeDevice(async (apply) => {
				if (fail) throw new Error("quota");
				await apply();
			}),
		);
		const peer = backend.addClient({ local });
		const session = peer.client.open("doc");
		await live(session);
		expect(session.connection.get().persistedLocally).toBe(true);

		peer.setOnline(false);
		fail = true;
		session.doc.transact(() => session.doc.getText("content").insert(0, "a"), session.localOrigin);
		await vi.waitFor(() => expect(session.connection.get().persistedLocally).toBe(false));

		fail = false;
		session.doc.transact(() => session.doc.getText("content").insert(1, "b"), session.localOrigin);
		await session.holder!.get().flush();
		await vi.waitFor(() => expect(session.connection.get().persistedLocally).toBe(true));
		session.close();
	});
});

describe("refusal as returned state under own id, wordsOfItem, and session-kind filtering", () => {
	it("carries written words on pending table entries and transitions a refused comment to returned under its own id (no refused: twin)", async () => {
		const backend = documents();
		const local = createMemoryLocalStore();
		const peer = backend.addClient({ local });
		const session = peer.client.open("doc");
		await live(session);

		// Create a thread, then delete it on another client while this peer replies offline.
		session.doc.transact(() => session.doc.getText("body").insert(0, "hello"), session.localOrigin);
		await session.flush();
		const created = session.createThread(testAnchor(session.doc, "hello"), "Original");
		await session.flush();
		const other = backend.addClient().client.open("doc");
		await live(other);
		peer.setOnline(false);
		session.reply(created.id, "Offline reply words");
		const pendingBefore = session.holder!.get().entries.get();
		const pendingComment = pendingBefore.find((e) => e.kind === "command" && e.state === "pending")!;
		expect(pendingComment).toBeDefined();
		expect(pendingComment.words).toBe("Offline reply words");

		other.deleteThread(created.id);
		await other.flush();
		peer.setOnline(true);
		await vi.waitFor(() => expect(session.refusedComments!.get()).toHaveLength(1));

		const after = session.holder!.get().entries.get();
		const returned = after.filter((e) => e.state === "returned");
		expect(returned).toHaveLength(1);
		expect(returned[0]!.id).toBe(pendingComment.id);
		expect(returned[0]!.id.startsWith("refused:")).toBe(false);
		expect(returned[0]!.words).toBe("Offline reply words");
		expect(returned[0]!.reason).toBeTruthy();

		// Pending table entry carries its cell words and names.
		const tableEntry = entryForItem("chg_t1", {
			table: {
				changeId: "chg_t1",
				ops: [
					{ op: "cells.set", rows: [{ rowId: "r1", cells: { c1: "Hello cell" } }] },
					{ op: "column.add", column: { id: "c2", name: "Priority", type: "text", options: {} } },
				],
			},
		});
		expect(tableEntry.words).toContain("Hello cell");
		expect(tableEntry.words).toContain("Priority");

		other.close();
		session.close();
	});

	it("loads only session kinds in pending/confirmed state so a Part B open draft never blocks saving", async () => {
		const backend = documents();
		const local = createMemoryLocalStore();
		const otherHolder = local.outbox.open(docAddress("doc"));
		await otherHolder.ready;
		await otherHolder.put({
			id: "drf_1",
			kind: "comment-draft",
			state: "open",
			words: "Unposted draft",
			data: { text: "Unposted draft" },
		});
		const peer = backend.addClient({ local });
		const session = peer.client.open("doc");
		await live(session);
		expect(session.connection.get().unsavedUpdates).toBe(0);
		await expect(session.flush()).resolves.toBeUndefined();

		// Typing still saves normally and leaves the foreign open draft untouched.
		session.doc.transact(() => session.doc.getText("content").insert(0, "Hi "), session.localOrigin);
		await session.flush();
		expect(session.connection.get().unsavedUpdates).toBe(0);
		const entries = await entriesOf(local, "doc");
		expect(entries.some((e) => e.id === "drf_1" && e.kind === "comment-draft" && e.state === "open")).toBe(true);
		await otherHolder.close();
		session.close();
	});

	it("accepts { id, replaces } in createThread, reply, and editMessage and removes replaces even when #seen has updates", async () => {
		const backend = documents();
		const local = createMemoryLocalStore();
		const peer = backend.addClient({ local });
		const other = backend.addClient();
		const s1 = peer.client.open("doc");
		const s2 = other.client.open("doc");
		await Promise.all([live(s1), live(s2)]);

		// Make s2 edit the doc so s1 accumulates remote updates in #seen before createThread runs.
		s2.doc.transact(() => s2.doc.getText("content").insert(0, "Remote "), s2.localOrigin);
		await s2.flush();
		await vi.waitFor(() => expect(s1.doc.getText("content").toString()).toContain("Remote "));

		// Put a reopened open draft on s1's holder, then post createThread with { id, replaces } while offline to inspect the atomic write.
		const holder = s1.holder!.get();
		await holder.put({ id: "drf_thr", kind: "comment-draft", state: "open", words: "Thread draft", data: { text: "Thread draft" } });
		peer.setOnline(false);
		const created = s1.createThread(testAnchor(s1.doc, "words"), "Thread draft", {
			threadId: "thr_p11",
			messageId: "msg_p11",
			id: "cmd_thr_new",
			replaces: "drf_thr",
		});
		await holder.flush();
		expect(holder.get("drf_thr")).toBeUndefined();
		expect(holder.get("cmd_thr_new")?.state).toBe("pending");
		expect(holder.get("cmd_thr_new")?.words).toBe("Thread draft");

		// reply with { id, replaces } removes prior draft in the same write and uses explicit id.
		await holder.put({ id: "drf_rep", kind: "comment-draft", state: "open", words: "Reply draft", data: { text: "Reply draft" } });
		s1.reply(created.id, "Reply draft", "msg_p11_r", { id: "cmd_rep_new", replaces: "drf_rep" });
		await holder.flush();
		expect(holder.get("drf_rep")).toBeUndefined();
		expect(holder.get("cmd_rep_new")?.state).toBe("pending");
		expect(holder.get("cmd_rep_new")?.words).toBe("Reply draft");

		// editMessage with { id, replaces } removes prior draft in the same write and uses explicit id.
		await holder.put({ id: "drf_edt", kind: "comment-draft", state: "open", words: "Edited draft", data: { text: "Edited draft" } });
		s1.editMessage(created.id, "msg_p11_r", "Edited draft", { id: "cmd_edt_new", replaces: "drf_edt" });
		await holder.flush();
		expect(holder.get("drf_edt")).toBeUndefined();
		expect(holder.get("cmd_edt_new")?.state).toBe("pending");
		expect(holder.get("cmd_edt_new")?.words).toBe("Edited draft");

		peer.setOnline(true);
		await live(s1);
		await s1.flush();
		expect(backend.authority("doc").threads()).toMatchObject([
			{
				id: "thr_p11",
				messages: [
					{ id: "msg_p11", text: "Thread draft" },
					{ id: "msg_p11_r", text: "Edited draft" },
				],
			},
		]);
		s1.close();
		s2.close();
	});

	it("discardLostText discards only the selected entry and never silently deletes sibling lost entries on the same container", async () => {
		const backend = documents();
		const local = createMemoryLocalStore();
		const session = backend.addClient({ local }).client.open("doc");
		await live(session);
		const holder = session.holder!.get();
		await holder.ready;
		await holder.write({
			put: [
				{
					id: "lost_a",
					kind: "lost",
					key: "1:5",
					state: "returned",
					words: "W0006",
					reason: "What it was written into was deleted elsewhere",
					data: { refused: { changeId: "lost_a", message: "Deleted", rows: [], lost: "W0006" } },
				},
				{
					id: "lost_b",
					kind: "lost",
					key: "1:5",
					state: "returned",
					words: "W0007",
					reason: "What it was written into was deleted elsewhere",
					data: { refused: { changeId: "lost_b", message: "Deleted", rows: [], lost: "W0007" } },
				},
			],
		});
		expect(session.lostTexts!.get().map((t) => ({ id: t.id, text: t.text }))).toEqual([
			{ id: "lost_a", text: "W0006" },
			{ id: "lost_b", text: "W0007" },
		]);
		session.discardLostText!("lost_a");
		await holder.flush();
		expect(session.lostTexts!.get().map((t) => ({ id: t.id, text: t.text }))).toEqual([{ id: "lost_b", text: "W0007" }]);
		expect(holder.get("lost_b")?.words).toBe("W0007");
		session.close();
	});

	it("typing into a deleted container across separate turns creates disjoint lost entries without copying prior words", async () => {
		const backend = documents();
		const other = backend.client.open("doc");
		await live(other);
		const local = createMemoryLocalStore();
		const session = backend.addClient({ local }).client.open("doc");
		await live(session);

		// Create a nested container, then delete it remotely so `session` records lost text on local edits.
		other.doc.transact(() => {
			const container = new Y.Text("init");
			other.doc.getMap("boxes").set("b1", container);
		}, other.localOrigin);
		await other.flush();
		await vi.waitFor(() => expect(session.doc.getMap("boxes").get("b1")).toBeInstanceOf(Y.Text));
		const box = session.doc.getMap("boxes").get("b1") as Y.Text;
		other.doc.transact(() => {
			other.doc.getMap("boxes").delete("b1");
		}, other.localOrigin);
		await other.flush();
		await vi.waitFor(() => expect(box._item?.deleted).toBe(true));

		// First turn: type "first" into the deleted container and let it settle.
		session.doc.transact(() => box.insert(box.length, "first"), session.localOrigin);
		await session.stored();
		const firstEntries = session.holder!.get().entries.get().filter((e) => e.kind === "lost");
		expect(firstEntries).toHaveLength(1);
		expect(firstEntries[0]?.words).toBe("first");

		// Second turn: type "second" into the same deleted container.
		// Must NOT copy "first" into a new entry (which duplicates "first" if removing the prior entry fails or conflicts).
		session.doc.transact(() => box.insert(box.length, "second"), session.localOrigin);
		await session.stored();
		const allLost = session.holder!.get().entries.get().filter((e) => e.kind === "lost");
		expect(allLost.map((e) => e.words)).toEqual(["first", "second"]);
		session.close();
		other.close();
	});
});
