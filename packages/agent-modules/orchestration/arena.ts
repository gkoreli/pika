/**
 * packages/agent-modules/orchestration/arena.ts — Opt-in Foreman Arena extension entry.
 *
 * Referenced by `AGENT_OPTIONAL_MODULES.arena.entry` in `packages/agent-modules/manifest.ts`
 * and loaded strictly before `./pika/index.ts` when `"arena"` is enabled via
 * `$PIKA_NODE_HOME/config.json` (`optionalModules`) or `PIKA_OPTIONAL_MODULES`.
 * Registers the `foreman_arena` / `foreman_verdict` tools on top of the core
 * `Worker` + `Board` kernel — exactly once per registry load (claim is scoped to the
 * load's `pi`, so a `session.reload()` re-registers cleanly). Foreman mode without
 * this facade runs direct `worker_slot` dispatch only (no Arena tools, no Arena prompt).
 */
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type AgentHostContext, createAgentHostContext } from "../host-context.ts";
import { getOrchestrationKernel } from "./src/kernel.ts";
import { registerArena } from "./src/swarm/arena.ts";

export function createModule(host: AgentHostContext = createAgentHostContext()): ExtensionFactory {
	return function arenaOptionalExtension(pi: ExtensionAPI): void {
		const kernel = getOrchestrationKernel(host);
		if (!kernel.claimExtensionLoad(pi, "arena")) return;
		kernel.arenaActivity = registerArena(pi, kernel);
	};
}

export default function arenaOptionalExtension(pi: ExtensionAPI): void {
	const kernel = getOrchestrationKernel();
	if (!kernel.claimExtensionLoad(pi, "arena")) return;
	kernel.arenaActivity = registerArena(pi, kernel);
}

export { registerArena, ARENA_TOOL_NAMES } from "./src/swarm/arena.ts";
export type { RegisterArenaOptions } from "./src/swarm/arena.ts";
