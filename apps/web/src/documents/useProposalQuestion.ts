import type { AgentRef, DocAnchor, Proposal, ProposalEdit } from "@pika/documents";
import { useEffect, useState } from "react";
import type { SurfaceContextChip } from "../nodes/workspace/surfaceContext";
import type { DocumentAgents } from "./host";
import { sameAgent } from "./ThreadNote";

export interface CloudQuestion {
	agent: AgentRef;
	edit: ProposalEdit;
	prompt: string;
}
type Pending = { target: string; chip: SurfaceContextChip; prompt?: string };
export function useProposalQuestion(
	agents: DocumentAgents,
	chipFor: (anchors: readonly DocAnchor[], label: string, quote: string) => SurfaceContextChip,
	ask: DocumentAgents["ask"],
	notify: (text: string, tone: "info" | "error") => void,
	noAgent: () => void,
) {
	const [question, setQuestion] = useState<CloudQuestion>();
	const [pending, setPending] = useState<Pending>();
	// Selection changes the composer. Wait for the intended session before
	// pinning a chip or inserting text, never send the question automatically.
	useEffect(() => {
		if (!pending) return;
		if (agents.activeId === pending.target) {
			setPending(undefined);
			ask(pending.chip, pending.prompt);
		} else if (!agents.targets.some((target) => target.id === pending.target)) {
			setPending(undefined);
			if (agents.activeId) notify("The author is no longer available.", "info");
			else noAgent();
		}
	}, [agents.activeId, agents.targets, pending, ask, noAgent, notify]);
	function askAbout(group: Proposal, edit: ProposalEdit, update: boolean) {
		if (group.author.kind !== "agent") return;
		const agent = group.author.agent;
		const target = agents.targets.find((t) => sameAgent(agent, t.ref));
		const prompt = !update
			? ""
			: edit.parts
				? "Please read proposal " + edit.id + " with document_read, check the current values and update it with document_script."
				: "Please update this proposal against the current text. Pass proposal " + edit.id + " to document_read and document_edit.";
		if (agent.conversationId) {
			if (!target || target.disabledReason) {
				notify(target?.disabledReason ?? "This conversation is unavailable.", "error");
				return;
			}
			setQuestion({ agent, edit, prompt });
			return;
		}
		const quote = [edit.before && "Current\n" + (edit.current ?? edit.before).text, edit.after && "Proposed\n" + edit.after.text]
			.filter(Boolean)
			.join("\n\n");
		const chip = chipFor(edit.anchor ? [edit.anchor] : [], edit.label, quote);
		if (!chip.document) return;
		const pinned = { ...chip, id: chip.id + ":proposal:" + edit.id, document: { ...chip.document, proposal: edit.id } };
		if (!target || target.disabledReason) {
			if (!agents.activeId) {
				if (!target && !agents.targets.some((entry) => entry.ref.nodeId)) noAgent();
				else notify(target?.disabledReason ?? "Open an agent to ask about this proposal.", "info");
				return;
			}
			if (agents.activeId !== agent.nodeId + ":" + agent.agentId) {
				notify("The author is unavailable. The proposal is attached for the current agent.", "info");
			}
		} else if (target.id !== agents.activeId) {
			setPending({ target: target.id, chip: pinned, prompt });
			agents.select(target.id);
			return;
		}
		ask(pinned, prompt);
	}
	return { askAbout, question, close: () => setQuestion(undefined) };
}
