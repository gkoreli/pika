/**
 * What an agent was doing when a restart of the daemon cut it off, in one line for the owner. It names a tool or the
 * title of a question, never arguments, output or a command.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { sanitize, type FailedTurn, type PendingAgentUIRequest } from "@pika/protocol/protocol";
import { redactSecrets } from "./diagnostics.ts";

/** The end of a session file that is read: a turn's last step is there, and the daemon must not wait for a long file. */
const TAIL_BYTES = 1024 * 1024;
const MAX_TITLE_CHARS = 120;

/** `sessions.activity_json`: what the row's `run_state` does not say. */
export interface StoredActivity {
	/** The `generation` it was written with. An older build keeps the column but not its meaning, so another one is stale. */
	generation: number;
	/** The line for the question that is open. */
	waiting?: string;
	/** Subagents or processes work while the agent itself is idle. */
	background?: true;
	/** Set once a restart cut the agent off. */
	interrupted?: { at: number; doing?: string };
	/** The last turn that failed. It has its own number, so another `generation` does not make it stale. */
	failedTurn?: FailedTurn;
}

export function parseStoredActivity(raw: string | null | undefined, generation: number): StoredActivity | undefined {
	if (!raw) return undefined;
	const stored = JSON.parse(raw) as StoredActivity;
	if (stored.generation === generation) return stored;
	return stored.failedTurn ? { generation, failedTurn: stored.failedTurn } : undefined;
}

export function waitingLine(request: PendingAgentUIRequest): string {
	const approval = request.method === "confirm" || request.method === "diff_review" || request.method === "herder_review";
	const what = approval ? "Waiting for your approval" : "Waiting for your answer";
	const title = redactSecrets(sanitize(request.title)).replace(/\s+/g, " ").trim();
	if (!title) return what;
	const chars = [...title];
	return `${what}: ${chars.length > MAX_TITLE_CHARS ? `${chars.slice(0, MAX_TITLE_CHARS - 1).join("")}…` : title}`;
}

/** The tools whose calls have no result yet at the end of the session file. */
export function openToolCalls(sessionFile: string): string[] {
	const fd = openSync(sessionFile, "r");
	let text: string;
	let cut: boolean;
	try {
		const { size } = fstatSync(fd);
		const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
		cut = size > buffer.length;
		text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, size - buffer.length)).toString("utf8");
	} finally {
		closeSync(fd);
	}
	const lines = text.split("\n");
	if (cut) lines.shift();
	const answered = new Set<unknown>();
	for (const line of lines.reverse()) {
		let entry: { type?: unknown; message?: { role?: unknown; toolCallId?: unknown; content?: unknown } };
		try {
			entry = JSON.parse(line);
		} catch {
			continue; // An empty line, or the last one, half written when the machine stopped.
		}
		const message = entry.type === "message" ? entry.message : undefined;
		if (message?.role === "toolResult") answered.add(message.toolCallId);
		if (message?.role === "user") return [];
		if (message?.role !== "assistant") continue;
		const blocks = Array.isArray(message.content) ? (message.content as { type?: unknown; id?: unknown; name?: unknown }[]) : [];
		return blocks.flatMap((block) => (block.type === "toolCall" && !answered.has(block.id) && typeof block.name === "string" ? [block.name] : []));
	}
	return [];
}

export function toolsLine(tools: readonly string[]): string | undefined {
	const name = sanitize(tools[0]).replace(/\s+/g, " ").trim().slice(0, 64);
	if (!name) return undefined;
	return tools.length > 1 ? `Running ${name} and ${tools.length - 1} more` : `Running ${name}`;
}
