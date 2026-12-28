/** One open query: what the server sent, the unconfirmed edits over it, and when to ask for more. */
import { deepEqual } from "./equal.ts";
import {
	APPLY_INTERVAL_MS,
	type ColumnId,
	isQueryLost,
	isStaleRevision,
	type LoadedRows,
	type QueryState,
	type RevisionChange,
	type RowId,
	type RowPosition,
	type RowSplice,
	TABLE_LIMITS,
	type TableClientMessage,
	type TableQuery,
	type TableQueryInput,
	type TableRow,
	type TableSchema,
	type TableServerMessage,
	type WindowBounds,
	type WireKeep,
	type WireRow,
	type WireRowPatch,
	type WireWindow,
} from "./table.ts";
import {
	applySplice,
	boundsBefore,
	difference,
	type Layout,
	makeSplice,
	mergeGroups,
	moveIndex,
	placesOf,
	samePlaces,
	type Scope,
	type Splice,
	sizeOf,
} from "./table-layout.ts";
import { type Change, type Overlay, type QueryShape, type RowContent, valuesOf } from "./table-overlay.ts";
import { DocumentError, type JsonValue, type Store } from "./types.ts";

export type Revision = Extract<TableServerMessage, { t: "table.revision" }>;
type QueryMessage = Extract<TableServerMessage, { q: string }>;
type Numbered = Extract<TableClientMessage, { n: number }>;
export type Unnumbered = Numbered extends infer M ? (M extends Numbered ? Omit<M, "n"> : never) : never;

export interface QueryHost {
	readonly overlay: Overlay;
	/** The server said that it serves tables, and this connection has the whole content. */
	usable(): boolean;
	/** Why nothing will ever answer, if so. */
	refusal(): DocumentError | undefined;
	send(message: TableClientMessage): void;
	/** The number of the message, for the refusal of a subscription. */
	sendNumbered(message: Unnumbered): number;
	call(message: Unnumbered): Promise<JsonValue | undefined>;
	presentSchema(): TableSchema | undefined;
	/** A range of this query waits for earlier edits; the changes of others would make it stale. */
	rangeWaits(query: LiveQuery): boolean;
	/** An own insert, move, or deletion has no answer yet. */
	placesWait(): boolean;
	/** Sends what is due, after the present call stack. */
	later(): void;
	refresh(queries: Iterable<LiveQuery>): void;
	closed(query: LiveQuery): void;
}

