import { execFileSync } from "node:child_process";
import * as fs from "node:fs";

/**
 * PID start-time fingerprinting: distinguishes a live pid from a later process
 * that reused the same pid after the original exited.
 *
 * - Linux: `${bootId}:${ticks}` from `/proc/sys/kernel/random/boot_id` and field
 *   22 (`starttime`) of `/proc/<pid>/stat`, parsed after the last `)` so spaces
 *   or parentheses in `comm` never shift the fields.
 * - macOS: UTC epoch seconds parsed from `ps -o lstart= -p <pid>` under
 *   `{ TZ: "UTC0", LC_ALL: "C" }`.
 *
 * Unknown start times are treated conservatively: reuse is never assumed
 * without proof, so `pidReused` returns `false` when either side is unknown.
 */

const selfStartCache = new Map<number, string | undefined>();
let cachedBootId: string | undefined;

function bootId(): string | undefined {
	if (cachedBootId !== undefined) return cachedBootId === "" ? undefined : cachedBootId;
	try {
		cachedBootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
	} catch {
		cachedBootId = "";
	}
	return cachedBootId === "" ? undefined : cachedBootId;
}

function linuxProcessStart(pid: number): string | undefined {
	const boot = bootId();
	if (!boot) return undefined;
	let statText: string;
	try {
		statText = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch {
		return undefined;
	}
	const closeParen = statText.lastIndexOf(")");
	if (closeParen < 0) return undefined;
	const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
	// Fields after `)`: state(3) ppid(4) pgrp(5) session(6) tty_nr(7) tpgid(8)
	// flags(9) minflt(10) cminflt(11) majflt(12) cmajflt(13) utime(14)
	// stime(15) cutime(16) cstime(17) priority(18) nice(19) num_threads(20)
	// itrealvalue(21) starttime(22) -> index 19 in this slice.
	const startTicks = fields[19];
	if (startTicks === undefined || !/^\d+$/.test(startTicks)) return undefined;
	return `${boot}:${startTicks}`;
}

function macosProcessStart(pid: number): string | undefined {
	try {
		const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
			encoding: "utf8",
			env: { TZ: "UTC0", LC_ALL: "C" },
			timeout: 5_000,
		}).trim();
		if (!out) return undefined;
		const ms = Date.parse(out);
		if (!Number.isFinite(ms)) return undefined;
		return String(Math.floor(ms / 1000));
	} catch {
		return undefined;
	}
}

/** Start-time fingerprint for `pid`, or `undefined` when it cannot be determined. */
export function processStart(pid: number): string | undefined {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	if (pid === process.pid) return processStartSyncSelf();
	if (process.platform === "linux") return linuxProcessStart(pid);
	if (process.platform === "darwin") return macosProcessStart(pid);
	return undefined;
}

/** Synchronous start-time fingerprint (the async variant is for API symmetry). */
export function processStartSync(pid: number): string | undefined {
	return processStart(pid);
}

function processStartSyncSelf(): string | undefined {
	if (selfStartCache.has(process.pid)) return selfStartCache.get(process.pid);
	const value = process.platform === "linux" ? linuxProcessStart(process.pid) : process.platform === "darwin" ? macosProcessStart(process.pid) : undefined;
	selfStartCache.set(process.pid, value);
	return value;
}

/**
 * True only when both fingerprints are known and differ, proving the pid was
 * reused by a different process. Unknown either side is never reuse.
 */
export function pidReused(pid: number, recordedStart: string | undefined): boolean {
	if (!recordedStart) return false;
	const current = processStart(pid);
	if (current === undefined) return false;
	return current !== recordedStart;
}

/** True when the pid no longer names a live process: ESRCH, or proven reuse. */
export function pidGone(pid: number, recordedStart?: string): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return true;
	try {
		process.kill(pid, 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
	return recordedStart !== undefined ? pidReused(pid, recordedStart) : false;
}
