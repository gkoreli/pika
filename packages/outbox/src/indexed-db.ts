/** IndexedDB (`pika-outbox:${scope}`) + per-holder Web Locks + BroadcastChannel/storage hint device. */
import { PageEndMirror } from "./mirror.ts";
import { openDatabase } from "./open-db.ts";
import {
	type CasOp,
	type CasResult,
	casAllows,
	type ClaimDeadResult,
	type Device,
	type DeviceOptions,
	type Entry,
	type HolderRow,
	holderRowId,
	isHolderRow,
	isQuotaError,
	isRemovedRow,
	isValidEntry,
	type LockHandle,
	newEntryId,
	type OutboxError,
	type RawRow,
	type RemovedRow,
	type RevisionClock,
	takeDeadHolder,
} from "./types.ts";

export { casAllows, holderRowId, isHolderRow, isRemovedRow, isValidEntry };

const DB_VERSION = 2;

const prefixRange = (address: string): IDBKeyRange => IDBKeyRange.bound([address], [address, []]);

function reqPromise<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error ?? new Error("IDB failed"));
	});
}

function classifyRows(raw: readonly RawRow[]): { rows: RawRow[]; corrupt: OutboxError[] } {
	const rows: RawRow[] = [];
	const corrupt: OutboxError[] = [];
	for (const row of raw) {
		if (isValidEntry(row) || isRemovedRow(row) || isHolderRow(row)) {
			rows.push(row);
		} else {
			const id = typeof row?.id === "string" ? row.id : "unknown";
			const address = typeof row?.address === "string" ? row.address : "unknown";
			const words = typeof row?.words === "string" ? row.words : "";
			corrupt.push({ id, address, words, reason: "This entry could not be read from storage", raw: row });
		}
	}
	return { rows, corrupt };
}

type WebLocksLike = {
	request<T>(
		name: string,
		optionsOrCb: { signal?: AbortSignal; ifAvailable?: boolean } | ((lock: { name: string } | null) => Promise<T> | T),
		maybeCb?: (lock: { name: string } | null) => Promise<T> | T,
	): Promise<T>;
	query?(): Promise<{ held?: { name?: string }[] }>;
};

const locksOf = (): WebLocksLike | undefined => (globalThis.navigator as { locks?: WebLocksLike } | undefined)?.locks;

