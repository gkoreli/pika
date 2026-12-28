/** A script of an agent on a table: what it gets, what it gives back, and what comes out of the call. */
import { type AgentChange, DocumentError, type ProposalRef } from "@pika/documents";
import type { AgentThreadView } from "@pika/documents/authority";
import type { Refusal, Touched, TransactTable } from "../engine/index.ts";
import { wallClock } from "../zone.ts";

/** JSON that the script answers with. It is stored with the change, and hundreds of changes are read together. */
export const SCRIPT_OUTPUT_CHARS = 8_000;

export interface ScriptTable extends TransactTable {
	/** When the script began. */
	readonly revision: number;
	/** The calendar for days. It counts for every call that names no other. */
	readonly timeZone: string;
	/** The open threads that were sent to this agent, with their places when the script began. */
	comments(): AgentThreadView[];
}
/** Synchronous. It reads what it wrote. */
export type TableScript = (table: ScriptTable) => { output: string; replies?: { threadId: string; text: string }[] };

export type ScriptOutcome =
	| {
			ok: true;
			proposed?: true;
			proposals?: ProposalRef[];
			output: string;
			/** The token for `since`: after the change, and for a repeated call after the first run. */
			revision: number;
			/** Absent for a dry run, and for a script that wrote nothing to the table. */
			change?: AgentChange;
			/** The script was not evaluated: `output` is the stored one. */
			repeated?: true;
	  }
	/** The engine refused a write, and nothing was stored. */
	| { ok: false; refusal: Refusal; revision: number };

export function requireZone(timeZone: string): string {
	try {
		wallClock(0, timeZone);
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		throw new DocumentError("invalid_request", `Unknown time zone ${JSON.stringify(timeZone)}`);
	}
	return timeZone;
}

/** The view of a script, over the transaction of the engine. */
export function scriptTable(table: TransactTable, { revision, timeZone, comments }: { revision: number; timeZone: string; comments: AgentThreadView[] }): ScriptTable {
	return {
		revision,
		timeZone,
		comments: () => comments,
		describe: () => table.describe(),
		query: (request) => table.query({ timeZone, ...request }),
		row: (request) => table.row(request),
		summarize: (request) => table.summarize({ timeZone, ...request }),
		editSchema: (edits) => table.editSchema(edits),
		editRows: (edits, options) => table.editRows(edits, options),
		insertRows: (input) => table.insertRows(input),
		patch: (patches, options) =>
			table.patch(Array.isArray(patches) ? patches.map((patch) => (typeof patch?.where === "object" && patch.where !== null ? { ...patch, where: { timeZone, ...patch.where } } : patch)) : patches, options),
	};
}

const NAMED_COLUMNS = 4;
/** What the agent says of its script, as one line. Undefined when it says nothing. */
export function requireSummary(summary: unknown): string | undefined {
	if (summary === undefined) return undefined;
	if (typeof summary !== "string") throw new DocumentError("invalid_request", "The summary of a script is a text");
	return summary.replace(/\s+/g, " ").trim() || undefined;
}

export function requireOutput(output: unknown): string {
	if (typeof output !== "string") throw new DocumentError("invalid_request", "A script gives its output as a text");
	if (output.length > SCRIPT_OUTPUT_CHARS) {
		throw new DocumentError("too_large", `The output of a script has at most ${SCRIPT_OUTPUT_CHARS} characters`, { limit: SCRIPT_OUTPUT_CHARS });
	}
	return output;
}

/** One line for the owner. `columns` are those with new values. */
export function scriptSummary({ rows, inserted, schema }: Touched, columns: readonly string[]): string {
	const changed = rows.size - inserted.size;
	const count = (n: number) => `${n} row${n === 1 ? "" : "s"}`;
	// With new rows among them, the columns say nothing about the changed ones.
	const named = inserted.size > 0 || columns.length === 0 ? "" : ` in ${columns.slice(0, NAMED_COLUMNS).join(", ")}${columns.length > NAMED_COLUMNS ? ` and ${columns.length - NAMED_COLUMNS} more` : ""}`;
	const parts = [...(inserted.size > 0 ? [`added ${count(inserted.size)}`] : []), ...(changed > 0 ? [`changed ${count(changed)}${named}`] : []), ...(schema ? ["changed columns or views"] : [])];
	return parts.length > 0 ? `By script: ${parts.join(", ")}` : "Ran a script that left everything as it was";
}
