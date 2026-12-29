import { createHash } from "node:crypto";
import { probeSandboxBackend, wrapSandboxLaunch } from "../../../shared/sandbox/backend.ts";
import {
	SANDBOX_BASH_MARKER,
	SANDBOX_EVENT,
	type LaunchGate,
	type PreparedLaunch,
	type SandboxAuthority,
	type SandboxExecutor,
	type SandboxOperation,
	type SandboxRequest,
	type ShellLaunch,
} from "../../../sandbox-contract.ts";
import type { ProcessManager } from "../types.ts";

/**
 * Executor side of the sandbox pairing (RFC-013 §4, §6.4): answers
 * `SANDBOX_EVENT` for `target: "processes"` strictly for the exact session
 * object, probes the OS backend fail-closed, and adapts `prepare` into a
 * `LaunchGate` whose `key` covers the effective mode + sorted policy for
 * process-reuse matching. An incompatible manager (`sandboxVersion !== 1`)
 * fails `probe()` closed.
 */
export class SandboxProcessAdapter implements SandboxExecutor {
	#manager: () => ProcessManager | undefined;
	#cache: { at: number; ok: boolean } | undefined;
	#inFlight: Promise<void> | undefined;

	constructor(manager: () => ProcessManager | undefined) {
		this.#manager = manager;
	}

	async probe(): Promise<void> {
		const manager = this.#manager();
		if (!manager || manager.sandboxVersion !== 1) {
			throw new Error("Process manager does not support the sandbox substrate (sandboxVersion 1 required); launches are blocked.");
		}
		const now = Date.now();
		if (this.#cache && now - this.#cache.at < (this.#cache.ok ? 60_000 : 15_000)) {
			if (!this.#cache.ok) throw new Error("OS sandbox backend probe failed recently; launches are blocked.");
			return;
		}
		this.#inFlight ??= (async () => {
			try {
				probeSandboxBackend();
				this.#cache = { at: Date.now(), ok: true };
			} catch (error) {
				this.#cache = { at: Date.now(), ok: false };
				throw error;
			} finally {
				this.#inFlight = undefined;
			}
		})();
		await this.#inFlight;
	}

	running(): string[] {
		const manager = this.#manager();
		if (!manager) return [];
		return manager.list().filter((p) => p.status === "starting" || p.status === "running" || p.status === "ready" || p.status === "stopping").map((p) => p.name);
	}

	/** Builds the per-invocation gate. `authority` comes from the session pairing. */
	gateFor(authority: SandboxAuthority): LaunchGate {
		const adapter = this;
		return {
			owner: authority.owner,
			async prepare(operation: SandboxOperation, shell: ShellLaunch): Promise<PreparedLaunch> {
				await adapter.probe();
				const permit = await authority.authorize(operation);
				const wrapped = wrapSandboxLaunch(permit.policy, shell);
				const key = sandboxPolicyKey(permit.policy, operation.kind);
				return {
					key,
					launch: wrapped,
					commit: async <T>(spawnFn: (hold?: { started(pid: number): Promise<void> | void; finish(outcome: "not-started" | "gone" | "unknown"): Promise<void> | void }) => T): Promise<T> => {
						if (wrapped.revalidate) wrapped.revalidate();
						return permit.commit(spawnFn);
					},
				};
			},
		};
	}
}

export function sandboxPolicyKey(policy: import("../../../sandbox-contract.ts").SandboxPolicy, kind: string): string {
	const payload = JSON.stringify({
		kind,
		w: countSorted(policy.writableDirectories),
		f: countSorted(policy.writableFiles),
		r: countSorted(policy.readOnly),
		x: countSorted(policy.fixed),
		d: countSorted(policy.deniedReadRoots ?? []),
		o: countSorted(policy.readableReopens ?? []),
	});
	return createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

function countSorted(list: readonly string[]): string[] {
	return [...new Set(list)].sort();
}

/**
 * Resolves the unified LaunchGate for a session object by pairing with the
 * workspace SandboxAuthority over SANDBOX_EVENT (exact session object only).
 * Returns undefined when no authority is paired (sandbox unrequired/off);
 * throws fail-closed when pairing is required but the executor is missing.
 */
export async function resolveLaunchGateForSession(
	events: { emit(channel: string, data: unknown): void; on(channel: string, listener: (data: unknown) => void): () => void },
	sessionObject: object,
	adapter: SandboxProcessAdapter,
	required: boolean,
): Promise<import("../../../sandbox-contract.ts").LaunchGate | undefined> {
	let authority: import("../../../sandbox-contract.ts").SandboxAuthority | undefined;
	const off = events.on(SANDBOX_EVENT, (data: unknown) => {
		const request = data as import("../../../sandbox-contract.ts").SandboxRequest;
		if (request.session === sessionObject && request.target === "workspace") {
			request.reply = (a) => { authority = a; };
		}
	});
	try {
		events.emit(SANDBOX_EVENT, { target: "workspace", session: sessionObject, reply: (a: import("../../../sandbox-contract.ts").SandboxAuthority) => { authority = a; } } as import("../../../sandbox-contract.ts").SandboxRequest);
	} finally {
		off();
	}
	if (!authority) {
		if (required) throw new Error("Sandbox authority is required but no workspace authority answered for this session; launch blocked.");
		return undefined;
	}
	if (!authority.required()) return undefined;
	return adapter.gateFor(authority);
}

/** The marker runtime.ts checks positively on the callable bash handler. */
export { SANDBOX_BASH_MARKER };

/**
 * Binds the adapter to a session object: replies to `SANDBOX_EVENT` requests
 * only when `request.session === sessionObject`. Returns an unsubscribe fn.
 */
export function bindSandboxExecutor(
	events: { on(channel: string, listener: (request: SandboxRequest) => void): void; off?: (channel: string, listener: (request: SandboxRequest) => void) => void },
	sessionObject: object,
	adapter: SandboxProcessAdapter,
): () => void {
	const listener = (request: SandboxRequest) => {
		if (request.session !== sessionObject) return;
		if (request.target === "processes") request.reply(adapter);
	};
	events.on(SANDBOX_EVENT, listener);
	return () => {
		events.off?.(SANDBOX_EVENT, listener);
	};
}
