/**
 * Why a run of a bot failed, in one sentence for its owner (`ownerReason`), and how a run really ended (`readRunEnd`).
 * The sentences are fixed: nothing of an error's text goes into them, so no secret, path, stack, or `@name` can.
 */
import { open } from "node:fs/promises";
import { buildIndexedBranchOrder, readSessionFileIndexAsync } from "./session-jsonl.ts";

export const MISSED_REASON = "The machine was off, or Pika did not run on it.";
/** `BotRunRecord.error` of a run that the daemon did not see end. */
export const INTERRUPTED_ERROR = "interrupted: the daemon stopped while the run was working";

const REFUSED = "The model provider refused the request:";
const REASONS: readonly (readonly [RegExp, string])[] = [
	[/^interrupted: the daemon stopped/, "The machine or Pika stopped while the bot was working."],
	[/access to protected node or agent state path is denied/i, "The bot is not allowed to work in its folder."],
	[/credit balance|billing|insufficient[_ ](?:quota|credit|funds|balance)|\b402\b/i, `${REFUSED} the account has no credit left.`],
	[/api[-_ ]?key|authentication|unauthori[sz]ed|\b401\b|(?:token|credentials?) (?:is |has |are )?(?:invalid|expired)/i, `${REFUSED} the key is not valid.`],
	[/rate[-_ ]?limit|too many requests|usage limit|quota|\b429\b/i, `${REFUSED} its limit is used up for now.`],
	[/permission_error|forbidden|\b403\b/i, `${REFUSED} the account may not use this model.`],
	[/context[-_ ](?:length|window)|prompt is too long|maximum context|too many tokens/i, "The work became too long for the model."],
	[/no model|unknown model|model[^\n]{0,80}(?:not found|not available|does not exist)|not_found_error/i, "The model of the bot is not available on this machine."],
	[/overloaded|internal server error|bad gateway|service unavailable|\b(?:500|502|503|504|529)\b/i, "The model provider has a problem and did not answer."],
	[/fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|socket hang up|network error|connection error/i, "The model provider could not be reached."],
	[/timed? ?out|ETIMEDOUT/i, "It took too long to answer."],
	[/^at most \d+ catalog agents/, "This machine has too many sessions."],
	[/agent host exited|worker exited/i, "The process of the bot ended before the work was done."],
];

/** The reason for the owner. The error itself stays in the run, where the owner can read it. */
export function ownerReason(error: string | null | undefined): string {
	const text = error ?? "";
	const turns = /maxTurns limit \((\d{1,4})\)/.exec(text)?.[1];
	if (turns) return `It took longer than the limit of ${turns} ${turns === "1" ? "turn" : "turns"}.`;
	return REASONS.find(([pattern]) => pattern.test(text))?.[1] ?? "Something went wrong. See the run for details.";
}

/** The same for the turn of an agent that is no bot: undefined when no sentence fits, or when it speaks of a bot. */
export function turnFailureReason(error: string | undefined): string | undefined {
	const reason = error === undefined ? undefined : REASONS.find(([pattern]) => pattern.test(error))?.[1];
	return reason && !/\bbot\b/.test(reason) ? reason : undefined;
}

/**
 * The line a room gets when a bot that was called there failed (`reason`) or ended without a text. It must wake nobody,
 * or two bots that fail call each other for ever. The server keeps no field that could mark it and pushes a post only to
 * the members that an `@` in its text names, as older nodes do too: so there is no `@` in it.
 */
export function roomFailureLine(reason: string | undefined, link: string | undefined): string {
	const says = reason ? `This did not work. ${reason}` : "There is no answer: the run ended without a text.";
	return link ? `${says} [Open the run](${link})` : says;
}

/** A page of the app for the owner's browser. No `@` is in it (see above). */
function pageLink(serverUrl: string | undefined, path: string): string | undefined {
	if (!serverUrl) return undefined;
	const { origin, pathname } = new URL(serverUrl);
	return `${origin}${pathname.replace(/\/+$/, "").replaceAll("@", "%40")}${path}`;
}

/** A run has no address of its own; the bot's overview lists its runs with their errors. */
export const runLink = (serverUrl: string | undefined, botId: string): string | undefined => pageLink(serverUrl, `/workspace?bot=${encodeURIComponent(botId)}`);

/** The session of a run, with the whole answer. The page asks a visitor to sign in unless the owner has published it. */
export const sessionLink = (serverUrl: string | undefined, sessionId: string): string | undefined => pageLink(serverUrl, `/s/${encodeURIComponent(sessionId)}`);

const LATE_MS = 10 * 60_000;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** What stands before an answer that a room gets more than ten minutes after it was written, in this machine's time. */
export function lateNote(writtenAt: number, now: number): string | undefined {
	if (now - writtenAt <= LATE_MS) return undefined;
	const written = new Date(writtenAt);
	const time = `${String(written.getHours()).padStart(2, "0")}:${String(written.getMinutes()).padStart(2, "0")}`;
	const sameDay = written.toDateString() === new Date(now).toDateString();
	const when = sameDay ? `at ${time}` : `on ${written.getDate()} ${MONTHS[written.getMonth()]} at ${time}`;
	return `Written ${when}, posted late because the connection was lost.`;
}

export interface RunEnd {
	turns: number;
	stopReason?: string;
	error?: string;
	/** The answer's text when its line is too long for the session's index, which `AgentManager` reads answers by. */
	longText?: string;
}

/** The end of a session's last answer: `stopReason` "error" is a provider that failed, "aborted" a stop or the limit of turns. */
export async function readRunEnd(sessionFile: string, leafId: string | null): Promise<RunEnd | undefined> {
	const messages = buildIndexedBranchOrder(await readSessionFileIndexAsync(sessionFile), leafId).filter((entry) => entry.type === "message");
	const turns = messages.filter((entry) => entry.messageRole === "assistant").length;
	const file = await open(sessionFile, "r");
	try {
		for (const entry of messages.reverse()) {
			// The index does not know the role of a line that is too long for it.
			if (entry.messageRole !== "assistant" && !entry.oversized) continue;
			const line = Buffer.alloc(entry.byteLength);
			for (let filled = 0; filled < line.length; ) {
				const { bytesRead } = await file.read(line, filled, line.length - filled, entry.byteOffset + filled);
				if (bytesRead === 0) throw new Error(`the session file ended inside entry ${entry.id}`);
				filled += bytesRead;
			}
			const { message } = JSON.parse(line.toString("utf8")) as { message?: { role?: unknown; stopReason?: unknown; errorMessage?: unknown; content?: unknown } };
			if (message?.role !== "assistant") continue;
			const longText = entry.oversized ? textOf(message.content) : "";
			return {
				turns: turns + (entry.oversized ? 1 : 0),
				...(typeof message.stopReason === "string" ? { stopReason: message.stopReason } : {}),
				...(typeof message.errorMessage === "string" ? { error: message.errorMessage } : {}),
				...(longText.trim() ? { longText } : {}),
			};
		}
		return undefined;
	} finally {
		await file.close();
	}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as { type?: unknown; text?: unknown }[]).map((block) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("");
}
