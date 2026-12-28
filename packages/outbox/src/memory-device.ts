/** Pure in-memory Device implementing full CAS, per-holder locks, claim, and read-only listing (zero browser globals). */
import {
	type CasOp,
	type CasResult,
	casAllows,
	type ClaimDeadResult,
	type Device,
	type HolderRow,
	holderRowId,
	isHolderRow,
	isRemovedRow,
	isValidEntry,
	type LockHandle,
	type MirrorOp,
	type RawRow,
	type RemovedRow,
	type RevisionClock,
	takeDeadHolder,
} from "./types.ts";

export function createMemoryDevice(scope = "memory"): Device {
	const rows = new Map<string, RawRow>();
	const copies = new Map<string, { address: string; holderId: string; ops: readonly MirrorOp[] }>();
	const overMarks = new Set<string>();
	const heldLocks = new Map<string, { address: string; holderId: string; watchers: (() => void)[] }>();
	const followers = new Set<(addresses: readonly string[]) => void>();
	const wipeFollowers = new Set<(addresses: readonly string[], token?: string) => void>();
	const wipeTokens = new Map<string, string>();

	const rowKey = (address: string, id: string) => `${address}\0${id}`;
	const lockKey = (address: string, holderId: string) => `${address}\0${holderId}`;
	const copyKey = (address: string, holderId: string) => `${address}\0${holderId}`;
	const isAlivePlace = (address: string, holderId: string) => copies.has(copyKey(address, holderId)) && !overMarks.has(copyKey(address, holderId));

	const notify = (address: string) => {
		for (const fn of [...followers]) fn([address]);
	};
	const notifyWiped = (address: string, token?: string) => {
		for (const fn of [...wipeFollowers]) fn([address], token);
	};

	const addressRows = (address?: string): RawRow[] => {
		const out: RawRow[] = [];
		for (const row of rows.values()) {
			if (address === undefined || row.address === address) out.push(structuredClone(row));
		}
		return out;
	};

	const addressCopies = (address?: string) => {
		const out: { storageKey: string; address: string; holderId: string; ops: readonly MirrorOp[] }[] = [];
		for (const [storageKey, copy] of copies) {
			if (address === undefined || copy.address === address) {
				out.push({ storageKey, address: copy.address, holderId: copy.holderId, ops: structuredClone(copy.ops) });
			}
		}
		return out;
	};

	return {
		scope,
		acquireLock: async (address, holderId) => {
			const key = lockKey(address, holderId);
			let slot = heldLocks.get(key);
			if (!slot) {
				slot = { address, holderId, watchers: [] };
				heldLocks.set(key, slot);
			}
			let released = false;
			return {
				release: () => {
					if (released) return;
					released = true;
					const cur = heldLocks.get(key);
					if (cur === slot) {
						heldLocks.delete(key);
						for (const fn of cur.watchers.splice(0)) queueMicrotask(fn);
					}
				},
				isHeld: async () => !released && heldLocks.get(key) === slot,
			} satisfies LockHandle;
		},
		heldHolders: async (address) => {
			const held = new Set<string>();
			for (const slot of heldLocks.values()) if (slot.address === address) held.add(slot.holderId);
			return held;
		},
		openHolder: async (address, holderId, openOptions = {}) => {
			if (openOptions.checkPlace && !isAlivePlace(address, holderId)) {
				return { rows: [], corrupt: [], copies: [], holderGone: true };
			}
			const canPrune = openOptions.canPruneRemoved ? openOptions.canPruneRemoved() : true;
			const rowId = holderRowId(holderId);
			const holderRow: HolderRow = { v: 1, address, id: rowId, kind: "holder", holderId, at: Date.now() };
			rows.set(rowKey(address, rowId), holderRow as unknown as RawRow);
			let hasOtherHolder = false;
			for (const row of rows.values()) {
				if (row.address === address && isHolderRow(row) && row.holderId !== holderId) {
					hasOtherHolder = true;
					break;
				}
			}
			if (!hasOtherHolder) {
				for (const copy of copies.values()) {
					if (copy.address === address && copy.holderId !== holderId) {
						hasOtherHolder = true;
						break;
					}
				}
			}
			if (canPrune && !hasOtherHolder) {
				for (const [k, row] of [...rows]) {
					if (row.address === address && isRemovedRow(row)) rows.delete(k);
				}
			}
			return { rows: addressRows(address), corrupt: [], copies: addressCopies(address) };
		},
		closeHolder: async (address, holderId) => {
			const cKey = copyKey(address, holderId);
			const c = copies.get(cKey);
			if (c && c.ops.length > 0) return;
			for (const row of rows.values()) {
				if (row.address === address && isValidEntry(row) && row.holder === holderId) return;
			}
			rows.delete(rowKey(address, holderRowId(holderId)));
			copies.delete(cKey);
		},
		readAddress: async (address) => ({ rows: addressRows(address), corrupt: [], copies: addressCopies(address) }),
		listAll: async () => ({ rows: addressRows(), corrupt: [], copies: addressCopies() }),
		casWrite: async (address, holderId, ops: readonly CasOp[], writeOptions = {}): Promise<CasResult> => {
			const hasDeleteRows = (writeOptions.deleteHolderRows?.length ?? 0) > 0;
			if (ops.length === 0 && !hasDeleteRows) return { ok: true };
			if (writeOptions.checkPlace && !isAlivePlace(address, holderId)) {
				return { ok: false, holderGone: true };
			}
			if (!writeOptions.ensureRow && !isHolderRow(rows.get(rowKey(address, holderRowId(holderId))))) {
				return { ok: false, holderGone: true };
			}
			const toApply: CasOp[] = [];
			for (const op of ops) {
				const cur = rows.get(rowKey(address, op.id));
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
				if (verdict === "conflict") return { ok: false, entryConflict: true, conflictedId: op.id };
				if (verdict === "apply") toApply.push(op);
			}
			const now = Date.now();
			if (writeOptions.ensureRow) {
				const rowId = holderRowId(holderId);
				rows.set(rowKey(address, rowId), { v: 1, address, id: rowId, kind: "holder", holderId, at: now } as unknown as RawRow);
			}
			for (const op of toApply) {
				const key = rowKey(address, op.id);
				if (op.entry) rows.set(key, structuredClone(op.entry) as unknown as RawRow);
				else {
					rows.set(key, {
						v: 1,
						address,
						id: op.id,
						rev: op.rev,
						lastBy: holderId,
						removed: true,
						at: now,
					} satisfies RemovedRow as unknown as RawRow);
				}
			}
			for (const oldId of writeOptions.deleteHolderRows ?? []) {
				rows.delete(rowKey(address, holderRowId(oldId)));
			}
			notify(address);
			return { ok: true };
		},
		claimDeadHolder: async (address, newHolderId, oldHolderId, clock: RevisionClock, claimOptions = {}): Promise<ClaimDeadResult> => {
			if (claimOptions.checkPlace && !isAlivePlace(address, newHolderId)) return { ok: false, holderGone: true };
			const key = lockKey(address, oldHolderId);
			if (claimOptions.signal?.aborted) return { ok: false };
			if (heldLocks.has(key)) {
				if (!claimOptions.wait) return { ok: false };
				await new Promise<void>((resolve) => {
					const slot = heldLocks.get(key);
					if (!slot) return resolve();
					const onAbort = () => {
						const idx = slot.watchers.indexOf(onFree);
						if (idx >= 0) slot.watchers.splice(idx, 1);
						resolve();
					};
					const onFree = () => {
						claimOptions.signal?.removeEventListener("abort", onAbort);
						resolve();
					};
					claimOptions.signal?.addEventListener("abort", onAbort, { once: true });
					slot.watchers.push(onFree);
				});
				if (claimOptions.signal?.aborted || heldLocks.has(key)) return { ok: false };
			}
			if (claimOptions.checkPlace && !isAlivePlace(address, newHolderId)) return { ok: false, holderGone: true };
			const newRowKey = rowKey(address, holderRowId(newHolderId));
			if (claimOptions.ensureRow) {
				rows.set(newRowKey, { v: 1, address, id: holderRowId(newHolderId), kind: "holder", holderId: newHolderId, at: Date.now() } as unknown as RawRow);
			} else if (!isHolderRow(rows.get(newRowKey))) {
				return { ok: false, holderGone: true };
			}
			const cKey = copyKey(address, oldHolderId);
			overMarks.add(cKey);
			const copy = copies.get(cKey);
			const taken = takeDeadHolder({
				address,
				rows: addressRows(address),
				...(copy && { copy }),
				oldHolderId,
				newHolderId,
				clock,
				now: Date.now(),
			});
			for (const row of taken.puts) rows.set(rowKey(address, String(row.id)), structuredClone(row));
			if (taken.deletedHolderRowId) rows.delete(rowKey(address, taken.deletedHolderRowId));
			copies.delete(cKey);
			overMarks.delete(cKey);
			if (taken.claimed.length > 0 || (copy && copy.ops.length > 0)) notify(address);
			return { ok: true, claimed: taken.claimed, rows: addressRows(address), rowWritten: true };
		},
		removeAllAddress: async (address, removerId, clock) => {
			const ids = new Set<string>();
			for (const [k, row] of [...rows]) {
				if (row.address !== address) continue;
				if (typeof row.rev === "number") clock.observe(row.rev);
				if (isValidEntry(row)) ids.add(row.id);
				if (isHolderRow(row)) rows.delete(k);
			}
			for (const [k, copy] of [...copies]) {
				if (copy.address !== address) continue;
				for (const op of copy.ops) {
					if (op.op === "put") {
						clock.observe(op.entry.rev);
						ids.add(op.entry.id);
					} else {
						clock.observe(op.rev);
						ids.add(op.id);
					}
				}
				copies.delete(k);
			}
			const now = Date.now();
			for (const id of ids) {
				rows.set(rowKey(address, id), {
					v: 1,
					address,
					id,
					rev: clock.next(),
					lastBy: removerId,
					removed: true,
					at: now,
				} satisfies RemovedRow as unknown as RawRow);
			}
			wipeTokens.set(address, removerId);
			notify(address);
			notifyWiped(address, removerId);
		},
		initCopyKey: (address, holderId) => {
			const key = copyKey(address, holderId);
			if (!copies.has(key)) copies.set(key, { address, holderId, ops: [] });
			return true;
		},
		hasCopyKey: (address, holderId) => isAlivePlace(address, holderId),
		isMarkedOver: (address, holderId) => overMarks.has(copyKey(address, holderId)),
		saveCopy: (address, holderId, ops, options) => {
			const key = copyKey(address, holderId);
			if (overMarks.has(key)) return false;
			if (options?.requireKey !== false && !copies.has(key)) return false;
			copies.set(key, { address, holderId, ops: structuredClone(ops) });
			return true;
		},
		clearCopy: (address, holderId) => {
			const key = copyKey(address, holderId);
			if (isAlivePlace(address, holderId)) copies.set(key, { address, holderId, ops: [] });
		},
		deleteCopyKey: (address, holderId) => {
			copies.delete(copyKey(address, holderId));
		},
		finishClaimCopy: (address, oldHolderId) => {
			const key = copyKey(address, oldHolderId);
			copies.delete(key);
			overMarks.delete(key);
		},
		follow: (fn) => {
			followers.add(fn);
			return () => void followers.delete(fn);
		},
		followWiped: (fn) => {
			wipeFollowers.add(fn);
			return () => void wipeFollowers.delete(fn);
		},
		wipeToken: (address) => wipeTokens.get(address),
		announce: (address) => notify(address),
		dispose: () => {
			followers.clear();
		},
	};
}
