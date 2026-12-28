/**
 * Stored outbox layouts on this device (`pika-outbox:<scope>`):
 * - Kept repository files (`KeptTexts`) share the outbox IndexedDB store, page-end mirror, and Web Locks (`decisions.md` #13).
 * - Comment drafts and message drafts share the same outbox store, separated by account scope, leaving unknown `v` entries untouched.
 */
import { createOutbox, type Entry, PageEndMirror } from "@pika/outbox";
import { FakeBrowser } from "@pika/outbox/testing";
import { afterEach, expect, it } from "vitest";
import { createDraftBook } from "../src/documents/drafts";
import { createBrowserKeptStorage, createWebLocks, type KeptText, KeptTexts } from "../src/nodes/kept-text";
import { MessageDrafts } from "../src/nodes/message-drafts";

const ALICE = "https://pika.test/u/alice/api/v1/";
const BOB = "https://pika.test/u/bob/api/v1/";

afterEach(() => {
	localStorage.clear();
});

it("keeps unsaved repository files in the shared @pika/outbox store and page-end mirror, separated by account", async () => {
	const browser = new FakeBrowser();
	try {
		browser.page();
		const record = (id: string, path: string, text: string): KeptText => ({
			id,
			node: "n1",
			nodeName: "Mac Studio",
			path,
			realPath: path,
			text,
			base: "# Plan\n",
			hasLeadingBom: false,
			baseHasLeadingBom: false,
			hash: "h1",
			baseStat: { mtimeMs: 1, ctimeMs: 2 },
			branch: "main",
			at: 5,
		});
		const [plan, notes] = [record("a", "/r/plan.md", "# Plan\n\nMine.\n"), record("b", "/r/notes.md", "In the database")];
		const aliceOutbox = createOutbox(ALICE, { openThrottleMs: 0, beforeUnload: false });
		const aliceStorage = createBrowserKeptStorage(ALICE);
		await aliceStorage.put(plan);
		await aliceStorage.put(notes);
		await aliceStorage.put(record("c", "/r/done.md", "Saved since"));
		// Synchronous page-end mirror update for `b` and removal for `c`.
		const newer = { ...notes, text: "The last words" };
		expect(aliceStorage.now("b", newer)).toBe(true);
		expect(aliceStorage.now("c", null)).toBe(true);

		const kept = new KeptTexts(createBrowserKeptStorage(aliceOutbox), createWebLocks(ALICE, undefined));
		await expect.poll(() => kept.getSnapshot().ready).toBe(true);
		expect([...kept.getSnapshot().left].sort((a, b) => a.id.localeCompare(b.id))).toEqual([plan, newer]);
		expect(await kept.claim("n1", "/r/plan.md", "/r/plan.md", () => {})).toEqual(plan);

		const bobOutbox = createOutbox(BOB, { openThrottleMs: 0, beforeUnload: false });
		expect(await createBrowserKeptStorage(bobOutbox).all()).toEqual([]);

		kept.dispose();
		aliceOutbox.dispose();
		bobOutbox.dispose();
	} finally {
		browser.dispose();
	}
});

it("leaves outbox entries with an unknown version untouched and keeps valid comment drafts", async () => {
	const browser = new FakeBrowser();
	try {
		browser.page();
		const anchor = { kind: "text", label: "Paragraph", quote: "second line", data: { from: 1 } };
		const comment = { kind: "reply", anchor, threadId: "thr_1", messageId: "msg_1" };
		const dbName = `pika-outbox:${ALICE}`;
		browser.injectRaw(dbName, "entries", {
			v: 1,
			address: "doc:doc",
			id: "drf_1",
			kind: "draft",
			state: "returned",
			lastBy: "prev",
			rev: 1,
			seq: 1,
			words: "Not posted",
			data: comment,
			at: 3,
		});
		browser.injectRaw(dbName, "entries", {
			v: 2,
			address: "doc:doc",
			id: "drf_future",
			kind: "draft",
			state: "returned",
			lastBy: "prev",
			rev: 2,
			seq: 2,
			words: "Future",
			data: comment,
			at: 4,
		});

		const alice = createOutbox(ALICE, { openThrottleMs: 0, beforeUnload: false });
		const holder = alice.open("doc:doc");
		await holder.ready;
		const book = createDraftBook(holder);
		expect(book.all.get()).toMatchObject([{ id: "drf_1", text: "Not posted" }]);

		const bob = createOutbox(BOB, { openThrottleMs: 0, beforeUnload: false });
		const bobHolder = bob.open("doc:doc");
		await bobHolder.ready;
		const bobBook = createDraftBook(bobHolder);
		expect(bobBook.all.get()).toEqual([]);

		book.dispose();
		bobBook.dispose();
		await holder.close();
		await bobHolder.close();
		alice.dispose();
		bob.dispose();
	} finally {
		browser.dispose();
	}
});

it("keeps message drafts with pictures in @pika/outbox and leaves unknown versions untouched", async () => {
	const browser = new FakeBrowser();
	try {
		browser.page();
		const dbName = `pika-outbox:${ALICE}`;
		const entry: Entry = {
			v: 1,
			address: "agent:n1:ag-a",
			id: "msg_1",
			kind: "message",
			state: "returned",
			lastBy: "prev",
			rev: 1,
			seq: 1,
			words: "Wait for me",
			data: { images: [{ type: "image", data: "iVBORw0KGgo", mimeType: "image/png" }], chips: [] },
			at: 3,
		};
		browser.injectRaw(dbName, "entries", { ...entry });
		browser.injectRaw(dbName, "entries", {
			...entry,
			v: 2,
			id: "msg_future",
			words: "From the future",
		});

		const aliceOutbox = createOutbox(ALICE, { openThrottleMs: 0, beforeUnload: false });
		const alice = new MessageDrafts(aliceOutbox);
		await alice.ready({ node: "n1", conversation: "ag-a" });
		expect(alice.field({ node: "n1", conversation: "ag-a" }).read()).toMatchObject({
			text: "Wait for me",
			images: [{ type: "image", data: "iVBORw0KGgo", mimeType: "image/png" }],
		});

		const bobOutbox = createOutbox(BOB, { openThrottleMs: 0, beforeUnload: false });
		const bob = new MessageDrafts(bobOutbox);
		await bob.ready({ node: "n1", conversation: "ag-a" });
		expect(bob.has({ node: "n1", conversation: "ag-a" })).toBe(false);

		// Verify the unknown-version `v: 2` row was left completely untouched in IndexedDB.
		const rawRows = (await aliceOutbox.device!.listAll()).corrupt;
		expect(rawRows.some((err) => err.id === "msg_future")).toBe(true);

		alice.dispose();
		bob.dispose();
		aliceOutbox.dispose();
		bobOutbox.dispose();
		// Verify empty holder copy key is cleaned up after close (`PageEndMirror`).
		const mirror = new PageEndMirror(ALICE);
		await expect.poll(() => mirror.readAll()).toEqual([]);
	} finally {
		browser.dispose();
	}
});
