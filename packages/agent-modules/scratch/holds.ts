import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pidGone, processStartSync } from "../shared/process-start.ts";
import { canonicalDirectoryIdentity as sharedCanonicalDirectoryIdentity, sameDirectory as sharedSameDirectory } from "../shared/sandbox/dir-identity.ts";
import { resolveCanonicalPath, scratchDir, writeJsonAtomicSync } from "./policy.ts";
import { withRegistryLock } from "./registry.ts";

/**
 * `.sandbox-state.json` sidecar: per-scratch-directory identity, stable session
 * owner hash, host PID start, and live process-group holds. The sidecar is
 * additive: `v0.10.0` never reads or rewrites it, so rollback leaves it intact.
 */
export interface ScratchHold {
	id: string;
	hostPid: number;
	hostStart?: string;
	groupPid?: number;
	groupStart?: string;
	uncertain?: true;
}

export interface SandboxStateEntry {
	directoryId: string;
	owner: string;
	pidStart?: string;
	holds?: ScratchHold[];
}

export interface SandboxStateFile {
	version: 1;
	entries: Record<string, SandboxStateEntry>;
}

export const sandboxStateFilePath = (cwd: string): string => path.join(scratchDir(cwd), ".sandbox-state.json");

const EMPTY_STATE: SandboxStateFile = { version: 1, entries: {} };

function parseState(raw: string): SandboxStateFile {
	try {
		const parsed = JSON.parse(raw) as { version?: unknown; entries?: unknown } | null;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { version: 1, entries: {} };
		const entries: Record<string, SandboxStateEntry> = {};
		const rawEntries = parsed.entries;
		if (rawEntries && typeof rawEntries === "object" && !Array.isArray(rawEntries)) {
			for (const [name, value] of Object.entries(rawEntries as Record<string, unknown>)) {
				if (!value || typeof value !== "object" || Array.isArray(value)) continue;
				const entry = value as Record<string, unknown>;
				if (typeof entry.directoryId !== "string" || typeof entry.owner !== "string") continue;
				entries[name] = {
					directoryId: entry.directoryId,
					owner: entry.owner,
					...(typeof entry.pidStart === "string" ? { pidStart: entry.pidStart } : {}),
					holds: Array.isArray(entry.holds)
						? (entry.holds.filter((h): h is ScratchHold => Boolean(h) && typeof h === "object" && typeof (h as ScratchHold).id === "string").map((h) => ({
								id: h.id,
								hostPid: typeof h.hostPid === "number" ? h.hostPid : 0,
								...(typeof h.hostStart === "string" ? { hostStart: h.hostStart } : {}),
								...(typeof h.groupPid === "number" ? { groupPid: h.groupPid } : {}),
								...(typeof h.groupStart === "string" ? { groupStart: h.groupStart } : {}),
								...(h.uncertain === true ? { uncertain: true as const } : {}),
							})))
						: [],
				};
			}
		}
		return { version: 1, entries };
	} catch {
		return { version: 1, entries: {} };
	}
}

export function readSandboxState(cwd: string): SandboxStateFile {
	try {
		return parseState(fs.readFileSync(sandboxStateFilePath(cwd), "utf8"));
	} catch {
		return { version: 1, entries: {} };
	}
}

function writeSandboxState(cwd: string, state: SandboxStateFile): void {
	writeJsonAtomicSync(sandboxStateFilePath(cwd), state);
}

/** Canonical directory identity `${dev}:${ino}:${birthtimeNs}`, or `undefined` when not a real directory. */
export function canonicalDirectoryIdentity(dir: string): string | undefined {
	return sharedCanonicalDirectoryIdentity(dir);
}

/** Same directory when dev:ino match and current birthtime is not newer than recorded (rsync -a safety). */
export function sameDirectory(recorded: string, current: string): boolean {
	return sharedSameDirectory(recorded, current);
}

/**
 * Stable session owner hash. Birthtime and PID are excluded so hibernation
 * (new agent-host pid) keeps ownership; a copied session file or fork gets a
 * different owner and cannot hijack another session's scratch directories.
 */
