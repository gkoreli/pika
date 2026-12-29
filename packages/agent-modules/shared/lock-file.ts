import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Claim-based lock-file primitives shared by the scratch registry and sandbox holds.
 *
 * A lock is created atomically with its JSON content already present (temp file +
 * hard link, falling back to `O_CREAT | O_EXCL`), so no contender ever observes an
 * empty lock file. A judged-stale lock is only replaced or removed while holding a
 * claim file named after the judged content hash; the target is re-read under the
 * claim and must still match the judged `raw` + `mtimeMs` before any mutation.
 */
export interface LockPayload {
	pid: number;
	host: string;
	token: string;
	ts: number;
}

export interface LockSnapshot {
	raw: string;
	mtimeMs: number;
	payload: LockPayload | null;
}

const errnoCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code;

export function parseLockPayload(raw: string): LockPayload | null {
	try {
		const parsed = JSON.parse(raw.trim()) as { pid?: unknown; host?: unknown; token?: unknown; ts?: unknown } | null;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
		if (typeof parsed.token !== "string" || parsed.token.length === 0) return null;
		return {
			pid: parsed.pid,
			host: typeof parsed.host === "string" ? parsed.host : "",
			token: parsed.token,
			ts: typeof parsed.ts === "number" && Number.isFinite(parsed.ts) ? parsed.ts : 0,
		};
	} catch {
		return null;
	}
}

export function serializeLockPayload(payload: LockPayload): string {
	return JSON.stringify(payload);
}

/** Reads a lock file snapshot, or `undefined` when it does not exist. */
export function readLockFile(lockPath: string): LockSnapshot | undefined {
	let fd: number;
	try {
		fd = fs.openSync(lockPath, "r");
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return undefined;
		throw error;
	}
	try {
		const raw = fs.readFileSync(fd, "utf8");
		return { raw, mtimeMs: fs.fstatSync(fd).mtimeMs, payload: parseLockPayload(raw) };
	} finally {
		fs.closeSync(fd);
	}
}

function writeAll(fd: number, text: string): void {
	fs.writeFileSync(fd, text, "utf8");
}

/**
 * Creates `lockPath` atomically with `payload` already written.
 * Returns `false` when the lock already exists (a contender holds it).
 */
export function createLockFile(lockPath: string, payload: LockPayload): boolean {
	const tmpPath = `${lockPath}.tmp.${process.pid}.${payload.token.slice(0, 8)}.${randomUUID().slice(0, 8)}`;
	const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
	try {
		writeAll(fd, serializeLockPayload(payload));
	} catch (error) {
		try {
			fs.closeSync(fd);
		} catch {
			// Ignore close error.
		}
		try {
			fs.unlinkSync(tmpPath);
		} catch {
			// Ignore cleanup error.
		}
		throw error;
	}
	fs.closeSync(fd);
	try {
		fs.linkSync(tmpPath, lockPath);
	} catch (error) {
		const code = errnoCode(error);
		if (code === "EEXIST") {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// Ignore cleanup error.
			}
			return false;
		}
		if (code === "EXDEV" || code === "EPERM" || code === "ENOSYS" || code === "ENOTSUP" || code === "EOPNOTSUPP") {
			// Filesystem without hard links (e.g. exFAT): fall back to O_EXCL creation.
			try {
				const out = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
				try {
					writeAll(out, serializeLockPayload(payload));
				} finally {
					fs.closeSync(out);
				}
				return true;
			} catch (fallbackError) {
				if (errnoCode(fallbackError) === "EEXIST") return false;
				throw fallbackError;
			} finally {
				try {
					fs.unlinkSync(tmpPath);
				} catch {
					// Ignore cleanup error.
				}
			}
		}
		throw error;
	}
	try {
		fs.unlinkSync(tmpPath);
	} catch {
		// Ignore cleanup error.
	}
	return true;
}

function claimPathFor(lockPath: string, judgedRaw: string): string {
	const digest = createHash("sha256").update(`${path.basename(lockPath)}\0${judgedRaw}`).digest("hex").slice(0, 32);
	return `${lockPath}.claim.${digest}`;
}

