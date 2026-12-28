/** The table as a script sees it, inside one change. */
import { type Conflict, DOCUMENT_LIMITS, DocumentError, type DocumentErrorCode, type JsonObject } from "@pika/documents";
import {
	type AgentQueryRequest, type AgentQueryResult, type AgentRowRequest, type AgentRowResult, type AgentSchemaEdit, type AgentSummaryRequest,
	type AgentSummaryResult, type AgentTableDescription, type ColumnChangePreview, type RowId, TABLE_LIMITS,
} from "@pika/documents/table";
import { type Agents, type BulkInsert, type BulkInserted, type InvalidCell, InvalidCells, type PageChange, type RefusedEdit, RefusedRows, RefusedSchema, type ScriptRowEdit } from "./agents.ts";
import type { Change } from "./change.ts";
import type { Editor } from "./edits.ts";
import { type AgentTablePatch, PATCH_LIMITS, type PatchedRows, RefusedPatch } from "./patches.ts";

/** Why nothing was changed. `call` counts the calls of the script that write, from 0. */
export type Refusal =
	/** `revision` is the present one. */
	| { part: "revision"; code: "conflict"; message: string; revision: number }
	/** The call as a whole, as for too many edits. */
	| { part: "call"; call: number; code: DocumentErrorCode; message: string }
	/** The first edit of the schema that cannot be made. */
	| { part: "schema"; call: number; index: number; code: DocumentErrorCode; message: string; preview?: ColumnChangePreview }
	/**
	 * The first patch that cannot be made. `matched` when the number of rows was the reason. `conflictingRows` when cells changed since:
	 * how many rows, and `conflicts` has the cells of the first 20.
	 */
	| { part: "patches"; call: number; index: number; code: DocumentErrorCode; message: string; matched?: number; reason?: "history_gone"; conflictingRows?: number; conflicts?: Conflict[] }
	/** Every refused edit of rows of the call. */
	| { part: "rows"; call: number; refused: RefusedEdit[] }
	/** Cells of `insertRows` that cannot be read: how many, and the first 100. */
	| { part: "cells"; call: number; code: DocumentErrorCode; message: string; invalidCells: number; invalid: InvalidCell[] };
export type TransactResult<T> = { ok: true; value: T } | ({ ok: false } & Refusal);

/** Writes take effect at once, in order, and a later one wins. The limits count over the whole change. */
export interface TransactTable {
	describe(): AgentTableDescription;
	query(request: AgentQueryRequest): AgentQueryResult;
	row(request: AgentRowRequest): AgentRowResult;
	summarize(request: AgentSummaryRequest): AgentSummaryResult;
	/** At most `DOCUMENT_LIMITS.opsPerEdit`. Returns the ids of new columns, options, and views. */
	editSchema(edits: AgentSchemaEdit[]): { index: number; id: string }[];
	/** At most `SCRIPT_LIMITS.rows`. One call checks all its edits against the rows before the call. */
	editRows(edits: ScriptRowEdit[], options?: { createOptions?: boolean }): { rows: { index: number; row: RowId; address: string }[]; createdOptions?: { column: string; name: string }[] };
	/** At most `SCRIPT_LIMITS.insertedRows`, which `editRows` does not count. */
	insertRows(input: BulkInsert): BulkInserted;
	/** At most `PATCH_LIMITS`. Each patch sees the rows as the one before it left them. */
	patch(patches: AgentTablePatch[], options?: { createOptions?: boolean }): PatchedRows[];
}

/** The owner's edits wait for all of a script. Each limit alone is well below a second for the engine, measured as `PATCH_LIMITS` was. */
export const SCRIPT_LIMITS = {
	/** Rows named one by one in `editRows`. */
	rows: 10_000,
	insertedRows: 20_000,
} as const;
/** JSON of the value of a script: it is stored with the change. */
const VALUE_BYTES = 1_000_000;

export class Script implements TransactTable {
	/** Set by the first refused write. Nothing works afterwards, and the change is taken back. */
	refusal: Exclude<Refusal, { part: "revision" }> | undefined;
	readonly #agents: Agents;
	readonly #editor: Editor;
	readonly #change: Change;
	readonly #page: PageChange;
	#calls = 0;
	#failure: { error: unknown } | undefined;
	#ended = false;
	#used = { schema: 0, rows: 0, inserted: 0, patches: 0, cells: 0, bytes: 0 };
	readonly #rowLimit: number;

