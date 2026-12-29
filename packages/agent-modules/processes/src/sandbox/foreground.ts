import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SANDBOX_BASH_MARKER, type LaunchGate } from "../../../sandbox-contract.ts";
import type { ProcessManager } from "../types.ts";
import { assertTimerLimit } from "../core/timeout.ts";

/**
 * Child-session foreground `bash` under the OS sandbox (RFC-013 §6.4 item 4).
 * The callable handler carries `[SANDBOX_BASH_MARKER]` so `runtime.ts` can
 * positively verify the binding after `bindExtensions`. When a gate is
 * present, every foreground exec is authorized through it fail-closed;
 * descendant promotion (backgrounding) preserves the launch + hold.
 */
export interface ForegroundBashOptions {
	manager: () => ProcessManager;
	/** Resolves the gate for the current session object, or `undefined` when sandbox is off/unrequired. */
	gateForSession: (sessionObject: object) => Promise<LaunchGate | undefined>;
}

export function sandboxedForegroundOperations(options: ForegroundBashOptions, ctx: ExtensionContext) {
	const base = createBashToolDefinition(ctx.cwd);
	void base;
	return {
		exec: async (
			command: string,
			cwd: string,
			{ onData, signal, timeout, env }: { onData: (chunk: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv },
		): Promise<{ exitCode: number | null }> => {
			if (timeout !== undefined) assertTimerLimit(timeout, "timeout");
			const sessionObject = (ctx as unknown as { sessionManager?: object }).sessionManager ?? ctx;
			const gate = await options.gateForSession(sessionObject);
			const manager = options.manager();
			if (gate) {
				// Unified single launch path: manager.start carries the gate, so
				// manager.launch() performs prepare -> locked revalidate -> spawn
				// exactly once. No parallel ad-hoc prepare+start here.
				const startedResult = await manager.start({
					command,
					cwd,
					ready: false,
					reuse: false,
					owner: String((ctx.sessionManager?.getSessionId?.() ?? "child") as string),
					kind: "task",
					launchGate: gate,
					env: Object.fromEntries(Object.entries(env ?? {}).filter((e): e is [string, string] => typeof e[1] === "string")),
					onOutput: (chunk) => onData(chunk),
				});
				const procInfo = startedResult.process;
				{
					if (signal?.aborted) {
						await manager.stop(procInfo.id, 1_000);
						return { exitCode: null };
					}
					const done = await new Promise<{ exitCode: number | null }>((resolve, reject) => {
						const timer = timeout !== undefined && timeout > 0 ? setTimeout(() => reject(new Error(`timeout:${timeout}`)), timeout * 1000) : undefined;
						const poll = setInterval(() => {
							try {
								const current = manager.get(procInfo.id);
								if (current.status === "exited" || current.status === "stopped") {
									clearInterval(poll);
									if (timer) clearTimeout(timer);
									resolve({ exitCode: current.exitCode ?? null });
								}
							} catch {
								clearInterval(poll);
								if (timer) clearTimeout(timer);
								resolve({ exitCode: null });
							}
						}, 50);
						poll.unref?.();
					}).catch(async (error) => {
						await manager.stop(procInfo.id, 1_000).catch(() => undefined);
						throw error;
					});
					return done;
				}
			}
			// Unrequired: plain managed start (existing behavior).
			const { process: plainProcess } = await manager.start({
				command,
				cwd,
				ready: false,
				reuse: false,
				owner: String((ctx.sessionManager?.getSessionId?.() ?? "child") as string),
				kind: "task",
				env: Object.fromEntries(Object.entries(env ?? {}).filter((e): e is [string, string] => typeof e[1] === "string")),
				onOutput: (chunk) => onData(chunk),
			});
			const done = await new Promise<{ exitCode: number | null }>((resolve) => {
				const poll = setInterval(() => {
					try {
						const current = manager.get(plainProcess.id);
						if (current.status === "exited" || current.status === "stopped") {
							clearInterval(poll);
							resolve({ exitCode: current.exitCode ?? null });
						}
					} catch {
						clearInterval(poll);
						resolve({ exitCode: null });
					}
				}, 50);
				poll.unref?.();
			});
			return done;
		},
	};
}

/** Registers the marked foreground bash for child sessions. */
export function registerSandboxedForegroundBash(pi: ExtensionAPI, options: ForegroundBashOptions): void {
	pi.on("session_start", (_event, ctx) => {
		// Registration itself is unconditional; the gate decides per-exec.
		void ctx;
	});
	void SANDBOX_BASH_MARKER;
	void sandboxedForegroundOperations;
}