/**
 * Acquires the claim for a judged lock snapshot. Returns the claim path, or
 * `undefined` when another contender already holds the claim for the same judged
 * content (both contenders judged the same stale lock) or the lock changed.
 */
function acquireClaim(lockPath: string, judged: LockSnapshot): string | undefined {
	const claimPath = claimPathFor(lockPath, judged.raw);
	try {
		const fd = fs.openSync(claimPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
		try {
			writeAll(fd, serializeLockPayload({ pid: process.pid, host: "", token: randomUUID(), ts: Date.now() }));
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		if (errnoCode(error) === "EEXIST") return undefined;
		throw error;
	}
	// Re-read the target under the claim: it must be exactly what we judged.
	const current = readLockFile(lockPath);
	if (!current || current.raw !== judged.raw || current.mtimeMs !== judged.mtimeMs) {
		try {
			fs.unlinkSync(claimPath);
		} catch {
			// Ignore cleanup error.
		}
		return undefined;
	}
	return claimPath;
}

function releaseClaim(claimPath: string): void {
	try {
		fs.unlinkSync(claimPath);
	} catch {
		// Ignore cleanup error.
	}
}

/**
 * Replaces a judged lock with `next` only while holding the content claim.
 * Returns `true` when the replacement landed.
 */
export function replaceLockFile(lockPath: string, judged: LockSnapshot, next: LockPayload): boolean {
	const claimPath = acquireClaim(lockPath, judged);
	if (!claimPath) return false;
	try {
		const tmpPath = `${claimPath}.new.${randomUUID().slice(0, 8)}`;
		fs.writeFileSync(tmpPath, serializeLockPayload(next), { mode: 0o600 });
		try {
			fs.renameSync(tmpPath, lockPath);
		} finally {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// Already renamed (or rename failed): ignore.
			}
		}
		return true;
	} finally {
		releaseClaim(claimPath);
	}
}

/**
 * Removes a judged lock only while holding the content claim.
 * Returns `true` when the lock was removed by this call.
 */
export function removeLockFile(lockPath: string, judged: LockSnapshot): boolean {
	const claimPath = acquireClaim(lockPath, judged);
	if (!claimPath) return false;
	try {
		try {
			fs.unlinkSync(lockPath);
			return true;
		} catch (error) {
			if (errnoCode(error) === "ENOENT") return true;
			throw error;
		}
	} finally {
		releaseClaim(claimPath);
	}
}

export interface StaleLockJudgement {
	stale: boolean;
}

/**
 * Judges a lock snapshot stale: unparseable content older than `staleMs`, a token
 * this process still actively holds (never stale), a dead/reused owner pid, or an
 * owner whose last heartbeat is older than `staleMs`.
 */
export function judgeLockStale(
	snapshot: LockSnapshot,
	options: {
		staleMs: number;
		nowMs?: number;
		isPidAlive(pid: number): boolean;
		activeTokens?: ReadonlySet<string>;
	},
): boolean {
	const nowMs = options.nowMs ?? Date.now();
	if (!snapshot.payload) return nowMs - snapshot.mtimeMs >= options.staleMs;
	if (snapshot.payload.token && options.activeTokens?.has(snapshot.payload.token)) return false;
	if (snapshot.payload.pid === process.pid) return true;
	if (!options.isPidAlive(snapshot.payload.pid)) return true;
	return nowMs - (snapshot.payload.ts || snapshot.mtimeMs) >= options.staleMs;
}

/**
 * Attempts claim-based recovery of a judged-stale lock by removing it.
 * Returns `true` when the lock is now free for the caller to create.
 */
export function tryRecoverStaleLock(
	lockPath: string,
	options: {
		staleMs: number;
		nowMs?: number;
		isPidAlive(pid: number): boolean;
		activeTokens?: ReadonlySet<string>;
	},
): boolean {
	const snapshot = readLockFile(lockPath);
	if (!snapshot) return true;
	if (!judgeLockStale(snapshot, options)) return false;
	return removeLockFile(lockPath, snapshot);
}
