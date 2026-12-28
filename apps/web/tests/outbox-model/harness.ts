/**
 * Outbox model harness: executes plain-English action sequences over the real
 * LiveSession, LiveTable, Outbox, OpenCell, DocumentAuthority, and TableAuthority
 * on the unified FakeBrowser, checking contract.md (ninth draft, 15:10) invariants
 * after every step and at rest.
 */
import { contentOf, elsOf, findSlide } from "@pika/docs-slides";
import type { DocumentSession, DocumentsClient } from "@pika/documents";
import { createDocumentsClient, createIndexedDbLocalStore, docAddress, type LocalStore } from "@pika/documents/browser";
import type { CellValue, RowId, RowTextSession, TableQuery } from "@pika/documents/table";
import type { Entry, Holder } from "@pika/outbox";
import { FakeBrowser, type FakePage } from "@pika/outbox/testing";
import * as Y from "yjs";
import { cellDraftsOf, dropCellDraft, type NewCellDraft, OpenCell } from "../../src/documents/modes/table/cells.ts";
import { type Action, type AddressId, formatSequence, type PageId, type RestMode } from "./actions.ts";
import { COL_COUNT, COL_NAME, ModelServer, type PageConnectionControl, ROW_IDS, TABLE_SCHEMA } from "./server.ts";

const SCOPE = "https://pika.test/u/model/api/v1/";
const OUTBOX_DB = `pika-outbox:${SCOPE}`;
const MIRROR_PREFIX = `pika-outbox-end:${JSON.stringify(SCOPE)}:`;
const OVER_PREFIX = `pika-outbox-over:${JSON.stringify(SCOPE)}:`;
const BYTES_TAG = "$bytes";

export interface Violation {
	readonly rule: string;
	readonly message: string;
	readonly step: number;
}

export interface RunResult {
	readonly ok: boolean;
	readonly violation?: Violation;
	readonly stepsRun: number;
}

export interface RunOptions {
	/** Run the final at-rest check. Default: true. */
	checkRest?: boolean;
	/** How the final at-rest check leaves windows open ("one", "two", or "fresh"). Default: "one". */
	restMode?: RestMode;
	/** Check contract Rules 2, 4, 5, 7 in addition to word conservation. Default: true. */
	checkContractRules?: boolean;
	/** Optional callback invoked when a specific rule is violated; lets shrinker preserve the same bug class. */
	matchRule?: string;
}

interface ActiveCellEdit {
	rowId: string;
	columnId: string;
	column: string;
	word: string;
	before?: CellValue;
	priorWord?: string;
	openedHolderId?: string;
}

interface PageSlot {
	readonly id: PageId;
	readonly page: FakePage;
	readonly net: PageConnectionControl;
	readonly local: LocalStore;
	readonly client: DocumentsClient;
	readonly sessions: Map<AddressId, DocumentSession>;
	readonly slideTexts: Map<number, Y.Text>;
	readonly rowPages: Map<RowId, RowTextSession>;
	/** Holders whose document was closed while the page stayed open and whose async close flush is still running in memory. */
	readonly closingHolders: Set<Holder>;
	/** Addresses for which `localStorage.setItem` actually threw QuotaExceededError while writing a non-empty copy on this page. */
	readonly copyQuotaFailedAddresses: Set<AddressId>;
	/** In-flight `discardLocal` calls that have not finished committing their IDB removal transaction yet. */
	readonly pendingDiscards: Set<{ readonly words: WordRecord[] }>;
	undoManager?: Y.UndoManager;
	query?: TableQuery;
	openCell?: OpenCell;
	activeCell?: ActiveCellEdit;
}

interface WordRecord {
	readonly word: string;
	readonly address: AddressId;
	readonly kind: "text" | "row-page" | "cell" | "paste" | "open-cell" | "comment";
	readonly createdOnPage: PageId;
	readonly createdSeq: number;
	readonly rowId?: RowId;
	readonly slideId?: string;
	openIn?: { page: PageId; lastTypedAt: number };
	thrownAway: boolean;
	/** True when explicitly undone by the owner (`undoText` / `undoTable`). */
	undone: boolean;
	/** True when explicitly cancelled/discarded via outbox removal (must never resurrect). */
	discarded: boolean;
	discardedOnPage?: PageId;
	/** True when another living page already put a frame for this word on the wire before a local bulk discard. */
	inFlightBeforeDiscard: boolean;
	replacedInOpenCell: boolean;
	reachedServer: boolean;
	deletedByOtherAfterServer: boolean;
	/**
	 * Contract (Rule 2):
	 * "The older content is with whoever claimed it, and may stay listed as returned. A field keeps its words on the screen; what you save from there is a new entry."
	 */
	allowedStaleReturnedTwin: boolean;
	/**
	 * Contract ("What may be lost"):
	 * "what the device has not stored yet when a visible page crashes; while the device stores, that is at most the last 200 ms."
	 */
	allowedVisibleCrashUnstored: boolean;
	/**
	 * Contract ("What may be lost"):
	 * "The same when a page ends while localStorage is full."
	 */
	allowedFullLocalStorageEnd: boolean;
	/**
	 * Contract ("What may be lost"):
	 * "or when a document closes while both the database and localStorage are full."
	 */
	allowedFullDualStoreDocClose: boolean;
	/**
	 * Contract ("What may be lost"):
	 * "In running text, what was written later on top of a lost change is lost with it."
	 */
	allowedRunningTextOnLostChange: boolean;
	/**
	 * Contract ("Known and left"):
	 * "Also known: an entry that the server already has can be listed as returned, when the page crashed before the device had stored that it was sent."
	 */
	allowedCrashBeforeSentStored: boolean;
	/** Contract ("Known and left"): "A request of an earlier connection that is accepted after a later send of the same id was refused." */
	allowedEarlierAcceptedAfterLaterRefused: boolean;
	/** Marked-over dead holders (`address\0holderId`) whose standing-still copy or DB row still held this word when discarded/settled on a full DB. */
	readonly fullDiskStandingCopyHolders: Set<string>;
	/**
	 * Contract ("Known and left"):
	 * "Also known: if an entry is taken in memory on a full device and discarded or settled before the database has space again, and the page closes or crashes while the database is still full, the old holder's copy or database row still stands and the entry can show up again on the next opening."
	 */
	allowedFullDiskStandingCopyReappear: boolean;
	/**
	 * Contract ("Known and left"):
	 * "Also known: if a page freezes while localStorage is full, an in-flight database write finishes silently before the page wakes, its lock is lost and claimed elsewhere, and the page then closes without waking while localStorage has space again, it cannot know the write finished and may copy the same words again as a second entry."
	 */
	allowedFrozenSilentCommitDuplicate: boolean;
	/** FakeBrowser clock timestamp when a real injected IDB fault was last active while this word was still unstored in IDB. */
	idbFaultedAt?: number;
	/** FakeBrowser clock timestamp when a real injected IDB fault was last active while a discard of this word was still unstored in IDB. */
	discardIdbFaultedAt?: number;
}

const IDB_RETRY_MS = 1_000;
const WORD_RE = /W\d{4}/g;

function extractWordsFromYjs(bytes: Uint8Array): string {
	try {
		const decoded = Y.decodeUpdate(bytes);
		let out = "";
		for (const struct of decoded.structs) {
			if (struct instanceof Y.Item && struct.content instanceof Y.ContentString) {
				out += ` ${struct.content.str}`;
			}
		}
		return out;
	} catch {
		return "";
	}
}

function asBytes(value: unknown): Uint8Array | undefined {
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	return undefined;
}

function extractTextFromEntry(entry: Partial<Entry>): string {
	const parts: string[] = [];
	if (typeof entry.words === "string" && entry.words) parts.push(entry.words);
	if (entry.prior && typeof entry.prior.words === "string") parts.push(entry.prior.words);
	const data = entry.data as Record<string, unknown> | undefined;
	if (data && typeof data === "object") {
		const topUpdate = asBytes(data.update);
		if (topUpdate) parts.push(extractWordsFromYjs(topUpdate));
		const page = data.page as { update?: unknown; text?: unknown } | undefined;
		const pageUpdate = asBytes(page?.update);
		if (pageUpdate) parts.push(extractWordsFromYjs(pageUpdate));
		if (typeof page?.text === "string") parts.push(page.text);
		try {
			parts.push(
				JSON.stringify(data, (k, v) => (ArrayBuffer.isView(v) || k === "before" || k === "expected" || k === "title" ? undefined : v)) ??
					"",
			);
		} catch {
			// Ignore non-serializable fields.
		}
	}
	return parts.join(" ");
}

function decodeMirrorOps(raw: string): ({ op: "put"; entry: Entry } | { op: "remove"; id: string; rev: number })[] {
	try {
		const parsed = JSON.parse(raw, (_k, value) =>
			value && typeof value === "object" && typeof value[BYTES_TAG] === "string"
				? Uint8Array.from(atob(value[BYTES_TAG]), (c) => c.charCodeAt(0))
				: value,
		);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function parsePrefixedKey(storageKey: string, prefix: string): { address: string; holderId: string } | undefined {
	if (!storageKey.startsWith(prefix)) return undefined;
	try {
		const parsed = JSON.parse(storageKey.slice(prefix.length)) as unknown;
		if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
			return { address: parsed[0], holderId: parsed[1] };
		}
	} catch {
		return undefined;
	}
	return undefined;
}

const mirrorKeyMeta = (storageKey: string) => parsePrefixedKey(storageKey, MIRROR_PREFIX);
const overKeyMeta = (storageKey: string) => parsePrefixedKey(storageKey, OVER_PREFIX);
const copyKeyFor = (address: string, holderId: string) => `${MIRROR_PREFIX}${JSON.stringify([address, holderId])}`;
const overKeyFor = (address: string, holderId: string) => `${OVER_PREFIX}${JSON.stringify([address, holderId])}`;

function countWordOccurrences(texts: readonly string[], word: string): number {
	let count = 0;
	for (const text of texts) {
		let idx = 0;
		while (true) {
			const hit = text.indexOf(word, idx);
			if (hit === -1) break;
			count++;
			idx = hit + word.length;
		}
	}
	return count;
}

function collectYjsSlideTexts(doc: Y.Doc): string[] {
	const out: string[] = [];
	const content = contentOf(doc);
	const slidesMap = content.get("slides") as Y.Map<unknown> | undefined;
	if (!slidesMap) return out;
	for (const sid of slidesMap.keys()) {
		const slide = findSlide(content, sid);
		if (!slide) continue;
		for (const el of elsOf(slide).values()) {
			const t = el.get("text") as Y.Text | undefined;
			if (t) out.push(t.toString());
		}
	}
	return out;
}

function isQuotaError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const name = (error as { name?: unknown }).name;
	const message = (error as { message?: unknown }).message;
	return name === "QuotaExceededError" || (typeof message === "string" && message.includes("QuotaExceededError"));
}

function isIdCarryingEntry(entry: Entry): boolean {
	const data = entry.data as Record<string, unknown> | undefined;
	return Boolean(data && ("table" in data || "command" in data));
}

