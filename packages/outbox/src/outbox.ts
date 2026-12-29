/** Outbox: owns the shared device, active holders, read-only listing, address removal, and beforeunload guard. */
import { type CarryOverInput, Holder } from "./holder.ts";
import {
	type AddressListing,
	casAllows,
	createStore,
	type Device,
	type Entry,
	entryOrder,
	isRemovedRow,
	isValidEntry,
	newEntryId,
	type OutboxError,
	type RawRow,
	type RemovedRow,
	RevisionClock,
	SeqClock,
} from "./types.ts";

export { Holder } from "./holder.ts";
export { OutboxTransitionError, transition, type TransitionContext } from "./transition.ts";
export type { Entry };

type Host = {
	addEventListener?: (t: string, f: (e: { preventDefault(): void; returnValue?: unknown }) => void) => void;
	removeEventListener?: (t: string, f: (e: { preventDefault(): void; returnValue?: unknown }) => void) => void;
};
const host = () => globalThis as unknown as Host;

export interface OutboxOptions {
	openThrottleMs?: number;
	runTimeoutMs?: number;
	retryMs?: number;
	openTimeoutMs?: number;
	beforeUnload?: boolean;
	trim?: (entry: Entry) => Entry | undefined;
	/** Updates entry-internal id references (e.g. table `changeId`) when carry-over mints a new entry id. */
	rekey?: (entry: Entry, newId: string) => Entry;
}

export interface OpenHolderOptions {
	waitFor?: Promise<void>;
	carryOver?: CarryOverInput;
	/** True when reopening after `"conflict"` so plain-HTTP tabs do not steal back in a ping-pong loop. */
	afterConflict?: boolean;
	/** On plain HTTP, an afterConflict holder reopening after bfcache may claim only its own immediate dead predecessor. */
	claimOwnId?: string;
}

export class Outbox {
	readonly device: Device | undefined;
	readonly atRisk = createStore(false);
	readonly persisted = createStore(true);
	readonly errors = createStore<readonly OutboxError[]>([]);

	readonly #clock = new RevisionClock();
	readonly #seqClock = new SeqClock();
	readonly #holders = new Set<Holder>();
	readonly #closing = new Map<string, Set<Promise<void>>>();
	/** Active Rule 7 errors per address, preserved across holder end/reopen until dismissed or removed. */
	readonly #addressErrors = new Map<string, Map<string, OutboxError>>();
	/** Dismissed Rule 7 error ids per address so subsequent syncs do not resurrect them. */
	readonly #dismissedErrors = new Map<string, Set<string>>();
	readonly #throttleMs: number;
	readonly #runTimeoutMs: number;
	readonly #retryMs: number;
	readonly #openTimeoutMs: number;
	readonly #trim: ((entry: Entry) => Entry | undefined) | undefined;
	readonly #rekey: ((entry: Entry, newId: string) => Entry) | undefined;
	readonly #stops: (() => void)[] = [];
	readonly #wipeListeners = new Map<string, Set<(token?: string) => void>>();

	constructor(device?: Device, options: OutboxOptions = {}) {
		this.device = device;
		this.#throttleMs = options.openThrottleMs ?? 200;
		this.#runTimeoutMs = options.runTimeoutMs ?? 5_000;
		this.#retryMs = options.retryMs ?? 1_000;
		this.#openTimeoutMs = options.openTimeoutMs ?? 5_000;
		this.#trim = options.trim;
		this.#rekey = options.rekey;
		if (options.beforeUnload !== false) {
			const guard = (event: { preventDefault(): void; returnValue?: unknown }) => {
				if (!this.atRisk.get()) return;
				event.preventDefault();
				try {
					event.returnValue = "";
				} catch {
					// Native Node 22.19 `Event.prototype.returnValue` is getter-only; `preventDefault()` already ran.
				}
			};
			host().addEventListener?.("beforeunload", guard);
			this.#stops.push(() => host().removeEventListener?.("beforeunload", guard));
		}
	}

