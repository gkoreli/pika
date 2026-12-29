import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createOutbox,
	type Device,
	type Entry,
	type EntryState,
	type Holder,
	type HolderPut,
	OpenField,
	Outbox,
	OutboxTransitionError,
	type RemovalReason,
	transition,
} from "../src/index.ts";
import { createStore } from "../src/types.ts";
import { FakeBrowser } from "../src/testing.ts";

let browser: FakeBrowser;
const opened: { page: ReturnType<FakeBrowser["page"]>; box: Outbox }[] = [];

beforeEach(() => {
	browser = new FakeBrowser();
});

afterEach(async () => {
	for (const { page, box } of opened.splice(0)) {
		if (page.isAlive && !page.isFrozen) await page.run(() => box.dispose());
	}
	browser.dispose();
	vi.restoreAllMocks();
});

const openHolder = async (scope = "alice", address = "doc:d1", opts: Parameters<typeof createOutbox>[1] = {}) => {
	const page = browser.page();
	const box = page.run(() => createOutbox(scope, { openThrottleMs: 0, ...opts }));
	opened.push({ page, box });
	const holder = page.run(() => box.open(address));
	await holder.ready;
	return { page, box, holder };
};

const entryFor = (state: EntryState, id = "e1", overrides: Partial<HolderPut> = {}): HolderPut => ({
	id,
	kind: "edit",
	state,
	words: `words-${state}`,
	data: { bytes: new Uint8Array([1, 2, 3]), tag: state },
	...(state === "returned" ? { reason: "Row deleted" } : {}),
	...(state === "confirmed" ? { theirs: true as const } : {}),
	...overrides,
});

const STATES: readonly EntryState[] = ["open", "pending", "confirmed", "returned"];

describe("table of cases run for every entry state", () => {
	describe.each(STATES)("state: %s", (state) => {
		it("survives a reload with exact state (open claimed to returned), bytes, words, and revision", async () => {
			const { page, holder } = await openHolder();
			await holder.put(entryFor(state, "e1"));
			page.end();
			const { holder: next } = await openHolder();
			const loaded = next.entries.get();
			expect(loaded).toHaveLength(1);
			expect(loaded[0]).toMatchObject({
				v: 1,
				id: "e1",
				address: "doc:d1",
				kind: "edit",
				state: state === "open" ? "returned" : state,
				words: `words-${state}`,
				data: { bytes: new Uint8Array([1, 2, 3]), tag: state },
			});
			if (state === "open" || state === "returned") {
				expect(loaded[0]!.holder).toBeUndefined();
			} else {
				expect(loaded[0]!.holder).toBe(next.id);
			}
		});

		it("answer lost: crashing before confirmation keeps the same id and content", async () => {
			const { page, holder } = await openHolder();
			await holder.put(entryFor(state, "same_id"));
			page.crash();
			const { holder: next } = await openHolder();
			expect(next.entries.get().map((e) => [e.id, e.state, e.words])).toEqual([
				["same_id", state === "open" ? "returned" : state, `words-${state}`],
			]);
		});

		it("refused: giveBack transitions open/pending atomically to returned and rejects confirmed/returned via Rule 7", async () => {
			const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
			const { page, holder } = await openHolder();
			await holder.put(entryFor(state, "e1"));
			await holder.giveBack(["e1"], "Refused by server");
			if (state === "open" || state === "pending") {
				expect(holder.entries.get()).toMatchObject([{ id: "e1", state: "returned", reason: "Refused by server" }]);
				expect(holder.entries.get()[0]!.holder).toBeUndefined();
				page.end();
				const { holder: next } = await openHolder();
				expect(next.entries.get()).toHaveLength(1);
				expect(next.entries.get()[0]).toMatchObject({ id: "e1", state: "returned", reason: "Refused by server" });
				expect(next.entries.get()[0]!.holder).toBeUndefined();
			} else {
				// Rule 3 + Rule 7: confirmed/returned cannot transition to returned; error is recorded loudly without mutating entry.
				expect(holder.errors.get()).toMatchObject([{ id: "e1" }]);
				expect(holder.get("e1")?.state).toBe(state);
				expect(errSpy).toHaveBeenCalled();
			}
		});

		it("two windows: second living window counts without stealing; dead holder is claimed by exactly one", async () => {
			const w1 = await openHolder("alice");
			await w1.page.run(() => w1.holder.put(entryFor(state, "e1")));
			const w2 = await openHolder("alice");
			const w3 = await openHolder("alice");

			if (state === "returned") {
				// Returned entries have no holder and are visible to all tabs.
				expect(w2.holder.entries.get().map((e) => e.id)).toEqual(["e1"]);
				expect(w3.holder.entries.get().map((e) => e.id)).toEqual(["e1"]);
				return;
			}

			// Living w1's own entries are NOT in w2/w3's entries; pending is counted in otherCount.
			expect(w2.holder.entries.get()).toEqual([]);
			expect(w2.holder.otherCount.get()).toBe(state === "pending" ? 1 : 0);

			// w1 dies -> exactly ONE of w2 or w3 claims e1 automatically via lock watcher!
			const claimed2: Entry[] = [];
			const claimed3: Entry[] = [];
			w2.holder.onClaimed((entries) => claimed2.push(...entries));
			w3.holder.onClaimed((entries) => claimed3.push(...entries));

			w1.page.crash();
			await browser.advance(50);

			if (state === "open") {
				// Open becomes returned (unowned) and is visible to both.
				await browser.until(() => expect(w2.holder.entries.get()).toMatchObject([{ id: "e1", state: "returned" }]), 500);
				expect(w2.holder.entries.get()[0]!.holder).toBeUndefined();
			} else {
				await browser.until(() => expect(claimed2.length + claimed3.length).toBe(1), 500);
				expect([claimed2.length, claimed3.length].sort()).toEqual([0, 1]);
				const winner = claimed2.length === 1 ? w2.holder : w3.holder;
				const loser = claimed2.length === 1 ? w3.holder : w2.holder;
				expect(winner.entries.get()).toMatchObject([{ id: "e1", state, holder: winner.id }]);
				expect(loser.entries.get()).toEqual([]);
			}
		});

		it("page ends mid-write: survives via localStorage copy and is claimed cleanly on reload", async () => {
			const { page, holder } = await openHolder();
			browser.isSlow = true;
			void page.run(() => holder.put(entryFor(state, "e1"))).catch(() => {});
			page.end();
			expect(browser.local.size).toBe(1);
			browser.quicken();

			const { holder: next } = await openHolder();
			const loaded = next.entries.get();
			expect(loaded).toHaveLength(1);
			expect(loaded[0]).toMatchObject({
				id: "e1",
				state: state === "open" ? "returned" : state,
				words: `words-${state}`,
				data: { bytes: new Uint8Array([1, 2, 3]), tag: state },
			});
			await browser.settle();
			expect([...browser.local.values()].filter((v) => v !== "[]")).toHaveLength(0);
		});

		it("page ends mid-removal while hidden: removed row wins over IDB and entry does not resurrect", async () => {
			const { page, holder } = await openHolder();
			await holder.put(entryFor(state, "e1"));
			browser.isSlow = true;
			page.show("hidden");
			const reasonFor: Record<EntryState, RemovalReason> = {
				open: "cancelled",
				pending: "kept by the server",
				confirmed: "contained in the snapshot",
				returned: "discarded",
			};
			void page.run(() => holder.letGo(["e1"], { because: reasonFor[state] })).catch(() => {});
			expect(browser.local.size).toBe(1);
			page.crash();
			browser.quicken();

			const { holder: next } = await openHolder();
			expect(next.entries.get()).toEqual([]);
			await browser.settle();
			expect([...browser.local.values()].filter((v) => v !== "[]")).toHaveLength(0);
		});

		it("storage full: keeps entry in memory, flags atRisk for owned non-confirmed states, and asks on beforeunload", async () => {
			const { page, box, holder } = await openHolder();
			browser.isFull = true;
			await expect(page.run(() => holder.put(entryFor(state, "e1")))).rejects.toThrow();
			expect(holder.entries.get()).toHaveLength(1);
			const shouldRisk = state !== "confirmed";
			expect(holder.atRisk.get()).toBe(shouldRisk);
			expect(box.atRisk.get()).toBe(shouldRisk);
			expect(holder.persisted.get()).toBe(false);

			const ev = new Event("beforeunload", { cancelable: true }) as BeforeUnloadEvent;
			page.window.dispatchEvent(ev);
			expect(ev.defaultPrevented).toBe(shouldRisk);
		});

		it("storage silent: ready resolves after timeout without hanging, keeps writes in memory, and recovers when storage answers", async () => {
			browser.isSilent = true;
			const page = browser.page();
			const box = page.run(() => createOutbox("alice", { openThrottleMs: 0, openTimeoutMs: 25, runTimeoutMs: 25, retryMs: 50 }));
			opened.push({ page, box });
			const holder = page.run(() => box.open("doc:d1"));
			await browser.advance(30);
			await holder.ready;
			expect(holder.entries.get()).toEqual([]);
			expect(holder.persisted.get()).toBe(false);

			const putPromise = page.run(() => holder.put(entryFor(state, "e1")));
			const putCheck = expect(putPromise).rejects.toThrow();
			await browser.advance(35);
			await putCheck;
			expect(holder.entries.get()).toHaveLength(1);
			expect(holder.atRisk.get()).toBe(state !== "confirmed");

			// Storage comes back -> persisted recovers automatically via retry timer!
			browser.isSilent = false;
			await browser.until(() => expect(holder.persisted.get()).toBe(true), 1_000);
			expect(holder.atRisk.get()).toBe(false);
		});

		it("another account: isolated by scope in both IDB and page-end copies", async () => {
			const { page: pAlice, holder: alice } = await openHolder("alice");
			browser.isSlow = true;
			void pAlice.run(() => alice.put(entryFor(state, "e1"))).catch(() => {});
			pAlice.end();
			browser.quicken();

			const { box: bobBox, holder: bob } = await openHolder("bob");
			expect(bob.entries.get()).toEqual([]);
			expect(await bobBox.list()).toEqual([]);

			const { holder: alice2 } = await openHolder("alice");
			expect(alice2.entries.get().map((e) => e.id)).toEqual(["e1"]);
		});
	});
});