/** Sets the value at once and tells the listeners when it is asked to, so that several stores change together. */
export class QuietStore<T> implements Store<T> {
	#value: T;
	#listeners = new Set<() => void>();
	constructor(value: T) {
		this.#value = value;
	}
	readonly get = (): T => this.#value;
	readonly subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => void this.#listeners.delete(listener);
	};
	put(value: T): (() => void)[] {
		if (Object.is(value, this.#value)) return [];
		this.#value = value;
		return [...this.#listeners];
	}
}

/** What the server sent for the revision it is at. */
interface Base extends Layout {
	revision: string;
	summaries: QueryState["summaries"];
	waiting: QueryState["waiting"];
	ignored: QueryState["ignored"];
	rows: Map<RowId, WireRow>;
}
/** A revision the server made, before the rows are shown. */
interface Step {
	/** Null for a first revision, which has no change. */
	change: RevisionChange | null;
}
/** The rows a range names are still at their places. */
export interface Fence {
	seq: number;
	query: LiveQuery;
	stale: boolean;
}

/** The changes of others wait at most so long for the answer to own edits, so that they also come in while the owner goes on editing. */
const OWN_EDITS_MS = 2_000;
const NOTHING_WAITS = { count: 0, atLeast: false };
const samePlace = (a: WindowBounds, b: WindowBounds) => a.from === b.from && a.to === b.to && a.groupKey === b.groupKey;
const sameWindows = (a: WindowBounds[], b: WindowBounds[]) => a.length === b.length && a.every((w, i) => samePlace(w, b[i]!));
const withKey = (groupKey: Scope) => (groupKey === undefined ? {} : { groupKey });

export function patchRow(row: WireRow, patch: WireRowPatch): WireRow {
	const merge = <T>(old: Readonly<Record<ColumnId, T>> | undefined, changes: Record<ColumnId, T | null>) => {
		const next: Record<ColumnId, T> = { ...old };
		for (const [id, value] of Object.entries(changes)) {
			if (value === null) delete next[id];
			else next[id] = value;
		}
		return next;
	};
	const { insertedBy, moved, hasPage, marks, ...rest } = row;
	const nextMarks = patch.marks ? merge(marks, patch.marks) : marks;
	const by = patch.insertedBy === undefined ? insertedBy : patch.insertedBy;
	return {
		...rest,
		...(patch.cells && { cells: merge(row.cells, patch.cells) }),
		...(nextMarks && Object.keys(nextMarks).length > 0 && { marks: nextMarks }),
		...(by && { insertedBy: by }),
		...((patch.moved ?? moved) && { moved: true as const }),
		...(patch.deleted && { deleted: true as const }),
		...((patch.hasPage ?? hasPage) && { hasPage: true as const }),
	};
}

export class LiveQuery implements TableQuery, QueryShape {
	readonly id: string;
	readonly state: QuietStore<QueryState>;
	readonly rows: QuietStore<LoadedRows>;
	live = false;
	readonly fences = new Set<Fence>();

	readonly #host: QueryHost;
	#input: TableQueryInput;
	/** What the UI wants, in the places it sees. */
	#wanted = new Map<Scope, WindowBounds>();
	/** What the server sends, in its places. */
	#sent: WindowBounds[] = [];
	/** The UI asked for other windows. */
	#windowsChanged = false;
	/** Windows were sent since the base revision came: the server ignores them when it had moved on already. */
	#windowsInFlight = false;
	#base: Base | undefined;
	/** The input changed since `#base` was asked for. */
	#newInput = false;
	#subscribe = true;
	/**
	 * The subscription without an answer on this connection. There is at most one: the server runs each to its end, and until then nobody's
	 * messages are read. `first`: it asked for a first revision, not for what became of `#base`.
	 */
	#asked: { n: number; first: boolean; input: TableQueryInput } | undefined;
	#splices: Splice[] = [];
	#layout: Layout = { total: 0, scopes: new Map() };
	/** Rows own edits took out of the base, which an undo shows again. */
	#gone = new Map<RowId, WireRow>();
	/** Rows the server sent values of with its answer to the present own edit, or shortly before. */
	readonly #told = new Set<RowId>();
	#shown = new Map<Scope, Map<number, TableRow>>();
	#byId = new Map<RowId, TableRow>();
	#revisions = 0;
	#error: DocumentError | undefined;
	#holds = 0;
	#sentHeld = false;
	#pin: RowId | null = null;
	#sentPin: RowId | null = null;
	#keep = new Map<Scope, readonly RowId[]>();
	#applying = false;
	#appliedAt = Number.NEGATIVE_INFINITY;
	/** Since when own edits have kept the changes of others waiting. */
	#waitsSince: number | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#appliers: { resolve: () => void; reject: (error: DocumentError) => void }[] = [];
	#arrivals: { resolve: () => void; reject: (error: DocumentError) => void }[] = [];
	#closed = false;

	constructor(id: string, input: TableQueryInput, host: QueryHost) {
		this.id = id;
		this.#input = input;
		this.#host = host;
		this.state = new QuietStore<QueryState>({
			status: "loading",
			revision: `${id}.0`,
			total: 0,
			summaries: {},
			waiting: NOTHING_WAITS,
			ignored: [],
		});
		this.rows = new QuietStore<LoadedRows>({ at: () => undefined, byId: () => undefined });
	}

	// ------------------------------------------------------------------ what the UI calls

	update(input: TableQueryInput): void {
		if (this.#closed) return;
		this.#input = input;
		// Back to what the server works on: that answer is the right one.
		const isAsked = this.#asked !== undefined && deepEqual(this.#asked.input, input);
		this.#newInput = isAsked ? this.#asked!.first : true;
		this.#subscribe = !isAsked;
		this.#error = undefined;
		this.#host.refresh([this]);
		this.#host.later();
	}

	setWindow(from: number, to: number, groupKey?: string): void {
		if (!(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && to >= from && to - from <= TABLE_LIMITS.windowRows)) {
			throw new DocumentError("invalid_request", `A window has at most ${TABLE_LIMITS.windowRows} rows`);
		}
		const window = { from, to, ...withKey(groupKey) };
		const old = this.#wanted.get(groupKey);
		if (this.#closed || (old && samePlace(old, window))) return;
		this.#wanted.set(groupKey, window);
		this.#windowsChanged = true;
		this.#host.later();
	}
	clearWindow(groupKey?: string): void {
		if (!this.#wanted.delete(groupKey)) return;
		this.#windowsChanged = true;
		this.#host.later();
	}

	hold(): () => void {
		this.#holds++;
		this.#cancelTimer();
		this.#sendState();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#holds--;
			this.#sendState();
			this.#settle();
			// Not at once: the edit that ends a drag comes in the same moment, and must be known first.
			this.#host.later();
		};
	}
	pin(rowId: RowId | null): void {
		this.#pin = rowId;
		this.#sendState();
		this.#settle();
	}
	/** Without the server, rows that are free now go to the groups their own edits gave them. After the present call stack, as `later`. */
	#settle(): void {
		if (this.live || !this.#base || this.#host.overlay.changes.length === 0) return;
		queueMicrotask(() => {
			if (!this.#closed) this.#host.refresh([this]);
		});
	}
	keepInView(rowIds: readonly RowId[], groupKey?: string): void {
		this.#keep.set(groupKey, rowIds.slice(0, TABLE_LIMITS.keptRows));
	}
	apply(): Promise<void> {
		const refusal = this.#closed ? new DocumentError("unavailable", "The query was closed") : this.#host.refusal();
		if (refusal) return Promise.reject(refusal);
		return new Promise((resolve, reject) => {
			this.#appliers.push({ resolve, reject });
			this.schedule();
		});
	}

	async indexOf(rowId: RowId): Promise<RowPosition | null> {
		for (;;) {
			const refusal = this.#closed ? new DocumentError("unavailable", "The query was closed") : this.#host.refusal();
			if (refusal) throw refusal;
			const shown = placesOf(this.#layout).get(rowId);
			if (shown) return { rowId, index: shown.index, ...withKey(shown.groupKey) };
			if (this.#host.overlay.exists(rowId, this) === false) return null;
			if (!this.#host.usable()) throw new DocumentError("unavailable", "This needs a connection to the server");
			if (!this.#base || !this.live || this.#asked) {
				await new Promise<void>((resolve, reject) => this.#arrivals.push({ resolve, reject }));
				continue;
			}
			try {
				const answer = await this.#host.call({ t: "table.index", q: this.id, revision: this.#base.revision, rowId });
				// Answers come in order, so this one counts in the places of the present base.
				return this.#shift(answer as RowPosition | null);
			} catch (error) {
				if (isQueryLost(error)) this.lost();
				else if (!isStaleRevision(error)) throw error;
			}
		}
	}

	close(): void {
		if (this.#closed) return;
		if (this.#host.usable() && (this.live || this.#asked)) this.#host.send({ t: "table.unsubscribe", q: this.id });
		this.end(new DocumentError("unavailable", "The query was closed"));
		this.#host.closed(this);
	}
	/** Nothing comes any more. */
	end(error: DocumentError): void {
		this.#closed = true;
		this.live = false;
		this.#cancelTimer();
		this.#rejectWaiting(error);
	}
	#rejectWaiting(error: DocumentError): void {
		for (const waiting of [...this.#appliers.splice(0), ...this.#arrivals.splice(0)]) waiting.reject(error);
	}

	// ------------------------------------------------------------------ what the session asks

	/** The server's name of the revision, when every message for it was answered. */
	serverRevision(): string | undefined {
		return this.live && !this.#asked ? this.#base?.revision : undefined;
	}
	/** The same while the server does not have it any more. */
	knownRevision(): string | undefined {
		return this.#base?.revision;
	}
	/** The server does not have this query. Several messages may have crossed the loss; one subscription answers them all. */
	lost(): void {
		if (this.#closed || this.#asked || this.#subscribe) return;
		this.disconnected();
		this.#host.later();
	}
	/** The loaded ones, with their index. */
	rowsIn(from: number, to: number, groupKey: Scope): [number, TableRow][] {
		return [...(this.#shown.get(groupKey) ?? [])].filter(([index]) => index >= from && index < to);
	}
	rowById(rowId: RowId): TableRow | undefined {
		return this.#byId.get(rowId);
	}
	groupColumnId(): ColumnId | undefined {
		const input = this.#input;
		const schema = this.#host.presentSchema();
		const group = "viewId" in input ? schema?.views.find((view) => view.id === input.viewId)?.group : input.definition.group;
		const column = schema?.columns.find((c) => c.id === group?.columnId);
		// The values of automatic columns are not known before the server answers.
		return column && !/^(created|edited)_/.test(column.type) ? column.id : undefined;
	}

	stays(rowId: RowId): boolean {
		return this.#holds > 0 || this.#pin === rowId;
	}

	/** It still shows old values: the server lost it, or was asked for another input, and patches for that one are not taken. */
	get isBehind(): boolean {
		return (!this.live || this.#asked !== undefined) && this.#base !== undefined && this.#error === undefined;
	}

	// ------------------------------------------------------------------ to the server

	disconnected(): void {
		this.live = false;
		this.#subscribe = true;
		this.#asked = undefined;
		this.#applying = false;
		this.#windowsInFlight = false;
		this.#cancelTimer();
		this.#settle();
		for (const waiting of this.#arrivals.splice(0)) waiting.reject(new DocumentError("unavailable", "The connection was lost"));
	}
	fail(error: DocumentError): void {
		this.#error = error;
		this.#rejectWaiting(error);
		this.#host.refresh([this]);
	}
	refused(n: number, error: DocumentError): boolean {
		if (this.#asked?.n !== n) return false;
		this.#asked = undefined;
		if (this.#askNewer()) return true;
		this.live = false;
		// Nobody will say any more whether their rows are still at their places.
		for (const fence of this.fences) fence.stale = true;
		this.fail(error);
		return true;
	}
	/** True when the answer that just came was to an input that was replaced since: it is not shown, and the present one is asked for at once. */
	#askNewer(): boolean {
		if (!this.#subscribe || !this.#newInput) return false;
		// The server follows the replaced input now, or nothing, and not what is shown here.
		this.live = false;
		this.flush();
		return true;
	}

	/** Sends the subscription or the windows, whatever is due. */
	flush(): void {
		if (this.#closed || !this.#host.usable()) return;
		// A newer input waits for the answer, and replaces one that waits.
		if (this.#asked) return;
		if (this.#subscribe) return this.#sendSubscribe();
		if (!this.#base || !this.live) return;
		this.#sendState();
		const windows = this.#needed();
		const has = (w: WindowBounds) => {
			const to = Math.min(w.to, sizeOf(this.#base!, w.groupKey));
			return to <= w.from || this.#sent.some((s) => s.groupKey === w.groupKey && s.from <= w.from && s.to >= to);
		};
		if (this.#windowsChanged ? !sameWindows(windows, this.#sent) || this.#windowsInFlight : !windows.every(has)) {
			this.#host.send({ t: "table.window", q: this.id, revision: this.#base.revision, windows });
			this.#sent = windows;
			this.#windowsInFlight = true;
		}
		this.#windowsChanged = false;
		if (this.#trim()) this.#host.refresh([this]);
		this.schedule();
	}
	#needed(): WindowBounds[] {
		return [...this.#wanted.values()].map((window) => {
			const { from, to } = boundsBefore(this.#splices, window);
			return { from, to: Math.min(to, from + TABLE_LIMITS.windowRows), ...withKey(window.groupKey) };
		});
	}
	#kept(): { keep?: WireKeep[]; pin?: RowId } {
		const keep = [...this.#keep].map(([groupKey, rowIds]) => ({ rowIds: [...rowIds], ...withKey(groupKey) }));
		return { ...(keep.length > 0 && { keep }), ...(this.#pin !== null && { pin: this.#pin }) };
	}
	#sendSubscribe(): void {
		const from = this.#newInput ? undefined : this.#base?.revision;
		// The own edits were sent before, so the places are those the user sees.
		const windows = [...this.#wanted.values()];
		const { keep, pin } = this.#kept();
		const held = this.#holds > 0;
		const n = this.#host.sendNumbered({
			t: "table.subscribe",
			q: this.id,
			query: this.#input,
			windows,
			...(from !== undefined && { from, ...(keep && { keep }) }),
			...(pin !== undefined && { pin }),
			...(held && { held }),
		});
		this.#asked = { n, first: from === undefined, input: this.#input };
		this.#subscribe = false;
		this.#sent = windows;
		this.#windowsChanged = false;
		this.#windowsInFlight = false;
		[this.#sentHeld, this.#sentPin] = [held, this.#pin];
		this.#applying = false;
	}
	/** Hold and pin go out at once: an edit made in the same moment depends on them. */
	#sendState(): void {
		if (this.#closed || !this.#base || !this.live || this.#asked || !this.#host.usable()) return;
		const held = this.#holds > 0;
		if (held !== this.#sentHeld) this.#host.send({ t: "table.hold", q: this.id, held });
		if (this.#pin !== this.#sentPin) this.#host.send({ t: "table.pin", q: this.id, revision: this.#base.revision, rowId: this.#pin });
		[this.#sentHeld, this.#sentPin] = [held, this.#pin];
	}

	#cancelTimer(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}
	/** Applies the changes of others now or when the interval has passed, if nothing holds them back. */
	schedule(): void {
		if (this.#closed || this.#applying || !this.#base || !this.live || this.#asked || !this.#host.usable()) return;
		const asked = this.#appliers.length > 0;
		if (!asked && (this.#base.waiting.count === 0 || this.#holds > 0 || this.#host.rangeWaits(this))) return;
		// A new order that does not have an own edit yet may leave out the rows it is shown with.
		if (asked || !this.#host.placesWait()) this.#waitsSince = undefined;
		else this.#waitsSince ??= Date.now();
		const wait = asked ? 0 : Math.max(this.#appliedAt + APPLY_INTERVAL_MS, this.#waitsSince === undefined ? 0 : this.#waitsSince + OWN_EDITS_MS) - Date.now();
		if (wait > 0) {
			this.#cancelTimer();
			this.#timer = setTimeout(() => {
				this.#timer = undefined;
				this.schedule();
			}, wait);
			return;
		}
		this.#cancelTimer();
		this.#applying = true;
		this.#waitsSince = undefined;
		this.#appliedAt = Date.now();
		const windows = this.#needed();
		this.#host.send({ t: "table.apply", q: this.id, revision: this.#base.revision, windows, ...this.#kept() });
		this.#sent = windows;
		this.#windowsChanged = false;
	}

	// ------------------------------------------------------------------ from the server

	receive(message: QueryMessage): void {
		if (this.#closed) return;
		if (message.t === "table.lost") return this.lost();
		// About an input that was replaced: its answer was not shown, so nothing here is what this one starts from.
		if (message.t === "table.revision" && message.change && this.#asked?.first && !this.live) return;
		if (message.t === "table.revision")
			return message.change?.spliced ? this.#spliced(message, message.change.spliced) : this.#renewed(message);
		const base = this.#base;
		// Sent for a revision or a query that was replaced since.
		if (!base || message.revision !== base.revision) return;
		if (message.t === "table.rows") {
			this.#load(base, message.windows);
			this.#trim();
		} else if (message.t === "table.waiting") {
			base.waiting = message.waiting;
			this.schedule();
		} else {
			for (const patch of message.rows) {
				const row = base.rows.get(patch.id);
				if (row) base.rows.set(patch.id, patchRow(row, patch));
				this.#told.add(patch.id);
			}
			if (message.summaries) base.summaries = message.summaries;
			if (message.groups) base.groups = message.groups;
		}
		this.#host.refresh([this]);
	}

	/** The effect of the own edit the server works on. */
	#spliced(message: Revision, spliced: RowSplice[]): void {
		const base = this.#base;
		const edit = this.#host.overlay.oldestSent();
		if (!base || !this.live || message.change?.from !== base.revision || !edit) {
			return this.fail(new DocumentError("unavailable", "The server sent places that do not follow from the present ones"));
		}
		let layout: Layout = { total: base.total, scopes: base.scopes };
		if (base.groups) layout.groups = mergeGroups(base.groups, message.groups ?? []);
		const apply = (wire: RowSplice, rows: ReadonlyMap<number, RowId>) => {
			const splice = makeSplice(layout, wire, rows, edit.seq);
			layout = applySplice(layout, splice);
			return splice;
		};
		const start = layout;
		let splices = spliced.map((wire) => apply(wire, new Map()));
		// The server names only rows in its windows. Later edits can need the others, whose places are known here.
		const own = this.#splices.filter((splice) => splice.seq === edit.seq);
		if (own.length > 0 && this.#splices[0] === own[0] && samePlaces(own, splices)) {
			layout = start;
			splices = own.map((splice) => apply(splice, splice.in));
		}
		if (layout.total !== message.total) {
			return this.fail(new DocumentError("unavailable", "The server sent places that do not add up to its number of rows"));
		}
		const next: Base = { ...layout, ...this.#baseOf(message), rows: base.rows };
		// The answer begins here: what came before does not have the edit.
		this.#told.clear();
		this.#load(next, message.windows);
		const filled = splices.map((splice, i) => ({ ...splice, in: this.#rowsOf(next, splice, splices.slice(i + 1)) }));
		for (const splice of filled) {
			for (const id of splice.out.values()) {
				const row = base.rows.get(id);
				if (row) this.#gone.set(id, row);
			}
		}
		this.#base = next;
		edit.applied.set(this, filled);
		this.#newBase();
		this.#publish(filled);
	}
	/** The server sends new values only of the rows it follows. The others that are loaded take them from the edit. */
	answered(change: Change): void {
		const { rows } = this.#base ?? {};
		if (rows && this.live && change.confirmed) {
			for (const [id, cells] of valuesOf(change)) {
				const row = rows.get(id) ?? (change.inserted.has(id) ? { id, cells: {} } : undefined);
				if (row && !this.#told.has(id)) rows.set(id, patchRow(row, { id, cells }));
			}
		}
		this.#told.clear();
	}
	/** The rows a splice inserted, where the splices after it left them. */
	#rowsOf(layout: Layout, splice: Splice, later: Splice[]): Map<number, RowId> {
		const rows = new Map<number, RowId>();
		for (const [scope, loaded] of layout.scopes) {
			if (scope !== undefined && scope !== splice.groupKey) continue;
			const start = scope === undefined ? splice.whole : splice.index;
			for (let offset = 0; offset < Math.min(splice.inserted, TABLE_LIMITS.windowRows * 2); offset++) {
				const at = moveIndex(later, scope, start + offset);
				const id = at === null ? undefined : loaded.get(at);
				if (id !== undefined) rows.set(offset, id);
			}
		}
		return rows;
	}

	#baseOf(message: Revision): Omit<Base, "scopes" | "rows"> {
		const { revision, total, groups, summaries, waiting, ignored } = message;
		return { revision, total, groups, summaries, waiting, ignored };
	}

	/** Anything may have moved. */
	#renewed(message: Revision): void {
		const change = message.change;
		if (this.#asked && this.#asked.first === !change) {
			this.#asked = undefined;
			if (this.#askNewer()) return;
			this.#newInput = false;
		}
		this.live = true;
		this.#applying = false;
		this.#error = undefined;
		this.#host.overlay.arrived(this);
		this.#gone.clear();

		const base: Base = { ...this.#baseOf(message), scopes: new Map(), rows: new Map() };
		this.#load(base, message.windows);
		// Nothing moved, so what the UI names by the revision stays right, and ranges that wait go on.
		const same = change?.same === true && change.from === this.#base?.revision;
		if (change && !same) this.#moveWindows(base, change);
		this.#sent = change?.windows ?? message.windows.map(({ rows: _rows, ...window }) => window);
		this.#base = base;
		this.#newBase();
		this.#publish([], same ? undefined : { change: change ?? null });
		if (base.waiting.count === 0) for (const waiting of this.#appliers.splice(0)) waiting.resolve();
		for (const waiting of this.#arrivals.splice(0)) waiting.resolve();
	}
	/**
	 * Every window moves as far as the first of the rows in view that is still there, in the places the user sees. The windows of the
	 * message do not say it: own edits and scrolling may have come between, and after a reconnection the server does not know the old places.
	 */
	#moveWindows(base: Base, change: RevisionChange): void {
		const { layout, splices } = this.#host.overlay.place(this, base);
		const old = placesOf(this.#layout);
		for (const [scope, window] of this.#wanted) {
			let shift = 0;
			for (const { rowId, index } of change.kept?.find((k) => k.groupKey === scope)?.rows ?? []) {
				const [was, now] = [old.get(rowId), index === null ? null : moveIndex(splices, scope, index)];
				if (!was || now === null || (scope !== undefined && was.groupKey !== scope)) continue;
				shift = now - (scope === undefined ? was.whole : was.index);
				break;
			}
			const [size, length] = [sizeOf(layout, scope), window.to - window.from];
			const moved = Math.max(0, window.from + shift);
			const from = moved < size ? moved : Math.max(0, size - length);
			this.#wanted.set(scope, { ...window, from, to: from + length });
		}
	}
	#newBase(): void {
		if (this.#windowsInFlight) this.#windowsChanged = true;
		// Then `flush` sends them again even if they are the same.
		if (this.#windowsInFlight) this.#sent = [];
		this.#windowsInFlight = false;
		this.#host.later();
	}

	#load(base: Base, windows: readonly WireWindow[]): void {
		for (const { from, groupKey, rows } of windows) {
			const loaded = new Map(base.scopes.get(groupKey));
			rows.forEach((row, i) => {
				loaded.set(from + i, row.id);
				base.rows.set(row.id, row);
				this.#told.add(row.id);
			});
			base.scopes.set(groupKey, loaded);
		}
	}
	/**
	 * Forgets rows the server no longer follows, once those it does follow are there. True if there were any. Not before the own edits are
	 * answered: they are placed with these rows, and the server ignores windows that crossed such an edit, so it can still follow the old ones.
	 */
	#trim(): boolean {
		const base = this.#base;
		if (!base || this.#windowsChanged || this.#host.overlay.changes.length > 0) return false;
		const complete = this.#sent.every((w) => {
			const loaded = base.scopes.get(w.groupKey);
			for (let i = w.from; i < Math.min(w.to, sizeOf(base, w.groupKey)); i++) if (!loaded?.has(i)) return false;
			return true;
		});
		if (!complete) return false;
		const used = new Set<RowId>();
		let any = false;
		for (const [scope, loaded] of [...base.scopes]) {
			const window = this.#sent.find((w) => w.groupKey === scope);
			const rest = new Map([...loaded].filter(([index]) => window && index >= window.from && index < window.to));
			if (rest.size < loaded.size) any = true;
			if (rest.size > 0) base.scopes.set(scope, rest);
			else base.scopes.delete(scope);
			for (const id of rest.values()) used.add(id);
		}
		for (const id of [...base.rows.keys()]) if (!used.has(id)) base.rows.delete(id);
		return any;
	}

	// ------------------------------------------------------------------ what the UI sees

	/** Set by `#publish` for the next `render`. */
	#step: Step | undefined;
	#absorbed: Splice[] = [];
	#publish(absorbed: Splice[], step?: Step): void {
		this.#absorbed = absorbed;
		this.#step = step;
		this.#host.refresh([this]);
	}

	/** Brings the stores up to date and returns the listeners to call. */
	render(): (() => void)[] {
		const [step, absorbed] = [this.#step, this.#absorbed];
		this.#step = undefined;
		this.#absorbed = [];
		const before = this.state.get();
		const base = this.#base;
		if (!base) return this.state.put(this.#stateOf(before, before.revision, undefined));
		// The server sends no rows for a group without any, but all of it is known: a card that comes is shown.
		for (const { key, count } of base.groups ?? []) if (count === 0 && this.#wanted.has(key) && !base.scopes.has(key)) base.scopes.set(key, new Map());

		const { layout, splices } = this.#host.overlay.place(this, base);
		const { splices: changed, since } = difference(this.#splices, [...absorbed, ...splices]);
		this.#splices = splices;
		this.#layout = layout;
		let { revision, change } = before;
		const renew = () => {
			revision = `${this.id}.${++this.#revisions}`;
			return { from: before.revision, to: revision };
		};
		if (step) {
			const names = renew();
			change = step.change ? { ...names, ...this.#translate(step.change) } : undefined;
			for (const fence of this.fences) fence.stale = true;
		} else if (changed.length > 0) {
			change = {
				...renew(),
				spliced: changed.map(({ index, removed, inserted, groupKey }) => ({ index, removed, inserted, ...withKey(groupKey) })),
			};
			// Edits made after the range do not disturb it: they are sent after it.
			for (const fence of this.fences) if (fence.seq > since) fence.stale = true;
		}
		const rows = this.#renderRows(base, layout);
		if (splices.length === 0 && this.#host.overlay.changes.length === 0) this.#gone.clear();
		return [...rows, ...this.state.put(this.#stateOf(before, revision, change))];
	}

	#stateOf(before: QueryState, revision: string, change: RevisionChange | undefined): QueryState {
		const { groups, total } = this.#layout;
		const base = this.#base;
		const next: QueryState = {
			status: this.#error ? "error" : !base || this.#newInput ? "loading" : "ready",
			...(this.#error && { error: this.#error }),
			revision,
			...(change && { change }),
			total,
			...(groups && { groups }),
			summaries: base?.summaries ?? {},
			waiting: base?.waiting ?? NOTHING_WAITS,
			ignored: base?.ignored ?? [],
		};
		return deepEqual(before, next) ? before : next;
	}

	#renderRows(base: Base, layout: Layout): (() => void)[] {
		const shown = new Map<Scope, Map<number, TableRow>>();
		const byId = new Map<RowId, TableRow>();
		let same = this.#shown.size === layout.scopes.size;
		for (const [scope, loaded] of layout.scopes) {
			const old = this.#shown.get(scope);
			const oldById = new Map([...(old?.values() ?? [])].map((row) => [row.id, row]));
			const rows = new Map<number, TableRow>();
			for (const [index, id] of loaded) {
				const content: RowContent | undefined = this.#host.overlay.content(id, base.rows.get(id) ?? this.#gone.get(id), this);
				if (!content) continue;
				const next: TableRow = { ...content, index };
				const known = oldById.get(id);
				const row = known && deepEqual(known, next) ? known : next;
				if (old?.get(index) !== row) same = false;
				rows.set(index, row);
				byId.set(id, row);
			}
			if (old?.size !== rows.size) same = false;
			shown.set(scope, rows);
		}
		if (same) return [];
		this.#shown = shown;
		this.#byId = byId;
		return this.rows.put({ at: (index, groupKey) => shown.get(groupKey)?.get(index), byId: (id) => byId.get(id) });
	}

	#shift(position: RowPosition | null): RowPosition | null {
		if (!position) return null;
		const index = moveIndex(this.#splices, position.groupKey, position.index);
		return index === null ? null : { ...position, index };
	}
	/** From the places of the server to those with the own edits. */
	#translate(change: RevisionChange): Omit<RevisionChange, "from" | "to"> {
		const { windows, kept, pinned } = change;
		const places = placesOf(this.#layout);
		const at = (rowId: RowId, index: number | null, scope: Scope) => {
			const moved = index === null ? null : moveIndex(this.#splices, scope, index);
			if (moved !== null) return moved;
			// Placed by an own edit the server does not know yet.
			const place = places.get(rowId);
			return !place ? null : scope === undefined ? place.whole : place.groupKey === scope ? place.index : null;
		};
		const clamped = ({ from, to, groupKey }: WindowBounds) => {
			const size = sizeOf(this.#layout, groupKey);
			return { from: Math.min(from, size), to: Math.min(to, size), ...withKey(groupKey) };
		};
		return {
			...(windows && { windows: [...this.#wanted.values()].map(clamped) }),
			...(kept && {
				kept: kept.map(({ rows, ...list }) => ({
					...list,
					rows: rows.map(({ rowId, index }) => ({ rowId, index: at(rowId, index, list.groupKey) })),
				})),
			}),
			...(pinned && {
				pinned: {
					...pinned,
					index: at(pinned.rowId, pinned.index, pinned.groupKey),
					...(pinned.neighbour !== undefined && { neighbour: this.#shift(pinned.neighbour) }),
				},
			}),
		};
	}
}
