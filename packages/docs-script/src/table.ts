import type { ScriptOutcome, ScriptTable } from "@pika/docs-table/authority";
import { type AgentTablePatch, type Refusal, SCRIPT_LIMITS, type ScriptRowEdit } from "@pika/docs-table/engine";
import { DocumentError, type JsonObject, type JsonValue } from "@pika/documents";
import {
	type AgentCells,
	type AgentFilter,
	type AgentSelection,
	type AgentTableDescription,
	placeOfAddress,
	type SummaryKind,
	TABLE_LIMITS,
} from "@pika/documents/table";
import type { ScriptAnswer } from "./contract.ts";
import { Draft, type Fields, object, ref, string } from "./draft.ts";
import { insertCsv } from "./import.ts";
import { limit, prepareScript, refuse, type ScriptRequest, type ScriptVM } from "./runtime.ts";

type Column = AgentTableDescription["columns"][number];
type Pending = { update: string; cells: AgentCells; expected: AgentCells };
function only(fields: Fields, allowed: string[]) {
	for (const key of Object.keys(fields)) if (!allowed.includes(key)) refuse("Unknown option " + key + ". Use " + allowed.join(", ") + ".");
}

/** Give the engine one callback per transaction. It owns cursors, validation,
 * revisions and reversal. Nothing held by the guest survives that callback. */
export type { ScriptTable };

