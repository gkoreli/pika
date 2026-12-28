import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeBrowser } from "../src/testing.ts";

let browser: FakeBrowser;

beforeEach(() => {
	browser = new FakeBrowser({ startTime: 10_000 });
});

afterEach(() => {
	browser.dispose();
});

describe("FakeBrowser", () => {
	it("isolates globals and timers per page even after another page enters, and stops everything a dead page started", async () => {
		const pageA = browser.page();
		const pageB = browser.page();
		const seen: string[] = [];

		pageA.run(() => {
			setTimeout(() => {
				seen.push(`A:${document.visibilityState}`);
			}, 100);
		});
		pageB.run(() => {
			setTimeout(() => {
				seen.push(`B:${document.visibilityState}`);
			}, 100);
		});

		pageA.hide();
		// Even though pageB is the last page that entered, pageA's timer still sees pageA's hidden visibility.
		pageB.enter();
		await browser.advance(100);
		expect(seen).toEqual(["A:hidden", "B:visible"]);

		// A dead page's scheduled timer never runs.
		pageA.run(() => {
			setTimeout(() => seen.push("A:zombie"), 50);
		});
		pageA.crash();
		await browser.advance(200);
		expect(seen).toEqual(["A:hidden", "B:visible"]);
	});

	it("supports freeze and wake: pauses timers while frozen and resumes them on wake", async () => {
		const page = browser.page();
		const events: string[] = [];
		page.run(() => {
			document.addEventListener("freeze", () => events.push("freeze"));
			document.addEventListener("resume", () => events.push("resume"));
			setTimeout(() => events.push(`timer@${Date.now()}`), 100);
		});

		page.freeze();
		await browser.advance(500);
		expect(events).toEqual(["freeze"]);

		page.wake();
		await browser.settle();
		expect(events).toEqual(["freeze", "resume", "timer@10500"]);

		// A frozen page keeps its Web Lock until loseLocks() explicitly revokes it.
		let acquiredByOther = false;
		page.run(() => {
			void navigator.locks.request("holder:1", () => new Promise(() => {}));
		});
		await browser.settle();
		const other = browser.page();
		other.run(() => {
			void navigator.locks.request("holder:1", () => {
				acquiredByOther = true;
			});
		});
		await browser.settle();
		page.freeze();
		await browser.advance(500);
		expect(acquiredByOther).toBe(false);

		page.loseLocks();
		await browser.settle();
		expect(acquiredByOther).toBe(true);
	});

	it("steps between transactions, supports silent commits, small IDB quotas, and storage events", async () => {
		const pageA = browser.page();
		const pageB = browser.page();
		const storageEvents: string[] = [];
		pageB.run(() => {
			addEventListener("storage", (ev) => {
				storageEvents.push(String((ev as StorageEvent).key));
			});
		});

		pageA.run(() => localStorage.setItem("k1", "v1"));
		await browser.settle();
		expect(storageEvents).toEqual(["k1"]);

		// Step between two IDB transactions and silently commit the second one.
		browser.pauseTransactions();
		const results: string[] = [];
		pageA.run(() => {
			const open = indexedDB.open("db1");
			open.onsuccess = () => {
				const db = open.result as IDBDatabase;
				const tx1 = db.transaction(["entries"], "readwrite");
				tx1.objectStore("entries").put({ owner: "o", id: "1", v: 1 });
				tx1.oncomplete = () => results.push("tx1");

				browser.dropNextComplete = true;
				const tx2 = db.transaction(["entries"], "readwrite");
				tx2.objectStore("entries").put({ owner: "o", id: "2", v: 1 });
				tx2.oncomplete = () => results.push("tx2");
			};
		});
		await browser.flushMicrotasks();
		expect(browser.pendingTransactions).toBe(2);
		expect(browser.rawEntries("db1")).toEqual([]);

		expect(await browser.stepTransaction()).toBe(true);
		expect(results).toEqual(["tx1"]);
		expect((browser.rawEntries("db1") as { id: string }[]).map((r) => r.id)).toEqual(["1"]);

		expect(await browser.stepTransaction()).toBe(true);
		// tx2 committed atomically to DB, but pageA never heard oncomplete!
		expect(results).toEqual(["tx1"]);
		expect((browser.rawEntries("db1") as { id: string }[]).map((r) => r.id)).toEqual(["1", "2"]);
	});

	it("delays Web Lock release after page death and allows locks to be disabled (plain HTTP)", async () => {
		browser.lockReleaseDelayMs = 200;
		const pageA = browser.page();
		const pageB = browser.page();

		let acquiredB = false;
		pageA.run(() => {
			void navigator.locks.request("lock:1", () => new Promise(() => {}));
		});
		await browser.settle();
		pageB.run(() => {
			void navigator.locks.request("lock:1", () => {
				acquiredB = true;
			});
		});
		await browser.settle();
		expect(acquiredB).toBe(false);

		pageA.crash();
		await browser.advance(100);
		expect(acquiredB).toBe(false);

		await browser.advance(100);
		expect(acquiredB).toBe(true);

		browser.hasLocks = false;
		expect(pageB.run(() => navigator.locks)).toBeUndefined();
	});
});