describe("Rules 2, 4, 5: holder end cases, CAS, per-write transactions, copy isolation, and removed cleanup", () => {
	it("hide -> show -> type -> crash: higher IDB revision beats stale localStorage copy", async () => {
		const { page, holder } = await openHolder();
		browser.isSlow = true;
		page.show("hidden");
		void page.run(() => holder.put(entryFor("open", "e1", { words: "older" }))).catch(() => {});
		expect(browser.local.size).toBe(1);
		const staleKey = [...browser.local.keys()][0]!;
		const staleCopy = browser.local.get(staleKey)!;

		page.comeBack();
		browser.quicken();
		await page.run(() => holder.put(entryFor("open", "e1", { words: "newer" })));
		await browser.settle();
		browser.local.set(staleKey, staleCopy);
		page.crash();

		const { holder: next } = await openHolder();
		expect(next.entries.get()).toHaveLength(1);
		expect(next.entries.get()[0]!.words).toBe("newer");
	});

	it("atomic write({ put, remove }) replacing one entry by another leaves exactly one entry when page ends", async () => {
		const { page, holder } = await openHolder();
		await page.run(() => holder.put(entryFor("returned", "old_id", { words: "bad" })));
		browser.isSlow = true;
		void page.run(() => holder.write({ put: [entryFor("pending", "new_id", { words: "fixed" })], remove: [{ id: "old_id", into: "new_id" }] })).catch(() => {});
		page.end();
		browser.quicken();

		const { holder: next } = await openHolder();
		expect(next.entries.get().map((e) => [e.id, e.state, e.words])).toEqual([["new_id", "pending", "fixed"]]);
	});

	it("per-write independent transactions (Rule 5): one oversized write does not block a disjoint write", async () => {
		const { page, holder } = await openHolder("disjoint");
		browser.largest = 500;
		const bigFail = page.run(() => holder.put(entryFor("pending", "big", { words: "huge", data: "x".repeat(1000) })));
		await expect(bigFail).rejects.toThrow();

		// A disjoint small write still commits in its own transaction!
		await page.run(() => holder.put(entryFor("pending", "small", { words: "tiny", data: "ok" })));
		const raw = (browser.rawEntries("pika-outbox:disjoint") as Entry[]).filter((r) => r.kind !== "holder");
		expect(raw.map((e) => e.id)).toEqual(["small"]);
	});

	it("holder ends in all four Rule 2 cases: closed, lock_lost, bfcache, and conflict", async () => {
		// 1. closed: stores dirty before releasing lock
		{
			const { page, holder } = await openHolder("end-closed");
			browser.isSlow = true;
			void page.run(() => holder.put(entryFor("pending", "e1", { words: "dirty-on-close" }))).catch(() => {});
			const closeP = holder.close();
			browser.quicken();
			await closeP;
			expect(holder.ended.get()).toBe("closed");
			expect(browser.heldLocks()).toEqual([]);
			const { holder: next } = await openHolder("end-closed");
			expect(next.entries.get().map((e) => e.words)).toEqual(["dirty-on-close"]);
		}

		// 2. lock_lost: evicting lock ends holder without writing a dead copy
		{
			const { page, holder } = await openHolder("end-lock");
			await page.run(() => holder.put(entryFor("pending", "e1", { words: "held" })));
			page.loseLocks();
			await browser.advance(10);
			expect(holder.ended.get()).toBe("lock_lost");
		}

		// 3. bfcache: pageshow with persisted:true ends holder
		{
			const { page, holder } = await openHolder("end-bfcache");
			page.bfcacheReturn();
			await browser.advance(10);
			expect(holder.ended.get()).toBe("bfcache");
		}

		// 4. conflict: plain HTTP second window claims e1 (deleting w1's holder row);
		//    w1's next write sees its holder row is gone, refuses whole, ends w1, and carries over unstored writes!
		{
			browser.hasLocks = false;
			const w1 = await openHolder("end-conflict");
			await w1.page.run(() => w1.holder.put(entryFor("pending", "e1", { words: "v1" })));

			// w2 opens in plain HTTP -> claims e1 and deletes w1's holder row!
			const w2 = await openHolder("end-conflict");
			expect(w2.holder.entries.get()).toMatchObject([{ id: "e1", holder: w2.holder.id }]);

			// w1's next write is refused because its holder row is gone; w1 ends with "conflict" and carryOver() preserves the unstored entry!
			await expect(w1.page.run(() => w1.holder.put(entryFor("pending", "innocent", { words: "keep-me" })))).rejects.toThrow(/gone/i);
			await browser.until(() => expect(w1.holder.ended.get()).toBe("conflict"), 500);
			expect(w1.holder.carryOver().map((e) => e.id)).toEqual(["innocent"]);
		}
	});

	it("claimReturned race: first window wins, second returns false without ending its own holder", async () => {
		const w1 = await openHolder("ret-race");
		await w1.page.run(() => w1.holder.put(entryFor("returned", "r1", { words: "refused cell" })));
		await w1.page.run(() => w1.holder.put(entryFor("pending", "own1", { words: "w1 own" })));
		const w2 = await openHolder("ret-race");
		await w2.page.run(() => w2.holder.put(entryFor("pending", "own2", { words: "w2 own" })));

		const [ok1, ok2] = await Promise.all([
			w1.page.run(() => w1.holder.claimReturned("r1", "removed")),
			w2.page.run(() => w2.holder.claimReturned("r1", "removed")),
		]);
		expect([ok1, ok2].sort()).toEqual([false, true]);
		// Neither healthy holder was ended by the returned-entry claim race!
		expect(w1.holder.ended.get()).toBeUndefined();
		expect(w2.holder.ended.get()).toBeUndefined();
	});

	it("full-disk claim fallback keeps old holder's lock until stored or closed, and takes entries into memory", async () => {
		const w1 = await openHolder("full-claim");
		await w1.page.run(() => w1.holder.put(entryFor("pending", "e1", { words: "must-send" })));
		const oldId = w1.holder.id;
		w1.page.crash();

		browser.isFull = true;
		const w2 = await openHolder("full-claim");
		expect(w2.holder.entries.get()).toMatchObject([{ id: "e1", words: "must-send", holder: w2.holder.id }]);
		// Old holder's lock is still held by w2 while disk is full!
		expect(browser.heldLocks().some((l) => l.name.endsWith(`:${oldId}`))).toBe(true);

		// Disk frees up -> retry stores the claim and releases the old holder's lock!
		browser.isFull = false;
		await browser.until(() => expect(w2.holder.persisted.get()).toBe(true), 1_500);
		expect(browser.heldLocks().some((l) => l.name.endsWith(`:${oldId}`))).toBe(false);
	});

	it("prunes removed rows at opening ONLY when own holder row is the only holder row of the address (Rule 4)", async () => {
		const nonHolders = () => (browser.rawEntries("pika-outbox:prune-rule4") as { kind?: string; id?: string; removed?: boolean }[]).filter((r) => r.kind !== "holder");
		const w1 = await openHolder("prune-rule4");
		await w1.page.run(() => w1.holder.put(entryFor("pending", "e1", { words: "bye" })));
		await w1.page.run(() => w1.holder.letGo(["e1"], { because: "kept by the server" }));
		// Removed row exists in DB after letGo.
		expect(nonHolders()).toMatchObject([{ id: "e1", removed: true }]);

		// While w1 is still open, w2 opens -> w1's holder row still exists -> removed row MUST stay!
		const w2 = await openHolder("prune-rule4");
		await browser.advance(20);
		expect(nonHolders()).toMatchObject([{ id: "e1", removed: true }]);

		// Close both cleanly (leaving nothing behind -> both holder rows deleted).
		await w1.holder.close();
		await w2.holder.close();

		const w3 = await openHolder("prune-rule4");
		await browser.advance(20);
		// Only holder row of the address -> removed row deleted in the same open transaction!
		expect(nonHolders()).toEqual([]);
		await w3.holder.close();
	});

	it("Draft 7: creates empty localStorage holder key at open, ends synchronously on hide/show if key is gone without writing copy or marking leftMemory", async () => {
		const w1 = await openHolder("d7-key");
		const key = `pika-outbox-end:${JSON.stringify("d7-key")}:${JSON.stringify(["doc:d1", w1.holder.id])}`;
		expect(browser.local.get(key)).toBe("[]");

		// Stage an unstored entry (IDB full) so it has never left memory.
		browser.isFull = true;
		await w1.page.run(() => w1.holder.put(entryFor("pending", "e_mem", { words: "only-in-mem" }))).catch(() => {});

		// Another window claims/deletes w1's localStorage key (e.g. after claim/removeAll).
		browser.local.delete(key);

		// Hiding checks the key synchronously: ends holder immediately, writes NO copy, leaves e_mem in carryOver()!
		w1.page.hide();
		await browser.settle();
		expect(w1.holder.ended.get()).toBe("conflict");
		expect(browser.local.has(key)).toBe(false);
		expect(w1.holder.carryOver().map((e) => e.id)).toEqual(["e_mem"]);
	});

	it("list() is strictly read-only: counts copies without absorbing or deleting a living holder's copy", async () => {
		const w1 = await openHolder("list-readonly");
		browser.isFull = true;
		w1.page.show("hidden");
		await expect(w1.page.run(() => w1.holder.put(entryFor("pending", "e1", { words: "in-copy" })))).rejects.toThrow();
		expect(browser.local.size).toBe(1);

		const page2 = browser.page();
		const box2 = page2.run(() => createOutbox("list-readonly"));
		opened.push({ page: page2, box: box2 });
		const listings = await page2.run(() => box2.list());
		expect(listings).toHaveLength(1);
		expect(listings[0]!.copyEntries.map((e) => e.id)).toEqual(["e1"]);
		// Living holder w1's copy was NOT deleted!
		expect(browser.local.size).toBe(1);
		browser.isFull = false;
	});

	it("drops pasted auxiliary text in localStorage so other edits fit at the end of a page", async () => {
		const trim = (entry: Entry): Entry | undefined => {
			const data = entry.data as { paste?: { text?: string; rows: number } };
			if (!data?.paste?.text) return undefined;
			return { ...entry, data: { paste: { rows: data.paste.rows } } };
		};
		const { page, holder } = await openHolder("paste-yield", "doc:d1", { trim });
		browser.isSlow = true;
		browser.room = 950;
		page.show("hidden");
		void page.run(() => holder.put(entryFor("pending", "paste1", { words: "paste", data: { paste: { text: "x".repeat(550), rows: 4 } } }))).catch(() => {});
		expect(browser.local.size).toBe(1);
		void page.run(() => holder.put(entryFor("pending", "edit2", { words: "important-edit", data: { text: "important-edit" } }))).catch(() => {});
		expect(browser.local.size).toBe(1);
		page.crash();
		browser.quicken();

		const { holder: next } = await openHolder("paste-yield", "doc:d1", { trim });
		const loaded = next.entries.get();
		expect(loaded.map((e) => e.id)).toEqual(["paste1", "edit2"]);
		expect(loaded[0]!.data).toEqual({ paste: { rows: 4 } });
		expect(loaded[1]!.words).toBe("important-edit");
	});

	it("reports a broken copy in localStorage with console.error while still claiming valid copies", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const { page, holder } = await openHolder("broken-mirror");
		browser.isSlow = true;
		void page.run(() => holder.put(entryFor("pending", "good", { words: "valid-edit" }))).catch(() => {});
		page.end();
		browser.quicken();
		browser.local.set(`pika-outbox-end:${JSON.stringify("broken-mirror")}:["doc:d1","hld_bad"]`, "{not valid json");

		const { holder: next } = await openHolder("broken-mirror");
		expect(next.entries.get().map((e) => [e.id, e.words])).toEqual([["good", "valid-edit"]]);
		expect(errors).toHaveBeenCalledTimes(1);
	});

	it("reopens on db.onclose and retries once on InvalidStateError", async () => {
		const { page, holder } = await openHolder("reopen");
		await page.run(() => holder.put(entryFor("pending", "e1", { words: "first" })));
		const opensBefore = browser.openCount;

		browser.closeAllDbs();
		await page.run(() => holder.put(entryFor("pending", "e2", { words: "after-onclose" })));
		expect(browser.openCount).toBeGreaterThan(opensBefore);

		const opensBeforeInvalid = browser.openCount;
		browser.failNextTxInvalidState = true;
		await page.run(() => holder.put(entryFor("pending", "e3", { words: "after-invalid-state" })));
		expect(browser.openCount).toBeGreaterThan(opensBeforeInvalid);
		expect(holder.persisted.get()).toBe(true);

		page.end();
		const { holder: reloaded } = await openHolder("reopen");
		expect(reloaded.entries.get().map((e) => e.id)).toEqual(["e1", "e2", "e3"]);
	});

	it("times out a hung write run without calling trim, leaves keys dirty, and recovers on retry", async () => {
		const trim = vi.fn((e: Entry) => ({ ...e, data: "trimmed" }));
		const { page, box, holder } = await openHolder("hung-run", "doc:d1", { trim, runTimeoutMs: 40, retryMs: 50 });
		let hang = true;
		const origWrite = box.device!.casWrite.bind(box.device!);
		vi.spyOn(box.device!, "casWrite").mockImplementation((addr, hId, ops) => (hang ? new Promise(() => {}) : origWrite(addr, hId, ops)));

		const putPromise = page.run(() => holder.put(entryFor("pending", "e1", { words: "wait" })));
		const putCheck = expect(putPromise).rejects.toThrow(/timed out/i);
		await browser.advance(50);
		await putCheck;
		expect(trim).not.toHaveBeenCalled();
		expect(holder.persisted.get()).toBe(false);
		expect(holder.atRisk.get()).toBe(true);

		hang = false;
		await browser.until(() => expect(holder.persisted.get()).toBe(true), 1_500);
		expect(holder.atRisk.get()).toBe(false);
		page.end();
		const { holder: reloaded } = await openHolder("hung-run");
		expect(reloaded.entries.get().map((e) => e.words)).toEqual(["wait"]);
	});
});

