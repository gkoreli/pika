/**
 * packages/agent-modules/orchestration/index.ts — Core Pika-native orchestration extension.
 *
 * Core surface is strictly `Worker` + `Board` (+ `/swarm`, `/foreman`, `/agents` modes) on
 * one `WorkerRuntime` / `WorktreePool` kernel. `Herder`, `Foreman Arena`, and `council`
 * are decoupled opt-in extensions strictly on top of this core (RFC-016 Phase C):
 * - `./herder.ts`    — durable verified coding runs (`herder` tool, `/herder*` commands)
 * - `./arena.ts`     — blind Foreman Arena (`foreman_arena` / `foreman_verdict` tools)
 * - `./council.ts`   — single-entry three-model council (`council` tool, `/council` command)
 *
 * Enabled via `$PIKA_NODE_HOME/config.json` (`optionalModules`) or `PIKA_OPTIONAL_MODULES`
 * through `packages/agent-modules/manifest.ts` (`AGENT_OPTIONAL_MODULES`). This core entry
 * never registers those facades itself, so `Worker` + `Board` operate cleanly with zero
 * Herder/Arena/council coupling.
 */
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type AgentHostContext, createAgentHostContext } from "../host-context.ts";
import { registerAgentsCommand } from "./src/commands.ts";
import { getOrchestrationKernel, type OrchestrationKernel } from "./src/kernel.ts";
import { registerSwarmBoard } from "./src/swarm/board.ts";
import { registerSwarmCoach } from "./src/swarm/coach.ts";
import { registerSwarmMode } from "./src/swarm/mode.ts";
import { registerWorkerTool } from "./src/worker-tool.ts";

export function createOrchestrationExtension(kernelOverride?: OrchestrationKernel, hostOverride?: AgentHostContext): ExtensionFactory {
	return function orchestrationExtension(pi: ExtensionAPI): void {
		const kernel = kernelOverride ?? getOrchestrationKernel(hostOverride);
		let activeSessionId: string | undefined;
		let detachChannel: (() => void) | undefined;

		const attachForContext = (ctx: ExtensionContext) => {
			const sid = ctx.sessionManager.getSessionId();
			if (activeSessionId === sid && detachChannel) return;
			detachChannel?.();
			activeSessionId = sid;
			kernel.ensureSession(sid);
			detachChannel = kernel.runtime.attachSessionChannel(sid, pi);
		};

		pi.on("session_start", (_event, ctx) => attachForContext(ctx));
		pi.on("session_tree", (_event, ctx) => attachForContext(ctx));
		pi.on("agent_start", (_event, ctx) => {
			const sid = ctx?.sessionManager?.getSessionId?.() ?? activeSessionId;
			if (sid) kernel.runtime.onParentAgentStart(sid);
		});
		pi.on("turn_end", (event, ctx) => {
			const sid = ctx?.sessionManager?.getSessionId?.() ?? activeSessionId;
			const stopReason = (event as { message?: { stopReason?: string } } | undefined)?.message?.stopReason;
			if (sid) kernel.runtime.onParentTurnEnd(sid, stopReason);
		});
		pi.on("agent_end", (_event, ctx) => {
			const sid = ctx?.sessionManager?.getSessionId?.() ?? activeSessionId;
			if (sid) kernel.runtime.onParentAgentEnd(sid);
		});
		pi.on("session_shutdown", async (_event, ctx) => {
			const sid = ctx?.sessionManager?.getSessionId?.() ?? activeSessionId;
			detachChannel?.();
			detachChannel = undefined;
			activeSessionId = undefined;
			if (sid) {
				await kernel.runtime.disposeSession(sid);
				kernel.removeSession(sid);
			}
		});

		const isSwarmOn = registerSwarmMode(pi, kernel);
		registerSwarmBoard(pi, kernel, isSwarmOn);
		registerSwarmCoach(pi, kernel, isSwarmOn);
		registerWorkerTool(pi, kernel, isSwarmOn);
		registerAgentsCommand(pi, kernel);
	};
}

export function createModule(host: AgentHostContext = createAgentHostContext()): ExtensionFactory {
	return createOrchestrationExtension(undefined, host);
}

export default createOrchestrationExtension();

export { getOrchestrationKernel, OrchestrationKernel } from "./src/kernel.ts";
export { CompletionOutbox } from "./src/outbox.ts";
export { loadRoles, resolveRole, setRoleModelOverride } from "./src/roles.ts";
export { WorkerRuntime } from "./src/runtime.ts";
export { openVcs } from "./src/vcs.ts";
export { acquireWorkerWorktree, finalizeWorkerWorktree } from "./src/worktree.ts";