export async function executeSequence(actions: readonly Action[], options: RunOptions = {}): Promise<RunResult> {
	const checkRest = options.checkRest ?? true;
	const restMode: RestMode = options.restMode ?? "one";
	const checkContractRules = options.checkContractRules ?? true;

	const browser = new FakeBrowser({ startTime: 1_700_000_000_000 });
	const slots = new Map<PageId, PageSlot>();
	const origConsoleError = console.error;
	let onUnhandled: ((reason: unknown) => void) | undefined;

	try {
		const server = new ModelServer(browser);
		const words = new Map<string, WordRecord>();
		let wordCreateSeq = 0;
		const holderToPage = new Map<string, PageSlot>();
		const holderHadLock = new Map<string, boolean>();
		const holderRowEverExisted = new Set<string>();
		const holderHasWrittenOrCopied = new Set<string>();
		const overMarkQuotaFailed = new Set<string>();
		const connReceivedIds = new Map<number, Set<string>>();
		const bulkDiscardedAddresses = new Map<AddressId, number>();
		const incBulkDiscard = (addr: AddressId) => bulkDiscardedAddresses.set(addr, (bulkDiscardedAddresses.get(addr) ?? 0) + 1);
		const decBulkDiscard = (addr: AddressId) => {
			const next = (bulkDiscardedAddresses.get(addr) ?? 1) - 1;
			if (next <= 0) bulkDiscardedAddresses.delete(addr);
			else bulkDiscardedAddresses.set(addr, next);
		};
		const pendingBulkChecks = new Set<() => void>();
		let anyCopyQuotaFailed = false;
		let everOpenedPage3 = false;

		let firstViolation: Violation | undefined;
		let currentStep = 0;

		const fail = (rule: string, message: string): void => {
			if (!firstViolation) {
				firstViolation = { rule, message, step: currentStep };
			}
		};

		// Rule 7: console.error is not muted; only named expected errors (localStorage quota overflow when localQuota was shrunk) are allowed.
		console.error = (...args: unknown[]) => {
			const first = typeof args[0] === "string" ? args[0] : String(args[0] ?? "");
			if (first === "pika: outbox page-end copy did not fit in localStorage" && anyCopyQuotaFailed) {
				return;
			}
			fail("Rule 7 (unexpected console.error)", args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
		};

		const addressIdOf = (address: string): AddressId | undefined =>
			address === docAddress(server.docId("table")) ? "table" : address === docAddress(server.docId("slides")) ? "slides" : undefined;

		const trackSessionHolder = (slot: PageSlot, session: DocumentSession): void => {
			const store = session.holder;
			if (!store) return;
			const record = () => {
				const id = store.get().id;
				if (!holderToPage.has(id)) {
					holderToPage.set(id, slot);
					holderHadLock.set(id, browser.hasLocks);
				}
			};
			record();
			store.subscribe(record);
		};

		const activeHolderIdsOf = (slot: PageSlot): Set<string> => {
			const ids = new Set<string>();
			for (const s of slot.sessions.values()) {
				const h = s.holder?.get();
				if (h && h.ended.get() === undefined) ids.add(h.id);
			}
			return ids;
		};

		const dbHolderRows = (): Set<string> => {
			const set = new Set<string>();
			for (const raw of browser.rawEntries(OUTBOX_DB) as (Record<string, unknown> & { kind?: string; holderId?: string })[]) {
				if (raw.kind === "holder" && typeof raw.holderId === "string") set.add(raw.holderId);
			}
			return set;
		};

		const isHolderPlaceAlive = (address: string, holderId: string, liveDbHolders: ReadonlySet<string>): boolean => {
			if (browser.local.has(overKeyFor(address, holderId))) return false;
			if (holderRowEverExisted.has(holderId) && !liveDbHolders.has(holderId)) return false;
			if (!browser.local.has(copyKeyFor(address, holderId)) && !liveDbHolders.has(holderId)) return false;
			return true;
		};

		const isLivingHolder = (ownerSlot: PageSlot | undefined, holderId: string): boolean =>
			Boolean(
				ownerSlot?.page.isAlive && browser.lockOwnerPage(`:${holderId}`) === ownerSlot.page && activeHolderIdsOf(ownerSlot).has(holderId),
			);

		browser.onError = (error, page) => {
			const slot = [...slots.values()].find((s) => s.page === page);
			fail("Uncaught error", `page ${slot?.id ?? "system"} threw: ${error instanceof Error ? error.message : String(error)}`);
		};

		onUnhandled = (reason: unknown) => {
			fail("Unhandled rejection", reason instanceof Error ? reason.message : String(reason));
		};
		process.on("unhandledRejection", onUnhandled);

		// Rule 2 (server send order): "What is not sent yet then goes in the order in which it became pending."
		// Checked when the client puts the frame on its WebSocket so a frame already sent before an earlier entry
		// was claimed from another tab (e.g. during pauseNet) is not misreported on arrival.
		server.onClientSend = ({ page, address, connectionId, entryId }) => {
			if (!checkContractRules) return;
			let received = connReceivedIds.get(connectionId);
			if (!received) {
				received = new Set();
				connReceivedIds.set(connectionId, received);
			}
			const slot = [...slots.values()].find((s) => s.page === page);
			const holder = slot?.sessions.get(address)?.holder?.get();
			if (holder && holder.ended.get() === undefined) {
				const pending = holder.entries.get().filter((e) => e.state === "pending" && isIdCarryingEntry(e));
				const idx = pending.findIndex((e) => e.id === entryId);
				if (idx > 0) {
					for (let i = 0; i < idx; i++) {
						const earlier = pending[i]!;
						if (!received.has(earlier.id) && !server.acceptedEntryIds.has(earlier.id)) {
							fail(
								"Rule 2 (server received entries out of order)",
								`page ${slot!.id} on ${address} sent ${entryId} before earlier pending entry ${earlier.id}`,
							);
							return;
						}
					}
				}
			}
			received.add(entryId);
		};

		// Contract ("Known and left"): "A request of an earlier connection that is accepted after a later send of the same id was refused."
		server.onAcceptedAfterRefusal = (_entryId, frameWords) => {
			for (const w of frameWords) {
				const rec = words.get(w);
				if (rec) rec.allowedEarlierAcceptedAfterLaterRefused = true;
			}
		};

		// Rule 2 & Rule 5 on localStorage removals:
		// 1) Clean up must delete copy & key before deleting the "over" mark last.
		// 2) Under Web Locks, no page may remove the copy key of another living holder whose lock is still held.
		browser.onLocalRemove = (removingPage, key) => {
			if (!checkContractRules) return;
			const overMeta = overKeyMeta(key);
			if (overMeta) {
				if (browser.local.has(copyKeyFor(overMeta.address, overMeta.holderId))) {
					const remover = [...slots.values()].find((s) => s.page === removingPage);
					fail(
						"Rule 2 (clean up deleted mark before copy)",
						`page ${remover?.id ?? "?"} deleted "over" mark of ${overMeta.holderId} while its copy key was still present`,
					);
				}
				return;
			}
			const meta = mirrorKeyMeta(key);
			if (!meta) return;
			const addrId = addressIdOf(meta.address);
			if (addrId && (server.isDeleted(addrId) || bulkDiscardedAddresses.has(addrId))) return;
			const ownerSlot = holderToPage.get(meta.holderId);
			if (!ownerSlot || ownerSlot.page === removingPage) return;
			if (browser.hasLocks && holderHadLock.get(meta.holderId) === true && isLivingHolder(ownerSlot, meta.holderId)) {
				const remover = [...slots.values()].find((s) => s.page === removingPage);
				fail(
					"Rule 5 (mirror taken from living page)",
					`page ${remover?.id ?? "?"} removed localStorage copy of living page ${ownerSlot.id} (${meta.address})`,
				);
			}
		};

		// Rule 2 & Rule 4 on every IndexedDB commit (both Web Locks and plain HTTP):
		browser.onDbCommit = ({ page, dbName, storeName, prev, next }) => {
			if (!checkContractRules || dbName !== OUTBOX_DB || storeName !== "entries") return;
			const writerSlot = [...slots.values()].find((s) => s.page === page);
			if (!writerSlot) return;

			const prevByKey = new Map<string, Record<string, unknown>>();
			const nextByKey = new Map<string, Record<string, unknown>>();
			const prevHolderRows = new Map<string, string>(); // holderId -> address
			const nextHolderRows = new Map<string, string>(); // holderId -> address

			for (const row of prev) {
				const v = row.value as Record<string, unknown>;
				prevByKey.set(`${v.address}\0${v.id}`, v);
				if (v.kind === "holder" && typeof v.holderId === "string" && typeof v.address === "string") {
					prevHolderRows.set(v.holderId, v.address);
				}
			}
			for (const row of next) {
				const v = row.value as Record<string, unknown>;
				nextByKey.set(`${v.address}\0${v.id}`, v);
				if (v.kind === "holder" && typeof v.holderId === "string" && typeof v.address === "string") {
					nextHolderRows.set(v.holderId, v.address);
					if (!prevHolderRows.has(v.holderId)) {
						if (!holderToPage.has(v.holderId)) {
							holderToPage.set(v.holderId, writerSlot);
							holderHadLock.set(v.holderId, browser.hasLocks);
						}
						holderRowEverExisted.add(v.holderId);
					}
				}
			}

			const deletedHolderRows = new Set<string>();
			for (const holderId of prevHolderRows.keys()) {
				if (!nextHolderRows.has(holderId)) deletedHolderRows.add(holderId);
			}

			const allPrevHoldersDeletedFor = (address: string): boolean => {
				let hadAny = false;
				for (const [hid, addr] of prevHolderRows) {
					if (addr !== address) continue;
					hadAny = true;
					if (nextHolderRows.has(hid)) return false;
				}
				return hadAny;
			};

			// Check E (Rule 4): "Whoever opens an address deletes these rows if it has not written or copied anything itself yet
			// and, in the same transaction, is the only holder of the address in both stores."
			for (const [k, before] of prevByKey) {
				if (before.kind === "holder" || before.removed !== true) continue;
				if (nextByKey.has(k)) continue;
				const address = String(before.address);
				const addrId = addressIdOf(address);
				if (addrId && (server.isDeleted(addrId) || bulkDiscardedAddresses.has(addrId))) continue;
				// Identify the opener writing its own holder row in this transaction.
				const openerIds = [...nextHolderRows.entries()].filter(([, a]) => a === address).map(([hid]) => hid);
				const openerId = openerIds.length === 1 ? openerIds[0] : undefined;
				const otherDbHolder = [...prevHolderRows.entries()].some(([hid, a]) => a === address && hid !== openerId);
				let otherLocalHolder = false;
				for (const [lsKey, lsVal] of browser.local) {
					const over = overKeyMeta(lsKey);
					if (over && over.address === address && over.holderId !== openerId) {
						otherLocalHolder = true;
						break;
					}
					const m = mirrorKeyMeta(lsKey);
					if (m && m.address === address && m.holderId !== openerId && lsVal !== "[]") {
						otherLocalHolder = true;
						break;
					}
				}
				if (!openerId || otherDbHolder || otherLocalHolder) {
					fail(
						"Rule 4 (pruned removed row while another holder exists)",
						`page ${writerSlot.id} pruned removed row ${String(before.id)} (opener=${openerId ?? "none"} otherDb=${otherDbHolder} otherLocal=${otherLocalHolder})`,
					);
					return;
				}
				if (holderHasWrittenOrCopied.has(openerId)) {
					fail(
						"Rule 4 (pruned removed row after writing or copying)",
						`page ${writerSlot.id} pruned removed row ${String(before.id)} after holder ${openerId} had already written or copied`,
					);
					return;
				}
			}

			// Detect changed / inserted non-holder rows for Rules 2 & 4.
			const txChangedEntryForAddr = new Set<string>();
			for (const [k, after] of nextByKey) {
				if (after.kind === "holder") continue;
				const before = prevByKey.get(k);
				if (!before || before.rev !== after.rev || before.removed !== after.removed) {
					txChangedEntryForAddr.add(String(after.address));
				}
			}

			// Rule 2 (End before Take): when a claim deletes another holder's row (and takes entries or a copy),
			// that old holder must already be marked "over" in localStorage before Take commits.
			for (const oldHolderId of deletedHolderRows) {
				const address = prevHolderRows.get(oldHolderId)!;
				const addrId = addressIdOf(address);
				if (addrId && (server.isDeleted(addrId) || bulkDiscardedAddresses.has(addrId))) continue;
				const isBulkRemove = allPrevHoldersDeletedFor(address) && nextHolderRows.size === 0;
				const ownerSlot = holderToPage.get(oldHolderId);
				const hasCopyOps = (browser.local.get(copyKeyFor(address, oldHolderId)) ?? "[]") !== "[]";
				const isOwnCleanClose = ownerSlot === writerSlot && !txChangedEntryForAddr.has(address) && !hasCopyOps;
				if (!isBulkRemove && !isOwnCleanClose) {
					if (!browser.local.has(overKeyFor(address, oldHolderId)) && !overMarkQuotaFailed.has(oldHolderId)) {
						fail(
							"Rule 2 (claim Take before End)",
							`page ${writerSlot.id} took and deleted holder row ${oldHolderId} before marking it "over" in localStorage`,
						);
						return;
					}
				}
			}

			for (const [k, after] of nextByKey) {
				if (after.kind === "holder") continue;
				const address = String(after.address);
				const addrId = addressIdOf(address);
				if (addrId && server.isDeleted(addrId)) continue;
				const before = prevByKey.get(k);
				const changed = !before || before.kind === "holder" || before.rev !== after.rev || before.removed !== after.removed;
				if (!changed) continue;

				const isBulkRemove =
					after.removed === true && allPrevHoldersDeletedFor(address) && (addrId ? bulkDiscardedAddresses.has(addrId) : false);
				if (isBulkRemove) continue;

				const writerHolder = typeof after.lastBy === "string" ? after.lastBy : undefined;

				// Check D (Rule 4): once a holder's row was stored in DB, its own writes must check for its row and be refused whole if gone.
				if (
					writerHolder &&
					holderToPage.get(writerHolder) === writerSlot &&
					holderRowEverExisted.has(writerHolder) &&
					!nextHolderRows.has(writerHolder) &&
					!deletedHolderRows.has(writerHolder)
				) {
					fail(
						"Rule 4 (ended holder wrote without holder row)",
						`page ${writerSlot.id} wrote entry ${String(after.id)} as holder ${writerHolder} after its holder row was gone`,
					);
					return;
				}

				if (before && before.kind !== "holder") {
					// Case 1: resurrecting a removed row
					if (before.removed === true && after.removed !== true) {
						fail(
							"Rule 4 (holder before revision)",
							`page ${writerSlot.id} resurrected removed entry ${String(after.id)} with rev ${String(after.rev)} > ${String(before.rev)}`,
						);
						return;
					}

					// Case 1b: overwriting a returned row back to open without "Correct it" (no prior)
					if (before.state === "returned" && after.state === "open" && !after.prior) {
						fail(
							"Rule 4 (waking page won entry back)",
							`page ${writerSlot.id} overwrote returned entry ${String(after.id)} back to open with rev ${String(after.rev)} > ${String(before.rev)}`,
						);
						return;
					}

					// Case 2: different holder modifying a live row held by prevHolder (enforced on BOTH Web Locks and plain HTTP!)
					const prevHolder = typeof before.holder === "string" ? before.holder : undefined;
					if (prevHolder && writerHolder !== prevHolder) {
						const prevOwner = holderToPage.get(prevHolder);
						// Under Web Locks, nobody may claim or overwrite while the old holder itself still holds its lock.
						// Note: during a legitimate claim by the same page (e.g. after bfcacheReturn/loseLocks), the claimer
						// itself acquires `:${prevHolder}` on `writerSlot.page`, so check that `prevHolder` is still active on `prevOwner`.
						if (
							browser.hasLocks &&
							holderHadLock.get(prevHolder) === true &&
							prevOwner?.page.isAlive &&
							activeHolderIdsOf(prevOwner).has(prevHolder) &&
							browser.lockOwnerPage(`:${prevHolder}`) === prevOwner.page
						) {
							fail(
								"Rule 2 (claimed or overwrote row while lock held)",
								`page ${writerSlot.id} modified entry ${String(after.id)} while page ${prevOwner.id} still held lock of ${prevHolder}`,
							);
							return;
						}
						// On both Web Locks and plain HTTP, the only legal way another holder may change prevHolder's row is a Claim (End -> Take):
						// 1) prevHolder must already be marked "over" in localStorage (unless markOver hit localStorage quota);
						// 2) if prevHolder had a holder row in DB, Take must delete it in this same transaction;
						// 3) open -> returned (holderless), pending/confirmed -> transferred to writerHolder (or removed by copy).
						const markedOver = browser.local.has(overKeyFor(address, prevHolder)) || overMarkQuotaFailed.has(prevHolder);
						if (!markedOver) {
							fail(
								"Rule 2 (claim Take before End)",
								`page ${writerSlot.id} modified entry ${String(after.id)} of holder ${prevHolder} before marking it "over"`,
							);
							return;
						}
						if (prevHolderRows.has(prevHolder) && !deletedHolderRows.has(prevHolder)) {
							fail(
								"Rule 4 (non-holder overwrote row)",
								`page ${writerSlot.id} overwrote entry ${String(after.id)} held by ${prevHolder} without claiming and deleting its holder row`,
							);
							return;
						}
						// In one Take transaction, the claimer first applies the old holder's copy (which may advance
						// open->pending/returned or pending->confirmed/returned/removed) and then claims remaining rows
						// (open->returned holderless, pending/confirmed->transferred to writerHolder). Take never produces `open`.
						const validClaimShape =
							after.removed === true ||
							(after.state === "returned" && after.holder === undefined) ||
							((after.state === "pending" || after.state === "confirmed") && after.holder === writerHolder);
						if (!validClaimShape) {
							fail(
								"Rule 4 (non-holder overwrote row)",
								`page ${writerSlot.id} made non-claim transition ${String(before.state)}->${String(after.state)} on entry ${String(after.id)} held by ${prevHolder}`,
							);
							return;
						}
					}
				}

				if (writerHolder) holderHasWrittenOrCopied.add(writerHolder);
			}
			if (pendingBulkChecks.size > 0) {
				const checks = [...pendingBulkChecks];
				queueMicrotask(() => {
					for (const check of checks) check();
				});
			}
		};

		const ensureSlot = (pageId: PageId): PageSlot => {
			if (pageId === 3) everOpenedPage3 = true;
			const existing = slots.get(pageId);
			if (existing?.page.isAlive) return existing;
			const page = browser.page();
			const net = server.connectPage(page);
			const copyQuotaFailedAddresses = new Set<AddressId>();

			// Node's native EventTarget walks newly appended listeners if earlier listeners remove themselves during dispatchEvent,
			// violating WHATWG DOM §2.9 and causing an infinite loop when bfcacheReturn/visibilitychange replaces 2+ holders on one page.
			const fixEventTargetDispatch = (target: EventTarget): void => {
				const origAdd = target.addEventListener.bind(target);
				const origRemove = target.removeEventListener.bind(target);
				const origDispatch = target.dispatchEvent.bind(target);
				let dispatching = 0;
				const pendingAdds: [string, EventListenerOrEventListenerObject | null, boolean | AddEventListenerOptions | undefined][] = [];
				target.addEventListener = (type, listener, opts) => {
					if (dispatching > 0) {
						pendingAdds.push([type, listener, opts]);
						return;
					}
					origAdd(type, listener, opts);
				};
				target.removeEventListener = (type, listener, opts) => {
					if (dispatching > 0) {
						const idx = pendingAdds.findIndex(([t, l]) => t === type && l === listener);
						if (idx !== -1) {
							pendingAdds.splice(idx, 1);
							return;
						}
					}
					origRemove(type, listener, opts);
				};
				target.dispatchEvent = (event) => {
					dispatching++;
					try {
						return origDispatch(event);
					} finally {
						dispatching--;
						if (dispatching === 0 && pendingAdds.length > 0) {
							for (const [t, l, o] of pendingAdds.splice(0)) origAdd(t, l, o);
						}
					}
				};
			};
			fixEventTargetDispatch(page.window);
			fixEventTargetDispatch(page.document);

			// Instrument FakePage's localStorage.setItem (in test harness only) to observe real QuotaExceededError
			// and non-empty copy writes per holder without weakening any rule.
			const origSetItem = page.storage.setItem.bind(page.storage);
			page.storage.setItem = (k: string, v: string) => {
				try {
					origSetItem(k, v);
					const meta = mirrorKeyMeta(k);
					if (meta) {
						const slotRef = slots.get(pageId);
						if (slotRef && !holderToPage.has(meta.holderId)) {
							holderToPage.set(meta.holderId, slotRef);
							holderHadLock.set(meta.holderId, browser.hasLocks);
						}
						if (v !== "[]") holderHasWrittenOrCopied.add(meta.holderId);
					}
				} catch (error) {
					if (isQuotaError(error)) {
						const meta = mirrorKeyMeta(k);
						if (meta && v !== "[]") {
							anyCopyQuotaFailed = true;
							const addrId = addressIdOf(meta.address);
							if (addrId) copyQuotaFailedAddresses.add(addrId);
						}
						const over = overKeyMeta(k);
						if (over) overMarkQuotaFailed.add(over.holderId);
					}
					throw error;
				}
			};

			const local = page.run(() => createIndexedDbLocalStore(SCOPE));
			const client = page.run(() => createDocumentsClient({ remote: net.remote, local, reconnectMs: () => 50 }));
			const slot: PageSlot = {
				id: pageId,
				page,
				net,
				local,
				client,
				sessions: new Map(),
				slideTexts: new Map(),
				rowPages: new Map(),
				closingHolders: new Set(),
				copyQuotaFailedAddresses,
				pendingDiscards: new Set(),
			};
			// Mirror controller.ts: on pagehide/visibilitychange:hidden, flush open cell without closing it.
			page.run(() => {
				const flushOpen = () => {
					if (!slot.openCell || !slot.activeCell) return;
					const { rowId, columnId, column, word, before } = slot.activeCell;
					slot.openCell.flush({ rowId, columnId, column, text: word, reason: "The page closed first", before });
				};
				addEventListener("pagehide", flushOpen);
				document.addEventListener("visibilitychange", () => {
					if (document.visibilityState === "hidden") flushOpen();
				});
			});
			slots.set(pageId, slot);
			return slot;
		};

		const isIdbFaultActive = (): boolean =>
			browser.isFull ||
			browser.isSilent ||
			browser.isSlow ||
			browser.idbQuota < Number.POSITIVE_INFINITY ||
			browser.largest < Number.POSITIVE_INFINITY ||
			browser.hasBlockedTx;

		const recordStandingCopyHoldersIfFull = (rec: WordRecord): void => {
			if (!browser.isFull && browser.idbQuota === Number.POSITIVE_INFINITY) return;
			const addr = docAddress(server.docId(rec.address));
			for (const [k, v] of browser.local) {
				const meta = mirrorKeyMeta(k);
				if (!meta || meta.address !== addr) continue;
				if (!browser.local.has(overKeyFor(meta.address, meta.holderId))) continue;
				if (decodeMirrorOps(v).some((op) => op.op === "put" && extractTextFromEntry(op.entry).includes(rec.word))) {
					rec.fullDiskStandingCopyHolders.add(`${meta.address}\0${meta.holderId}`);
					if (rec.discarded) rec.discardIdbFaultedAt = browser.now;
				}
			}
			for (const row of browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]) {
				if (row.v !== 1 || row.removed === true || row.kind === "holder" || row.address !== addr) continue;
				if (typeof row.holder !== "string" || !browser.local.has(overKeyFor(addr, row.holder))) continue;
				if (extractTextFromEntry(row).includes(rec.word)) {
					rec.fullDiskStandingCopyHolders.add(`${addr}\0${row.holder}`);
					if (rec.discarded) rec.discardIdbFaultedAt = browser.now;
				}
			}
		};

		const markStandingCopyReappearIfStillPresent = (rec: WordRecord, idbIsOrWasFull: boolean): void => {
			if (!idbIsOrWasFull || rec.fullDiskStandingCopyHolders.size === 0) return;
			const liveDbRows = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).filter(
				(r) => r.v === 1 && r.removed !== true && r.kind !== "holder",
			);
			for (const token of rec.fullDiskStandingCopyHolders) {
				const sep = token.indexOf("\0");
				const addr = token.slice(0, sep);
				const oldHolderId = token.slice(sep + 1);
				if (!browser.local.has(overKeyFor(addr, oldHolderId))) continue;
				const raw = browser.local.get(copyKeyFor(addr, oldHolderId));
				const inCopy = Boolean(
					raw && decodeMirrorOps(raw).some((op) => op.op === "put" && extractTextFromEntry(op.entry).includes(rec.word)),
				);
				const inDbRow = liveDbRows.some(
					(r) => r.address === addr && r.holder === oldHolderId && extractTextFromEntry(r).includes(rec.word),
				);
				if (inCopy || inDbRow) {
					rec.allowedFullDiskStandingCopyReappear = true;
					return;
				}
			}
		};

		const closeDocOnSlot = async (slot: PageSlot, address: AddressId): Promise<void> => {
			const session = slot.sessions.get(address);
			if (!session) return;
			slot.copyQuotaFailedAddresses.delete(address);
			const idbFullAtDocClose = browser.isFull || browser.idbQuota < Number.POSITIVE_INFINITY || browser.largest < Number.POSITIVE_INFINITY;
			const serverTextsBefore = server.allServerTexts().map((t) => t.text);
			const dbRowsBefore = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).filter(
				(r) => r.v === 1 && r.removed !== true && r.kind !== "holder",
			);
			const unstoredAtDocClose = [...words.values()].filter(
				(rec) =>
					rec.address === address &&
					rec.createdOnPage === slot.id &&
					countWordOccurrences(serverTextsBefore, rec.word) === 0 &&
					!dbRowsBefore.some((r) => extractTextFromEntry(r).includes(rec.word)),
			);
			if (address === "table") {
				for (const rt of slot.rowPages.values()) {
					try {
						slot.page.run(() => rt.close());
					} catch {
						// Ignore row-page close errors.
					}
				}
				slot.rowPages.clear();
				if (slot.openCell && slot.activeCell) {
					const active = slot.activeCell;
					const rec = words.get(active.word);
					if (rec) {
						rec.openIn = undefined;
						// Rule 2: "A field keeps its words on the screen; what you save from there is a new entry."
						// If the holder ended while this field stayed open and another window discarded the older claimed draft,
						// explicitly committing the words still on screen is a brand-new user save, not resurrection of the old entry.
						if (active.openedHolderId && session.holder?.get().id !== active.openedHolderId) {
							rec.discarded = false;
							rec.thrownAway = false;
							rec.allowedStaleReturnedTwin = true;
						}
					}
					if (active.priorWord && active.word !== active.priorWord) {
						const priorRec = words.get(active.priorWord);
						if (priorRec) priorRec.replacedInOpenCell = true;
					}
					slot.page.run(() => {
						slot.openCell!.leave(draftFrom(active, "The document was closed"));
						slot.openCell!.dispose();
					});
					// On plain HTTP, the holder may only discover its place was claimed during leave()'s write.
					if (rec && active.openedHolderId && session.holder?.get().id !== active.openedHolderId) {
						rec.discarded = false;
						rec.thrownAway = false;
						rec.allowedStaleReturnedTwin = true;
					}
				} else {
					slot.page.run(() => slot.openCell?.dispose());
				}
				slot.activeCell = undefined;
				slot.openCell = undefined;
				slot.query = undefined;
			} else if (address === "slides") {
				slot.slideTexts.clear();
				slot.undoManager = undefined;
			}
			const closingHolder = session.holder?.get();
			if (closingHolder && closingHolder.ended.get() === undefined) {
				slot.closingHolders.add(closingHolder);
				closingHolder.ended.subscribe(() => {
					if (closingHolder.ended.get() !== undefined) slot.closingHolders.delete(closingHolder);
				});
			}
			slot.sessions.delete(address);
			slot.page.run(() => session.close());
			await browser.settle();

			// Contract ("Known and left"):
			// "Also known: if an entry is taken in memory on a full device and discarded or settled before the database has space again, and the page closes or crashes while the database is still full, the old holder's copy or database row still stands and the entry can show up again on the next opening."
			if (idbFullAtDocClose) {
				for (const rec of words.values()) {
					if (rec.address !== address) continue;
					if (rec.discardedOnPage === slot.id || rec.reachedServer) {
						markStandingCopyReappearIfStillPresent(rec, true);
					}
				}
			}

			// Contract ("What may be lost"):
			// "or when a document closes while both the database and localStorage are full."
			if (idbFullAtDocClose && slot.copyQuotaFailedAddresses.has(address) && unstoredAtDocClose.length > 0) {
				const serverTextsAfter = server.allServerTexts().map((t) => t.text);
				const dbRowsAfter = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).filter(
					(r) => r.v === 1 && r.removed !== true && r.kind !== "holder",
				);
				const mirrorHasWordAfter = (word: string): boolean => {
					for (const [k, v] of browser.local) {
						if (!k.startsWith(MIRROR_PREFIX)) continue;
						for (const op of decodeMirrorOps(v)) {
							if (op.op === "put" && extractTextFromEntry(op.entry).includes(word)) return true;
						}
					}
					return false;
				};
				const lostYjsSeq = new Map<string, number>();
				const yjsKeyOf = (rec: WordRecord): string | undefined =>
					rec.kind === "text" || (rec.kind === "comment" && rec.address === "slides")
						? "slides"
						: rec.kind === "row-page" && rec.rowId
							? `row:${rec.rowId}`
							: undefined;
				for (const rec of unstoredAtDocClose) {
					if (
						countWordOccurrences(serverTextsAfter, rec.word) === 0 &&
						!dbRowsAfter.some((r) => extractTextFromEntry(r).includes(rec.word)) &&
						!mirrorHasWordAfter(rec.word)
					) {
						rec.allowedFullDualStoreDocClose = true;
						const key = yjsKeyOf(rec);
						if (key) {
							const prev = lostYjsSeq.get(key);
							if (prev === undefined || rec.createdSeq < prev) lostYjsSeq.set(key, rec.createdSeq);
						}
					}
				}
				if (lostYjsSeq.size > 0) {
					for (const rec of words.values()) {
						if (rec.createdOnPage !== slot.id) continue;
						if (rec.kind !== "text" && rec.kind !== "row-page") continue;
						const key = yjsKeyOf(rec);
						const lostAt = key ? lostYjsSeq.get(key) : undefined;
						if (lostAt !== undefined && rec.createdSeq > lostAt) {
							rec.allowedRunningTextOnLostChange = true;
						}
					}
				}
			}
		};

		const openAddress = async (pageId: PageId, address: AddressId): Promise<PageSlot> => {
			const slot = ensureSlot(pageId);
			if (slot.page.isFrozen) return slot;
			if (!slot.sessions.has(address)) {
				const docId = server.docId(address);
				const session = slot.page.run(() => slot.client.open(docId));
				slot.sessions.set(address, session);
				trackSessionHolder(slot, session);
				let holderReady = false;
				const seenDuringOpen = new Set<string>();
				let stopSeenEntries: (() => void) | undefined;
				const watchSeenHolder = (h: Holder | undefined) => {
					stopSeenEntries?.();
					stopSeenEntries = undefined;
					if (!h) return;
					const record = () => {
						for (const e of h.entries.get()) seenDuringOpen.add(e.id);
					};
					record();
					stopSeenEntries = h.entries.subscribe(record);
				};
				watchSeenHolder(session.holder?.get());
				const stopSeenStore = session.holder?.subscribe(() => watchSeenHolder(session.holder?.get()));
				void session.holder?.get().ready.then(() => {
					holderReady = true;
				});
				if (address === "slides") {
					slot.undoManager = new Y.UndoManager([contentOf(session.doc)], { trackedOrigins: new Set([session.localOrigin]) });
				}
				await browser.advance(20);
				if (address === "table" && slot.page.isAlive && session.table && session.connection.get().state !== "rejected") {
					slot.page.run(() => {
						slot.query = session.table!.openQuery({ viewId: "viw_all" });
						slot.query.setWindow(0, 20);
						slot.openCell = new OpenCell(session.holder!);
					});
					await browser.advance(20);
				}
				if (address === "slides" && slot.page.isAlive) {
					cacheSlideTexts(slot, session);
				}
				await browser.settle();
				stopSeenEntries?.();
				stopSeenStore?.();
				if (checkContractRules && slot.page.isAlive && holderReady && !browser.isSilent && !browser.isSlow) {
					checkWaitingNotHiddenOnLoad(slot, address, seenDuringOpen);
				}
			}
			return slot;
		};

		const cacheSlideTexts = (slot: PageSlot, session: DocumentSession): void => {
			const content = contentOf(session.doc);
			const slidesMap = content.get("slides") as Y.Map<unknown> | undefined;
			if (!slidesMap) return;
			server.slideIds.forEach((sid, idx) => {
				if (slot.slideTexts.has(idx) || !slidesMap.has(sid)) return;
				const slide = findSlide(content, sid);
				const firstEl = [...elsOf(slide).values()][0];
				const yText = firstEl?.get("text") as Y.Text | undefined;
				if (yText) slot.slideTexts.set(idx, yText);
			});
		};

		const checkWaitingNotHiddenOnLoad = (slot: PageSlot, address: AddressId, seenDuringOpen: ReadonlySet<string>): void => {
			const addr = docAddress(server.docId(address));
			const session = slot.sessions.get(address);
			const holder = session?.holder?.get();
			if (!holder) return;
			const visibleIds = new Set([...seenDuringOpen, ...holder.entries.get().map((e) => e.id)]);

			const expected = new Map<
				string,
				{ rev: number; live: boolean; state?: string; holder?: string; copyHolder?: string; text?: string }
			>();
			for (const raw of browser.rawEntries(OUTBOX_DB) as (Record<string, unknown> & {
				address?: string;
				id?: string;
				rev?: number;
				kind?: string;
			})[]) {
				if (raw.address !== addr || typeof raw.id !== "string" || raw.v !== 1 || raw.kind === "holder") continue;
				expected.set(raw.id, {
					rev: Number(raw.rev ?? 0),
					live: raw.removed !== true,
					state: typeof raw.state === "string" ? raw.state : undefined,
					holder: typeof raw.holder === "string" ? raw.holder : undefined,
					text: extractTextFromEntry(raw as Partial<Entry>),
				});
			}
			for (const [k, v] of browser.local) {
				const meta = mirrorKeyMeta(k);
				if (!meta || meta.address !== addr) continue;
				for (const op of decodeMirrorOps(v)) {
					const id = op.op === "put" ? op.entry.id : op.id;
					const rev = op.op === "put" ? op.entry.rev : op.rev;
					const prev = expected.get(id);
					if (!prev || rev > prev.rev) {
						expected.set(id, {
							rev,
							live: op.op === "put",
							state: op.op === "put" ? op.entry.state : undefined,
							holder: op.op === "put" ? op.entry.holder : undefined,
							copyHolder: meta.holderId,
							text: op.op === "put" ? extractTextFromEntry(op.entry) : undefined,
						});
					}
				}
			}

			for (const [id, info] of expected) {
				if (!info.live || info.state === "confirmed") continue;
				const lockHolder = info.holder ?? info.copyHolder;
				if (lockHolder && lockHolder !== holder.id) {
					const lockPage = browser.lockOwnerPage(`:${lockHolder}`);
					if (lockPage && lockPage !== slot.page) continue;
					// Contract ("Known and left"):
					// "Also known: without Web Locks (plain http), if both the database and localStorage are full at the same time,
					// a window cannot mark an older holder over in either store and leaves its entries until one store has space."
					if (
						!browser.hasLocks &&
						(browser.isFull || browser.idbQuota < Number.POSITIVE_INFINITY) &&
						overMarkQuotaFailed.has(lockHolder) &&
						browser.local.has(copyKeyFor(addr, lockHolder)) &&
						!browser.local.has(overKeyFor(addr, lockHolder))
					) {
						continue;
					}
					if (
						info.copyHolder &&
						(lockPage === slot.page || !browser.hasLocks) &&
						(browser.isFull || browser.idbQuota < Number.POSITIVE_INFINITY)
					) {
						continue;
					}
				}
				if ((browser.isFull || browser.idbQuota < Number.POSITIVE_INFINITY) && info.text) {
					const entryWords = [...info.text.matchAll(WORD_RE)].map((m) => m[0]);
					if (entryWords.length > 0 && entryWords.every((w) => words.get(w)?.reachedServer || server.acceptedWords.has(w))) {
						continue;
					}
				}
				if (!visibleIds.has(id)) {
					fail("Rule 5 (full storage hid waiting entries)", `page ${slot.id} opened ${address} and missed waiting entry ${id}`);
					return;
				}
			}
		};

		const closeSlot = (pageId: PageId, hardCrash: boolean, idbWasFullBeforeRest = false): void => {
			const slot = slots.get(pageId);
			if (!slot?.page.isAlive) return;

			const inIdbFaultRetryWindow = (faultedAt: number | undefined): boolean =>
				faultedAt !== undefined && browser.now - faultedAt <= IDB_RETRY_MS;

			// Contract ("Known and left"):
			// "Also known: if an entry is taken in memory on a full device and discarded or settled before the database has space again, and the page closes or crashes while the database is still full, the old holder's copy or database row still stands and the entry can show up again on the next opening."
			const idbStillFullAtClose = browser.isFull || browser.idbQuota < Number.POSITIVE_INFINITY || idbWasFullBeforeRest;
			for (const rec of words.values()) {
				if (rec.fullDiskStandingCopyHolders.size === 0) continue;
				if (rec.discardedOnPage === pageId) {
					if (idbStillFullAtClose || inIdbFaultRetryWindow(rec.discardIdbFaultedAt)) {
						markStandingCopyReappearIfStillPresent(rec, true);
					}
				} else if (rec.reachedServer) {
					if (idbStillFullAtClose || inIdbFaultRetryWindow(rec.idbFaultedAt)) {
						markStandingCopyReappearIfStillPresent(rec, true);
					}
				}
			}

			const wasVisible = slot.page.document.visibilityState === "visible" && !slot.page.isFrozen;
			const serverTexts = server.allServerTexts().map((t) => t.text);
			const dbRows = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).filter(
				(r) => r.v === 1 && r.removed !== true && r.kind !== "holder",
			);
			const mirrorHasWord = (word: string): boolean => {
				for (const [k, v] of browser.local) {
					if (!k.startsWith(MIRROR_PREFIX)) continue;
					for (const op of decodeMirrorOps(v)) {
						if (op.op === "put" && extractTextFromEntry(op.entry).includes(word)) return true;
					}
				}
				return false;
			};
			const mirrorRemovesWord = (word: string): boolean => {
				const matchingDbRows = dbRows.filter((r) => extractTextFromEntry(r).includes(word));
				if (matchingDbRows.length === 0) return false;
				for (const [k, v] of browser.local) {
					if (!k.startsWith(MIRROR_PREFIX)) continue;
					for (const op of decodeMirrorOps(v)) {
						if (op.op === "remove" && matchingDbRows.some((r) => r.id === op.id && op.rev > r.rev)) return true;
					}
				}
				return false;
			};
			const dbHasWord = (word: string): boolean => dbRows.some((r) => extractTextFromEntry(r).includes(word));
			const dbHasSentWord = (word: string): boolean => {
				for (const raw of browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]) {
					if (raw.v !== 1 || raw.kind === "holder") continue;
					if (!extractTextFromEntry(raw).includes(word)) continue;
					if (raw.removed === true || raw.state === "pending" || raw.state === "confirmed") return true;
				}
				return false;
			};
			const serverHasWord = (word: string): boolean => countWordOccurrences(serverTexts, word) > 0;
			const deviceCannotStoreNow = isIdbFaultActive();

			// Contract ("Known and left"):
			// "Also known: if a page freezes while localStorage is full, an in-flight database write finishes silently before the page wakes, its lock is lost and claimed elsewhere, and the page then closes without waking while localStorage has space again, it cannot know the write finished and may copy the same words again as a second entry."
			if (!hardCrash && slot.page.isFrozen) {
				const liveDbHolders = dbHolderRows();
				for (const addr of ["table", "slides"] as const) {
					if (!slot.copyQuotaFailedAddresses.has(addr)) continue;
					const h = slot.sessions.get(addr)?.holder?.get();
					if (!h) continue;
					const claimedElsewhere = h.placeGone || !isHolderPlaceAlive(h.address, h.id, liveDbHolders);
					if (!claimedElsewhere) continue;
					for (const rec of words.values()) {
						if (rec.createdOnPage === pageId && rec.address === addr && dbHasWord(rec.word)) {
							rec.allowedFrozenSilentCommitDuplicate = true;
						}
					}
				}
			}

			// If a reopened "Correct it" field was overwritten with a newer word and the page closes/crashes without cancelling,
			// the prior word was intentionally replaced by the newer typed word.
			if (slot.activeCell?.priorWord && slot.activeCell.word !== slot.activeCell.priorWord) {
				const priorRec = words.get(slot.activeCell.priorWord);
				if (priorRec) priorRec.replacedInOpenCell = true;
			}

			// Track earliest lost running-text sequence per Yjs doc on this page so Sentence C applies strictly to later edits on the same doc.
			const lostYjsSeq = new Map<string, number>();
			const yjsDocKey = (rec: WordRecord): string | undefined =>
				rec.kind === "text" || (rec.kind === "comment" && rec.address === "slides")
					? "slides"
					: rec.kind === "row-page" && rec.rowId
						? `row:${rec.rowId}`
						: undefined;
			const markLostYjs = (rec: WordRecord): void => {
				const key = yjsDocKey(rec);
				if (!key) return;
				const prev = lostYjsSeq.get(key);
				if (prev === undefined || rec.createdSeq < prev) lostYjsSeq.set(key, rec.createdSeq);
			};

			if (hardCrash) {
				// Contract ("What may be lost"):
				// "what the device has not stored yet when a visible page crashes; while the device stores, that is at most the last 200 ms."
				// A hidden or frozen page that crashes is NO exception here: its copy must already be in localStorage.
				if (slot.activeCell) {
					const rec = words.get(slot.activeCell.word);
					if (rec?.openIn && rec.openIn.page === pageId) {
						if (wasVisible && browser.now - rec.openIn.lastTypedAt <= 200 && !dbHasWord(rec.word) && !mirrorHasWord(rec.word)) {
							rec.allowedVisibleCrashUnstored = true;
						}
						rec.openIn = undefined;
					}
				}

				for (const rec of words.values()) {
					// Contract ("Known and left"):
					// "Also known: an entry that the server already has can be listed as returned, when the page crashed before the device had stored that it was sent."
					if (rec.createdOnPage === pageId && !dbHasSentWord(rec.word)) {
						rec.allowedCrashBeforeSentStored = true;
					}

					// Contract ("What may be lost"):
					// "what the device has not stored yet when a visible page crashes; while the device stores, that is at most the last 200 ms."
					// Anchored strictly to real injected FakeBrowser IDB faults (and the <= 1,000 ms Outbox retry backoff after such a fault clears),
					// never trusting product flags like outbox.persisted.
					if (wasVisible && (deviceCannotStoreNow || inIdbFaultRetryWindow(rec.discardIdbFaultedAt))) {
						if (rec.discarded && rec.discardedOnPage === pageId && dbHasWord(rec.word) && !mirrorRemovesWord(rec.word)) {
							// The discard itself had not been stored on the device when the visible page crashed.
							rec.discarded = false;
							rec.thrownAway = rec.undone;
						}
					}
					if (wasVisible && (deviceCannotStoreNow || inIdbFaultRetryWindow(rec.idbFaultedAt))) {
						if (rec.createdOnPage === pageId && !serverHasWord(rec.word) && !dbHasWord(rec.word) && !mirrorHasWord(rec.word)) {
							rec.allowedVisibleCrashUnstored = true;
							markLostYjs(rec);
						}
					} else if (!wasVisible && slot.copyQuotaFailedAddresses.has(rec.address)) {
						// Contract ("What may be lost"):
						// "The same when a page ends while localStorage is full."
						// Page hid/froze while localStorage actually threw QuotaExceededError and the word was not stored in IDB yet.
						if (rec.createdOnPage === pageId && !serverHasWord(rec.word) && !dbHasWord(rec.word) && !mirrorHasWord(rec.word)) {
							rec.allowedFullLocalStorageEnd = true;
							markLostYjs(rec);
						}
						if (rec.discarded && rec.discardedOnPage === pageId && dbHasWord(rec.word) && !mirrorRemovesWord(rec.word)) {
							rec.discarded = false;
							rec.thrownAway = rec.undone;
						}
					}
				}

				for (const pending of slot.pendingDiscards) {
					for (const rec of pending.words) {
						if (
							rec.discarded &&
							rec.discardedOnPage === pageId &&
							(dbHasWord(rec.word) || mirrorHasWord(rec.word)) &&
							!mirrorRemovesWord(rec.word)
						) {
							rec.discarded = false;
							rec.thrownAway = rec.undone;
						}
					}
				}
				slot.pendingDiscards.clear();

				// Contract ("What may be lost"):
				// "In running text, what was written later on top of a lost change is lost with it."
				if (lostYjsSeq.size > 0) {
					for (const rec of words.values()) {
						if (rec.createdOnPage !== pageId) continue;
						if (rec.kind !== "text" && rec.kind !== "row-page") continue;
						const key = yjsDocKey(rec);
						const lostAt = key ? lostYjsSeq.get(key) : undefined;
						if (lostAt !== undefined && rec.createdSeq > lostAt) {
							rec.allowedRunningTextOnLostChange = true;
						}
					}
				}

				slot.page.crash();
			} else {
				// Normal page end: clear stale copyQuotaFailed flags on a live (non-frozen) page so only an actual
				// QuotaExceededError during THIS page end counts (a frozen page already threw during freeze).
				if (!slot.page.isFrozen) slot.copyQuotaFailedAddresses.clear();
				const unstoredAtClose = [...words.values()].filter(
					(rec) => rec.createdOnPage === pageId && !serverHasWord(rec.word) && !dbHasWord(rec.word),
				);
				const unstoredDiscardsAtClose = [...words.values()].filter(
					(rec) => rec.discarded && rec.discardedOnPage === pageId && dbHasWord(rec.word),
				);
				const placeGoneByAddr = new Map<AddressId, boolean>();
				for (const addr of ["table", "slides"] as const) {
					const h = slot.sessions.get(addr)?.holder?.get();
					if (h) placeGoneByAddr.set(addr, h.placeGone);
				}

				slot.page.end();

				for (const rec of words.values()) {
					if (rec.discarded && rec.discardedOnPage === pageId && mirrorRemovesWord(rec.word)) {
						rec.discardedOnPage = undefined;
					}
				}

				// Contract ("What may be lost"):
				// "The same when a page ends while localStorage is full."
				// Counts ONLY when localStorage actually threw QuotaExceededError on this address's copy during page end AND the word was not stored yet.
				for (const rec of unstoredAtClose) {
					if (
						slot.copyQuotaFailedAddresses.has(rec.address) &&
						!mirrorHasWord(rec.word) &&
						!dbHasWord(rec.word) &&
						!serverHasWord(rec.word)
					) {
						rec.allowedFullLocalStorageEnd = true;
						markLostYjs(rec);
					}
				}
				for (const rec of unstoredDiscardsAtClose) {
					if (
						(slot.copyQuotaFailedAddresses.has(rec.address) || placeGoneByAddr.get(rec.address)) &&
						dbHasWord(rec.word) &&
						!mirrorRemovesWord(rec.word)
					) {
						rec.discarded = false;
						rec.thrownAway = rec.undone;
					}
				}
				for (const pending of slot.pendingDiscards) {
					for (const rec of pending.words) {
						if (
							rec.discarded &&
							rec.discardedOnPage === pageId &&
							(dbHasWord(rec.word) || mirrorHasWord(rec.word)) &&
							!mirrorRemovesWord(rec.word)
						) {
							rec.discarded = false;
							rec.thrownAway = rec.undone;
						}
					}
				}
				slot.pendingDiscards.clear();
				// Contract ("What may be lost"):
				// "In running text, what was written later on top of a lost change is lost with it."
				if (lostYjsSeq.size > 0) {
					for (const rec of words.values()) {
						if (rec.createdOnPage !== pageId) continue;
						if (rec.kind !== "text" && rec.kind !== "row-page") continue;
						const key = yjsDocKey(rec);
						const lostAt = key ? lostYjsSeq.get(key) : undefined;
						if (lostAt !== undefined && rec.createdSeq > lostAt) {
							rec.allowedRunningTextOnLostChange = true;
						}
					}
				}
			}

			// Close network connections silently (do not trigger normal close on a crashed page).
			slot.net.setOnline(false);
			slots.delete(pageId);
		};

		const draftFrom = (edit: ActiveCellEdit, reason = "It was not saved"): NewCellDraft => ({
			rowId: edit.rowId,
			columnId: edit.columnId,
			column: edit.column,
			text: edit.word,
			reason,
			...(edit.before !== undefined && { before: edit.before }),
		});

		/**
		 * Model oracle (checked after every action):
		 * 1. Word conservation & at-most-once on server / in DB / listed on every living page.
		 * 2. Rule 2 (one holder): every open/pending/confirmed entry names its holder, returned has none,
		 *    and no two active holders with live places hold the same entry.
		 * 3. Rule 4: discarded/cancelled word that never reached the server never resurrects.
		 * 4. Rule 7: outbox.errors stays empty on every living page when no corrupt row was injected.
		 */
		const checkInvariants = (): void => {
			if (firstViolation) return;
			for (const check of [...pendingBulkChecks]) check();

			const serverTexts = server.allServerTexts().map((t) => t.text);
			const dbRows = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).filter(
				(r) => r.v === 1 && r.removed !== true && r.kind !== "holder",
			);
			const liveDbHolders = dbHolderRows();

			// Rule 2 (one holder) on DB rows
			if (checkContractRules) {
				for (const row of dbRows) {
					if (row.state === "returned") {
						if (row.holder !== undefined) {
							fail("Rule 2 (one holder)", `returned DB entry ${row.id} still names holder ${row.holder}`);
							return;
						}
					} else if (row.state === "open" || row.state === "pending" || row.state === "confirmed") {
						if (typeof row.holder !== "string" || !row.holder) {
							fail("Rule 2 (one holder)", `${row.state} DB entry ${row.id} has no holder`);
							return;
						}
					}
				}
			}

			const mirrorTexts: string[] = [];
			for (const [k, v] of browser.local) {
				if (!k.startsWith(MIRROR_PREFIX)) continue;
				for (const op of decodeMirrorOps(v)) {
					if (op.op === "put") mirrorTexts.push(extractTextFromEntry(op.entry));
				}
			}

			const livingMemoryTexts: string[] = [];
			const liveEntryOwner = new Map<string, { pageId: PageId; holderId: string }>();

			for (const slot of slots.values()) {
				if (!slot.page.isAlive) continue;

				// Rule 7: outbox.errors must stay empty where no corrupt row / bad transition was injected.
				if (checkContractRules) {
					const errs = slot.local.outbox.errors.get();
					if (errs.length > 0) {
						fail(
							"Rule 7 (outbox.errors not empty)",
							`page ${slot.id} has ${errs.length} outbox error(s): ${errs.map((e) => `${e.id}: ${e.reason}`).join("; ")}`,
						);
						return;
					}
				}

				for (const session of slot.sessions.values()) {
					const holder = session.holder?.get();
					if (!holder) continue;
					if (checkContractRules) {
						const hErrs = holder.errors.get();
						if (hErrs.length > 0) {
							fail(
								"Rule 7 (outbox.errors not empty)",
								`page ${slot.id} holder ${holder.id} has ${hErrs.length} error(s): ${hErrs.map((e) => `${e.id}: ${e.reason}`).join("; ")}`,
							);
							return;
						}
					}
					const holderAlivePlace = holder.ended.get() === undefined && isHolderPlaceAlive(holder.address, holder.id, liveDbHolders);
					for (const e of holder.entries.get()) {
						livingMemoryTexts.push(extractTextFromEntry(e));
						if (checkContractRules && holder.ended.get() === undefined) {
							if (e.state === "returned") {
								if (e.holder !== undefined) {
									fail("Rule 2 (one holder)", `page ${slot.id} returned entry ${e.id} names holder ${e.holder}`);
									return;
								}
							} else {
								if (e.holder !== holder.id) {
									fail(
										"Rule 2 (one holder)",
										`page ${slot.id} holder ${holder.id} holds ${e.state} entry ${e.id} naming holder ${String(e.holder)}`,
									);
									return;
								}
								if (holderAlivePlace) {
									const other = liveEntryOwner.get(e.id);
									if (other && other.holderId !== holder.id) {
										fail(
											"Rule 2 (one holder)",
											`entry ${e.id} is held simultaneously by two live holders: page ${other.pageId} (${other.holderId}) and page ${slot.id} (${holder.id})`,
										);
										return;
									}
									liveEntryOwner.set(e.id, { pageId: slot.id, holderId: holder.id });
								}
							}
						}
					}
				}
				for (const holder of [...slot.closingHolders]) {
					if (holder.ended.get() !== undefined) {
						slot.closingHolders.delete(holder);
						continue;
					}
					for (const e of holder.entries.get()) {
						livingMemoryTexts.push(extractTextFromEntry(e));
					}
				}
				if (slot.activeCell) livingMemoryTexts.push(slot.activeCell.word);
				const slideSession = slot.sessions.get("slides");
				if (slideSession) livingMemoryTexts.push(...collectYjsSlideTexts(slideSession.doc));
				for (const rt of slot.rowPages.values()) {
					livingMemoryTexts.push(rt.doc.getText("source").toString());
				}
				if (slot.query) {
					const rows = slot.query.rows.get();
					for (let i = 0; i < 20; i++) {
						const r = rows.at(i);
						if (!r) continue;
						for (const val of Object.values(r.cells)) {
							if (typeof val === "string") livingMemoryTexts.push(val);
						}
					}
				}
			}

			for (const rec of words.values()) {
				const serverCount = countWordOccurrences(serverTexts, rec.word);
				const wasOnServer = rec.reachedServer;
				if (serverCount > 0 || server.acceptedWords.has(rec.word)) {
					rec.reachedServer = true;
					if (!wasOnServer) recordStandingCopyHoldersIfFull(rec);
				}
				if (serverCount > 1) {
					fail("Word conservation (duplicate on server)", `word ${rec.word} appeared ${serverCount} times on the server`);
					return;
				}

				if (rec.discarded && !wasOnServer && !rec.inFlightBeforeDiscard && !rec.allowedFullDiskStandingCopyReappear && serverCount > 0) {
					fail("Rule 4 (discarded word resurrected)", `discarded word ${rec.word} appeared on the server`);
					return;
				}

				const matchingLiveDb = dbRows.filter((r) => !r.theirs && extractTextFromEntry(r).includes(rec.word));
				const dbEntryHits = matchingLiveDb.length;
				const allowedRule2Twin =
					(rec.allowedStaleReturnedTwin || rec.allowedFrozenSilentCommitDuplicate) &&
					dbEntryHits <= 2 &&
					matchingLiveDb.some((r) => r.state === "returned" || r.state === "open");
				if (dbEntryHits > 1 && !allowedRule2Twin) {
					fail("Rule 1 (one place)", `word ${rec.word} appears in ${dbEntryHits} live database entries`);
					return;
				}

				const inDb = dbRows.some((r) => extractTextFromEntry(r).includes(rec.word));
				const inMirror = mirrorTexts.some((t) => t.includes(rec.word));
				const inMemory = livingMemoryTexts.some((t) => t.includes(rec.word));
				const onServer = serverCount > 0;

				// Cell/paste values that reached the server may later be overwritten by another cell edit or deleted by an agent.
				const supersededOnServer =
					rec.reachedServer && (rec.kind === "cell" || rec.kind === "paste" || rec.kind === "open-cell" || rec.deletedByOtherAfterServer);
				const kept = onServer || inDb || inMirror || inMemory;
				const allowedKnownLoss =
					rec.allowedVisibleCrashUnstored ||
					rec.allowedFullLocalStorageEnd ||
					rec.allowedFullDualStoreDocClose ||
					rec.allowedRunningTextOnLostChange;
				const accounted = kept || rec.thrownAway || rec.replacedInOpenCell || allowedKnownLoss || supersededOnServer;
				if (!accounted) {
					fail("Word conservation (word lost)", `word ${rec.word} (${rec.kind} on ${rec.address}) was lost`);
					return;
				}

				// Listed at most once on every living page (each returned entry ID strictly <= 1; word count <= 2 only under Rule 2 twin).
				for (const slot of slots.values()) {
					if (!slot.page.isAlive || slot.page.isFrozen) continue;
					const listed: string[] = [];
					const seenEntryIds = new Set<string>();
					const trackListedId = (entryId: string): boolean => {
						if (seenEntryIds.has(entryId)) {
							fail("Word conservation (listed twice)", `entry ${entryId} is listed more than once on page ${slot.id}`);
							return false;
						}
						seenEntryIds.add(entryId);
						return true;
					};
					const tableSession = slot.sessions.get("table");
					if (tableSession) {
						const drafts = cellDraftsOf(tableSession.holder, TABLE_SCHEMA);
						const draftIds = new Set(drafts.map((d) => d.id));
						for (const d of drafts) {
							if (!trackListedId(`table:${d.id}`)) return;
							listed.push(d.text);
						}
						for (const e of tableSession.table?.refusedEdits?.get() ?? []) {
							if (draftIds.has(e.changeId)) continue;
							if (!trackListedId(`table:${e.changeId}`)) return;
							listed.push(
								JSON.stringify(e, (k, v) => (k === "before" || k === "expected" || k === "current" || k === "title" ? undefined : v)),
							);
						}
						for (const c of tableSession.refusedComments?.get() ?? []) {
							if (!trackListedId(`table:${c.id}`)) return;
							listed.push(c.text);
						}
						for (const l of tableSession.lostTexts?.get() ?? []) {
							if (!trackListedId(`table:${l.id}`)) return;
							listed.push(l.text);
						}
					}
					const slideSession = slot.sessions.get("slides");
					if (slideSession) {
						for (const c of slideSession.refusedComments?.get() ?? []) {
							if (!trackListedId(`slides:${c.id}`)) return;
							listed.push(c.text);
						}
						for (const l of slideSession.lostTexts?.get() ?? []) {
							if (!trackListedId(`slides:${l.id}`)) return;
							listed.push(l.text);
						}
					}
					const listedCount = countWordOccurrences(listed, rec.word);
					const maxListed = rec.allowedStaleReturnedTwin || rec.allowedFrozenSilentCommitDuplicate ? 2 : 1;
					if (listedCount > maxListed) {
						fail("Word conservation (listed twice)", `word ${rec.word} is listed ${listedCount} times on page ${slot.id}`);
						return;
					}
				}
			}
		};

		const makeWordRecord = (
			word: string,
			address: AddressId,
			kind: WordRecord["kind"],
			createdOnPage: PageId,
			extra: Partial<Pick<WordRecord, "rowId" | "slideId" | "openIn">> = {},
		): WordRecord => ({
			word,
			address,
			kind,
			createdOnPage,
			createdSeq: ++wordCreateSeq,
			...extra,
			thrownAway: false,
			undone: false,
			discarded: false,
			inFlightBeforeDiscard: false,
			replacedInOpenCell: false,
			reachedServer: false,
			deletedByOtherAfterServer: false,
			allowedStaleReturnedTwin: false,
			allowedVisibleCrashUnstored: false,
			allowedFullLocalStorageEnd: false,
			allowedFullDualStoreDocClose: false,
			allowedRunningTextOnLostChange: false,
			allowedCrashBeforeSentStored: false,
			allowedEarlierAcceptedAfterLaterRefused: false,
			fullDiskStandingCopyHolders: new Set(),
			allowedFullDiskStandingCopyReappear: false,
			allowedFrozenSilentCommitDuplicate: false,
			...(isIdbFaultActive() && { idbFaultedAt: browser.now }),
		});

		const runAction = async (action: Action): Promise<void> => {
			switch (action.do) {
				case "open": {
					await openAddress(action.page, action.address);
					return;
				}
				case "closeDoc": {
					const slot = slots.get(action.page);
					if (slot?.page.isAlive && !slot.page.isFrozen) {
						await closeDocOnSlot(slot, action.address);
					}
					return;
				}
				case "discardLocal": {
					const slot = slots.get(action.page);
					if (!slot?.page.isAlive || slot.page.isFrozen) return;
					const serverTexts = server.allServerTexts().map((t) => t.text);
					const addr = docAddress(server.docId(action.address));
					const dbRows = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).filter(
						(r) => r.v === 1 && r.removed !== true && r.kind !== "holder" && r.address === addr,
					);
					const mirrorTexts: string[] = [];
					for (const [k, v] of browser.local) {
						const m = mirrorKeyMeta(k);
						if (!m || m.address !== addr) continue;
						for (const op of decodeMirrorOps(v)) {
							if (op.op === "put") mirrorTexts.push(extractTextFromEntry(op.entry));
						}
					}
					const slotMemTexts: string[] = [];
					const sess = slot.sessions.get(action.address);
					if (sess) {
						for (const e of sess.holder?.get().entries.get() ?? []) slotMemTexts.push(extractTextFromEntry(e));
						if (action.address === "slides") slotMemTexts.push(...collectYjsSlideTexts(sess.doc));
						if (action.address === "table") {
							if (slot.activeCell) slotMemTexts.push(slot.activeCell.word);
							for (const rt of slot.rowPages.values()) slotMemTexts.push(rt.doc.getText("source").toString());
						}
					}
					for (const holder of slot.closingHolders) {
						if (holder.ended.get() !== undefined || holder.address !== addr) continue;
						for (const e of holder.entries.get()) slotMemTexts.push(extractTextFromEntry(e));
					}
					const bulkCandidates: { rec: WordRecord; wasOnDevice: boolean }[] = [];
					const markedByBulk: WordRecord[] = [];
					for (const rec of words.values()) {
						if (rec.address !== action.address) continue;
						if (rec.reachedServer || countWordOccurrences(serverTexts, rec.word) > 0) continue;
						const inDb = dbRows.some((r) => extractTextFromEntry(r).includes(rec.word));
						const inMir = mirrorTexts.some((t) => t.includes(rec.word));
						const inSlotMem = slotMemTexts.some((t) => t.includes(rec.word));
						if (!inDb && !inMir && !inSlotMem) continue;
						if (server.isWordInFlightFromOtherPage(rec.word, slot.page)) {
							rec.inFlightBeforeDiscard = true;
						}
						bulkCandidates.push({ rec, wasOnDevice: inDb || inMir });
						// Only words living solely in this page's own memory are gone synchronously before removeAll commits.
						if (inSlotMem && !inDb && !inMir) {
							rec.thrownAway = true;
							rec.discarded = true;
							rec.discardedOnPage = action.page;
							rec.openIn = undefined;
							markedByBulk.push(rec);
						}
					}
					if (sess) {
						// Close the open session cleanly as part of "Close and lose edits".
						if (action.address === "table") {
							for (const rt of slot.rowPages.values()) {
								try {
									slot.page.run(() => rt.close());
								} catch {
									// Ignore close errors.
								}
							}
							slot.rowPages.clear();
							slot.page.run(() => slot.openCell?.dispose());
							slot.activeCell = undefined;
							slot.openCell = undefined;
							slot.query = undefined;
						} else if (action.address === "slides") {
							slot.slideTexts.clear();
							slot.undoManager = undefined;
						}
						slot.sessions.delete(action.address);
						slot.page.run(() => {
							sess.discardUnsaved?.();
							sess.close();
						});
					}
					const otherPageMemWords: WordRecord[] = [];
					for (const otherSlot of slots.values()) {
						if (otherSlot === slot || !otherSlot.page.isAlive) continue;
						const otherTexts: string[] = [];
						const otherSess = otherSlot.sessions.get(action.address);
						if (otherSess) {
							for (const e of otherSess.holder?.get().entries.get() ?? []) otherTexts.push(extractTextFromEntry(e));
						}
						for (const holder of otherSlot.closingHolders) {
							if (holder.ended.get() !== undefined || holder.address !== addr) continue;
							for (const e of holder.entries.get()) otherTexts.push(extractTextFromEntry(e));
						}
						if (otherTexts.length === 0) continue;
						for (const rec of words.values()) {
							if (rec.address !== action.address || rec.reachedServer || rec.discarded) continue;
							if (markedByBulk.includes(rec) || bulkCandidates.some((c) => c.rec === rec)) continue;
							if (otherTexts.some((t) => t.includes(rec.word))) otherPageMemWords.push(rec);
						}
					}
					const pendingBulk = { words: markedByBulk };
					slot.pendingDiscards.add(pendingBulk);
					incBulkDiscard(action.address);
					let bulkSucceeded = false;
					const markWipedAfterBulk = () => {
						if (!slot.page.isAlive && !bulkSucceeded) {
							pendingBulkChecks.delete(markWipedAfterBulk);
							return;
						}
						const serverTextsNow = server.allServerTexts().map((t) => t.text);
						const rawAddrRows = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean; holderId?: string })[]).filter(
							(r) => r.v === 1 && r.address === addr,
						);
						const liveHolderIdsNow = new Set<string>();
						for (const r of rawAddrRows) {
							if (r.kind === "holder" && typeof r.holderId === "string") liveHolderIdsNow.add(r.holderId);
						}
						const allAddrRows = rawAddrRows.filter((r) => r.kind !== "holder");
						const liveDbNow = allAddrRows.filter((r) => r.removed !== true);
						const removedRevById = new Map<string, number>();
						for (const r of allAddrRows) {
							if (r.removed === true && typeof r.rev === "number") removedRevById.set(r.id, r.rev);
						}
						const mirrorPutsNow: string[] = [];
						const mirrorRemoveIds = new Set<string>();
						for (const [k, v] of browser.local) {
							const m = mirrorKeyMeta(k);
							if (!m || m.address !== addr) continue;
							for (const op of decodeMirrorOps(v)) {
								if (op.op === "put") {
									const remRev = removedRevById.get(op.entry.id);
									if (remRev === undefined || op.entry.rev > remRev) mirrorPutsNow.push(extractTextFromEntry(op.entry));
								} else {
									mirrorRemoveIds.add(op.id);
								}
							}
						}
						const allMemNow: string[] = [];
						const aliveHolderMemNow: string[] = [];
						for (const s of slots.values()) {
							if (!s.page.isAlive) continue;
							const h = s.sessions.get(action.address)?.holder?.get();
							if (h) {
								const hAlive = !h.placeGone && (!bulkSucceeded || liveHolderIdsNow.has(h.id));
								for (const e of h.entries.get()) {
									const t = extractTextFromEntry(e);
									allMemNow.push(t);
									if (hAlive) aliveHolderMemNow.push(t);
								}
							}
						}
						const allCandidates: { rec: WordRecord; wasOnDevice: boolean; fromBulk: boolean }[] = [
							...bulkCandidates.map((c) => ({ ...c, fromBulk: true })),
							...otherPageMemWords.map((rec) => ({ rec, wasOnDevice: false, fromBulk: false })),
						];
						for (const { rec, wasOnDevice, fromBulk } of allCandidates) {
							if (rec.reachedServer || countWordOccurrences(serverTextsNow, rec.word) > 0) continue;
							if (server.isWordInFlightFromOtherPage(rec.word, slot.page)) {
								rec.inFlightBeforeDiscard = true;
							}
							const inDbRows = liveDbNow.filter((r) => extractTextFromEntry(r).includes(rec.word));
							const removedByMirror = inDbRows.length > 0 && inDbRows.every((r) => mirrorRemoveIds.has(r.id));
							const memList = wasOnDevice ? aliveHolderMemNow : allMemNow;
							const stillKept =
								(inDbRows.length > 0 && !removedByMirror) ||
								mirrorPutsNow.some((t) => t.includes(rec.word)) ||
								memList.some((t) => t.includes(rec.word));
							// If removeAll() resolved cleanly (bulkSucceeded), every word that was on the device or in this page's memory
							// MUST count as discarded unconditionally so any leftover row/copy that resurrects is caught.
							// Only when removeAll() rejected or was interrupted do we gate on !stillKept.
							if ((bulkSucceeded && fromBulk) || !stillKept) {
								rec.thrownAway = true;
								rec.discarded = true;
								rec.discardedOnPage = action.page;
								rec.openIn = undefined;
							}
						}
					};
					pendingBulkChecks.add(markWipedAfterBulk);
					void slot.page
						.run(() => slot.client.discardLocal(server.docId(action.address)))
						.then(
							() => {
								bulkSucceeded = true;
								slot.pendingDiscards.delete(pendingBulk);
								markWipedAfterBulk();
							},
							() => {
								slot.pendingDiscards.delete(pendingBulk);
								markWipedAfterBulk();
							},
						)
						.finally(() => {
							pendingBulkChecks.delete(markWipedAfterBulk);
							decBulkDiscard(action.address);
						});
					await browser.settle();
					// After settle (including silent commits under idbDropComplete and broadcast conflicts on other tabs),
					// mark any candidate genuinely wiped from DB, mirror, and living memory (and watch late conflicts).
					markWipedAfterBulk();
					if (bulkSucceeded || bulkCandidates.length > 0 || otherPageMemWords.length > 0) {
						for (const s of slots.values()) {
							if (s === slot || !s.page.isAlive) continue;
							const otherHolder = s.sessions.get(action.address)?.holder?.get();
							if (otherHolder && otherHolder.ended.get() === undefined) {
								const stopWatch = otherHolder.ended.subscribe(() => {
									const reason = otherHolder.ended.get();
									if (reason === undefined) return;
									stopWatch();
									if (reason === "conflict") queueMicrotask(markWipedAfterBulk);
								});
							}
						}
					}
					return;
				}
				case "openBackground": {
					const slot = ensureSlot(action.page);
					if (slot.page.isAlive && !slot.page.isFrozen) {
						// Trigger BackgroundSender.look() via the online event (it also runs on ensureSlot creation).
						slot.page.run(() => {
							slot.page.window.dispatchEvent(new Event("online"));
						});
						await browser.advance(50);
					}
					return;
				}
				case "close": {
					closeSlot(action.page, false);
					await browser.settle();
					return;
				}
				case "crash": {
					closeSlot(action.page, true);
					await browser.settle();
					return;
				}
				case "reload": {
					closeSlot(action.page, false);
					await browser.settle();
					await openAddress(action.page, action.address);
					return;
				}
				case "hide": {
					const slot = slots.get(action.page);
					if (slot?.page.isAlive && !slot.page.isFrozen) {
						slot.page.hide();
						await browser.settle();
					}
					return;
				}
				case "show": {
					const slot = slots.get(action.page);
					if (slot?.page.isAlive && !slot.page.isFrozen) {
						slot.page.show("visible");
						await browser.settle();
					}
					return;
				}
				case "freeze": {
					const slot = slots.get(action.page);
					if (slot?.page.isAlive && !slot.page.isFrozen) {
						slot.page.freeze();
						await browser.settle();
					}
					return;
				}
				case "loseLocks": {
					const slot = slots.get(action.page);
					if (slot?.page.isAlive) {
						slot.page.loseLocks();
						await browser.settle();
					}
					return;
				}
				case "wake": {
					const slot = slots.get(action.page);
					if (slot?.page.isAlive && slot.page.isFrozen) {
						slot.page.wake();
						await browser.settle();
					}
					return;
				}
				case "bfcacheReturn": {
					const slot = slots.get(action.page);
					if (slot?.page.isAlive) {
						// Mirror closeSlot/closeDocOnSlot: if a reopened "Correct it" field was overwritten with a newer word
						// before its holder ended, claiming turns it into returned with the newer word and drops prior.
						if (slot.activeCell?.priorWord && slot.activeCell.word !== slot.activeCell.priorWord) {
							const priorRec = words.get(slot.activeCell.priorWord);
							if (priorRec) priorRec.replacedInOpenCell = true;
							slot.activeCell.priorWord = undefined;
						}
						slot.page.bfcacheReturn();
						await browser.settle();
					}
					return;
				}
				case "claim": {
					const slot = slots.get(action.page);
					if (!slot?.page.isAlive || slot.page.isFrozen) return;
					await openAddress(action.page, action.address);
					await browser.settle();
					return;
				}
				case "typeText": {
					const slot = slots.get(action.page);
					const session = slot?.sessions.get("slides");
					if (!slot?.page.isAlive || slot.page.isFrozen || !session || session.connection.get().state === "rejected") return;
					cacheSlideTexts(slot, session);
					const slideIdx = action.slide % Math.max(1, server.slideIds.length);
					const yText = slot.slideTexts.get(slideIdx);
					if (!yText) return;
					const textRec = makeWordRecord(action.word, "slides", "text", action.page, { slideId: server.slideIds[slideIdx] });
					words.set(action.word, textRec);
					slot.page.run(() => {
						session.doc.transact(() => {
							yText.insert(yText.length, ` ${action.word}`);
						}, session.localOrigin);
					});
					await browser.settle();
					return;
				}
				case "undoText": {
					const slot = slots.get(action.page);
					const session = slot?.sessions.get("slides");
					if (!slot?.page.isAlive || slot.page.isFrozen || !session || !slot.undoManager) return;
					const before = collectYjsSlideTexts(session.doc).join(" ");
					slot.page.run(() => slot.undoManager!.undo());
					const after = collectYjsSlideTexts(session.doc).join(" ");
					for (const m of before.matchAll(WORD_RE)) {
						if (!after.includes(m[0])) {
							const rec = words.get(m[0]);
							if (rec) {
								rec.thrownAway = true;
								rec.undone = true;
							}
						}
					}
					await browser.settle();
					return;
				}
				case "addComment": {
					const slot = slots.get(action.page);
					const session = slot?.sessions.get(action.address);
					if (!slot?.page.isAlive || slot.page.isFrozen || !session) return;
					if (session.connection.get().state === "rejected") return;
					words.set(action.word, makeWordRecord(action.word, action.address, "comment", action.page));
					slot.page.run(() => {
						const existing = session.threads.get()[0];
						if (action.reply && existing) {
							session.reply(existing.id, action.word);
						} else {
							session.createThread({ kind: "body", data: null, quote: "anchor", label: action.address }, action.word);
						}
					});
					await browser.settle();
					return;
				}
				case "editCell": {
					const slot = slots.get(action.page);
					const session = slot?.sessions.get("table");
					if (!slot?.page.isAlive || slot.page.isFrozen || !session?.table || session.connection.get().state === "rejected") return;
					const rowId = ROW_IDS[action.row % ROW_IDS.length]!;
					const shown = slot.query?.rows.get().byId(rowId);
					const currentVal = shown ? (shown.cells[COL_NAME] ?? null) : null;
					words.set(action.word, makeWordRecord(action.word, "table", "cell", action.page, { rowId }));
					slot.page.run(() => {
						const edit = session.table!.edit([
							{
								op: "cells.set",
								rows: [
									{
										rowId,
										cells: { [COL_NAME]: action.word },
										...(action.checkExpected && shown ? { expected: { [COL_NAME]: currentVal } } : {}),
									},
								],
							},
						]);
						void edit.result.catch(() => {});
					});
					await browser.settle();
					return;
				}
				case "pasteRange": {
					const slot = slots.get(action.page);
					const session = slot?.sessions.get("table");
					if (
						!slot?.page.isAlive ||
						slot.page.isFrozen ||
						!session?.table ||
						!slot.query ||
						session.connection.get().state === "rejected"
					) {
						return;
					}
					const revision = slot.query.state.get().revision;
					if (!revision) return;
					words.set(action.word, makeWordRecord(action.word, "table", "paste", action.page, { rowId: ROW_IDS[0] }));
					slot.page.run(() => {
						const edit = session.table!.edit(
							[
								{
									op: "range.set",
									range: { queryId: slot.query!.id, revision, from: 0, to: 2, columnIds: [COL_NAME] },
									values: [[action.word], ["pasted_row2"]],
								},
							],
							{ paste: { rows: 2, columns: 1, column: "Name", text: action.word } },
						);
						void edit.result.catch(() => {});
					});
					await browser.settle();
					return;
				}
				case "editRowPage": {
					const slot = slots.get(action.page);
					const session = slot?.sessions.get("table");
					if (!slot?.page.isAlive || slot.page.isFrozen || !session?.table || session.connection.get().state === "rejected") return;
					const rowId = ROW_IDS[action.row % ROW_IDS.length]!;
					let rt = slot.rowPages.get(rowId);
					if (!rt || rt.isOver?.get()) {
						if (rt) {
							try {
								slot.page.run(() => rt!.close());
							} catch {
								// Ignore.
							}
							slot.rowPages.delete(rowId);
						}
						try {
							rt = slot.page.run(() => session.table!.openRowText(rowId));
							slot.rowPages.set(rowId, rt);
						} catch {
							return;
						}
					}
					if (rt.connection.get().state === "rejected") return;
					const rowRec = makeWordRecord(action.word, "table", "row-page", action.page, { rowId });
					words.set(action.word, rowRec);
					slot.page.run(() => {
						rt!.doc.transact(() => {
							const yText = rt!.doc.getText("source");
							yText.insert(yText.length, ` ${action.word}`);
						}, rt!.localOrigin);
					});
					await browser.settle();
					return;
				}
				case "closeRowPage": {
					const slot = slots.get(action.page);
					if (!slot?.page.isAlive || slot.page.isFrozen) return;
					const rowId = ROW_IDS[action.row % ROW_IDS.length]!;
					const rt = slot.rowPages.get(rowId);
					if (!rt) return;
					slot.rowPages.delete(rowId);
					slot.page.run(() => rt.close());
					await browser.settle();
					return;
				}
				case "undoTable": {
					const slot = slots.get(action.page);
					const session = slot?.sessions.get("table");
					if (
						!slot?.page.isAlive ||
						slot.page.isFrozen ||
						!session?.table ||
						session.connection.get().state === "rejected" ||
						!session.table.canUndo.get()
					) {
						return;
					}
					const beforeCells = new Set<string>();
					if (slot.query) {
						const rows = slot.query.rows.get();
						for (let i = 0; i < 20; i++) {
							const v = rows.at(i)?.cells[COL_NAME];
							if (typeof v === "string") beforeCells.add(v);
						}
					}
					for (const e of session.holder?.get().entries.get() ?? []) {
						if (e.state === "pending" && e.kind === "table") beforeCells.add(extractTextFromEntry(e));
					}
					slot.page.run(() => {
						void session.table!.undo().catch(() => {});
					});
					const afterCells = new Set<string>();
					if (slot.query) {
						const rows = slot.query.rows.get();
						for (let i = 0; i < 20; i++) {
							const v = rows.at(i)?.cells[COL_NAME];
							if (typeof v === "string") afterCells.add(v);
						}
					}
					for (const e of session.holder?.get().entries.get() ?? []) {
						if (e.state === "pending" && e.kind === "table") afterCells.add(extractTextFromEntry(e));
					}
					const afterJoined = [...afterCells].join(" ");
					for (const val of beforeCells) {
						for (const m of val.matchAll(WORD_RE)) {
							if (!afterJoined.includes(m[0])) {
								const rec = words.get(m[0]);
								if (rec) {
									rec.thrownAway = true;
									rec.undone = true;
								}
							}
						}
					}
					await browser.settle();
					return;
				}
				case "typeInCell": {
					const slot = slots.get(action.page);
					const session = slot?.sessions.get("table");
					if (
						!slot?.page.isAlive ||
						slot.page.isFrozen ||
						!session?.table ||
						!slot.openCell ||
						session.connection.get().state === "rejected"
					) {
						return;
					}
					// Rule 2: "A field keeps its words on the screen; what you save from there is a new entry."
					// Do NOT skip typing when the holder ended (unkept); exercise the field honestly!
					const col = action.column === "count" ? { id: COL_COUNT, name: "Count" } : { id: COL_NAME, name: "Name" };
					const rowId = (slot.activeCell?.rowId ?? ROW_IDS[action.row % ROW_IDS.length]!) as RowId;
					const shown = slot.query?.rows.get().byId(rowId);
					const before = slot.activeCell?.before ?? (shown ? shown.cells[col.id] : undefined);
					const priorWord = slot.activeCell?.priorWord;
					if (slot.activeCell && slot.activeCell.word !== priorWord) {
						const oldRec = words.get(slot.activeCell.word);
						if (oldRec) {
							oldRec.replacedInOpenCell = true;
							oldRec.openIn = undefined;
						}
					}
					words.set(
						action.word,
						makeWordRecord(action.word, "table", "open-cell", action.page, {
							rowId,
							openIn: { page: action.page, lastTypedAt: browser.now },
						}),
					);
					slot.activeCell = {
						rowId,
						columnId: slot.activeCell?.columnId ?? col.id,
						column: slot.activeCell?.column ?? col.name,
						word: action.word,
						before,
						priorWord,
						openedHolderId: slot.activeCell?.openedHolderId ?? session.holder?.get().id,
					};
					slot.page.run(() => {
						slot.openCell!.holds(draftFrom(slot.activeCell!));
					});
					await browser.settle();
					return;
				}
				case "commitCell": {
					const slot = slots.get(action.page);
					const session = slot?.sessions.get("table");
					if (
						!slot?.page.isAlive ||
						slot.page.isFrozen ||
						!session?.table ||
						!slot.openCell ||
						!slot.activeCell ||
						session.connection.get().state === "rejected"
					) {
						return;
					}
					// Rule 2: "A field keeps its words on the screen; what you save from there is a new entry."
					// Do NOT skip committing when the holder ended (unkept); saving must create a new entry!
					const active = slot.activeCell;
					const rec = words.get(active.word);
					if (rec) {
						rec.openIn = undefined;
						// Rule 2: "A field keeps its words on the screen; what you save from there is a new entry."
						// If the holder ended while this field stayed open and another window discarded the older claimed draft,
						// explicitly committing the words still on screen is a brand-new user save, not resurrection of the old entry.
						if (active.openedHolderId && session.holder?.get().id !== active.openedHolderId) {
							rec.discarded = false;
							rec.thrownAway = false;
							rec.allowedStaleReturnedTwin = true;
						}
					}
					if (active.priorWord && active.priorWord !== active.word) {
						const priorRec = words.get(active.priorWord);
						if (priorRec) priorRec.thrownAway = true;
					}
					slot.activeCell = undefined;
					slot.page.run(() => {
						if (active.columnId === COL_COUNT) {
							slot.openCell!.leave(draftFrom(active, "It is not a number"));
						} else {
							const shown = slot.query?.rows.get().byId(active.rowId);
							const expected =
								active.before !== undefined
									? { [COL_NAME]: active.before }
									: shown
										? { [COL_NAME]: shown.cells[COL_NAME] ?? null }
										: undefined;
							slot.openCell!.commit(({ id, replaces }) => {
								const edit = session.table!.edit(
									[{ op: "cells.set", rows: [{ rowId: active.rowId, cells: { [COL_NAME]: active.word }, ...(expected && { expected }) }] }],
									{ changeId: id, ...(replaces !== undefined && { replaces }) },
								);
								void edit.result.catch(() => {});
							});
						}
					});
					await browser.settle();
					// On plain HTTP, the holder may only discover its place was claimed during commitCell's write.
					if (rec && active.openedHolderId && session.holder?.get().id !== active.openedHolderId) {
						rec.discarded = false;
						rec.thrownAway = false;
						rec.allowedStaleReturnedTwin = true;
					}
					return;
				}
				case "cancelCell": {
					const slot = slots.get(action.page);
					if (!slot?.page.isAlive || slot.page.isFrozen || !slot.openCell || !slot.activeCell) return;
					const active = slot.activeCell;
					const wasUnkept = slot.openCell.unkept || !slot.openCell.isOpen;
					const prevHolder = slot.sessions.get("table")?.holder?.get();
					slot.activeCell = undefined;
					slot.page.run(() => slot.openCell!.end());
					await browser.settle();
					// If the holder ended by conflict on this write (e.g. plain HTTP tab already claimed the draft),
					// the cancel was refused whole under Rule 2 & 4 and the older claimed draft belongs to the claimer.
					// If the open cell had never left memory (not in DB or mirror), cancelling still throws it away.
					const rejectedByConflict = prevHolder !== undefined && prevHolder.ended.get() === "conflict";
					const claimedElsewhere =
						rejectedByConflict &&
						((browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).some(
							(r) => r.v === 1 && r.removed !== true && r.kind !== "holder" && extractTextFromEntry(r).includes(active.word),
						) ||
							[...browser.local.entries()].some(
								([k, v]) =>
									k.startsWith(MIRROR_PREFIX) &&
									decodeMirrorOps(v).some((op) => op.op === "put" && extractTextFromEntry(op.entry).includes(active.word)),
							));
					if (active.word !== active.priorWord) {
						const rec = words.get(active.word);
						if (rec) {
							if (!wasUnkept && !claimedElsewhere) {
								rec.thrownAway = true;
								rec.discarded = true;
								rec.discardedOnPage = action.page;
							} else if (!claimedElsewhere) {
								rec.thrownAway = true;
							}
							rec.openIn = undefined;
						}
					}
					return;
				}
				case "correctCell": {
					const slot = slots.get(action.page);
					const session = slot?.sessions.get("table");
					if (!slot?.page.isAlive || slot.page.isFrozen || !slot.openCell || slot.activeCell || !session) return;
					const drafts = cellDraftsOf(session.holder, TABLE_SCHEMA);
					const first = drafts[0];
					if (!first) return;
					slot.activeCell = {
						rowId: first.rowId,
						columnId: first.columnId,
						column: first.column,
						word: first.text,
						before: first.before,
						priorWord: first.text,
						openedHolderId: session.holder?.get().id,
					};
					const adoptPromise = slot.page.run(() => slot.openCell!.adopt(first));
					void adoptPromise.then((ok) => {
						if (!ok && slot.activeCell?.priorWord === first.text) slot.activeCell = undefined;
					});
					await browser.settle();
					return;
				}
				case "discardCell": {
					const slot = slots.get(action.page);
					const session = slot?.sessions.get("table");
					if (!slot?.page.isAlive || slot.page.isFrozen || !session) return;
					const drafts = cellDraftsOf(session.holder, TABLE_SCHEMA);
					const first = drafts[0];
					if (!first) return;
					const prevHolder = session.holder?.get();
					const hasOtherLiveEntryWithWord = (word: string, excludedId: string): boolean => {
						const liveDb = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).filter(
							(r) => r.v === 1 && r.removed !== true && r.kind !== "holder" && r.id !== excludedId,
						);
						if (liveDb.some((r) => extractTextFromEntry(r).includes(word))) return true;
						for (const [k, v] of browser.local) {
							if (!k.startsWith(MIRROR_PREFIX)) continue;
							for (const op of decodeMirrorOps(v)) {
								if (op.op === "put" && op.entry.id !== excludedId && extractTextFromEntry(op.entry).includes(word)) return true;
							}
						}
						for (const s of slots.values()) {
							if (!s.page.isAlive) continue;
							for (const sess of s.sessions.values()) {
								for (const e of sess.holder?.get().entries.get() ?? []) {
									if (e.id !== excludedId && extractTextFromEntry(e).includes(word)) return true;
								}
							}
						}
						return false;
					};
					const isEntryStillLiveUnmirrored = (entryId: string, word: string): boolean => {
						const liveDb = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).filter(
							(r) => r.v === 1 && r.removed !== true && r.kind !== "holder" && (r.id === entryId || extractTextFromEntry(r).includes(word)),
						);
						if (liveDb.length === 0) return false;
						const mirrorRemoveRev = new Map<string, number>();
						for (const [k, v] of browser.local) {
							if (!k.startsWith(MIRROR_PREFIX)) continue;
							for (const op of decodeMirrorOps(v)) {
								if (op.op === "remove") {
									const prev = mirrorRemoveRev.get(op.id);
									if (prev === undefined || op.rev > prev) mirrorRemoveRev.set(op.id, op.rev);
								}
							}
						}
						return liveDb.some((r) => {
							const remRev = mirrorRemoveRev.get(r.id);
							return remRev === undefined || remRev <= r.rev;
						});
					};
					const dropPromise = slot.page.run(() => dropCellDraft(session.holder, first));
					const removedWords: WordRecord[] = [];
					if (!session.holder?.get().get(first.id)) {
						for (const m of first.text.matchAll(WORD_RE)) {
							const rec = words.get(m[0]);
							// Rule 2: if a newer committed entry still carries the same word string (stale returned twin),
							// discarding the old returned draft does NOT discard the newer entry.
							if (rec && !hasOtherLiveEntryWithWord(rec.word, first.id)) {
								rec.thrownAway = true;
								rec.discarded = true;
								rec.discardedOnPage = action.page;
								recordStandingCopyHoldersIfFull(rec);
								removedWords.push(rec);
							}
						}
					}
					const revertIfStillInDb = () => {
						for (const rec of removedWords) {
							if (rec.discardedOnPage !== action.page) continue;
							if (isEntryStillLiveUnmirrored(first.id, rec.word)) {
								rec.discarded = false;
								rec.thrownAway = rec.undone;
							}
						}
					};
					void dropPromise.then((ok) => {
						if (ok) {
							if (removedWords.length === 0) {
								for (const m of first.text.matchAll(WORD_RE)) {
									const rec = words.get(m[0]);
									if (rec && !hasOtherLiveEntryWithWord(rec.word, first.id)) {
										rec.thrownAway = true;
										rec.discarded = true;
										rec.discardedOnPage = action.page;
										recordStandingCopyHoldersIfFull(rec);
										removedWords.push(rec);
									}
								}
							}
							if (
								prevHolder &&
								(prevHolder.ended.get() === "conflict" ||
									(prevHolder.ended.get() !== undefined && prevHolder.ended.get() !== "closed" && prevHolder.placeGone))
							) {
								revertIfStillInDb();
							} else if (prevHolder && prevHolder.ended.get() === undefined) {
								const stopWatch = prevHolder.ended.subscribe(() => {
									const reason = prevHolder.ended.get();
									if (reason === undefined) return;
									stopWatch();
									if (reason === "conflict" || (reason !== "closed" && prevHolder.placeGone)) revertIfStillInDb();
								});
							}
						} else {
							// If bfcache/lock_lost ended the holder while IDB was paused, teardown mirrored the removal to localStorage;
							// only revert if the entry actually stayed live without a mirror removal.
							revertIfStillInDb();
						}
					});
					await browser.settle();
					return;
				}
				case "discardRefused": {
					const slot = slots.get(action.page);
					const session = slot?.sessions.get(action.address);
					if (!slot?.page.isAlive || slot.page.isFrozen || !session) return;
					const prevHolder = session.holder?.get();
					const runDiscard = async (entryId: string, text: string, invoke: () => void) => {
						const hasOtherLiveEntryWithWord = (word: string): boolean => {
							const liveDb = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).filter(
								(r) => r.v === 1 && r.removed !== true && r.kind !== "holder" && r.id !== entryId,
							);
							if (liveDb.some((r) => extractTextFromEntry(r).includes(word))) return true;
							for (const [k, v] of browser.local) {
								if (!k.startsWith(MIRROR_PREFIX)) continue;
								for (const op of decodeMirrorOps(v)) {
									if (op.op === "put" && op.entry.id !== entryId && extractTextFromEntry(op.entry).includes(word)) return true;
								}
							}
							for (const s of slots.values()) {
								if (!s.page.isAlive) continue;
								for (const sess of s.sessions.values()) {
									for (const e of sess.holder?.get().entries.get() ?? []) {
										if (e.id !== entryId && extractTextFromEntry(e).includes(word)) return true;
									}
								}
							}
							return false;
						};
						const affected: WordRecord[] = [];
						for (const m of text.matchAll(WORD_RE)) {
							const rec = words.get(m[0]);
							if (rec && !hasOtherLiveEntryWithWord(rec.word)) {
								rec.thrownAway = true;
								rec.discarded = true;
								rec.discardedOnPage = action.page;
								recordStandingCopyHoldersIfFull(rec);
								affected.push(rec);
							}
						}
						slot.page.run(invoke);
						await browser.settle();
						// On plain HTTP (or concurrent claim), if this holder ends by conflict while the discard
						// was not yet persisted (e.g. disk full), the discard is refused whole under Rule 2 & 4.
						const revertIfStillInDb = () => {
							const liveDb = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).filter(
								(r) => r.v === 1 && r.removed !== true && r.kind !== "holder",
							);
							const mirrorRemoveRev = new Map<string, number>();
							for (const [k, v] of browser.local) {
								if (!k.startsWith(MIRROR_PREFIX)) continue;
								for (const op of decodeMirrorOps(v)) {
									if (op.op === "remove") {
										const prev = mirrorRemoveRev.get(op.id);
										if (prev === undefined || op.rev > prev) mirrorRemoveRev.set(op.id, op.rev);
									}
								}
							}
							for (const rec of affected) {
								if (rec.discardedOnPage !== action.page) continue;
								const stillLive = liveDb.some((r) => {
									if (!extractTextFromEntry(r).includes(rec.word)) return false;
									const remRev = mirrorRemoveRev.get(r.id);
									return remRev === undefined || remRev <= r.rev;
								});
								if (stillLive) {
									rec.discarded = false;
									rec.thrownAway = rec.undone;
								}
							}
						};
						if (
							prevHolder &&
							(prevHolder.ended.get() === "conflict" ||
								(prevHolder.ended.get() !== undefined && prevHolder.ended.get() !== "closed" && prevHolder.placeGone))
						) {
							revertIfStillInDb();
						} else if (prevHolder && prevHolder.ended.get() === undefined) {
							const stopWatch = prevHolder.ended.subscribe(() => {
								const reason = prevHolder.ended.get();
								if (reason === undefined) return;
								stopWatch();
								if (reason === "conflict" || (reason !== "closed" && prevHolder.placeGone)) revertIfStillInDb();
							});
						}
					};
					const refusedComment = session.refusedComments?.get()[0];
					if (refusedComment) {
						await runDiscard(refusedComment.id, refusedComment.text, () => session.discardRefusedComment?.(refusedComment.id));
						return;
					}
					const lost = session.lostTexts?.get()[0];
					if (lost) {
						await runDiscard(lost.id, lost.text, () => session.discardLostText?.(lost.id));
						return;
					}
					const draftIds = new Set(cellDraftsOf(session.holder, TABLE_SCHEMA).map((d) => d.id));
					const refusedEdit = session.table?.refusedEdits?.get().find((e) => !draftIds.has(e.changeId));
					if (refusedEdit) {
						await runDiscard(refusedEdit.changeId, JSON.stringify(refusedEdit), () =>
							session.table!.discardRefusedEdit?.(refusedEdit.changeId),
						);
					}
					return;
				}
				case "agentEditCell": {
					const rowId = ROW_IDS[action.row % ROW_IDS.length]!;
					server.allServerTexts();
					if (server.agentEditCell(action.row, action.value)) {
						for (const rec of words.values()) {
							if (rec.rowId === rowId && rec.kind !== "row-page" && rec.reachedServer) rec.deletedByOtherAfterServer = true;
						}
					}
					await browser.settle();
					return;
				}
				case "agentDeleteRow": {
					const rowId = ROW_IDS[action.row % ROW_IDS.length]!;
					server.allServerTexts();
					if (server.agentDeleteRow(action.row)) {
						for (const rec of words.values()) {
							if (rec.rowId === rowId && rec.reachedServer) rec.deletedByOtherAfterServer = true;
						}
					}
					await browser.settle();
					return;
				}
				case "agentDeleteSlide": {
					server.allServerTexts();
					const slideId = server.agentDeleteSlide(action.slide);
					if (slideId) {
						for (const rec of words.values()) {
							if (rec.slideId === slideId && rec.reachedServer) rec.deletedByOtherAfterServer = true;
						}
					}
					await browser.settle();
					return;
				}
				case "agentDeleteThread": {
					server.allServerTexts();
					if (server.agentDeleteThread(action.address)) {
						for (const rec of words.values()) {
							if (rec.address === action.address && rec.kind === "comment" && rec.reachedServer) {
								rec.deletedByOtherAfterServer = true;
							}
						}
					}
					await browser.settle();
					return;
				}
				case "agentDeleteDoc": {
					server.allServerTexts();
					server.deleteDoc(action.address);
					for (const rec of words.values()) {
						if (rec.address === action.address && rec.reachedServer) rec.deletedByOtherAfterServer = true;
					}
					await browser.settle();
					return;
				}
				case "offline": {
					slots.get(action.page)?.net.setOnline(false);
					await browser.settle();
					return;
				}
				case "online": {
					slots.get(action.page)?.net.setOnline(true);
					await browser.advance(100);
					return;
				}
				case "dropBeforeServer": {
					const slot = slots.get(action.page);
					if (slot) slot.net.dropNextBeforeServer = true;
					return;
				}
				case "dropAfterServer": {
					const slot = slots.get(action.page);
					if (slot) slot.net.dropNextAfterServer = true;
					return;
				}
				case "pauseNet": {
					slots.get(action.page)?.net.pause();
					return;
				}
				case "resumeNet": {
					slots.get(action.page)?.net.resume();
					await browser.settle();
					return;
				}
				case "idbSlow": {
					if (action.on) browser.pauseTransactions();
					else {
						browser.resumeTransactions();
						await browser.settle();
					}
					return;
				}
				case "stepTx": {
					await browser.stepTransaction();
					await browser.flushMicrotasks();
					return;
				}
				case "idbFull": {
					browser.isFull = action.on;
					return;
				}
				case "idbQuota": {
					browser.idbQuota = action.bytes;
					return;
				}
				case "idbSilent": {
					browser.isSilent = action.on;
					return;
				}
				case "idbClose": {
					const target = action.page ? slots.get(action.page)?.page : undefined;
					browser.closeAllDbs(target);
					await browser.settle();
					return;
				}
				case "idbDropComplete": {
					browser.dropNextComplete = true;
					return;
				}
				case "idbHangTx": {
					browser.hangNextTx = true;
					return;
				}
				case "localQuota": {
					browser.room = action.chars;
					return;
				}
				case "locksEnabled": {
					browser.hasLocks = action.on;
					return;
				}
				case "lockDelay": {
					browser.lockReleaseDelayMs = action.ms;
					return;
				}
				case "tick": {
					await browser.advance(action.ms);
					return;
				}
			}
		};

		const prepareSurvivingPage = (pageId: PageId, idbWasFullBeforeRest = false): void => {
			const slot = slots.get(pageId);
			if (!slot?.page.isAlive) return;
			// If an uncommitted cell editor is still open on this page, close the page so the open field becomes a returned draft.
			if (slot.activeCell) {
				closeSlot(pageId, false, idbWasFullBeforeRest);
				return;
			}
			// Wake only if frozen (so timers & network can run); NEVER call hide()/show() to wake sleeping claims!
			if (slot.page.isFrozen) slot.page.wake();
			slot.net.resume();
			slot.net.dropNextBeforeServer = false;
			slot.net.dropNextAfterServer = false;
			slot.net.setOnline(true);
		};

		const checkAtRest = async (): Promise<void> => {
			if (firstViolation) return;
			currentStep = actions.length + 1;

			// Capture whether IDB was still full right before entering rest (before closeSlot tears down any full-disk holds).
			const idbWasFullBeforeRest = browser.isFull || browser.idbQuota < Number.POSITIVE_INFINITY;

			// Repair storage & timers; keep browser.hasLocks as configured by the sequence (no mid-run flip).
			browser.isFull = false;
			browser.isSilent = false;
			browser.idbQuota = Number.POSITIVE_INFINITY;
			browser.largest = Number.POSITIVE_INFINITY;
			browser.room = 5_000_000;
			browser.dropNextComplete = false;
			browser.silentCommits = false;
			browser.hangNextTx = false;
			browser.lockReleaseDelayMs = 0;
			browser.quicken();

			const addressesToOpen = (["table", "slides"] as const).filter((a) => !server.isDeleted(a));
			// Rule 2: "Without Web Locks (plain http), opening claims everything, and the older window is over at its next write;
			// it opens the address anew without claiming, so that two windows do not take it from each other for ever."
			// Therefore on plain HTTP, closing a newer tab via pagehide while leaving an older afterConflict tab open cannot
			// reclaim the closed tab's entries; test plain HTTP liveness via "two" (both open) and "fresh" (all close, one opens).
			const effectiveRestMode: RestMode =
				!browser.hasLocks && (restMode === "one" || (restMode === "two" && (slots.has(3) || everOpenedPage3))) ? "fresh" : restMode;
			let keptPageIds: PageId[];

			if (effectiveRestMode === "fresh") {
				// Mode 3: everything closed and one fresh page opened.
				for (const pageId of [1, 2, 3] as const) {
					if (slots.has(pageId)) closeSlot(pageId, false, idbWasFullBeforeRest);
				}
				await browser.advance(6_000);
				for (const addr of addressesToOpen) {
					await openAddress(1, addr);
				}
				keptPageIds = [1];
			} else if (effectiveRestMode === "two") {
				// Mode 2: two pages stay open side by side (no artificial hide/show).
				if (slots.has(3)) closeSlot(3, false, idbWasFullBeforeRest);
				prepareSurvivingPage(1, idbWasFullBeforeRest);
				prepareSurvivingPage(2, idbWasFullBeforeRest);
				await browser.advance(6_000);
				for (const pageId of [1, 2] as const) {
					for (const addr of addressesToOpen) {
						await openAddress(pageId, addr);
					}
				}
				keptPageIds = [1, 2];
			} else {
				// Mode 1: one surviving page left (no artificial hide/show).
				for (const pageId of [2, 3] as const) {
					if (slots.has(pageId)) closeSlot(pageId, false, idbWasFullBeforeRest);
				}
				prepareSurvivingPage(1, idbWasFullBeforeRest);
				await browser.advance(6_000);
				for (const addr of addressesToOpen) {
					await openAddress(1, addr);
				}
				keptPageIds = [1];
			}

			for (const pageId of keptPageIds) {
				const slot = slots.get(pageId);
				if (slot) {
					slot.net.resume();
					slot.net.setOnline(true);
				}
			}
			// Let retry timers, reconnects, sync, and snapshots settle completely (pure virtual time).
			await browser.advance(15_000);

			checkInvariants();
			if (firstViolation) return;

			const serverTexts = server.allServerTexts().map((t) => t.text);
			const dbRows = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).filter(
				(r) => r.v === 1 && r.removed !== true && r.kind !== "holder",
			);

			for (const addr of addressesToOpen) {
				const address = docAddress(server.docId(addr));
				const addrRows = dbRows.filter((r) => r.address === address);
				const waiting = addrRows.filter((r) => r.state === "pending" || r.state === "confirmed" || r.state === "open");
				if (waiting.length > 0) {
					fail(
						"At rest (nothing waits)",
						`[rest=${restMode}] ${addr} still has ${waiting.length} waiting DB entry/entries at rest: ${waiting.map((e) => `${e.id}:${e.state}`).join(", ")}`,
					);
					return;
				}
				for (const pageId of keptPageIds) {
					const session = slots.get(pageId)?.sessions.get(addr);
					if (!session) continue;
					const conn = session.connection.get();
					if (conn.unsavedUpdates > 0) {
						fail(
							"At rest (nothing waits)",
							`[rest=${restMode}] page ${pageId} ${addr} still reports unsavedUpdates=${conn.unsavedUpdates} at rest`,
						);
						return;
					}
					if (!conn.persistedLocally) {
						fail("At rest (no warning stands)", `[rest=${restMode}] page ${pageId} ${addr} still reports persistedLocally=false at rest`);
						return;
					}
				}
			}

			const livingHolders = new Set<string>();
			for (const pageId of keptPageIds) {
				const slot = slots.get(pageId);
				if (!slot) continue;
				for (const hid of activeHolderIdsOf(slot)) livingHolders.add(hid);
				if (slot.local.outbox.atRisk.get()) {
					fail("At rest (no warning stands)", `[rest=${restMode}] page ${pageId} outbox.atRisk is still true at rest`);
					return;
				}
				if (!slot.local.outbox.persisted.get()) {
					fail("At rest (no warning stands)", `[rest=${restMode}] page ${pageId} outbox.persisted is still false at rest`);
					return;
				}
				if (checkContractRules && slot.local.outbox.errors.get().length > 0) {
					fail("Rule 7 (outbox.errors not empty)", `[rest=${restMode}] page ${pageId} outbox.errors is non-empty at rest`);
					return;
				}
			}

			// When two pages stay open side by side, both must list the same returned entries (Rule 2 / contract "How we know").
			if (effectiveRestMode === "two" && keptPageIds.length === 2) {
				const listedFor = (pageId: PageId): string[] => {
					const slot = slots.get(pageId);
					if (!slot) return [];
					const ids: string[] = [];
					for (const addr of addressesToOpen) {
						const sess = slot.sessions.get(addr);
						if (!sess) continue;
						for (const e of sess.holder?.get().entries.get() ?? []) {
							if (e.state === "returned") ids.push(`${addr}:${e.id}`);
						}
					}
					return ids.sort();
				};
				const list1 = listedFor(1);
				const list2 = listedFor(2);
				if (JSON.stringify(list1) !== JSON.stringify(list2)) {
					fail(
						"At rest (windows disagree on returned entries)",
						`page 1 lists [${list1.join(",")}] while page 2 lists [${list2.join(",")}]`,
					);
					return;
				}
			}

			// No stale localStorage copies or "over" marks left for non-deleted addresses
			// (a living holder's empty "[]" key is its place in localStorage under Rule 2).
			const nonDeletedAddresses = new Set(addressesToOpen.map((a) => docAddress(server.docId(a))));
			for (const [key, value] of browser.local) {
				const over = overKeyMeta(key);
				if (over) {
					if (nonDeletedAddresses.has(over.address)) {
						fail("At rest (nothing waits)", `[rest=${restMode}] localStorage over mark still present at rest: ${key}`);
						return;
					}
					continue;
				}
				const meta = mirrorKeyMeta(key);
				if (!meta || !nonDeletedAddresses.has(meta.address)) continue;
				if (livingHolders.has(meta.holderId) && value === "[]") continue;
				// Without Web Locks (plain http), Rule 2 forbids an older window that reopened after conflict from
				// claiming another window's holder, so an already-empty "[]" key left by a tab that closed via pagehide
				// cannot be reclaimed while an older window stays open (nothing waits in "[]"; restMode="fresh" must still clean it).
				if (!browser.hasLocks && effectiveRestMode !== "fresh" && value === "[]") continue;
				fail("At rest (nothing waits)", `[rest=${restMode}] localStorage mirror key still present at rest: ${key}`);
				return;
			}

			// No word is in two places (both on the server AND still in any outbox DB entry),
			// and no cancelled/discarded word that never reached the server remains in DB or on server.
			for (const rec of words.values()) {
				if (server.isDeleted(rec.address)) continue;
				const onServer = countWordOccurrences(serverTexts, rec.word) > 0;
				const matchingDb = dbRows.filter((r) => extractTextFromEntry(r).includes(rec.word));
				const inDb = matchingDb.length > 0;
				if (onServer && inDb) {
					// Contract ("Known and left"):
					// "Also known: an entry that the server already has can be listed as returned, when the page crashed before the device had stored that it was sent."
					// "Also known: if an entry is taken in memory on a full device and discarded or settled before the database has space again, and the page closes or crashes while the database is still full, the old holder's copy or database row still stands and the entry can show up again on the next opening."
					// Contract (Rule 2):
					// "The older content is with whoever claimed it, and may stay listed as returned. A field keeps its words on the screen; what you save from there is a new entry."
					const allowedReturned =
						(rec.allowedCrashBeforeSentStored ||
							rec.allowedStaleReturnedTwin ||
							rec.allowedEarlierAcceptedAfterLaterRefused ||
							rec.allowedFullDiskStandingCopyReappear ||
							rec.allowedFrozenSilentCommitDuplicate) &&
						matchingDb.every((r) => r.state === "returned");
					if (!allowedReturned) {
						fail(
							"At rest (word in two places)",
							`[rest=${restMode}] word ${rec.word} is both on the server and still in the outbox database at rest (${matchingDb.map((r) => r.state).join(",")})`,
						);
						return;
					}
				}
				if (rec.discarded && !rec.reachedServer && !rec.allowedFullDiskStandingCopyReappear && (onServer || inDb)) {
					fail(
						"Rule 4 (discarded word resurrected)",
						`[rest=${restMode}] discarded word ${rec.word} came back at rest (${onServer ? "server" : "database"})`,
					);
					return;
				}
			}
		};

		for (let i = 0; i < actions.length; i++) {
			currentStep = i + 1;
			const action = actions[i]!;
			const idbFaultBefore = isIdbFaultActive() || browser.dropNextComplete || browser.hangNextTx;
			try {
				await runAction(action);
			} catch (error) {
				fail("Uncaught error", error instanceof Error ? error.message : String(error));
			}
			// Anchor IDB retry-window tracking strictly to real injected FakeBrowser IDB faults.
			if (idbFaultBefore || isIdbFaultActive() || action.do === "idbClose") {
				const liveDbRows = (browser.rawEntries(OUTBOX_DB) as (Entry & { removed?: boolean })[]).filter(
					(r) => r.v === 1 && r.removed !== true && r.kind !== "holder",
				);
				for (const rec of words.values()) {
					const inDb = liveDbRows.some((r) => extractTextFromEntry(r).includes(rec.word));
					if (!inDb && !rec.reachedServer) rec.idbFaultedAt = browser.now;
					if (rec.discarded && (inDb || rec.fullDiskStandingCopyHolders.size > 0)) rec.discardIdbFaultedAt = browser.now;
				}
			}
			checkInvariants();
			if (firstViolation) {
				return { ok: false, violation: firstViolation, stepsRun: i + 1 };
			}
		}
		if (checkRest) {
			await checkAtRest();
			if (firstViolation) {
				return { ok: false, violation: firstViolation, stepsRun: actions.length };
			}
		}
		return { ok: true, stepsRun: actions.length };
	} finally {
		if (onUnhandled) process.off("unhandledRejection", onUnhandled);
		console.error = origConsoleError;
		for (const pageId of [...slots.keys()]) {
			const slot = slots.get(pageId)!;
			for (const rt of slot.rowPages.values()) {
				try {
					slot.page.run(() => rt.close());
				} catch {
					// Ignore teardown errors.
				}
			}
			for (const session of slot.sessions.values()) {
				try {
					slot.page.run(() => session.close());
				} catch {
					// Ignore teardown errors on already-crashed pages.
				}
			}
			slot.local.outbox.dispose();
		}
		browser.dispose();
	}
}

