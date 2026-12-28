/** The agents that a remark on a file can go to. Types only: the document editor loads later than the workspace. */
import type { CompanionSessionOption } from "./CompanionAgentPane";
import type { CodeContextSelection } from "./surfaceContext";

export interface FileAgentTarget extends CompanionSessionOption {
	/** Why it cannot be chosen, as when its node does not have the file. */
	disabledReason?: string;
	agentId?: string | undefined;
	sessionId?: string | undefined;
}

export interface FileAgents {
	targets: readonly FileAgentTarget[];
	/** The one whose composer is shown. */
	activeId: string | undefined;
	/**
	 * Puts the place, its text, and the remark into the composer of an agent, or of the one shown. Sends nothing.
	 * False when no composer could be reached.
	 */
	ask: (targetId: string | undefined, selection: CodeContextSelection, remark: string) => Promise<boolean>;
}
