/** What agents ask of a table and change in it. */
import { type AgentOp, type Author, type Conflict, DOCUMENT_LIMITS, DocumentError, type JsonObject, newId } from "@pika/documents";
import {
	addressOfPlace, type AgentCell, type AgentCells, type AgentEditRowsResult, type AgentQueryRequest, type AgentQueryResult, type AgentRefusedRow, type AgentRow, type AgentRowEdit,
	type AgentRowRequest, type AgentRowResult, type AgentSchemaEdit, type AgentSelection, type AgentSummaryRequest, type AgentSummaryResult, type AgentTableDescription, type CellValue,
	type ColumnChangePreview, type ColumnRef, type ColumnTarget, isKnownView, type QueryDefinition, resolveColumn, type RowId, type RowRefusal, type SelectOption, type SummaryKind, TABLE_LIMITS, type TableColumn, type TableOp,
	type TableQueryInput, type TableView, type TextConventions,
} from "@pika/documents/table";
import { columnType } from "../registry.ts";
import type { Parsed, SortKey } from "../column-type.ts";
import { optionKey } from "../types/select.ts";
import { describeView, fromAgent, isExpected, keysOfColumns, resolveOption, resolveView, toAgent, toFilter, toSorts, toViewSettings } from "./agent-values.ts";
import type { Change } from "./change.ts";
import { type Compiled, compile, summaryValue } from "./compile.ts";
import { previewColumnChange } from "./convert.ts";
import { type Editor, type PreparedRow, Refused } from "./edits.ts";
import { compareGroups, type Group, orderSql } from "./order.ts";
import { type AgentTablePatch, PATCH_LIMITS, type PatchedRows, restricts, selectionOf } from "./patches.ts";
import { canonical, newOptions, optionsOf } from "./schema.ts";
import type { SqlParam } from "./sql.ts";
import { type ChangedCells, type Question, Since } from "./since.ts";
import type { PlacedColumn, Store } from "./store.ts";
import type { Versions } from "./versions.ts";
import { AUTOMATIC, encode, hash } from "./values.ts";

/**
 * The pages of rows, which the engine does not keep. `create` and `edit` are called inside the transaction of the change, after everything
 * else was checked: what they store must be in the same database, so that it is taken back with the rest. A `DocumentError` refuses the row.
 */
export interface RowPages {
	pageChanges?(): Set<string>;
	snapshot?(rowId: string): string;
	applySnapshot?(rowId: string, after: string, by: Pick<PageChange, "changeId" | "author">): boolean;
	/** Undefined when the row has no page. */
	read(rowId: RowId, request: { cursor?: string; maxBytes: number }): { content: string; next?: string } | undefined;
	create(rowId: RowId, markdown: string, change: PageChange): void;
	/** What the page has now, as a document of its own: without history and deleted text. */
	contentOf(rowId: RowId): Uint8Array;
	/** The first content of a page, from `contentOf`. */
	put(rowId: RowId, content: Uint8Array, by: PageWriter): void;
	/** Who wrote the page last, also when it is empty again. Undefined when nobody ever did; without fields when it was not noted yet. */
	lastWriter(rowId: RowId): Partial<PageWriter> | undefined;
	/** Whether the page has exactly what the change that added the row put there, whoever wrote in between. False when that is not known. */
	isAsAdded?(rowId: RowId, changeId: string): boolean;
	/** Returns whether the page has content afterwards. */
	edit(rowId: RowId, ops: AgentOp[], change: PageChange): boolean;
	/** Pages that had content at the version, or had none, when that is not what they have now. */
	contentAt?(versionId: string): readonly { rowId: RowId; hasContent: boolean }[];
	/** The change was taken back after pages were written, also in a dry run: what is in memory of them is no longer true. */
	rolledBack(): void;
}
export interface PageWriter {
	author: Author;
	/** The change of the table that the write belongs to. Absent when the page was written alone. */
	changeId?: string;
}
export interface PageChange extends PageWriter {
	changeId: string;
	turnId?: string;
	at: number;
}

/**
 * A row edit of a script. Instead of the present values it can name the revision at which the table was read: then it is refused when
 * somebody else changed one of the cells it writes since, or for `delete` any cell of the row.
 */
export type ScriptRowEdit = AgentRowEdit | { update: RowId; cells: AgentCells; since: number } | { delete: RowId; since: number };
/** "history_gone": the changes since that revision are not known any more. Read the table again. */
export interface RefusedEdit extends AgentRefusedRow {
	reason?: "history_gone";
}
export class RefusedRows extends Error {
	readonly refused: RefusedEdit[];
	constructor(refused: RefusedEdit[]) {
		super("refused");
		this.refused = refused;
	}
}
/** Rows by position, as from a file. The values are written as in a row edit. */
export interface BulkInsert {
	/** Can name columns added earlier in the same change. */
	columns: ColumnRef[];
	/** Each with one cell per column, `null` where it is empty. */
	rows: AgentCell[][];
	/** At the end when both are absent. */
	after?: RowId;
	before?: RowId;
	createOptions?: boolean;
	/** How texts such as "1.234,50" or "03/04/2026" are read. */
	conventions?: TextConventions;
	/** "refuse" when absent: one unreadable cell refuses all. "empty": it stays empty and is reported. */
	invalid?: "refuse" | "empty";
}
/** `row` is the index in `rows`. */
export interface InvalidCell {
	row: number;
	column: string;
	text: string;
	message: string;
}
export interface BulkInserted {
	rowIds: RowId[];
	invalidCells: number;
	/** The first 100. */
	invalid: InvalidCell[];
	createdOptions?: { column: string; name: string }[];
}
const NAMED_CELLS = 100;
export class InvalidCells extends Error {
	readonly count: number;
	readonly cells: InvalidCell[];
	constructor(count: number, cells: InvalidCell[]) {
		super("refused");
		this.count = count;
		this.cells = cells;
	}
}
export class RefusedSchema extends Error {
	readonly index: number;
	readonly error: DocumentError;
	readonly preview: ColumnChangePreview | undefined;
	constructor(index: number, error: DocumentError, preview?: ColumnChangePreview) {
		super("refused");
		this.index = index;
		this.error = error;
		this.preview = preview;
	}
}

