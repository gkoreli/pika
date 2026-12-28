/** The client half of a table: its schema, queries, edits, and undo, over the messages at the end of `table.ts`. */

import { fromBase64, newId } from "./encoding.ts";
import { deepEqual } from "./equal.ts";
import { singleCellOf, type TableItem } from "./local.ts";
import {
	ANY_FILE_FEATURE,
	type CellRange,
	type CellValue,
	type ColumnChangePreview,
	type ColumnId,
	type ColumnTarget,
	COPIES_FEATURE,
	type CsvExport,
	type CsvExportInfo,
	type CsvFormat,
	type CsvImport,
	type CsvPreview,
	type EditResult,
	EXPECTED_FEATURE,
	type ImportJob,
	isQueryLost,
	isStaleRevision,
	KEPT_PASTE_BYTES,
	type OpenRow,
	type PastedText,
	type RefusedEdit,
	type RowId,
	type RowTextSession,
	servesTables,
	staleRevision,
	TABLE_FEATURE,
	TABLE_LIMITS,
	type TableClientMessage,
	type TableEdit,
	type TableOp,
	type TableQuery,
	type TableQueryInput,
	type TableSchema,
	type TableServerMessage,
	type TableSession,
	type UndoResult,
	type WireEditResult,
	type WireRow,
	type WireUndoResult,
} from "./table.ts";
import { TableAnchors } from "./table-anchors.ts";
import { type Change, changesPlaces, createChange, isRangeEdit, Overlay, type RangeRows, type RowContent, type View } from "./table-overlay.ts";
import { type Fence, LiveQuery, type QueryHost, QuietStore, type Unnumbered } from "./table-query.ts";
import type { TableCsv } from "./table-csv.ts";
import { applySchemaOp } from "./table-schema.ts";
import { DocumentError, type JsonValue, type Store } from "./types.ts";

/** What the document session does for its table. */
export interface TableHost {
	/** The hello of this connection was answered, and the content is complete. */
	connected(): boolean;
	/** Set when the session was closed or rejected for good. */
	refusal(): DocumentError | undefined;
	send(message: TableClientMessage): void;
	sendNumbered(message: Unnumbered): number;
	call(message: Unnumbered): Promise<JsonValue | undefined>;
	/** Counts the item as unsaved (stored in the holder) and sends it when its turn comes. `replaces`: old entry removed in the same write. */
	enqueue(item: TableItem, replaces?: string): void;
	/** Takes back an item that was never sent. */
	drop(changeId: string): void;
	/** Whether this change may already have been sent on this or an earlier connection (single source of truth in the holder). */
	mayHaveBeenSent(changeId: string): boolean;
	/** Locally refuses a pending fenced item (stale revision, disconnect, or deleted table): returns it if it wrote a paste, otherwise drops it. */
	refusePending(changeId: string, error: DocumentError, edit?: RefusedEdit): void;
	openRowText(rowId: RowId): RowTextSession;
	readonly refusedEdits: Store<readonly RefusedEdit[]>;
	discardRefusedEdit(changeId: string): void;
	/** Lists the edit and stores it on this device. */
	keepRefused(edit: RefusedEdit): void;
	readonly csv: TableCsv;
	/** Sends unsent items, in order, as far as `outgoing` lets them. */
	deliver(): void;
}

interface Settling<T> {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(error: DocumentError): void;
}
/** Callers need not look at the result, so a rejection nobody takes is no error. */
function settling<T>(): Settling<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: DocumentError) => void;
	const promise = new Promise<T>((yes, no) => {
		[resolve, reject] = [yes, no];
	});
	promise.catch(() => {});
	return { promise, resolve, reject };
}

/** A change that `undo` or `redo` can take back. */
interface UndoStep {
	change: Change;
	/** The change was taken back before it was sent: make it again instead of reversing it. */
	dropped?: true;
	/** The step this one took back. */
	origin?: UndoStep;
}
interface PendingRead {
	seq: number;
	fence: Fence;
	range: CellRange;
	settle: Settling<{ rowId: RowId; values: CellValue[] }[]>;
}
type RowValue = Omit<RowContent, "moved" | "deleted"> | null | undefined;
interface LiveRow {
	rowId: RowId;
	/** Without any it stays until the server is told, so that it can be opened again before: the server answers only for new rows. */
	users: number;
	/** Null when the server says that it does not exist. */
	base: Omit<WireRow, "moved" | "deleted"> | null | undefined;
	live: boolean;
	store: QuietStore<RowValue>;
	/** What it was called when it was deleted: its text can still be written then. */
	lastTitle?: string | undefined;
}

