/** One open query of one client: the order it shows, the order that is right now, and the messages that lead from one to the other. */
import { DocumentError } from "@pika/documents";
import {
	type CellRange,
	type CellValue,
	type ColumnId,
	type GroupHeader,
	type KeptRows,
	type PinnedPosition,
	type QueryState,
	type RevisionChange,
	type RowId,
	type RowPosition,
	type Summaries,
	staleRevision,
	TABLE_LIMITS,
	type TableQueryInput,
	type TableServerMessage,
	type WindowBounds,
	type WireKeep,
	type WireRow,
	type WireRowPatch,
	type WireWindow,
} from "@pika/documents/table";
import type { Touched } from "./change.ts";
import { type Compiled, compile, dayIn, summaryValue } from "./compile.ts";
import {
	digestOf, displaced, fullOrder, type Group, keysOf, type Order, PATCH_LIMIT, patchOrder, Placer, placeAt, placeOf, type Splice, spanOf, splicesBetween, TooManyGroups,
} from "./order.ts";
import type { SqlParam } from "./sql.ts";
import type { Store } from "./store.ts";

/** An own edit with more splices than this makes a revision without them. */
const SPLICES = 200;
/** Rows of all windows of a query together. */
const ALL_WINDOW_ROWS = 10_000;

export type ServerMessage<T extends TableServerMessage["t"]> = Extract<TableServerMessage, { t: T }>;
export type QueryMessage = ServerMessage<"table.revision" | "table.rows" | "table.patch" | "table.waiting" | "table.lost">;
export interface QueryRequest {
	query: TableQueryInput;
	windows: WindowBounds[];
	/** The revision the client still shows. */
	from?: string;
	keep?: WireKeep[];
	pin?: RowId;
	held?: boolean;
}
export interface LiveContext {
	readonly store: Store;
	now(): number;
	nextRevision(): string;
	closed(query: LiveQuery): void;
	/** Runs what reads the database: at once, or on the state of an old version. */
	read<T>(run: () => T): T;
	/** Absent on an old version, which never changes. */
	past?: {
		/** The revision was made here since the server woke: only the line broke. */
		made(revision: string): boolean;
		/** The last change of the table. */
		last(): number;
		/**
		 * Runs `run` on the state after the change `seq`, as far as these SQL columns and the rows go, with the rows that differ from now.
		 * Undefined when that state cannot be had, or not cheaply.
		 */
		at<T>(seq: number, columns: ReadonlySet<number>, run: (changed: Set<number>) => T): T | undefined;
	};
}

export class LiveQuery {
	readonly q: string;
	/** Changes this query has not looked at yet. The engine adds them. */
	readonly pending: Touched[] = [];
	readonly #context: LiveContext;
	#input: TableQueryInput;
	#compiled!: Compiled;
	#revision = "";
	#shown!: Order;
	#present!: Order;
	/** Of an order that was computed again: its first rows can have another text now. */
	#titles: { order: Order; byKey: Map<string, CellValue> } | undefined;
	/** Rows that can be at different places in the two orders. */
	#different = new Set<number>();
	/** Those of them that an own edit put there: they do not wait. */
	#own = new Set<number>();
	#windows: WindowBounds[] = [];
	#pin: number | null = null;
	#pinned: RowId | null = null;
	#held = false;
	#summaries: { all: Summaries; byGroup: Map<string, Summaries> } | undefined;
	#sentWaiting = "";
	/** Rows in the windows that the client believes to be moved or deleted. */
	#sentMoved = new Set<number>();
	#sentDeleted = new Set<number>();
	/** Splices of the last revisions, for messages that crossed them. */
	#history: { from: string; splices: Splice[] | undefined }[] = [];
	#closed = false;