export function scratchOwnerHash(input: {
	sessionKey: string;
	sessionHeaderKey?: string;
	canonicalRoot: string;
	devIno: readonly [string | number, string | number];
	parentOwner?: string;
}): string {
	const payload = JSON.stringify([input.sessionKey, input.sessionHeaderKey ?? "", resolveCanonicalPath(input.canonicalRoot), [String(input.devIno[0]), String(input.devIno[1])], input.parentOwner ?? ""]);
	return createHash("sha256").update(payload).digest("hex");
}

export type HoldState = "live" | "gone" | "stale" | "unknown";

function groupAlive(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		return code === "EPERM";
	}
}

/**
 * Hold liveness truth table (RFC-013 §6.3):
 * - no group yet: host gone -> stale, otherwise unknown (conservative).
 * - group recorded: if group gone -> uncertain/hostGone ? stale : unknown;
 *   if group alive -> live.
 */
export function holdState(hold: ScratchHold): HoldState {
	const hostGone = pidGone(hold.hostPid, hold.hostStart);
	if (!hold.groupPid) return hostGone ? "stale" : "unknown";
	if (groupAlive(hold.groupPid)) return "live";
	if (pidGone(hold.groupPid, hold.groupStart)) return hold.uncertain || hostGone ? "stale" : "unknown";
	return hold.uncertain || hostGone ? "stale" : "unknown";
}

export function holdRetentionState(state: SandboxStateEntry | undefined): "live" | "unknown" | undefined {
	if (!state?.holds?.length) return undefined;
	let worst: "live" | "unknown" | undefined;
	for (const hold of state.holds) {
		const folded = holdState(hold);
		if (folded === "live") return "live";
		if (folded === "unknown") worst = "unknown";
	}
	return worst;
}

export interface ReopenOwnedOptions {
	/** Registry entry requires sameDirectory plus this predicate (released/pinned filtering by caller). */
	accept?: (entry: SandboxStateEntry, name: string) => boolean;
	maxHeld?: number;
}

/**
 * Re-acquires this session's own validated scratch directories after resume or
 * hibernation wake: entries whose recorded directory identity still matches,
 * with no live/unknown hold retention, are re-bound to the current pid. The
 * underlying registry rows must already pass the caller's acceptance rules.
 */
export async function reopenOwnedScratchDirs(
	cwd: string,
	owner: string,
	options: ReopenOwnedOptions = {},
): Promise<string[]> {
	const canonicalCwd = resolveCanonicalPath(cwd);
	return withRegistryLock(canonicalCwd, () => {
		const state = readSandboxState(canonicalCwd);
		const root = scratchDir(canonicalCwd);
		const reopened: string[] = [];
		let changed = false;
		for (const [name, entry] of Object.entries(state.entries)) {
			if (entry.owner !== owner) continue;
			if (options.accept && !options.accept(entry, name)) continue;
			if (holdRetentionState(entry)) continue;
			const dirPath = path.join(root, name);
			const currentId = canonicalDirectoryIdentity(dirPath);
			if (!currentId || !sameDirectory(entry.directoryId, currentId)) continue;
			if (options.maxHeld !== undefined && reopened.length >= options.maxHeld) continue;
			entry.pidStart = processStartSync(process.pid);
			reopened.push(name);
			changed = true;
		}
		if (changed) writeSandboxState(canonicalCwd, state);
		return reopened;
	});
}

export interface CommitScratchLaunchInput {
	cwd: string;
	name: string;
	owner: string;
}

/**
 * Pre-spawn hold transaction: records a PID-less `ScratchHold` under the
 * registry lock BEFORE spawn, returns a handle whose `started(pgid)` durably
 * records the group, and `finish` removes it (or marks it uncertain).
 *
 * Every sidecar mutation is a single locked read-modify-write via
 * `mutateState`: it reads the state, ensures the entry (directoryId+owner)
 * exists BEFORE `fn` mutates it, then writes — so a crash between spawn and
 * `finish` never loses the group: `started` persists `groupPid`/`groupStart`
 * under the lock before returning (pre-exec barrier; callers await it before
 * the workload runs), and `finish` cannot race other `withRegistryLock`
 * holders.
 */
