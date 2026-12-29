/** What every authority checks before it stores something. */
import { byteLength } from "./encoding.ts";
import { type AgentRef, type Author, type DocAnchor, DOCUMENT_LIMITS as LIMITS, DocumentError } from "./types.ts";

export const OWNER: Author = { kind: "owner" };
export const actorKey = (author: Author) => (author.kind === "owner" ? "owner" : `agent:${author.agent.conversationId ?? author.agent.sessionId}`);

export function requireText(text: unknown, what: string, maxBytes: number): string {
	if (typeof text !== "string" || !text.trim()) throw new DocumentError("invalid_request", `${what} must not be empty`);
	if (byteLength(text) > maxBytes) throw new DocumentError("too_large", `${what} is larger than ${maxBytes} bytes`, { limit: maxBytes });
	return text;
}
export function requireId(id: unknown): string {
	if (typeof id !== "string" || !/^[A-Za-z0-9_:.-]{4,128}$/.test(id)) throw new DocumentError("invalid_request", "Malformed id");
	return id;
}
export function requireTitle(title: unknown): string {
	const trimmed = typeof title === "string" ? title.trim() : "";
	if (!trimmed || trimmed.length > LIMITS.titleChars) {
		throw new DocumentError("invalid_request", `A title has 1 to ${LIMITS.titleChars} characters`);
	}
	return trimmed;
}
export function requireAnchor(anchor: DocAnchor): DocAnchor {
	if (typeof anchor?.kind !== "string" || typeof anchor.quote !== "string" || typeof anchor.label !== "string" || anchor.data === undefined) {
		throw new DocumentError("invalid_request", "Malformed anchor");
	}
	if (byteLength(JSON.stringify(anchor)) > LIMITS.anchorBytes) {
		throw new DocumentError("too_large", `An anchor is at most ${LIMITS.anchorBytes} bytes; shorten its quote`, { limit: LIMITS.anchorBytes });
	}
	return anchor;
}
export function requireAgent(agent: AgentRef): AgentRef {
	if (typeof agent?.sessionId !== "string" || !agent.sessionId || typeof agent.name !== "string") {
		throw new DocumentError("invalid_request", "Malformed agent");
	}
	const { sessionId, name, nodeId, agentId, conversationId } = agent;
	const botId = typeof agent.botId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(agent.botId) ? agent.botId : undefined;
	const ref = { sessionId, name: name.slice(0, 120), ...(nodeId && { nodeId }), ...(agentId && { agentId }), ...(conversationId && { conversationId }), ...(botId && { botId }) };
	if (JSON.stringify(ref).length > 2_000) throw new DocumentError("invalid_request", "Malformed agent");
	return ref;
}

export function isTimeZone(value: unknown): value is string {
	if (typeof value !== "string" || value === "" || value.length > 100) return false;
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: value });
		return true;
	} catch (error) {
		if (error instanceof RangeError) return false;
		throw error;
	}
}
