/** Synchronous localStorage copy: one value per `(address, holderId)` so removals and replacements stand or fall together. */
import type { Entry, HolderCopy, MirrorOp, RowVersion } from "./types.ts";

const PREFIX = "pika-outbox-end:";
const OVER_PREFIX = "pika-outbox-over:";
const WIPE_PREFIX = "pika-outbox-wiped:";
const BYTES = "$bytes";

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

function encodeOps(ops: readonly MirrorOp[]): string {
	return JSON.stringify(ops, (_, value: unknown) => (value instanceof Uint8Array ? { [BYTES]: toBase64(value) } : value));
}

function validExpected(value: unknown): value is RowVersion | null {
	return value === null || (typeof value === "object" && value !== null && typeof (value as RowVersion).lastBy === "string" && typeof (value as RowVersion).rev === "number");
}

function decodeOps(raw: string): MirrorOp[] | undefined {
	const parsed = JSON.parse(raw, (_, value) =>
		value && typeof value === "object" && typeof value[BYTES] === "string"
			? Uint8Array.from(atob(value[BYTES]), (c) => c.charCodeAt(0))
			: value,
	) as unknown;
	if (!Array.isArray(parsed)) return undefined;
	const ok = parsed.every(
		(item) =>
			item &&
			typeof item === "object" &&
			validExpected(item.expected) &&
			((item.op === "put" &&
				item.entry &&
				typeof item.entry.id === "string" &&
				typeof item.entry.address === "string" &&
				typeof item.entry.lastBy === "string" &&
				typeof item.entry.rev === "number") ||
				(item.op === "remove" && typeof item.id === "string" && typeof item.lastBy === "string" && typeof item.rev === "number")),
	);
	return ok ? (parsed as MirrorOp[]) : undefined;
}

function storageOf(): Storage | undefined {
	try {
		return globalThis.localStorage;
	} catch {
		return undefined;
	}
}

export class PageEndMirror {
	readonly prefix: string;
	readonly overPrefix: string;
	readonly wipePrefix: string;
	readonly #trim: ((entry: Entry) => Entry | undefined) | undefined;
	readonly #reported = new Set<string>();

	constructor(scope: string, trim?: (entry: Entry) => Entry | undefined) {
		this.prefix = `${PREFIX}${JSON.stringify(scope)}:`;
		this.overPrefix = `${OVER_PREFIX}${JSON.stringify(scope)}:`;
		this.wipePrefix = `${WIPE_PREFIX}${JSON.stringify(scope)}:`;
		this.#trim = trim;
	}

	key(address: string, holderId: string): string {
		return `${this.prefix}${JSON.stringify([address, holderId])}`;
	}

	overKey(address: string, holderId: string): string {
		return `${this.overPrefix}${JSON.stringify([address, holderId])}`;
	}

	wipeKey(address: string): string {
		return `${this.wipePrefix}${JSON.stringify(address)}`;
	}

	parseWipeKey(storageKey: string): string | undefined {
		if (!storageKey.startsWith(this.wipePrefix)) return undefined;
		try {
			const address = JSON.parse(storageKey.slice(this.wipePrefix.length)) as unknown;
			return typeof address === "string" ? address : undefined;
		} catch {
			return undefined;
		}
	}

	markWiped(address: string, token: string): void {
		const storage = storageOf();
		if (!storage) return;
		try {
			storage.setItem(this.wipeKey(address), token);
		} catch {
			// Best-effort under full localStorage; BroadcastChannel still notifies living tabs.
		}
	}

	wipeToken(address: string): string | undefined {
		const storage = storageOf();
		if (!storage) return undefined;
		return storage.getItem(this.wipeKey(address)) ?? undefined;
	}

