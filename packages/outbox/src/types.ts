/** Core types for the durable outbox. No React, no Yjs, no document kinds. */

export interface Store<T> {
	get(): T;
	subscribe(listener: () => void): () => void;
}
export interface WritableStore<T> extends Store<T> {
	set(value: T): void;
}

export function createStore<T>(initial: T): WritableStore<T> {
	let current = initial;
	const listeners = new Set<() => void>();
	return {
		get: () => current,
		set(next) {
			if (Object.is(current, next)) return;
			current = next;
			for (const fn of [...listeners]) fn();
		},
		subscribe(fn) {
			listeners.add(fn);
			return () => void listeners.delete(fn);
		},
	};
}

/** Four named lifecycle states for every kind; no flags beside them. */
export type EntryState = "open" | "pending" | "confirmed" | "returned";

/** The four ways a holder ends under Rule 2. */
export type HolderEndReason = "closed" | "lock_lost" | "bfcache" | "conflict";

/** Named reasons for removing an entry under Rule 3. */
export type RemovalReason =
	| "cancelled"
	| "kept by the server"
	| "contained in the snapshot"
	| "undone"
	| "discarded"
	| "refused without words";

export interface EntryPrior<D = unknown> {
	readonly words: string;
	readonly data: D;
	readonly reason?: string;
	readonly at: number;
}

export interface Entry<D = unknown> {
	readonly v: 1;
	readonly id: string;
	readonly address: string;
	readonly kind: string;
	readonly key?: string;
	readonly state: EntryState;
	/** Present on `open`, `pending`, and `confirmed`; omitted on `returned`. */
	readonly holder?: string;
	/** Holder id that wrote this revision, checked by CAS (Rule 4). */
	readonly lastBy: string;
	readonly rev: number;
	readonly seq: number;
	/** Set when an entry becomes `pending`, fixing send order (`pendingAt`, then `seq`, then `id`). */
	readonly pendingAt?: number;
	readonly words: string;
	readonly data: D;
	readonly at: number;
	readonly reason?: string;
	readonly prior?: EntryPrior<D>;
	readonly theirs?: true;
}

export interface RemovedRow {
	readonly v: 1;
	readonly address: string;
	readonly id: string;
	readonly rev: number;
	readonly lastBy: string;
	readonly removed: true;
	readonly at: number;
}

export type RawRow = Record<string, unknown> & {
	address?: string;
	id?: string;
	v?: number;
	rev?: number;
	lastBy?: string;
	holder?: string;
	removed?: boolean;
	at?: number;
};

export interface RowVersion {
	readonly lastBy: string;
	readonly rev: number;
}

export interface OutboxError {
	readonly id: string;
	readonly address: string;
	readonly words: string;
	readonly reason: string;
	readonly raw?: unknown;
}

export type HolderPut<D = unknown> = Omit<Entry<D>, "v" | "address" | "holder" | "lastBy" | "rev" | "seq" | "at"> & {
	readonly rev?: number;
	readonly seq?: number;
	readonly at?: number;
};

export type HolderRemove =
	| { readonly id: string; readonly because: RemovalReason }
	| { readonly id: string; readonly into: string };

export interface HolderWriteBatch {
	readonly put?: readonly HolderPut[];
	readonly remove?: readonly HolderRemove[];
}

export type MirrorOp =
	| { readonly op: "put"; readonly entry: Entry; readonly expected: RowVersion | null }
	| { readonly op: "remove"; readonly id: string; readonly rev: number; readonly lastBy: string; readonly expected: RowVersion | null };

export interface HolderCopy {
	readonly storageKey: string;
	readonly address: string;
	readonly holderId: string;
	readonly ops: readonly MirrorOp[];
}

export interface HolderRow {
	readonly v: 1;
	readonly address: string;
	readonly id: string;
	readonly kind: "holder";
	readonly holderId: string;
	readonly at: number;
}

export const holderRowId = (holderId: string): string => `\0holder:${holderId}`;