export function createIndexedDbDevice(scope: string, options: DeviceOptions = {}): Device {
	const instanceId = newEntryId("dev");
	const mirror = new PageEndMirror(scope, options.trim);
	const lockPrefixFor = (address: string) => `pika-outbox:${scope}:holder:${address}:`;
	const lockNameFor = (address: string, holderId: string) => `${lockPrefixFor(address)}${holderId}`;

	let channel: BroadcastChannel | undefined;
	try {
		if (typeof BroadcastChannel !== "undefined") {
			channel = new BroadcastChannel(`pika-outbox:${scope}`);
		}
	} catch {
		channel = undefined;
	}
	const followers = new Set<(addresses: readonly string[]) => void>();
	const wipeFollowers = new Set<(addresses: readonly string[], token?: string) => void>();
	const notifyLocal = (addresses: readonly string[]) => {
		if (addresses.length === 0) return;
		for (const fn of [...followers]) fn(addresses);
	};
	const notifyWiped = (addresses: readonly string[], token?: string) => {
		if (addresses.length === 0) return;
		for (const fn of [...wipeFollowers]) fn(addresses, token);
	};
	if (channel) {
		channel.onmessage = ({ data }) => {
			if (data?.from !== instanceId && Array.isArray(data?.addresses) && data.addresses.length > 0) {
				notifyLocal(data.addresses as string[]);
			}
			if (data?.from !== instanceId && Array.isArray(data?.wiped) && data.wiped.length > 0) {
				notifyWiped(data.wiped as string[], typeof data.wipeToken === "string" ? data.wipeToken : undefined);
			}
		};
	}
	const onStorage = (event: { key?: string | null; newValue?: string | null }) => {
		if (typeof event?.key !== "string") return;
		if (!event.newValue) return;
		const wipedAddr = mirror.parseWipeKey(event.key);
		if (wipedAddr) {
			notifyWiped([wipedAddr], event.newValue);
			return;
		}
		const parsed = mirror.parseKey(event.key);
		if (parsed) notifyLocal([parsed.address]);
	};
	(globalThis as { addEventListener?: (t: string, f: (e: { key?: string | null }) => void) => void }).addEventListener?.("storage", onStorage);

	const broadcast = (addresses: Iterable<string>, wiped?: Iterable<string>, wipeToken?: string) => {
		const list = [...new Set(addresses)];
		const wipedList = wiped ? [...new Set(wiped)] : [];
		if (list.length > 0 || wipedList.length > 0) {
			channel?.postMessage({
				from: instanceId,
				addresses: list,
				...(wipedList.length > 0 && { wiped: wipedList, ...(wipeToken !== undefined && { wipeToken }) }),
			});
		}
	};

	const dbHandle = openDatabase({
		name: `pika-outbox:${scope}`,
		version: DB_VERSION,
		...(options.openTimeoutMs !== undefined && { timeoutMs: options.openTimeoutMs }),
		upgrade: (db) => {
			if (db.objectStoreNames?.contains?.("entries")) {
				(db as IDBDatabase & { deleteObjectStore?(name: string): void }).deleteObjectStore?.("entries");
			}
			db.createObjectStore("entries", { keyPath: ["address", "id"] });
		},
	});

	const runTx = <T>(
		mode: IDBTransactionMode,
		work: (store: IDBObjectStore, tx: IDBTransaction, done: Promise<void>) => Promise<T>,
	): Promise<T> =>
		dbHandle.withRetry(async (db) => {
			const tx = db.transaction(["entries"], mode);
			const done = new Promise<void>((resolve, reject) => {
				tx.oncomplete = () => resolve();
				tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("IDB aborted"));
			});
			const [value] = await Promise.all([work(tx.objectStore("entries"), tx, done), done]);
			return value;
		});

	const readRows = async (address?: string): Promise<{ rows: RawRow[]; corrupt: OutboxError[] }> => {
		const range = address === undefined ? undefined : prefixRange(address);
		const raw = await runTx("readonly", (store) => reqPromise(store.getAll(range)) as Promise<RawRow[]>);
		return classifyRows(raw);
	};

	const heldHolders = async (address: string): Promise<ReadonlySet<string> | undefined> => {
		const locks = locksOf();
		if (!locks?.query) return undefined;
		const prefix = lockPrefixFor(address);
		const held = new Set<string>();
		for (const lock of (await locks.query())?.held ?? []) {
			if (lock.name?.startsWith(prefix)) held.add(lock.name.slice(prefix.length));
		}
		return held;
	};

	const acquireLock = async (address: string, holderId: string, onLost: () => void): Promise<LockHandle> => {
		const locks = locksOf();
		const name = lockNameFor(address, holderId);
		if (!locks) {
			return { release: () => {}, isHeld: async () => true };
		}
		let released = false;
		let releaseFn: (() => void) | undefined;
		let acquired!: () => void;
		const ready = new Promise<void>((resolve) => {
			acquired = resolve;
		});
		const lockPromise = locks.request(name, () => {
			acquired();
			if (released) return;
			return new Promise<void>((resolve) => {
				releaseFn = resolve;
			});
		});
		void lockPromise.then(
			() => {
				if (!released) {
					released = true;
					onLost();
				}
			},
			() => {
				if (!released) {
					released = true;
					onLost();
				}
			},
		);
		await ready;
		return {
			release: () => {
				if (released) return;
				released = true;
				releaseFn?.();
				releaseFn = undefined;
			},
			isHeld: async () => {
				if (released) return false;
				const held = await heldHolders(address);
				return held ? held.has(holderId) : true;
			},
		};
	};

	const openHolder = async (
		address: string,
		holderId: string,
		openOptions: {
			checkPlace?: boolean;
			canPruneRemoved?: () => boolean;
			isEnded?: () => boolean;
			onPruneStarted?: (abort: () => void) => () => void;
		} = {},
	) => {
		const rowId = holderRowId(holderId);
		const now = Date.now();
		const holderRow: HolderRow = { v: 1, address, id: rowId, kind: "holder", holderId, at: now };
		const result = await dbHandle.withRetry(async (db) => {
			// Rule 2: check our own localStorage place directly before db.transaction(...), with no await in between.
			if ((openOptions.checkPlace && !mirror.isAlive(address, holderId)) || openOptions.isEnded?.()) {
				return { rows: [] as RawRow[], corrupt: [] as OutboxError[], holderGone: true as const };
			}
			const tx = db.transaction(["entries"], "readwrite");
			let holderGone = false;
			let pruneAborted = false;
			let clearPruneAbort: (() => void) | undefined;
			const done = new Promise<void>((resolve, reject) => {
				tx.oncomplete = () => {
					clearPruneAbort?.();
					resolve();
				};
				tx.onabort = tx.onerror = () => {
					clearPruneAbort?.();
					if (holderGone || pruneAborted) resolve();
					else reject(tx.error ?? new Error("IDB aborted"));
				};
			});
			const store = tx.objectStore("entries");
			const value = await Promise.all([
				new Promise<{ rows: RawRow[]; corrupt: OutboxError[] }>((resolve, reject) => {
					const req = store.getAll(prefixRange(address)) as IDBRequest<RawRow[]>;
					req.onerror = () => reject(req.error ?? new Error("openHolder failed"));
					req.onsuccess = () => {
						if ((openOptions.checkPlace && !mirror.isAlive(address, holderId)) || openOptions.isEnded?.()) {
							holderGone = true;
							tx.abort();
							resolve({ rows: [], corrupt: [] });
							return;
						}
						const { rows, corrupt } = classifyRows(req.result);
						store.put(holderRow);
						// Rule 4: delete "removed" rows only if the opener has not written or copied yet and is the only holder in both stores.
						const canPrune = openOptions.canPruneRemoved ? openOptions.canPruneRemoved() : true;
						const ownRowAlreadyPresent = rows.some((r) => isHolderRow(r) && r.holderId === holderId);
						const hasOtherHolder = rows.some((r) => isHolderRow(r) && r.holderId !== holderId) || mirror.hasOtherKey(address, holderId);
						const pruneRemoved = canPrune && !ownRowAlreadyPresent && !hasOtherHolder;
						const kept: RawRow[] = [];
						let deletedAny = false;
						for (const r of rows) {
							if (pruneRemoved && isRemovedRow(r)) {
								store.delete([address, r.id]);
								deletedAny = true;
								continue;
							}
							if (r.id !== rowId) kept.push(r);
						}
						if (deletedAny && openOptions.onPruneStarted) {
							clearPruneAbort = openOptions.onPruneStarted(() => {
								pruneAborted = true;
								try {
									tx.abort();
								} catch {
									// Already committed/aborted.
								}
							});
						}
						kept.push(holderRow as unknown as RawRow);
						tx.commit?.();
						resolve({ rows: kept, corrupt });
					};
				}),
				done,
			]);
			if (holderGone) return { rows: [] as RawRow[], corrupt: [] as OutboxError[], holderGone: true as const };
			if (pruneAborted) throw new DOMException("Open prune aborted by concurrent write", "AbortError");
			return value[0];
		});
		if ("holderGone" in result) {
			return { rows: [], corrupt: [], copies: [], holderGone: true as const };
		}
		// Announce the new holder row so other living windows watch its lock and clean it up if this tab closes/crashes.
		broadcast([address]);
		return { rows: result.rows, corrupt: result.corrupt, copies: mirror.readAddress(address), overHolders: mirror.overHolders(address) };
	};

	const closeHolder = async (address: string, holderId: string): Promise<void> => {
		if (mirror.readAddress(address).some((c) => c.holderId === holderId && c.ops.length > 0)) return;
		let deleted = false;
		await runTx("readwrite", (store, tx) =>
			new Promise<void>((resolve, reject) => {
				const req = store.getAll(prefixRange(address)) as IDBRequest<RawRow[]>;
				req.onerror = () => reject(req.error ?? new Error("closeHolder failed"));
				req.onsuccess = () => {
					const leavesEntries = req.result.some((r) => isValidEntry(r) && r.holder === holderId);
					if (!leavesEntries) {
						store.delete([address, holderRowId(holderId)]);
						deleted = true;
					}
					tx.commit?.();
					resolve();
				};
			}),
		);
		if (deleted) mirror.deleteKey(address, holderId);
	};

	const casWrite = async (
		address: string,
		holderId: string,
		ops: readonly CasOp[],
		writeOptions: {
			ensureRow?: boolean;
			checkPlace?: boolean;
			deleteHolderRows?: readonly string[];
			onTxStarted?: () => void;
			onCommitted?: () => void;
			isEnded?: () => boolean;
		} = {},
	): Promise<CasResult> => {
		const hasDeleteRows = (writeOptions.deleteHolderRows?.length ?? 0) > 0;
		if (ops.length === 0 && !hasDeleteRows) return { ok: true };
		let holderGone = false;
		let conflictedId: string | undefined;
		try {
			await dbHandle.withRetry(async (db) => {
				// Rule 2: check our own localStorage place directly before db.transaction(...), with no await in between.
				if ((writeOptions.checkPlace && !mirror.isAlive(address, holderId)) || writeOptions.isEnded?.()) {
					holderGone = true;
					return;
				}
				// Rule 2 Claim (End before Take): any old holder whose row this deferred full-disk Take deletes must be marked "over" first.
				for (const oldId of writeOptions.deleteHolderRows ?? []) {
					mirror.markOver(address, oldId);
				}
				let committedNotified = false;
				const notifyCommitted = () => {
					if (committedNotified) return;
					committedNotified = true;
					writeOptions.onCommitted?.();
				};
				const tx = db.transaction(["entries"], "readwrite");
				const done = new Promise<void>((resolve, reject) => {
					tx.oncomplete = () => {
						notifyCommitted();
						resolve();
					};
					tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("IDB aborted"));
				});
				const store = tx.objectStore("entries");
				await Promise.all([
					new Promise<void>((resolve, reject) => {
						const runOps = () => {
							const now = Date.now();
							const finish = (toApply: readonly CasOp[]) => {
								if ((writeOptions.checkPlace && !mirror.isAlive(address, holderId)) || writeOptions.isEnded?.()) {
									holderGone = true;
									tx.abort();
									resolve();
									return;
								}
								let lastReq: IDBRequest | undefined;
								if (writeOptions.ensureRow) {
									lastReq = store.put({
										v: 1,
										address,
										id: holderRowId(holderId),
										kind: "holder",
										holderId,
										at: now,
									} satisfies HolderRow);
								}
								for (const item of toApply) {
									if (item.entry) {
										lastReq = store.put(item.entry);
									} else {
										lastReq = store.put({
											v: 1,
											address,
											id: item.id,
											rev: item.rev,
											lastBy: holderId,
											removed: true,
											at: now,
										} satisfies RemovedRow);
									}
								}
								for (const oldId of writeOptions.deleteHolderRows ?? []) {
									lastReq = store.delete([address, holderRowId(oldId)]);
								}
								// Once every put/delete request in the transaction succeeds, the writes have
								// passed quota checks and entered IndexedDB even if tx.oncomplete is later dropped.
								if (lastReq) lastReq.onsuccess = notifyCommitted;
								writeOptions.onTxStarted?.();
								tx.commit?.();
								resolve();
							};
							if (ops.length === 0) {
								finish([]);
								return;
							}
							const toApply: CasOp[] = [];
							let left = ops.length;
							let aborted = false;
							for (const op of ops) {
								const req = store.get([address, op.id]) as IDBRequest<RawRow | undefined>;
								req.onerror = () => {
									if (!aborted) {
										aborted = true;
										reject(req.error ?? new Error("IDB get failed"));
									}
								};
								req.onsuccess = () => {
									if (aborted) return;
									const cur = req.result;
									let verdict: "apply" | "already_stored" | "stale_own" | "conflict";
									if (op.checkCas) {
										verdict = casAllows(cur, op);
									} else if (cur === undefined) {
										verdict = "apply";
									} else if (isValidEntry(cur) || isRemovedRow(cur)) {
										if (cur.lastBy === holderId) {
											verdict = cur.rev === op.rev ? "already_stored" : op.rev > cur.rev ? "apply" : "stale_own";
										} else {
											verdict = casAllows(cur, op);
										}
									} else {
										verdict = "conflict";
									}
									if (verdict === "conflict") {
										aborted = true;
										conflictedId = op.id;
										tx.abort();
										resolve();
										return;
									}
									if (verdict === "apply") toApply.push(op);
									if (--left === 0) finish(toApply);
								};
							}
						};
						if (writeOptions.ensureRow) {
							// Rule 2: holder row was never stored yet; put it in this first succeeding write transaction.
							runOps();
							return;
						}
						const holderReq = store.get([address, holderRowId(holderId)]) as IDBRequest<RawRow | undefined>;
						holderReq.onerror = () => reject(holderReq.error ?? new Error("IDB get failed"));
						holderReq.onsuccess = () => {
							// Rule 2 & 4: once the holder row was stored, every write checks it first; if gone, refuse the whole write.
							if (!isHolderRow(holderReq.result)) {
								holderGone = true;
								tx.abort();
								resolve();
								return;
							}
							runOps();
						};
					}),
					done,
				]);
			});
		} catch (error) {
			if (holderGone) return { ok: false, holderGone: true };
			if (conflictedId !== undefined) return { ok: false, entryConflict: true, conflictedId };
			throw error;
		}
		if (holderGone) return { ok: false, holderGone: true };
		if (conflictedId !== undefined) return { ok: false, entryConflict: true, conflictedId };
		broadcast([address]);
		return { ok: true };
	};

	const claimDeadHolder = async (
		address: string,
		newHolderId: string,
		oldHolderId: string,
		clock: RevisionClock,
		claimOptions: { wait?: boolean; signal?: AbortSignal; timeoutMs?: number; ensureRow?: boolean; checkPlace?: boolean } = {},
	): Promise<ClaimDeadResult> => {
		const locks = locksOf();
		const oldLockName = lockNameFor(address, oldHolderId);

		const withClaimTimeout = <T>(p: Promise<T>): Promise<T> => {
			const ms = claimOptions.timeoutMs;
			if (!ms || ms <= 0) return p;
			return new Promise<T>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("Outbox claim timed out")), ms);
				p.then(
					(v) => {
						clearTimeout(timer);
						resolve(v);
					},
					(e) => {
						clearTimeout(timer);
						reject(e);
					},
				);
			});
		};

		const runUnderLock = async (): Promise<{ result: ClaimDeadResult; hold?: Promise<void> }> => {
			// Rule 2: an ended claimer must not mark others over or write claimed rows.
			if (claimOptions.checkPlace && !mirror.isAlive(address, newHolderId)) {
				return { result: { ok: false, holderGone: true } };
			}
			// Rule 2 Claim — End: mark the old holder as "over" in localStorage first so its copy stands still.
			// If it already has neither a copy key nor an "over" mark, check whether any DB row still belongs to it
			// before writing a fresh "over" mark (avoids re-marking an already-cleaned-up holder when two watchers wake).
			if (mirror.isAlive(address, oldHolderId)) {
				mirror.markOver(address, oldHolderId);
			} else if (!mirror.isMarkedOver(address, oldHolderId)) {
				const peek = await withClaimTimeout(readRows(address));
				const hasDbWork = peek.rows.some(
					(r) =>
						(isHolderRow(r) && r.holderId === oldHolderId) ||
						(isValidEntry(r) && r.holder === oldHolderId),
				);
				if (!hasDbWork) {
					return { result: { ok: true, claimed: [], rows: peek.rows } };
				}
				mirror.markOver(address, oldHolderId);
			}
			// Rule 2 Claim — Take: read the standing-still copy, then take it + rows + delete holder row in one tx.
			const copy = mirror.readOne(address, oldHolderId);
			try {
				let claimerGone = false;
				const out = await withClaimTimeout(
					dbHandle.withRetry(async (db) => {
						if (claimOptions.checkPlace && !mirror.isAlive(address, newHolderId)) {
							claimerGone = true;
							return { claimed: [] as readonly Entry[], rows: [] as readonly RawRow[] };
						}
						const tx = db.transaction(["entries"], "readwrite");
						const done = new Promise<void>((resolve, reject) => {
							tx.oncomplete = () => resolve();
							tx.onabort = tx.onerror = () => (claimerGone ? resolve() : reject(tx.error ?? new Error("IDB aborted")));
						});
						const store = tx.objectStore("entries");
						const value = await Promise.all([
							new Promise<{ claimed: readonly Entry[]; rows: readonly RawRow[] }>((resolve, reject) => {
								const req = store.getAll(prefixRange(address)) as IDBRequest<RawRow[]>;
								req.onerror = () => reject(req.error ?? new Error("claim read failed"));
								req.onsuccess = () => {
									// Rule 2: once claimer's holder row was stored, every write (including Take) verifies it inside the transaction.
									const now = Date.now();
									const newRowId = holderRowId(newHolderId);
									if (claimOptions.ensureRow) {
										store.put({
											v: 1,
											address,
											id: newRowId,
											kind: "holder",
											holderId: newHolderId,
											at: now,
										} satisfies HolderRow);
									} else if (!req.result.some((r) => isHolderRow(r) && r.holderId === newHolderId)) {
										claimerGone = true;
										tx.abort();
										resolve({ claimed: [], rows: [] });
										return;
									}
									const taken = takeDeadHolder({
										address,
										rows: req.result,
										...(copy && { copy }),
										oldHolderId,
										newHolderId,
										clock,
										now,
									});
									for (const row of taken.puts) store.put(row);
									if (taken.deletedHolderRowId) store.delete([address, taken.deletedHolderRowId]);
									tx.commit?.();
									resolve({ claimed: taken.claimed, rows: taken.rows });
								};
							}),
							done,
						]);
						return value[0];
					}),
				);
				if (claimerGone) return { result: { ok: false, holderGone: true } };
				// Rule 2 Claim — Clean up: delete the copy and key, then the "over" mark last.
				mirror.cleanUpClaimed(address, oldHolderId);
				if (out.claimed.length > 0 || (copy && copy.ops.length > 0)) broadcast([address]);
				return { result: { ok: true, claimed: out.claimed, rows: out.rows, rowWritten: true } };
			} catch (error) {
				if (!isQuotaError(error)) throw error;
				// Rule 2 (one holder): on plain HTTP (no Web Locks to prove the old holder dead), if localStorage
				// was also too full to write the "over" mark and IDB could not delete its row, do not adopt yet.
				if (!locks && mirror.isAlive(address, oldHolderId)) throw error;
				// Rule 2 full-disk fallback: compute the same Take in memory and keep the old holder's lock held.
				const { rows } = await withClaimTimeout(readRows(address));
				if (!claimOptions.ensureRow && !rows.some((r) => isHolderRow(r) && r.holderId === newHolderId)) {
					return { result: { ok: false, holderGone: true } };
				}
				const taken = takeDeadHolder({
					address,
					rows,
					...(copy && { copy }),
					oldHolderId,
					newHolderId,
					clock,
					now: Date.now(),
					includeReturnedFromCopy: true,
				});
				if (taken.claimed.length === 0 && taken.removed.length === 0 && !taken.deletedHolderRowId) {
					mirror.cleanUpClaimed(address, oldHolderId);
					return { result: { ok: true, claimed: [], rows } };
				}
				let releaseLock!: () => void;
				const hold = new Promise<void>((resolve) => {
					releaseLock = resolve;
				});
				return {
					result: {
						ok: false,
						fullDisk: true,
						claimed: taken.claimed,
						...(taken.removed.length > 0 && { removed: taken.removed }),
						expectedById: taken.expectedById,
						hasHolderRow: taken.deletedHolderRowId !== undefined,
						releaseLock,
					},
					hold,
				};
			}
		};

		if (!locks) {
			const { result } = await runUnderLock();
			return result;
		}
		if (claimOptions.signal?.aborted) return { ok: false };
		const lockOpts = claimOptions.wait
			? claimOptions.signal
				? { signal: claimOptions.signal }
				: {}
			: { ifAvailable: true as const };
		return new Promise<ClaimDeadResult>((resolve, reject) => {
			void locks
				.request(oldLockName, lockOpts, async (lock) => {
					if (!lock || claimOptions.signal?.aborted) {
						resolve({ ok: false });
						return;
					}
					try {
						const { result, hold } = await runUnderLock();
						resolve(result);
						if (hold) await hold;
					} catch (error) {
						reject(error);
					}
				})
				.catch((error) => {
					if (claimOptions.signal?.aborted) resolve({ ok: false });
					else reject(error);
				});
		});
	};

	const removeAllAddress = async (
		address: string,
		removerId: string,
		clock: RevisionClock,
		timeoutMs?: number,
	): Promise<void> => {
		let timedOut = false;
		let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
		const deadline =
			timeoutMs && timeoutMs > 0
				? new Promise<never>((_, reject) => {
						deadlineTimer = setTimeout(() => {
							timedOut = true;
							reject(new Error("Outbox removeAll timed out"));
						}, timeoutMs);
					})
				: undefined;
		const bounded = <T>(p: Promise<T>): Promise<T> => (deadline ? Promise.race([p, deadline]) : p);
		const targetHolders = new Set<string>();
		let markedAny = false;
		let completed = false;
		try {
			// Ensure IndexedDB can be opened before marking living holders "over" (avoids stale marks on silent DB).
			await bounded(dbHandle.open());
			// Rule 2: mark existing holders of `address` as "over" first so any concurrent hidden window writing
			// after removeAll starts sees its place is gone and opens a fresh holder instead of having new words wiped.
			for (const hid of mirror.holderIdsFor(address)) {
				targetHolders.add(hid);
				mirror.markOver(address, hid);
				markedAny = true;
			}
			const copies = mirror.readAddress(address).filter((c) => targetHolders.has(c.holderId));
			try {
				await bounded(
					runTx("readwrite", (store, tx, done) =>
						new Promise<void>((resolve, reject) => {
							const req = store.getAll(prefixRange(address)) as IDBRequest<RawRow[]>;
							req.onerror = () => reject(req.error ?? new Error("removeAll failed"));
							req.onsuccess = () => {
								if (timedOut) {
									tx.abort();
									resolve();
									return;
								}
								const ids = new Set<string>();
								for (const row of req.result) {
									if (typeof row?.rev === "number") clock.observe(row.rev);
									if (isValidEntry(row)) ids.add(row.id);
									// Rule 2: removeAll deletes all holder rows of the address in the same transaction.
									if (isHolderRow(row)) {
										targetHolders.add(row.holderId);
										store.delete([address, row.id]);
									}
								}
								for (const copy of copies) {
									for (const op of copy.ops) {
										if (op.op === "put") {
											clock.observe(op.entry.rev);
											ids.add(op.entry.id);
										} else {
											clock.observe(op.rev);
											ids.add(op.id);
										}
									}
								}
								const now = Date.now();
								for (const id of ids) {
									store.put({
										v: 1,
										address,
										id,
										rev: clock.next(),
										lastBy: removerId,
										removed: true,
										at: now,
									} satisfies RemovedRow);
								}
								tx.commit?.();
								void done.then(
									() => {
										mirror.deleteAllAddress(address, targetHolders);
										mirror.markWiped(address, removerId);
									},
									() => {},
								);
								resolve();
							};
						}),
					),
				);
				completed = true;
			} catch (error) {
				if (timedOut || !isQuotaError(error)) throw error;
				// On a full disk, if IndexedDB holds no live entries or holder rows for this address
				// (everything lived only in localStorage copies), deleting the copies completes removeAll cleanly.
				const { rows } = await bounded(readRows(address));
				if (rows.some((r) => isValidEntry(r) || isHolderRow(r))) throw error;
				mirror.deleteAllAddress(address, targetHolders);
				mirror.markWiped(address, removerId);
				completed = true;
			}
		} finally {
			if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
			if (completed) broadcast([address], [address], removerId);
			else if (markedAny) broadcast([address]);
		}
	};

	return {
		scope,
		acquireLock,
		heldHolders,
		openHolder,
		closeHolder,
		readAddress: async (address) => {
			const { rows, corrupt } = await readRows(address);
			return { rows, corrupt, copies: mirror.readAddress(address), overHolders: mirror.overHolders(address) };
		},
		listAll: async () => {
			const { rows, corrupt } = await readRows();
			return { rows, corrupt, copies: mirror.readAll() };
		},
		casWrite,
		claimDeadHolder,
		removeAllAddress,
		initCopyKey: (address, holderId) => mirror.initKey(address, holderId),
		hasCopyKey: (address, holderId) => mirror.isAlive(address, holderId),
		isMarkedOver: (address, holderId) => mirror.isMarkedOver(address, holderId),
		saveCopy: (address, holderId, ops, options) => mirror.save(address, holderId, ops, options),
		clearCopy: (address, holderId) => mirror.clear(address, holderId),
		deleteCopyKey: (address, holderId) => mirror.deleteKey(address, holderId),
		finishClaimCopy: (address, oldHolderId) => mirror.cleanUpClaimed(address, oldHolderId),
		follow: (fn) => {
			followers.add(fn);
			return () => {
				followers.delete(fn);
			};
		},
		followWiped: (fn) => {
			wipeFollowers.add(fn);
			return () => {
				wipeFollowers.delete(fn);
			};
		},
		wipeToken: (address) => mirror.wipeToken(address),
		announce: (address) => broadcast([address]),
		dispose: () => {
			dbHandle.close();
			channel?.close();
			followers.clear();
			(globalThis as { removeEventListener?: (t: string, f: (e: { key?: string | null }) => void) => void }).removeEventListener?.("storage", onStorage);
		},
	};
}
