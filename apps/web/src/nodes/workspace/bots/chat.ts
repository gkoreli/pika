import type { NodeView } from "../../client";
import type { AgentInfo, BotRecord } from "../../contract";

/**
 * The one chat that a bot's page opens: the newest on the machine the bot has now. Only this one is marked as unread in
 * the Bots list and beside "Bots", because the page can open no other, so the mark of another could never be cleared.
 */
export function openBotChat(bot: Pick<BotRecord, "id" | "hostNodeId">, nodes: readonly NodeView[]): AgentInfo | undefined {
	const host = bot.hostNodeId ? nodes.find((node) => node.info.id === bot.hostNodeId) : undefined;
	const age = (agent: AgentInfo): number => agent.updatedAt ?? agent.createdAt ?? 0;
	return (host?.agents ?? [])
		.filter((agent) => !agent.archived && agent.kind === "bot" && agent.botId === bot.id && (!agent.botTriggerKind || agent.botTriggerKind === "chat"))
		.sort((a, b) => age(b) - age(a))[0];
}