export class TableDraft extends Draft {
	readonly kind = "table";
	readonly table: ScriptTable;
	readonly revision: number;
	readonly zone: string;
	readonly since?: number;
	readonly added = new Set<string>();
	readonly columnEdits = new Map<string, number>();
	private description?: AgentTableDescription;
	private readonly pending = new Map<string, Pending>();
	private readonly deleted = new Set<string>();
	private scans = 0;
	private scanned = 0;
	private changedRows = 0;
	private inserted = 0;
	private removed = 0;
	constructor(table: ScriptTable, zone: string, seen?: number) {
		super(table.comments(), seen === table.revision ? "same" : "compare");
		this.table = table;
		this.revision = table.revision;
		this.zone = zone;
		this.since = seen;
		if (seen !== undefined && seen > table.revision) refuse("The observation is newer than this table.");
	}
	protected override target(address: string) {
		const place = placeOfAddress(address);
		return place?.kind === "column" ? null : ref(place?.rowId ?? address, "row");
	}
	private describe() {
		return (this.description ??= this.table.describe());
	}
	private column(key: string): Column {
		const { columns } = this.describe();
		const byId = columns.find((c) => c.id === key);
		if (byId) return byId;
		const matches = columns.filter((c) => c.name === key);
		if (matches.length !== 1)
			refuse(matches.length ? "Ambiguous column " + key + ". Use its id." : "Unknown column " + key + ". See doc.columns.");
		return matches[0]!;
	}
	private countScan() {
		this.charge(Math.max(1000, this.describe().rows));
		if (++this.scans > 80) limit("Too many table scans. Use one filtered set, summarize or update.");
	}
	private filter(value: unknown): AgentFilter | undefined {
		if (value === "all" || value == null) return;
		const filters: AgentFilter[] = [];
		for (const [name, condition] of Object.entries(object(value, "filter"))) {
			const col = this.column(name);
			if (condition !== null && typeof condition === "object" && !Array.isArray(condition)) {
				if (!Object.keys(condition).length) refuse("Empty filter for " + name + ".");
				for (const [op, v] of Object.entries(condition)) filters.push({ column: col.id, op, value: v as JsonValue });
			} else if (col.type === "checkbox") filters.push({ column: col.id, op: "is", value: (condition ?? false) as JsonValue });
			else if (condition === null) filters.push({ column: col.id, op: "is_empty" });
			else if (col.type === "select" || col.type === "multi_select")
				filters.push({ column: col.id, op: "any_of", value: (Array.isArray(condition) ? condition : [condition]) as JsonValue[] });
			else filters.push({ column: col.id, op: col.type === "number" ? "eq" : "is", value: condition as JsonValue });
		}
		return filters.length < 2 ? filters[0] : { op: "and", filters };
	}
	private select(where: unknown, options: Fields): AgentSelection {
		only(options, ["columns", "sorts", "view", "search", "filter"]);
		if (options.filter != null && where !== "all" && where != null && Object.keys(object(where)).length) refuse("Use one filter.");
		const filter = this.filter(options.filter ?? where);
		const { view, search, sorts } = options;
		return {
			timeZone: this.zone,
			...(filter && { filter }),
			...(view !== undefined && { view: string(view, "view") }),
			...(search !== undefined && { search: string(search, "search") }),
			...(sorts !== undefined && { sorts: sorts as AgentSelection["sorts"] }),
		};
	}
	private trackColumn(id: string, count: number) {
		const col = this.column(id);
		this.columnEdits.set(col.id, (this.columnEdits.get(col.id) ?? 0) + count);
	}
	private stage(raw: unknown) {
		if (!Array.isArray(raw)) refuse("Expected a batch of rows.");
		for (const [id, values, reads] of raw as [string, AgentCells, AgentCells][]) {
			const current = this.pending.get(id) ?? { update: id, cells: {}, expected: {} };
			for (const [key, v] of Object.entries(values)) {
				if (!Object.hasOwn(current.cells, key)) {
					this.trackColumn(key, 1);
					if (Object.hasOwn(reads, key)) current.expected[key] = reads[key]!;
					else if (this.added.has(key)) current.expected[key] = null;
				}
				current.cells[key] = v;
			}
			this.pending.set(id, current);
		}
		if (this.pending.size + this.deleted.size > SCRIPT_LIMITS.rows)
			limit(
				"Change at most " +
					SCRIPT_LIMITS.rows +
					" rows per script with row.set or update(fn). For a constant use doc.rows(filter).set({...}).",
			);
	}
	private blind() {
		if (this.since === undefined)
			throw DocumentError.conflict("Read the table before a blind update, or check the value with row.get first.", []);
		return this.since;
	}
	flush() {
		if (!this.pending.size && !this.deleted.size) return;
		const edits: ScriptRowEdit[] = [];
		let changed = 0;
		for (const { update, cells, expected } of this.pending.values()) {
			if (this.deleted.has(update)) continue;
			// The engine's cell-level check runs inside editRows. A token is
			// unnecessary for values this script has just read.
			changed++;
			const read = Object.keys(expected);
			if (Object.keys(cells).length === read.length) edits.push({ update, cells, expected });
			else if (!read.length || this.since === this.revision) edits.push({ update, cells, since: this.blind() });
			else {
				// The engine takes one kind of guard per edit and checks the entire
				// batch before applying it. A mixed row must only use the old
				// revision for the cells this script did not read.
				const checked: AgentCells = {},
					blind: AgentCells = {};
				for (const [id, value] of Object.entries(cells)) (Object.hasOwn(expected, id) ? checked : blind)[id] = value;
				edits.push({ update, cells: checked, expected }, { update, cells: blind, since: this.blind() });
			}
		}
		for (const id of this.deleted) edits.push({ delete: id, since: this.blind() });
		this.table.editRows(edits);
		this.changedRows += changed + this.deleted.size;
		this.removed += this.deleted.size;
		this.pending.clear();
		this.deleted.clear();
	}
	private summarize(selection: AgentSelection, spec: Fields) {
		only(spec, ["by", "count", "sum", "avg", "min", "max"]);
		const keys = Object.keys(spec).filter((k) => k !== "by" && spec[k] !== false);
		if (!keys.length) keys.push("count");
		const summaries = keys.map((k) => ({
			kind: (k === "avg" ? "average" : k) as SummaryKind,
			...(k !== "count" && { column: string(spec[k], k) }),
		}));
		const answer = this.table.summarize({ ...selection, ...(spec.by != null && { groupBy: string(spec.by, "by") }), summaries });
		const values = (items: JsonValue[]) => Object.fromEntries(keys.map((k, i) => [k, items[i]]));
		return {
			...values(answer.total),
			...(answer.groups && { groups: answer.groups.map((g) => ({ value: g.value, ...values(g.summaries) })) }),
		};
	}
	handle(id: string, method: string, args: unknown[]): unknown {
		if (id !== "doc") refuse("Use doc.rows to select a row.");
		const [a, b, c, cursor] = args;
		if (method === "stage") return this.stage(a);
		if (method === "deleteRow") {
			this.deleted.add(string(a, "row"));
			return;
		}
		if (method !== "scan" || !cursor) this.flush();
		switch (method) {
			case "read":
				if (a === "columns" || a === "views") return this.describe()[a];
				return refuse("Use doc.columns, doc.views or doc.rows.");
			case "scan": {
				if (!cursor) this.countScan();
				const options = object(b),
					columns = c ?? options.columns;
				const result = this.table.query({
					...this.select(a, options),
					...(columns != null && { columns: columns as string[] }),
					limit: TABLE_LIMITS.agentRows,
					...(cursor != null && { cursor: string(cursor, "cursor") }),
				});
				if (result.changedSince)
					refuse("The selection changed during iteration. Finish the row loop before querying or changing the filter.");
				this.scanned += result.rows.length;
				this.charge(result.rows.length);
				// A projection is a read optimisation. In particular, a newly computed
				// column is rarely one of the inputs an agent requests.
				const loaded = new Set(result.columns.map((c) => c.id));
				const all = this.describe().columns;
				const extra = all
					.filter((col) => !loaded.has(col.id))
					.map((col) => ({
						key: all.filter((c) => c.name === col.name).length === 1 ? col.name : col.id,
						id: col.id,
						type: col.type,
						unloaded: true,
					}));
				return { ...result, columns: [...result.columns, ...extra] };
			}
			case "refresh": {
				this.charge(200);
				const row = this.table.row({ row: string(a, "row") }).row;
				return {
					cells: row.cells,
					columns: this.describe().columns.map((c) => ({
						key: this.describe().columns.filter((o) => o.name === c.name).length === 1 ? c.name : c.id,
						id: c.id,
						type: c.type,
					})),
				};
			}
			case "patch": {
				this.countScan();
				const where = this.select(a, object(b)),
					set = object(c, "values") as AgentCells;
				const filtered = where.filter || where.view || where.search;
				if (!filtered && a !== "all") refuse('Use doc.rows("all").set({...}) to change the whole table, or supply a nonempty filter.');
				if (where.sorts) refuse("A constant set affects all matches. Omit sorts.");
				const needsToken = Object.keys(set).some((k) => !this.added.has(this.column(k).id));
				const patch: AgentTablePatch = { where: filtered ? where : "all", set, ...(needsToken && { since: this.blind() }) };
				const result = this.table.patch([patch])[0]!;
				this.changedRows += result.changed;
				for (const key of Object.keys(set)) this.trackColumn(key, result.changed);
				return result;
			}
			case "summarize":
				this.countScan();
				return this.summarize(this.select(a, object(b)), object(c));
			case "addColumn": {
				const spec = object(a);
				if ("formula" in spec || spec.type === "formula")
					refuse(
						'No formula columns. Use doc.addColumn({name:"Amount",type:"number"}) then doc.rows.update(r=>({Amount:r.get("Qty")*r.get("Price")})) to write values once.',
					);
				only(spec, ["name", "type", "options", "settings", "after"]);
				const created = this.table.editSchema([
					{ ...spec, op: "add_column", name: string(spec.name, "name"), type: string(spec.type, "type") },
				])[0]!;
				this.description = undefined;
				this.added.add(created.id);
				this.columnEdits.set(created.id, 0);
				return created.id;
			}
			case "addView": {
				const spec = object(a);
				only(spec, ["name", "groupBy", "type", "columns", "sorts", "filter"]);
				if (spec.type !== undefined && spec.type !== "table" && spec.type !== "board") refuse("Use table or board for the view type.");
				const filter = this.filter(spec.filter);
				const created = this.table.editSchema([
					{
						op: "add_view",
						type: spec.type ?? "table",
						name: string(spec.name, "name"),
						settings: {
							...(filter && { filter }),
							...(spec.groupBy !== undefined && { group: string(spec.groupBy, "groupBy") }),
							...(spec.columns != null && { columns: spec.columns as string[] }),
							...(spec.sorts != null && { sorts: spec.sorts as NonNullable<AgentSelection["sorts"]> }),
						},
					},
				])[0]!;
				this.description = undefined;
				this.added.add(created.id);
				return created.id;
			}
			case "importCSV":
			case "importCsv": {
				if (method === "importCSV") this.note("importCSV means importCsv");
				const text = string(a, "CSV text");
				this.charge(1000 + Math.ceil(text.length / 4));
				const result = insertCsv(this.table, this.describe(), text, object(b ?? {}), this.zone);
				this.description = undefined;
				this.inserted += result.rows;
				for (const c of result.created) this.added.add(c.id);
				for (const name of result.names) this.trackColumn(name, result.rows);
				return { inserted: result.rows };
			}
			case "insert": {
				// A callback such as rows.forEach(doc.insert) also receives a numeric index.
				const options = object(typeof b === "number" && Array.isArray(c) ? {} : (b ?? {}));
				only(options, ["pageOf"]);
				const pageOf = options.pageOf === undefined ? undefined : string(options.pageOf, "pageOf");
				if (pageOf !== undefined && Array.isArray(a)) refuse("Use doc.insert(cells, {pageOf: row.id}) for one row at a time.");
				const items = Array.isArray(a) ? a : [a];
				if (items.length > 1) {
					const rows = items.map((item) => object(item, "row") as AgentCells);
					const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
					if (columns.length > TABLE_LIMITS.columns) refuse("Too many different columns across the inserted rows.");
					this.charge(columns.length * rows.length);
					if (items.length > SCRIPT_LIMITS.insertedRows) limit("Insert at most " + SCRIPT_LIMITS.insertedRows + " rows per script.");
					this.table.insertRows({ columns, rows: rows.map((row) => columns.map((c) => row[c] ?? null)) });
					this.inserted += items.length;
					this.description = undefined;
					return;
				}

				if (items.length) this.table.editRows([{ insert: object(items[0], "row") as AgentCells, ...(pageOf !== undefined && { pageOf }) }]);
				this.inserted += items.length;
				this.description = undefined;
				return;
			}
			default:
				return refuse("Use doc.rows, addColumn, insert, importCsv or addView.");
		}
	}
	finish(vm: ScriptVM, value: JsonValue) {
		this.flush();
		if (this.scanned > 1000 && this.changedRows * 10 < this.scanned)
			this.note("Use doc.rows(filter).set or summarize to avoid scanning many rows.");
		const places = Array.from(this.columnEdits, ([id, changed]) => ({ id, label: this.column(id).name.slice(0, 80), changed }));
		const result = {
			value,
			timeZone: vm.timeZone,
			inserted: this.inserted,
			removed: this.removed,
			changedRows: this.changedRows,
			scanned: this.scanned,
			places: places.slice(0, 20),
			created: [...this.added].slice(0, 20),
			omitted: { places: Math.max(0, places.length - 20), created: Math.max(0, this.added.size - 20) },
			notices: [...this.notices.keys()],
			problems: [],
			replies: this.replies.length,
		};
		// Escapes in column names can be six times as long in the saved JSON.
		while (JSON.stringify(result).length > 7900 && result.places.length) {
			result.places.pop();
			result.omitted.places++;
		}
		return { output: JSON.stringify(result), replies: this.replies };
	}
}