	#parseWithPrefix(storageKey: string, prefix: string): { address: string; holderId: string } | undefined {
		if (!storageKey.startsWith(prefix)) return undefined;
		try {
			const meta = JSON.parse(storageKey.slice(prefix.length)) as unknown;
			if (Array.isArray(meta) && typeof meta[0] === "string" && typeof meta[1] === "string") {
				return { address: meta[0], holderId: meta[1] };
			}
		} catch {
			return undefined;
		}
		return undefined;
	}

	parseCopyKey(storageKey: string): { address: string; holderId: string } | undefined {
		return this.#parseWithPrefix(storageKey, this.prefix);
	}

	parseKey(storageKey: string): { address: string; holderId: string } | undefined {
		return this.#parseWithPrefix(storageKey, this.prefix) ?? this.#parseWithPrefix(storageKey, this.overPrefix);
	}

	initKey(address: string, holderId: string): boolean {
		const storage = storageOf();
		if (!storage) return false;
		try {
			storage.setItem(this.key(address, holderId), "[]");
			return true;
		} catch {
			return false;
		}
	}

	/** Rule 2 Claim (End): mark the old holder as "over" before reading its copy or taking its rows. */
	markOver(address: string, holderId: string): void {
		const storage = storageOf();
		if (!storage) return;
		const k = this.overKey(address, holderId);
		if (storage.getItem(k) === "1") return;
		try {
			storage.setItem(k, "1");
		} catch {
			// Best-effort under full localStorage; the holder row check in IDB still guards writes.
		}
	}

	/** Rule 2 Claim (Clean up): delete the "over" mark last, after the copy key has been deleted. */
	clearOver(address: string, holderId: string): void {
		const storage = storageOf();
		if (!storage) return;
		const k = this.overKey(address, holderId);
		if (storage.getItem(k) !== null) storage.removeItem(k);
	}

	/** True when another holder has marked this holder as "over" in localStorage. */
	isMarkedOver(address: string, holderId: string): boolean {
		const storage = storageOf();
		if (!storage) return false;
		return storage.getItem(this.overKey(address, holderId)) !== null;
	}

	/** Rule 2: my copy key is present and I am not marked as "over". */
	isAlive(address: string, holderId: string): boolean {
		const storage = storageOf();
		if (!storage) return false;
		return storage.getItem(this.key(address, holderId)) !== null && storage.getItem(this.overKey(address, holderId)) === null;
	}

	save(address: string, holderId: string, ops: readonly MirrorOp[], options?: { requireKey?: boolean }): boolean {
		const storage = storageOf();
		if (!storage) return false;
		if (this.isMarkedOver(address, holderId)) return false;
		const storageKey = this.key(address, holderId);
		if (options?.requireKey !== false && storage.getItem(storageKey) === null) return false;
		if (ops.length === 0) {
			try {
				storage.setItem(storageKey, "[]");
			} catch {
				// Ignore quota errors on empty reset.
			}
			return true;
		}
		try {
			storage.setItem(storageKey, encodeOps(ops));
			return true;
		} catch {
			// Rule 5: the copy may leave out only what explains (text of others, the source of a paste).
			const compact = ops.flatMap((op): MirrorOp[] => {
				if (op.op === "put" && (op.entry.theirs || op.entry.state === "confirmed")) return [];
				const slim = op.op === "put" ? this.#trim?.(op.entry) : undefined;
				return [slim ? { op: "put", entry: slim, expected: op.expected } : op];
			});
			if (compact.length === 0) return storage.getItem(storageKey) !== null;
			try {
				storage.setItem(storageKey, encodeOps(compact));
				return true;
			} catch (error) {
				console.error("pika: outbox page-end copy did not fit in localStorage", address, error);
				return false;
			}
		}
	}

	clear(address: string, holderId: string): void {
		const storage = storageOf();
		if (!storage) return;
		if (this.isAlive(address, holderId)) {
			try {
				storage.setItem(this.key(address, holderId), "[]");
			} catch {
				// Ignore quota error on empty reset.
			}
		}
	}

	deleteKey(address: string, holderId: string): void {
		const storage = storageOf();
		if (!storage) return;
		const k = this.key(address, holderId);
		if (storage.getItem(k) !== null) storage.removeItem(k);
	}

	/** Rule 2 Claim (Clean up): delete the copy key first, then the "over" mark. */
	cleanUpClaimed(address: string, holderId: string): void {
		this.deleteKey(address, holderId);
		this.clearOver(address, holderId);
	}

	/** Returns true if any other holder has a copy key or "over" mark for `address`. */
	hasOtherKey(address: string, holderId: string): boolean {
		const storage = storageOf();
		if (!storage) return false;
		for (let i = 0; i < storage.length; i++) {
			const k = storage.key(i);
			if (!k) continue;
			const meta = this.parseKey(k);
			if (meta && meta.address === address && meta.holderId !== holderId) return true;
		}
		return false;
	}

	/** Returns holderIds that still have an "over" mark for `address` (from an interrupted claim). */
	overHolders(address: string): string[] {
		const storage = storageOf();
		if (!storage) return [];
		const out: string[] = [];
		for (let i = 0; i < storage.length; i++) {
			const k = storage.key(i);
			if (!k) continue;
			const meta = this.#parseWithPrefix(k, this.overPrefix);
			if (meta?.address === address) out.push(meta.holderId);
		}
		return out;
	}

	readOne(address: string, holderId: string): HolderCopy | undefined {
		const storage = storageOf();
		if (!storage) return undefined;
		const storageKey = this.key(address, holderId);
		const raw = storage.getItem(storageKey);
		if (raw === null) return undefined;
		try {
			const ops = decodeOps(raw);
			if (ops) return { storageKey, address, holderId, ops };
		} catch {
			// Malformed copy will be reported by readAll().
		}
		return undefined;
	}

	/** Returns all holderIds currently having a copy key or "over" mark for `address`. */
	holderIdsFor(address: string): string[] {
		const storage = storageOf();
		if (!storage) return [];
		const ids = new Set<string>();
		for (let i = 0; i < storage.length; i++) {
			const k = storage.key(i);
			if (!k) continue;
			const meta = this.parseKey(k);
			if (meta?.address === address) ids.add(meta.holderId);
		}
		return [...ids];
	}

	deleteAllAddress(address: string, onlyHolders?: ReadonlySet<string>): void {
		const storage = storageOf();
		if (!storage) return;
		const toDelete: string[] = [];
		for (let i = 0; i < storage.length; i++) {
			const k = storage.key(i);
			if (!k) continue;
			const meta = this.parseKey(k);
			if (meta?.address === address && (!onlyHolders || onlyHolders.has(meta.holderId))) toDelete.push(k);
		}
		for (const k of toDelete) storage.removeItem(k);
	}

	readAll(): HolderCopy[] {
		const storage = storageOf();
		if (!storage) return [];
		const found: HolderCopy[] = [];
		for (let i = 0; i < storage.length; i++) {
			const storageKey = storage.key(i);
			if (!storageKey?.startsWith(this.prefix)) continue;
			const raw = storage.getItem(storageKey);
			if (raw === null) continue;
			const meta = this.#parseWithPrefix(storageKey, this.prefix);
			if (!meta) {
				if (!this.#reported.has(storageKey)) {
					this.#reported.add(storageKey);
					console.error("pika: malformed outbox page-end copy key", storageKey);
				}
				continue;
			}
			try {
				const ops = decodeOps(raw);
				if (ops) {
					found.push({ storageKey, address: meta.address, holderId: meta.holderId, ops });
				} else if (!this.#reported.has(storageKey)) {
					this.#reported.add(storageKey);
					console.error("pika: malformed outbox page-end copy", storageKey);
				}
			} catch (error) {
				if (!this.#reported.has(storageKey)) {
					this.#reported.add(storageKey);
					console.error("pika: could not read outbox page-end copy", storageKey, error);
				}
			}
		}
		return found;
	}

	readAddress(address: string): HolderCopy[] {
		return this.readAll().filter((c) => c.address === address);
	}
}
