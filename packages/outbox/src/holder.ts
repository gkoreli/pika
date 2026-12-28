/**
 * One Holder for one opened address in one window:
 * owns its Web Lock, memory map, CAS base versions, grouped dirty writes, and localStorage copy.
 */
import { OutboxTransitionError, transition } from "./transition.ts";
import {
	type AddressSnapshot,
	type CasOp,
	type ClaimDeadResult,
	createStore,
	type Device,
	type Entry,
	entryOrder,
	type HolderEndReason,
	type HolderPut,
	type HolderWriteBatch,
	isHolderRow,
	isQuotaError,
	isRemovedRow,
	isValidEntry,
	type LockHandle,
	type MirrorOp,
	newEntryId,
	type OutboxError,
	type RawRow,
	type RemovalReason,
	type RevisionClock,
	type RowVersion,
	SeqClock,
	type Store,
	watchPageLifecycle,
} from "./types.ts";

export type CarryOverInput = readonly Entry[] | readonly (readonly Entry[])[];

export interface HolderOptions {
	clock: RevisionClock;
	seqClock?: SeqClock;
	openThrottleMs: number;
	runTimeoutMs: number;
	retryMs: number;
	openTimeoutMs: number;
	trim?: (entry: Entry) => Entry | undefined;
	rekey?: (entry: Entry, newId: string) => Entry;
	waitFor?: Promise<void>;
	carryOver?: CarryOverInput;
	afterConflict?: boolean;
	/** On plain HTTP, an afterConflict holder reopening after bfcache may claim only its own immediate dead predecessor. */
	claimOwnId?: string;
	onStatusChange?: () => void;
	initialErrors?: readonly OutboxError[];
	dismissedErrors?: ReadonlySet<string>;
	onError?: (error: OutboxError) => void;
	onDismissError?: (id: string) => void;
	onClosing?: (holder: Holder, done: Promise<void>) => void;
	onEnded?: (holder: Holder) => void;
	reopenAndClose?: (carryOver: readonly (readonly Entry[])[]) => Promise<void>;
	/** Returns true when `holderId` is another currently active (non-ended) holder in this same Outbox instance. */
	isOwnActiveHolder?: (holderId: string) => boolean;
}

interface DirtyOp {
	readonly id: string;
	readonly rev: number;
	readonly entry?: Entry;
	readonly checkCas?: boolean;
}

const CLAIM_LOST = Symbol("OutboxClaimLost");
class OutboxEntryConflictError extends Error {}

interface DirtyGroup {
	readonly ops: Map<string, DirtyOp>;
	stale: boolean;
	inFlight: boolean;
	onlyTypingOpen: boolean;
	waiters: [() => void, (error: unknown) => void][];
	/** Old holder rows to delete in the same DB transaction as this deferred full-disk Take (Rule 2). */
	deleteHolderRows?: Set<string>;
	/** When set (claimReturned to "open"), roll back on non-timeout storage failure so two tabs do not hold the same entry on a full disk. */
	rollbackOnFail?: { readonly id: string; readonly rev: number; readonly restore: Entry };
	timer?: ReturnType<typeof setTimeout>;
	run?: Promise<void>;
}

interface FullDiskHold {
	readonly oldHolderId: string;
	readonly entryIds: Set<string>;
	/** Ids that still have a live row in IndexedDB (must wait until stored before releasing the old holder). */
	readonly dbIds: ReadonlySet<string>;
	readonly releaseLock: () => void;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function isHiddenNow(): boolean {
	return (globalThis as { document?: { visibilityState?: string } }).document?.visibilityState === "hidden";
}

/** Marks carried-over entry snapshots whose original entry had `mayHaveBeenSent` set on the previous holder. */
const CARRIED_SENT = new WeakSet<Entry>();

type HolderPhase = "open" | "draining" | "closing" | "ended";

export class Holder {
	readonly id: string;
	readonly address: string;
	readonly afterConflict: boolean;
	readonly entries: Store<readonly Entry[]>;
	readonly otherCount = createStore(0);
	readonly persisted = createStore(true);
	readonly atRisk = createStore(false);
	readonly ended = createStore<HolderEndReason | undefined>(undefined);
	readonly errors = createStore<readonly OutboxError[]>([]);
	readonly ready: Promise<void>;

	readonly #device: Device | undefined;
	readonly #opts: HolderOptions;
	readonly #entries = new Map<string, Entry>();
	readonly #entryListeners = new Set<() => void>();
	readonly #claimListeners = new Set<(entries: readonly Entry[]) => void>();
	readonly #base = new Map<string, RowVersion | null>();
	readonly #dirtyGroups = new Set<DirtyGroup>();
	readonly #sentIds = new Set<string>();
	/** Per-entry last revision (and state/words) that left this window's memory (stored, timed out, copied, or claimed). */
	readonly #leftContent = new Map<string, { rev: number; state: Entry["state"]; words: string }>();
	readonly #watchedHolders = new Map<string, () => void>();
	readonly #fullDiskHolds = new Map<string, FullDiskHold>();
	readonly #dismissedErrors = new Set<string>();
	readonly #stops: (() => void)[] = [];
	#entriesCache: readonly Entry[] | undefined = [];
	#lock: LockHandle | undefined;
	#lockReady: Promise<void> = Promise.resolve();
	#holderRowWritten = false;
	#copyKeyCreated = false;
	#copyHasContent = false;
	#hasWrittenOrCopied = false;
	#abortOpenPrune: (() => void) | undefined;
	#readFailed = false;
	#syncRetryTimer: ReturnType<typeof setTimeout> | undefined;
	#syncInFlight: Promise<void> | undefined;
	#syncAgain = false;
	/** True once this holder has run its initial claim pass (so broadcasts arriving during acquireLock cannot swallow it on plain HTTP). */
	#initialClaimDone = false;
	#hidden = isHiddenNow();
	#phase: HolderPhase = "open";
	#closePromise: Promise<void> | undefined;
	#placeGone = false;
	#carriedOver = false;
	readonly #seq: SeqClock;
	/** Incremented whenever a stored removal prunes `#base`, so an in-flight snapshot read before the removal cannot resurrect it. */
	#removalEpoch = 0;
	/** Incremented on `clearAll()` so already-queued IDB writes abort before committing discarded entries. */
	#clearEpoch = 0;