/** As agents see it in a conflict: an unchecked box is false there, and not nothing. */
const shownValue = (column: TableColumn, value: CellValue): AgentCell => (column.type === "checkbox" ? value === true : toAgent(column, value));
function conflictOf(rowId: RowId, columnId: string, changed: ChangedCells | undefined): Conflict | undefined {
	const cell = changed?.get(columnId);
	return cell && { address: addressOfPlace({ kind: "cell", rowId, columnId }), field: cell.column.name, current: shownValue(cell.column, cell.current) };
}
/** Rows a refused patch names. */
const NAMED_ROWS = 20;

export class Agents {
	readonly #store: Store;
	readonly #versions: Versions;
	readonly #pages: RowPages | undefined;
	readonly #now: () => number;
	/** Pages were written in the change that is being made. */
	#pagesWritten = false;
	constructor(store: Store, versions: Versions, now: () => number, pages: RowPages | undefined) {
		this.#store = store;
		this.#versions = versions;
		this.#now = now;
		this.#pages = pages;
	}
	/** For a change that writes pages: they are forgotten when it is taken back. */
	writePages(): RowPages {
		if (!this.#pages) throw new DocumentError("invalid_operation", "Pages of rows cannot be edited here");
		this.#pagesWritten = true;
		return this.#pages;
	}
	/** After every change. */
	ended(rolledBack: boolean): void {
		const written = this.#pagesWritten;
		this.#pagesWritten = false;
		if (written && rolledBack) this.#pages?.rolledBack();
	}
	#authors(): Author[] {
		return this.#store.db.all<{ author: string }>("SELECT author FROM tbl_authors").map((row) => JSON.parse(row.author) as Author);
	}

	// ------------------------------------------------------------------ reading