	constructor(q: string, input: TableQueryInput, context: LiveContext) {
		this.q = q;
		this.#input = input;
		this.#context = context;
	}
	get revision(): string {
		return this.#revision;
	}
	get #store(): Store {
		return this.#context.store;
	}

	// ------------------------------------------------------------------ opening

	/** For a new query, and for `table.subscribe` with another query in its place. */
	open(request: QueryRequest): ServerMessage<"table.revision"> {
		return this.#context.read(() => {
			const windows = checkedWindows(request.windows);
			const [before, known] = [this.#shown as Order | undefined, request.from === this.#revision];
			this.#input = request.query;
			this.pending.length = 0;
			this.#compile();
			this.#present = this.#order();
			this.#held = request.held ?? false;
			this.#setPin(request.pin ?? null);
			this.#history = [];
			const change = request.from === undefined ? undefined : { from: request.from, ...(request.keep && { keep: request.keep }) };
			this.#windows = windows;
			this.#own.clear();
			const old = this.#held && request.from !== undefined ? this.#orderOf(request.from) : undefined;
			this.#different = old?.changed ?? new Set();
			this.#titles = old && { order: old.order, byKey: old.titles };
			const message = this.#renew(old?.order ?? this.#present, change && { ...change, before: old?.order ?? (known ? before : undefined) }, old?.seq);
			// The revision has the digest of its order, so this holds also when it was made before an eviction.
			if (message.change && partsOf(message.change.from).digest === partsOf(this.#revision).digest) message.change.same = true;
			return message;
		});
	}
	/**
	 * The order of a revision from before the server slept, computed on the state of then. Only one with the digest of the revision counts: it
	 * has the same rows at the same places. Undefined when there is none, or when it is the present one.
	 */
	#orderOf(revision: string): { order: Order; changed: Set<number>; titles: Map<string, CellValue>; seq: number } | undefined {
		const { digest, seq } = partsOf(revision);
		if (seq === undefined || this.#context.past?.made(revision) || digest === digestOf(this.#present)) return undefined;
		return this.#context.past?.at(seq, this.#compiled.deps, (changed) => {
			try {
				const order = changed.size > PATCH_LIMIT ? fullOrder(this.#store, this.#compiled) : patchOrder(this.#store, this.#compiled, this.#present, changed);
				return digestOf(order) === digest ? { order, changed, titles: this.#titlesOf(order), seq } : undefined;
			} catch (error) {
				if (error instanceof TooManyGroups) return undefined;
				throw error;
			}
		});
	}
	close(): void {
		this.#closed = true;
		this.#context.closed(this);
	}
	#compile(): void {
		this.#compiled = compile(this.#store, this.#input, { now: this.#context.now() });
		this.#store.ensureDerived(this.#compiled.needs);
		this.#summaries = undefined;
	}
	#withoutGroup(): void {
		this.#compiled = compile(this.#store, this.#input, { now: this.#context.now(), withoutGroup: true });
		this.#store.ensureDerived(this.#compiled.needs);
		this.#summaries = undefined;
	}
	#order(): Order {
		try {
			return fullOrder(this.#store, this.#compiled);
		} catch (error) {
			if (!(error instanceof TooManyGroups)) throw error;
			this.#withoutGroup();
			return fullOrder(this.#store, this.#compiled);
		}
	}
	#setPin(rowId: RowId | null): void {
		this.#pinned = rowId;
		this.#pin = rowId === null ? null : (this.#store.find([rowId]).get(rowId)?.id ?? null);
	}

	// ------------------------------------------------------------------ after changes

	/** Brings the present order up to date. False: the query itself is another one now, or "lost" when its view is gone. */
	#sync(): "same" | "other" | "lost" {
		const pending = this.pending.splice(0);
		const { today, timeZone, signature, authors } = this.#compiled;
		// Who moves or deletes a row decides anew about its place; `own` puts its rows back into the list.
		for (const change of pending) for (const id of change.order) this.#own.delete(id);
		const renamed = authors && pending.some((change) => change.authors);
		const nextDay = today !== undefined && dayIn(this.#context.now(), timeZone) !== today;
		const summaries = this.#summaries;
		if (nextDay || renamed || pending.some((change) => change.schema)) {
			try {
				this.#compile();
			} catch (error) {
				if (error instanceof DocumentError && (error.code === "not_found" || error.code === "unsupported_type")) return "lost";
				throw error;
			}
			const { signature: next } = this.#compiled;
			if (next !== signature && pending.some((change) => change.schema)) {
				this.#present = this.#order();
				return "other";
			}
			if (nextDay || renamed) {
				// The signature may not show another name. Rows move as after an edit.
				this.#present = this.#order();
				if (this.#present.grouped !== this.#shown.grouped) return "other";
				for (const { ids } of [this.#shown, this.#present]) for (const id of ids) this.#different.add(id);
				this.#compare();
				return "same";
			}
			this.#summaries = summaries;
		}
		const { deps, summaryDeps } = this.#compiled;
		const touches = (change: Touched, columns: ReadonlySet<number>) => [...change.columns].some((n) => columns.has(n));
		const rows = new Set<number>();
		for (const change of pending) {
			const relevant = touches(change, deps);
			if (relevant || change.order.size > 0 || touches(change, summaryDeps)) this.#summaries = undefined;
			for (const id of relevant ? change.rows : change.order) rows.add(id);
		}
		if (rows.size > 0) {
			try {
				this.#present = rows.size > PATCH_LIMIT ? this.#order() : patchOrder(this.#store, this.#compiled, this.#present, rows);
			} catch (error) {
				if (!(error instanceof TooManyGroups)) throw error;
				this.#withoutGroup();
				this.#present = this.#order();
			}
			if (this.#present.grouped !== this.#shown.grouped) return "other";
			for (const id of rows) this.#different.add(id);
			this.#compare();
		}
		return "same";
	}
	#compare(): void {
		this.#different = displaced(this.#shown, this.#present, this.#different);
		for (const id of this.#own) if (!this.#different.has(id)) this.#own.delete(id);
	}

	/** After changes of others: new values at once, new places only as a number that waits. */
	others(): QueryMessage[] {
		if (this.#closed || (this.pending.length === 0 && this.#compiled.today === undefined)) return [];
		const changes = [...this.pending];
		const state = this.#sync();
		if (state === "lost") return this.#lost();
		if (state === "other") return [this.#replace()];
		return this.#news(changes);
	}
	/** After an edit or a reversal by this client. At most one revision. */
	own(change: Touched): QueryMessage[] {
		if (this.#closed) return [];
		const changes = [...this.pending];
		// Others are told apart by what waited before, so their changes must have come through `others` first.
		const waited = new Set([...this.#different].filter((id) => !this.#own.has(id)));
		const before = this.#present;
		const state = this.#sync();
		if (state === "lost") return this.#lost();
		if (state === "other") return [this.#replace()];
		const shown = this.#shown;
		const { next, placed, all, waits } = this.#placeOwn(change, waited, before);
		if (!next) return this.#news(changes);
		if (all) return [this.#renew(next, { from: this.#revision, before: shown })];
		const splices = splicesBetween(shown, next, placed);
		for (const id of placed) this.#different.add(id);
		this.#shown = next;
		this.#compare();
		for (const id of placed) if (this.#different.has(id) && !waits?.has(id)) this.#own.add(id);
		if (splices.length === 0) return this.#news(changes);
		if (splices.length > SPLICES) return [this.#renew(next, { from: this.#revision, before: shown })];
		return [this.#spliced(shown, splices, placed), ...this.#news(changes)];
	}
	#lost(): QueryMessage[] {
		this.close();
		return [{ t: "table.lost", q: this.q }];
	}
	#replace(): ServerMessage<"table.revision"> {
		return this.#renew(this.#withKept(), { from: this.#revision, before: this.#shown });
	}

	/** Which rows an own change puts where, over the rows that are shown. `waited` and `before`: the rows of others and the present order without it. */
	#placeOwn(change: Touched, waited: ReadonlySet<number>, before: Order): { next?: Order; placed: Set<number>; all?: true; waits?: Set<number> } {
		const store = this.#store;
		const asked = new Set(change.asked.flatMap(({ ids }) => ids));
		const cellsOnly = (id: number) => !change.order.has(id);
		const stays = (id: number) => cellsOnly(id) && (this.#held || id === this.#pin);
		const moving = new Set<number>(asked);
		const staying: number[] = [];
		for (const id of change.rows) {
			if (!this.#different.has(id)) continue;
			if (stays(id)) staying.push(id);
			else moving.add(id);
		}
		// A row that others moved goes on waiting, unless this change gave it another place.
		const mine = staying.some((id) => waited.has(id)) ? displaced(before, this.#present, change.rows) : undefined;
		for (const id of staying) if (!waited.has(id) || mine?.has(id)) this.#own.add(id);
		if (moving.size === 0) return { placed: moving };
		const rows = new Map(chunked([...moving], (part) => keysOf(store, this.#compiled, part)).map((row) => [row.id, row]));
		const live = new Set(chunked([...moving], (part) => store.db.all<{ id: number }>("SELECT id FROM tbl_rows WHERE gone IS NULL AND id IN (SELECT value FROM json_each(?))", JSON.stringify(part))).map((row) => row.id));
		const placer = new Placer(this.#shown, moving, this.#compiled);
		const rest = new Set<number>([...moving].filter((id) => rows.get(id)?.matches));
		/** Next to a row that waits, they wait for the same. */
		const waits = new Set<number>();
		const shownAt = (id: number) => this.#shown.ids.indexOf(id);
		for (const { ids, place } of change.asked) {
			let previous: number | undefined;
			const neighbours = place === "start" ? [] : [place.after, place.before].filter((anchor) => anchor !== null);
			const nextToWaiting = neighbours.some((anchor) => this.#different.has(anchor) && placer.groupKeyOf(anchor) !== undefined);
			for (const id of ids) {
				const row = rows.get(id);
				if (!row || !live.has(id)) continue;
				// Moved in another query, and not a row of this one.
				if (!row.matches && !change.inserted.has(id) && shownAt(id) < 0) continue;
				const asInTable = this.#compiled.keys.length === 0 && row.matches;
				if (asInTable && nextToWaiting && !this.#held && id !== this.#pin) waits.add(id);
				const same = (anchor: number | null): anchor is number => anchor !== null && placer.groupKeyOf(anchor) === row.group.key;
				if (previous !== undefined && same(previous)) placer.behind(previous, id);
				else if (place === "start") placer.atStart(row.group, id);
				else {
					const { after, before } = place;
					const shown = (anchor: number | null) => anchor === null || placer.groupKeyOf(anchor) !== undefined;
					if (same(after)) placer.behind(after, id);
					// The table puts it behind `after`, which has another group now: `before` can be somewhere else.
					else if (same(before) && !(asInTable && after !== null)) placer.before(before, id);
					// It has no neighbours: the end of its group. Or somebody gave it or them another group since: where it is in the table.
					else if (neighbours.length === 0 || (!row.matches && shown(after) && shown(before))) placer.atEnd(row.group, id);
					// This query does not show the place.
					else continue;
				}
				previous = id;
				rest.delete(id);
			}
		}
		if (rest.size > PATCH_LIMIT) return { next: this.#withKept(), placed: moving, all: true };
		this.#placeByPresent(placer, rest, rows);
		return { next: placer.build(), placed: moving, waits };
	}
	/** Behind the nearest row before it in the present order that is shown at its right place. */
	#placeByPresent(placer: Placer, ids: ReadonlySet<number>, rows: ReadonlyMap<number, { group: Group }>): void {
		const { present, different } = { present: this.#present, different: this.#different };
		const places = [...ids].map((id) => ({ id, whole: present.ids.indexOf(id) })).filter(({ whole }) => whole >= 0).sort((a, b) => a.whole - b.whole);
		const done = new Set<number>();
		for (const { id, whole } of places) {
			const { group, index } = placeAt(present, whole);
			let anchor: number | undefined;
			for (let i = 1; i <= index && anchor === undefined; i++) {
				const other = present.ids[whole - i]!;
				if (done.has(other) || (!different.has(other) && !ids.has(other))) anchor = other;
			}
			if (anchor !== undefined && placer.groupKeyOf(anchor) === group.key) placer.behind(anchor, id);
			else placer.atStart(rows.get(id)?.group ?? group, id);
			done.add(id);
		}
	}

	/** The present order, but rows that own edits displaced stay behind their former predecessor while they are pinned or held. */
	#withKept(): Order {
		// All other rows are at their places afterwards.
		this.#different = new Set(this.#own);
		const { ids } = this.#shown;
		const present = this.#present;
		if (present.grouped !== this.#shown.grouped) return present;
		const kept = [...this.#own].filter((id) => this.#held || id === this.#pin).map((id) => ({ id, whole: ids.indexOf(id) })).filter(({ whole }) => whole >= 0);
		if (kept.length === 0) return present;
		const live = new Set(this.#store.db.all<{ id: number }>("SELECT id FROM tbl_rows WHERE gone IS NULL AND id IN (SELECT value FROM json_each(?))", JSON.stringify(kept.map(({ id }) => id))).map((row) => row.id));
		const staying = kept.filter(({ id }) => live.has(id)).sort((a, b) => a.whole - b.whole);
		const moving = new Set(staying.map(({ id }) => id));
		const placer = new Placer(present, moving, this.#compiled);
		const there = new Set(placer.rest);
		for (const { id, whole } of staying) {
			const { group, index } = placeAt(this.#shown, whole);
			let anchor: number | undefined;
			for (let i = 1; i <= index && anchor === undefined; i++) {
				const other = ids[whole - i]!;
				if (there.has(other) && placer.groupKeyOf(other) === group.key) anchor = other;
			}
			if (anchor === undefined) placer.atStart(group, id);
			else placer.behind(anchor, id);
			there.add(id);
		}
		return placer.build();
	}

	// ------------------------------------------------------------------ what the client asks

	/** The rows of the windows that are new. Nothing when the client did not know the present revision yet: it will ask again. */
	setWindows(revision: string, windows: WindowBounds[]): QueryMessage[] {
		if (this.#closed) return [{ t: "table.lost", q: this.q }];
		const wanted = checkedWindows(windows);
		if (revision !== this.#revision) return [];
		// The deletion of a column is not told yet, and its cells are gone for good.
		if (this.pending.some((change) => change.schema) && this.#store.droppedAmong(this.#compiled.columns.map(({ n }) => n)).length > 0) return this.#lost();
		const known = new Set(this.#idsIn(this.#windows, true));
		this.#windows = wanted;
		const missing = this.#context.read(() => this.#rowsOf(wanted, (id, scope) => !known.has(`${scope}:${id}`)));
		this.#forget();
		return missing.length > 0 ? [{ t: "table.rows", q: this.q, revision, windows: missing }] : [];
	}
	/** Applies all that waits. */
	apply(request: { revision: string; windows: WindowBounds[]; keep?: WireKeep[]; pin?: RowId }): QueryMessage[] {
		return this.#context.read(() => this.#apply(request));
	}
	#apply(request: { revision: string; windows: WindowBounds[]; keep?: WireKeep[]; pin?: RowId }): QueryMessage[] {
		if (this.#closed) return [{ t: "table.lost", q: this.q }];
		const windows = this.#forward(request.revision, checkedWindows(request.windows));
		const state = this.#sync();
		if (state === "lost") return this.#lost();
		if (windows) this.#windows = windows;
		if (request.pin !== undefined) this.#setPin(request.pin);
		return [this.#renew(this.#withKept(), { from: this.#revision, before: this.#shown, ...(request.keep && { keep: request.keep }) })];
	}
	hold(held: boolean): QueryMessage[] {
		this.#held = held;
		return held ? [] : this.#context.read(() => this.#release());
	}
	pin(rowId: RowId | null): QueryMessage[] {
		return this.#context.read(() => {
			this.#setPin(rowId);
			return this.#release();
		});
	}
	/** Rows that own edits displaced go to their places, unless they are still pinned or held. The changes of others keep waiting. */
	#release(): QueryMessage[] {
		if (this.#closed) return [{ t: "table.lost", q: this.q }];
		const changes = [...this.pending];
		const state = this.#sync();
		if (state === "lost") return this.#lost();
		if (state === "other") return [this.#replace()];
		const free = new Set([...this.#own].filter((id) => !this.#held && id !== this.#pin));
		if (free.size === 0) return this.#news(changes);
		const before = this.#shown;
		const placer = new Placer(before, free, this.#compiled);
		this.#placeByPresent(placer, free, new Map());
		return [this.#renew(placer.build(), { from: this.#revision, before })];
	}
	indexOf(revision: string, rowId: RowId): RowPosition | null {
		if (revision !== this.#revision) throw staleRevision(this.#revision);
		return this.#context.read(() => {
			const id = this.#store.find([rowId]).get(rowId)?.id;
			return id === undefined ? null : this.#position(this.#shown, id, rowId);
		});
	}
	/** Internal ids of the rows of a range. */
	rowsIn(range: Omit<CellRange, "columnIds">): number[] {
		if (range.revision !== this.#revision) throw staleRevision(this.#revision);
		return [...this.#slice({ ...range }, true)];
	}
	readRange(range: CellRange): { rowId: RowId; values: CellValue[] }[] {
		if (range.to - range.from > TABLE_LIMITS.rowsPerRange) throw new DocumentError("too_large", `At most ${TABLE_LIMITS.rowsPerRange} rows can be read at once`, { limit: TABLE_LIMITS.rowsPerRange });
		return this.#context.read(() => {
			const columns = range.columnIds.map((id) => {
				const placed = this.#store.columnById(id);
				if (!placed) throw new DocumentError("address_not_found", `There is no column ${id}`);
				return placed;
			});
			return this.#store.read(this.rowsIn(range), columns).map(({ row }) => ({ rowId: row.id, values: range.columnIds.map((id) => row.cells[id] ?? null) }));
		});
	}

	// ------------------------------------------------------------------ messages

	#slice({ from, to, groupKey }: WindowBounds, exact = false): Uint32Array {
		const span = spanOf(this.#shown, groupKey);
		if (exact && !(span && Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && from <= to && to <= span.count)) {
			throw new DocumentError("invalid_request", "The range is outside the query");
		}
		if (!span) return new Uint32Array(0);
		return this.#shown.ids.subarray(span.start + Math.min(from, span.count), span.start + Math.min(Math.max(from, to), span.count));
	}
	#idsIn(windows: readonly WindowBounds[], scoped: true): string[];
	#idsIn(windows: readonly WindowBounds[]): number[];
	#idsIn(windows: readonly WindowBounds[], scoped?: true): (string | number)[] {
		return windows.flatMap((window) => [...this.#slice(window)].map((id) => (scoped ? `${window.groupKey}:${id}` : id)));
	}
	/** Windows with the rows that `wanted` accepts, cut where others are between them. */
	#rowsOf(windows: readonly WindowBounds[], wanted: (id: number, scope: string | undefined) => boolean): WireWindow[] {
		const runs: { from: number; groupKey?: string; ids: number[] }[] = [];
		for (const window of windows) {
			let run: { from: number; groupKey?: string; ids: number[] } | undefined;
			this.#slice(window).forEach((id, i) => {
				if (!wanted(id, window.groupKey)) {
					run = undefined;
					return;
				}
				if (!run) runs.push((run = { from: window.from + i, ids: [], ...keyed(window.groupKey) }));
				run.ids.push(id);
			});
		}
		const rows = this.#wireRows(runs.flatMap((run) => run.ids));
		return runs.map(({ ids, ...run }) => ({ ...run, to: run.from + ids.length, rows: ids.map((id) => rows.get(id)!) }));
	}
	#wireRows(ids: readonly number[]): Map<number, WireRow> {
		const rows = new Map<number, WireRow>();
		for (const { id, gone, row } of this.#store.read([...new Set(ids)], this.#compiled.columns)) {
			const moved = !gone && this.#different.has(id);
			set(this.#sentMoved, id, moved);
			set(this.#sentDeleted, id, gone);
			rows.set(id, { ...row, ...(moved && { moved: true as const }), ...(gone && { deleted: true as const }) });
		}
		return rows;
	}
	/** Keeps the flags of rows in the windows only. */
	#forget(): void {
		const visible = new Set(this.#idsIn(this.#windows));
		for (const flags of [this.#sentMoved, this.#sentDeleted]) for (const id of flags) if (!visible.has(id)) flags.delete(id);
	}
	#position(order: Order, id: number, rowId: RowId): RowPosition | null {
		const place = placeOf(order, id);
		return place ? { rowId, index: place.index, ...(order.grouped && { groupKey: place.group.key }) } : null;
	}

	/**
	 * Of the order that is shown, after `#compare`. It ends with the change after which this was the present order, `at` if it is not now, so
	 * that the order can be computed again when it is forgotten.
	 */
	#newName(at?: number): string {
		const seq = this.#different.size === 0 ? this.#context.past?.last() : at;
		return `${this.#context.nextRevision()}.${digestOf(this.#shown)}${seq === undefined ? "" : `.${seq}`}`;
	}
	/** A revision in which anything can have moved, with all rows of the windows. Without `change` it is the first one. */
	#renew(next: Order, change?: { from: string; before?: Order; keep?: WireKeep[] }, at?: number): ServerMessage<"table.revision"> {
		this.#different = change ? new Set([...this.#different, ...this.#own]) : new Set();
		this.#shown = next;
		this.#compareAll();
		const revision = this.#newName(at);
		let sent: RevisionChange | undefined;
		if (change) {
			const { before, keep } = change;
			const moved = this.#shifted(before, next, keep);
			this.#windows = moved.windows;
			const size = ({ groupKey }: WindowBounds) => spanOf(next, groupKey)?.count ?? 0;
			sent = {
				from: change.from,
				to: revision,
				windows: moved.windows.map((w) => ({ from: Math.min(w.from, size(w)), to: Math.min(w.to, size(w)), ...keyed(w.groupKey) })),
				...(moved.kept && { kept: moved.kept }),
				...(this.#pinned !== null && { pinned: this.#pinnedAt(this.#pinned, before, next, moved.kept) }),
			};
		}
		this.#note(undefined);
		this.#revision = revision;
		this.#sentMoved.clear();
		this.#sentDeleted.clear();
		const rows = this.#wireRows(this.#idsIn(this.#windows));
		const windows = this.#windows.map((window) => {
			const ids = [...this.#slice(window)];
			const from = Math.min(window.from, spanOf(next, window.groupKey)?.count ?? 0);
			return { from, to: from + ids.length, ...keyed(window.groupKey), rows: ids.map((id) => rows.get(id)!) };
		});
		return this.#message(sent, windows);
	}
	/** Rows can only differ if they were kept on purpose. */
	#compareAll(): void {
		if (this.#shown === this.#present) this.#different.clear();
		this.#compare();
	}
	#spliced(before: Order, splices: Splice[], placed: ReadonlySet<number>): ServerMessage<"table.revision"> {
		const from = this.#revision;
		const next = this.#shown;
		this.#note(splices);
		this.#revision = this.#newName();
		this.#shown = before;
		const known = new Set(this.#idsIn(this.#windows, true));
		this.#shown = next;
		const windows = this.#rowsOf(this.#windows, (id, scope) => placed.has(id) || !known.has(`${scope}:${id}`));
		this.#forget();
		const spliced = splices.map(({ groupKey, ...splice }) => ({ ...splice, ...(next.grouped && { groupKey }) }));
		return this.#message({ from, to: this.#revision, spliced }, windows);
	}
	#message(change: RevisionChange | undefined, windows: WireWindow[]): ServerMessage<"table.revision"> {
		const waiting = this.#waiting();
		this.#sentWaiting = JSON.stringify(waiting);
		const groups = this.#headers();
		return {
			t: "table.revision", q: this.q, revision: this.#revision, ...(change && { change }), total: this.#shown.ids.length, ...(groups && { groups }),
			summaries: this.#summed().all, waiting, ignored: this.#compiled.ignored, windows,
		};
	}
	#waiting(): QueryState["waiting"] {
		let count = 0;
		for (const id of this.#different) if (!this.#own.has(id)) count++;
		return count > TABLE_LIMITS.waitingCount ? { count: TABLE_LIMITS.waitingCount, atLeast: true } : { count, atLeast: false };
	}

	/** Values and flags in the windows, summaries, and what waits. */
	#news(changes: readonly Touched[]): QueryMessage[] {
		const messages: QueryMessage[] = [];
		const { columns, summaries: kinds } = this.#compiled;
		const visible = [...new Set(this.#idsIn(this.#windows))];
		const numbers = new Set<number>();
		const touched = new Set<number>();
		let marks = false;
		for (const change of changes) {
			for (const n of change.columns) numbers.add(n);
			for (const id of visible) if (change.rows.has(id)) touched.add(id);
			marks ||= change.marks;
		}
		const flagged = (id: number) => this.#different.has(id) !== this.#sentMoved.has(id) && !this.#sentDeleted.has(id);
		const ids = visible.filter((id) => touched.has(id) || flagged(id));
		const rows = this.#store.read(ids, columns).flatMap(({ id, gone, row }): WireRowPatch[] => {
			const patch: WireRowPatch = { id: row.id };
			if (touched.has(id)) {
				const cells: Record<ColumnId, CellValue> = {};
				const own: Record<ColumnId, string | null> = {};
				for (const { column, n } of columns) {
					const dep = { created_time: 0, created_by: 0, edited_time: -2, edited_by: -3 }[column.type as string] ?? n;
					if (numbers.has(dep)) cells[column.id] = row.cells[column.id] ?? null;
					if (numbers.has(dep) || marks) own[column.id] = row.marks?.[column.id] ?? null;
				}
				if (Object.keys(cells).length > 0) patch.cells = cells;
				if (this.#hasMarks && Object.keys(own).length > 0) patch.marks = own;
				if (marks) {
					patch.insertedBy = row.insertedBy ?? null;
					patch.hasPage = row.hasPage ?? false;
				}
			}
			const moved = !gone && this.#different.has(id);
			if (moved !== this.#sentMoved.has(id)) patch.moved = moved;
			if (gone && !this.#sentDeleted.has(id)) patch.deleted = true;
			set(this.#sentMoved, id, moved);
			set(this.#sentDeleted, id, gone);
			return Object.keys(patch).length > 1 ? [patch] : [];
		});
		const summed = kinds.length > 0 && this.#summaries === undefined;
		if (rows.length > 0 || summed) {
			const groups = summed ? this.#headers() : undefined;
			messages.push({ t: "table.patch", q: this.q, revision: this.#revision, rows, ...(summed && { summaries: this.#summed().all }), ...(groups && { groups }) });
		}
		const waiting = this.#waiting();
		if (JSON.stringify(waiting) !== this.#sentWaiting) {
			this.#sentWaiting = JSON.stringify(waiting);
			messages.push({ t: "table.waiting", q: this.q, revision: this.#revision, waiting });
		}
		return messages;
	}
	/** Any mark at all, so that most tables send none. */
	get #hasMarks(): boolean {
		return this.#store.meta<number>("marked") === 1;
	}

	// ------------------------------------------------------------------ groups and summaries

	/** Of the rows that fit the filter now, whether they are shown yet or not. */
	#summed(): { all: Summaries; byGroup: Map<string, Summaries> } {
		if (this.#summaries) return this.#summaries;
		const compiled = this.#compiled;
		const { summaries, group } = compiled;
		const byGroup = new Map<string, Summaries>();
		const collect = (row: Record<string, SqlParam>): Summaries => {
			const found: Summaries = {};
			for (const [i, summary] of summaries.entries()) (found[summary.column.column.id] ??= {})[summary.kind] = summaryValue(summary, row[`s${i}`]!);
			return found;
		};
		const select = summaries.map(({ sql }, i) => `${sql} AS s${i}`).join(", ");
		if (summaries.length > 0 && group) {
			const rows = this.#store.db.all<Record<string, SqlParam>>(`SELECT ${group.raw} AS g, ${select} FROM ${compiled.from} WHERE ${compiled.where} GROUP BY 1`, ...compiled.params);
			for (const row of rows) byGroup.set(group.keyOf(row.g!), collect(row));
		}
		const all = summaries.length === 0 ? {} : collect(this.#store.db.first<Record<string, SqlParam>>(`SELECT ${select} FROM ${compiled.from} WHERE ${compiled.where}`, ...compiled.params)!);
		this.#summaries = { all, byGroup };
		return this.#summaries;
	}
	/** A group of texts has the text of its first row. */
	#titlesOf(order: Order): Map<string, CellValue> {
		const { group } = this.#compiled;
		const firsts = new Map<number, string>();
		let from = 0;
		for (const { key, raw, count } of order.groups) {
			if (group && order.grouped && group.valueOf(raw) === undefined) firsts.set(order.ids[from]!, key);
			from += count;
		}
		if (!group || firsts.size === 0) return new Map();
		return new Map(this.#store.read([...firsts.keys()], [group.column], false).map(({ id, row }) => [firsts.get(id)!, row.cells[group.column.column.id] ?? null]));
	}
	#headers(): GroupHeader[] | undefined {
		const { group, summaries } = this.#compiled;
		if (!group || !this.#shown.grouped) return undefined;
		const { byGroup } = this.#summed();
		const collapsed = new Set(group.grouping.collapsed);
		let from = 0;
		const starts = this.#shown.groups.map((g) => {
			const start = from;
			from += g.count;
			return start;
		});
		const titles = this.#titles?.order === this.#shown ? this.#titles.byKey : this.#titlesOf(this.#shown);
		// A group without rows has zeros, and nothing to average.
		const nothing: Summaries = {};
		for (const { column, kind } of summaries) (nothing[column.column.id] ??= {})[kind] = ["count", "filled", "empty"].includes(kind) ? 0 : null;
		return this.#shown.groups.map((g, i) => {
			const value = group.valueOf(g.raw);
			return {
				key: g.key, value: value === undefined ? titles.get(g.key)! : value, count: g.count, from: starts[i]!,
				collapsed: collapsed.has(g.key), summaries: byGroup.get(g.key) ?? nothing,
			};
		});
	}

	// ------------------------------------------------------------------ staying in place

	#note(splices: Splice[] | undefined): void {
		this.#history.push({ from: this.#revision, splices });
		if (this.#history.length > 50) this.#history.shift();
	}
	/** Windows of an earlier revision in the places of the present one. Undefined when that is not known. */
	#forward(revision: string, windows: WindowBounds[]): WindowBounds[] | undefined {
		if (revision === this.#revision) return windows;
		const at = this.#history.findIndex((step) => step.from === revision);
		if (at < 0) return undefined;
		let moved = windows;
		for (const { splices } of this.#history.slice(at)) {
			if (!splices) return undefined;
			for (const splice of splices) {
				const forth = (bound: number) => (bound <= splice.index ? bound : Math.max(splice.index, bound - splice.removed) + splice.inserted);
				moved = moved.map((w) => {
					// Splices of a grouped query count in the group; a window over all of it stays where it is.
					if ((this.#shown.grouped ? splice.groupKey : undefined) !== w.groupKey) return w;
					const from = forth(w.from);
					return { ...w, from, to: from + w.to - w.from };
				});
			}
		}
		return moved;
	}
	/** Every window moves as far as its first row that is still there. */
	#shifted(before: Order | undefined, next: Order, keep: WireKeep[] | undefined): { windows: WindowBounds[]; kept?: KeptRows[] } {
		const named = (keep ?? []).map(({ rowIds, groupKey }) => ({ groupKey, rowIds: rowIds.slice(0, TABLE_LIMITS.keptRows) }));
		const found = this.#store.find(named.flatMap((list) => list.rowIds));
		const places = new Map<number, number>();
		const wanted = new Set([...found.values()].map((row) => row.id));
		const windowIds = before ? this.#windows.map((w) => {
			const span = spanOf(before, w.groupKey);
			return span ? [...before.ids.subarray(span.start + Math.min(w.from, span.count), span.start + Math.min(w.to, span.count))] : [];
		}) : [];
		for (const ids of windowIds) for (const id of ids) wanted.add(id);
		if (wanted.size > 0) next.ids.forEach((id, i) => void (wanted.has(id) && places.set(id, i)));
		const indexIn = (order: Order, whole: number | undefined, groupKey: string | undefined): number | null => {
			const span = spanOf(order, groupKey);
			return whole === undefined || whole < 0 || !span || whole < span.start || whole >= span.start + span.count ? null : whole - span.start;
		};
		const kept = named.map(({ groupKey, rowIds }) => ({
			...keyed(groupKey),
			rows: rowIds.map((rowId) => ({ rowId, index: indexIn(next, places.get(found.get(rowId)?.id ?? -1), groupKey) })),
		}));
		const windows = this.#windows.map((window, w) => {
			const list = named.find((l) => l.groupKey === window.groupKey);
			const anchors = list ? list.rowIds.flatMap((rowId) => found.get(rowId)?.id ?? []) : (windowIds[w] ?? []);
			const anchor = anchors.find((id) => indexIn(next, places.get(id), window.groupKey) !== null);
			const size = window.to - window.from;
			let from = window.from;
			if (anchor !== undefined) {
				const index = indexIn(next, places.get(anchor), window.groupKey)!;
				const old = before && indexIn(before, before.ids.indexOf(anchor), window.groupKey);
				if (old !== null && old !== undefined) from += index - old;
				// Where it was is not known: it is enough that it is in the window, with some rows above it.
				else if (index < window.from || index >= window.to) from = index - Math.floor(size / 4);
			}
			const count = spanOf(next, window.groupKey)?.count ?? 0;
			from = Math.max(0, Math.min(from, count - size));
			return { from, to: from + size, ...keyed(window.groupKey) };
		});
		return { windows, ...(keep && { kept }) };
	}
	#pinnedAt(rowId: RowId, before: Order | undefined, next: Order, kept: KeptRows[] | undefined): PinnedPosition {
		const id = this.#pin;
		const there = id === null ? null : this.#position(next, id, rowId);
		if (there) return there;
		const near = (whole: number): PinnedPosition["neighbour"] => {
			const nearId = next.ids[whole];
			return nearId === undefined ? null : this.#position(next, nearId, this.#store.publicIds([nearId]).get(nearId)!);
		};
		const at = id === null || !before ? -1 : before.ids.indexOf(id);
		if (at < 0) {
			const survivor = kept?.flatMap((list) => list.rows.flatMap(({ rowId: other, index }) => (index === null ? [] : { rowId: other, index, ...keyed(list.groupKey) })))[0];
			return { rowId, index: null, neighbour: survivor ?? near(0) };
		}
		const places = new Map([...next.ids].map((other, i) => [other, i]));
		for (let distance = 1; distance < before!.ids.length; distance++) {
			for (const other of [before!.ids[at + distance], before!.ids[at - distance]]) {
				const place = other === undefined ? undefined : places.get(other);
				if (place !== undefined) return { rowId, index: null, neighbour: near(place) };
			}
		}
		return { rowId, index: null, neighbour: near(0) };
	}
}

/** Of the name of a revision: the digest of its order, and the change after which it was the present one. */
function partsOf(revision: string): { digest?: string; seq?: number } {
	const [, , digest, seq] = revision.split(".");
	return { ...(digest !== undefined && { digest }), ...(seq !== undefined && { seq: Number(seq) }) };
}
const keyed = (groupKey: string | undefined) => (groupKey === undefined ? {} : { groupKey });
function set(flags: Set<number>, id: number, on: boolean): void {
	if (on) flags.add(id);
	else flags.delete(id);
}
function chunked<T>(ids: readonly number[], read: (part: number[]) => T[]): T[] {
	const found: T[] = [];
	for (let i = 0; i < ids.length; i += 5_000) for (const row of read(ids.slice(i, i + 5_000))) found.push(row);
	return found;
}
function checkedWindows(windows: readonly WindowBounds[]): WindowBounds[] {
	let rows = 0;
	const seen = new Set<string | undefined>();
	for (const { from, to, groupKey } of windows) {
		if (!(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && to >= from)) throw new DocumentError("invalid_request", "A window is from and to, counted from 0");
		if (to - from > TABLE_LIMITS.windowRows) throw new DocumentError("too_large", `A window has at most ${TABLE_LIMITS.windowRows} rows`, { limit: TABLE_LIMITS.windowRows });
		if (seen.has(groupKey)) throw new DocumentError("invalid_request", "There are two windows for one group");
		seen.add(groupKey);
		rows += to - from;
	}
	if (rows > ALL_WINDOW_ROWS) throw new DocumentError("too_large", `The windows of a query have at most ${ALL_WINDOW_ROWS} rows together`, { limit: ALL_WINDOW_ROWS });
	return windows.map(({ from, to, groupKey }) => ({ from, to, ...keyed(groupKey) }));
}