	constructor(device: Device | undefined, address: string, options: HolderOptions) {
		this.id = newEntryId("hld");
		this.address = address;
		this.afterConflict = Boolean(options.afterConflict);
		this.#device = device;
		this.#opts = options;
		this.#seq = options.seqClock ?? new SeqClock();
		if (options.dismissedErrors) {
			for (const id of options.dismissedErrors) this.#dismissedErrors.add(id);
		}
		if (options.initialErrors && options.initialErrors.length > 0) {
			this.errors.set([...options.initialErrors]);
		}
		this.entries = {
			get: () => (this.#entriesCache ??= [...this.#entries.values()].sort(entryOrder)),
			subscribe: (fn) => {
				this.#entryListeners.add(fn);
				return () => void this.#entryListeners.delete(fn);
			},
		};
		if (options.carryOver && options.carryOver.length > 0) {
			const groups: readonly (readonly Entry[])[] = Array.isArray(options.carryOver[0])
				? (options.carryOver as readonly (readonly Entry[])[])
				: (options.carryOver as readonly Entry[]).map((e) => [e]);
			for (const entryGroup of groups) {
				if (entryGroup.length === 0) continue;
				const dirtyGroup: DirtyGroup | undefined = device
					? { ops: new Map(), stale: false, inFlight: false, onlyTypingOpen: false, waiters: [] }
					: undefined;
				for (const prev of entryGroup) {
					const rev = this.#opts.clock.next();
					// Rule 2: preserve original pending order (pendingAt, seq) across holder carry-over.
					const seq = prev.seq;
					this.#seq.observe(seq);
					const next: Entry = {
						...prev,
						address: this.address,
						...(prev.state === "returned" ? { holder: undefined } : { holder: this.id }),
						lastBy: this.id,
						rev,
						seq,
					};
					if (next.holder === undefined) delete (next as { holder?: string }).holder;
					this.#entries.set(next.id, next);
					if (CARRIED_SENT.has(prev) || next.state === "confirmed") this.#sentIds.add(next.id);
					dirtyGroup?.ops.set(next.id, { id: next.id, rev, entry: next });
				}
				if (dirtyGroup && dirtyGroup.ops.size > 0) this.#dirtyGroups.add(dirtyGroup);
			}
			this.#entriesCache = undefined;
			this.#markWrittenOrCopied();
		}
		if (device) {
			// Rule 2: open creates the localStorage key synchronously without waiting;
			// if opened with carryOver while hidden/closing, mirror immediately and announce before the event returns.
			this.#copyKeyCreated = device.initCopyKey(this.address, this.id);
			if (this.#dirtyGroups.size > 0 && (this.#hidden || isHiddenNow())) {
				this.#mirrorAllDirty();
				device.announce(this.address);
			}
			this.#stops.push(
				device.follow((addresses) => {
					if (!this.#ended && addresses.includes(this.address)) void this.#syncAndClaim(false);
				}),
				watchPageLifecycle({
					onHide: () => {
						this.#hidden = true;
						if (this.#ended) {
							if (this.#dirtyGroups.size > 0) this.#mirrorAllDirty();
							return;
						}
						if (this.#endIfPlaceGone()) return;
						this.#mirrorAllDirty();
						this.#flushAllTimersNow();
					},
					onPageHide: () => {
						this.#hidden = true;
						if (this.#ended) {
							if (this.#isPlaceGone()) {
								this.#placeGone = true;
								const carry = this.carryOverGroups();
								if (carry.length > 0 && this.#opts.reopenAndClose) void this.#opts.reopenAndClose(carry);
							} else if (this.#dirtyGroups.size > 0) {
								this.#mirrorAllDirty();
							}
							return;
						}
						if (this.#isPlaceGone()) {
							this.#placeGone = true;
							if (this.#phase === "draining") {
								const carry = this.carryOverGroups();
								if (carry.length > 0 && this.#opts.reopenAndClose) void this.#opts.reopenAndClose(carry);
								return;
							}
							// On a dying page, only reopen if there are never-left-memory entries to save;
							// otherwise leave it ended-by-place so a frozen page waking still recovers via conflict.
							if (this.#hasCarryOver()) void this.#end("conflict");
							return;
						}
						this.#mirrorAllDirty();
						this.#flushAllTimersNow();
					},
					onShow: () => {
						this.#hidden = false;
						if (this.#ended || this.#endIfPlaceGoneOnWake()) return;
						void this.#checkLockStillHeld().then(() => {
							if (!this.#ended) void this.#syncAndClaim(false);
						});
					},
					onBfcache: () => {
						this.#hidden = false;
						if (!this.#ended) void this.#end("bfcache");
					},
					onResume: () => {
						if (this.#ended || this.#endIfPlaceGoneOnWake()) return;
						void this.#checkLockStillHeld();
					},
				}),
			);
			this.ready = this.#start();
		} else {
			this.#holderRowWritten = true;
			this.ready = Promise.resolve();
		}
	}

	get #ended(): boolean {
		return this.#phase === "closing" || this.#phase === "ended";
	}

	get(id: string): Entry | undefined {
		return this.#entries.get(id);
	}

	#markLeftMemory(id: string, rev: number, entry?: Entry): void {
		const prev = this.#leftContent.get(id);
		if (prev !== undefined && rev < prev.rev) return;
		this.#leftContent.set(id, {
			rev,
			state: entry?.state ?? prev?.state ?? "pending",
			words: entry?.words ?? prev?.words ?? "",
		});
	}

	#hasCarryOver(): boolean {
		if (this.#carriedOver) return false;
		for (const entry of this.#entries.values()) {
			if (entry.lastBy !== this.id) continue;
			const left = this.#leftContent.get(entry.id);
			if (left === undefined) return true;
			if (
				entry.rev > left.rev &&
				entry.state !== "confirmed" &&
				(entry.words !== left.words || (left.state === "open" && entry.state !== "open"))
			) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Rule 2 & 5: returns whatever never left the memory of this page by content, preserving
	 * write groups so entries written together stay together when the address is opened anew.
	 */
	carryOverGroups(): readonly (readonly Entry[])[] {
		if (this.#carriedOver) return [];
		this.#carriedOver = true;
		const groupOfId = new Map<string, DirtyGroup>();
		for (const group of this.#dirtyGroups) {
			for (const id of group.ops.keys()) groupOfId.set(id, group);
		}
		const grouped = new Map<DirtyGroup, Entry[]>();
		const standalone: Entry[][] = [];
		for (const entry of this.#entries.values()) {
			if (entry.lastBy !== this.id) continue;
			const left = this.#leftContent.get(entry.id);
			let carried: Entry | undefined;
			if (left === undefined) {
				carried = entry;
			} else if (
				entry.rev > left.rev &&
				entry.state !== "confirmed" &&
				(entry.words !== left.words || (left.state === "open" && entry.state !== "open"))
			) {
				const prefix = entry.id.includes("_") ? entry.id.slice(0, entry.id.indexOf("_")) : "ent";
				const nextId = newEntryId(prefix);
				const renamed = this.#opts.rekey ? this.#opts.rekey(entry, nextId) : { ...entry, id: nextId };
				if (entry.state === "open") {
					const { prior: _prior, holder: _holder, ...rest } = renamed;
					carried = { ...rest, id: nextId, state: "returned", reason: entry.reason ?? "It was not saved" };
				} else {
					carried = { ...renamed, id: nextId };
				}
			}
			if (!carried) continue;
			if (this.#sentIds.has(entry.id) || carried.state === "confirmed") CARRIED_SENT.add(carried);
			const grp = groupOfId.get(entry.id);
			if (grp) {
				let list = grouped.get(grp);
				if (!list) {
					list = [];
					grouped.set(grp, list);
				}
				list.push(carried);
			} else {
				standalone.push([carried]);
			}
		}
		const result: Entry[][] = [];
		for (const list of grouped.values()) result.push(list.sort(entryOrder));
		for (const list of standalone) result.push(list);
		result.sort((a, b) => entryOrder(a[0]!, b[0]!));
		return result;
	}

	carryOver(): readonly Entry[] {
		return this.carryOverGroups().flat().sort(entryOrder);
	}

	mayHaveBeenSent(id: string): boolean {
		return this.#sentIds.has(id);
	}

	/** True if this holder's localStorage place is gone or marked over. */
	get placeGone(): boolean {
		return this.#placeGone || this.#isPlaceGone();
	}

	/** Synchronously checks whether this holder's place is still alive; ends it by conflict and returns false if gone (Rule 2). */
	checkPlace(): boolean {
		return !this.#ended && !this.#endIfPlaceGone();
	}

	markSent(ids: readonly string[]): void {
		for (const id of ids) this.#sentIds.add(id);
	}

	onClaimed(listener: (entries: readonly Entry[]) => void): () => void {
		this.#claimListeners.add(listener);
		return () => void this.#claimListeners.delete(listener);
	}

	#notifyEntries(): void {
		this.#entriesCache = undefined;
		for (const fn of [...this.#entryListeners]) fn();
	}

	#emitClaimed(entries: readonly Entry[]): void {
		if (entries.length === 0) return;
		for (const fn of [...this.#claimListeners]) fn(entries);
	}

	#updateStatus(): void {
		let staleDirty = false;
		let ownDirty = false;
		let anyFailed = this.#readFailed;
		for (const group of this.#dirtyGroups) {
			if (group.stale) {
				staleDirty = true;
				anyFailed = true;
			}
			for (const op of group.ops.values()) {
				if (op.entry && !op.entry.theirs && op.entry.state !== "confirmed") ownDirty = true;
			}
		}
		this.persisted.set(!anyFailed && !staleDirty);
		this.atRisk.set(anyFailed && ownDirty);
		this.#opts.onStatusChange?.();
	}

	#isDirty(id: string): boolean {
		for (const group of this.#dirtyGroups) if (group.ops.has(id)) return true;
		return false;
	}

	#groupHasWork(group: DirtyGroup): boolean {
		return group.ops.size > 0 || (group.deleteHolderRows?.size ?? 0) > 0;
	}

	#isFullDiskHeldId(id: string): boolean {
		for (const hold of this.#fullDiskHolds.values()) {
			if (hold.entryIds.has(id)) return true;
		}
		return false;
	}

	#allDirtyMirrorOps(): MirrorOp[] {
		const byId = new Map<string, MirrorOp>();
		for (const group of this.#dirtyGroups) {
			if (group.rollbackOnFail) continue;
			for (const op of group.ops.values()) {
				// Entries still held under a deferred full-disk claim remain safely in the dead holder's DB row / copy
				// (which stays marked "over" until Take commits); never mirror them under our holder id before Take deletes the old row.
				if (this.#isFullDiskHeldId(op.id)) continue;
				const expected = this.#base.get(op.id) ?? null;
				byId.set(
					op.id,
					op.entry
						? { op: "put", entry: op.entry, expected }
						: { op: "remove", id: op.id, rev: op.rev, lastBy: this.id, expected },
				);
			}
		}
		return [...byId.values()];
	}

	#isPlaceGone(): boolean {
		if (!this.#device) return false;
		if (this.#copyKeyCreated) return !this.#device.hasCopyKey(this.address, this.id);
		return this.#device.isMarkedOver(this.address, this.id);
	}

	/** Rule 2: if our localStorage key was deleted or marked over, end this holder immediately. */
	#endIfPlaceGone(): boolean {
		if (!this.#device || this.#ended) return false;
		if (!this.#isPlaceGone()) return false;
		this.#placeGone = true;
		void this.#end("conflict");
		return true;
	}

	/**
	 * On wake/show, if our place is gone while an IDB transaction is in flight, stop further writes/copies
	 * immediately and end on the next microtask so any `tx.oncomplete` queued while frozen records its
	 * committed ops before carry-over snapshots what never left memory.
	 */
	#endIfPlaceGoneOnWake(): boolean {
		if (!this.#device || this.#ended) return false;
		if (!this.#isPlaceGone()) return false;
		this.#placeGone = true;
		const hasInFlight = [...this.#dirtyGroups].some((g) => g.inFlight);
		if (!hasInFlight) {
			void this.#end("conflict");
		} else {
			queueMicrotask(() => {
				if (!this.#ended) void this.#end("conflict");
			});
		}
		return true;
	}

	#markWrittenOrCopied(): void {
		this.#hasWrittenOrCopied = true;
		const abort = this.#abortOpenPrune;
		if (abort) {
			this.#abortOpenPrune = undefined;
			abort();
		}
	}

	#mirrorAllDirty(): boolean {
		if (!this.#device) return false;
		if (this.#ended) {
			if (this.#isPlaceGone()) {
				this.#placeGone = true;
				return false;
			}
		} else if (this.#endIfPlaceGone()) {
			return false;
		}
		const ops = this.#allDirtyMirrorOps();
		if (ops.length === 0) return true;
		if (this.#device.saveCopy(this.address, this.id, ops, { requireKey: this.#copyKeyCreated })) {
			if (this.#device.hasCopyKey(this.address, this.id)) this.#copyKeyCreated = true;
			this.#copyHasContent = true;
			this.#markWrittenOrCopied();
			for (const op of ops) {
				if (op.op === "put") this.#markLeftMemory(op.entry.id, op.entry.rev, op.entry);
				else this.#markLeftMemory(op.id, op.rev);
			}
			return true;
		}
		return false;
	}

	#flushAllTimersNow(): void {
		for (const group of [...this.#dirtyGroups]) {
			if (!group.inFlight && group.timer !== undefined && !group.stale) {
				clearTimeout(group.timer);
				group.timer = undefined;
				this.#startGroup(group);
			}
		}
	}

	async #checkLockStillHeld(): Promise<void> {
		if (this.#ended || !this.#lock) return;
		try {
			const held = await this.#lock.isHeld();
			if (!held && !this.#ended) await this.#end("lock_lost");
		} catch {
			// Ignore transient lock query errors.
		}
	}

	async #start(): Promise<void> {
		if (!this.#device) return;
		// Rule 2: acquire our own unique holder lock FIRST, before awaiting waitFor or writing any DB row,
		// so no other window can ever see our DB row while our lock is not yet held.
		let resolveLock!: () => void;
		this.#lockReady = new Promise<void>((resolve) => {
			resolveLock = resolve;
		});
		try {
			this.#lock = await this.#device.acquireLock(this.address, this.id, () => {
				if (!this.#ended) void this.#end("lock_lost");
			});
		} finally {
			resolveLock();
		}
		if (this.#ended) {
			this.#lock?.release();
			return;
		}
		// Announce so already-open tabs on this address notice our lock and watch it.
		this.#device.announce(this.address);
		if (this.#opts.waitFor) {
			try {
				await this.#opts.waitFor;
			} catch {
				// Proceed even if awaited close rejected.
			}
		}
		if (this.#ended) return;
		// Flush carried-over dirty groups right away (with ensureRow) instead of waiting behind openHolder.
		for (const group of [...this.#dirtyGroups]) {
			if (!group.inFlight && group.timer === undefined && this.#groupHasWork(group)) this.#startGroup(group);
		}
		try {
			await withTimeout(this.#syncAndClaim(true), this.#opts.openTimeoutMs, "Outbox initial load timed out");
		} catch {
			this.#readFailed = true;
			this.#updateStatus();
			this.#scheduleSyncRetry();
		}
		if (!this.#ended) {
			for (const group of [...this.#dirtyGroups]) {
				if (!group.inFlight && group.timer === undefined && this.#groupHasWork(group)) this.#startGroup(group);
			}
		}
	}

	#scheduleSyncRetry(): void {
		if (this.#ended || this.#syncRetryTimer !== undefined) return;
		this.#syncRetryTimer = setTimeout(() => {
			this.#syncRetryTimer = undefined;
			if (this.#ended) return;
			if (this.#syncInFlight) {
				this.#syncAgain = true;
				return;
			}
			void this.#syncAndClaim(!this.#holderRowWritten);
		}, Math.max(20, this.#opts.retryMs));
	}

	async #syncAndClaim(isInitial: boolean): Promise<void> {
		if (this.#ended || !this.#device) return;
		if (this.#syncInFlight) {
			this.#syncAgain = true;
			await this.#syncInFlight;
			return;
		}
		this.#syncAgain = false;
		const run = this.#doSyncAndClaim(isInitial).finally(() => {
			if (this.#syncInFlight === run) this.#syncInFlight = undefined;
			if (this.#syncAgain && !this.#ended) {
				this.#syncAgain = false;
				if (this.#readFailed) this.#scheduleSyncRetry();
				else {
					queueMicrotask(() => {
						if (!this.#ended) void this.#syncAndClaim(false);
					});
				}
			}
		});
		this.#syncInFlight = run;
		await run;
	}

	async #readAddressSnapshot(): Promise<AddressSnapshot | undefined> {
		if (!this.#device) return undefined;
		try {
			if (!this.#holderRowWritten) {
				try {
					const snapshot = await withTimeout(
						this.#device.openHolder(this.address, this.id, {
							checkPlace: this.#copyKeyCreated,
							canPruneRemoved: () => !this.#hasWrittenOrCopied,
							isEnded: () => this.#endedAbruptly(),
							onPruneStarted: (abort) => {
								this.#abortOpenPrune = abort;
								return () => {
									if (this.#abortOpenPrune === abort) this.#abortOpenPrune = undefined;
								};
							},
						}),
						this.#opts.runTimeoutMs,
						"Outbox open timed out",
					);
					if (snapshot.holderGone) {
						await this.#end("conflict");
						return undefined;
					}
					this.#holderRowWritten = true;
					return snapshot;
				} catch (error) {
					if (!isQuotaError(error)) throw error;
					const snapshot = await withTimeout(
						this.#device.readAddress(this.address),
						this.#opts.runTimeoutMs,
						"Outbox read timed out",
					);
					this.#readFailed = true;
					this.#scheduleSyncRetry();
					return snapshot;
				}
			}
			return await withTimeout(
				this.#device.readAddress(this.address),
				this.#opts.runTimeoutMs,
				"Outbox read timed out",
			);
		} catch {
			this.#readFailed = true;
			this.#updateStatus();
			this.#scheduleSyncRetry();
			return undefined;
		}
	}

	#observeSnapshot(rows: readonly RawRow[]): boolean {
		let ownRowPresent = false;
		for (const row of rows) {
			if (isHolderRow(row) && row.holderId === this.id) ownRowPresent = true;
			if (isValidEntry(row) || isRemovedRow(row)) {
				this.#opts.clock.observe(row.rev);
				if (isValidEntry(row)) this.#seq.observe(row.seq);
			}
		}
		return ownRowPresent;
	}

	#recoverOwnRows(rows: readonly RawRow[]): void {
		const recovered = rows.filter(
			(row): row is Entry & RawRow =>
				isValidEntry(row) &&
				row.holder === this.id &&
				!this.#entries.has(row.id) &&
				!this.#isDirty(row.id) &&
				!this.#base.has(row.id),
		);
		this.#adoptEntries(recovered);
	}

	#collectOtherHolderIds(snapshot: AddressSnapshot): Set<string> {
		const otherIds = new Set<string>();
		for (const row of snapshot.rows) {
			if (isHolderRow(row) && row.holderId !== this.id) otherIds.add(row.holderId);
			else if (isValidEntry(row) && row.holder && row.holder !== this.id) otherIds.add(row.holder);
		}
		for (const copy of snapshot.copies) {
			if (copy.holderId !== this.id) otherIds.add(copy.holderId);
		}
		for (const overId of snapshot.overHolders ?? []) {
			if (overId !== this.id) otherIds.add(overId);
		}
		return otherIds;
	}

	async #claimOrWatchOthers(
		otherIds: ReadonlySet<string>,
		held: ReadonlySet<string> | undefined,
	): Promise<void> {
		if (this.#phase !== "open") return;
		// Without Web Locks (plain HTTP), only a fresh open (`!afterConflict`) claims everything once,
		// so two open tabs never ping-pong after one ends by conflict.
		if (held === undefined) {
			if (this.#initialClaimDone) return;
			this.#initialClaimDone = true;
			if (this.#opts.afterConflict) {
				const own = this.#opts.claimOwnId;
				if (own && otherIds.has(own) && !this.#fullDiskHolds.has(own) && !this.#opts.isOwnActiveHolder?.(own)) {
					await this.#claimOne(own);
				}
				return;
			}
		} else {
			this.#initialClaimDone = true;
		}
		const deferredFullDisk: { oldHolderId: string; res: Extract<ClaimDeadResult, { fullDisk: true }> }[] = [];
		let unendedDeadHolder = false;
		try {
			for (const otherId of otherIds) {
				if (this.#phase !== "open") return;
				if (this.#fullDiskHolds.has(otherId)) continue;
				if (held === undefined && this.#opts.isOwnActiveHolder?.(otherId)) continue;
				if (held !== undefined && held.has(otherId)) {
					this.#watchOther(otherId);
				} else {
					await this.#claimOne(otherId, { deferFullDisk: deferredFullDisk });
					// On plain HTTP (no Web Locks to prove a dead holder gone), skip adopting deferred full-disk
					// claims if any dead holder in this pass still has a live place in localStorage.
					if (held === undefined && this.#device?.hasCopyKey(this.address, otherId)) unendedDeadHolder = true;
				}
			}
			// Rule 2: adopt full-disk claims only when every dead holder in this pass was ended;
			// if any dead holder still has a live place (both IDB and localStorage full), wait for retry.
			if (!unendedDeadHolder) {
				for (const item of deferredFullDisk.splice(0)) {
					if (this.#ended) item.res.releaseLock();
					else this.#adoptFullDiskClaim(item.oldHolderId, item.res);
				}
			}
		} finally {
			for (const item of deferredFullDisk) item.res.releaseLock();
		}
	}

	async #doSyncAndClaim(_isInitial: boolean): Promise<void> {
		if (this.#ended || !this.#device) return;
		const removalEpoch = this.#removalEpoch;
		// Rule 2: with Web Locks (or when holding deferred full-disk claims on plain HTTP),
		// if our own localStorage place is already gone or marked over, end immediately without waiting on IDB.
		const heldBefore = await this.#device.heldHolders(this.address);
		if (this.#ended) return;
		if ((heldBefore !== undefined || this.#fullDiskHolds.size > 0) && this.#isPlaceGone()) {
			this.#placeGone = true;
			await this.#end("conflict");
			return;
		}
		const snapshot = await this.#readAddressSnapshot();
		if (!snapshot || this.#ended) return;

		if (this.#holderRowWritten) this.#readFailed = false;
		if (snapshot.corrupt.length > 0) this.#mergeCorruptErrors(snapshot.corrupt);

		const held = await this.#device.heldHolders(this.address);
		if (this.#ended) return;

		// Rule 2: with Web Locks, a broadcast checks our own place (key/"over" mark and DB row) immediately and ends if it is gone.
		const ownRowPresent = this.#observeSnapshot(snapshot.rows);
		if (held !== undefined && (this.#isPlaceGone() || (this.#holderRowWritten && !ownRowPresent))) {
			this.#placeGone = true;
			await this.#end("conflict");
			return;
		}

		if (this.#removalEpoch === removalEpoch) {
			this.#applyReturnedFromRows(snapshot.rows, snapshot.copies);
			this.#recoverOwnRows(snapshot.rows);
		} else {
			this.#syncAgain = true;
		}

		const otherIds = this.#collectOtherHolderIds(snapshot);
		await this.#claimOrWatchOthers(otherIds, held);
		if (this.#ended) return;

		await this.#refreshOtherCount();
		if (this.#readFailed && !this.#ended) this.#scheduleSyncRetry();
		this.#updateStatus();
	}

	#applyReturnedFromRows(rows: readonly RawRow[], copies?: readonly { readonly ops: readonly MirrorOp[] }[]): void {
		const copyRemovedRev = new Map<string, number>();
		if (copies) {
			for (const copy of copies) {
				for (const op of copy.ops) {
					if (op.op === "remove") {
						const prev = copyRemovedRev.get(op.id);
						if (prev === undefined || op.rev > prev) copyRemovedRev.set(op.id, op.rev);
					}
				}
			}
		}
		const returnedInDb = new Set<string>();
		let changed = false;
		for (const row of rows) {
			if (!isValidEntry(row) || row.state !== "returned") continue;
			const remRev = copyRemovedRev.get(row.id);
			if (remRev !== undefined && remRev > row.rev) continue;
			returnedInDb.add(row.id);
			this.#opts.clock.observe(row.rev);
			this.#seq.observe(row.seq);
			if (this.#isDirty(row.id)) continue;
			const base = this.#base.get(row.id);
			if (base && base.lastBy === this.id && row.rev <= base.rev && !this.#entries.has(row.id)) continue;
			if (base && base.lastBy === row.lastBy && row.rev < base.rev) continue;
			this.#base.set(row.id, { lastBy: row.lastBy, rev: row.rev });
			this.#markLeftMemory(row.id, row.rev, row);
			const cur = this.#entries.get(row.id);
			if (!cur || cur.rev !== row.rev || cur.lastBy !== row.lastBy) {
				this.#entries.set(row.id, row);
				changed = true;
			}
		}
		for (const [id, entry] of [...this.#entries]) {
			if (entry.state === "returned" && !returnedInDb.has(id) && !this.#isDirty(id)) {
				this.#entries.delete(id);
				this.#base.delete(id);
				this.#leftContent.delete(id);
				changed = true;
			}
		}
		if (changed) this.#notifyEntries();
	}

	#watchOther(otherHolderId: string): void {
		if (this.#ended || !this.#device || this.#watchedHolders.has(otherHolderId)) return;
		const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
		let stopped = false;
		const stop = () => {
			stopped = true;
			controller?.abort();
		};
		this.#watchedHolders.set(otherHolderId, stop);
		void this.#claimOne(otherHolderId, { wait: true, ...(controller && { signal: controller.signal }) })
			.then(async () => {
				if (this.#watchedHolders.get(otherHolderId) === stop) this.#watchedHolders.delete(otherHolderId);
				if (stopped || this.#ended) return;
				await this.#refreshOtherCount();
				// Pick up any interrupted claims (e.g. an "over" mark the dead holder left mid-claim).
				if (!this.#ended) void this.#syncAndClaim(false);
			})
			.catch(() => {
				if (this.#watchedHolders.get(otherHolderId) === stop) this.#watchedHolders.delete(otherHolderId);
				if (!stopped && !this.#ended) this.#scheduleSyncRetry();
			});
	}

	/** Adopts entries already persisted in DB for this holder (used for both dead-holder claims and own-row recovery). */
	#adoptEntries(entries: readonly Entry[], extraReturnedRows?: readonly RawRow[]): Entry[] {
		const taken: Entry[] = [];
		let adoptedAny = false;
		for (const entry of entries) {
			this.#opts.clock.observe(entry.rev);
			this.#seq.observe(entry.seq);
			if (this.#isDirty(entry.id)) continue;
			this.#base.set(entry.id, { lastBy: entry.lastBy, rev: entry.rev });
			this.#markLeftMemory(entry.id, entry.rev, entry);
			this.#entries.set(entry.id, entry);
			adoptedAny = true;
			if (entry.state === "pending" || entry.state === "confirmed") {
				this.#sentIds.add(entry.id);
				taken.push(entry);
			}
		}
		if (adoptedAny) this.#entriesCache = undefined;
		// Rule 2: take claimed entries into the session BEFORE notifying general entries listeners.
		if (taken.length > 0) this.#emitClaimed(taken.sort(entryOrder));
		if (extraReturnedRows) this.#applyReturnedFromRows(extraReturnedRows);
		if (adoptedAny) this.#notifyEntries();
		return taken;
	}

	#adoptFullDiskClaim(oldHolderId: string, res: Extract<ClaimDeadResult, { fullDisk: true }>): Entry[] {
		if (this.#ended || this.#fullDiskHolds.has(oldHolderId)) {
			res.releaseLock();
			return [];
		}
		this.#markWrittenOrCopied();
		// Rule 2: keep the old holder's lock held until the claim is stored, settled, or closed.
		const dbIds = new Set<string>();
		for (const [id, expected] of res.expectedById) {
			if (expected !== null) dbIds.add(id);
		}
		const hold: FullDiskHold = {
			oldHolderId,
			entryIds: new Set([...res.claimed.map((e) => e.id), ...(res.removed ?? []).map((r) => r.id)]),
			dbIds,
			releaseLock: res.releaseLock,
		};
		this.#fullDiskHolds.set(oldHolderId, hold);
		const group: DirtyGroup = {
			ops: new Map(),
			stale: true,
			inFlight: false,
			onlyTypingOpen: false,
			waiters: [],
			...(res.hasHolderRow !== false && { deleteHolderRows: new Set([oldHolderId]) }),
		};
		const taken: Entry[] = [];
		for (const entry of res.claimed) {
			this.#opts.clock.observe(entry.rev);
			this.#seq.observe(entry.seq);
			this.#base.set(entry.id, res.expectedById.get(entry.id) ?? null);
			this.#markLeftMemory(entry.id, entry.rev, entry);
			this.#entries.set(entry.id, entry);
			group.ops.set(entry.id, { id: entry.id, rev: entry.rev, entry });
			if (entry.state === "pending" || entry.state === "confirmed") {
				this.#sentIds.add(entry.id);
				taken.push(entry);
			}
		}
		for (const rem of res.removed ?? []) {
			this.#opts.clock.observe(rem.rev);
			this.#base.set(rem.id, res.expectedById.get(rem.id) ?? null);
			this.#entries.delete(rem.id);
			group.ops.set(rem.id, { id: rem.id, rev: rem.rev, checkCas: true });
		}
		if (this.#groupHasWork(group)) {
			this.#dirtyGroups.add(group);
			this.#scheduleGroupRetry(group);
		}
		this.#entriesCache = undefined;
		if (taken.length > 0) this.#emitClaimed(taken);
		this.#notifyEntries();
		this.#updateStatus();
		return taken;
	}

	async #claimOne(
		oldHolderId: string,
		options?: {
			wait?: boolean;
			signal?: AbortSignal;
			deferFullDisk?: { oldHolderId: string; res: Extract<ClaimDeadResult, { fullDisk: true }> }[];
		},
	): Promise<Entry[]> {
		if (this.#ended || !this.#device || this.#fullDiskHolds.has(oldHolderId)) return [];
		let res: ClaimDeadResult;
		try {
			res = await this.#device.claimDeadHolder(this.address, this.id, oldHolderId, this.#opts.clock, {
				...(options?.wait !== undefined && { wait: options.wait }),
				...(options?.signal && { signal: options.signal }),
				timeoutMs: this.#opts.runTimeoutMs,
				ensureRow: !this.#holderRowWritten,
				checkPlace: this.#copyKeyCreated,
			});
		} catch {
			if (!this.#ended) {
				this.#readFailed = true;
				this.#updateStatus();
				this.#scheduleSyncRetry();
			}
			return [];
		}
		if (this.#ended) {
			if (!res.ok && "fullDisk" in res && res.fullDisk) res.releaseLock();
			return [];
		}
		if (!res.ok && "holderGone" in res) {
			this.#placeGone = true;
			void this.#end("conflict");
			return [];
		}
		if (res.ok) {
			if (res.rowWritten) {
				this.#holderRowWritten = true;
				this.#markWrittenOrCopied();
			}
			if (res.claimed.length > 0) this.#markWrittenOrCopied();
			return this.#adoptEntries(res.claimed, res.rows);
		}
		if ("fullDisk" in res && res.fullDisk) {
			if (options?.deferFullDisk) {
				options.deferFullDisk.push({ oldHolderId, res });
				return [];
			}
			// Outside a batch pass (e.g. #watchOther wake), end any other free dead holders first before adopting.
			const extra: { oldHolderId: string; res: Extract<ClaimDeadResult, { fullDisk: true }> }[] = [{ oldHolderId, res }];
			try {
				const [snapshot, held] = await Promise.all([
					withTimeout(this.#device.readAddress(this.address), this.#opts.runTimeoutMs, "Outbox read timed out"),
					this.#device.heldHolders(this.address),
				]);
				if (!this.#ended && held !== undefined) {
					for (const otherId of this.#collectOtherHolderIds(snapshot)) {
						if (this.#ended) break;
						if (otherId === oldHolderId || this.#fullDiskHolds.has(otherId) || held.has(otherId)) continue;
						this.#watchedHolders.get(otherId)?.();
						this.#watchedHolders.delete(otherId);
						await this.#claimOne(otherId, { deferFullDisk: extra });
					}
				}
			} catch {
				// Proceed with adopting the held claim on read failure.
			}
			let taken: Entry[] = [];
			for (const item of extra.splice(0)) {
				if (this.#ended) item.res.releaseLock();
				else taken = taken.concat(this.#adoptFullDiskClaim(item.oldHolderId, item.res));
			}
			return taken;
		}
		// Lock was still held during immediate (non-waiting) claim: watch it in FIFO order.
		if (!options?.wait) this.#watchOther(oldHolderId);
		return [];
	}

	async #refreshOtherCount(): Promise<void> {
		if (this.#ended || !this.#device) return;
		try {
			const [snapshot, held] = await Promise.all([
				withTimeout(this.#device.readAddress(this.address), this.#opts.runTimeoutMs, "Outbox count read timed out"),
				this.#device.heldHolders(this.address),
			]);
			if (this.#ended) return;
			const counted = new Set<string>();
			for (const row of snapshot.rows) {
				if (
					isValidEntry(row) &&
					row.holder &&
					row.holder !== this.id &&
					(!held || held.has(row.holder)) &&
					!row.theirs &&
					row.state !== "confirmed" &&
					row.state !== "open"
				) {
					counted.add(row.id);
				}
			}
			for (const copy of snapshot.copies) {
				if (copy.holderId === this.id) continue;
				if (held && !held.has(copy.holderId)) continue;
				for (const op of copy.ops) {
					if (op.op === "put" && !op.entry.theirs && op.entry.state !== "confirmed" && op.entry.state !== "open") {
						counted.add(op.entry.id);
					} else if (op.op === "remove") {
						counted.delete(op.id);
					}
				}
			}
			this.otherCount.set(counted.size);
		} catch {
			// Best-effort count update.
		}
	}

	/** Single path to finish one full-device claim hold (clean up dead copy, optionally keep the lock held until stored/closed). */
	#releaseFullDiskHold(oldHolderId: string, options?: { keepLock?: boolean }): void {
		const hold = this.#fullDiskHolds.get(oldHolderId);
		if (!hold) return;
		this.#device?.finishClaimCopy(this.address, hold.oldHolderId);
		if (!options?.keepLock) {
			hold.releaseLock();
			this.#fullDiskHolds.delete(oldHolderId);
		}
	}

	#checkFullDiskHolds(): void {
		for (const [oldHolderId, hold] of [...this.#fullDiskHolds]) {
			let hasPendingDeleteRow = false;
			for (const group of this.#dirtyGroups) {
				if (group.deleteHolderRows?.has(oldHolderId)) {
					hasPendingDeleteRow = true;
					break;
				}
			}
			let hasPendingEntry = false;
			for (const id of hold.entryIds) {
				if (this.#isDirty(id) && (this.#entries.has(id) || hold.dbIds.has(id))) {
					hasPendingEntry = true;
					break;
				}
			}
			if (!hasPendingDeleteRow && !hasPendingEntry) {
				this.#releaseFullDiskHold(oldHolderId);
			}
		}
	}

	/** Merges corrupt-row errors from a snapshot without clobbering transition errors or resurrecting dismissed ones (Rule 7). */
	#mergeCorruptErrors(corrupt: readonly OutboxError[]): void {
		const prev = this.errors.get();
		const byId = new Map(prev.map((e) => [e.id, e]));
		let changed = false;
		for (const err of corrupt) {
			if (this.#dismissedErrors.has(err.id) || byId.has(err.id)) continue;
			byId.set(err.id, err);
			this.#opts.onError?.(err);
			changed = true;
		}
		if (changed) {
			this.errors.set([...byId.values()]);
			this.#opts.onStatusChange?.();
		}
	}

	/** Records a Rule 7 per-entry error without stopping other entries or the document. */
	#recordError(error: OutboxError): void {
		console.error(`pika: outbox error on ${error.id}:`, error.reason);
		this.#dismissedErrors.delete(error.id);
		const prev = this.errors.get();
		const next = [...prev.filter((e) => e.id !== error.id), error];
		this.errors.set(next);
		this.#opts.onError?.(error);
		this.#opts.onStatusChange?.();
	}

	/** Dismisses a listed Rule 7 per-entry error after the owner lets go of it. */
	dismissError(id: string): void {
		this.#dismissedErrors.add(id);
		const prev = this.errors.get();
		const next = prev.filter((e) => e.id !== id);
		if (next.length !== prev.length) this.errors.set(next);
		this.#opts.onDismissError?.(id);
		this.#opts.onStatusChange?.();
	}

	/** Empties this holder's entries, pending dirty writes, full-device claim holds, and localStorage copy. */
	clearAll(options?: { keepRemovals?: boolean }): void {
		const keptRemovalIds = new Set<string>();
		for (const group of [...this.#dirtyGroups]) {
			if (options?.keepRemovals) {
				for (const [id, op] of [...group.ops]) {
					if (op.entry) group.ops.delete(id);
					else keptRemovalIds.add(id);
				}
				group.deleteHolderRows = undefined;
				group.rollbackOnFail = undefined;
				if (group.ops.size > 0) continue;
			}
			if (group.timer !== undefined) clearTimeout(group.timer);
			for (const [ok] of group.waiters.splice(0)) ok();
			this.#dirtyGroups.delete(group);
		}
		for (const hold of this.#fullDiskHolds.values()) hold.releaseLock();
		this.#fullDiskHolds.clear();
		this.#entries.clear();
		this.#sentIds.clear();
		for (const id of [...this.#base.keys()]) {
			if (!keptRemovalIds.has(id)) this.#base.delete(id);
		}
		this.#leftContent.clear();
		this.#removalEpoch++;
		if (keptRemovalIds.size === 0) this.#clearEpoch++;
		this.#dismissedErrors.clear();
		if (this.errors.get().length > 0) this.errors.set([]);
		if (keptRemovalIds.size > 0) {
			// Mirror pending removals before removeAllAddress marks this holder over so a failed full-disk removeAll
			// never drops an earlier discard and resurrects the entry (Rule 4).
			this.#mirrorAllDirty();
		} else {
			this.#device?.clearCopy(this.address, this.id);
			this.#copyHasContent = false;
		}
		this.#notifyEntries();
		this.#updateStatus();
	}

	write(batch: HolderWriteBatch): Promise<void> {
		if (this.#ended) return Promise.reject(new Error(`Holder ${this.id} has ended`));
		const rawPuts = batch.put ?? [];
		const rawRemoves = batch.remove ?? [];
		if (rawPuts.length === 0 && rawRemoves.length === 0) return Promise.resolve();

		const now = Date.now();
		const validPuts: { entry: Entry; rev: number; checkCas: boolean }[] = [];
		const putIds = new Set<string>();

		for (const input of rawPuts) {
			const prev = this.#entries.get(input.id);
			const rev = input.rev !== undefined ? (this.#opts.clock.observe(input.rev), input.rev) : this.#opts.clock.next();
			const becomingPending = input.state === "pending" && prev?.state !== "pending";
			const seq = input.seq ?? (becomingPending ? this.#seq.next() : (prev?.seq ?? this.#seq.next()));
			this.#seq.observe(seq);
			const pendingAt = becomingPending
				? (input.pendingAt ?? now)
				: input.state === "pending"
					? (input.pendingAt ?? prev?.pendingAt ?? now)
					: (input.pendingAt ?? prev?.pendingAt);
			const { holder: _prevHolder, ...cleanInput } = input as HolderPut & { holder?: string };
			const candidate: Entry = {
				...cleanInput,
				v: 1,
				address: this.address,
				...(input.state !== "returned" ? { holder: this.id } : {}),
				lastBy: this.id,
				rev,
				seq,
				...(pendingAt !== undefined && { pendingAt }),
				at: input.at ?? prev?.at ?? now,
			};
			try {
				transition(prev, candidate, { holderId: this.id, mayHaveBeenSent: this.#sentIds.has(candidate.id) });
				validPuts.push({ entry: candidate, rev, checkCas: prev?.state === "returned" });
				putIds.add(candidate.id);
			} catch (error) {
				if (error instanceof OutboxTransitionError) {
					this.#recordError({
						id: error.entryId,
						address: this.address,
						words: candidate.words || prev?.words || "",
						reason: error.message,
					});
					continue;
				}
				throw error;
			}
		}

		const validRemoves: { id: string; rev: number; checkCas: boolean }[] = [];
		for (const remove of rawRemoves) {
			const prev = this.#entries.get(remove.id);
			if (!prev) continue;
			try {
				transition(prev, remove, {
					holderId: this.id,
					mayHaveBeenSent: this.#sentIds.has(remove.id),
					putIds,
				});
				validRemoves.push({ id: remove.id, rev: this.#opts.clock.next(), checkCas: prev.state === "returned" });
			} catch (error) {
				if (error instanceof OutboxTransitionError) {
					this.#recordError({
						id: error.entryId,
						address: this.address,
						words: prev.words,
						reason: error.message,
					});
					continue;
				}
				throw error;
			}
		}

		if (validPuts.length === 0 && validRemoves.length === 0) return Promise.resolve();
		this.#markWrittenOrCopied();

		const ops = new Map<string, DirtyOp>();
		let onlyTypingOpen = validRemoves.length === 0 && validPuts.length === 1;

		for (const { entry, rev, checkCas } of validPuts) {
			if (entry.state !== "open") onlyTypingOpen = false;
			if (!this.#base.has(entry.id)) this.#base.set(entry.id, null);
			this.#entries.set(entry.id, entry);
			ops.set(entry.id, { id: entry.id, rev, entry, ...(checkCas && { checkCas: true }) });
		}

		for (const { id, rev, checkCas } of validRemoves) {
			if (!this.#base.has(id)) this.#base.set(id, null);
			this.#entries.delete(id);
			this.#sentIds.delete(id);
			ops.set(id, { id, rev, ...(checkCas && { checkCas: true }) });
		}

		if (!this.#device) {
			this.#notifyEntries();
			return Promise.resolve();
		}

		// Rule 5: entries changed in one write stay together; a later change to one joins that group.
		const touched = new Set(ops.keys());
		const overlappingIdle: DirtyGroup[] = [];
		let blockedByInFlight: DirtyGroup | undefined;
		for (const group of this.#dirtyGroups) {
			let overlaps = false;
			for (const id of touched) {
				if (group.ops.has(id)) {
					overlaps = true;
					break;
				}
			}
			if (!overlaps) continue;
			if (group.inFlight) blockedByInFlight = group;
			else overlappingIdle.push(group);
		}

		const target: DirtyGroup =
			overlappingIdle[0] ?? {
				ops: new Map(),
				stale: false,
				inFlight: false,
				onlyTypingOpen,
				waiters: [],
			};
		if (!overlappingIdle[0]) this.#dirtyGroups.add(target);
		for (let i = 1; i < overlappingIdle.length; i++) {
			const other = overlappingIdle[i]!;
			if (other.timer !== undefined) clearTimeout(other.timer);
			for (const [id, op] of other.ops) {
				const existing = target.ops.get(id);
				if (!existing || op.rev > existing.rev) target.ops.set(id, op);
			}
			target.waiters.push(...other.waiters);
			if (other.deleteHolderRows) {
				target.deleteHolderRows ??= new Set();
				for (const hid of other.deleteHolderRows) target.deleteHolderRows.add(hid);
			}
			if (other.stale) target.stale = true;
			if (!other.onlyTypingOpen) target.onlyTypingOpen = false;
			this.#dirtyGroups.delete(other);
		}
		for (const [id, op] of ops) target.ops.set(id, op);
		if (!onlyTypingOpen) target.onlyTypingOpen = false;

		const hidden = this.#hidden || isHiddenNow();
		if (hidden || this.#copyHasContent) this.#mirrorAllDirty();
		this.#checkFullDiskHolds();
		this.#updateStatus();

		const done = new Promise<void>((resolve, reject) => {
			target.waiters.push([resolve, reject]);
			if (blockedByInFlight) return;
			if (target.stale && target.timer !== undefined && onlyTypingOpen) return;
			if (!hidden && target.onlyTypingOpen && this.#opts.openThrottleMs > 0) {
				target.timer ??= setTimeout(() => {
					target.timer = undefined;
					if (!this.#ended && this.#dirtyGroups.has(target)) this.#startGroup(target);
				}, this.#opts.openThrottleMs);
			} else {
				if (target.timer !== undefined) {
					clearTimeout(target.timer);
					target.timer = undefined;
				}
				this.#startGroup(target);
			}
		});
		this.#notifyEntries();
		return done;
	}

	/** Retries idle stale groups immediately once any write succeeds, so earlier entries flush to IDB as soon as storage recovers. */
	#retryStaleGroups(except?: DirtyGroup): void {
		for (const other of [...this.#dirtyGroups]) {
			if (other === except || !other.stale || other.inFlight) continue;
			this.#startGroup(other);
		}
	}

	#scheduleGroupRetry(group: DirtyGroup): void {
		if (this.#ended || group.timer !== undefined) return;
		group.timer = setTimeout(() => {
			group.timer = undefined;
			if (!this.#ended && this.#dirtyGroups.has(group)) this.#startGroup(group);
		}, this.#opts.retryMs);
	}

	#isBlockedByInFlight(group: DirtyGroup): boolean {
		for (const other of this.#dirtyGroups) {
			if (other === group || !other.inFlight) continue;
			for (const id of group.ops.keys()) {
				if (other.ops.has(id)) return true;
			}
		}
		return false;
	}

	#startGroup(group: DirtyGroup): void {
		if (!this.#device || group.inFlight || !this.#groupHasWork(group) || this.#isBlockedByInFlight(group)) return;
		if (group.timer !== undefined) {
			clearTimeout(group.timer);
			group.timer = undefined;
		}
		group.inFlight = true;
		group.run = this.#runGroup(group).finally(() => {
			group.inFlight = false;
			group.run = undefined;
			if (this.#ended) return;
			// Start any queued idle group (including a stale group whose retry timer already fired while blocked).
			for (const other of [...this.#dirtyGroups]) {
				if (!other.inFlight && other.timer === undefined && this.#groupHasWork(other)) {
					this.#startGroup(other);
				}
			}
		});
	}

	async #casWriteWithTrim(
		ops: readonly CasOp[],
		clearEpoch: number,
		onTxStarted?: () => void,
		onCommitted?: () => void,
		deleteHolderRows?: readonly string[],
		onQuotaRetry?: () => void,
	) {
		const send = (items: readonly CasOp[]) =>
			withTimeout(
				this.#device!.casWrite(this.address, this.id, items, {
					ensureRow: !this.#holderRowWritten,
					checkPlace: this.#copyKeyCreated,
					isEnded: () => this.#endedAbruptly() || this.#clearEpoch !== clearEpoch,
					...(deleteHolderRows && deleteHolderRows.length > 0 && { deleteHolderRows }),
					...(onTxStarted && { onTxStarted }),
					...(onCommitted && { onCommitted }),
				}),
				this.#opts.runTimeoutMs,
				"Outbox write timed out",
			);
		try {
			return await send(ops);
		} catch (error) {
			if (!this.#opts.trim || !isQuotaError(error)) throw error;
			let trimmedAny = false;
			const slim = ops.map((op) => {
				if (!op.entry) return op;
				const next = this.#opts.trim!(op.entry);
				if (!next) return op;
				trimmedAny = true;
				return { ...op, entry: next };
			});
			if (!trimmedAny) throw error;
			onQuotaRetry?.();
			const result = await send(slim);
			if (result.ok) {
				let changed = false;
				for (const item of slim) {
					if (item.entry && this.#entries.get(item.id)?.rev === item.rev) {
						this.#entries.set(item.id, item.entry);
						changed = true;
					}
				}
				if (changed) this.#notifyEntries();
			}
			return result;
		}
	}

	/** Single path for a Rule 4 entry CAS conflict (on a returned, removed, or externally changed row): ends nobody, refreshes rows, and keeps any new words as returned. */
	#onEntryConflict(
		group: DirtyGroup,
		conflictedId: string,
		snapshot: readonly DirtyOp[],
		waiters: [() => void, (error: unknown) => void][],
	): void {
		this.#dirtyGroups.delete(group);
		let changed = false;
		const rescued: HolderPut[] = [];
		const retryReturned = new Map<string, DirtyOp>();
		for (const op of snapshot) {
			if (op.id === conflictedId) {
				if (this.#entries.get(op.id)?.rev === op.rev || (!op.entry && !this.#entries.has(op.id))) {
					this.#entries.delete(op.id);
					changed = true;
				}
			} else if (op.entry && op.entry.state === "returned" && this.#base.get(op.id) == null) {
				const live = this.#entries.get(op.id);
				if (live && live.rev === op.rev && live.state === "returned") {
					retryReturned.set(op.id, op);
				}
			} else if (op.entry && op.entry.words.trim() && op.entry.state !== "returned" && op.entry.state !== "confirmed") {
				const live = this.#entries.get(op.id);
				if (live && live.rev === op.rev && live.state !== "returned" && live.state !== "confirmed") {
					rescued.push({
						id: op.entry.id,
						kind: op.entry.kind,
						...(op.entry.key !== undefined && { key: op.entry.key }),
						state: "returned",
						words: op.entry.words,
						data: op.entry.data,
						reason: op.entry.reason ?? "Another window changed this entry",
						at: op.entry.at,
					});
				}
			}
		}
		if (retryReturned.size > 0) {
			const nextGroup: DirtyGroup = {
				ops: retryReturned,
				stale: false,
				inFlight: false,
				onlyTypingOpen: false,
				waiters: [],
				...(group.deleteHolderRows && group.deleteHolderRows.size > 0 && { deleteHolderRows: new Set(group.deleteHolderRows) }),
			};
			this.#dirtyGroups.add(nextGroup);
			if (!this.#ended) this.#startGroup(nextGroup);
		}
		if (changed) this.#notifyEntries();
		if (rescued.length > 0) void this.write({ put: rescued }).catch(() => {});
		if (this.#dirtyGroups.size === 0) {
			this.#device?.clearCopy(this.address, this.id);
			this.#copyHasContent = false;
		}
		this.#checkFullDiskHolds();
		void this.#syncAndClaim(false);
		const err = new OutboxEntryConflictError(`Outbox entry conflict on ${conflictedId}`);
		for (const [, fail] of [...waiters, ...group.waiters.splice(0)]) fail(err);
		this.#updateStatus();
	}

	async #runGroup(group: DirtyGroup): Promise<void> {
		const clearEpoch = this.#clearEpoch;
		const dropOptimisticOpen = () => {
			const rb = group.rollbackOnFail;
			if (!rb) return;
			if (this.#entries.get(rb.id)?.rev === rb.rev) {
				this.#entries.delete(rb.id);
				this.#notifyEntries();
			}
		};
		if (!this.#lock) {
			await this.#lockReady;
			if (this.#phase === "ended" || this.#clearEpoch !== clearEpoch) {
				if (this.#clearEpoch === clearEpoch) {
					this.#dirtyGroups.delete(group);
					dropOptimisticOpen();
					this.#updateStatus();
				}
				for (const [, fail] of group.waiters.splice(0)) fail(CLAIM_LOST);
				return;
			}
		}
		if (this.#clearEpoch !== clearEpoch) return;
		const snapshot = [...group.ops.values()];
		const waiters = group.waiters.splice(0);
		const casOps: CasOp[] = snapshot.map((op) => ({
			id: op.id,
			expected: this.#base.get(op.id) ?? null,
			rev: op.rev,
			lastBy: this.id,
			...(op.entry && { entry: op.entry }),
			...(op.checkCas && { checkCas: true }),
		}));

		// Rule 2: before every write, check our localStorage key; gone means holder is over.
		if (this.#endIfPlaceGone()) {
			this.#dirtyGroups.delete(group);
			dropOptimisticOpen();
			this.#updateStatus();
			const err = group.rollbackOnFail ? CLAIM_LOST : new Error(`Outbox holder ${this.id} key is gone`);
			for (const [, fail] of [...waiters, ...group.waiters.splice(0)]) fail(err);
			return;
		}
		let txStarted = false;
		const deleteSet = new Set<string>(group.deleteHolderRows ?? []);
		for (const [oldHolderId, hold] of this.#fullDiskHolds) {
			for (const op of snapshot) {
				if (hold.entryIds.has(op.id)) {
					deleteSet.add(oldHolderId);
					break;
				}
			}
		}
		const deleteHolderRows = deleteSet.size > 0 ? [...deleteSet] : undefined;
		try {
			const result = await this.#casWriteWithTrim(
				casOps,
				clearEpoch,
				() => {
					txStarted = true;
				},
				() => {
					// Record left-memory synchronously as soon as IDB actually commits (`tx.oncomplete`),
					// never before commit (so a refused full-disk write never drops unstored entries).
					if (this.#clearEpoch !== clearEpoch) return;
					for (const op of snapshot) {
						this.#markLeftMemory(op.id, op.rev, op.entry);
					}
				},
				deleteHolderRows,
				() => {
					group.stale = true;
					this.#updateStatus();
				},
			);
			if (this.#clearEpoch !== clearEpoch) {
				for (const [ok] of waiters) ok();
				return;
			}
			if (!result.ok && "holderGone" in result) {
				// Rule 2: holder row is gone -> write is known NOT to have stored; end holder without marking leftMemory.
				this.#placeGone = true;
				this.#dirtyGroups.delete(group);
				dropOptimisticOpen();
				const err = group.rollbackOnFail ? CLAIM_LOST : new Error(`Outbox holder ${this.id} row is gone`);
				for (const [, fail] of [...waiters, ...group.waiters.splice(0)]) fail(err);
				this.#updateStatus();
				if (!this.#ended) void this.#end("conflict");
				return;
			}
			if (!result.ok && "entryConflict" in result) {
				this.#onEntryConflict(group, result.conflictedId, snapshot, waiters);
				return;
			}

			this.#holderRowWritten = true;
			group.rollbackOnFail = undefined;
			if (deleteHolderRows && group.deleteHolderRows) {
				for (const hid of deleteHolderRows) group.deleteHolderRows.delete(hid);
				if (group.deleteHolderRows.size === 0) group.deleteHolderRows = undefined;
			}
			for (const op of snapshot) {
				if (group.ops.get(op.id)?.rev === op.rev) group.ops.delete(op.id);
				if (!op.entry && !this.#entries.has(op.id) && !this.#isDirty(op.id)) {
					// Entry is removed and stored: its base and left-memory record go with it.
					this.#base.delete(op.id);
					this.#leftContent.delete(op.id);
					this.#removalEpoch++;
				} else {
					this.#base.set(op.id, { lastBy: this.id, rev: op.rev });
					this.#markLeftMemory(op.id, op.rev, op.entry);
				}
			}
			group.stale = false;
			if (!this.#groupHasWork(group)) this.#dirtyGroups.delete(group);
			if (this.#dirtyGroups.size === 0) {
				this.#device!.clearCopy(this.address, this.id);
				this.#copyHasContent = false;
			}
			this.#checkFullDiskHolds();
			this.#updateStatus();
			for (const [ok] of waiters) ok();
			if (!this.#ended) this.#retryStaleGroups();
		} catch (error) {
			if (this.#clearEpoch !== clearEpoch) {
				for (const [ok] of waiters) ok();
				return;
			}
			const timedOut = error instanceof Error && error.message === "Outbox write timed out";
			// Rule 2 (one holder): if claiming a shared `returned` entry as `open` was refused/aborted
			// (e.g. QuotaExceededError on full disk) or never submitted to IDB, roll back instead of
			// leaving two tabs optimistically holding the same entry in memory.
			if (group.rollbackOnFail && (!txStarted || !timedOut)) {
				const { id, rev, restore } = group.rollbackOnFail;
				this.#dirtyGroups.delete(group);
				if (this.#entries.get(id)?.rev === rev) {
					this.#entries.set(id, restore);
					this.#notifyEntries();
				}
				this.#updateStatus();
				for (const [, fail] of [...waiters, ...group.waiters.splice(0)]) fail(CLAIM_LOST);
				return;
			}
			// Rule 2: a write whose transaction started and whose result was never heard (timeout) counts as stored;
			// a timeout before the transaction started (silent DB open) or quota/abort is known not stored.
			if (txStarted && timedOut) {
				group.rollbackOnFail = undefined;
				for (const op of snapshot) this.#markLeftMemory(op.id, op.rev, op.entry);
			}
			group.stale = true;
			// If a newer idle group shares an id with this failed group, merge them so they stay atomic (Rule 5).
			for (const other of [...this.#dirtyGroups]) {
				if (other === group || other.inFlight) continue;
				let overlaps = false;
				for (const id of group.ops.keys()) {
					if (other.ops.has(id)) {
						overlaps = true;
						break;
					}
				}
				if (!overlaps) continue;
				if (other.timer !== undefined) clearTimeout(other.timer);
				for (const [id, op] of other.ops) {
					const cur = group.ops.get(id);
					if (!cur || op.rev > cur.rev) group.ops.set(id, op);
				}
				group.waiters.push(...other.waiters);
				if (other.deleteHolderRows) {
					group.deleteHolderRows ??= new Set();
					for (const hid of other.deleteHolderRows) group.deleteHolderRows.add(hid);
				}
				this.#dirtyGroups.delete(other);
			}
			if (this.#hidden || isHiddenNow() || this.#copyHasContent) this.#mirrorAllDirty();
			this.#updateStatus();
			for (const [, fail] of [...waiters, ...group.waiters.splice(0)]) fail(error);
			if (!this.#ended) this.#scheduleGroupRetry(group);
		}
	}

	put(entry: HolderPut): Promise<void> {
		return this.write({ put: [entry] });
	}

	#patch(ids: readonly string[], patch: (entry: Entry) => HolderPut): Promise<void> {
		const put: HolderPut[] = [];
		for (const id of ids) {
			const entry = this.#entries.get(id);
			if (entry) put.push(patch(entry));
		}
		return this.write({ put });
	}

	confirm(ids: readonly string[]): Promise<void> {
		return this.#patch(ids, (e) => ({ ...e, state: "confirmed", rev: undefined }));
	}

	giveBack(ids: readonly string[], reason: string, patch?: { data?: unknown; words?: string }): Promise<void> {
		return this.#patch(ids, (e) => ({
			...e,
			state: "returned",
			reason,
			...(patch?.data !== undefined && { data: patch.data }),
			...(patch?.words !== undefined && { words: patch.words }),
			rev: undefined,
		}));
	}

	letGo(ids: readonly string[], reason: { because: RemovalReason }): Promise<void> {
		return this.write({ remove: ids.map((id) => ({ id, because: reason.because })) });
	}

	/**
	 * Atomically claims a `returned` (`holder: undefined`) entry for "Correct it" (`state: "open"`) or "Discard" (`"removed"`).
	 * Losing a race returns `false` and refreshes `returned` entries without ending this holder (Rule 2).
	 */
	async claimReturned(
		id: string,
		next:
			| {
					readonly state: "open";
					readonly kind: string;
					readonly words: string;
					readonly data: unknown;
					readonly key?: string;
					readonly reason?: string;
					readonly prior: NonNullable<Entry["prior"]>;
					readonly at?: number;
			  }
			| "removed",
	): Promise<boolean> {
		if (this.#ended) return false;
		const existing = this.#entries.get(id);
		if (!existing || existing.state !== "returned") return false;
		const rev = this.#opts.clock.next();
		const entry: Entry | undefined =
			next === "removed"
				? undefined
				: {
						v: 1,
						id,
						address: this.address,
						kind: next.kind,
						...(next.key !== undefined && { key: next.key }),
						state: "open",
						holder: this.id,
						lastBy: this.id,
						rev,
						seq: existing.seq,
						words: next.words,
						data: next.data,
						at: next.at ?? existing.at,
						...(next.reason !== undefined && { reason: next.reason }),
						prior: next.prior,
					};

		try {
			transition(existing, entry ?? { id, because: "discarded" }, { holderId: this.id });
		} catch (error) {
			if (error instanceof OutboxTransitionError) {
				this.#recordError({ id: error.entryId, address: this.address, words: existing.words, reason: error.message });
				return false;
			}
			throw error;
		}

		if (!this.#device || this.#isDirty(id)) {
			if (next === "removed") {
				void this.write({ remove: [{ id, because: "discarded" }] }).catch(() => {});
			} else {
				void this.write({
					put: [
						{
							id,
							kind: next.kind,
							...(next.key !== undefined && { key: next.key }),
							state: "open",
							words: next.words,
							data: next.data,
							...(next.reason !== undefined && { reason: next.reason }),
							prior: next.prior,
							at: next.at ?? existing.at,
						},
					],
				}).catch(() => {});
			}
			return true;
		}

		if (this.#endIfPlaceGone()) return false;

		// Ensure CAS expected version is seeded from the returned entry if not already in #base.
		if (!this.#base.has(id)) this.#base.set(id, { lastBy: existing.lastBy, rev: existing.rev });

		// Optimistically update memory immediately for responsive UX; #runGroup handles CAS, conflict, trim, and rollback.
		this.#markWrittenOrCopied();
		if (entry) this.#entries.set(id, entry);
		else this.#entries.delete(id);

		const clearEpoch = this.#clearEpoch;
		let resolveClaim!: (ok: boolean) => void;
		const promise = new Promise<boolean>((resolve) => {
			resolveClaim = resolve;
		});
		const group: DirtyGroup = {
			ops: new Map([[id, { id, rev, checkCas: true, ...(entry && { entry }) }]]),
			stale: false,
			inFlight: false,
			onlyTypingOpen: false,
			waiters: [
				[
					() => resolveClaim(this.#clearEpoch === clearEpoch),
					(err) => resolveClaim(err !== CLAIM_LOST && !(err instanceof OutboxEntryConflictError) && !this.#ended && group.stale),
				],
			],
			...(entry && { rollbackOnFail: { id, rev, restore: existing } }),
		};
		this.#dirtyGroups.add(group);
		if (this.#hidden || isHiddenNow() || this.#copyHasContent) this.#mirrorAllDirty();
		this.#updateStatus();
		this.#notifyEntries();
		this.#startGroup(group);
		return promise;
	}

	async flush(): Promise<void> {
		if (!this.#device) return;
		for (const group of [...this.#dirtyGroups]) {
			if (group.timer !== undefined) {
				clearTimeout(group.timer);
				group.timer = undefined;
			}
			if (!group.inFlight && this.#groupHasWork(group)) this.#startGroup(group);
		}
		while (true) {
			const running = [...this.#dirtyGroups].flatMap((g) => (g.run ? [g.run] : []));
			if (running.length === 0) break;
			await Promise.allSettled(running);
		}
	}

	/** Stops watching/claiming other holders and synchronously mirrors dirty writes while a closed session finishes saving its final snapshot before `close()`. */
	stopWatching(): void {
		if (this.#phase === "open") this.#phase = "draining";
		for (const stop of this.#watchedHolders.values()) stop();
		this.#watchedHolders.clear();
		if (!this.#ended && this.#dirtyGroups.size > 0) {
			if (this.#isPlaceGone()) this.#placeGone = true;
			else this.#mirrorAllDirty();
		}
	}

	close(): Promise<void> {
		if (this.#ended && this.ended.get() !== "closed") {
			const carry = this.carryOverGroups();
			if (carry.length > 0 && this.#opts.reopenAndClose) {
				return this.#opts.reopenAndClose(carry);
			}
			return this.#closePromise ?? Promise.resolve();
		}
		return this.#end("closed");
	}

	async #end(reason: HolderEndReason): Promise<void> {
		if (this.#closePromise) return this.#closePromise;
		// For conflict / lock_lost / bfcache, tear down synchronously so a hidden/closing page
		// can immediately open a new holder and copy never-left-memory entries before the event returns.
		if (reason !== "closed") {
			this.#phase = "ended";
			this.#teardownSync(reason);
			this.#closePromise = Promise.resolve();
			return this.#closePromise;
		}
		this.#phase = "closing";
		this.#closePromise = this.#doClose();
		this.#opts.onClosing?.(this, this.#closePromise);
		return this.#closePromise;
	}

	#endedAbruptly(): boolean {
		const reason = this.ended.get();
		return reason !== undefined && reason !== "closed";
	}

	#teardownSync(reason: HolderEndReason): void {
		if (this.#syncRetryTimer !== undefined) {
			clearTimeout(this.#syncRetryTimer);
			this.#syncRetryTimer = undefined;
		}
		// Rule 2 & 5: on bfcache return or lock_lost this page ends the holder itself; mirror everything dirty
		// uniformly into its copy while its place is still alive, carrying over only what failed to mirror.
		if ((reason === "bfcache" || reason === "lock_lost") && this.#device && !this.#isPlaceGone() && this.#dirtyGroups.size > 0) {
			this.#mirrorAllDirty();
		}
		for (const stop of this.#stops.splice(0)) stop();
		for (const stop of this.#watchedHolders.values()) stop();
		this.#watchedHolders.clear();

		for (const group of this.#dirtyGroups) {
			if (group.timer !== undefined) clearTimeout(group.timer);
			for (const [, fail] of group.waiters.splice(0)) fail(new Error(`Holder ended (${reason})`));
		}

		for (const hold of this.#fullDiskHolds.values()) hold.releaseLock();
		this.#fullDiskHolds.clear();

		this.#lock?.release();
		this.#lock = undefined;

		this.ended.set(reason);
		this.#opts.onEnded?.(this);
		this.#opts.onStatusChange?.();
	}

	async #doClose(): Promise<void> {
		if (this.#syncRetryTimer !== undefined) {
			clearTimeout(this.#syncRetryTimer);
			this.#syncRetryTimer = undefined;
		}
		for (const stop of this.#watchedHolders.values()) stop();
		this.#watchedHolders.clear();

		let carryOnOver: readonly (readonly Entry[])[] = [];
		// Rule 2: a holder that closes first stores dirty groups (or writes its copy) and deletes its row + key if nothing is left behind.
		// Keep pagehide/visibilitychange listeners attached while awaiting flush so closing the tab mid-flush still mirrors dirty writes.
		if (this.#device) {
			if (this.#isPlaceGone()) this.#placeGone = true;
			if (!this.#placeGone && this.#dirtyGroups.size > 0) {
				// Mirror synchronously up front when our copy key already exists so a lost lock or tab close mid-flush has our copy.
				// If our copy key was never created (localStorage was full at open) and our holder row is in DB, flush first
				// so a deleted holder row is detected before creating a new localStorage key.
				if (this.#copyKeyCreated || !this.#holderRowWritten) this.#mirrorAllDirty();
				try {
					await this.flush();
				} catch {
					// Fall through to mirror below.
				}
				if (this.#isPlaceGone()) this.#placeGone = true;
				if (!this.#placeGone && this.#dirtyGroups.size > 0) {
					this.#mirrorAllDirty();
				}
			}
			if (this.#placeGone) {
				carryOnOver = this.carryOverGroups();
			} else {
				const hasOwnLive = [...this.#entries.values()].some((e) => e.holder === this.id);
				if (this.#dirtyGroups.size === 0 && !hasOwnLive) {
					if (this.#holderRowWritten) {
						await withTimeout(
							this.#device.closeHolder(this.address, this.id),
							this.#opts.runTimeoutMs,
							"Outbox close timed out",
						).catch(() => {});
					}
					if (this.#copyKeyCreated) {
						this.#device.deleteCopyKey(this.address, this.id);
						this.#copyHasContent = false;
					}
				}
			}
		}

		for (const stop of this.#stops.splice(0)) stop();

		for (const group of this.#dirtyGroups) {
			if (group.timer !== undefined) clearTimeout(group.timer);
			for (const [, fail] of group.waiters.splice(0)) fail(new Error("Holder ended (closed)"));
		}

		for (const hold of this.#fullDiskHolds.values()) hold.releaseLock();
		this.#fullDiskHolds.clear();

		this.#lock?.release();
		this.#lock = undefined;

		this.#phase = "ended";
		this.ended.set("closed");
		this.#opts.onEnded?.(this);
		this.#opts.onStatusChange?.();

		if (carryOnOver.length > 0 && this.#opts.reopenAndClose) {
			await this.#opts.reopenAndClose(carryOnOver);
		}
	}
}
