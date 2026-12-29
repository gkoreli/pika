/**
 * packages/agent-modules/orchestration/herder.ts — Opt-in Herder extension entry.
 *
 * Referenced by `AGENT_OPTIONAL_MODULES.herder.entry` in `packages/agent-modules/manifest.ts`
 * and loaded strictly before `./pika/index.ts` when `"herder"` is enabled via
 * `$PIKA_NODE_HOME/config.json` (`optionalModules`) or `PIKA_OPTIONAL_MODULES`.
 * Registers the `herder` tool plus `/herder`, `/herder-improve`, and `/herder-simplify`
 * commands on top of the core `Worker` + `Board` kernel — exactly once per registry load
 * (claim is scoped to the load's `pi`, so a `session.reload()` re-registers cleanly).
 */
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type AgentHostContext, createAgentHostContext } from "../host-context.ts";
import { registerHerder } from "./src/herder/index.ts";
import { getOrchestrationKernel } from "./src/kernel.ts";

export function createModule(host: AgentHostContext = createAgentHostContext()): ExtensionFactory {
	return function herderOptionalExtension(pi: ExtensionAPI): void {
		const kernel = getOrchestrationKernel(host);
		if (!kernel.claimExtensionLoad(pi, "herder")) return;
		registerHerder(pi, kernel);
	};
}

export default function herderOptionalExtension(pi: ExtensionAPI): void {
	const kernel = getOrchestrationKernel();
	if (!kernel.claimExtensionLoad(pi, "herder")) return;
	registerHerder(pi, kernel);
}

export { registerHerder } from "./src/herder/index.ts";