	constructor(agents: Agents, editor: Editor, change: Change, page: PageChange, rowLimit: number) {
		this.#rowLimit = rowLimit;
		this.#agents = agents;
		this.#editor = editor;
		this.#change = change;
		this.#page = page;
	}
	get wrote(): boolean {
		return this.#calls > 0;
	}
	run<T>(run: (table: TransactTable) => T): T {
		try {
			const value = run(this);
			if (this.#failure) throw this.#failure.error;
			if (typeof (value as { then?: unknown } | null | undefined)?.then === "function") throw new Error("a script must be synchronous");
			if (new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength > VALUE_BYTES) throw new DocumentError("too_large", `The value of a script has at most ${VALUE_BYTES} bytes`, { limit: VALUE_BYTES });
			return value;
		} finally {
			this.#ended = true;
		}
	}
	#check(): void {
		if (this.#ended) throw new Error("the script has ended");
		if (this.#failure) throw this.#failure.error;
	}

	describe(): AgentTableDescription {
		this.#check();
		return this.#agents.describe();
	}
	query(request: AgentQueryRequest): AgentQueryResult {
		this.#check();
		return this.#agents.query(request, this.#change);
	}
	row(request: AgentRowRequest): AgentRowResult {
		this.#check();
		return this.#agents.row(request);
	}
	summarize(request: AgentSummaryRequest): AgentSummaryResult {
		this.#check();
		return this.#agents.summarize(request);
	}

	#write<T>(kind: "schema" | "rows" | "inserted" | "patches", list: readonly unknown[], limit: number, run: () => T, content: unknown = list): T {
		this.#check();
		const call = this.#calls++;
		this.#change.write++;
		try {
			if (!Array.isArray(list) || list.length === 0) throw new DocumentError("invalid_request", "There is nothing to edit");
			const used = this.#used;
			used[kind] += list.length;
			const names = { schema: "edits of columns and views", rows: "rows", inserted: "new rows", patches: "patches" };
			if (used[kind] > limit) throw new DocumentError("too_large", `At most ${limit} ${names[kind]} in one change`, { limit });
			used.bytes += new TextEncoder().encode(JSON.stringify(content)).byteLength;
			if (used.bytes > TABLE_LIMITS.editBytes) throw new DocumentError("too_large", `An edit has at most ${TABLE_LIMITS.editBytes} bytes`, { limit: TABLE_LIMITS.editBytes });
			return run();
		} catch (error) {
			this.#failure = { error };
			this.refusal = refusalOf(call, error);
			if (this.refusal) this.#failure.error = asError(this.refusal);
			throw this.#failure.error;
		}
	}
	editSchema(edits: AgentSchemaEdit[]): { index: number; id: string }[] {
		return this.#write("schema", edits, DOCUMENT_LIMITS.opsPerEdit, () => this.#agents.editSchema(this.#editor, this.#change, edits));
	}
	editRows(edits: ScriptRowEdit[], { createOptions = false }: { createOptions?: boolean } = {}): ReturnType<TransactTable["editRows"]> {
		return this.#write("rows", edits, this.#rowLimit, () => this.#agents.editRows(this.#editor, this.#change, { edits, createOptions }, this.#page));
	}
	insertRows(input: BulkInsert): BulkInserted {
		return this.#write("inserted", input?.rows, SCRIPT_LIMITS.insertedRows, () => this.#agents.insertRows(this.#editor, this.#change, input), input);
	}
	patch(patches: AgentTablePatch[], { createOptions = false }: { createOptions?: boolean } = {}): PatchedRows[] {
		return this.#write("patches", patches, PATCH_LIMITS.patches, () =>
			patches.map((patch, index) => {
				try {
					if (typeof patch !== "object" || patch === null) throw new DocumentError("invalid_request", "A patch has where and set");
					const { result, cells } = this.#agents.patch(this.#editor, this.#change, patch, createOptions, PATCH_LIMITS.cells - this.#used.cells);
					this.#used.cells += cells;
					return result;
				} catch (error) {
					throw error instanceof DocumentError ? new RefusedPatch(index, error) : error;
				}
			}),
		);
	}
}

/** Undefined for what is no refusal, but a fault of the engine or the host. */
function refusalOf(call: number, error: unknown): Script["refusal"] {
	if (error instanceof RefusedRows) return { part: "rows", call, refused: error.refused };
	if (error instanceof RefusedSchema) {
		const { index, error: { code, message }, preview } = error;
		return { part: "schema", call, index, code, message, ...(preview && { preview }) };
	}
	if (error instanceof RefusedPatch) {
		const { index, error: { code, message, details: { matched, reason, conflictingRows, conflicts } } } = error;
		return { part: "patches", call, index, code, message, ...(typeof matched === "number" && { matched }), ...(reason === "history_gone" && { reason }),
			...(typeof conflictingRows === "number" && { conflictingRows, conflicts: conflicts as unknown as Conflict[] }),
		};
	}
	if (error instanceof InvalidCells) {
		const [{ row, column, message }] = error.cells as [InvalidCell];
		return { part: "cells", call, code: "invalid_operation", message: `${error.count} cells cannot be read. The first: row ${row}, column ${JSON.stringify(column)}: ${message}`, invalidCells: error.count, invalid: error.cells };
	}
	return error instanceof DocumentError ? { part: "call", call, code: error.code, message: error.message } : undefined;
}
/** What the script gets to see. */
function asError(refusal: Exclude<Refusal, { part: "revision" }>): DocumentError {
	const details = refusal as unknown as JsonObject;
	if (refusal.part === "call" || refusal.part === "cells") return new DocumentError(refusal.code, refusal.message, details);
	const { index, code, message } = refusal.part === "rows" ? refusal.refused[0]! : refusal;
	const names = { schema: "Edit", patches: "Patch", rows: "Row edit" };
	const more = refusal.part === "rows" && refusal.refused.length > 1 ? `${refusal.refused.length} row edits were refused. The first: ` : "";
	return new DocumentError(code, `${more}${names[refusal.part]} ${index}: ${message}`, details);
}