/** Runs a sequence and throws a readable report if any invariant fails. */
export async function assertSequence(actions: readonly Action[], options?: RunOptions): Promise<void> {
	const result = await executeSequence(actions, options);
	if (!result.ok && result.violation) {
		throw new Error(
			`Model failed at step ${result.violation.step} — ${result.violation.rule}: ${result.violation.message}\n${formatSequence(actions)}`,
		);
	}
}

export interface ShrunkFailure {
	readonly originalLength: number;
	readonly actions: Action[];
	readonly violation: Violation;
}

/**
 * Delta-debugging shrinker: drops chunks and individual actions as long as the sequence still fails
 * (preserving the same broken rule when `sameRule` is true).
 */
export async function shrinkSequence(
	actions: readonly Action[],
	options: RunOptions & {
		sameRule?: boolean;
		run?: (candidate: readonly Action[]) => Promise<RunResult>;
	} = {},
): Promise<ShrunkFailure | undefined> {
	const run = options.run ?? ((candidate) => executeSequence(candidate, options));
	const initial = await run(actions);
	if (initial.ok || !initial.violation) return undefined;

	const targetRule = options.sameRule !== false ? initial.violation.rule : undefined;
	let best = initial.violation.step <= actions.length ? actions.slice(0, initial.violation.step) : [...actions];
	let bestViolation = initial.violation;

	const stillFails = async (candidate: readonly Action[]): Promise<Violation | undefined> => {
		const res = await run(candidate);
		if (res.ok || !res.violation) return undefined;
		if (targetRule && res.violation.rule !== targetRule) return undefined;
		return res.violation;
	};

	// Phase 1: binary chunk removal
	let chunk = Math.max(1, Math.floor(best.length / 2));
	while (chunk >= 1 && best.length > 1) {
		let improved = false;
		for (let start = best.length - chunk; start >= 0; start -= chunk) {
			const candidate = [...best.slice(0, start), ...best.slice(start + chunk)];
			if (candidate.length === 0) continue;
			const v = await stillFails(candidate);
			if (v) {
				best = candidate;
				bestViolation = v;
				improved = true;
				break;
			}
		}
		if (!improved) chunk = Math.floor(chunk / 2);
	}

	// Phase 2: single-action fixed-point pass
	let changed = true;
	while (changed && best.length > 1) {
		changed = false;
		for (let i = best.length - 1; i >= 0; i--) {
			const candidate = [...best.slice(0, i), ...best.slice(i + 1)];
			const v = await stillFails(candidate);
			if (v) {
				best = candidate;
				bestViolation = v;
				changed = true;
				break;
			}
		}
	}

	return { originalLength: actions.length, actions: best, violation: bestViolation };
}