type EditItem = Extract<TableItem, { ops: unknown }>;
const itemOf = ({ changeId, ops, paste }: Change): EditItem => ({ changeId, ops: [...ops], ...(paste && { paste }) });
/** Without a text that is too large to keep. */
function keptPaste(paste: PastedText): PastedText {
	const { text, ...size } = paste;
	const isKept = text !== undefined && text.length <= KEPT_PASTE_BYTES && new TextEncoder().encode(text).byteLength <= KEPT_PASTE_BYTES;
	return isKept ? paste : size;
}
/** Why it was refused, for its entry in `refusedEdits`. */
const reasonOf = (error: DocumentError): string => (isStaleRevision(error) || isQueryLost(error) ? "The rows moved in the meantime" : error.message);
const namesIn = (op: TableOp): (string | undefined)[] => {
	if (op.op === "column.add") return [op.column.name];
	if (op.op === "view.add") return [op.view.name];
	if (op.op === "option.add") return op.options.map(({ name }) => name);
	return op.op === "column.update" || op.op === "option.update" || op.op === "view.update" ? [op.name] : [];
};
/** Undefined when it wrote no value and no name, as a deletion. A paste over a range names no rows, and is listed all the same. */
export function refusedEdit({ changeId, ops, paste }: EditItem, message: string): RefusedEdit | undefined {
	const rows = ops.flatMap((op) => (op.op === "cells.set" || op.op === "rows.insert" ? op.rows : [])).flatMap(({ rowId, cells }) => {
		const written = Object.entries(cells).filter(([, value]) => value !== null);
		return written.length > 0 ? [{ rowId, cells: Object.fromEntries(written) }] : [];
	});
	const names = ops.flatMap(namesIn).filter((name) => name !== undefined);
	return paste || rows.length + names.length > 0 ? { changeId, message, rows, ...(names.length > 0 && { names }), ...(paste && { paste }) } : undefined;
}
/** A view that has all that is confirmed. */
const UNCONFIRMED: View = { live: true };
const expects = (op: TableOp) => op.op === "cells.set" && op.rows.some(({ expected }) => expected !== undefined);
const copiesPages = (op: TableOp) => op.op === "rows.insert" && op.rows.some(({ pageOf }) => pageOf !== undefined);
/** What a server can lack, and an old version never has: nothing is added to it. */
const ADDITIONS: ReadonlySet<string> = new Set([ANY_FILE_FEATURE, EXPECTED_FEATURE, COPIES_FEATURE]);
const offline = () => new DocumentError("unavailable", "This needs a connection to the server");
const refused = (error: DocumentError): EditResult => ({ ok: false, error, refused: [] });

export class LiveTable implements TableSession, QueryHost {
	readonly supported = new QuietStore<boolean | undefined>(undefined);
	readonly schema = new QuietStore<TableSchema | undefined>(undefined);
	readonly takesAnyFile = new QuietStore(false);
	readonly checksExpected = new QuietStore(false);
	readonly copiesPages = new QuietStore(false);
	readonly canUndo = new QuietStore(false);
	readonly canRedo = new QuietStore(false);
	readonly overlay: Overlay;
	readonly anchors: TableAnchors;

	readonly refusedEdits: Store<readonly RefusedEdit[]>;
	readonly #host: TableHost;
	/** Before the number of a query, so that those of old versions have ids of their own. */
	readonly #prefix: string;
	/** Old versions that are open, on the same connection. */
	#versions = new Set<LiveTable>();
	#versionCount = 0;
	#serverSchema: TableSchema | undefined;
	#queries = new Map<string, LiveQuery>();
	#rows = new Map<RowId, LiveRow>();
	#rowsChanged = false;
	/** By change id. */
	#edits = new Map<string, Settling<EditResult>>();
	#reversals = new Map<string, Settling<UndoResult>>();
	#fences = new Map<Change, Fence[]>();
	/** Edits with ranges that were sent, with the revisions of the server they name. */
	#ranges = new Map<Change, { query: LiveQuery; revision: string }[]>();
	#reads: PendingRead[] = [];
	#undo: UndoStep[] = [];
	#redo: UndoStep[] = [];
	#seq = 0;
	#queryCount = 0;
	#later = false;
	#closed = false;
	#imports = new Set<ImportJob>();

	constructor(host: TableHost, prefix = "q") {
		this.#host = host;
		this.overlay = new Overlay((changeId) => host.mayHaveBeenSent(changeId));
		this.refusedEdits = host.refusedEdits;
		this.#prefix = prefix;
		this.anchors = new TableAnchors({
			schema: this.schema.get,
			loaded: (rowId) => this.#loaded(rowId),
			exists: (rowId) => this.#exists(rowId),
			later: () => this.later(),
		});
	}

	// ------------------------------------------------------------------ for the queries

