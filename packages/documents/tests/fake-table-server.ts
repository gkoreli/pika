/** A table server on plain arrays that speaks the messages at the end of `table.ts`. One sort, one condition, one grouping: enough for the client. */
import * as Y from "yjs";
import { createDocumentsClient } from "../src/documents-client.ts";
import { fromBase64, toBase64 } from "../src/encoding.ts";
import { createMemoryLocalStore, type LocalStore } from "../src/local.ts";
import type { DocumentsRemote, LiveHandlers } from "../src/remote.ts";
import { FakeCsv } from "./fake-csv-server.ts";
import {
	addressOfPlace,
	type CellRange,
	type CellValue,
	type GroupHeader,
	placeOfAddress,
	type QueryDefinition,
	type RowCells,
	type RowOp,
	type RowPlace,
	type RowPosition,
	type RowRefusal,
	type RowSplice,
	staleRevision,
	TABLE_FEATURE,
	type TableClientMessage,
	type TableOp,
	type TableQueryInput,
	type TableSchema,
	type TableServerMessage,
	type WindowBounds,
	type WireKeep,
	type WireRow,
	type WireRowPatch,
	type WireWindow,
} from "../src/table.ts";
import { type AnchorResolution, DocumentError, type DocumentSummary } from "../src/types.ts";
import { type ClientMessage, decodeFrame, encodeFrame, FRAME_AWARENESS, FRAME_ROW_AWARENESS, FRAME_ROW_UPDATE, FRAME_UPDATE, type Frame, ROW_PAGES_PER_CONNECTION, toWireError, WIRE_VERSION } from "../src/wire.ts";
import { Unanswered } from "./unanswered.ts";

interface Row {
	id: string;
	cells: Record<string, CellValue>;
}
interface Query {
	q: string;
	input: TableQueryInput;
	revision: string;
	order: string[];
	groupOf: Map<string, string>;
	groups: GroupHeader[] | undefined;
	windows: WindowBounds[];
	held: boolean;
	pin: string | null;
	touched: Set<string>;
	deleted: Map<string, Row>;
	displaced: Set<string>;
}
interface Connection {
	/** Awareness id after hello. */
	clientId?: number;
	send(message: unknown): void;
	/** The server closes the connection. */
	close(code: number, reason: string): void;
	sendFrame(frame: Frame): void;
	/** Open pages of rows, by the number of the client. `clientId` is absent when it only sends. */
	pages: Map<number, { rowId: string; clientId?: number }>;
	queries: Map<string, Query>;
	openRows: Set<string>;
	anchors: Map<string, string>;
	/** Queries of old versions, by `q`, each with a table and a connection of its own. */
	old: Map<string, { table: FakeTable; connection: Connection }>;
}
type Undo =
	| { kind: "cells"; rows: { rowId: string; after: RowCells; before: RowCells }[] }
	| { kind: "back"; rows: { row: Row; after: string | null; before: string | null }[] }
	| { kind: "gone"; rowIds: string[] }
	| { kind: "to"; rowId: string; after: string | null; before: string | null }
	| { kind: "schema"; schema: TableSchema };
interface Come {
	id: string;
	place: RowPlace;
	/** By an undo. */
	back: boolean;
}
interface Done {
	answer: unknown;
	undo: Undo[];
}

/** The tests can leave out what only this server does; the same tests run against the real one in `packages/docs-table`. */
export const IS_FAKE = true;
/** As `groupKeyOf` in `@pika/docs-table`. */
const groupKey = (value: CellValue | undefined) => (value === undefined || value === null || value === "" ? "" : `=${String(value)}`);
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const inWindow = (w: WindowBounds, i: number) => i >= w.from && i < w.to;

export class FakeTable {
	rows: Row[] = [];
	schema: TableSchema;
	features: string[] | undefined = [TABLE_FEATURE];
	connections = new Set<Connection>();
	/** Everything clients sent, in order. */
	received: ClientMessage[] = [];
	done = new Map<string, Done>();
	/** Old versions, by id. */
	versions = new Map<string, FakeTable>();
	readonly csv = new FakeCsv(this);
	/** Pages of rows that have one. */
	pages = new Map<string, Y.Doc>();
	/** Every update of a page that arrived. */
	pageFrames: { rowId: string; n: number }[] = [];
	/** The most pages one connection had open. */
	mostPages = 0;
	/** How the places after an edit are told to its author: `rows`: a splice per row; `whole`: a revision without splices, as for an edit with many. */
	style: "runs" | "rows" | "whole" = "runs";
	/** The next message of this kind gets a `nack`. */
	refuse: string | undefined;
	#revisions = 0;
	/** Rows that exist or did once. */
	readonly #known = new Set<string>();

	constructor(schema: TableSchema, rows: Row[]) {
		this.schema = schema;
		this.rows = rows;
	}
	of<T extends ClientMessage["t"]>(t: T): Extract<ClientMessage, { t: T }>[] {
		return this.received.filter((m): m is Extract<ClientMessage, { t: T }> => m.t === t);
	}
	ids = () => this.rows.map((r) => r.id);
	cell = (id: string, column: string) => this.rows.find((r) => r.id === id)?.cells[column];