describe("OpenField across cells, titles, comments, and chart values", () => {
	it("table cell: stays open at page-end, claims dead holder to returned, reopens with cancel restoring prior, and marks unkept if holder ends", async () => {
		const w1 = await openHolder("cell-flow", "doc:t1");
		const cell = new OpenField<{ rowId: string; colId: string }>(w1.holder, {
			kind: "cell",
			key: "r1/c1",
			idPrefix: "cel",
		});

		expect(cell.isOpen).toBe(false);
		const id = cell.type("42 or so", { rowId: "r1", colId: "c1" }, { reason: "Not a number" });
		expect(id.startsWith("cel_")).toBe(true);
		await cell.flush();
		w1.page.show("hidden");
		await w1.holder.flush();
		expect(w1.holder.entries.get()).toMatchObject([{ id, state: "open", holder: w1.holder.id, words: "42 or so" }]);

		// Another living holder does not see or claim it.
		const w2 = await openHolder("cell-flow", "doc:t1");
		expect(w2.holder.entries.get()).toEqual([]);

		// w1 crashes -> w2 automatically claims the dead open entry straight to `returned`.
		w1.page.crash();
		await browser.until(() => expect(w2.holder.entries.get()).toMatchObject([{ id, state: "returned", words: "42 or so" }]), 500);
		expect(w2.holder.entries.get()[0]!.holder).toBeUndefined();

		// "Correct it" (`reopen`): claims `returned -> open` in w2; cancel restores prior.
		const corrector = new OpenField<{ rowId: string; colId: string }>(w2.holder, {
			kind: "cell",
			key: "r1/c1",
			idPrefix: "cel",
		});
		expect(await w2.page.run(() => corrector.reopen(w2.holder.entries.get()[0]!))).toBe(true);
		expect(w2.holder.entries.get()).toMatchObject([{ id, state: "open", holder: w2.holder.id, words: "42 or so" }]);
		w2.page.run(() => corrector.type("999 still bad", { rowId: "r1", colId: "c1" }));
		await w2.holder.flush();
		w2.page.run(() => corrector.cancel());
		await w2.holder.flush();
		expect(w2.holder.entries.get()).toMatchObject([{ id, state: "returned", words: "42 or so", reason: "Not a number" }]);

		// Reopen, clear text, and crash -> claim restores prior text as `returned`.
		expect(await w2.page.run(() => corrector.reopen(w2.holder.entries.get()[0]!))).toBe(true);
		w2.page.run(() => corrector.type("", { rowId: "r1", colId: "c1" }));
		await w2.holder.flush();
		w2.page.crash();

		const w3 = await openHolder("cell-flow", "doc:t1");
		expect(w3.holder.entries.get()).toMatchObject([{ id, state: "returned", words: "42 or so", reason: "Not a number", data: { rowId: "r1", colId: "c1" } }]);
	});

	it("title, comment, and chart value work on the same Holder and OpenField", async () => {
		const w1 = await openHolder("part-b-fields", "doc:d1");
		const title = new OpenField<{ docId: string }>(w1.holder, { kind: "title", key: "title", idPrefix: "ttl" });
		const tId = title.type("Quarterly Plan", { docId: "d1" });
		await w1.holder.flush();
		expect(title.commit({ data: { docId: "d1" } })).toBe(tId);
		await w1.holder.flush();
		expect(w1.holder.get(tId)).toMatchObject({ id: tId, kind: "title", state: "pending", holder: w1.holder.id, words: "Quarterly Plan" });

		const comment = new OpenField<{ threadId: string }>(w1.holder, { kind: "comment-draft", key: "thr_1", idPrefix: "cmt" });
		const cId = comment.type("Please check section 2", { threadId: "thr_1" });
		await w1.holder.flush();
		comment.giveBack("The thread was deleted", { threadId: "thr_1" });
		await w1.holder.flush();
		expect(await comment.reopen(w1.holder.get(cId)!)).toBe(true);
		comment.type("Edited thought", { threadId: "thr_1" });
		comment.cancel();
		await w1.holder.flush();
		expect(w1.holder.get(cId)).toMatchObject({ id: cId, state: "returned", words: "Please check section 2" });

		// Reopening again and committing produces a NEW id and removes the old entry in the same atomic write (Step 6).
		expect(await comment.reopen(w1.holder.get(cId)!)).toBe(true);
		comment.type("Corrected thought", { threadId: "thr_1" });
		const correctedId = comment.commit({ data: { threadId: "thr_1" } });
		expect(correctedId).toBeDefined();
		expect(correctedId).not.toBe(cId);
		await w1.holder.flush();
		expect(w1.holder.get(cId)).toBeUndefined();
		expect(w1.holder.get(correctedId!)).toMatchObject({ id: correctedId, kind: "comment-draft", state: "pending", words: "Corrected thought" });

		const chart = new OpenField<{ series: string; value: number | null }>(w1.holder, { kind: "chart-value", key: "rev/Q3", idPrefix: "cht" });
		const chId = chart.type("14.5M", { series: "rev", value: null }, { reason: "Expected a number" });
		await w1.holder.flush();
		w1.page.crash();

		const w2 = await openHolder("part-b-fields", "doc:d1");
		expect(w2.holder.get(chId)).toMatchObject({ id: chId, kind: "chart-value", state: "returned", words: "14.5M", data: { series: "rev", value: null } });
	});
});

describe("speed: O(1) map lookups in write and confirm for 10,000 pending keys", () => {
	it("does linear work (counting operations, not time) for write and confirm of 10,000 pending keys", async () => {
		const N = 10_000;
		const stored = new Map<string, Entry>();
		const holderRows = new Map<string, { v: 1; address: string; id: string; kind: "holder"; holderId: string; at: number }>();
		const fastDevice: Device = {
			scope: "perf",
			acquireLock: async () => ({ release: () => {}, isHeld: async () => true }),
			heldHolders: async () => new Set(),
			openHolder: async (address, holderId) => {
				const row = { v: 1 as const, address, id: `\0holder:${holderId}`, kind: "holder" as const, holderId, at: Date.now() };
				holderRows.set(holderId, row);
				return { rows: [...holderRows.values(), ...stored.values()] as unknown as [], corrupt: [], copies: [] };
			},
			closeHolder: async (_addr, holderId) => {
				holderRows.delete(holderId);
			},
			readAddress: async () => ({ rows: [...holderRows.values(), ...stored.values()] as unknown as [], corrupt: [], copies: [] }),
			listAll: async () => ({ rows: [...stored.values()] as unknown as [], corrupt: [], copies: [] }),
			casWrite: async (_addr, _h, ops) => {
				for (const op of ops) {
					if (op.entry) stored.set(op.id, op.entry);
					else stored.delete(op.id);
				}
				return { ok: true };
			},
			claimDeadHolder: async () => ({ ok: true, claimed: [], rows: [] }),
			removeAllAddress: async () => {},
			initCopyKey: () => false,
			hasCopyKey: () => false,
			isMarkedOver: () => false,
			saveCopy: () => false,
			clearCopy: () => {},
			deleteCopyKey: () => {},
			finishClaimCopy: () => {},
			follow: () => () => {},
			announce: () => {},
			dispose: () => {},
		};
		const box = new Outbox(fastDevice, { openThrottleMs: 0, beforeUnload: false });
		const holder: Holder = box.open("doc:big");
		await holder.ready;
		const ids = Array.from({ length: N }, (_, i) => `k_${i}`);
		const batch: HolderPut[] = ids.map((id) => ({
			id,
			kind: "yjs",
			state: "pending",
			words: "",
			data: id,
		}));

		const findSpy = vi.spyOn(Array.prototype, "find");
		const someSpy = vi.spyOn(Array.prototype, "some");
		const sortSpy = vi.spyOn(Array.prototype, "sort");
		const mapGetSpy = vi.spyOn(Map.prototype, "get");

		const measure = async (run: () => Promise<unknown>) => {
			findSpy.mockClear();
			someSpy.mockClear();
			sortSpy.mockClear();
			mapGetSpy.mockClear();
			await run();
			return {
				finds: findSpy.mock.calls.length,
				somes: someSpy.mock.calls.length,
				sorts: sortSpy.mock.calls.length,
				mapGets: mapGetSpy.mock.calls.length,
			};
		};

		// 1. Write 10,000 pending keys in one batch: zero linear scans, linear map lookups.
		const writeWork = await measure(() => holder.write({ put: batch }));
		expect(writeWork.finds).toBe(0);
		expect(writeWork.somes).toBe(0);
		expect(writeWork.mapGets).toBeLessThan(N * 10);

		// 2. Confirm all 10,000 pending keys one by one: zero linear scans, zero per-call sorts, linear map lookups.
		const confirmWork = await measure(async () => {
			for (let i = 0; i < N; i++) {
				await holder.confirm([ids[i]!]);
			}
		});
		expect(confirmWork.finds).toBe(0);
		expect(confirmWork.somes).toBe(0);
		expect(confirmWork.sorts).toBe(0);
		expect(confirmWork.mapGets).toBeLessThan(N * 20);

		const final = holder.entries.get();
		expect(final).toHaveLength(N);
		expect(final[0]!.id).toBe("k_0");
		expect(final[N - 1]!.id).toBe(`k_${N - 1}`);
		expect(final.every((e) => e.state === "confirmed")).toBe(true);

		await box.dispose();
	});
});

describe("Draft 6 holder row in the database", () => {
	const SCOPE = "https://d6.test/";
	it("refuses writes and ends the holder once its holder row is gone, and carries over entries that never left memory", async () => {
		const p1 = browser.page();
		const b1 = p1.run(() => createOutbox(SCOPE, { openThrottleMs: 0, beforeUnload: false }));
		const h1 = p1.run(() => b1.open("doc:d6"));
		await h1.ready;

		// Write an entry while IDB is full so it never leaves memory (neither stored nor copied).
		browser.isFull = true;
		await p1.run(() => h1.put({ id: "e_mem", kind: "table", state: "pending", words: "unstored", data: "x" })).catch(() => {});

		// Simulate another window deleting h1's holder row (without waiting for broadcast delivery yet).
		browser.isFull = false;
		browser.hasLocks = false;
		const p2 = browser.page();
		const b2 = p2.run(() => createOutbox(SCOPE, { openThrottleMs: 0, beforeUnload: false }));
		const h2 = p2.run(() => b2.open("doc:d6"));
		await h2.ready;

		// h1's next write sees its holder row is gone, refuses whole, and ends h1.
		await expect(
			p1.run(() => h1.put({ id: "e_mem2", kind: "table", state: "pending", words: "never-stored", data: "y" })),
		).rejects.toThrow(/gone/i);
		await browser.settle();
		expect(h1.ended.get()).toBe("conflict");

		// Both unstored entries never left memory and are returned by carryOver() for the new holder on p1.
		const carried = h1.carryOver();
		expect(carried.map((e) => e.id).sort()).toEqual(["e_mem", "e_mem2"]);

		const h1b = p1.run(() => b1.open("doc:d6", { carryOver: carried }));
		await h1b.ready;
		await p1.run(() => h1b.flush());
		expect(h1b.entries.get().map((e) => e.id).sort()).toEqual(["e_mem", "e_mem2"]);
		expect(h1b.entries.get().every((e) => e.holder === h1b.id)).toBe(true);

		await p2.run(() => b2.dispose());
		await p1.run(() => b1.dispose());
	});

	it("Draft 8: takes a copy written while IDB was paused/full (before holder row stored), and ignores copy ops whose entry was changed by another holder", async () => {
		// Case A: IDB paused at open -> holder row never stored -> user writes & closes -> copy IS taken by next page!
		browser.isSlow = true;
		const p1 = browser.page();
		const b1 = p1.run(() => createOutbox(SCOPE, { openThrottleMs: 0, beforeUnload: false }));
		const h1 = p1.run(() => b1.open("doc:d8-slow"));
		void p1.run(() => h1.put({ id: "e_slow", kind: "table", state: "pending", words: "written-while-slow", data: "1" })).catch(() => {});
		p1.end();
		browser.quicken();

		const p2 = browser.page();
		const b2 = p2.run(() => createOutbox(SCOPE, { openThrottleMs: 0, beforeUnload: false }));
		const h2 = p2.run(() => b2.open("doc:d8-slow"));
		await h2.ready;
		await browser.settle();
		expect(h2.entries.get().map((e) => [e.id, e.words])).toEqual([["e_slow", "written-while-slow"]]);

		// Case B: a stale copy op whose entry was already changed by another holder (different lastBy) is rejected by CAS and its key deleted.
		const ghostId = "hld_stale_other";
		const key = `pika-outbox-end:${JSON.stringify(SCOPE)}:${JSON.stringify(["doc:d8-slow", ghostId])}`;
		browser.local.set(
			key,
			JSON.stringify([
				{
					op: "put",
					expected: { lastBy: ghostId, rev: 1 },
					entry: {
						v: 1,
						id: "e_slow",
						address: "doc:d8-slow",
						kind: "table",
						state: "pending",
						holder: ghostId,
						lastBy: ghostId,
						rev: 999999999999,
						seq: 1,
						words: "stale-overwrite",
						data: "g",
						at: 1,
					},
				},
			]),
		);
		await p2.run(() => b2.dispose());

		const p3 = browser.page();
		const b3 = p3.run(() => createOutbox(SCOPE, { openThrottleMs: 0, beforeUnload: false }));
		const h3 = p3.run(() => b3.open("doc:d8-slow"));
		await h3.ready;
		await browser.settle();
		expect(h3.entries.get().map((e) => [e.id, e.words])).toEqual([["e_slow", "written-while-slow"]]);
		expect(browser.local.has(key)).toBe(false);
		await p3.run(() => b3.dispose());
	});

	it("deletes removed rows at open only when this holder's own row is the only holder row for the address", async () => {
		const p1 = browser.page();
		const b1 = p1.run(() => createOutbox(SCOPE, { openThrottleMs: 0, beforeUnload: false }));
		const h1 = p1.run(() => b1.open("doc:d6-prune"));
		await h1.ready;
		await p1.run(() => h1.put({ id: "e1", kind: "table", state: "pending", words: "w1", data: "1" }));
		await p1.run(() => h1.letGo(["e1"], { because: "kept by the server" }));
		await p1.run(() => h1.flush());

		// While h1 is still open, h2 opening sees h1's holder row so the removed row stays.
		const p2 = browser.page();
		const b2 = p2.run(() => createOutbox(SCOPE, { openThrottleMs: 0, beforeUnload: false }));
		const h2 = p2.run(() => b2.open("doc:d6-prune"));
		await h2.ready;
		const rowsWhileTwo = browser.rawEntries(`pika-outbox:${SCOPE}`) as { id?: string; removed?: boolean }[];
		expect(rowsWhileTwo.some((r) => r.id === "e1" && r.removed === true)).toBe(true);

		// Close both cleanly (leaving nothing behind -> both holder rows are deleted).
		await p1.run(() => b1.dispose());
		await p2.run(() => b2.dispose());

		// Next holder opens alone -> its own holder row is the only one -> removed row is deleted in the same tx.
		const p3 = browser.page();
		const b3 = p3.run(() => createOutbox(SCOPE, { openThrottleMs: 0, beforeUnload: false }));
		const h3 = p3.run(() => b3.open("doc:d6-prune"));
		await h3.ready;
		const rowsWhenAlone = browser.rawEntries(`pika-outbox:${SCOPE}`) as { id?: string; removed?: boolean }[];
		expect(rowsWhenAlone.some((r) => r.id === "e1" && r.removed === true)).toBe(false);
		await p3.run(() => b3.dispose());
	});
});