export interface CasOp {
	readonly id: string;
	readonly expected: RowVersion | null;
	readonly rev: number;
	readonly lastBy: string;
	readonly entry?: Entry;
	/** True when this op targets a holderless (`returned` or externally removed) row, checked via `lastBy`/`rev`. */
	readonly checkCas?: boolean;
}

export type CasResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly holderGone: true }
	| { readonly ok: false; readonly entryConflict: true; readonly conflictedId: string };

export interface LockHandle {
	release(): void;
	isHeld(): Promise<boolean>;
}

export interface AddressSnapshot {
	readonly rows: readonly RawRow[];
	readonly corrupt: readonly OutboxError[];
	readonly copies: readonly HolderCopy[];
	readonly overHolders?: readonly string[];
	readonly holderGone?: true;
}

export interface AddressListing {
	readonly address: string;
	readonly entries: readonly Entry[];
	readonly copyEntries: readonly Entry[];
}

export type ClaimDeadResult =
	| {
			readonly ok: true;
			readonly claimed: readonly Entry[];
			readonly rows: readonly RawRow[];
			readonly rowWritten?: boolean;
	  }
	| {
			readonly ok: false;
			readonly fullDisk: true;
			readonly claimed: readonly Entry[];
			readonly removed?: readonly { readonly id: string; readonly rev: number }[];
			readonly expectedById: ReadonlyMap<string, RowVersion | null>;
			readonly hasHolderRow?: boolean;
			readonly releaseLock: () => void;
	  }
	| { readonly ok: false; readonly holderGone: true }
	| { readonly ok: false; readonly fullDisk?: false };

export interface Device {
	readonly scope: string;
	acquireLock(address: string, holderId: string, onLost: () => void): Promise<LockHandle>;
	/** Returns held holder ids for `address`, or `undefined` when Web Locks are unavailable (plain HTTP). */
	heldHolders(address: string): Promise<ReadonlySet<string> | undefined>;
	/** Writes this holder's own row in the database, deletes `"removed"` rows if permitted and it is the only holder, and returns the snapshot. */
	openHolder(
		address: string,
		holderId: string,
		options?: {
			checkPlace?: boolean;
			canPruneRemoved?: () => boolean;
			isEnded?: () => boolean;
			onPruneStarted?: (abort: () => void) => () => void;
		},
	): Promise<AddressSnapshot>;
	/** Deletes this holder's own row in the database if it leaves no live entries behind. */
	closeHolder(address: string, holderId: string): Promise<void>;
	readAddress(address: string): Promise<AddressSnapshot>;
	listAll(): Promise<AddressSnapshot>;
	casWrite(
		address: string,
		holderId: string,
		ops: readonly CasOp[],
		options?: {
			ensureRow?: boolean;
			checkPlace?: boolean;
			deleteHolderRows?: readonly string[];
			onTxStarted?: () => void;
			onCommitted?: () => void;
			isEnded?: () => boolean;
		},
	): Promise<CasResult>;
	claimDeadHolder(
		address: string,
		newHolderId: string,
		oldHolderId: string,
		clock: RevisionClock,
		options?: { wait?: boolean; signal?: AbortSignal; timeoutMs?: number; ensureRow?: boolean; checkPlace?: boolean },
	): Promise<ClaimDeadResult>;
	removeAllAddress(address: string, removerId: string, clock: RevisionClock, timeoutMs?: number): Promise<void>;
	/** Creates the holder's empty localStorage key at open; returns true if created, false if unavailable. */
	initCopyKey(address: string, holderId: string): boolean;
	/** Synchronous check whether this holder's localStorage key is still present and not marked "over". */
	hasCopyKey(address: string, holderId: string): boolean;
	/** Synchronous check whether another holder has marked this holder as "over" in localStorage. */
	isMarkedOver(address: string, holderId: string): boolean;
	/** Saves the holder's localStorage copy while alive (not marked "over", and key present if `requireKey !== false`); returns true if stored. */
	saveCopy(address: string, holderId: string, ops: readonly MirrorOp[], options?: { requireKey?: boolean }): boolean;
	/** Resets the holder's localStorage copy to empty while its key is present and not marked "over". */
	clearCopy(address: string, holderId: string): void;
	/** Deletes the holder's localStorage copy key (on clean close leaving nothing behind). */
	deleteCopyKey(address: string, holderId: string): void;
	/** Deletes an old holder's copy key and then its "over" mark after a deferred full-disk claim finishes storing. */
	finishClaimCopy(address: string, oldHolderId: string): void;
	follow(changed: (addresses: readonly string[]) => void): () => void;
	/** Subscribes to completed `removeAll` wipes across tabs so open sessions can reset unconfirmed Yjs state. */
	followWiped?(wiped: (addresses: readonly string[], token?: string) => void): () => void;
	/** Latest persisted wipe token for `address`, if any (checked on wake/show for frozen tabs). */
	wipeToken?(address: string): string | undefined;
	announce(address: string): void;
	dispose(): void;
}

