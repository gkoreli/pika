/**
 * Bounded, secret-free turn/run summaries and owner-facing failure reasons (RFC-015 / RFC-016).
 * Fixed sentences only: nothing of an error's text enters them, so no secret, path, stack, or `@name` can.
 */
export const MISSED_REASON = "The machine was off, or Pika did not run on it.";
/** `BotRunRecord.error` of a run that the daemon did not see end. */
export const INTERRUPTED_ERROR = "interrupted: the daemon stopped while the run was working";

const REFUSED = "The model provider refused the request:";
export const FAILURE_REASONS: readonly (readonly [RegExp, string])[] = [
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
	return FAILURE_REASONS.find(([pattern]) => pattern.test(text))?.[1] ?? "Something went wrong. See the run for details.";
}

/** The same for the turn of an agent that is no bot: undefined when no sentence fits, or when it speaks of a bot. */
export function turnFailureReason(error: string | undefined): string | undefined {
	const reason = error === undefined ? undefined : FAILURE_REASONS.find(([pattern]) => pattern.test(error))?.[1];
	return reason && !/\bbot\b/.test(reason) ? reason : undefined;
}

/** Bounded, secret-free summary for a Cloud agent turn/status event (`<= maxChars`). */
export function boundedSummary(text: string | undefined | null, maxChars = 2_000): string | undefined {
	if (typeof text !== "string") return undefined;
	const normalized = text.replace(/\s+/g, " ").trim();
	if (!normalized) return undefined;
	return normalized.length > maxChars ? `${normalized.slice(0, Math.max(1, maxChars - 1))}…` : normalized;
}