	#updateStatus(): void {
		let risk = false;
		let persisted = true;
		for (const holder of this.#holders) {
			if (holder.atRisk.get()) risk = true;
			if (!holder.persisted.get()) persisted = false;
		}
		const errs: OutboxError[] = [];
		for (const byId of this.#addressErrors.values()) {
			for (const err of byId.values()) errs.push(err);
		}
		this.atRisk.set(risk);
		this.persisted.set(persisted);
		if (errs.length > 0 || this.errors.get().length > 0) this.errors.set(errs);
	}

	open(address: string, options: OpenHolderOptions = {}): Holder {
		return this.#openHolder(address, options, true);
	}

	#openHolder(address: string, options: OpenHolderOptions, allowReopenOnClose: boolean): Holder {
		const pendingCloses = [...(this.#closing.get(address) ?? [])];
		const waitFor =
			pendingCloses.length > 0 || options.waitFor
				? Promise.allSettled([...pendingCloses, ...(options.waitFor ? [options.waitFor] : [])]).then(() => undefined)
				: undefined;
		const initialErrors = [...(this.#addressErrors.get(address)?.values() ?? [])];
		const dismissedErrors = this.#dismissedErrors.get(address);
		const holder = new Holder(this.device, address, {
			clock: this.#clock,
			seqClock: this.#seqClock,
			openThrottleMs: this.#throttleMs,
			runTimeoutMs: this.#runTimeoutMs,
			retryMs: this.#retryMs,
			openTimeoutMs: this.#openTimeoutMs,
			...(this.#trim && { trim: this.#trim }),
			...(this.#rekey && { rekey: this.#rekey }),
			...(waitFor && { waitFor }),
			...(options.carryOver && options.carryOver.length > 0 && { carryOver: options.carryOver }),
			...(options.afterConflict && { afterConflict: true }),
			...(options.claimOwnId && { claimOwnId: options.claimOwnId }),
			...(initialErrors.length > 0 && { initialErrors }),
			...(dismissedErrors && dismissedErrors.size > 0 && { dismissedErrors }),
			onError: (err) => {
				this.#dismissedErrors.get(address)?.delete(err.id);
				let map = this.#addressErrors.get(address);
				if (!map) {
					map = new Map();
					this.#addressErrors.set(address, map);
				}
				map.set(err.id, err);
			},
			onDismissError: (id) => {
				const map = this.#addressErrors.get(address);
				map?.delete(id);
				if (map?.size === 0) this.#addressErrors.delete(address);
				let set = this.#dismissedErrors.get(address);
				if (!set) {
					set = new Set();
					this.#dismissedErrors.set(address, set);
				}
				set.add(id);
			},
			onStatusChange: () => this.#updateStatus(),
			onClosing: (_closingHolder, done) => {
				let set = this.#closing.get(address);
				if (!set) {
					set = new Set();
					this.#closing.set(address, set);
				}
				set.add(done);
				void done.finally(() => {
					set!.delete(done);
					if (set!.size === 0) this.#closing.delete(address);
				});
			},
			onEnded: (ended) => {
				this.#holders.delete(ended);
				this.#updateStatus();
			},
			...(allowReopenOnClose && {
				reopenAndClose: (carryOver) => this.#openHolder(address, { carryOver, afterConflict: true }, false).close(),
			}),
			isOwnActiveHolder: (otherId) => {
				for (const h of this.#holders) {
					if (h.id === otherId && h.ended.get() === undefined) return true;
				}
				return false;
			},
		});
		this.#holders.add(holder);
		return holder;
	}

	/** Read-only listing across all addresses: merges DB rows, localStorage copies (by Rule 4), and live in-memory entries once. */
	async list(): Promise<AddressListing[]> {
		const byAddress = new Map<string, { rows: Map<string, RawRow>; copy: Map<string, Entry> }>();
		const slotOf = (address: string) => {
			let slot = byAddress.get(address);
			if (!slot) {
				slot = { rows: new Map(), copy: new Map() };
				byAddress.set(address, slot);
			}
			return slot;
		};
		if (this.device) {
			const { rows, copies } = await this.device.listAll();
			for (const row of rows) {
				if (isValidEntry(row) || isRemovedRow(row)) {
					this.#clock.observe(row.rev);
					slotOf(row.address).rows.set(row.id, row);
				}
			}
			for (const copy of copies) {
				if (copy.ops.length === 0) continue;
				const slot = slotOf(copy.address);
				for (const mop of copy.ops) {
					const cop =
						mop.op === "put"
							? { id: mop.entry.id, expected: mop.expected, rev: mop.entry.rev, lastBy: mop.entry.lastBy, entry: mop.entry }
							: { id: mop.id, expected: mop.expected, rev: mop.rev, lastBy: mop.lastBy };
					this.#clock.observe(cop.rev);
					const cur = slot.rows.get(cop.id);
					if (casAllows(cur, cop) !== "apply") continue;
					if (cop.entry) {
						slot.rows.set(cop.id, cop.entry as unknown as RawRow);
						slot.copy.set(cop.id, cop.entry);
					} else {
						const rem: RemovedRow = {
							v: 1,
							address: copy.address,
							id: cop.id,
							rev: cop.rev,
							lastBy: cop.lastBy,
							removed: true,
							at: Date.now(),
						};
						slot.rows.set(cop.id, rem as unknown as RawRow);
						slot.copy.delete(cop.id);
					}
				}
			}
		}
		// Include unpersisted in-memory entries of active/closing holders in this window (e.g. while storage is failing).
		for (const holder of this.#holders) {
			const entries = holder.entries.get();
			if (entries.length === 0) continue;
			const slot = slotOf(holder.address);
			for (const entry of entries) {
				const existing = slot.rows.get(entry.id);
				if (!existing || (typeof existing.rev === "number" && entry.rev > existing.rev)) {
					slot.rows.set(entry.id, entry as unknown as RawRow);
				}
			}
		}
		return [...byAddress.entries()].map(([address, { rows, copy }]) => ({
			address,
			entries: [...rows.values()].filter(isValidEntry).sort(entryOrder),
			copyEntries: [...copy.values()].sort(entryOrder),
		}));
	}

	/** Subscribes to completed `removeAll(address)` wipes (same tab, cross-tab, or after wake/show). */
	onWiped(address: string, listener: () => void): () => void {
		let seen = this.device?.wipeToken?.(address);
		const fire = (token?: string) => {
			const current = token ?? this.device?.wipeToken?.(address);
			if (current !== undefined) {
				if (current === seen) return;
				seen = current;
			}
			listener();
		};
		const checkToken = () => {
			const token = this.device?.wipeToken?.(address);
			if (token !== undefined && token !== seen) {
				seen = token;
				listener();
			}
		};
		let set = this.#wipeListeners.get(address);
		if (!set) {
			set = new Set();
			this.#wipeListeners.set(address, set);
		}
		set.add(fire);
		const stopDevice = this.device?.followWiped?.((addresses, token) => {
			if (addresses.includes(address)) fire(token);
		});
		const doc = (globalThis as { document?: { visibilityState?: string; addEventListener?(t: string, f: () => void): void; removeEventListener?(t: string, f: () => void): void } }).document;
		const onVis = () => {
			if (doc?.visibilityState === "visible") checkToken();
		};
		doc?.addEventListener?.("visibilitychange", onVis);
		doc?.addEventListener?.("resume", checkToken);
		return () => {
			set?.delete(fire);
			if (set?.size === 0) this.#wipeListeners.delete(address);
			stopDevice?.();
			doc?.removeEventListener?.("visibilitychange", onVis);
			doc?.removeEventListener?.("resume", checkToken);
		};
	}

	/** Removes all entries for `address` whoever holds them (document delete or discard — Rule 2). */
	async removeAll(address: string): Promise<void> {
		this.#addressErrors.delete(address);
		this.#dismissedErrors.delete(address);
		for (const holder of [...this.#holders]) {
			if (holder.address === address) holder.clearAll({ keepRemovals: true });
		}
		this.#updateStatus();
		const removerId = newEntryId("rmv");
		if (this.device) {
			await this.device.removeAllAddress(address, removerId, this.#clock, this.#runTimeoutMs);
		}
		for (const holder of [...this.#holders]) {
			if (holder.address === address) holder.clearAll();
		}
		this.#updateStatus();
		const listeners = this.#wipeListeners.get(address);
		if (listeners) {
			for (const fn of [...listeners]) fn(removerId);
		}
	}

	async dispose(): Promise<void> {
		const closing = [...this.#holders].map((h) => h.close());
		if (closing.length > 0) await Promise.allSettled(closing);
		for (const stop of this.#stops.splice(0)) stop();
		this.device?.dispose();
	}
}