describe("Rule 3 transition function and Rule 7 per-entry error isolation", () => {
	const mk = (id: string, state: EntryState, holder: string | null = state === "returned" ? null : "h1", extra: Partial<Entry> = {}): Entry => ({
		v: 1,
		id,
		address: "doc:r3",
		kind: "table",
		state,
		...(holder !== null && { holder }),
		lastBy: "h1",
		rev: 1,
		seq: 1,
		words: `words-${id}`,
		data: {},
		at: 1,
		...extra,
	});

	it("allows every Rule 3 step and rejects every disallowed step with OutboxTransitionError naming the entry id", () => {
		const ctx = { holderId: "h1" };
		// new -> open | pending | returned; new -> confirmed ONLY when theirs=true
		expect(transition(undefined, mk("n1", "open"), ctx)).toMatchObject({ id: "n1", state: "open" });
		expect(transition(undefined, mk("n2", "pending"), ctx)).toMatchObject({ id: "n2", state: "pending" });
		expect(transition(undefined, mk("n3", "returned"), ctx)).toMatchObject({ id: "n3", state: "returned" });
		expect(transition(undefined, mk("n4", "confirmed", "h1", { theirs: true }), ctx)).toMatchObject({ id: "n4", state: "confirmed" });
		expect(() => transition(undefined, mk("n5", "confirmed"), ctx)).toThrowError(OutboxTransitionError);
		try {
			transition(undefined, mk("n5", "confirmed"), ctx);
		} catch (e) {
			expect((e as OutboxTransitionError).entryId).toBe("n5");
		}

		// Holder invariant on returned vs owned states
		expect(() => transition(undefined, mk("h_bad1", "returned", "h1"), ctx)).toThrowError(OutboxTransitionError);
		expect(() => transition(undefined, mk("h_bad2", "pending", null), ctx)).toThrowError(OutboxTransitionError);
		expect(() => transition(undefined, mk("h_bad3", "pending", "other"), ctx)).toThrowError(OutboxTransitionError);

		// open -> open | pending | returned | removed("cancelled")
		const openE = mk("o1", "open");
		expect(transition(openE, mk("o1", "open"), ctx)).toMatchObject({ state: "open" });
		expect(transition(openE, mk("o1", "pending"), ctx)).toMatchObject({ state: "pending" });
		expect(transition(openE, mk("o1", "returned"), ctx)).toMatchObject({ state: "returned" });
		expect(transition(openE, { id: "o1", because: "cancelled" }, ctx)).toBe("removed");
		expect(() => transition(openE, mk("o1", "confirmed"), ctx)).toThrowError(OutboxTransitionError);
		expect(() => transition(openE, { id: "o1", because: "discarded" }, ctx)).toThrowError(OutboxTransitionError);
		expect(() => transition(openE, { id: "o1", because: "kept by the server" }, ctx)).toThrowError(OutboxTransitionError);

		// pending -> confirmed | returned | removed("kept by the server" | "discarded" | "refused without words") | removed("undone" iff !mayHaveBeenSent)
		const pendE = mk("p1", "pending");
		expect(transition(pendE, mk("p1", "confirmed"), ctx)).toMatchObject({ state: "confirmed" });
		expect(transition(pendE, mk("p1", "returned"), ctx)).toMatchObject({ state: "returned" });
		expect(transition(pendE, { id: "p1", because: "kept by the server" }, ctx)).toBe("removed");
		expect(transition(pendE, { id: "p1", because: "discarded" }, ctx)).toBe("removed");
		expect(transition(pendE, { id: "p1", because: "refused without words" }, ctx)).toBe("removed");
		expect(transition(pendE, { id: "p1", because: "undone" }, { holderId: "h1", mayHaveBeenSent: false })).toBe("removed");
		expect(() => transition(pendE, { id: "p1", because: "undone" }, { holderId: "h1", mayHaveBeenSent: true })).toThrowError(OutboxTransitionError);
		expect(() => transition(pendE, mk("p1", "open"), ctx)).toThrowError(OutboxTransitionError);
		expect(() => transition(pendE, mk("p1", "pending"), ctx)).toThrowError(OutboxTransitionError);
		expect(() => transition(pendE, { id: "p1", because: "cancelled" }, ctx)).toThrowError(OutboxTransitionError);
		expect(() => transition(pendE, { id: "p1", because: "contained in the snapshot" }, ctx)).toThrowError(OutboxTransitionError);

		// confirmed -> removed("contained in the snapshot") only
		const confE = mk("c1", "confirmed");
		expect(transition(confE, { id: "c1", because: "contained in the snapshot" }, ctx)).toBe("removed");
		expect(() => transition(confE, mk("c1", "pending"), ctx)).toThrowError(OutboxTransitionError);
		expect(() => transition(confE, mk("c1", "returned"), ctx)).toThrowError(OutboxTransitionError);
		expect(() => transition(confE, { id: "c1", because: "kept by the server" }, ctx)).toThrowError(OutboxTransitionError);

		// returned -> open | removed("discarded")
		const retE = mk("r1", "returned");
		expect(transition(retE, mk("r1", "open"), ctx)).toMatchObject({ state: "open" });
		expect(transition(retE, { id: "r1", because: "discarded" }, ctx)).toBe("removed");
		expect(() => transition(retE, mk("r1", "pending"), ctx)).toThrowError(OutboxTransitionError);
		expect(() => transition(retE, mk("r1", "returned"), ctx)).toThrowError(OutboxTransitionError);
		expect(() => transition(retE, { id: "r1", because: "cancelled" }, ctx)).toThrowError(OutboxTransitionError);

		// any state -> removed({ id, into }) ONLY when `into` is put in the same write
		for (const st of ["open", "pending", "confirmed", "returned"] as const) {
			const e = mk(`m_${st}`, st);
			expect(transition(e, { id: e.id, into: "target_new" }, { holderId: "h1", putIds: new Set(["target_new"]) })).toBe("removed");
			expect(() => transition(e, { id: e.id, into: "missing" }, { holderId: "h1", putIds: new Set(["other"]) })).toThrowError(OutboxTransitionError);
			expect(() => transition(e, { id: e.id, into: e.id }, { holderId: "h1", putIds: new Set([e.id]) })).toThrowError(OutboxTransitionError);
		}
	});

	it("Rule 7: a disallowed transition records an OutboxError with entry id and words without stopping other entries", async () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const { page, box, holder } = await openHolder("rule7");

		// Seed a pending entry that has been sent.
		await page.run(() => holder.put(entryFor("pending", "sent1", { words: "already sent" })));
		holder.markSent(["sent1"]);

		// Batch contains one illegal step (undoing an already-sent entry) AND one valid entry ("good1").
		await page.run(() =>
			holder.write({
				put: [entryFor("pending", "good1", { words: "valid edit" })],
				remove: [{ id: "sent1", because: "undone" }],
			}),
		);

		// Valid entry succeeded; sent1 stayed untouched; error is reported loudly with id and words!
		expect(holder.entries.get().map((e) => e.id).sort()).toEqual(["good1", "sent1"]);
		expect(holder.errors.get()).toMatchObject([{ id: "sent1", address: "doc:d1", words: "already sent" }]);
		expect(box.errors.get()).toMatchObject([{ id: "sent1", words: "already sent" }]);
		expect(errSpy).toHaveBeenCalled();

		// Subsequent valid writes continue without the document being stopped.
		await page.run(() => holder.put(entryFor("pending", "good2", { words: "more work" })));
		expect(holder.get("good2")?.words).toBe("more work");
	});
});