	#compile(input: TableQueryInput): Compiled {
		const compiled = compile(this.#store, input, { now: this.#now() });
		const [ignored] = compiled.ignored;
		if (ignored) {
			const name = this.#store.columnById(ignored.columnId)?.column.name ?? ignored.columnId;
			throw new DocumentError("invalid_request", `The ${ignored.part === "quickFilter" ? "filter" : ignored.part} on ${JSON.stringify(name)} cannot be applied: ${ignored.message}`);
		}
		this.#store.ensureDerived(compiled.needs);
		return compiled;
	}
	/** The columns of the view, and the query without them. */
	#selection({ view: ref, filter, search, sorts, timeZone }: AgentSelection, more: Partial<QueryDefinition> = {}): { input: TableQueryInput; shown: string[] } {
		const { schema } = this.#store;
		const view = ref === undefined ? undefined : resolveView(schema, ref);
		if (view && !isKnownView(view)) throw new DocumentError("unsupported_type", `Views of type ${JSON.stringify(view.type)} cannot be read here`);
		const hidden = new Set(view?.columns.filter((column) => column.hidden).map((column) => column.columnId));
		const listed = view?.columns.map((column) => column.columnId) ?? [];
		const shown = [...listed, ...schema.columns.map((column) => column.id).filter((id) => !listed.includes(id))].filter((id) => !hidden.has(id) && this.#store.columnById(id));
		return {
			shown,
			input: {
				definition: { ...(view?.filter && { filter: view.filter }), ...(view?.sorts && { sorts: view.sorts }), columnIds: shown, ...more },
				...(filter && { quickFilter: toFilter(schema, this.#authors(), filter) }),
				...(sorts && { quickSorts: toSorts(schema, sorts) }),
				...(search !== undefined && { search }),
				...(timeZone !== undefined && { timeZone }),
			},
		};
	}

	describe(): AgentTableDescription {
		const { schema, rowCount, columns, db } = this.#store;
		const counted = columns.filter(({ column }) => !AUTOMATIC[column.type]);
		const filled = db.first<Record<string, number>>(`SELECT count(*) AS n${counted.map(({ n }) => `, count(c${n}) AS c${n}`).join("")} FROM tbl_rows WHERE gone IS NULL`)!;
		const authors = this.#authors();
		return {
			rows: rowCount,
			columns: columns.map(({ column, n }) => {
				const { options, ...settings } = column.options as JsonObject;
				const names = optionsOf(column).map((option) => option.name);
				const rest = names.length > 0 || options === undefined ? settings : (column.options as JsonObject);
				return {
					id: column.id, name: column.name, type: column.type,
					...(column.id === schema.primaryColumnId && { primary: true as const }),
					editable: columnType(column.type).editable,
					...(Object.keys(rest).length > 0 && { settings: rest }),
					...((column.type === "select" || column.type === "multi_select") && { options: names.slice(0, 100), optionCount: names.length, settings }),
					filled: AUTOMATIC[column.type] ? rowCount : filled[`c${n}`]!,
				};
			}),
			views: schema.views.map((view) => {
				let rows = rowCount;
				if (isKnownView(view) && view.filter) {
					const compiled = compile(this.#store, { definition: { filter: view.filter } }, { now: this.#now() });
					this.#store.ensureDerived(compiled.needs);
					rows = this.#total(compiled);
				}
				return describeView(schema, authors, view, rows);
			}),
		};
	}
	#total({ from, where, params }: Compiled): number {
		return this.#store.db.first<{ n: number }>(`SELECT count(*) AS n FROM ${from} WHERE ${where}`, ...params)!.n;
	}

	/**
	 * A cursor names the last change, and inside a change the number of its last write: `offset.change_write.request`. `change` is the one
	 * that is being made.
	 */
	query(request: AgentQueryRequest, change?: Change): AgentQueryResult {
		const { cursor, limit = TABLE_LIMITS.agentRows, columns: refs, ...selection } = request;
		if (!Number.isInteger(limit) || limit < 1) throw new DocumentError("invalid_request", "limit is a whole number from 1 on");
		const { input, shown } = this.#selection(selection);
		const { schema, db } = this.#store;
		const ids = refs ? [...new Set(refs.map((ref) => resolveColumn(schema.columns, ref).id))] : shown;
		const compiled = this.#compile(input);
		const name = hash(canonical(selection));
		const lastSeq = db.first<{ seq: number | null }>("SELECT max(seq) AS seq FROM tbl_changes")!.seq ?? 0;
		const first = change ? `${lastSeq}_${change.write}` : String(lastSeq);
		const [, offset = "0", since = first, of = name] = cursor === undefined ? [] : (/^(\d+)\.(\d+(?:_\d+)?)\.([0-9a-z]+)$/.exec(cursor) ?? ["", "", "", "?"]);
		if (of !== name) throw new DocumentError("invalid_request", "This cursor belongs to another request");
		const rows = db.all<{ id: number }>(
			`SELECT r.id AS id FROM ${compiled.from} WHERE ${compiled.where} ORDER BY ${orderSql(compiled)} LIMIT ${Math.min(limit, TABLE_LIMITS.agentRows)} OFFSET ${Number(offset)}`, ...compiled.params,
		).map((row) => row.id);
		const total = this.#total(compiled);
		const keys = keysOfColumns(schema.columns);
		const placed = ids.map((id) => this.#store.columnById(id)!);
		const answer: AgentRow[] = [];
		let bytes = 0;
		for (let i = 0; i < rows.length && bytes < DOCUMENT_LIMITS.agentReadBytes; i += 50) {
			for (const { row } of this.#store.read(rows.slice(i, i + 50), placed)) {
				const next = this.#row(row, placed, keys);
				bytes += JSON.stringify(next).length;
				if (bytes >= DOCUMENT_LIMITS.agentReadBytes && answer.length > 0) break;
				answer.push(next);
			}
		}
		const read = Number(offset) + answer.length;
		return {
			columns: placed.map(({ column }) => ({ key: keys.get(column.id)!, id: column.id, type: column.type })),
			rows: answer,
			total,
			...(read < total && answer.length > 0 && { next: `${read}.${since}.${name}` }),
			...(cursor !== undefined && this.#movedSince(compiled, since, change) && { changedSince: true as const }),
		};
	}
	#movedSince({ deps }: Compiled, since: string, change: Change | undefined): boolean {
		const [last, write] = since.split("_").map(Number) as [number, number?];
		if (write !== undefined && change?.seq === last) return change.movedSince(write, deps);
		// Nobody knows what the change did after the write.
		const seq = write === undefined ? last : last - 1;
		if ((this.#store.meta<number>("structure") ?? 0) > seq) return true;
		if (deps.has(-2) || deps.has(-3)) return this.#store.db.first("SELECT 1 FROM tbl_changes WHERE seq > ?", seq) !== undefined;
		return this.#store.db.first("SELECT 1 FROM tbl_columns WHERE changed > ? AND n IN (SELECT value FROM json_each(?))", seq, JSON.stringify([...deps])) !== undefined;
	}
	#row(row: { id: RowId; cells: Readonly<Record<string, CellValue>>; hasPage?: true }, columns: readonly PlacedColumn[], keys: ReadonlyMap<string, string>): AgentRow {
		const cells: AgentCells = {};
		for (const { column } of columns) if (row.cells[column.id] !== undefined) cells[keys.get(column.id)!] = toAgent(column, row.cells[column.id]!);
		return { id: row.id, cells, ...(row.hasPage && { hasPage: true }) };
	}
	row({ row: rowId, cursor, maxBytes = Number.POSITIVE_INFINITY }: AgentRowRequest): AgentRowResult {
		const { columns, schema } = this.#store;
		const row = this.#store.read([this.#live(rowId)], columns)[0]!.row;
		const page = row.hasPage ? this.#pages?.read(rowId, { ...(cursor !== undefined && { cursor }), maxBytes: Math.min(maxBytes, DOCUMENT_LIMITS.agentReadBytes / 2) }) : undefined;
		return { row: this.#row(row, columns, keysOfColumns(schema.columns)), address: addressOfPlace({ kind: "row", rowId }), ...(page && { page }) };
	}
	#live(rowId: RowId): number {
		const row = this.#store.find([rowId]).get(rowId);
		if (!row) throw new DocumentError("address_not_found", `There is no row ${rowId}`);
		if (row.gone) throw new DocumentError("deleted", `Row ${rowId} was deleted`);
		return row.id;
	}

	summarize(request: AgentSummaryRequest): AgentSummaryResult {
		const { groupBy, summaries, ...selection } = request;
		const { schema, db } = this.#store;
		const wanted = summaries.map(({ kind, column }): { kind: SummaryKind; column?: TableColumn } => {
			if (column !== undefined) return { kind, column: resolveColumn(schema.columns, column) };
			if (kind !== "count") throw new DocumentError("invalid_request", `Say of which column you want the ${kind}`);
			return { kind };
		});
		const of = wanted.flatMap(({ kind, column }) => (column ? [{ columnId: column.id, kinds: [kind] }] : []));
		const group = groupBy === undefined ? undefined : { columnId: resolveColumn(schema.columns, groupBy).id };
		const compiled = this.#compile(this.#selection(selection, { summaries: of, sorts: [], ...(group && { group }) }).input);
		const select = compiled.summaries.map(({ sql }, i) => `, ${sql} AS s${i}`).join("");
		const from = `FROM ${compiled.from} WHERE ${compiled.where}`;
		const values = (row: Record<string, SqlParam>): AgentCell[] => {
			let i = 0;
			return wanted.map(({ kind, column }) => {
				if (!column) return row.n!;
				const summary = compiled.summaries[i]!;
				const value = summaryValue(summary, row[`s${i++}`]!);
				return kind === "min" || kind === "max" ? toAgent(column, value) : value;
			});
		};
		const total = values(db.first<Record<string, SqlParam>>(`SELECT count(*) AS n${select} ${from}`, ...compiled.params)!);
		const by = compiled.group;
		if (!by) return { total };
		const cell = AUTOMATIC[by.column.column.type] ? "NULL" : `min(r.c${by.column.n})`;
		const rows = db.all<Record<string, SqlParam>>(`SELECT ${by.raw} AS g, ${cell} AS v, count(*) AS n${select} ${from} GROUP BY 1 LIMIT ${TABLE_LIMITS.groups + 1}`, ...compiled.params);
		if (rows.length > TABLE_LIMITS.groups) throw new DocumentError("too_large", `More than ${TABLE_LIMITS.groups} groups; choose another column or a filter`, { limit: TABLE_LIMITS.groups });
		const asGroup = (row: Record<string, SqlParam>): Group => ({ key: "", raw: row.g as SortKey, rank: by.rankOf(row.g as SortKey), count: 0 });
		rows.sort((a, b) => compareGroups(asGroup(a), asGroup(b), false));
		return {
			total,
			groups: rows.map((row) => ({ value: row.g === null ? null : toAgent(by.column.column, by.valueOf(row.g as SortKey) ?? row.v!), summaries: values(row) })),
		};
	}

	// ------------------------------------------------------------------ editing rows

	/**
	 * Checks everything, then writes. Throws `RefusedRows` with every refused edit.
	 */
	editRows(editor: Editor, change: Change, { edits, createOptions }: { edits: ScriptRowEdit[]; createOptions?: boolean }, page: PageChange): Omit<Extract<AgentEditRowsResult, { ok: true }>, "ok" | "changeId"> {
		const store = this.#store;
		const refused: RefusedEdit[] = [];
		const { created, cells } = this.#agentCells(editor, change, edits, createOptions ?? false);
		const rowOf = (edit: ScriptRowEdit): RowId | undefined =>
			"update" in edit ? edit.update : "delete" in edit ? edit.delete : "page" in edit && "ops" in edit ? edit.page : undefined;
		const named = store.find(edits.flatMap((edit) => [rowOf(edit), ...("insert" in edit ? [edit.after, edit.before, edit.pageOf] : [])].filter((id) => typeof id === "string")));
		const live = [...named.values()].filter((row) => !row.gone).map((row) => row.id);
		// Only the columns that are compared: a call can name thousands of rows.
		const compared = new Set(edits.flatMap((edit) => (typeof edit === "object" && edit !== null && "expected" in edit ? Object.keys(edit.expected ?? {}) : [])));
		const columns = store.columns.filter(({ column }) => compared.has(column.id) || [...compared].some((ref) => ref.trim() === column.name));
		const present = new Map(store.read(live, columns, false).map(({ row }) => [row.id, row]));
		const attempt = <T>(index: number, row: RowId | undefined, run: () => T): T | undefined => {
			try {
				return run();
			} catch (error) {
				if (!(error instanceof DocumentError)) throw error;
				const conflicts = error.details.conflicts as unknown as Conflict[] | undefined;
				refused.push({ index, ...(row !== undefined && { row }), code: error.code, message: error.message, ...(conflicts && { conflicts }), ...(error.details.reason === "history_gone" && { reason: "history_gone" as const }) });
				return undefined;
			}
		};
		const need = (rowId: RowId) => {
			if (named.get(rowId)?.gone) throw new DocumentError("deleted", `Row ${rowId} was deleted`);
			const row = present.get(rowId);
			if (!row) throw new DocumentError("address_not_found", `There is no row ${rowId}`);
			return row;
		};
		const check = (rowId: RowId, expected: AgentCells | undefined, columnIds: string[]) => {
			const row = need(rowId);
			const given = new Map(Object.entries(expected ?? {}).map(([ref, value]) => [resolveColumn(store.schema.columns, ref).id, value]));
			const missing = columnIds.filter((id) => !given.has(id));
			if (missing.length > 0 || given.size === 0) {
				throw new DocumentError("expected_required", `Say in expected what is there now${missing.length > 0 ? `, for ${missing.map((id) => store.columnById(id)!.column.name).join(", ")}` : ""}`);
			}
			const conflicts = [...given].flatMap(([columnId, value]): Conflict[] => {
				const { column } = store.columnById(columnId)!;
				const now = row.cells[columnId] ?? null;
				if (isExpected(column, now, value)) return [];
				return [{ address: addressOfPlace({ kind: "cell", rowId, columnId }), field: column.name, expected: typeof value === "string" ? value : JSON.stringify(value), current: shownValue(column, now) }];
			});
			if (conflicts.length > 0) throw DocumentError.conflict("The row is not what you expect; look at the present values", conflicts);
		};
		const editable = store.columns.filter(({ column }) => columnType(column.type).editable).map(({ column }) => column.id);
		/** References that fit no column are refused with their edit. */
		const writtenBy = (edit: ScriptRowEdit): string[] =>
			"update" in edit ? Object.keys(edit.cells ?? {}).flatMap((ref) => store.columns.filter(({ column }) => column.id === ref || column.name === ref.trim()).map(({ column }) => column.id)) : editable;
		// All that was read at a revision is compared in one go.
		const since = new Since(store, this.#versions);
		const questions = new Map<number, Question>();
		for (const [index, edit] of edits.entries()) {
			if (typeof edit !== "object" || edit === null || !("since" in edit) || edit.since === undefined) continue;
			const row = named.get(rowOf(edit) ?? "");
			if (!row || row.gone) continue;
			try {
				since.seqOf(edit.since);
			} catch (error) {
				// Refused with its edit below.
				if (error instanceof DocumentError) continue;
				throw error;
			}
			questions.set(index, { row: row.id, columnIds: writtenBy(edit), since: edit.since });
		}
		const answers = questions.size > 0 ? since.changed([...questions.values()], true) : [];
		const changed = new Map([...questions.keys()].map((index, i) => [index, answers[i]]));
		const checkSince = (index: number, rowId: RowId, revision: number, columnIds: string[]) => {
			need(rowId);
			since.seqOf(revision);
			const cells = changed.get(index);
			const conflicts = columnIds.flatMap((id) => conflictOf(rowId, id, cells) ?? []);
			if (conflicts.length > 0) throw DocumentError.conflict("Somebody changed these cells since you read them; look at the present values", conflicts);
		};
		/** One of the two guards is needed. */
		const guard = (index: number, rowId: RowId, edit: { expected?: AgentCells; since?: number }, columnIds: string[], every: string[]) => {
			if (edit.since === undefined) return check(rowId, edit.expected, columnIds);
			if (edit.expected !== undefined) throw new DocumentError("invalid_operation", "Give since or expected, not both");
			checkSince(index, rowId, edit.since, every);
		};

		// Everything is checked against the rows as they were before the call.
		const updates = new Map<number, Map<number, SqlParam>>();
		/** Rows for one place together: those behind the same row, before the same row, or at the end. */
		const inserts = new Map<string, { place: { after: RowId | null; before: RowId | null }; rows: PreparedRow[] }>();
		const pages: { index: number; rowId: RowId; run: () => boolean }[] = [];
		const rows: { index: number; row: RowId; address: string }[] = [];
		const deleted: RowId[] = [];
		const needPages = () => {
			if (!this.#pages) throw new DocumentError("invalid_operation", "Pages of rows cannot be edited here");
			return this.#pages;
		};
		for (const [index, edit] of edits.entries()) {
			let rowId = typeof edit === "object" && edit !== null ? rowOf(edit) : undefined;
			attempt(index, rowId, () => {
				if (typeof edit !== "object" || edit === null) throw new DocumentError("invalid_request", "An edit is an object");
				if ("insert" in edit) {
					const made = newId("row");
					for (const id of [edit.after, edit.before]) if (id !== undefined) need(id);
					if (edit.page !== undefined && edit.pageOf !== undefined) throw new DocumentError("invalid_operation", "Give page or pageOf, not both");
					// Before anything is written, because the copies can be too large.
					const copy = edit.pageOf !== undefined && need(edit.pageOf).hasPage ? editor.copyOf(edit.pageOf) : undefined;
					const checked = cells(edit.insert);
					const place = { after: edit.after ?? null, before: edit.after === undefined ? (edit.before ?? null) : null };
					const key = `${place.after}/${place.before}`;
					const together = inserts.get(key);
					if (together) together.rows.push({ rowId: made, cells: checked });
					else inserts.set(key, { place, rows: [{ rowId: made, cells: checked }] });
					if (edit.page !== undefined && edit.page !== "") {
						const text = edit.page;
						const store = needPages();
						pages.push({ index, rowId: made, run: () => (store.create(made, text, page), true) });
					}
					if (copy) pages.push({ index, rowId: made, run: () => (needPages().put(made, copy, page), true) });
					rowId = made;
				} else if ("update" in edit) {
					const written = Object.keys(edit.cells ?? {}).map((ref) => resolveColumn(store.schema.columns, ref).id);
					guard(index, edit.update, edit, written, written);
					const { id } = named.get(edit.update)!;
					const checked = cells(edit.cells);
					const known = updates.get(id);
					if (known) for (const [n, value] of checked) known.set(n, value);
					else updates.set(id, checked);
				} else if ("delete" in edit) {
					guard(index, edit.delete, edit, [], editable);
					deleted.push(edit.delete);
				} else if ("page" in edit && Array.isArray(edit.ops)) {
					need(edit.page);
					const store = needPages();
					pages.push({ index, rowId: edit.page, run: () => store.edit(edit.page, edit.ops, page) });
				} else throw new DocumentError("invalid_request", "An edit has insert, update, delete, or page");
				rows.push({ index, row: rowId!, address: addressOfPlace({ kind: "row", rowId: rowId! }) });
			});
		}
		if (refused.length > 0) throw new RefusedRows(refused);
		change.step++;
		editor.setCells(updates);
		for (const { rows: together, place } of inserts.values()) {
			change.step++;
			editor.insert(together, place);
		}
		if (deleted.length > 0) {
			change.step++;
			change.deleteRows([...new Set(deleted)].map((id) => named.get(id)!.id));
		}
		const paged = store.find(pages.map(({ rowId }) => rowId));
		for (const { index, rowId, run } of pages) {
			this.#pagesWritten = true;
			const hasPage = attempt(index, rowId, run);
			if (hasPage !== undefined) change.setPage(paged.get(rowId)!.id, hasPage);
		}
		if (refused.length > 0) throw new RefusedRows(refused);
		return { rows, ...(created.length > 0 && { createdOptions: created }) };
	}

	/** Writes constants into all rows a filter finds. `room`: how many cells may be written. Returns how many it needed. */
	patch(editor: Editor, change: Change, patch: AgentTablePatch, createOptions: boolean, room: number): { result: PatchedRows; cells: number } {
		const ids = this.#matched(patch);
		const needed = ids.length * Object.keys(patch.set).length;
		if (needed > room) {
			throw new DocumentError("too_large", `The patches of one change set at most ${PATCH_LIMITS.cells} cells; this one finds ${ids.length} rows`, { limit: PATCH_LIMITS.cells, matched: ids.length });
		}
		if (patch.since !== undefined) this.#checkPatch(ids, patch.set, patch.since);
		const { created, cells } = this.#agentCells(editor, change, [{ insert: patch.set }], createOptions);
		const values = cells(patch.set);
		change.step++;
		const changed = change.setCells([...values.keys()], ids, { all: [...values.values()] });
		return { result: { matched: ids.length, changed, ...(created.length > 0 && { createdOptions: created }) }, cells: needed };
	}
	/** Adds rows whose cells are given by position. Throws `InvalidCells` when they are not to be left empty. */
	insertRows(editor: Editor, change: Change, input: BulkInsert): BulkInserted {
		const { columns: refs, rows, after, before, createOptions = false, conventions = {}, invalid: whenInvalid = "refuse" } = input;
		const store = this.#store;
		const wrong = (message: string) => new DocumentError("invalid_operation", message);
		if (!Array.isArray(refs) || refs.length === 0) throw wrong("columns names the columns of the cells");
		if (whenInvalid !== "refuse" && whenInvalid !== "empty") throw wrong("invalid is refuse or empty");
		const ids = refs.map((ref) => resolveColumn(store.schema.columns, ref).id);
		if (new Set(ids).size < ids.length) throw wrong("A column comes twice");
		const automatic = store.columns.find(({ column }) => ids.includes(column.id) && !columnType(column.type).editable);
		if (automatic) throw wrong(`Column ${JSON.stringify(automatic.column.name)} cannot be edited`);
		for (const [i, row] of rows.entries()) if (!Array.isArray(row) || row.length !== refs.length) throw wrong(`Row ${i} does not have ${refs.length} cells`);
		for (const id of [after, before]) if (id !== undefined) this.#live(id);

		const created: { column: string; name: string }[] = [];
		const failed = new Map<string, DocumentError>();
		/** The same few options come again and again. */
		let known = ids.map(() => new Map<string, Parsed<CellValue>>());
		const read = (column: TableColumn, c: number, cell: AgentCell): Parsed<CellValue> => {
			if (column.type !== "select" && column.type !== "multi_select") return fromAgent(column, cell, conventions);
			const key = JSON.stringify(cell);
			let result = known[c]!.get(key);
			if (!result) known[c]!.set(key, (result = fromAgent(column, cell, conventions)));
			return result;
		};
		if (createOptions) {
			const missing = new Map<string, Map<string, string>>();
			for (const [c, id] of ids.entries()) {
				const { column } = store.columnById(id)!;
				if (column.type !== "select" && column.type !== "multi_select") continue;
				const names = new Map<string, string>();
				for (const row of rows) {
					const result = read(column, c, row[c]!);
					if (!result.ok) for (const name of result.refusal.missing ?? []) if (!names.has(optionKey(name))) names.set(optionKey(name), name);
				}
				if (names.size > 0) missing.set(id, names);
			}
			this.#createOptions(editor, change, missing, created, failed);
			known = ids.map(() => new Map());
		}
		const placed = ids.map((id) => store.columnById(id)!);
		const invalid: InvalidCell[] = [];
		let invalidCells = 0;
		const prepared = rows.map((row, i): PreparedRow => {
			const cells = new Map<number, SqlParam>();
			for (const [c, { column, n }] of placed.entries()) {
				const result = read(column, c, row[c]!);
				if (result.ok) {
					if (result.value !== null) cells.set(n, encode(column.type, result.value));
					continue;
				}
				invalidCells++;
				if (invalid.length === NAMED_CELLS) continue;
				const cell = row[c]!;
				const text = typeof cell === "string" ? cell : JSON.stringify(cell);
				const message = (result.refusal.missing && failed.get(column.id)?.message) || result.refusal.message;
				invalid.push({ row: i, column: column.name, text: text.length > 200 ? `${text.slice(0, 199)}…` : text, message });
			}
			return { rowId: newId("row"), cells };
		});
		if (invalidCells > 0 && whenInvalid === "refuse") throw new InvalidCells(invalidCells, invalid);
		change.step++;
		editor.insert(prepared, { after: after ?? null, before: after === undefined ? (before ?? null) : null });
		return { rowIds: prepared.map((row) => row.rowId), invalidCells, invalid, ...(created.length > 0 && { createdOptions: created }) };
	}
	#checkPatch(ids: readonly number[], set: AgentCells, revision: number): void {
		const since = new Since(this.#store, this.#versions);
		since.seqOf(revision);
		const columnIds = Object.keys(set).map((ref) => resolveColumn(this.#store.schema.columns, ref).id);
		const answers = since.changed(ids.map((row) => ({ row, columnIds, since: revision })), false);
		const changed = new Map(ids.flatMap((id, i) => (answers[i] ? [[id, answers[i]] as const] : [])));
		if (changed.size === 0) return;
		const named = [...changed.keys()].slice(0, NAMED_ROWS);
		const rowIds = this.#store.publicIds(named);
		const conflicts = named.flatMap((id) => columnIds.flatMap((columnId) => conflictOf(rowIds.get(id)!, columnId, changed.get(id)) ?? []));
		throw new DocumentError("conflict", `Somebody changed cells of this patch in ${changed.size} rows since you read them`, { conflicts: conflicts as unknown as JsonObject[], conflictingRows: changed.size });
	}
	/** Internal ids of the rows a patch is for. */
	#matched({ where, set, expectedCount }: AgentTablePatch): number[] {
		if (typeof set !== "object" || set === null || Array.isArray(set) || Object.keys(set).length === 0) throw new DocumentError("invalid_operation", "set names the columns to write and their values");
		const selection = selectionOf(where);
		if (selection.view !== undefined && !selection.filter && selection.search === undefined && !restricts(resolveView(this.#store.schema, selection.view).filter)) {
			throw new DocumentError("invalid_operation", 'This view has no filter; write "all" to change every row');
		}
		const compiled = this.#compile(this.#selection(selection, { sorts: [] }).input);
		const ids = this.#store.db.all<{ id: number }>(`SELECT r.id AS id FROM ${compiled.from} WHERE ${compiled.where} ORDER BY r.id`, ...compiled.params).map((row) => row.id);
		if (expectedCount !== undefined && expectedCount !== ids.length) throw new DocumentError("conflict", `${ids.length} rows match, not ${expectedCount}`, { matched: ids.length });
		return ids;
	}

	/** Reads the cells of a call. All options that are missing are made first, so that the schema is written once per column. */
	#agentCells(editor: Editor, change: Change, edits: readonly ScriptRowEdit[], createOptions: boolean) {
		const store = this.#store;
		let known = new Map<string, Parsed<CellValue>>();
		// The same few options come again and again, and each one is looked for among all of the column.
		const read = (column: TableColumn, cell: AgentCell): Parsed<CellValue> => {
			if (column.type !== "select" && column.type !== "multi_select") return fromAgent(column, cell);
			const key = `${column.id} ${JSON.stringify(cell)}`;
			let result = known.get(key);
			if (!result) known.set(key, (result = fromAgent(column, cell)));
			return result;
		};
		const created: { column: string; name: string }[] = [];
		/** Columns that could not get their options, and why. */
		const failed = new Map<string, DocumentError>();
		/** As they are stored, by SQL column. */
		const cells = (given: AgentCells): Map<number, SqlParam> => {
			if (typeof given !== "object" || given === null) throw new DocumentError("invalid_request", "cells are an object with the names of columns");
			const stored = new Map<number, SqlParam>();
			const problems: string[] = [];
			for (const [ref, cell] of Object.entries(given)) {
				const { id } = resolveColumn(store.schema.columns, ref);
				const placed = store.columnById(id)!;
				const value = read(placed.column, cell);
				if (value.ok) stored.set(placed.n, encode(placed.column.type, value.value));
				else if (value.refusal.missing && failed.has(id)) throw failed.get(id)!;
				else problems.push(`${placed.column.name}: ${value.refusal.message}`);
			}
			if (problems.length > 0) throw new DocumentError("invalid_operation", problems.join("; "));
			return stored;
		};
		if (!createOptions) return { created, cells };
		const missing = new Map<string, Map<string, string>>();
		for (const edit of edits) {
			const given = typeof edit !== "object" || edit === null ? undefined : "insert" in edit ? edit.insert : "update" in edit ? edit.cells : undefined;
			for (const [ref, cell] of Object.entries(given ?? {})) {
				// A name that fits no column, or several, is refused with its row.
				const byId = store.columnById(ref)?.column;
				const named = byId ? [byId] : store.schema.columns.filter((column) => column.name === ref.trim());
				if (named.length !== 1) continue;
				const result = read(named[0]!, cell);
				if (result.ok || !result.refusal.missing) continue;
				const names = missing.get(named[0]!.id) ?? new Map<string, string>();
				for (const name of result.refusal.missing) if (!names.has(optionKey(name))) names.set(optionKey(name), name);
				missing.set(named[0]!.id, names);
			}
		}
		this.#createOptions(editor, change, missing, created, failed);
		known = new Map();
		return { created, cells };
	}
	/** `missing`: names by column. Fills `created`, and `failed` with columns that have no room for them. */
	#createOptions(editor: Editor, change: Change, missing: ReadonlyMap<string, ReadonlyMap<string, string>>, created: { column: string; name: string }[], failed: Map<string, DocumentError>): void {
		for (const [columnId, names] of missing) {
			const { column } = this.#store.columnById(columnId)!;
			try {
				editor.run([{ op: "option.add", columnId, options: newOptions([...names.values()], optionsOf(column).length) }], change.step + 1);
				created.push(...[...names.values()].map((name) => ({ column: column.name, name })));
			} catch (error) {
				if (!(error instanceof Refused)) throw error;
				const [{ code, message }] = error.refused.slice(-1) as [RowRefusal];
				failed.set(columnId, new DocumentError(code, `${column.name}: ${message}`));
			}
		}
	}

	// ------------------------------------------------------------------ editing columns and views

	/** Throws `RefusedSchema` with the first edit that cannot be made. */
	editSchema(editor: Editor, change: Change, edits: readonly AgentSchemaEdit[]): { index: number; id: string }[] {
		const created: { index: number; id: string }[] = [];
		for (const [index, edit] of edits.entries()) {
			try {
				const { op, ids = [] } = this.#schemaOp(edit);
				editor.run([op], change.step + 1);
				created.push(...ids.map((id) => ({ index, id })));
			} catch (error) {
				if (error instanceof Lossy) throw new RefusedSchema(index, new DocumentError("conflict", `${error.preview.lost} cells would lose something; look at the preview and send its token`), error.preview);
				if (error instanceof Refused) throw new RefusedSchema(index, new DocumentError(error.refused[0]!.code, error.refused[0]!.message));
				if (error instanceof DocumentError) throw new RefusedSchema(index, error);
				throw error;
			}
		}
		return created;
	}
	#options(given: readonly (string | { name: string; color?: string })[], present: number): SelectOption[] {
		if (!Array.isArray(given)) throw new DocumentError("invalid_operation", "Options are a list of names");
		const made = newOptions(given.map((option) => (typeof option === "string" ? option : option.name)), present);
		return made.map((option, i) => ({ ...option, ...(typeof given[i] === "object" && given[i].color !== undefined && { color: given[i].color }) }));
	}
	#schemaOp(edit: AgentSchemaEdit): { op: TableOp; ids?: string[] } {
		const { schema } = this.#store;
		const column = (ref: string) => resolveColumn(schema.columns, ref);
		const isSelect = (type: string) => type === "select" || type === "multi_select";
		switch (edit.op) {
			case "add_column": {
				const options = isSelect(edit.type) ? this.#options(edit.options ?? [], 0) : [];
				const made = { id: newId("col"), name: edit.name, type: edit.type, options: { ...edit.settings, ...(isSelect(edit.type) && { options }) } } as TableColumn;
				return { op: { op: "column.add", column: made, ...(edit.after !== undefined && { after: column(edit.after).id }) }, ids: [made.id, ...options.map((option) => option.id)] };
			}
			case "update_column":
				return { op: { op: "column.update", columnId: column(edit.column).id, ...(edit.name !== undefined && { name: edit.name }), ...(edit.settings && { options: edit.settings }) } };
			case "convert_column": {
				const from = column(edit.column);
				const to = { type: edit.type, options: { ...edit.settings, ...(isSelect(edit.type) && { options: isSelect(from.type) ? optionsOf(from) : [] }) } } as ColumnTarget;
				const preview = previewColumnChange(this.#store, from.id, to);
				if (edit.token !== undefined && edit.token !== preview.token) throw new DocumentError("conflict", "The column changed since the preview; look at it again", { reason: "stale_token" });
				if (preview.lost > 0 && edit.token === undefined) throw new Lossy(preview);
				return { op: { op: "column.convert", columnId: from.id, to, token: preview.token } };
			}
			case "move_column":
				return { op: { op: "column.move", columnId: column(edit.column).id, after: edit.after === null ? null : column(edit.after).id } };
			case "delete_column": {
				const { id, name, type } = column(edit.column);
				const { n } = this.#store.columnById(id)!;
				const filled = AUTOMATIC[type] ? this.#store.rowCount : this.#store.db.first<{ n: number }>(`SELECT count(c${n}) AS n FROM tbl_rows WHERE gone IS NULL`)!.n;
				if (edit.expectedFilled === undefined) throw new DocumentError("expected_required", `Say in expectedFilled how many filled cells column ${JSON.stringify(name)} has`);
				if (edit.expectedFilled !== filled) {
					throw DocumentError.conflict(`Column ${JSON.stringify(name)} has ${filled} filled cells`, [{ address: addressOfPlace({ kind: "column", columnId: id }), field: "filled", expected: String(edit.expectedFilled), current: filled }]);
				}
				return { op: { op: "column.delete", columnId: id } };
			}
			case "add_options": {
				const { id, ...target } = column(edit.column);
				const options = this.#options(edit.options, optionsOf(target).length);
				return { op: { op: "option.add", columnId: id, options }, ids: options.map((option) => option.id) };
			}
			case "update_option": {
				const target = column(edit.column);
				const optionId = resolveOption(target, edit.option).id;
				return { op: { op: "option.update", columnId: target.id, optionId, ...(edit.name !== undefined && { name: edit.name }), ...(edit.color !== undefined && { color: edit.color }) } };
			}
			case "delete_option": {
				const target = column(edit.column);
				return {
					op: {
						op: "option.delete", columnId: target.id, optionId: resolveOption(target, edit.option).id,
						...(edit.replaceWith !== undefined && { replaceWith: resolveOption(target, edit.replaceWith).id }),
					},
				};
			}
			case "add_view": {
				const settings = toViewSettings(schema, this.#authors(), edit.settings ?? {}, undefined);
				const given = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== null));
				const view = { columns: schema.columns.map(({ id }) => ({ columnId: id })), ...given, id: newId("viw"), name: edit.name, type: edit.type } as TableView;
				return { op: { op: "view.add", view }, ids: [view.id] };
			}
			case "update_view": {
				const view = resolveView(schema, edit.view);
				const settings = edit.settings && toViewSettings(schema, this.#authors(), edit.settings, view);
				return { op: { op: "view.update", viewId: view.id, ...(edit.name !== undefined && { name: edit.name }), ...(settings && { settings }) } as TableOp };
			}
			case "delete_view": {
				const view = resolveView(schema, edit.view);
				if (edit.expectedName !== view.name) throw DocumentError.conflict("The view has another name", [{ address: view.id, field: "name", expected: edit.expectedName, current: view.name }]);
				return { op: { op: "view.delete", viewId: view.id } };
			}
			default:
				throw new DocumentError("invalid_operation", `Unknown operation ${JSON.stringify((edit as { op: unknown }).op)}`);
		}
	}
}
class Lossy extends Error {
	readonly preview: ColumnChangePreview;
	constructor(preview: ColumnChangePreview) {
		super("lossy");
		this.preview = preview;
	}
}