	// ---------------------------------------------------------------- reading

	#definition(input: TableQueryInput): Partial<QueryDefinition> {
		return "definition" in input ? input.definition : (this.schema.views.find((v) => v.id === input.viewId) ?? {});
	}
	#fresh(input: TableQueryInput): Pick<Query, "order" | "groupOf" | "groups"> {
		const { filter, sorts, group } = this.#definition(input);
		const condition = filter && "columnId" in filter ? filter : undefined;
		let rows = this.rows.filter((r) => !condition || same(r.cells[condition.columnId], condition.value));
		if (input.search) rows = rows.filter((r) => JSON.stringify(r.cells).includes(input.search!));
		const sort = input.quickSorts?.[0] ?? sorts?.[0];
		if (sort) {
			const key = (r: Row) => r.cells[sort.columnId] as string | number;
			rows = [...rows].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) * (sort.direction === "asc" ? 1 : -1));
		}
		if (!group) return { order: rows.map((r) => r.id), groupOf: new Map(), groups: undefined };
		const options = (this.schema.columns.find((c) => c.id === group.columnId)!.options as { options: { id: string }[] }).options.map(
			(o) => o.id,
		);
		const groupOf = new Map(rows.map((r) => [r.id, groupKey(r.cells[group.columnId])]));
		const order: string[] = [];
		const groups: GroupHeader[] = [];
		for (const option of [...options, null]) {
			const key = groupKey(option);
			const ids = rows.filter((r) => groupOf.get(r.id) === key).map((r) => r.id);
			if (ids.length === 0 && !group.showEmptyGroups) continue;
			groups.push({ key, value: option, count: ids.length, from: order.length, collapsed: false, summaries: {} });
			order.push(...ids);
		}
		return { order, groupOf, groups };
	}
	#start = (query: Query, groupKey?: string) => (groupKey === undefined ? 0 : (query.groups?.find((g) => g.key === groupKey)?.from ?? 0));
	#list(query: Query, groupKey?: string): string[] {
		return groupKey === undefined ? query.order : query.order.filter((id) => query.groupOf.get(id) === groupKey);
	}
	#wire(query: Query, id: string): WireRow {
		const row = this.rows.find((r) => r.id === id);
		const cells = structuredClone((row ?? query.deleted.get(id))!.cells);
		return { id, cells, ...(!row && { deleted: true as const }), ...(query.displaced.has(id) && { moved: true as const }) };
	}
	/** The rows of the windows, those in `known` left out. */
	#windows(query: Query, known: (w: WindowBounds, i: number, id: string) => boolean = () => false): WireWindow[] {
		return query.windows.flatMap((w) => {
			const runs: WireWindow[] = [];
			this.#list(query, w.groupKey).forEach((id, i) => {
				if (!inWindow(w, i) || known(w, i, id)) return;
				const last = runs.at(-1);
				if (last?.to === i) {
					last.to++;
					last.rows.push(this.#wire(query, id));
				} else runs.push({ from: i, to: i + 1, rows: [this.#wire(query, id)], ...(w.groupKey !== undefined && { groupKey: w.groupKey }) });
			});
			return runs;
		});
	}
	#waiting(query: Query): { count: number; atLeast: boolean } {
		return { count: this.#waitingRows(query).size, atLeast: false };
	}
	#waitingRows(query: Query): Set<string> {
		const fresh = this.#fresh(query.input);
		const [now, then] = [new Set(fresh.order), new Set(query.order)];
		const ids = new Set(
			[...fresh.order.filter((id) => !then.has(id)), ...query.order.filter((id) => !now.has(id))].filter((id) => !query.displaced.has(id)),
		);
		const rank = (order: string[], id: string) => order.filter((o) => o === id || !query.touched.has(o)).indexOf(id);
		for (const id of query.touched)
			if (now.has(id) && then.has(id) && !query.displaced.has(id) && rank(fresh.order, id) !== rank(query.order, id)) ids.add(id);
		return ids;
	}
	#revision(connection: Connection, query: Query, from: string | undefined, extra: object, windows: WireWindow[]): void {
		query.revision = `s${++this.#revisions}`;
		this.#tell(connection, {
			t: "table.revision",
			q: query.q,
			revision: query.revision,
			...(from !== undefined && { change: { from, to: query.revision, ...extra } }),
			total: query.order.length,
			...(query.groups && { groups: structuredClone(query.groups) }),
			summaries: {},
			waiting: this.#waiting(query),
			ignored: [],
			windows,
		});
	}
	#tell(connection: Connection, message: TableServerMessage): void {
		connection.send(message);
	}

	/** The whole order anew. */
	#renew(connection: Connection, query: Query, options: { from?: string; keep?: WireKeep[]; windows?: WindowBounds[] } = {}): void {
		const old = { order: query.order, lists: (options.keep ?? []).map((k) => this.#list(query, k.groupKey)) };
		const fresh = this.#fresh(query.input);
		if (query.pin && query.displaced.has(query.pin) && this.rows.some((r) => r.id === query.pin)) {
			fresh.order = fresh.order.filter((id) => id !== query.pin);
			fresh.order.splice(fresh.order.indexOf(old.order[old.order.indexOf(query.pin) - 1] ?? "") + 1, 0, query.pin);
		} else query.displaced.clear();
		Object.assign(query, fresh);
		query.touched.clear();
		query.deleted.clear();
		const kept = (options.keep ?? []).map(({ rowIds, groupKey }) => {
			const list = this.#list(query, groupKey);
			return {
				...(groupKey !== undefined && { groupKey }),
				rows: rowIds.map((rowId) => ({ rowId, index: list.includes(rowId) ? list.indexOf(rowId) : null })),
			};
		});
		query.windows = (options.windows ?? query.windows).map((w) => {
			const at = kept.findIndex((k) => k.groupKey === w.groupKey);
			const survivor = kept[at]?.rows.find((r) => r.index !== null);
			const size = this.#list(query, w.groupKey).length;
			// On a new connection the old order is unknown: the first kept row was at the top of the window.
			const was = survivor ? old.lists[at]!.indexOf(survivor.rowId) : -1;
			const shift = survivor ? survivor.index! - (was >= 0 ? was : w.from + kept[at]!.rows.indexOf(survivor)) : 0;
			const start = Math.max(0, Math.min(w.from + shift, size));
			return { ...w, from: start, to: Math.min(size, start + w.to - w.from) };
		});
		const pinned = query.pin && {
			rowId: query.pin,
			index: query.order.includes(query.pin) ? query.order.indexOf(query.pin) : null,
			...(!query.order.includes(query.pin) && { neighbour: query.order[0] ? { rowId: query.order[0], index: 0 } : null }),
		};
		const change = { windows: query.windows, ...(kept.length > 0 && { kept }), ...(pinned && { pinned }) };
		this.#revision(connection, query, options.from, change, this.#windows(query));
	}

	// ---------------------------------------------------------------- editing

	/** Behind `after`, else before `before`, else at the end. */
	#index(list: string[], place: RowPlace): number {
		if (place === "start") return 0;
		if (place.after && list.includes(place.after)) return list.indexOf(place.after) + 1;
		if (place.before && list.includes(place.before)) return list.indexOf(place.before);
		return list.length;
	}
	/** Where an undone row belongs: its old neighbours can be in other groups. */
	#behindNearest(list: string[], id: string): number {
		const before = this.ids().slice(0, this.ids().indexOf(id));
		return list.indexOf(before.findLast((other) => list.includes(other)) ?? "") + 1;
	}
	/** Splices for rows going out of and coming into a query of the editing connection. */
	#splice(query: Query, out: string[], come: Come[]): RowSplice[] {
		const splices: RowSplice[] = [];
		const change = (key: string | undefined, by: number) => {
			let seen = false;
			for (const g of query.groups ?? []) {
				if (seen) g.from += by;
				if (g.key === key) {
					g.count += by;
					seen = true;
				}
			}
		};
		for (let i = query.order.length - 1; i >= 0; i--) {
			const id = query.order[i]!;
			if (!out.includes(id)) continue;
			const key = query.groupOf.get(id);
			const index = i - this.#start(query, key);
			const last = splices.at(-1);
			if (last && last.groupKey === key && last.index === index + 1) {
				last.index--;
				last.removed++;
			} else splices.push({ index, removed: 1, inserted: 0, ...(key !== undefined && { groupKey: key }) });
			query.order.splice(i, 1);
			change(key, -1);
		}
		const { group } = this.#definition(query.input);
		let first: RowSplice | undefined;
		for (const [n, { id, place, back }] of come.entries()) {
			const key = group && groupKey(this.rows.find((r) => r.id === id)!.cells[group.columnId]);
			if (group && !query.groups!.some((g) => g.key === key)) throw new Error("The fake shows new groups only with showEmptyGroups");
			const previous = come[n - 1]?.place === place ? come[n - 1]!.id : undefined;
			const list = this.#list(query, key);
			const index = previous && list.includes(previous) ? list.indexOf(previous) + 1 : back ? this.#behindNearest(list, id) : this.#index(list, place);
			query.order.splice(this.#start(query, key) + index, 0, id);
			if (key !== undefined) query.groupOf.set(id, key);
			change(key, 1);
			if (first && first.groupKey === key && index >= first.index && index <= first.index + first.inserted) first.inserted++;
			else splices.push((first = { index, removed: 0, inserted: 1, ...(key !== undefined && { groupKey: key }) }));
		}
		return splices;
	}

	#ranged(connection: Connection, range: Omit<CellRange, "columnIds">): string[] {
		const query = connection.queries.get(range.queryId);
		if (!query || query.revision !== range.revision) throw staleRevision(query?.revision ?? "");
		return this.#list(query, range.groupKey).slice(range.from, range.to);
	}

	/** One change of everything. `connection` is absent for others and agents. */
	#perform(ops: (TableOp | Undo)[], connection?: Connection): { rows: number; undo: Undo[]; refused: RowRefusal[] } {
		const undo: Undo[] = [];
		const refused: RowRefusal[] = [];
		const out: string[] = [];
		const come: Come[] = [];
		const touched = new Set<string>();
		const removed = new Map<string, Row>();
		let schemaChanged = false;
		/** The present order and the rows that wait, without this change. */
		const before = new Map([...(connection?.queries.values() ?? [])].map((query) => [query, { order: this.#fresh(query.input).order, waiting: this.#waitingRows(query) }]));
		const setCells = (id: string, cells: RowCells) => {
			const row = this.rows.find((r) => r.id === id);
			if (!row) return;
			const before = Object.fromEntries(Object.keys(cells).map((c) => [c, row.cells[c] ?? null]));
			for (const [c, value] of Object.entries(cells)) {
				if (value === null) delete row.cells[c];
				else row.cells[c] = structuredClone(value);
			}
			undo.unshift({ kind: "cells", rows: [{ rowId: id, after: cells, before }] });
			touched.add(id);
		};
		const take = (id: string) => {
			const at = this.rows.findIndex((r) => r.id === id);
			if (at < 0) return undefined;
			const place = { after: this.rows[at - 1]?.id ?? null, before: this.rows[at + 1]?.id ?? null };
			const [row] = this.rows.splice(at, 1);
			out.push(id);
			return { row: row!, ...place };
		};
		const put = (row: Row, place: RowPlace, back = false) => {
			const previous = come.at(-1);
			const at = previous?.place === place ? this.ids().indexOf(previous.id) + 1 : this.#index(this.ids(), place);
			this.rows.splice(at, 0, row);
			come.push({ id: row.id, place, back });
			removed.delete(row.id);
		};
		const remove = (rowIds: string[]) => {
			const rows = rowIds.flatMap((id) => take(id) ?? []);
			for (const { row } of rows) removed.set(row.id, row);
			undo.unshift({ kind: "back", rows: rows.reverse() });
		};
		for (const op of ops) {
			if ("kind" in op) {
				if (op.kind === "cells") {
					for (const { rowId, after, before } of op.rows) {
						for (const [c, value] of Object.entries(before)) {
							if (same(this.cell(rowId, c), after[c])) setCells(rowId, { [c]: value });
							else
								refused.push({
									rowId,
									columnId: c,
									op: 0,
									code: "conflict",
									message: "Changed since",
									current: this.cell(rowId, c) ?? null,
								});
						}
					}
				} else if (op.kind === "gone") remove(op.rowIds);
				else if (op.kind === "back") {
					for (const { row, after, before } of op.rows) put(row, { after, before }, true);
					undo.unshift({ kind: "gone", rowIds: op.rows.map((r) => r.row.id) });
				} else if (op.kind === "to") {
					const taken = take(op.rowId);
					if (taken) put(taken.row, op, true);
					if (taken) undo.unshift({ kind: "to", rowId: op.rowId, after: taken.after, before: taken.before });
				} else {
					undo.unshift({ kind: "schema", schema: this.schema });
					this.schema = { ...op.schema, revision: this.schema.revision + 1 };
					schemaChanged = true;
				}
			} else if (op.op === "cells.set") for (const { rowId, cells } of op.rows) setCells(rowId, cells);
			else if (op.op === "rows.insert") {
				for (const { rowId, cells } of op.rows)
					put({ id: rowId, cells: Object.fromEntries(Object.entries(cells).filter(([, v]) => v !== null)) }, op.place);
				undo.unshift({ kind: "gone", rowIds: op.rows.map((r) => r.rowId) });
			} else if (op.op === "rows.delete") remove(op.rowIds);
			else if (op.op === "rows.move") {
				const taken = op.rowIds.flatMap((id) => take(id) ?? []);
				for (const { row, after, before } of taken) {
					put(row, op.place);
					undo.unshift({ kind: "to", rowId: row.id, after, before });
				}
				if (op.set) for (const id of op.rowIds) setCells(id, op.set);
			} else if (op.op === "range.clear")
				for (const id of this.#ranged(connection!, op.range)) setCells(id, Object.fromEntries(op.range.columnIds.map((c) => [c, null])));
			else if (op.op === "range.delete_rows") remove(this.#ranged(connection!, op.range));
			else if (op.op === "column.add") {
				undo.unshift({ kind: "schema", schema: this.schema });
				this.schema = { ...this.schema, revision: this.schema.revision + 1, columns: [...this.schema.columns, op.column] };
				schemaChanged = true;
			} else throw new Error(`The fake does not know ${op.op}`);
		}
		for (const c of this.connections) this.#spread(c, c === connection, { out, come, touched, removed, schemaChanged, before });
		return { rows: new Set([...touched, ...out, ...come.map((x) => x.id)]).size, undo, refused };
	}
	#spread(
		c: Connection,
		own: boolean,
		change: {
			out: string[];
			come: Come[];
			touched: Set<string>;
			removed: Map<string, Row>;
			schemaChanged: boolean;
			before: Map<Query, { order: string[]; waiting: Set<string> }>;
		},
	): void {
		if (change.schemaChanged) this.#tell(c, { t: "table.schema", schema: this.schema });
		for (const query of c.queries.values()) {
			if (own && (change.out.length > 0 || change.come.length > 0)) {
				const from = query.revision;
				const sent = query.windows.map((w) => new Set(this.#list(query, w.groupKey).filter((_, i) => inWindow(w, i))));
				const spliced = this.#splice(query, change.out, change.come);
				// The fake does not check the filter of what was placed.
				const fresh = this.#fresh(query.input).order;
				for (const { id } of change.come) if (!fresh.includes(id)) query.displaced.add(id);
				const single = spliced.flatMap((x) => [
					...Array.from({ length: x.removed }, () => ({ ...x, removed: 1, inserted: 0 })),
					...Array.from({ length: x.inserted }, (_, i) => ({ ...x, index: x.index + i, removed: 0, inserted: 1 })),
				]);
				if (spliced.length > 0 && this.style === "whole") this.#revision(c, query, from, { windows: query.windows }, this.#windows(query));
				else if (spliced.length > 0) {
					const known = (w: WindowBounds, _i: number, id: string) =>
						sent[query.windows.indexOf(w)]!.has(id) && !change.come.some((x) => x.id === id);
					this.#revision(c, query, from, { spliced: this.style === "rows" ? single : spliced }, this.#windows(query, known));
				}
			} else {
				for (const { id } of change.come) query.touched.add(id);
				for (const [id, row] of change.removed) if (query.order.includes(id)) query.deleted.set(id, row);
			}
			const patches: WireRowPatch[] = [];
			const visible = (id: string) => query.windows.some((w) => inWindow(w, this.#list(query, w.groupKey).indexOf(id)));
			const before = this.#waiting(query).count;
			for (const id of change.touched) {
				if (own) {
					const fresh = this.#fresh(query.input).order;
					const rank = (order: string[]) => order.filter((o) => o === id || (!query.touched.has(o) && !query.displaced.has(o))).indexOf(id);
					const last = change.before.get(query)!;
					// A row that others moved goes on waiting, unless this change gave it another place.
					const waits = (query.held || id === query.pin) && last.waiting.has(id) && rank(last.order) === rank(fresh);
					if (!waits && query.order.includes(id) && rank(fresh) !== rank(query.order)) query.displaced.add(id);
				} else query.touched.add(id);
				if (visible(id))
					patches.push({
						id,
						cells: Object.fromEntries(this.schema.columns.map((col) => [col.id, this.cell(id, col.id) ?? null])),
						moved: query.displaced.has(id),
					});
			}
			if (!own) for (const id of change.removed.keys()) if (visible(id)) patches.push({ id, deleted: true });
			if (patches.length > 0) this.#tell(c, { t: "table.patch", q: query.q, revision: query.revision, rows: patches });
			if (own && !query.held && [...change.touched].some((id) => query.displaced.has(id) && id !== query.pin))
				this.#renew(c, query, { from: query.revision });
			else if (!own) {
				const waiting = this.#waiting(query);
				if (waiting.count !== before || waiting.count > 0)
					this.#tell(c, { t: "table.waiting", q: query.q, revision: query.revision, waiting });
			}
		}
		for (const id of c.openRows)
			if (change.touched.has(id) || change.out.includes(id) || change.come.some((x) => x.id === id)) this.#tellRow(c, id);
		this.#tellAnchors(c, [...c.anchors.keys()]);
	}
	#tellRow(c: Connection, rowId: string): void {
		const row = this.rows.find((r) => r.id === rowId);
		this.#tell(c, { t: "table.row", rowId, row: row ? { id: rowId, cells: structuredClone(row.cells) } : null });
	}
	#tellAnchors(c: Connection, addresses: string[]): void {
		const places: Record<string, AnchorResolution> = {};
		for (const address of addresses) {
			const place = placeOfAddress(address)!;
			const index = place.kind === "column" ? -1 : this.ids().indexOf(place.rowId);
			const answer: AnchorResolution =
				index < 0
					? { state: "detached" }
					: { state: "attached", order: index, address: addressOfPlace(place), label: "from server", excerpt: "" };
			if (c.anchors.get(address) === JSON.stringify(answer)) continue;
			c.anchors.set(address, JSON.stringify(answer));
			places[address] = answer;
		}
		if (Object.keys(places).length > 0) this.#tell(c, { t: "table.anchors", places });
	}
	/** Keeps the present state as an old version. */
	recordVersion(versionId: string): void {
		this.versions.set(versionId, new FakeTable(structuredClone(this.schema), structuredClone(this.rows)));
	}
	/** A change of the owner that did not come over the live connection. The same id never applies twice. */
	applyOnce(changeId: string, ops: TableOp[]): void {
		if (this.done.has(changeId)) return;
		const { rows, undo } = this.#perform(ops);
		this.done.set(changeId, { answer: { ok: true, rows }, undo });
	}
	takeBack(changeId: string): void {
		this.#perform(this.done.get(changeId)?.undo ?? []);
	}
	/** An edit by somebody else. Nothing happens when it would be refused. */
	others(ops: RowOp[]): void {
		if (this.#refusals(ops).length === 0) this.#perform(ops);
	}
	/** All or nothing: rows that are gone, ids that were used, and cells that cannot be read refuse the whole edit. */
	#refusals(ops: TableOp[]): RowRefusal[] {
		const live = new Set(this.ids());
		const refused: RowRefusal[] = [];
		const need = (rowIds: string[], op: number) => {
			for (const rowId of new Set(rowIds)) {
				if (live.has(rowId)) continue;
				const [code, message] = this.#known.has(rowId) ? (["deleted", "This row was deleted"] as const) : (["address_not_found", "This row does not exist"] as const);
				refused.push({ rowId, op, code, message });
			}
		};
		for (const row of live) this.#known.add(row);
		for (const [i, op] of ops.entries()) {
			if (op.op === "cells.set" || op.op === "rows.insert") {
				for (const { rowId, cells } of op.rows) if (Object.values(cells).includes("BAD")) refused.push({ rowId, op: i, code: "invalid_operation", message: "A bad value", reason: "invalid" });
			}
			if (op.op === "cells.set") need(op.rows.map((row) => row.rowId), i);
			else if (op.op === "rows.move") need(op.rowIds, i);
			else if (op.op === "rows.delete") {
				need(op.rowIds, i);
				for (const rowId of op.rowIds) live.delete(rowId);
			} else if (op.op === "rows.insert") {
				for (const { rowId } of op.rows) {
					if (this.#known.has(rowId)) refused.push({ rowId, op: i, code: "invalid_operation", message: "A row with this id exists already, or did once" });
					live.add(rowId);
				}
			}
		}
		if (refused.length === 0) for (const rowId of live) this.#known.add(rowId);
		return refused;
	}
	/** What a hibernation does: the orders are gone. */
	forgetQueries(): void {
		for (const c of this.connections) {
			c.queries.clear();
			c.old.clear();
		}
	}

	// ---------------------------------------------------------------- pages of rows

	pageText = (rowId: string) => this.pages.get(rowId)?.getText("body").toString();
	#storePage(rowId: string, update: Uint8Array, source?: Connection, changeId?: string): void {
		let doc = this.pages.get(rowId);
		if (!doc) this.pages.set(rowId, (doc = new Y.Doc()));
		Y.applyUpdate(doc, update);
		for (const c of this.connections) {
			if (c === source) continue;
			for (const [page, open] of c.pages)
				if (open.rowId === rowId && open.clientId !== undefined)
					c.sendFrame({ kind: FRAME_ROW_UPDATE, n: 0, page, payload: update, ...(changeId && { changeId }) });
		}
	}
	/** An agent writes at the end of a page. */
	writePage(rowId: string, text: string, changeId: string): void {
		const doc = new Y.Doc();
		Y.applyUpdate(doc, Y.encodeStateAsUpdate(this.pages.get(rowId) ?? new Y.Doc()));
		const before = Y.encodeStateVector(doc);
		doc.getText("body").insert(doc.getText("body").length, text);
		this.#storePage(rowId, Y.encodeStateAsUpdate(doc, before), undefined, changeId);
	}
	receiveFrame(c: Connection, frame: Frame): void {
		const open = c.pages.get(frame.page!);
		if (frame.kind === FRAME_ROW_UPDATE) {
			this.pageFrames.push({ rowId: open?.rowId ?? "", n: frame.n });
			let error: DocumentError | undefined;
			if (!open || !this.ids().includes(open.rowId)) error = new DocumentError("not_found", "The row does not exist any more");
			else if (this.refuse === "page") {
				this.refuse = undefined;
				error = new DocumentError("too_large", "Refused on purpose");
			}
			if (error) return c.send({ t: "nack", n: frame.n, ...toWireError(error) });
			this.#storePage(open!.rowId, frame.payload.slice(), c);
			return c.send({ t: "ack", n: frame.n });
		}
		if (!open) return;
		for (const other of this.connections)
			for (const [page, { rowId, clientId }] of other.pages)
				if (other !== c && rowId === open.rowId && clientId !== undefined)
					other.sendFrame({ kind: FRAME_ROW_AWARENESS, n: 0, page, payload: frame.payload.slice() });
	}
	/** The connection or the page of a client ended. */
	leftPage(c: Connection, number: number): void {
		const left = c.pages.get(number);
		c.pages.delete(number);
		if (left?.clientId === undefined) return;
		for (const other of this.connections)
			for (const [page, { rowId, clientId }] of other.pages)
				if (other !== c && rowId === left.rowId && clientId !== undefined) other.send({ t: "row.gone", page, clientId: left.clientId });
	}
	#openPage(c: Connection, m: Extract<ClientMessage, { t: "row.open" }>): void {
		if (!this.ids().includes(m.rowId)) throw new DocumentError("not_found", "The row does not exist any more");
		if (c.pages.has(m.page) || c.pages.size >= ROW_PAGES_PER_CONNECTION) throw new Error("the client opened a page it must not open");
		c.pages.set(m.page, { rowId: m.rowId, ...(m.clientId !== undefined && { clientId: m.clientId }) });
		this.mostPages = Math.max(this.mostPages, c.pages.size);
		c.send({ t: "row.opened", page: m.page });
		if (m.vector === undefined) return;
		const payload = Y.encodeStateAsUpdate(this.pages.get(m.rowId) ?? new Y.Doc(), fromBase64(m.vector));
		c.sendFrame({ kind: FRAME_ROW_UPDATE, n: 0, page: m.page, payload });
	}

	// ---------------------------------------------------------------- messages

	receive(c: Connection, message: ClientMessage): void {
		this.received.push(message);
		try {
			if (this.refuse === message.t) {
				this.refuse = undefined;
				// As the real one: the query in its place before is not what the client wants any more.
				if (message.t === "table.subscribe") c.queries.delete(message.q);
				if (message.t === "table.version_subscribe") c.old.delete(message.q);
				throw new DocumentError("too_large", "Refused on purpose");
			}
			if (message.t === "row.open") return this.#openPage(c, message);
			if (message.t === "row.close") return this.leftPage(c, message.page);
			if (message.t.startsWith("table.")) this.#receive(c, message as TableClientMessage);
		} catch (error) {
			if (!("n" in message)) throw error;
			c.send({ t: "nack", n: message.n, ...toWireError(error as DocumentError) });
		}
	}
	#receive(c: Connection, m: TableClientMessage): void {
		const ack = (n: number, result: unknown) => c.send({ t: "ack", n, result });
		if (m.t === "table.subscribe") {
			const query: Query = {
				q: m.q,
				input: m.query,
				revision: "",
				order: [],
				groupOf: new Map(),
				groups: undefined,
				windows: m.windows,
				held: m.held ?? false,
				pin: m.pin ?? null,
				touched: new Set(),
				deleted: new Map(),
				displaced: new Set(),
			};
			c.queries.set(m.q, query);
			return this.#renew(c, query, { ...(m.from !== undefined && { from: m.from }), ...(m.keep && { keep: m.keep }), windows: m.windows });
		}
		if (m.t === "table.version_schema" || m.t === "table.version_page" || m.t === "table.version_subscribe") {
			const table = this.versions.get(m.versionId);
			if (!table) throw new DocumentError("not_found", "This version does not exist any more");
			if (m.t === "table.version_schema") return ack(m.n, table.schema);
			if (m.t === "table.version_page") {
				const page = table.pages.get(m.rowId);
				return ack(m.n, page ? toBase64(Y.encodeStateAsUpdate(page)) : null);
			}
			const { versionId: _versionId, ...subscription } = m;
			const connection: Connection = { ...c, queries: new Map(), openRows: new Set(), anchors: new Map(), old: new Map() };
			c.old.set(m.q, { table, connection });
			return table.#receive(connection, { ...subscription, t: "table.subscribe" });
		}
		const old = "q" in m ? c.old.get(m.q) : m.t === "table.read" ? c.old.get(m.range.queryId) : undefined;
		if (old) {
			if (m.t === "table.unsubscribe") c.old.delete(m.q);
			return old.table.#receive(old.connection, m);
		}
		if (m.t === "table.open_rows") {
			const fresh = m.rowIds.filter((id) => !c.openRows.has(id));
			c.openRows = new Set(m.rowIds);
			for (const id of fresh) this.#tellRow(c, id);
			return;
		}
		if (m.t === "table.anchors") return this.#tellAnchors(c, m.addresses);
		if (m.t === "table.edit" || m.t === "table.reverse") {
			let done = this.done.get(m.changeId);
			if (!done) {
				if (m.t === "table.edit") {
					const refused = this.#refusals(m.ops);
					const [first] = refused;
					if (first) {
						done = { answer: { ok: false, error: first.code, message: first.message, refused }, undo: [] };
					} else {
						const { rows, undo } = this.#perform(m.ops, c);
						done = { answer: { ok: true, rows }, undo };
					}
				} else {
					const { rows, undo, refused } = this.#perform(this.done.get(m.target)?.undo ?? [], c);
					done = { answer: { changeId: m.changeId, undone: rows, refused }, undo };
				}
				this.done.set(m.changeId, done);
			}
			return ack(m.n, done.answer);
		}
		if (m.t === "table.preview")
			return ack(m.n, { converted: 1, lost: 0, empty: 0, samples: [], newOptions: [], token: `token ${m.columnId}` });
		if (m.t === "table.inspect_export") return ack(m.n, { rows: this.rows.length, formulaCells: 0 });
		if (m.t === "table.read") {
			return ack(
				m.n,
				this.#ranged(c, m.range).map((rowId) => ({ rowId, values: m.range.columnIds.map((id) => this.cell(rowId, id) ?? null) })),
			);
		}
		const query = c.queries.get(m.q);
		if (!query) return this.#tell(c, { t: "table.lost", q: m.q });
		switch (m.t) {
			case "table.unsubscribe":
				c.queries.delete(m.q);
				return;
			case "table.window": {
				if (m.revision !== query.revision) return;
				const old = query.windows;
				query.windows = m.windows;
				const windows = this.#windows(query, (w, i) => old.some((o) => o.groupKey === w.groupKey && inWindow(o, i)));
				if (windows.length > 0) this.#tell(c, { t: "table.rows", q: m.q, revision: query.revision, windows });
				return;
			}
			case "table.apply":
				return this.#renew(c, query, { from: query.revision, ...(m.keep && { keep: m.keep }), windows: m.windows });
			case "table.hold":
				query.held = m.held;
				if (!m.held && [...query.displaced].some((id) => id !== query.pin)) this.#renew(c, query, { from: query.revision });
				return;
			case "table.pin": {
				const left = query.pin;
				query.pin = m.rowId;
				if (left && left !== m.rowId && !query.held && query.displaced.has(left)) this.#renew(c, query, { from: query.revision });
				return;
			}
			case "table.index": {
				const list = query.order.indexOf(m.rowId);
				const key = query.groupOf.get(m.rowId);
				const answer: RowPosition | null =
					list < 0 ? null : { rowId: m.rowId, index: list - this.#start(query, key), ...(key !== undefined && { groupKey: key }) };
				return ack(m.n, answer);
			}
		}
	}
}

export interface FakeClient {
	client: ReturnType<typeof createDocumentsClient>;
	setOnline(online: boolean): void;
	/** Holds back what the client sends, what the server sends, or both. */
	pause(direction?: "up" | "down"): void;
	resume(): void;
	/** Lets the next message from the server through although it is paused. False when there is none. */
	step(): boolean;
	/** The most subscriptions a query had without an answer at a time. */
	mostUnanswered(): number;
}

/** A client of the fake server with a pretended network. */
export function connectTo(table: FakeTable, options: { local?: LocalStore; type?: string } = {}): FakeClient {
	const summary: DocumentSummary = {
		id: "doc_table",
		type: options.type ?? "table",
		title: "Table",
		createdAt: 1,
		updatedAt: 1,
		openThreads: 0,
	};
	let online = true;
	const queues = { up: [] as (() => void)[], down: [] as (() => void)[] };
	const paused = { up: false, down: false };
	const drops = new Set<() => void>();
	const unanswered = new Unanswered();
	const travel = (way: "up" | "down", run: () => void) => {
		queues[way].push(run);
		queueMicrotask(() => {
			if (!paused[way]) queues[way].shift()?.();
		});
	};
	const connect = (_id: string, { onMessage, ...others }: LiveHandlers) => {
		const handlers: LiveHandlers = {
			...others,
			onMessage: (data) => {
				unanswered.got(data);
				onMessage(data);
			},
		};
		let open = online;
		const c: Connection = {
			queries: new Map(),
			openRows: new Set(),
			anchors: new Map(),
			old: new Map(),
			send: (m) => travel("down", () => open && handlers.onMessage(JSON.stringify(m))),
			sendFrame: (frame) => {
				const bytes = encodeFrame(frame);
				travel("down", () => open && handlers.onMessage(bytes));
			},
			pages: new Map(),
			close: (code) => end(code),
		};
		const end = (code: number) => {
			if (!open) return;
			open = false;
			table.connections.delete(c);
			for (const page of [...c.pages.keys()]) table.leftPage(c, page);
			if (c.clientId !== undefined) for (const other of table.connections) other.send({ t: "gone", clientId: c.clientId });
			drops.delete(drop);
			queueMicrotask(() => handlers.onClose(code, "lost"));
		};
		const drop = () => end(1006);
		if (open) {
			drops.add(drop);
			travel("down", () => open && handlers.onOpen());
		} else queueMicrotask(() => handlers.onClose(1006, "offline"));
		return {
			close: () => end(1000),
			send: (data: string | Uint8Array) => {
				unanswered.sent(data);
				travel("up", () => {
					if (!open) return;
					if (typeof data !== "string") {
						const frame = decodeFrame(data);
						if (frame.page !== undefined) return table.receiveFrame(c, frame);
						if (frame.kind === FRAME_AWARENESS) {
							for (const other of table.connections) if (other !== c) other.sendFrame({ ...frame, payload: frame.payload.slice() });
							return;
						}
						return frame.kind === FRAME_UPDATE ? c.send({ t: "ack", n: frame.n }) : undefined;
					}
					const message = JSON.parse(data) as ClientMessage;
					if (message.t === "command") {
						table.received.push(message);
						return c.send({ t: "ack", n: message.n });
					}
					if (message.t !== "hello") return table.receive(c, message);
					c.send({
						t: "hello",
						wire: WIRE_VERSION,
						vector: "",
						summary,
						threads: [],
						changes: [],
						batches: [],
						agents: [],
						...(table.features && { features: table.features }),
					});
					if (table.features) c.send({ t: "table.schema", schema: table.schema });
					c.clientId = message.clientId;
					for (const other of table.connections) other.send({ t: "who" });
					table.connections.add(c);
					travel(
						"down",
						() => open && handlers.onMessage(encodeFrame({ kind: FRAME_UPDATE, n: 0, payload: Y.encodeStateAsUpdate(new Y.Doc()) })),
					);
				});
			},
		};
	};
	const remote = { connect, ...table.csv.remote(() => online) } as unknown as DocumentsRemote;
	return {
		client: createDocumentsClient({ remote, local: options.local ?? createMemoryLocalStore(), reconnectMs: () => 5 }),
		setOnline(next) {
			online = next;
			if (!next) for (const drop of [...drops]) drop();
		},
		pause(direction) {
			if (direction !== "down") paused.up = true;
			if (direction !== "up") paused.down = true;
		},
		resume() {
			paused.up = paused.down = false;
			for (const way of ["down", "up"] as const) for (const _ of [...queues[way]]) queueMicrotask(() => queues[way].shift()?.());
		},
		step() {
			const run = queues.down.shift();
			run?.();
			return run !== undefined;
		},
		mostUnanswered: () => unanswered.most,
	};
}