describe("Contract Draft 9: end-take-cleanup claim, place check before tx, carryOver by content, and opener pruning guard", () => {
	it("ends the old holder with a localStorage 'over' mark before taking, stops its copies/writes immediately, and cleans up key + mark", async () => {
		const w1 = await openHolder("d9-over", "doc:d9");
		await w1.page.run(() => w1.holder.put(entryFor("pending", "e1", { words: "first" })));

		// Disable Web Locks (plain HTTP) so w1 stays alive while Page 2 begins claiming with IDB paused mid-claim.
		browser.hasLocks = false;
		browser.isSlow = true;
		const p2 = browser.page();
		const box2 = p2.run(() => createOutbox("d9-over", { openThrottleMs: 0, beforeUnload: false }));
		const h2 = p2.run(() => box2.open("doc:d9"));
		await browser.settle();

		// Step Page 2's openHolder so claim starts and sets the 'over' mark before its tx commits.
		const overKey = `pika-outbox-over:${JSON.stringify("d9-over")}:${JSON.stringify(["doc:d9", w1.holder.id])}`;
		for (let i = 0; i < 6 && !browser.local.has(overKey); i++) {
			await browser.stepTransaction();
			await browser.settle();
		}
		expect(browser.local.get(overKey)).toBe("1");
		expect(w1.holder.ended.get()).toBeUndefined();

		// Page 1 hides while marked over: must see it is over, end synchronously with conflict, and NOT write its copy.
		w1.page.hide();
		expect(w1.holder.ended.get()).toBe("conflict");

		// Let Page 2 finish its claim transaction.
		browser.quicken();
		await h2.ready;
		await browser.settle();

		// Both copy key and 'over' mark are cleaned up after claim commits, and e1 belongs to h2.
		const copyKey = `pika-outbox-end:${JSON.stringify("d9-over")}:${JSON.stringify(["doc:d9", w1.holder.id])}`;
		expect(browser.local.has(copyKey)).toBe(false);
		expect(browser.local.has(overKey)).toBe(false);
		expect(h2.entries.get().map((e) => e.id)).toEqual(["e1"]);
	});

	it("carryOver keeps brand-new entries under their own id and clones entries with newer content under a new id", async () => {
		const w1 = await openHolder("d9-carry", "doc:d9c");
		// e_old leaves memory as open ("v1"), then gets newer content committed as pending ("v2") while IDB is paused.
		await w1.page.run(() => w1.holder.put(entryFor("open", "cel_old", { words: "v1" })));
		browser.isSlow = true;
		try {
			void w1.page.run(() => w1.holder.put(entryFor("pending", "cel_old", { words: "v2" }))).catch(() => {});
			void w1.page.run(() => w1.holder.put(entryFor("pending", "e_brand_new", { words: "fresh" }))).catch(() => {});

			const carried = w1.holder.carryOver();
			expect(carried).toHaveLength(2);
			const fresh = carried.find((e) => e.words === "fresh")!;
			const newer = carried.find((e) => e.words === "v2")!;
			expect(fresh.id).toBe("e_brand_new");
			expect(newer.id).not.toBe("cel_old");
			expect(newer.state).toBe("pending");
		} finally {
			browser.quicken();
		}
	});

	it("does not prune 'removed' rows if the opener already wrote or copied something before openHolder's transaction runs", async () => {
		const w1 = await openHolder("d9-prune", "doc:d9p");
		await w1.page.run(() => w1.holder.put(entryFor("pending", "e1", { words: "gone" })));
		await w1.page.run(() => w1.holder.letGo(["e1"], { because: "kept by the server" }));
		await w1.holder.close();

		// Confirm the 'removed' row is in DB.
		const before = browser.rawEntries("pika-outbox:d9-prune").filter((r) => (r as { removed?: boolean }).removed === true);
		expect(before).toHaveLength(1);

		// Open a new holder while IDB is paused and write BEFORE openHolder's tx runs.
		browser.isSlow = true;
		const p2 = browser.page();
		const box2 = p2.run(() => createOutbox("d9-prune", { openThrottleMs: 0, beforeUnload: false }));
		const h2 = p2.run(() => box2.open("doc:d9p"));
		void p2.run(() => h2.put(entryFor("pending", "e2", { words: "early write" }))).catch(() => {});
		browser.quicken();
		await h2.ready;
		await h2.flush();

		// Because h2 had already written before openHolder ran, the 'removed' row must NOT be deleted!
		const after = browser.rawEntries("pika-outbox:d9-prune").filter((r) => (r as { removed?: boolean }).removed === true);
		expect(after).toHaveLength(1);
	});
});

describe("One order everywhere: pendingAt, then seq, then id (Step 5)", () => {
	it("orders an open field committed after a later comment behind that comment, both at later ms and in the same ms, and preserves order across claim", async () => {
		const w1 = await openHolder("order-1", "doc:ord");
		// D opens first (at t+0), A opens second (at t+10)
		await w1.page.run(() => w1.holder.put(entryFor("open", "cell_D", { words: "D" })));
		await browser.advance(10);
		await w1.page.run(() => w1.holder.put(entryFor("open", "cell_A", { words: "A" })));
		await browser.advance(100);
		// B and C become pending in the same ms, then A is committed in the same ms, then D later.
		await w1.page.run(() => w1.holder.put(entryFor("pending", "cmd_B", { words: "B" })));
		await w1.page.run(() => w1.holder.put(entryFor("pending", "cmd_C", { words: "C" })));
		await w1.page.run(() => w1.holder.put(entryFor("pending", "cell_A", { words: "A" })));
		await browser.advance(50);
		await w1.page.run(() => w1.holder.put(entryFor("pending", "cell_D", { words: "D" })));

		expect(w1.holder.entries.get().map((e) => e.id)).toEqual(["cmd_B", "cmd_C", "cell_A", "cell_D"]);

		// Cross-tab claim preserves pendingAt order across two holders with independent seq counters.
		const w2 = await openHolder("order-1", "doc:ord");
		await browser.advance(100);
		await w2.page.run(() => w2.holder.put(entryFor("pending", "cmd_E", { words: "E" })));
		await w1.holder.close();
		await browser.settle();
		await w2.holder.flush();

		expect(w2.holder.entries.get().map((e) => e.id)).toEqual(["cmd_B", "cmd_C", "cell_A", "cell_D", "cmd_E"]);
	});
});