/** The host calls this exactly once in the engine's synchronous transaction. */
export function executeTableScript(vm: ScriptVM, table: ScriptTable, input: ScriptRequest) {
	const draft = new TableDraft(table, vm.timeZone, input.seen);
	return draft.finish(vm, vm.run(draft.dispatch));
}

function refused(refusal: Refusal, line: number): never {
	const problem = refusal.part === "rows" ? refusal.refused[0] : refusal;
	const conflicts =
		refusal.part === "rows"
			? refusal.refused.flatMap((r) => r.conflicts ?? [])
			: refusal.part === "patches"
				? (refusal.conflicts ?? [])
				: [];
	const details: JsonObject = { line, part: refusal.part };
	if ("index" in refusal) details.index = refusal.index;
	if (problem && "reason" in problem && problem.reason) details.reason = problem.reason;
	if (conflicts.length) details.conflicts = conflicts.slice(0, 20).map((c) => ({ ...c }));
	if (refusal.part === "cells") details.invalid = refusal.invalid.slice(0, 10).map((c) => ({ ...c }));
	throw new DocumentError(problem?.code ?? "invalid_operation", `Line ${line}: ${problem?.message ?? "Row update refused."}`, details);
}

/** Instantiate before opening the engine transaction. run() itself is synchronous. */
export async function prepareTableDocumentScript(wasm: WebAssembly.Module, input: ScriptRequest) {
	const vm = await prepareScript(wasm, input);
	let draft: TableDraft | undefined;
	return {
		run(table: ScriptTable) {
			draft = new TableDraft(table, vm.timeZone, input.seen);
			return draft.finish(vm, vm.run(draft.dispatch));
		},
		answer(outcome: ScriptOutcome): ScriptAnswer {
			if (!outcome.ok) return refused(outcome.refusal, draft?.currentLine ?? 1);
			const result = JSON.parse(outcome.output) as Record<string, unknown>;
			const advance = !input.dryRun && draft?.revision === input.seen && input.seen !== undefined;
			if (!advance && !input.dryRun && !outcome.repeated)
				result.observation = "Other cells may have changed. Read the table again before a blind update.";
			return {
				result,
				...(outcome.proposed && { proposals: outcome.proposals }),
				status: outcome.proposed
					? "proposed"
					: outcome.repeated
						? "replayed"
						: input.dryRun
							? "preview"
							: outcome.change || result.replies
								? "applied"
								: "read",
				...(outcome.change && { changeId: outcome.change.id }),
				...(outcome.repeated && { replayed: true }),
				...(advance && { seen: outcome.revision }),
			};
		},
		dispose: () => vm.dispose(),
	};
}