export async function commitScratchLaunch<T>(
	input: CommitScratchLaunchInput,
	spawn: (hold: {
		started(pgid: number): Promise<void>;
		finish(outcome: "not-started" | "gone" | "unknown"): Promise<void>;
	}) => T,
): Promise<T> {
	const canonicalCwd = resolveCanonicalPath(input.cwd);
	const dirPath = path.join(scratchDir(canonicalCwd), input.name);
	const hold: ScratchHold = {
		id: randomUUID(),
		hostPid: process.pid,
		hostStart: processStartSync(process.pid),
	};
	let groupRecorded = false;
	const freshDirectoryId = (): string => canonicalDirectoryIdentity(dirPath) ?? "";
	/**
	 * Single locked read-modify-write of the sidecar: ensures the entry
	 * (directoryId+owner) exists BEFORE `fn` mutates it, all under
	 * `withRegistryLock` so concurrent mutations cannot lose updates.
	 */
	const mutateState = async (fn: (entry: SandboxStateEntry) => void): Promise<void> => {
		await withRegistryLock(canonicalCwd, () => {
			const state = readSandboxState(canonicalCwd);
			let entry = state.entries[input.name];
			if (!entry) {
				entry = { directoryId: freshDirectoryId(), owner: input.owner, holds: [] };
				state.entries[input.name] = entry;
			} else {
				if (!entry.directoryId) entry.directoryId = freshDirectoryId();
				entry.owner = input.owner;
			}
			entry.holds = entry.holds ?? [];
			fn(entry);
			writeSandboxState(canonicalCwd, state);
		});
	};
	/** Inserts this hold's record if missing (entry+hold BEFORE any field mutation), else replaces it with the in-memory snapshot. */
	const upsertHold = (entry: SandboxStateEntry): ScratchHold => {
		const holds = entry.holds ?? (entry.holds = []);
		const snapshot: ScratchHold = { ...hold };
		const index = holds.findIndex((h) => h.id === hold.id);
		if (index >= 0) holds[index] = snapshot;
		else holds.push(snapshot);
		return snapshot;
	};
	// Outer barrier: the entry+hold record is durable BEFORE spawn is invoked.
	await mutateState((entry) => {
		upsertHold(entry);
	});
	const handle = {
		async started(pgid: number): Promise<void> {
			groupRecorded = true;
			const groupStart = processStartSync(pgid);
			hold.groupPid = pgid;
			if (groupStart !== undefined) hold.groupStart = groupStart;
			else delete hold.groupStart;
			// Persist groupPid/groupStart to disk under the registry lock BEFORE
			// returning, so a crash before finish never loses the group.
			await mutateState((entry) => {
				const record = upsertHold(entry);
				record.groupPid = pgid;
				if (groupStart !== undefined) record.groupStart = groupStart;
				else delete record.groupStart;
			});
		},
		async finish(outcome: "not-started" | "gone" | "unknown"): Promise<void> {
			const markUncertain = outcome === "unknown" || (outcome === "not-started" && groupRecorded);
			await mutateState((entry) => {
				if (markUncertain) {
					upsertHold(entry).uncertain = true;
				} else {
					entry.holds = (entry.holds ?? []).filter((h) => h.id !== hold.id);
				}
			});
		},
	};
	try {
		return await spawn(handle);
	} catch (error) {
		await handle.finish(groupRecorded ? "unknown" : "not-started");
		throw error;
	}
}

/** Throws when a hold on `name` is live/unknown, preventing rename-based bypass. */
export function assertNoMovedHold(cwd: string, name: string): void {
	const state = readSandboxState(resolveCanonicalPath(cwd));
	const retention = holdRetentionState(state.entries[name]);
	if (retention) {
		throw new Error(`Scratch directory "${name}" has a ${retention} process-group hold; it cannot be moved or removed yet.`);
	}
}

export { EMPTY_STATE };
export const hostName = (): string => os.hostname();