export interface DeviceOptions {
	openTimeoutMs?: number;
	trim?: (entry: Entry) => Entry | undefined;
}

export const newEntryId = (prefix = "ent"): string => {
	const bytes = new Uint8Array(12);
	(globalThis as unknown as { crypto?: { getRandomValues?(arr: Uint8Array): void } }).crypto?.getRandomValues?.(bytes);
	let hex = "";
	for (const b of bytes) hex += b.toString(16).padStart(2, "0");
	if (!hex || hex === "0".repeat(24)) hex = Math.random().toString(36).slice(2) + Date.now().toString(36);
	return `${prefix}_${hex}`.slice(0, 64);
};

export const entryOrder = (
	a: Pick<Entry, "pendingAt" | "seq" | "at" | "id">,
	b: Pick<Entry, "pendingAt" | "seq" | "at" | "id">,
): number => {
	const ta = a.pendingAt ?? a.at;
	const tb = b.pendingAt ?? b.at;
	return ta !== tb ? ta - tb : a.seq !== b.seq ? a.seq - b.seq : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

export function claimEntry(row: Entry, newHolderId: string, rev: number): Entry {
	if (row.state !== "open") return { ...row, holder: newHolderId, lastBy: newHolderId, rev };
	const { holder: _holder, prior, ...rest } = row;
	if (prior && row.words.trim() === "") {
		return {
			...rest,
			state: "returned",
			lastBy: newHolderId,
			words: prior.words,
			data: prior.data,
			reason: prior.reason ?? row.reason ?? "The page closed first",
			at: prior.at,
			rev,
		};
	}
	return { ...rest, state: "returned", lastBy: newHolderId, reason: row.reason ?? prior?.reason ?? "The page closed first", rev };
}

export class RevisionClock {
	#last = 0;
	observe(rev: number): void {
		if (rev > this.#last) this.#last = rev;
	}
	next(): number {
		return (this.#last = Math.max(this.#last + 1, Date.now() * 1000));
	}
}

export class SeqClock {
	#last = 0;
	observe(seq: number): void {
		if (seq > this.#last) this.#last = seq;
	}
	next(): number {
		return ++this.#last;
	}
}

export function isQuotaError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		(["QuotaExceededError", "NS_ERROR_DOM_QUOTA_REACHED"].includes(String((error as { name?: unknown }).name)) ||
			/quota|disk is full/i.test(String((error as { message?: unknown }).message ?? "")))
	);
}

export function watchPageLifecycle(handlers: {
	onHide: () => void;
	onPageHide?: () => void;
	onFreeze?: () => void;
	onShow: () => void;
	onBfcache: () => void;
	onResume: () => void;
}): () => void {
	type Target = {
		addEventListener?(t: string, f: (e?: { persisted?: boolean }) => void): void;
		removeEventListener?(t: string, f: (e?: { persisted?: boolean }) => void): void;
	};
	const host = globalThis as unknown as Target & { document?: Target & { visibilityState?: string } };
	const doc = host.document;
	const onVis = () => (doc?.visibilityState === "hidden" ? handlers.onHide() : handlers.onShow());
	const onPageShow = (event?: { persisted?: boolean }) => {
		if (event?.persisted) handlers.onBfcache();
		else if (doc?.visibilityState !== "hidden") handlers.onShow();
	};
	const onPageHide = (event?: { persisted?: boolean }) => {
		if (!event?.persisted && handlers.onPageHide) handlers.onPageHide();
		else handlers.onHide();
	};
	const onFreeze = () => handlers.onFreeze?.();
	const onResume = () => handlers.onResume();
	host.addEventListener?.("pagehide", onPageHide);
	host.addEventListener?.("pageshow", onPageShow);
	doc?.addEventListener?.("visibilitychange", onVis);
	doc?.addEventListener?.("freeze", onFreeze);
	doc?.addEventListener?.("resume", onResume);
	return () => {
		host.removeEventListener?.("pagehide", onPageHide);
		host.removeEventListener?.("pageshow", onPageShow);
		doc?.removeEventListener?.("visibilitychange", onVis);
		doc?.removeEventListener?.("freeze", onFreeze);
		doc?.removeEventListener?.("resume", onResume);
	};
}

export function isHolderRow(row: RawRow | undefined): row is HolderRow & RawRow {
	return (
		row !== undefined &&
		row.v === 1 &&
		row.kind === "holder" &&
		typeof row.id === "string" &&
		typeof row.address === "string" &&
		typeof row.holderId === "string"
	);
}

export function isValidEntry(row: RawRow | undefined): row is Entry & RawRow {
	if (!row || typeof row !== "object" || row.v !== 1 || row.removed === true || row.kind === "holder") return false;
	return (
		typeof row.id === "string" &&
		typeof row.address === "string" &&
		typeof row.kind === "string" &&
		typeof row.lastBy === "string" &&
		typeof row.rev === "number" &&
		typeof row.seq === "number" &&
		typeof row.words === "string" &&
		typeof row.at === "number" &&
		(row.state === "open" || row.state === "pending" || row.state === "confirmed" || row.state === "returned")
	);
}

export function isRemovedRow(row: RawRow | undefined): row is RemovedRow & RawRow {
	return (
		row !== undefined &&
		row.v === 1 &&
		row.removed === true &&
		typeof row.id === "string" &&
		typeof row.address === "string" &&
		typeof row.lastBy === "string" &&
		typeof row.rev === "number"
	);
}

/** Rule 4 CAS predicate: used identically for direct writes and copy takeover during claim. */
export function casAllows(
	cur: RawRow | undefined,
	op: Pick<CasOp, "expected" | "rev" | "lastBy" | "entry">,
): "apply" | "already_stored" | "stale_own" | "conflict" {
	if (cur === undefined) {
		if (op.expected === null) return "apply";
		if (!op.entry) return "already_stored";
		return "conflict";
	}
	if (!isValidEntry(cur) && !isRemovedRow(cur)) return "conflict";
	if (cur.lastBy === op.lastBy) {
		if (cur.rev === op.rev) return "already_stored";
		return op.rev > cur.rev ? "apply" : "stale_own";
	}
	if (op.expected !== null && cur.lastBy === op.expected.lastBy && cur.rev === op.expected.rev) {
		return "apply";
	}
	return "conflict";
}

export interface TakeDeadHolderResult {
	readonly puts: readonly RawRow[];
	readonly deletedHolderRowId?: string;
	readonly claimed: readonly Entry[];
	readonly removed: readonly { id: string; rev: number }[];
	readonly expectedById: ReadonlyMap<string, RowVersion | null>;
	readonly rows: readonly RawRow[];
}

/**
 * Rule 2 Take step: applies a dead holder's standing-still copy (respecting Rule 4 CAS),
 * claims every remaining row owned by `oldHolderId` (converting `open` to `returned`),
 * and marks `oldHolderId`'s holder row for deletion. Used identically by IndexedDB, full-disk fallback, and memory device.
 */
export function takeDeadHolder(input: {
	readonly address: string;
	readonly rows: readonly RawRow[];
	readonly copy?: Pick<HolderCopy, "ops">;
	readonly oldHolderId: string;
	readonly newHolderId: string;
	readonly clock: RevisionClock;
	readonly now: number;
	readonly includeReturnedFromCopy?: boolean;
}): TakeDeadHolderResult {
	const { address, copy, oldHolderId, newHolderId, clock, now, includeReturnedFromCopy = false } = input;
	const byId = new Map<string, RawRow>();
	const dbById = new Map<string, RawRow>();
	for (const row of input.rows) {
		if (isValidEntry(row) || isRemovedRow(row) || isHolderRow(row)) {
			if (typeof row.rev === "number") clock.observe(row.rev);
			byId.set(row.id, row);
			dbById.set(row.id, row);
		}
	}
	const expectedOf = (id: string): RowVersion | null => {
		const dbRow = dbById.get(id);
		return dbRow && typeof dbRow.lastBy === "string" && typeof dbRow.rev === "number"
			? { lastBy: dbRow.lastBy, rev: dbRow.rev }
			: null;
	};
	const puts = new Map<string, RawRow>();
	const copyAppliedPuts = new Set<string>();
	const removed: { id: string; rev: number }[] = [];
	const expectedById = new Map<string, RowVersion | null>();

	if (copy) {
		for (const mop of copy.ops) {
			const cop: CasOp =
				mop.op === "put"
					? { id: mop.entry.id, expected: mop.expected, rev: mop.entry.rev, lastBy: mop.entry.lastBy, entry: mop.entry }
					: { id: mop.id, expected: mop.expected, rev: mop.rev, lastBy: mop.lastBy };
			clock.observe(cop.rev);
			const cur = byId.get(cop.id);
			// Rule 2: a dead holder's copy may never overwrite a live row still held by a different holder.
			if (isValidEntry(cur) && cur.holder !== undefined && cur.holder !== oldHolderId) continue;
			if (casAllows(cur, cop) !== "apply") continue;
			if (cop.entry) {
				const next = cop.entry as unknown as RawRow;
				byId.set(cop.id, next);
				puts.set(cop.id, next);
				copyAppliedPuts.add(cop.id);
			} else {
				if (isValidEntry(dbById.get(cop.id))) {
					removed.push({ id: cop.id, rev: clock.next() });
					expectedById.set(cop.id, expectedOf(cop.id));
				}
				const rem: RemovedRow = {
					v: 1,
					address,
					id: cop.id,
					rev: Math.max(cop.rev, clock.next()),
					lastBy: newHolderId,
					removed: true,
					at: now,
				};
				const next = rem as unknown as RawRow;
				byId.set(cop.id, next);
				puts.set(cop.id, next);
			}
		}
	}

	const claimed: Entry[] = [];
	for (const row of [...byId.values()]) {
		if (!isValidEntry(row)) continue;
		if (row.holder === oldHolderId) {
			const updated = claimEntry(row, newHolderId, clock.next());
			byId.set(updated.id, updated as unknown as RawRow);
			puts.set(updated.id, updated as unknown as RawRow);
			claimed.push(updated);
			expectedById.set(updated.id, expectedOf(updated.id));
		} else if (row.state === "returned" && copyAppliedPuts.has(row.id)) {
			const updated: Entry = { ...row, lastBy: newHolderId, rev: clock.next() };
			byId.set(updated.id, updated as unknown as RawRow);
			puts.set(updated.id, updated as unknown as RawRow);
			if (includeReturnedFromCopy) {
				claimed.push(updated);
				expectedById.set(updated.id, expectedOf(updated.id));
			}
		}
	}

	const oldRowId = holderRowId(oldHolderId);
	let deletedHolderRowId: string | undefined;
	if (isHolderRow(byId.get(oldRowId))) {
		byId.delete(oldRowId);
		deletedHolderRowId = oldRowId;
	}

	return {
		puts: [...puts.values()],
		...(deletedHolderRowId !== undefined && { deletedHolderRowId }),
		claimed: claimed.sort(entryOrder),
		removed,
		expectedById,
		rows: [...byId.values()],
	};
}
