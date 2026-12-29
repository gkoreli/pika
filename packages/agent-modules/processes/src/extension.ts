import { join } from "node:path";
import { getAgentDir, getShellConfig, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveHostAgentDir, type AgentHostContext } from "../../host-context.ts";
import { registerBash } from "./bash.ts";
import { SandboxProcessAdapter, bindSandboxExecutor, resolveLaunchGateForSession } from "./sandbox/adapter.ts";
import type { LaunchGate } from "../../sandbox-contract.ts";
import { registerPsCommand } from "./commands.ts";
import { announceChange, serveFooter } from "./footer.ts";
import { registerBashGuard } from "./guard.ts";
import { createNotifier } from "./notify.ts";
import { requireManager, sharedState, type SharedState } from "./state.ts";
import { registerTools } from "./tools.ts";
import type { ManagerOptions, ProcessManager } from "./types.ts";

export type CreateManager = (options: ManagerOptions) => ProcessManager;

function startManager(create: CreateManager, state: SharedState, host?: AgentHostContext): ProcessManager {
	const shell = getShellConfig();
	if (shell.commandTransport === "stdin") throw new Error(`processes: shell ${shell.shell} takes commands on stdin, which process_start does not support.`);
	const sandboxRequired = host?.config?.sandbox?.execFloor !== undefined && host.config.sandbox.execFloor !== "full";
	state.manager = create({
		stateDir: join(resolveHostAgentDir(host) ?? getAgentDir(), "processes"),
		shell: { shell: shell.shell, args: shell.args },
		...(sandboxRequired ? { sandboxRequired: true } : {}),
	});
	if (!state.exitHookInstalled) {
		state.exitHookInstalled = true;
		process.on("exit", () => state.manager?.killAllSync());
	}
	return state.manager;
}

export function registerProcesses(pi: ExtensionAPI, create: CreateManager, host?: AgentHostContext): void {
	const state = sharedState(host);
	const getManager = () => requireManager(state);
	const instance = Symbol("processes instance");
	let close: (() => void) | undefined;

	const sandboxAdapter = new SandboxProcessAdapter(() => state.manager);
	const sandboxRequired = host?.config?.sandbox?.execFloor !== undefined && host.config.sandbox.execFloor !== "full";
	const gateForSession = async (sessionObject: object): Promise<LaunchGate | undefined> =>
		resolveLaunchGateForSession(
			pi.events as unknown as Parameters<typeof resolveLaunchGateForSession>[0],
			sessionObject,
			sandboxAdapter,
			sandboxRequired,
		);
	registerTools(pi, getManager, state, gateForSession);
	registerPsCommand(pi, getManager, state);
	// Every session but the root is a child (see SharedState.root).
	registerBash(pi, getManager, () => state.root !== instance, undefined, gateForSession);
	registerBashGuard(pi);

	pi.on("session_start", (event, ctx) => {
		if (!state.manager || (state.handoff && event.reason !== "startup")) {
			if (!state.manager) startManager(create, state, host);
			state.root = instance;
			state.handoff = false;
		}
		close?.();
		const notifier = createNotifier(pi, ctx, ctx.sessionManager.getSessionId(), state);
		const unsub = state.manager!.subscribe((ev) => (ev.type === "changed" ? announceChange(pi.events) : notifier.handle(ev)));
		const stopFooter = serveFooter(pi.events, () => state.manager);
		// Single activeDescendants registration: live managed processes (services,
		// tasks, promoted foreground bash) count once toward idle hibernation.
		const disposeDescendants = host?.activeDescendants.register("processes", () => (state.manager ? state.manager.list().filter((p) => p.status === "starting" || p.status === "running" || p.status === "ready" || p.status === "stopping").length : 0));
		announceChange(pi.events);
		const sessionObject = (ctx as unknown as { sessionManager?: object }).sessionManager ?? ctx;
		const unbindSandbox = bindSandboxExecutor(
			pi.events as unknown as Parameters<typeof bindSandboxExecutor>[0],
			sessionObject,
			sandboxAdapter,
		);
		close = () => { unsub(); stopFooter(); disposeDescendants?.(); unbindSandbox(); notifier.dispose(); };
	});

	pi.on("session_shutdown", async (event, ctx) => {
		close?.();
		close = undefined;
		if (state.root !== instance) {
			if (event.reason === "quit" && state.manager) {
				const sessionId = ctx.sessionManager.getSessionId();
				for (const [waitId, owner] of state.waits) {
					if (owner !== sessionId) continue;
					state.waits.delete(waitId);
					state.manager.cancelWait(waitId);
				}
			}
			return;
		}
		if (event.reason !== "quit") { state.handoff = true; return; }
		const manager = state.manager!;
		state.manager = undefined;
		state.root = undefined;
		state.waits.clear();
		await manager.shutdown();
	});
}
