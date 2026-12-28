/** Filtered patches: constants for every row a filter finds, without naming the rows. */
import { DocumentError } from "@pika/documents";
import type { AgentCells, AgentFilter, AgentSelection } from "@pika/documents/table";
import { foldText } from "../strings.ts";

export const PATCH_LIMITS = {
	/** Patches of one change. */
	patches: 100,
	/**
	 * Rows found times columns set, of all patches of one change together. About a second for the engine on node:sqlite, not in a Durable
	 * Object, in a table of 100,000 rows and 30 columns: see scripts/perf-scripts.ts.
	 */
	cells: 50_000,
} as const;

export interface AgentTablePatch {
	/** "all" must be said: an empty filter is refused. `timeZone` is for days, as in a query. */
	where: { filter?: AgentFilter; search?: string; view?: string; timeZone?: string } | "all";
	/** Written as in a row edit; `null` empties a cell. */
	set: AgentCells;
	/** Another number of rows refuses the change. */
	expectedCount?: number;
	/** A revision of the table. Refused when somebody else changed a cell since that the patch sets. Rows added since do not count. */
	since?: number;
}
/** Rows found, and those of them in which a cell changed. */
export interface PatchedRows {
	matched: number;
	changed: number;
	/** Options made for it. */
	createdOptions?: { column: string; name: string }[];
}
export class RefusedPatch extends Error {
	readonly index: number;
	readonly error: DocumentError;
	constructor(index: number, error: DocumentError) {
		super("refused");
		this.index = index;
		this.error = error;
	}
}

/** Whether a filter has any condition at all. */
export function restricts(node: { filters?: unknown } | object | undefined): boolean {
	if (node === undefined) return false;
	if (!("filters" in node)) return true;
	return Array.isArray(node.filters) && node.filters.some((child) => typeof child === "object" && child !== null && restricts(child));
}
/** What to select, checked so that a forgotten or misspelt part does not mean the whole table. Whether a view has a filter is not known here. */
export function selectionOf(where: AgentTablePatch["where"]): AgentSelection {
	if (where === "all") return {};
	const invalid = (message: string) => new DocumentError("invalid_operation", message);
	if (typeof where !== "object" || where === null || Array.isArray(where)) throw invalid('Say in where which rows to change, or "all"');
	const { filter, search, view, timeZone, ...rest } = where;
	const [unknown] = Object.keys(rest);
	if (unknown !== undefined) throw invalid(`where has filter, search, and view, but no ${JSON.stringify(unknown)}`);
	if (filter === undefined && search === undefined && view === undefined) throw invalid('where is empty; write "all" to change every row');
	if (filter !== undefined && (typeof filter !== "object" || !restricts(filter ?? undefined))) throw invalid('The filter is empty; write "all" to change every row');
	if (search !== undefined && (typeof search !== "string" || foldText(search) === "")) throw invalid('The search is empty; write "all" to change every row');
	return { ...(filter !== undefined && { filter }), ...(search !== undefined && { search }), ...(view !== undefined && { view }), ...(timeZone !== undefined && { timeZone }) };
}