	usable(): boolean {
		return !this.#closed && this.#host.connected() && this.supported.get() === true;
	}
	refusal(): DocumentError | undefined {
		return (
			this.#host.refusal() ??
			(this.supported.get() === false ? new DocumentError("unavailable", "This server does not serve tables") : undefined)
		);
	}
	presentSchema(): TableSchema | undefined {
		return this.schema.get();
	}
	send(message: TableClientMessage): void {
		this.#host.send(message);
	}
	sendNumbered(message: Unnumbered): number {
		return this.#host.sendNumbered(message);
	}
	call(message: Unnumbered): Promise<JsonValue | undefined> {
		return this.usable() ? this.#host.call(message) : Promise.reject(this.refusal() ?? offline());
	}
	rangeWaits(query: LiveQuery): boolean {
		return query.fences.size > 0;
	}
	placesWait(): boolean {
		return this.overlay.unconfirmed().some(changesPlaces);
	}
	closed(query: LiveQuery): void {
		this.#queries.delete(query.id);
		for (const fence of query.fences) fence.stale = true;
		this.overlay.arrived(query);
		this.refresh([]);
	}
	later(): void {
		if (this.#later) return;
		this.#later = true;
		queueMicrotask(() => {
			this.#later = false;
			this.#flush();
		});
	}
	/** Edits first, so that whatever is asked for has them. */
	#flush(): void {
		if (!this.usable()) return;
		this.#host.deliver();
		this.#sendReads();
		for (const query of [...this.#queries.values()]) query.flush();
		if (this.#rowsChanged) {
			this.#rowsChanged = false;
			this.#dropClosedRows();
			this.send({ t: "table.open_rows", rowIds: [...this.#rows.keys()] });
		}
		const addresses = this.anchors.questions();
		if (addresses.length > 0) this.send({ t: "table.anchors", addresses });
	}

	#dropClosedRows(): void {
		for (const row of [...this.#rows.values()]) {
			if (row.users > 0) continue;
			this.#rows.delete(row.rowId);
			this.overlay.arrived(row);
		}
	}

	/** Brings all stores up to date, then tells the listeners: whoever looks sees one state. */
	refresh(queries: Iterable<LiveQuery> = this.#queries.values()): void {
		const listeners = [...this.#renderSchema()];
		for (const query of queries) listeners.push(...query.render());
		for (const row of this.#rows.values()) listeners.push(...this.#renderRow(row));
		listeners.push(...this.#renderUndo());
		for (const listener of listeners) listener();
		this.anchors.changed();
		this.#refuseStale();
	}
	#renderSchema(): (() => void)[] {
		const server = this.#serverSchema;
		if (!server) return [];
		const shown = this.schema.get();
		let next = server;
		for (const { ops } of this.#effective()) next = ops.reduce(applySchemaOp, next);
		// It names what is shown here, and grows also when an edit is taken back.
		if (shown && deepEqual({ ...shown, revision: 0 }, { ...next, revision: 0 })) return [];
		return this.schema.put({ ...next, revision: Math.max(next.revision, (shown?.revision ?? -1) + 1) });
	}
	/** Unconfirmed edits that no unconfirmed undo takes back. */
	#effective(): Change[] {
		const skipped = new Set<Change>();
		const changes = this.overlay.unconfirmed();
		for (const change of [...changes].reverse()) if (change.paired && !skipped.has(change)) skipped.add(change).add(change.paired);
		return changes.filter((change) => !skipped.has(change));
	}
	#renderRow(row: LiveRow): (() => void)[] {
		const { rowId, base, store } = row;
		const exists = this.overlay.exists(rowId, row);
		let next: RowValue = this.overlay.content(rowId, base ?? undefined, row);
		if (exists === false || (!next && base === null)) next = null;
		const shown = store.get();
		if (shown && next === null) row.lastTitle = this.#titleIn(shown);
		return store.put(shown && next && deepEqual(shown, next) ? shown : next);
	}
	#renderUndo(): (() => void)[] {
		const can = (step: UndoStep | undefined) =>
			step !== undefined && !this.refusal() && (step.dropped === true || this.#isPending(step.change) || this.usable());
		return [...this.canUndo.put(can(this.#undo.at(-1))), ...this.canRedo.put(can(this.#redo.at(-1)))];
	}

	#loaded(rowId: RowId): { row: RowContent; index: number } | undefined {
		for (const query of this.#queries.values()) {
			const row = query.rowById(rowId);
			if (row) return { row, index: row.index };
		}
		const row = this.#rows.get(rowId)?.store.get();
		return row ? { row, index: 0 } : undefined;
	}
	#exists(rowId: RowId): boolean | undefined {
		const answer = this.overlay.exists(rowId, UNCONFIRMED);
		return answer ?? (this.#rows.get(rowId)?.store.get() === null ? false : undefined);
	}

	// ------------------------------------------------------------------ what the document session tells

	/** Every message of the connection up to its end is in this order: hello, connected, received…, disconnected. */
	hello(message: { features?: readonly string[] }): void {
		const has = (feature: string) => message.features?.includes(feature) ?? false;
		const listeners = [...this.supported.put(servesTables(message)), ...this.takesAnyFile.put(has(ANY_FILE_FEATURE)), ...this.checksExpected.put(has(EXPECTED_FEATURE)), ...this.copiesPages.put(has(COPIES_FEATURE))];
		this.#tell(listeners);
		const features = message.features?.filter((feature) => !ADDITIONS.has(feature));
		for (const version of this.#versions) version.hello({ ...(features && { features }) });
	}
	connected(): void {
		if (this.supported.get() === false) return this.#fail(this.refusal()!);
		this.#rowsChanged = this.#rows.size > 0;
		this.#flush();
		this.refresh([]);
		for (const version of this.#versions) version.connected();
	}
	disconnected(error: DocumentError = offline()): void {
		for (const version of this.#versions) version.disconnected(error);
		for (const query of this.#queries.values()) query.disconnected();
		this.#dropClosedRows();
		for (const row of this.#rows.values()) row.live = false;
		this.anchors.disconnected();
		for (const read of this.#reads.splice(0)) this.#endRead(read, offline());
		// Only the server knows the rows of a range, and the revision is gone. One that was sent is repeated to learn its fate.
		for (const change of [...this.#fences.keys()]) {
			this.#host.refusePending(change.changeId, error, change.paste ? refusedEdit(itemOf(change), reasonOf(error)) : undefined);
			this.#refuse(change, error);
		}
		this.refresh([]);
	}
	/** No connection comes any more. The edits stay visible, and stay counted as unsaved. */
	rejected(error: DocumentError): void {
		for (const version of this.#versions) version.rejected(error);
		this.disconnected(error);
		for (const [changeId, edit] of this.#edits) if (this.overlay.find(changeId)) edit.resolve({ ok: false, error, refused: [], waits: true });
		for (const reversal of this.#reversals.values()) reversal.reject(error);
		this.#fail(error);
	}
	leave(): void {
		const error = new DocumentError("unavailable", "The table was left before the answer");
		for (const edit of this.#edits.values()) edit.resolve({ ok: false, error, refused: [], waits: true });
		this.#edits.clear();
	}
	#fail(error: DocumentError): void {
		for (const query of [...this.#queries.values()]) query.fail(error);
		this.refresh([]);
	}
	close(error: DocumentError): void {
		this.#closed = true;
		for (const version of this.#versions) version.close(error);
		for (const job of this.#imports) job.cancel();
		for (const query of this.#queries.values()) query.end(error);
		for (const read of this.#reads.splice(0)) read.settle.reject(error);
		for (const pending of [...this.#edits.values(), ...this.#reversals.values()]) pending.reject(error);
	}

	receive(message: TableServerMessage): void {
		if ("q" in message) {
			this.#queries.get(message.q)?.receive(message);
			for (const version of this.#versions) version.receive(message);
			return;
		}
		if (message.t === "table.schema") {
			this.#serverSchema = message.schema;
			// The group of a row can depend on it.
			this.refresh();
		} else if (message.t === "table.row") {
			const row = this.#rows.get(message.rowId);
			if (!row) return;
			row.base = message.row;
			row.live = true;
			this.overlay.arrived(row);
			this.refresh([]);
		} else if (message.t === "table.anchors") this.anchors.receive(message.places);
	}
	/** True when the number belonged to a subscription. */
	nacked(n: number, error: DocumentError): boolean {
		return [...this.#queries.values(), ...this.#versions].some((asked) =>
			asked instanceof LiveTable ? asked.nacked(n, error) : asked.refused(n, error),
		);
	}

	/** Drops unconfirmed overlay edits no longer owned by this session's holder (e.g. claimed by another window after bfcache/conflict). */
	releaseUnowned(ownedChangeIds: ReadonlySet<string>): boolean {
		const orphaned = this.overlay.unconfirmed().filter((change) => !ownedChangeIds.has(change.changeId));
		if (orphaned.length === 0) return false;
		const error = new DocumentError("unavailable", "Another window took over this edit");
		for (const change of orphaned) {
			this.overlay.remove(change);
			this.#endFences(change);
			this.#ranges.delete(change);
			this.#undo = this.#undo.filter((step) => step.change !== change);
			this.#redo = this.#redo.filter((step) => step.change.paired !== change);
			this.#edits.get(change.changeId)?.resolve({ ok: false, error, refused: [], waits: true });
			this.#edits.delete(change.changeId);
			this.#reversals.get(change.changeId)?.reject(error);
			this.#reversals.delete(change.changeId);
		}
		this.refresh();
		return true;
	}

	/** Edits of an earlier visit that the server has not confirmed. */
	restore(items: readonly TableItem[]): void {
		[...items].reverse().forEach((item, i) => {
			this.overlay.add(this.#create({ ...item, seq: -1 - i }), true);
		});
		this.refresh();
	}

	/** Why this server must not get the item: it would write without comparing, or leave out the pages. */
	unsendable(item: TableItem): DocumentError | undefined {
		if (!("ops" in item)) return undefined;
		if (!this.checksExpected.get() && item.ops.some(expects)) return new DocumentError("unavailable", "This server cannot check that a cell still has the expected value, so the edit was not sent to it");
		if (!this.copiesPages.get() && item.ops.some(copiesPages)) return new DocumentError("unavailable", "This server cannot copy the pages of rows, so the edit was not sent to it");
		return undefined;
	}
	/** The message for an unsent item; "wait" when it and all behind it must wait. */
	outgoing(item: TableItem, n: number): TableClientMessage | "wait" {
		const change = this.overlay.find(item.changeId);
		if (!change) throw new Error(`table change ${item.changeId} is unsaved but unknown`);
		// A range that was read first must not see this edit.
		if (this.#reads.some((read) => read.seq < change.seq)) return "wait";
		if ("target" in item) {
			return { t: "table.reverse", n, changeId: item.changeId, target: item.target };
		}
		const fences = this.#fences.get(change);
		if (fences) {
			if (this.#behindEdits(change.seq) || fences.some(({ query }) => query.serverRevision() === undefined)) return "wait";
			this.#endFences(change);
			this.#ranges.set(change, fences.map(({ query }) => ({ query, revision: query.serverRevision()! })));
			// Kept in the item: a repetition after a lost connection must ask for the same.
			item.ops = item.ops.map((op) => (isRangeEdit(op) ? ({ ...op, range: this.#serverRange(op.range) } as TableOp) : op));
		}
		return { t: "table.edit", n, changeId: item.changeId, ops: item.ops };
	}
	#behindEdits(seq: number): boolean {
		return this.overlay.unconfirmed().some((change) => change.seq < seq);
	}
	#serverRange<R extends { queryId: string; revision: string }>(range: R): R {
		return { ...range, revision: this.#queries.get(range.queryId)!.serverRevision()! };
	}

	/** True when a `query_lost` refusal can repeat the same change on this connection without leaving the outbox. */
	willRepeat(changeId: string, error?: DocumentError): boolean {
		if (!isQueryLost(error)) return false;
		const change = this.overlay.find(changeId);
		if (!change) return false;
		return this.#canRepeat(change.seq, this.#ranges.get(change) ?? []);
	}
	/** What a refused edit wrote: pastes, single-cell edits (even while the grid is open), and anything nobody waits for. */
	unheard(item: TableItem, answer: JsonValue | undefined, error?: DocumentError): RefusedEdit | undefined {
		const result = answer as unknown as WireEditResult | undefined;
		if (!("ops" in item) || (!error && result?.ok !== false)) return undefined;
		if (!item.paste && !singleCellOf(item) && this.#edits.has(item.changeId)) return undefined;
		const refusal = result?.ok === false ? (result.refused[0]?.message ?? result.message) : undefined;
		return refusedEdit(item, refusal ?? reasonOf(error!));
	}
	/** The answer to an item. */
	settled(changeId: string, answer: JsonValue | undefined, error?: DocumentError): void {
		const change = this.overlay.find(changeId);
		if (!change) throw new Error(`table change ${changeId} was answered twice`);
		const ranges = this.#ranges.get(change) ?? [];
		this.#ranges.delete(change);
		if (isQueryLost(error)) {
			if (this.#canRepeat(change.seq, ranges)) return this.#repeat(change, ranges);
			for (const { query } of ranges) query.lost();
		}
		if (change.target !== undefined) this.#reversed(change, answer as unknown as WireUndoResult, error);
		else {
			const result = answer as unknown as WireEditResult;
			if (error) this.#refuse(change, this.#stale(error, change));
			else if (!result.ok) this.#refuse(change, new DocumentError(result.error, result.message), result.refused);
			else {
				this.overlay.confirm(change, this.#views());
				delete change.paste;
				this.#edits.get(changeId)?.resolve({ ok: true, changeId, rows: result.rows });
				this.#edits.delete(changeId);
			}
		}
		for (const query of this.#queries.values()) query.answered(change);
		this.refresh();
		this.later();
	}
	/**
	 * The server forgot the query before it did what names it. It can be asked again when the places here are still those it was asked for,
	 * and nothing was done since that it must not write over or read. Whether they are still right, the new subscription says.
	 */
	#canRepeat(seq: number, ranges: readonly { query: LiveQuery; revision: string }[]): boolean {
		const known = ranges.length > 0 && ranges.every(({ query, revision }) => this.#queries.get(query.id) === query && query.knownRevision() === revision);
		return known && this.overlay.unconfirmed().every((other) => other.seq <= seq || (other.ops.length > 0 && other.ops.every(isRangeEdit)));
	}
	/** With the same id, staying pending in its original place in the outbox so later ranges stay behind it. */
	#repeat(change: Change, ranges: readonly { query: LiveQuery }[]): void {
		const fences = ranges.map(({ query }): Fence => ({ seq: change.seq, query, stale: false }));
		this.#fences.set(change, fences);
		for (const fence of fences) {
			fence.query.fences.add(fence);
			fence.query.lost();
		}
		this.refresh();
	}
	#views(): (LiveQuery | LiveRow)[] {
		return [...this.#queries.values(), ...this.#rows.values()];
	}
	#refuse(change: Change, error: DocumentError, rows: Extract<EditResult, { ok: false }>["refused"] = []): void {
		this.overlay.remove(change);
		this.#endFences(change);
		// Not when the answer of the server listed it already: this is for what only this client refused.
		if (change.paste && !this.refusedEdits.get().some(({ changeId }) => changeId === change.changeId)) this.#keepPaste(itemOf(change), error);
		this.#undo = this.#undo.filter((step) => step.change !== change);
		// Undoing and doing again what never happened would do nothing.
		this.#redo = this.#redo.filter((step) => step.change.paired !== change);
		this.#edits.get(change.changeId)?.resolve({ ok: false, error, refused: rows });
		this.#edits.delete(change.changeId);
	}
	#keepPaste(item: EditItem, error: DocumentError): void {
		this.#host.keepRefused(refusedEdit(item, reasonOf(error))!);
	}
	/** The server's name of the revision means nothing to the caller. */
	#stale(error: DocumentError, change: Change): DocumentError {
		if (!isStaleRevision(error) && !isQueryLost(error)) return error;
		const range = change.ops.find(isRangeEdit)?.range;
		return staleRevision((range && this.#queries.get(range.queryId)?.state.get().revision) ?? "");
	}

	// ------------------------------------------------------------------ queries, rows, and questions

	#check(): void {
		const refusal = this.refusal();
		if (refusal) throw refusal;
	}
	openQuery(input: TableQueryInput): TableQuery {
		if (this.#queries.size >= TABLE_LIMITS.queriesPerConnection) {
			throw new DocumentError("too_large", `At most ${TABLE_LIMITS.queriesPerConnection} queries can be open`, {
				limit: TABLE_LIMITS.queriesPerConnection,
			});
		}
		const query = new LiveQuery(`${this.#prefix}${++this.#queryCount}`, input, this);
		this.#queries.set(query.id, query);
		const refusal = this.refusal();
		if (refusal) query.fail(refusal);
		this.later();
		return query;
	}

	openRow(rowId: RowId): OpenRow {
		let row = this.#rows.get(rowId);
		if (!row?.users && [...this.#rows.values()].filter((other) => other.users > 0).length >= TABLE_LIMITS.openRows) {
			throw new DocumentError("too_large", `At most ${TABLE_LIMITS.openRows} rows can be open`, { limit: TABLE_LIMITS.openRows });
		}
		if (!row) {
			row = { rowId, users: 0, base: undefined, live: false, store: new QuietStore<RowValue>(undefined) };
			this.#rows.set(rowId, row);
			this.#renderRow(row);
			this.#rowsChanged = true;
			this.later();
		}
		const open = row;
		open.users++;
		let closed = false;
		return {
			row: open.store,
			close: () => {
				if (closed) return;
				closed = true;
				if (--open.users > 0) return;
				// A new connection gets the whole list.
				if (!this.usable()) return this.#dropClosedRows();
				this.#rowsChanged = true;
				this.later();
			},
		};
	}

	openRowText(rowId: RowId): RowTextSession {
		this.#check();
		return this.#host.openRowText(rowId);
	}
	discardRefusedEdit(changeId: string): void {
		this.#host.discardRefusedEdit(changeId);
	}
	#titleColumn(): ColumnId | undefined {
		const schema = this.schema.get();
		return schema?.columns.find(({ id, type }) => id === schema.primaryColumnId && type === "text")?.id;
	}
	/** What the row is called, or was before it was deleted, if it is loaded and has a text in the primary column. */
	titleOf(rowId: RowId): string | undefined {
		const loaded = this.#loaded(rowId);
		return loaded ? this.#titleIn(loaded.row) : this.#rows.get(rowId)?.lastTitle;
	}
	#titleIn({ cells }: Pick<RowContent, "cells">): string | undefined {
		const primary = this.#titleColumn();
		const title = primary && cells[primary];
		return typeof title === "string" ? title : undefined;
	}

	#fence(range: Omit<CellRange, "columnIds">, seq: number): Fence {
		const query = this.#queries.get(range.queryId);
		if (!query) throw new DocumentError("not_found", "The query is not open");
		const { revision } = query.state.get();
		if (range.revision !== revision) throw staleRevision(revision);
		return { seq, query, stale: false };
	}
	#endFences(change: Change): void {
		for (const fence of this.#fences.get(change) ?? []) fence.query.fences.delete(fence);
		this.#fences.delete(change);
	}
	async readRange(range: CellRange): Promise<{ rowId: RowId; values: CellValue[] }[]> {
		if (!this.usable()) throw this.refusal() ?? offline();
		const seq = ++this.#seq;
		const read: PendingRead = { seq, range, fence: this.#fence(range, seq), settle: settling() };
		read.fence.query.fences.add(read.fence);
		this.#reads.push(read);
		this.#sendReads();
		return read.settle.promise;
	}
	#endRead(read: PendingRead, error?: DocumentError): void {
		read.fence.query.fences.delete(read.fence);
		if (error) read.settle.reject(error);
	}
	#sendReads(): void {
		for (let read = this.#reads[0]; read; read = this.#reads[0]) {
			const { query } = read.fence;
			if (!this.usable() || this.#behindEdits(read.seq) || query.serverRevision() === undefined) return;
			const { settle } = read;
			const range = this.#serverRange(read.range);
			this.#reads.shift();
			this.#endRead(read);
			this.#host.call({ t: "table.read", range }).then(
				(answer) => settle.resolve(answer as unknown as { rowId: RowId; values: CellValue[] }[]),
				(error: DocumentError) => {
					const lost = isQueryLost(error);
					if (lost) query.lost();
					if (lost && this.usable() && this.#canRepeat(read.seq, [{ query, revision: range.revision }])) {
						query.fences.add(read.fence);
						this.#reads = [...this.#reads, read].sort((a, b) => a.seq - b.seq);
						this.later();
					} else settle.reject(lost || isStaleRevision(error) ? staleRevision(query.state.get().revision) : error);
				},
			);
			this.#host.deliver();
			query.schedule();
		}
	}
	/** Ranges whose rows moved while they waited. */
	#refuseStale(): void {
		const present = (fence: Fence) => staleRevision(fence.query.state.get().revision);
		for (const read of this.#reads.filter(({ fence }) => fence.stale)) {
			this.#reads = this.#reads.filter((r) => r !== read);
			this.#endRead(read, present(read.fence));
		}
		for (const [change, fences] of [...this.#fences]) {
			const stale = fences.find((fence) => fence.stale);
			if (!stale || !this.#fences.has(change)) continue;
			const error = present(stale);
			this.#host.refusePending(change.changeId, error, change.paste ? refusedEdit(itemOf(change), reasonOf(error)) : undefined);
			this.#refuse(change, error);
			this.refresh();
			this.later();
		}
	}

	async previewColumnChange(columnId: ColumnId, next: ColumnTarget): Promise<ColumnChangePreview> {
		return (await this.call({ t: "table.preview", columnId, next })) as unknown as ColumnChangePreview;
	}
	async inspectCsvExport({ query }: Pick<CsvExport, "query">): Promise<CsvExportInfo> {
		return (await this.call({ t: "table.inspect_export", ...(query && { query }) })) as unknown as CsvExportInfo;
	}

	/** Queries on an old version, over this connection. `refuse` answers everything that would change something. */
	async openVersion(versionId: string, refuse: () => never): Promise<{ table: TableSession; readPage(rowId: RowId): Promise<Uint8Array | undefined>; close(): void }> {
		const schema = (await this.call({ t: "table.version_schema", versionId })) as unknown as TableSchema;
		const version = new LiveTable(versionHost(this.#host, versionId, refuse), `v${++this.#versionCount}.`);
		version.receive({ t: "table.schema", schema });
		version.hello({ features: [TABLE_FEATURE] });
		this.#versions.add(version);
		const refuseLater = async () => refuse();
		const absent = (what: string) => (): never => {
			throw new DocumentError("unavailable", `${what} of an old version cannot be opened; its queries have the cells`);
		};
		const table = Object.assign(version, {
			edit: refuse,
			undo: refuseLater,
			redo: refuseLater,
			previewColumnChange: refuseLater,
			previewCsv: refuseLater,
			importCsv: refuse,
			openRow: absent("A single row"),
			exportCsv: absent("The export"),
			inspectCsvExport: async () => absent("The export")(),
		});
		return {
			table,
			readPage: async (rowId) => {
				const state = (await this.call({ t: "table.version_page", versionId, rowId })) as string | null;
				return state === null ? undefined : fromBase64(state);
			},
			close: () => {
				if (!this.#versions.delete(version)) return;
				for (const query of [...version.#queries.values()]) query.close();
				version.close(new DocumentError("unavailable", "The version was closed"));
			},
		};
	}

	// ------------------------------------------------------------------ edits

	#create(input: { changeId: string; seq: number; ops?: readonly TableOp[]; paste?: PastedText; target?: string; paired?: Change }): Change {
		const rowsOf: RangeRows = ({ queryId, from, to, groupKey }) => {
			const query = this.#queries.get(queryId);
			if (!query) throw new DocumentError("not_found", "The query is not open");
			const rows = new Map<number, RowContent>();
			for (const [index, row] of query.rowsIn(from, to, groupKey)) rows.set(index - from, row);
			return { view: query, rows };
		};
		return createChange(input, rowsOf, (rowId) => this.#loaded(rowId)?.row);
	}

	edit(ops: TableOp[], { paste: pasted, changeId: givenId, replaces }: { paste?: PastedText; changeId?: string; replaces?: string } = {}): TableEdit {
		this.#check();
		if (ops.length === 0) throw new DocumentError("invalid_request", "An edit needs at least one operation");
		const changeId = givenId ?? newId("chg");
		const paste = pasted && keptPaste(pasted);
		const refuse = (error: DocumentError): TableEdit => {
			if (paste) this.#keepPaste({ changeId, ops, paste }, error);
			return { changeId, result: Promise.resolve(refused(error)) };
		};
		const unsendable = this.unsendable({ changeId, ops });
		if (unsendable) return refuse(this.supported.get() ? unsendable : offline());
		const seq = ++this.#seq;
		const ranges = ops.filter(isRangeEdit);
		let fences: Fence[] = [];
		if (ranges.length > 0) {
			try {
				if (!this.usable()) throw offline();
				fences = ranges.map((op) => this.#fence(op.range, seq));
			} catch (error) {
				if (!(error instanceof DocumentError)) throw error;
				return refuse(error);
			}
		}
		this.#redo = [];
		return { changeId, result: this.#perform(this.#create({ changeId, seq, ops, ...(paste && { paste }) }), fences, replaces) };
	}
	#perform(change: Change, fences: Fence[], replaces?: string): Promise<EditResult> {
		const settle = settling<EditResult>();
		this.#edits.set(change.changeId, settle);
		this.#undo.push({ change });
		this.overlay.add(change);
		if (fences.length > 0) {
			this.#fences.set(change, fences);
			for (const fence of fences) fence.query.fences.add(fence);
		}
		this.#host.enqueue(itemOf(change), replaces);
		this.refresh();
		return settle.promise;
	}

	#isPending(change: Change): boolean {
		return !change.confirmed && this.overlay.find(change.changeId) === change;
	}
	undo(): Promise<UndoResult> {
		return this.#takeBack(this.#undo, this.#redo);
	}
	redo(): Promise<UndoResult> {
		return this.#takeBack(this.#redo, this.#undo);
	}
	async #takeBack(from: UndoStep[], to: UndoStep[]): Promise<UndoResult> {
		this.#check();
		const step = from.at(-1);
		if (!step) throw new DocumentError("invalid_request", "There is nothing to take back");
		const { change } = step;
		if (step.dropped) {
			from.pop();
			// A new id: the edit is a new one for the server.
			const again = this.#create({ changeId: newId("chg"), seq: ++this.#seq, ops: change.ops, ...(change.paste && { paste: change.paste }) });
			const result = await this.#perform(again, []);
			return { changeId: again.changeId, undone: result.ok ? result.rows : 0, refused: result.ok ? [] : result.refused };
		}
		const pending = this.#isPending(change);
		if (pending && !this.#host.mayHaveBeenSent(change.changeId)) {
			from.pop();
			if (step.origin) to.push(step.origin);
			// The revision of a range is gone when it could be done again.
			else if (!change.ops.some(isRangeEdit)) to.push({ change, dropped: true });
			return this.#forget(change);
		}
		if (!pending && !this.usable()) throw offline();
		from.pop();
		const changeId = newId("chg");
		const reversal = this.#create({ changeId, seq: ++this.#seq, target: change.changeId, ...(pending && { paired: change }) });
		to.push({ change: reversal, origin: step });
		const settle = settling<UndoResult>();
		this.#reversals.set(changeId, settle);
		this.overlay.add(reversal);
		this.#host.enqueue({ changeId, target: change.changeId });
		this.refresh();
		return settle.promise;
	}
	/** An edit the server never got is simply gone. */
	#forget(change: Change): UndoResult {
		this.overlay.remove(change);
		this.#endFences(change);
		this.#host.drop(change.changeId);
		const result = { changeId: change.changeId, undone: 0, refused: [] };
		this.#edits.get(change.changeId)?.resolve({ ok: true, changeId: change.changeId, rows: 0 });
		this.#edits.delete(change.changeId);
		this.#reversals.get(change.changeId)?.resolve(result);
		this.#reversals.delete(change.changeId);
		this.refresh();
		this.later();
		return { ...result, undone: new Set([...change.cells.keys(), ...change.inserted.keys(), ...change.deleted]).size };
	}
	#reversed(change: Change, answer: WireUndoResult, error: DocumentError | undefined): void {
		const settle = this.#reversals.get(change.changeId);
		this.#reversals.delete(change.changeId);
		if (!error) {
			this.overlay.confirm(change, this.#views());
			settle?.resolve(answer);
			return;
		}
		this.overlay.remove(change);
		// The change is still there, but cannot be taken back, and the steps before it may be older still.
		const without = (steps: UndoStep[]) => steps.filter((step) => step.change !== change);
		[this.#undo, this.#redo] = error.code === "history_expired" ? [[], []] : [without(this.#undo), without(this.#redo)];
		settle?.reject(error);
	}

	// ------------------------------------------------------------------ CSV

	/** It goes over HTTP, but the feature of the live connection says whether the server has it. */
	#requireCsv(): TableCsv {
		this.#check();
		if (this.supported.get() !== true) throw offline();
		return this.#host.csv;
	}
	async previewCsv(start: Uint8Array, format: Partial<CsvFormat> = {}): Promise<CsvPreview> {
		return this.#requireCsv().preview(start, format);
	}
	importCsv(input: CsvImport): ImportJob {
		const job = this.#requireCsv().import(input, ({ changeId }) => {
			// One step to undo, as an edit.
			const change = this.#create({ changeId, seq: ++this.#seq });
			change.confirmed = true;
			this.#undo.push({ change });
			this.#redo = [];
			this.refresh([]);
		});
		this.#imports.add(job);
		const forget = () => void this.#imports.delete(job);
		job.result.then(forget, forget);
		return job;
	}
	exportCsv(input: CsvExport): AsyncIterable<Uint8Array> {
		return this.#requireCsv().export(input);
	}

	#tell(listeners: (() => void)[]): void {
		for (const listener of listeners) listener();
	}
}

/** The connection of the present table, for an old version of it. */
function versionHost(host: TableHost, versionId: string, refuse: () => never): TableHost {
	return {
		connected: host.connected,
		refusal: host.refusal,
		send: host.send,
		sendNumbered: (message) => host.sendNumbered(message.t === "table.subscribe" ? { ...message, t: "table.version_subscribe", versionId } : message),
		call: host.call,
		enqueue: refuse,
		drop: refuse,
		mayHaveBeenSent: () => false,
		refusePending: refuse,
		openRowText: refuse,
		refusedEdits: new QuietStore<readonly RefusedEdit[]>([]),
		discardRefusedEdit: refuse,
		keepRefused: refuse,
		csv: host.csv,
		deliver() {},
	};
}
