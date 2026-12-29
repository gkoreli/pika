import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { signalGroup, spawnWatchdog } from "./group.ts";

/**
 * Process-group launch primitives: spawn a detached shell whose pid is its
 * process-group id, optionally gated by a caller-supplied pre-exec barrier
 * (used by sandbox `commitScratchLaunch` to durably record a `ScratchHold`
 * before the child workload may proceed past the barrier).
 *
 * The barrier contract: `spawn` receives a synchronous `hold(pgid)` callback
 * that runs after the child exists; the shell itself is spawned paused at the
 * barrier wrapper only when the caller provides one, otherwise the command
 * runs immediately. In both cases `hold(pgid)` is invoked synchronously right
 * after spawn so the caller can record the group identity before returning.
 */

export interface LaunchGroupOptions {
	file: string;
	args: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
	/** Called synchronously right after spawn with the new process-group pid. */
	onGroupStarted?: (pgid: number) => void;
}

export interface LaunchedGroup {
	child: ChildProcessByStdio<null, Readable, Readable>;
	pid: number;
	pgid: number;
}

/**
 * Spawns `file args` detached (new process group, pgid === pid) with piped
 * stdout/stderr. Throws on spawn error before the group is established.
 */
export async function launchGroup(options: LaunchGroupOptions): Promise<LaunchedGroup> {
	const child = spawn(options.file, options.args, {
		cwd: options.cwd,
		env: options.env,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const pid = child.pid;
	if (pid === undefined) throw new Error(`Failed to start "${options.file}": spawn returned no pid.`);
	// Synchronous group registration: callers (ScratchHold) record pgid here,
	// before any await that could let the group exit unrecorded.
	options.onGroupStarted?.(pid);
	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => reject(new Error(`Failed to start "${options.file}": ${error.message}`));
		child.once("error", onError);
		child.once("spawn", () => {
			child.off("error", onError);
			resolve();
		});
	});
	return { child, pid, pgid: pid };
}

/**
 * Attaches the owner-death watchdog to a group: if the owner dies, the
 * watchdog SIGKILLs the group. Returns a stop function that reaps the watchdog.
 * Reaping tolerates the watchdog already being gone.
 */
export function attachWatchdog(ownerPid: number, pgid: number): () => void {
	const watchdog = spawnWatchdog(ownerPid, pgid);
	let stopped = false;
	const reap = () => {
		if (watchdog.exitCode !== null || watchdog.signalCode !== null || watchdog.pid === undefined) return;
		try {
			if (!signalGroup(watchdog.pid, "SIGKILL")) watchdog.kill("SIGKILL");
		} catch {
			try {
				watchdog.kill("SIGKILL");
			} catch {
				// Already gone.
			}
		}
	};
	watchdog.once("spawn", () => {
		if (stopped) reap();
	});
	return () => {
		stopped = true;
		reap();
	};
}