describe("Model-discovered contract edge cases", () => {
	it("recovers localStorage page-end copy even if localStorage was full when the holder opened", async () => {
		const scope = "ls-init-full";
		browser.room = 10;
		const p1 = browser.page();
		const box1 = p1.run(() => createOutbox(scope, { openThrottleMs: 200, beforeUnload: false }));
		const h1 = p1.run(() => box1.open("doc:ls"));
		await h1.ready;
		// localStorage now has room again; type into throttled open entry and close before IDB flush.
		browser.room = 5_000_000;
		void p1.run(() => h1.put(entryFor("open", "cel_ls", { words: "saved-on-close" }))).catch(() => {});
		p1.end();

		const w2 = await openHolder(scope, "doc:ls");
		expect(w2.holder.get("cel_ls")?.words).toBe("saved-on-close");
		expect(w2.holder.get("cel_ls")?.state).toBe("returned");
	});

	it("preserves returned entries and removals from a dead holder's copy during full-disk claim", async () => {
		const scope = "full-disk-ret-rem";
		const w1 = await openHolder(scope, "doc:fd");
		await w1.page.run(() => w1.holder.put(entryFor("returned", "ret_keep", { words: "keep me", reason: "gone" })));
		await w1.page.run(() => w1.holder.put(entryFor("returned", "ret_drop", { words: "drop me", reason: "gone" })));

		browser.isFull = true;
		void w1.page.run(() => w1.holder.put(entryFor("returned", "ret_copy", { words: "from copy", reason: "gone" }))).catch(() => {});
		void w1.page.run(() => w1.holder.claimReturned("ret_drop", "removed")).catch(() => {});
		await browser.settle();
		w1.page.end();

		const p2 = browser.page();
		const box2 = p2.run(() => createOutbox(scope, { openThrottleMs: 0, beforeUnload: false, retryMs: 50 }));
		const h2 = p2.run(() => box2.open("doc:fd"));
		await h2.ready;
		expect(h2.get("ret_copy")?.words).toBe("from copy");
		expect(h2.get("ret_drop")).toBeUndefined();

		// Free disk and let retries flush: ret_copy is stored and ret_drop stays removed.
		browser.isFull = false;
		await browser.advance(500);
		await h2.close();
		const w3 = await openHolder(scope, "doc:fd");
		expect(w3.holder.get("ret_copy")?.words).toBe("from copy");
		expect(w3.holder.get("ret_drop")).toBeUndefined();
	});

	it("removeAll on a full device empties own holders first so closing does not bring discarded words back", async () => {
		const scope = "remove-all-full-device";
		const w1 = await openHolder(scope, "doc:full-discard");
		browser.isFull = true;
		void w1.page.run(() => w1.holder.put(entryFor("pending", "e_drop", { words: "throw me away" }))).catch(() => {});
		await browser.settle();
		expect(w1.holder.get("e_drop")?.words).toBe("throw me away");

		await w1.page.run(() => w1.box.removeAll("doc:full-discard")).catch(() => {});
		expect(w1.holder.entries.get()).toEqual([]);
		w1.page.end();

		browser.isFull = false;
		const w2 = await openHolder(scope, "doc:full-discard");
		expect(w2.holder.entries.get()).toEqual([]);
	});

	it("marks entries dirty before notifying listeners so a listener calling close() flushes them before releasing the lock", async () => {
		const scope = "notify-after-dirty";
		const w1 = await openHolder(scope, "doc:notify");
		browser.isSlow = true;
		let closeDone = false;
		let closePromise: Promise<void> | undefined;
		w1.holder.entries.subscribe(() => {
			if (w1.holder.get("e_sync") && !closePromise) {
				closePromise = w1.holder.close().then(() => {
					closeDone = true;
				});
			}
		});
		void w1.page.run(() => w1.holder.put(entryFor("pending", "e_sync", { words: "must survive close" }))).catch(() => {});
		await browser.flushMicrotasks();
		// Close must NOT have finished and released the lock while the dirty write is still paused in IDB.
		expect(closeDone).toBe(false);
		browser.isSlow = false;
		await browser.settle();
		await closePromise;
		expect(closeDone).toBe(true);

		const w2 = await openHolder(scope, "doc:notify");
		expect(w2.holder.get("e_sync")?.words).toBe("must survive close");
	});

	it("OpenField forgets old id when holder ends and lets typing or saving create a new entry in the new holder (plain HTTP)", async () => {
		const scope = "field-after-holder-end";
		browser.hasLocks = false;
		const p1 = browser.page();
		const box1 = p1.run(() => createOutbox(scope, { openThrottleMs: 0, beforeUnload: false }));
		const h1a = p1.run(() => box1.open("doc:plain-field"));
		await h1a.ready;
		const holderStore = createStore(h1a);
		h1a.ended.subscribe(() => {
			if (h1a.ended.get() === "conflict") {
				holderStore.set(p1.run(() => box1.open("doc:plain-field", { carryOver: h1a.carryOver(), afterConflict: true })));
			}
		});
		const field = new OpenField<{ rowId: string }>(holderStore, { kind: "cell", key: "r1/c1", idPrefix: "cel" });
		const id1 = p1.run(() => field.type("first", { rowId: "r1" }));
		await h1a.flush();

		// Tab 2 opens on plain HTTP: claims h1a (turning id1 into returned) and marks h1a over.
		const w2 = await openHolder(scope, "doc:plain-field");
		expect(w2.holder.get(id1)).toMatchObject({ state: "returned", words: "first" });

		// Trigger h1a to discover conflict and reopen h1b.
		void p1.run(() => h1a.put(entryFor("pending", "trigger_1", { words: "t" }))).catch(() => {});
		await browser.settle();
		const h1b = holderStore.get();
		expect(h1b.id).not.toBe(h1a.id);
		await h1b.ready;

		// Case A: saving directly from the open field after holder ended creates a NEW entry in h1b
		// without fuzzy-deleting the older claimed returned draft (Rule 2: "what you save from there is a new entry").
		let savedIds: { id: string; replaces?: string } | undefined;
		const committedId = p1.run(() =>
			field.commit(({ id, replaces }) => {
				savedIds = { id, replaces };
				void h1b
					.write({
						put: [entryFor("pending", id, { kind: "cell", words: "first" })],
						...(replaces !== undefined && { remove: [{ id: replaces, into: id }] }),
					})
					.catch(() => {});
			}),
		);
		expect(committedId).toBeDefined();
		expect(committedId).not.toBe(id1);
		expect(savedIds?.replaces).toBeUndefined();
		await h1b.flush();
		expect(h1b.get(id1)).toMatchObject({ state: "returned", words: "first" });
		expect(h1b.get(committedId!)).toMatchObject({ state: "pending", words: "first" });

		// Case B: typing again after another conflict creates a NEW open entry in the new holder (not blocked).
		const id2 = p1.run(() => field.type("second", { rowId: "r1" }));
		await h1b.flush();
		const h1bRef = h1b;
		h1bRef.ended.subscribe(() => {
			if (h1bRef.ended.get() === "conflict") {
				holderStore.set(p1.run(() => box1.open("doc:plain-field", { carryOver: h1bRef.carryOver(), afterConflict: true })));
			}
		});
		const w3 = await openHolder(scope, "doc:plain-field");
		expect(w3.holder.get(id2)).toMatchObject({ state: "returned", words: "second" });
		void p1.run(() => h1bRef.put(entryFor("pending", "trigger_2", { words: "t2" }))).catch(() => {});
		await browser.settle();
		const h1c = holderStore.get();
		expect(h1c.id).not.toBe(h1bRef.id);
		await h1c.ready;

		const id3 = p1.run(() => field.type("second edited", { rowId: "r1" }));
		expect(id3).toBeTruthy();
		expect(id3).not.toBe(id2);
		await h1c.flush();
		expect(h1c.get(id3)).toMatchObject({ state: "open", words: "second edited", holder: h1c.id });
	});

	it("closing a holder whose place is already over opens a new holder with carryOver and closes it so never-left-memory entries survive", async () => {
		const scope = "close-already-over";
		browser.hasLocks = false;
		const w1 = await openHolder(scope, "doc:close-over");
		// Tab 2 opens on plain HTTP and marks w1.holder as over (and deletes its holder row).
		const w2 = await openHolder(scope, "doc:close-over");
		await w2.holder.close();

		// Tab 1 writes a brand-new entry (never left memory) while IDB is paused, then closes the document.
		browser.isSlow = true;
		void w1.page.run(() => w1.holder.put(entryFor("pending", "e_never_left", { words: "keep on close" }))).catch(() => {});
		browser.isSlow = false;
		await w1.page.run(() => w1.holder.close());

		const w3 = await openHolder(scope, "doc:close-over");
		expect(w3.holder.get("e_never_left")).toMatchObject({ state: "pending", words: "keep on close" });
	});

	it("takeDeadHolder applies copy ops with Rule 4 CAS, claims owned rows, and deletes the old holder row in one pass", async () => {
		const { takeDeadHolder, RevisionClock, holderRowId } = await import("../src/types.ts");
		const clock = new RevisionClock();
		const oldHolder = "h_old";
		const newHolder = "h_new";
		const baseOpen: Entry = {
			v: 1,
			id: "o1",
			address: "doc:t",
			kind: "cell",
			state: "open",
			holder: oldHolder,
			lastBy: oldHolder,
			rev: 10,
			seq: 1,
			words: "from db",
			data: {},
			at: 1,
		};
		const returnedOther: Entry = {
			v: 1,
			id: "r1",
			address: "doc:t",
			kind: "cell",
			state: "returned",
			lastBy: "h_other",
			rev: 20,
			seq: 2,
			words: "changed by other",
			data: {},
			at: 1,
		};
		const copyEntry: Entry = { ...baseOpen, words: "newer from copy", rev: 15 };
		const staleRemove = { op: "remove" as const, id: "r1", rev: 18, lastBy: oldHolder, expected: { lastBy: oldHolder, rev: 10 } };
		const res = takeDeadHolder({
			address: "doc:t",
			rows: [
				{ v: 1, address: "doc:t", id: holderRowId(oldHolder), kind: "holder", holderId: oldHolder, at: 1 },
				baseOpen as unknown as Record<string, unknown>,
				returnedOther as unknown as Record<string, unknown>,
			],
			copy: {
				ops: [{ op: "put", entry: copyEntry, expected: { lastBy: oldHolder, rev: 10 } }, staleRemove],
			},
			oldHolderId: oldHolder,
			newHolderId: newHolder,
			clock,
			now: 100,
		});
		expect(res.deletedHolderRowId).toBe(holderRowId(oldHolder));
		expect(res.claimed).toMatchObject([{ id: "o1", state: "returned", words: "newer from copy" }]);
		expect(res.rows.find((r) => r.id === "r1")).toMatchObject({ words: "changed by other" });
	});

	it("keeps entries written together in one transaction when carried over to a new holder (Rule 5)", async () => {
		const scope = "carry-over-groups";
		const w1 = await openHolder(scope, "doc:grp");
		browser.isFull = true;
		void w1.page
			.run(() =>
				w1.holder.write({
					put: [
						entryFor("pending", "pair_a", { words: "place" }),
						entryFor("pending", "pair_b", { words: "comment" }),
					],
				}),
			)
			.catch(() => {});
		void w1.page.run(() => w1.holder.put(entryFor("pending", "solo", { words: "separate" }))).catch(() => {});
		await browser.settle();

		const groups = w1.holder.carryOverGroups();
		expect(groups.map((g) => g.map((e) => e.id).sort())).toEqual([["pair_a", "pair_b"], ["solo"]]);

		// Opening a new holder with those groups writes pair_a and pair_b in ONE transaction.
		browser.isFull = false;
		const txSizes: number[] = [];
		const origCommit = browser.onDbCommit;
		browser.onDbCommit = (ev) => {
			origCommit?.(ev);
			if (ev.storeName === "entries") {
				const added = ev.next.filter((r) => !ev.prev.some((p) => JSON.stringify(p) === JSON.stringify(r)));
				const ids = added.map((r) => (r.value as { id?: string }).id).filter((id) => id === "pair_a" || id === "pair_b");
				if (ids.length > 0) txSizes.push(ids.length);
			}
		};
		const h2 = w1.page.run(() => w1.box.open("doc:grp", { carryOver: groups }));
		await h2.ready;
		await h2.flush();
		expect(txSizes).toEqual([2]);
	});

	it("outbox.list() merges DB rows and localStorage copies by Rule 4 (stale copy never hides a removed row)", async () => {
		const scope = "list-rule4-merge";
		const w1 = await openHolder(scope, "doc:m");
		await w1.page.run(() => w1.holder.put(entryFor("returned", "r_gone", { words: "old draft" })));
		// Holder 2 discards r_gone in DB (writing a RemovedRow with lastBy = w2.holder.id).
		const w2 = await openHolder(scope, "doc:m");
		expect(await w2.page.run(() => w2.holder.claimReturned("r_gone", "removed"))).toBe(true);

		// A stale copy of r_gone with a higher rev whose expected version no longer matches the RemovedRow in DB:
		const staleRev = 9_999_999_999_999;
		w1.page.run(() => {
			localStorage.setItem(
				`pika-outbox-end:${JSON.stringify(scope)}:${JSON.stringify(["doc:m", "h_stale"])}`,
				JSON.stringify([
					{
						op: "put",
						entry: {
							v: 1,
							id: "r_gone",
							address: "doc:m",
							kind: "cell",
							state: "returned",
							lastBy: "h_stale",
							rev: staleRev,
							seq: 1,
							words: "stale copy",
							data: {},
							at: 1,
						},
						expected: { lastBy: "h_ancient", rev: 1 },
					},
				]),
			);
		});

		// Under Rule 4, h_stale's copy expected { h_ancient, 1 } != RemovedRow's { w2.holder.id, rev },
		// so outbox.list() must NOT let the stale copy resurrect r_gone in entries or copyEntries!
		const listings = await w2.page.run(() => w2.box.list());
		const doc = listings.find((l) => l.address === "doc:m");
		expect(doc?.entries.find((e) => e.id === "r_gone")).toBeUndefined();
		expect(doc?.copyEntries.find((e) => e.id === "r_gone")).toBeUndefined();
	});

	it("OpenField.resume(key) reclaims a returned draft after reload and attaches to an open one", async () => {
		const scope = "field-resume";
		const w1 = await openHolder(scope, "doc:r");
		const f1 = new OpenField<{ text: string }>(w1.holder, { kind: "comment-draft", key: "thr_1", idPrefix: "cmt" });
		const firstId = w1.page.run(() => f1.type("Draft before reload", { text: "Draft before reload" }));
		await w1.holder.flush();
		w1.page.crash();
		await browser.advance(100);

		// Reload in window 2: claim turns the dead holder's open draft into returned.
		const w2 = await openHolder(scope, "doc:r");
		expect(w2.holder.get(firstId)?.state).toBe("returned");

		// A freshly mounted OpenField calls resume(key) to claim it back to open with prior intact.
		const f2 = new OpenField<{ text: string }>(w2.holder, { kind: "comment-draft", idPrefix: "cmt" });
		const resumed = await w2.page.run(() => f2.resume("thr_1"));
		expect(resumed).toBeDefined();
		expect(resumed?.words).toBe("Draft before reload");
		expect(resumed?.data).toEqual({ text: "Draft before reload" });
		expect(f2.isOpen).toBe(true);
		expect(f2.isReopened).toBe(true);
		expect(f2.id).toBe(firstId);
		expect(w2.holder.get(firstId)?.state).toBe("open");

		// Cancel puts it back as returned with original words.
		w2.page.run(() => f2.type("Edited temporarily", { text: "Edited temporarily" }));
		w2.page.run(() => f2.cancel());
		await w2.holder.flush();
		expect(w2.holder.get(firstId)?.state).toBe("returned");
		expect(w2.holder.get(firstId)?.words).toBe("Draft before reload");

		// Resume again and commit: mints a new id and removes the old entry in one write.
		const resumedAgain = await w2.page.run(() => f2.resume("thr_1"));
		expect(resumedAgain?.words).toBe("Draft before reload");
		const committedIds: Array<{ id: string; replaces?: string }> = [];
		const savedId = w2.page.run(() =>
			f2.commit(({ id, replaces }) => {
				committedIds.push({ id, replaces });
				void w2.holder.write({
					put: [{ id, kind: "command", state: "pending", words: "Final draft", data: { text: "Final draft" } }],
					...(replaces !== undefined && { remove: [{ id: replaces, into: id }] }),
				});
			}),
		);
		await w2.holder.flush();
		expect(committedIds).toEqual([{ id: savedId!, replaces: firstId }]);
		expect(savedId).not.toBe(firstId);
		expect(w2.holder.get(firstId)).toBeUndefined();
		expect(w2.holder.get(savedId!)?.state).toBe("pending");

		// Resuming an already-open entry in the same holder attaches without marking reopened.
		const f3a = new OpenField<{ text: string }>(w2.holder, { kind: "title", key: "doc-title", idPrefix: "ttl" });
		const openId = w2.page.run(() => f3a.type("In progress", { text: "In progress" }));
		const f3b = new OpenField<{ text: string }>(w2.holder, { kind: "title", idPrefix: "ttl" });
		const attached = await w2.page.run(() => f3b.resume("doc-title"));
		expect(attached?.id).toBe(openId);
		expect(f3b.id).toBe(openId);
		expect(f3b.isOpen).toBe(true);
		expect(f3b.isReopened).toBe(false);
		f1.dispose();
		f2.dispose();
		f3a.dispose();
		f3b.dispose();
	});

	it("stale readAddress snapshot racing with a stored removal never resurrects the removed entry", async () => {
		const scope = "stale-snapshot-removal";
		const w1 = await openHolder(scope, "doc:s");
		await w1.page.run(() => w1.holder.put(entryFor("pending", "a", { words: "first" })));
		await w1.page.run(() => w1.holder.put(entryFor("pending", "b", { words: "second" })));
		await w1.holder.flush();

		// Remove both entries back-to-back so the broadcast from removing "a" reads DB while "b" is still in DB,
		// and "b"'s removal finishes storing (pruning #base) before that snapshot finishes applying.
		await w1.page.run(async () => {
			await Promise.all([
				w1.holder.letGo(["a"], { because: "discarded" }),
				w1.holder.letGo(["b"], { because: "discarded" }),
			]);
		});
		await browser.settle();
		expect(w1.holder.entries.get()).toEqual([]);
	});

	it("cleans up an empty dead holder's DB row, copy key, and over mark once full storage recovers (Rule 2)", async () => {
		const scope = "empty-full-disk-claim";
		const w1 = await openHolder(scope, "doc:e");
		await browser.settle();
		const deadId = w1.holder.id;
		browser.isFull = true;
		w1.page.crash();
		await browser.settle();

		const w2 = await openHolder(scope, "doc:e");
		await browser.settle();
		// While full, dead holder is marked over and its lock is held.
		browser.isFull = false;
		await browser.advance(2_000);

		const remainingKeys = [...browser.local.keys()].filter((k) => k.includes(deadId));
		expect(remainingKeys).toEqual([]);
		expect(w2.holder.persisted.get()).toBe(true);
	});

	it("preserves pending seq order and rekeys carried-over entries when a holder reopens (Rule 1 & 2)", async () => {
		const scope = "carry-seq-rekey";
		const { page: p1, box: outbox, holder: h1 } = await openHolder(scope, "doc:r", {
			rekey: (entry, newId) => ({ ...entry, id: newId, data: { ...(entry.data as Record<string, unknown>), changeId: newId } }),
		});
		// First entry is stored in DB with lower seq; also store an open entry that will be updated while full.
		await p1.run(() => h1.put(entryFor("pending", "a", { words: "first" })));
		await p1.run(() => h1.put(entryFor("open", "c_old", { words: "draft", data: { changeId: "c_old" } })));
		// Newer pending entry and updated cell fail to store (disk full) and carry over to h2.
		browser.isFull = true;
		void p1.run(() => h1.put(entryFor("pending", "b", { words: "second" }))).catch(() => {});
		void p1.run(() => h1.put(entryFor("pending", "c_old", { words: "committed", data: { changeId: "c_old" } }))).catch(() => {});
		const seqA = h1.get("a")!.seq;
		const seqB = h1.get("b")!.seq;
		expect(seqB).toBeGreaterThan(seqA);
		// Another window claims h1's place before h1 ends, so unstored edits never left memory and carry over to h2.
		for (const key of [...browser.local.keys()]) {
			if (key.includes(h1.id)) browser.local.delete(key);
		}
		p1.loseLocks();
		await browser.settle();
		const carry = h1.carryOverGroups();
		const h2 = p1.run(() => outbox.open("doc:r", { carryOver: carry }));
		expect(h2.get("b")?.seq).toBe(seqB);
		const rekeyed = h2.entries.get().find((e) => e.words === "committed");
		expect(rekeyed).toBeDefined();
		expect(rekeyed!.id).not.toBe("c_old");
		expect((rekeyed!.data as { changeId: string }).changeId).toBe(rekeyed!.id);
		browser.isFull = false;
		await h2.ready;
		await browser.advance(1_500);
		expect(h2.entries.get().filter((e) => e.state === "pending").map((e) => e.id)).toEqual(["a", "b", rekeyed!.id]);
	});

	it("removeAll deletes copy-only entries on a full disk when IndexedDB has no rows for the address (Rule 2)", async () => {
		const scope = "remove-all-full-copy-only";
		browser.isFull = true;
		const w1 = await openHolder(scope, "doc:f");
		void w1.page.run(() => w1.holder.put(entryFor("returned", "r1", { words: "only in copy" }))).catch(() => {});
		w1.page.end();
		await browser.settle();

		const w2 = await openHolder(scope, "doc:f");
		await w2.page.run(() => w2.box.removeAll("doc:f"));
		browser.isFull = false;
		const w3 = await openHolder(scope, "doc:f");
		await browser.advance(500);
		expect(w3.holder.entries.get()).toEqual([]);
	});

	it("preserves mayHaveBeenSent across carry-over (both same-id and rekeyed entries)", async () => {
		const scope = "carry-over-sent-ids";
		const p1 = browser.page();
		const box = p1.run(() => createOutbox(scope, { openThrottleMs: 0, beforeUnload: false }));
		const h1 = p1.run(() => box.open("doc:sent"));
		await h1.ready;

		// Store an open entry first, then commit it to pending while IDB is full so carry-over rekeys it; also add brand-new full-disk entries.
		await p1.run(() => h1.put(entryFor("open", "e_old", { words: "v1" })));
		browser.isFull = true;
		void p1.run(() => h1.put(entryFor("pending", "e_old", { words: "v2" }))).catch(() => {});
		void p1.run(() => h1.put(entryFor("pending", "e_sent", { words: "sent-full" }))).catch(() => {});
		void p1.run(() => h1.put(entryFor("pending", "e_unsent", { words: "never-sent" }))).catch(() => {});
		p1.run(() => h1.markSent(["e_old", "e_sent"]));
		expect(h1.mayHaveBeenSent("e_old")).toBe(true);
		expect(h1.mayHaveBeenSent("e_sent")).toBe(true);
		expect(h1.mayHaveBeenSent("e_unsent")).toBe(false);

		// Another window claims h1's place before h1 ends, so unstored edits never left memory and carry over to h2.
		for (const key of [...browser.local.keys()]) {
			if (key.includes(h1.id)) browser.local.delete(key);
		}
		p1.loseLocks();
		await browser.settle();
		const carry = h1.carryOverGroups();
		const h2 = p1.run(() => box.open("doc:sent", { carryOver: carry }));
		expect(h2.mayHaveBeenSent("e_sent")).toBe(true);
		expect(h2.mayHaveBeenSent("e_unsent")).toBe(false);
		const rekeyed = h2.entries.get().find((e) => e.words === "v2");
		expect(rekeyed).toBeDefined();
		expect(h2.mayHaveBeenSent(rekeyed!.id)).toBe(true);
	});

	it("flushes an explicit discard on a stale full-disk-claimed group immediately once IDB has space again", async () => {
		const scope = "full-disk-discard-flush-immediately";
		const w1 = await openHolder(scope, "doc:fd-disc");
		const w2 = await openHolder(scope, "doc:fd-disc");
		await w2.page.run(() => w2.holder.put(entryFor("open", "c_p2", { words: "W0001" })));
		await browser.advance(250);

		// IDB becomes full; w2 freezes and loses its lock so w1 takes c_p2 into a stale full-disk hold.
		browser.isFull = true;
		w2.page.freeze();
		w2.page.loseLocks();
		await browser.advance(250);
		expect(w1.holder.get("c_p2")?.state).toBe("returned");

		// IDB recovers; w1 discards c_p2 and closes immediately (before the 1,000ms retry timer).
		browser.isFull = false;
		await w1.page.run(() => w1.holder.claimReturned("c_p2", "removed"));
		await browser.settle();
		w1.page.end();
		await browser.settle();

		// Next opener must not resurrect W0001.
		const w3 = await openHolder(scope, "doc:fd-disc");
		expect(w3.holder.get("c_p2")).toBeUndefined();
		expect(w3.holder.entries.get()).toEqual([]);
	});

	it("plain HTTP afterConflict holder claims its own dead bfcache predecessor without stealing other tabs", async () => {
		browser.hasLocks = false;
		const scope = "plain-http-bfcache-own";
		const w1 = await openHolder(scope, "doc:http-bf");
		const w2 = await openHolder(scope, "doc:http-bf");
		// w2 keeps an active pending entry of its own.
		await w2.page.run(() => w2.holder.put(entryFor("pending", "p2_e", { words: "tab2" })));
		// w1 writes and hits conflict because w2 claimed it on open; w1 reopens as afterConflict.
		await expect(w1.page.run(() => w1.holder.put(entryFor("pending", "p1_first", { words: "c1" })))).rejects.toThrow();
		expect(w1.holder.ended.get()).toBe("conflict");
		const h1After = w1.page.run(() => w1.box.open("doc:http-bf", { afterConflict: true }));
		await h1After.ready;
		await w1.page.run(() => h1After.put(entryFor("pending", "p1_own", { words: "mine" })));

		// w1 returns from bfcache: its new afterConflict holder must claim h1After's pending entry, not w2's.
		w1.page.bfcacheReturn();
		expect(h1After.ended.get()).toBe("bfcache");
		const h1Next = w1.page.run(() =>
			w1.box.open("doc:http-bf", {
				afterConflict: true,
				claimOwnId: h1After.id,
				carryOver: h1After.carryOverGroups(),
			}),
		);
		await h1Next.ready;
		expect(h1Next.get("p1_own")?.holder).toBe(h1Next.id);
		expect(h1Next.get("p2_e")).toBeUndefined();
		expect(w2.holder.checkPlace()).toBe(true);
	});

	it("marks all dead holders over before adopting full-disk-claimed entries so a frozen full-disk holder never coexists live (Rule 2)", async () => {
		const scope = "full-disk-frozen-no-two-holders";
		const w2 = await openHolder(scope, "doc:fd-two");
		await w2.page.run(() => w2.holder.put(entryFor("pending", "c1", { words: "W0002" })));
		browser.isFull = true;
		w2.page.bfcacheReturn();
		const h2b = w2.page.run(() => w2.box.open("doc:fd-two", { carryOver: w2.holder.carryOverGroups() }));
		await browser.advance(200);
		w2.page.end();
		await browser.advance(100);
		void h2b;

		// Page 3 opens on full IDB, takes c1 under a full-disk hold, freezes, and loses its locks.
		const w3 = await openHolder(scope, "doc:fd-two");
		await browser.advance(1_200);
		expect(w3.holder.get("c1")?.holder).toBe(w3.holder.id);
		w3.page.freeze();
		w3.page.loseLocks();
		await browser.advance(100);

		// A reopening page 2 opens on full IDB; at the moment it publishes c1 in memory, page 3's place must already be over/gone.
		let sawCoexistingLivePlace = false;
		const p2New = browser.page();
		const box2New = p2New.run(() => createOutbox(scope));
		opened.push({ page: p2New, box: box2New });
		const h2c = p2New.run(() => box2New.open("doc:fd-two"));
		h2c.entries.subscribe(() => {
			if (!h2c.get("c1")) return;
			const hasKey = [...browser.local.keys()].some((k) => k.includes(w3.holder.id) && k.includes("pika-outbox-end:"));
			const hasOver = [...browser.local.keys()].some((k) => k.includes(w3.holder.id) && k.includes("pika-outbox-over:"));
			if (hasKey && !hasOver) sawCoexistingLivePlace = true;
		});
		await browser.advance(600);
		await browser.advance(600);
		expect(h2c.get("c1")?.holder).toBe(h2c.id);
		expect(sawCoexistingLivePlace).toBe(false);
	});

	it("preserves unstored entries in carryOverGroups on freeze + lock loss under full IDB and full localStorage (Rule 5)", async () => {
		const scope = "freeze-full-idb-preserve";
		const w1 = await openHolder(scope, "doc:full-freeze", { openThrottleMs: 200 });
		browser.isFull = true;
		browser.room = 10; // localStorage cannot mirror
		// Pending write starts an IDB transaction that will reject with QuotaExceededError asynchronously.
		void w1.page.run(() => w1.holder.put(entryFor("pending", "p_full", { words: "must not drop" }))).catch(() => {});
		// Freeze and lose locks immediately before the full-disk rejection settles.
		w1.page.freeze();
		w1.page.loseLocks();
		await browser.settle();
		const carried = w1.holder.carryOverGroups().flatMap((g) => g.map((e) => e.words));
		expect(carried).toContain("must not drop");
	});

	it("records actual IDB tx.oncomplete before wake carry-over so a committed write is not duplicated (Rule 1 & 2)", async () => {
		const scope = "freeze-wake-committed-tx";
		const w1 = await openHolder(scope, "doc:fwc", { openThrottleMs: 200 });
		void w1.page.run(() => w1.holder.put(entryFor("open", "c_fwc", { words: "W0001" })));
		await browser.advance(250);
		const w2 = await openHolder(scope, "doc:fwc", { openThrottleMs: 200 });

		void w1.page.run(() => w1.holder.put(entryFor("open", "c_fwc", { words: "W0002" }))).catch(() => {});
		browser.room = 300;
		w1.page.freeze();
		await browser.settle();
		w1.page.loseLocks();
		await browser.advance(250);
		expect(w2.holder.get("c_fwc")?.words).toBe("W0002");

		browser.room = 5_000_000;
		w1.page.wake();
		await browser.settle();
		expect(w1.holder.ended.get()).toBe("conflict");
		expect(w1.holder.carryOverGroups()).toEqual([]);
	});

	it("retries older stale dirty groups before a newer write so earlier entries are not left behind when IDB recovers (Rule 5)", async () => {
		const scope = "retry-stale-before-newer";
		const w1 = await openHolder(scope, "doc:order", { retryMs: 5_000 });
		browser.isFull = true;
		void w1.page.run(() => w1.holder.put(entryFor("pending", "e_first", { words: "W0003" }))).catch(() => {});
		await browser.settle();
		expect(w1.holder.persisted.get()).toBe(false);

		// Disk recovers; writing a second entry must flush the older stale entry too without waiting for the 5s retry timer.
		browser.isFull = false;
		await w1.page.run(() => w1.holder.put(entryFor("pending", "e_second", { words: "W0004" })));
		await browser.settle();
		expect(w1.holder.persisted.get()).toBe(true);
		const dbIds = (browser.rawEntries(`pika-outbox:${scope}`) as { id: string }[]).map((r) => r.id);
		expect(dbIds).toContain("e_first");
		expect(dbIds).toContain("e_second");
	});

	it("does not adopt a full-disk claim when localStorage is also too full to mark the old holder over (Rule 2)", async () => {
		const scope = "full-disk-claim-markover-full";
		browser.hasLocks = false; // plain HTTP
		const w1 = await openHolder(scope, "doc:both-full");
		await w1.page.run(() => w1.holder.put(entryFor("pending", "e_live", { words: "held by w1" })));

		// Both IndexedDB and localStorage become full so neither Take (delete DB holder row) nor End (markOver) can end w1.
		browser.isFull = true;
		browser.room = 10;
		const p2 = browser.page();
		const box2 = p2.run(() => createOutbox(scope, { openThrottleMs: 0, beforeUnload: false, retryMs: 50 }));
		const h2 = p2.run(() => box2.open("doc:both-full"));
		await h2.ready;
		await browser.settle();

		// w1's place is still alive (copy key intact, not marked over, DB row intact), so h2 must NOT adopt e_live yet.
		expect(w1.holder.placeGone).toBe(false);
		expect(h2.get("e_live")).toBeUndefined();

		// Once storage has room again, opening a fresh holder claims w1 cleanly and deletes its place.
		browser.room = 5_000_000;
		browser.isFull = false;
		const w3 = await openHolder(scope, "doc:both-full");
		expect(w1.holder.placeGone).toBe(true);
		expect(w3.holder.get("e_live")?.words).toBe("held by w1");
	});

	it("on plain HTTP, skips adopting deferred full-disk claims when another dead holder in the pass still has a live place (Rule 2)", async () => {
		const scope = "full-disk-batch-unended";
		browser.hasLocks = false;
		const w1 = await openHolder(scope, "doc:batch");
		await w1.page.run(() => w1.holder.put(entryFor("pending", "e_b", { words: "held" })));
		w1.page.crash();

		// w2 claims w1 under full IDB (marking w1 over and holding e_b in fullDiskHolds), then freezes.
		browser.isFull = true;
		const w2 = await openHolder(scope, "doc:batch");
		expect(w2.holder.get("e_b")?.words).toBe("held");
		w2.page.freeze();
		await browser.settle();

		// Now localStorage is also too full to mark w2 over: w3 opening on plain HTTP must NOT adopt w1's full-disk claim while w2 is still live.
		browser.room = 10;
		const w3 = await openHolder(scope, "doc:batch");
		expect(w2.holder.placeGone).toBe(false);
		expect(w3.holder.get("e_b")).toBeUndefined();

		// Once storage recovers, opening a fresh holder claims cleanly and w2's place is gone.
		browser.room = 5_000_000;
		browser.isFull = false;
		const w4 = await openHolder(scope, "doc:batch");
		expect(w2.holder.placeGone).toBe(true);
		expect(w4.holder.get("e_b")?.words).toBe("held");
	});

	it("still adopts a dead holder's waiting entries under dual-full storage when Web Locks prove it dead (Rule 2 & 5)", async () => {
		const scope = "locks-dual-full-reload";
		const w1 = await openHolder(scope, "doc:locks-full");
		await w1.page.run(() => w1.holder.put(entryFor("pending", "e_wait", { words: "must show after reload" })));

		// Both IndexedDB and localStorage become full before reload; Web Locks are enabled.
		browser.isFull = true;
		browser.room = 10;
		const p2 = w1.page.reload();
		const box2 = p2.run(() => createOutbox(scope, { openThrottleMs: 0, beforeUnload: false, retryMs: 50 }));
		const h2 = p2.run(() => box2.open("doc:locks-full"));
		await h2.ready;
		await browser.settle();

		expect(h2.get("e_wait")?.words).toBe("must show after reload");
	});

	it("failed removeAll on full IDB does not drop pending dirty removals and resurrect a discarded entry (Rule 4)", async () => {
		const scope = "remove-all-keeps-dirty-removal";
		const w1 = await openHolder(scope, "doc:keep-rem");
		await w1.page.run(() => w1.holder.put(entryFor("returned", "e_ret", { words: "discarded" })));

		// IDB becomes full; user discards the returned entry (pending removal in memory), then runs removeAll which rejects on full IDB.
		browser.isFull = true;
		void w1.page.run(() => w1.holder.claimReturned("e_ret", "removed")).catch(() => {});
		await browser.settle();
		await expect(w1.page.run(() => w1.box.removeAll("doc:keep-rem"))).rejects.toThrow();
		w1.page.end();

		// Once IDB has room again, a fresh opener must claim the mirrored removal so e_ret never resurrects.
		browser.isFull = false;
		const w2 = await openHolder(scope, "doc:keep-rem");
		expect(w2.holder.get("e_ret")).toBeUndefined();
	});

	it("does not carry an already-put IDB entry under the same ID after tx.oncomplete was dropped (Rule 2)", async () => {
		const scope = "silent-commit-no-same-id-carry";
		browser.hasLocks = false;
		const w1 = await openHolder(scope, "doc:silent-carry");
		browser.dropNextComplete = true;
		void w1.page.run(() => w1.holder.put(entryFor("pending", "e_silent", { words: "W0003" }))).catch(() => {});
		await browser.settle();

		// w2 opens on plain HTTP and claims e_silent from IDB, marking w1 over.
		const w2 = await openHolder(scope, "doc:silent-carry");
		expect(w2.holder.get("e_silent")?.words).toBe("W0003");

		// w1 writes a new entry while IDB is paused, sees its place gone, and ends by conflict.
		browser.isSlow = true;
		void w1.page.run(() => w1.holder.put(entryFor("pending", "e_new", { words: "W0005" }))).catch(() => {});
		await browser.settle();
		expect(w1.holder.ended.get()).toBe("conflict");
		const carriedIds = w1.holder.carryOverGroups().flatMap((g) => g.map((e) => e.id));
		expect(carriedIds).toContain("e_new");
		expect(carriedIds).not.toContain("e_silent");
	});

	it("notifies onWiped on a second removeAll even when localStorage is full", async () => {
		const scope = "second-wipe-full-ls";
		const w1 = await openHolder(scope, "doc:w2");
		const w2 = await openHolder(scope, "doc:w2");
		let wipes = 0;
		const stop = w1.page.run(() =>
			w1.box.onWiped("doc:w2", () => {
				wipes++;
			}),
		);
		await w2.page.run(() => w2.box.removeAll("doc:w2"));
		await browser.settle();
		expect(wipes).toBe(1);

		// localStorage becomes full before a second removeAll: BroadcastChannel must still deliver the new wipe token.
		browser.room = 0;
		await w2.page.run(() => w2.box.removeAll("doc:w2"));
		await browser.settle();
		expect(wipes).toBe(2);
		stop();
	});

	it("OpenField.commit does not fuzzy-match or delete an unrelated returned entry with identical words (Rule 2)", async () => {
		const scope = "field-no-fuzzy-delete";
		const { page, box, holder } = await openHolder(scope, "doc:fuzzy");
		const holderStore = createStore(holder);
		// An unrelated returned entry already exists at the same (kind, key) with words "same".
		await page.run(() =>
			holder.put({ id: "ret_other", kind: "cell", key: "r1:c1", state: "returned", words: "same", reason: "Earlier refusal", data: { v: "same" } }),
		);

		const field = new OpenField(holderStore, { kind: "cell", key: "r1:c1", idPrefix: "cel" });
		page.run(() => field.type("same", { v: "same" }));
		await browser.settle();

		// Holder ends and reopens (e.g. lock lost), so field forgets its old open id while keeping words on screen.
		page.loseLocks();
		await browser.settle();
		const h2 = page.run(() => box.open("doc:fuzzy"));
		holderStore.set(h2);
		await h2.ready;
		expect(h2.get("ret_other")?.state).toBe("returned");

		// Saving the field on screen writes a brand-new pending entry and must NOT delete ret_other.
		const savedId = page.run(() => field.commit({ words: "same", data: { v: "same" } }));
		expect(savedId).toBeDefined();
		await browser.settle();
		expect(h2.get(savedId!)?.state).toBe("pending");
		expect(h2.get("ret_other")?.state).toBe("returned");
		field.dispose();
	});

	it("OpenField.commit(obj) never silently drops a write when the current holder has already ended", async () => {
		const scope = "field-commit-ended";
		const { page, box, holder: h1 } = await openHolder(scope, "doc:ended");
		const holderStore = createStore(h1);
		const fieldWithStore = new OpenField(holderStore, { kind: "note", key: "k1", idPrefix: "not" });
		const fieldSingle = new OpenField(h1, { kind: "note", key: "k2", idPrefix: "not" });

		await page.run(() => h1.close());
		expect(h1.ended.get()).toBe("closed");

		// Without a holderStore, commit(obj) on an ended holder must report failure (undefined + unkept=true).
		const dropped = page.run(() => fieldSingle.commit({ words: "no-store", data: { t: "no-store" } }));
		expect(dropped).toBeUndefined();
		expect(fieldSingle.unkept.get()).toBe(true);

		// With a holderStore, commit(obj) while ended writes to the next live holder once reopened.
		const queuedId = page.run(() => fieldWithStore.commit({ words: "must-save", data: { t: "must-save" } }));
		expect(queuedId).toBeDefined();
		const h2 = page.run(() => box.open("doc:ended"));
		holderStore.set(h2);
		await h2.ready;
		await browser.settle();
		expect(h2.get(queuedId!)?.words).toBe("must-save");
		expect(h2.get(queuedId!)?.state).toBe("pending");
		fieldWithStore.dispose();
		fieldSingle.dispose();
	});

	it("Rule 7: corrupt sync merges without clobbering transition errors, respects dismissError, and preserves errors across holder reopen", async () => {
		const scope = "rule7-merge-and-reopen";
		const { page, box, holder: h1 } = await openHolder(scope, "doc:r7");

		// Inject a corrupt DB row alongside a valid entry.
		const dbName = `pika-outbox:${scope}`;
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const req = page.run(() => indexedDB.open(dbName, 2));
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
		await new Promise<void>((resolve, reject) => {
			const tx = db.transaction(["entries"], "readwrite");
			tx.objectStore("entries").put({ v: 1, address: "doc:r7", id: "bad_row", state: "bogus", words: "broken" });
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
		});
		db.close();

		// Trigger a Rule 7 OutboxTransitionError (pending -> pending) on h1.
		await page.run(() => h1.put(entryFor("pending", "p1", { words: "hello" })));
		await page.run(() => h1.put(entryFor("pending", "p1", { words: "again" })));
		expect(h1.errors.get().map((e) => e.id)).toEqual(["p1"]);
		expect(box.errors.get().map((e) => e.id)).toEqual(["p1"]);

		// Trigger a sync (via show) that reads the corrupt row: p1 must NOT be clobbered!
		page.show("hidden");
		page.show("visible");
		await browser.settle();
		expect(h1.errors.get().map((e) => e.id).sort()).toEqual(["bad_row", "p1"]);

		// Dismiss bad_row and sync again: bad_row must NOT resurrect!
		h1.dismissError("bad_row");
		expect(h1.errors.get().map((e) => e.id)).toEqual(["p1"]);
		page.show("hidden");
		page.show("visible");
		await browser.settle();
		expect(h1.errors.get().map((e) => e.id)).toEqual(["p1"]);

		// Holder ends and reopens: p1 error stays preserved in both box.errors and h2.errors until dismissed or wiped.
		page.loseLocks();
		await browser.settle();
		expect(box.errors.get().map((e) => e.id)).toEqual(["p1"]);

		const h2 = page.run(() => box.open("doc:r7"));
		await h2.ready;
		expect(h2.errors.get().map((e) => e.id)).toEqual(["p1"]);
		expect(box.errors.get().map((e) => e.id)).toEqual(["p1"]);

		// Dismissing on h2 clears both h2.errors and box.errors; removeAll also clears errors.
		h2.dismissError("p1");
		expect(h2.errors.get()).toEqual([]);
		expect(box.errors.get()).toEqual([]);
	});

	it("handles getter-only Event.returnValue in beforeunload guard without throwing (Node 22.19)", async () => {
		const { page, box, holder } = await openHolder();
		browser.isFull = true;
		await expect(page.run(() => holder.put(entryFor("pending", "e_bu")))).rejects.toThrow();
		expect(box.atRisk.get()).toBe(true);

		const ev = new Event("beforeunload", { cancelable: true });
		Object.defineProperty(ev, "returnValue", {
			get: () => true,
			configurable: true,
		});
		page.window.dispatchEvent(ev);
		expect(ev.defaultPrevented).toBe(true);

		// FakePage.end() also dispatches a browser-like beforeunload event with writable returnValue.
		let seenReturnValue: unknown;
		page.window.addEventListener("beforeunload", (e) => {
			seenReturnValue = (e as BeforeUnloadEvent).returnValue;
		});
		page.end();
		expect(seenReturnValue).toBe("");
	});
});
