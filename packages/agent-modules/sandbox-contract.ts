/**
 * Pure cross-module sandbox contract (RFC-013 §4.1). Zero I/O, zero runtime
 * imports: `scratch` (authority), `processes` (executor), and `orchestration`
 * (child binding) pair over `pi.events` with `SANDBOX_EVENT`, strictly matching
 * the activation's exact session object reference.
 */
export const SANDBOX_EVENT = "pika.sandbox.v1";
export const SANDBOX_ENTRY = "pika.sandbox";
export const SANDBOX_PARENT_REFRESH_EVENT = "pika.sandbox.refresh-parent.v1";
export const SANDBOX_BASH_MARKER = Symbol("pika.sandbox.bash");

export type SandboxBackendKind = "seatbelt" | "bubblewrap" | "unsupported";
export type SandboxSwitchSource =
	| "default"
	| "config"
	| "sandbox_json"
	| "user"
	| "fork"
	| "exec_floor"
	| "legacy";

export interface SandboxPolicy {
	writableDirectories: string[];
	writableFiles: string[];
	/** Read-only even inside a writable tree. A more specific validated reopen may override. */
	readOnly: string[];
	/** Preserve these directory entries (no unlink/rename) without denying writes beneath them. */
	fixed: string[];
	/** Read-denied parent subtrees (`$PIKA_NODE_HOME`, `~/.pi/agent`) for `execFloor !== "full"`. */
	deniedReadRoots?: string[];
	/** Floor-authorized read reopens beneath `deniedReadRoots` (`runtime/`, `tools/`, own scratch/tmp). */
	readableReopens?: string[];
}

export interface SandboxOperation {
	kind: "bash" | "start" | "restart" | "check";
	command: string;
	cwd: string;
}

export interface ShellLaunch {
	file: string;
	args: string[];
	env: NodeJS.ProcessEnv;
}

/** Caller owns the launched process group, including descendants that outlive the shell. */
export interface GroupHold {
	started(pid: number): Promise<void> | void;
	finish(outcome: "not-started" | "gone" | "unknown"): Promise<void> | void;
}

export interface SandboxPermit {
	policy: SandboxPolicy;
	/** Revalidate under the registry lock and run spawn synchronously inside it. */
	commit<T>(spawn: (hold?: GroupHold) => T): Promise<T>;
}

export interface SandboxAuthority {
	/** Stable across reload/resume/hibernation; distinct across forks or copied session files. */
	owner: string;
	required(): boolean;
	authorize(operation: SandboxOperation): Promise<SandboxPermit>;
}

export interface SandboxExecutor {
	/** Throws when protection is unavailable, including an incompatible process manager. */
	probe(): Promise<void>;
	running(): string[];
}

export type SandboxRequest =
	| { target: "workspace"; session: object; reply(authority: SandboxAuthority): void }
	| { target: "processes"; session: object; reply(executor: SandboxExecutor): void };

/** Per-invocation launch gate; ProcessManager never retains callbacks across restarts. */
export interface LaunchGate {
	owner: string;
	prepare(operation: SandboxOperation, shell: ShellLaunch): Promise<PreparedLaunch>;
}

export interface PreparedLaunch {
	/** Canonical serialized key covering effective mode + policy for process reuse matching. */
	key: string;
	launch: ShellLaunch;
	commit<T>(spawn: (hold?: GroupHold) => T): Promise<T>;
}

/** Maximum deduplicated policy paths across all arrays (admission cap, RFC-013 §5.1). */
export const MAX_SANDBOX_POLICY_PATHS = 256;

/** Counts deduplicated paths across every policy array. */
export function countSandboxPolicyPaths(policy: SandboxPolicy): number {
	const seen = new Set<string>();
	for (const list of [policy.writableDirectories, policy.writableFiles, policy.readOnly, policy.fixed, policy.deniedReadRoots ?? [], policy.readableReopens ?? []]) {
		for (const entry of list) seen.add(entry);
	}
	return seen.size;
}
