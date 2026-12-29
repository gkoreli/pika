/**
 * packages/agent-modules/orchestration/council.ts — Opt-in Council extension entry.
 *
 * Referenced by `AGENT_OPTIONAL_MODULES.council.entry` in `packages/agent-modules/manifest.ts`
 * and loaded strictly before `./pika/index.ts` when `"council"` is enabled via
 * `$PIKA_NODE_HOME/config.json` (`optionalModules`) or `PIKA_OPTIONAL_MODULES`.
 * This is the ONLY council entry point (RFC-016 Phase C single-entry cleanup): the core
 * orchestration extension never registers council itself. The claim is scoped to the
 * registry load's `pi`, so a `session.reload()` re-registers cleanly.
 */
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type AgentHostContext, createAgentHostContext } from "../host-context.ts";
import { registerCouncil } from "./src/council/index.ts";
import { getOrchestrationKernel } from "./src/kernel.ts";

export function createModule(host: AgentHostContext = createAgentHostContext()): ExtensionFactory {
	return function councilOptionalExtension(pi: ExtensionAPI): void {
		const kernel = getOrchestrationKernel(host);
		if (!kernel.claimExtensionLoad(pi, "council")) return;
		registerCouncil(pi, kernel);
	};
}

export default function councilOptionalExtension(pi: ExtensionAPI): void {
	const kernel = getOrchestrationKernel();
	if (!kernel.claimExtensionLoad(pi, "council")) return;
	registerCouncil(pi, kernel);
}

export {
	assertCouncilModelsAvailable,
	buildRound1Prompt,
	buildRound2Prompt,
	COUNCIL_MEMBER_IDS,
	COUNCIL_MEMBERS,
	COUNCIL_MENTION_RE,
	COUNCIL_REPORT_MESSAGE_TYPE,
	formatCouncilReport,
	registerCouncil,
	resolveCouncilMembers,
	rotatePeersForMember,
	scrubModelIdentity,
} from "./src/council/index.ts";
