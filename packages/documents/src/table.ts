/**
 * The contract of table documents: data, the client's `TableSession`, what agents ask and get, anchors, and wire messages.
 * Types, constants, and pure functions only. What a cell value means (parse, format, order) is in `@pika/docs-table`.
 */
import type { DocumentSession } from "./client.ts";
import { byteLength } from "./encoding.ts";
import type { AgentOp } from "./module.ts";
import {
	type AnchorResolution,
	type AssetRef,
	type Author,
	type Conflict,
	DOCUMENT_LIMITS,
	type DocAnchor,
	DocumentError,
	type DocumentErrorCode,
	type JsonObject,
	type JsonValue,
	type Store,
} from "./types.ts";

// -------------------------------------------------------------------- limits

export const TABLE_LIMITS = {
	/** Measured in a local Durable Object with 100,000 rows and 30 columns. */
	rows: 100_000,
	columns: 60,
	optionsPerColumn: 500,
	/** UTF-8 bytes of the JSON of one cell. */
	cellBytes: 32 * 1024,
	/** Rows one edit of an agent names one by one. */
	rowsPerEdit: 1_000,
	/** The same for the owner, as in a paste. `editBytes` can be reached first. */
	ownerRowsPerEdit: 10_000,
	/** JSON of the operations of one edit. */
	editBytes: 8 * 1024 * 1024,
	/** Pages that one edit copies, together, as the copies are stored. */
	copiedPageBytes: 8 * 1024 * 1024,
	/** Rows of one `range.set` or `readRange`. The other range operations cover the whole table, since only the range travels. */
	rowsPerRange: 10_000,
	/** Rows of one window. */
	windowRows: 500,
	queriesPerConnection: 8,
	/** Of all connections together: each keeps its order of rows in memory. */
	queriesPerDocument: 20,
	/** `openRow` at the same time. */
	openRows: 8,
	/** Rows of one answer to an agent. */
	agentRows: 500,
	groups: 1_000,
	/** The server may stop counting the changes that wait here. */
	waitingCount: 1_000,
	/** Row ids `keepInView` hands over per list. */
	keptRows: 200,

	/** Settled. */
	views: 100,
	nameChars: 200,
	valuesPerCell: 100,
	filesPerCell: 20,
	filterConditions: 50,
	filterDepth: 5,
	sorts: 10,
	importBytes: 64 * 1024 * 1024,
} as const;

/** The session applies the changes of others at most this often per query. */
export const APPLY_INTERVAL_MS = 500;

// -------------------------------------------------------------------- ids and values

/** Ids match `TABLE_ID`; clients make them with `newId("row" | "col" | "opt" | "viw")`. They never change and are never used again. */
export type RowId = string;
export type ColumnId = string;
export type OptionId = string;
export type ViewId = string;
export const TABLE_ID = /^[A-Za-z0-9_-]{4,64}$/;

/** The column types this build knows. Readers must tolerate others: such a column is shown, but not edited. */
export const COLUMN_TYPES = [
	"text",
	"number",
	"select",
	"multi_select",
	"date",
	"checkbox",
	"link",
	"file",
	"created_time",
	"created_by",
	"edited_time",
	"edited_by",
] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];
/** Filled in by the server. No edit may set them. */
export type AutomaticColumnType = "created_time" | "created_by" | "edited_time" | "edited_by";

/**
 * A calendar date `2026-03-04`, or a date with a wall-clock time `2026-03-04T14:30`, `…:15`, or `…:15.250`. It names no time zone and
 * is never shifted. Seconds and milliseconds are left out when they are zero, so that equal times are equal strings.
 */
export type DateText = string;
export type DateValue = {
	start: DateText;
	/** Not before `start`; it has a time exactly when `start` has one. */
	end?: DateText;
};
export type LinkValue = {
	/** `http:`, `https:`, `mailto:`, or `tel:`. */
	url: string;
	title?: string;
};
/** An asset of the document with the name it had. */
export type FileValue = { id: AssetRef["id"]; mimeType: string; size: number; name: string };

/** The canonical value of a cell that is not empty, per column type. */
export interface CellValues {
	text: string;
	number: number;
	select: OptionId;
	/** No duplicates, in the order chosen. */
	multi_select: OptionId[];
	date: DateValue;
	/** Unchecked is the empty cell, so `false` is accepted but never stored. */
	checkbox: true;
	link: LinkValue;
	file: FileValue[];
	/** Milliseconds since the epoch. */
	created_time: number;
	edited_time: number;
	created_by: Author;
	edited_by: Author;
}
/** `null` is the empty cell. `CellValues` has the shape per known type; an unknown type has any JSON. */
export type CellValue = JsonValue;

/** Why a text or a value cannot be the value of a cell. */
export type CellRefusalReason =
	| "invalid"
	/** It can be read in two ways, such as 03/04/2026. The caller must say which. */
	| "ambiguous"
	/** `missing` has the names that are not options of the column. */
	| "unknown_option"
	/** A number with more digits than can be stored. */
	| "precision"
	/** It names a time zone, and the caller did not say in which one to write it. */
	| "time_zone"
	| "too_large"
	/** The column cannot be edited: it is automatic or of an unknown type. */
	| "not_editable"
	/** The value cannot be written as text and read again, as files. */
	| "not_text";
export interface CellRefusal {
	reason: CellRefusalReason;
	message: string;
	missing?: string[];
}

/** How a person writes numbers and dates. Without a field nothing is guessed. */
export interface TextConventions {
	/** For 03/04/2026. */
	dateOrder?: "dmy" | "mdy";
	/** "." when absent. The other one is then the thousands separator. */
	decimal?: "." | ",";
	/** IANA name: the zone in which moments are shown and turned into dates. */
	timeZone?: string;
}

// -------------------------------------------------------------------- columns

export const SELECT_COLORS = ["gray", "brown", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"] as const;
/** Shown as gray when unknown. */
export type SelectColor = (typeof SELECT_COLORS)[number] | (string & {});
export type SelectOption = {
	id: OptionId;
	/** Not empty, and unique in the column by `optionKey` of `@pika/docs-table`: without regard to case and extra spaces. */
	name: string;
	color: SelectColor;
};
export type NumberOptions = {
	/** "plain" when absent. A percentage is stored as its fraction: 12% is 0.12. */
	format?: "plain" | "thousands" | "percent";
	/** Digits after the point that are shown, 0 to 10. All of them when absent. */
	decimals?: number;
	unit?: string;
	/** "after" when absent. */
	unitPosition?: "before" | "after";
};
/** What the editor offers. A cell keeps and shows the time or end it has in any case. */
export type DateOptions = { time?: boolean; end?: boolean };
/** The position in `options` is the order for sorting and for the columns of a board. */
export type SelectOptions = { options: SelectOption[] };
export type NoOptions = Record<string, never>;

export interface ColumnOptions {
	text: NoOptions;
	number: NumberOptions;
	select: SelectOptions;
	multi_select: SelectOptions;
	date: DateOptions;
	checkbox: NoOptions;
	link: NoOptions;
	file: NoOptions;
	created_time: NoOptions;
	created_by: NoOptions;
	edited_time: NoOptions;
	edited_by: NoOptions;
}
export interface ColumnOf<T extends ColumnType> {
	id: ColumnId;
	/** Names need not be unique; `resolveColumn` refuses one that is ambiguous. */
	name: string;
	type: T;
	options: ColumnOptions[T];
}
export type KnownColumn = { [T in ColumnType]: ColumnOf<T> }[ColumnType];
/** A column of a newer version. Its fields are kept as they are. */
export interface UnknownColumn {
	id: ColumnId;
	name: string;
	type: string & {};
	options: JsonObject;
}
export type TableColumn = KnownColumn | UnknownColumn;

export function isColumnType(type: string): type is ColumnType {
	return (COLUMN_TYPES as readonly string[]).includes(type);
}
/** Narrows to the shapes of this build: `if (isKnownColumn(c) && c.type === "select") c.options.options`. */
export function isKnownColumn(column: TableColumn): column is KnownColumn {
	return isColumnType(column.type);
}

// -------------------------------------------------------------------- filters, sorts, summaries

/** A day: a calendar date, or days from today, 0 being today. */
export type DayOperand = DateText | { daysFromToday: number };
/** `null`: the operator takes no value. */
interface EmptyOperators {
	is_empty: null;
	is_not_empty: null;
}
/** Without regard to case and accents. The negative ones also match empty cells. */
interface TextOperators extends EmptyOperators {
	is: string;
	is_not: string;
	contains: string;
	not_contains: string;
	starts_with: string;
	ends_with: string;
}
/** They compare the day of `start`, for a moment its day in the time zone of the query. */
interface DayOperators extends EmptyOperators {
	is: DayOperand;
	is_not: DayOperand;
	before: DayOperand;
	after: DayOperand;
	on_or_before: DayOperand;
	on_or_after: DayOperand;
}
/** Option ids, or keys of `authorKey`. */
interface ChoiceOperators extends EmptyOperators {
	any_of: string[];
	none_of: string[];
}
/** The operators per column type and the value each one takes. */
export interface FilterOperands {
	text: TextOperators;
	/** Title and address. */
	link: TextOperators;
	/** Names. */
	file: Pick<TextOperators, "contains" | "not_contains" | "is_empty" | "is_not_empty">;
	number: EmptyOperators & { eq: number; ne: number; lt: number; lte: number; gt: number; gte: number };
	select: ChoiceOperators;
	multi_select: ChoiceOperators & { all_of: OptionId[] };
	date: DayOperators;
	checkbox: { is: boolean };
	created_time: DayOperators;
	edited_time: DayOperators;
	created_by: ChoiceOperators;
	edited_by: ChoiceOperators;
}
export type FilterOperator<T extends ColumnType = ColumnType> = T extends ColumnType ? keyof FilterOperands[T] & string : never;
export type ConditionOf<T extends ColumnType> = {
	[O in FilterOperator<T>]: { columnId: ColumnId; type: T; op: O } & (FilterOperands[T][O & keyof FilterOperands[T]] extends null
		? { value?: null }
		: { value: FilterOperands[T][O & keyof FilterOperands[T]] });
}[FilterOperator<T>];
/** `type` is the column type the condition was written for: after the column changed its type the condition no longer applies. */
export type KnownCondition = { [T in ColumnType]: ConditionOf<T> }[ColumnType];
export interface UnknownCondition {
	columnId: ColumnId;
	type: string & {};
	op: string & {};
	value?: JsonValue;
}
export type FilterCondition = KnownCondition | UnknownCondition;
export interface FilterGroup {
	op: "and" | "or";
	filters: FilterNode[];
}
/**
 * A condition that cannot be applied (unknown operator or column, another type, no value yet) counts as absent and is reported in
 * `QueryState.ignored`; an agent's query with one is refused. A group without conditions matches every row.
 */
export type FilterNode = FilterGroup | FilterCondition;
export function isFilterGroup(node: FilterNode): node is FilterGroup {
	return "filters" in node;
}

/** Empty cells come last in both directions; an unchecked checkbox is not empty here, but comes before a checked one. Equal rows keep their manual order. */
export interface Sort {
	columnId: ColumnId;
	direction: "asc" | "desc";
}
/** Not by multi select, link, or file: a row is in one group only. */
export interface Grouping {
	columnId: ColumnId;
	/** Of the groups. The group of empty cells comes last in both directions. */
	direction?: "asc" | "desc";
	/** For a select column: also groups without rows, as a board needs them, the group of empty cells included. */
	showEmptyGroups?: boolean;
	/** Keys of `GroupHeader`. */
	collapsed?: string[];
}
export const SUMMARY_KINDS = ["count", "filled", "empty", "sum", "average", "min", "max"] as const;
/** `count` counts rows. For a checkbox, `filled` counts the checked ones. */
export type SummaryKind = (typeof SUMMARY_KINDS)[number];
/** `min` and `max` give a cell value, the others a number; null when there is nothing to summarize. */
export type SummaryValue = CellValue;
/** By column id. A column can have several. */
export type Summaries = Record<ColumnId, Partial<Record<SummaryKind, SummaryValue>>>;

// -------------------------------------------------------------------- views and schema

export const VIEW_TYPES = ["table", "board"] as const;
export type ViewType = (typeof VIEW_TYPES)[number];
export interface ViewColumn {
	columnId: ColumnId;
	hidden?: boolean;
	/** CSS pixels. */
	width?: number;
	summaries?: SummaryKind[];
}
export interface ViewSettings {
	filter?: FilterNode;
	/** Empty or absent: the manual order of the rows. */
	sorts?: Sort[];
	/** The columns of a board. A board without it asks the user for one. */
	group?: Grouping;
	/** In order. A column that is not listed comes last: shown in a table, hidden on a board. */
	columns: ViewColumn[];
	/** The first shown column stays in place when scrolling sideways. */
	freezeFirstColumn?: boolean;
	/** Settings of view types and versions this build does not know. */
	extra?: JsonObject;
}
/** A view of an unknown type is listed, and its fields are kept, but it cannot be opened. */
export interface TableView extends ViewSettings {
	id: ViewId;
	name: string;
	type: ViewType | (string & {});
}
export function isKnownView(view: TableView): view is TableView & { type: ViewType } {
	return (VIEW_TYPES as readonly string[]).includes(view.type);
}

export interface TableSchema {
	/** Grows with every change of columns, options, or views. */
	revision: number;
	/** In order. */
	columns: TableColumn[];
	/** The column that names a row, in anchors, on cards, and above its page. Always an existing one. */
	primaryColumnId: ColumnId;
	/** In order. At least one. */
	views: TableView[];
}

// -------------------------------------------------------------------- live queries

export interface QueryDefinition extends Omit<ViewSettings, "freezeFirstColumn" | "columns"> {
	/** All when absent. Cells of other columns are not sent. */
	columnIds?: ColumnId[];
	summaries?: { columnId: ColumnId; kinds: SummaryKind[] }[];
}
export type TableQueryInput = ({ viewId: ViewId } | { definition: QueryDefinition }) & {
	/** Rows in which a cell contains this, without regard to case and accents. */
	search?: string;
	/** In addition to the filter of the view, and not stored. */
	quickFilter?: FilterNode;
	/** Local review filter. Stable row ids, independent of the saved view. */
	reviewRows?: RowId[];
	/** Instead of the sorts of the view, and not stored. */
	quickSorts?: Sort[];
	/** IANA name for "today" and the days of moments. UTC when absent. */
	timeZone?: string;
};

export interface TableRow {
	readonly id: RowId;
	/** Place in the query, or in the group when the window has a `groupKey`. */
	readonly index: number;
	/** An empty cell is absent. */
	readonly cells: Readonly<Record<ColumnId, CellValue>>;
	/** Cells that belong to an agent change neither kept nor reverted, with the id of the latest such change. */
	readonly marks?: Readonly<Record<ColumnId, string>>;
	/** The pending agent change that inserted the row. */
	readonly insertedBy?: string;
	/** Filter or sort would put it elsewhere, or leave it out. */
	readonly moved?: true;
	/** Deleted by somebody else; it goes when the waiting changes are applied. Not editable. */
	readonly deleted?: true;
	/** Its page has content. */
	readonly hasPage?: true;
	/** Cells with an edit of this session that the server has not confirmed. */
	readonly unconfirmed?: readonly ColumnId[];
}

export interface GroupHeader {
	/** Identifies the group in the query: `EMPTY_GROUP`, or the key `groupKeyOf` in `@pika/docs-table` gives. */
	key: string;
	/** For dates and moments, the day as a `DateValue`. For texts that differ only in case or accents, one of them. */
	value: CellValue;
	/** Rows in it. */
	count: number;
	/** Index of its first row in the whole query. Collapsed groups keep their indices; do not load their rows. */
	from: number;
	collapsed: boolean;
	summaries: Summaries;
}
export const EMPTY_GROUP = "";

/** Row indices `from <= index < to`: in the group with a `groupKey`, else in the whole query, where the groups follow each other. */
export interface WindowBounds {
	from: number;
	to: number;
	groupKey?: string;
}
export interface RowPosition {
	rowId: RowId;
	index: number;
	groupKey?: string;
}
/** At `index`, `removed` rows went and `inserted` came. */
export interface RowSplice {
	index: number;
	removed: number;
	inserted: number;
	groupKey?: string;
}
/** Where the row given to `pin` is now. */
export interface PinnedPosition {
	rowId: RowId;
	/** Null when others deleted it. */
	index: number | null;
	groupKey?: string;
	/** Set when `index` is null: the nearest row that survived, or null when the query is empty. */
	neighbour?: RowPosition | null;
}
/** The new index of each row given to `keepInView`, null when it is gone from the query. */
export interface KeptRows {
	groupKey?: string;
	rows: { rowId: RowId; index: number | null }[];
}

/**
 * How a revision came out of the one before.
 * With `spliced`, by own inserts, moves, and deletes, or their undo or redo: the splices apply in order, each index counted after the
 * earlier ones, and all other rows keep their places. A move between groups is two splices.
 * Without it anything may have moved. The rows of `windows` are then loaded already; anything else must be asked for again.
 */
export interface RevisionChange {
	from: string;
	to: string;
	spliced?: RowSplice[];
	/** The windows after the change, shifted with the first surviving row of `keepInView` and clamped to the total. */
	windows?: WindowBounds[];
	kept?: KeptRows[];
	pinned?: PinnedPosition;
	/** Only from the server: every row of the query, loaded or not, is at the place it had in `from`. */
	same?: true;
}

export interface QueryState {
	/** `error` keeps the last rows. */
	status: "loading" | "ready" | "error";
	error?: DocumentError;
	/**
	 * Names the frozen order and membership; opaque. Values change within a revision, places never do. The session makes it,
	 * so that it can show own edits before the server answers.
	 */
	revision: string;
	/** Absent for the first revision, and after the definition changed. */
	change?: RevisionChange;
	/** Rows, those in collapsed groups included. */
	total: number;
	/** In order; absent without a grouping. */
	groups?: GroupHeader[];
	summaries: Summaries;
	/** Rows whose insertion, deletion, or move by others is not shown yet. `atLeast`: there are more, but nobody counted. */
	waiting: { count: number; atLeast: boolean };
	/** Conditions, sorts, and groupings that could not be applied. */
	ignored: IgnoredPart[];
}
export interface IgnoredPart {
	part: "filter" | "quickFilter" | "sort" | "group" | "summary";
	columnId: ColumnId;
	message: string;
}

/** One row by itself, with the cells of all columns, whether or not a query has it. */
export interface OpenRow {
	/** Undefined while loading, null when the row was deleted. */
	readonly row: Store<Omit<TableRow, "index" | "moved" | "deleted"> | null | undefined>;
	close(): void;
}

/** The rows that are loaded. A new object after every change; an unchanged row stays the same object. */
export interface LoadedRows {
	/** Undefined while it is not loaded. With `groupKey`, `index` counts in the group. */
	at(index: number, groupKey?: string): TableRow | undefined;
	byId(rowId: RowId): TableRow | undefined;
}

/**
 * An open query. Its order is frozen per revision, and the session moves on to the next revision by itself:
 * own inserts, moves, and deletes at once; changes of others at most every `APPLY_INTERVAL_MS`, unless somebody holds them back.
 */
export interface TableQuery {
	readonly id: string;
	readonly state: Store<QueryState>;
	readonly rows: Store<LoadedRows>;
	/** Another view, filter, or search in place. The old rows stay until the new ones are there. */
	update(input: TableQueryInput): void;
	/** Which rows to load, at most `windowRows`. One window for the whole query, or one per `groupKey`. Loaded rows stay while others load. */
	setWindow(from: number, to: number, groupKey?: string): void;
	/** Stops loading rows of the group, or of the whole query. */
	clearWindow(groupKey?: string): void;
	/**
	 * While at least one hold exists, structural changes of others wait, and every row that an own cell edit moves out of filter or
	 * order stays where it is, `moved: true`, until the last hold ends. Own inserts, moves, and deletes show at once all the same.
	 * Call the result to release it; twice is once.
	 */
	hold(): () => void;
	/** Applies what waits now, also during a hold. Resolves with the new revision in `state`. */
	apply(): Promise<void>;
	/**
	 * The row the caret is in. An own edit that no longer fits filter or sort leaves it where it is, `moved: true`; when changes of
	 * others are applied, it stays behind the row before it. Another pin, or null, lets it go.
	 */
	pin(rowId: RowId | null): void;
	/** The visible rows from the top, per group on a board. A new revision says where they are and loads the rows around the first survivor. */
	keepInView(rowIds: readonly RowId[], groupKey?: string): void;
	/** Null when the row is not in the query. */
	indexOf(rowId: RowId): Promise<RowPosition | null>;
	close(): void;
}

// -------------------------------------------------------------------- edits

/**
 * Behind `after`; when that row is gone, before `before`; when both are, at the end. In a filtered view name both neighbours.
 * `{ before: null, after: null }` is the end, `"start"` the beginning.
 */
export type RowPlace = "start" | { after: RowId | null; before: RowId | null };
/** Cells of a query, rows `from <= index < to`. Refused when `revision` is not the present one, see `isStaleRevision`. */
export interface CellRange extends WindowBounds {
	queryId: string;
	revision: string;
	columnIds: ColumnId[];
}
/** `null` as a value empties the cell. */
export type RowCells = Record<ColumnId, CellValue>;
/** New values of single fields. Fields that are not named stay, unknown ones too; `null` removes an optional one. */
export type Patch<T> = { [K in keyof T]?: T[K] | null };

export type RowOp =
	/**
	 * `expected`: what cells of the row must have before this operation, in any columns; `null` is empty. Compared as stored. A difference
	 * refuses the whole edit with `conflict`. Only while `TableSession.checksExpected` is true: older servers would ignore it.
	 */
	| { op: "cells.set"; rows: { rowId: RowId; cells: RowCells; expected?: RowCells }[] }
	/**
	 * Ids are made by the client. The rows come in the order given. `pageOf`: the row whose page the new row gets a copy of, as it is when the
	 * edit arrives; without its history and comments. A source without a page gives none. One that is gone, or that comes with the same
	 * operation, refuses the whole edit; so do more than `copiedPageBytes`. Only while `TableSession.copiesPages` is true: older servers
	 * would ignore it.
	 */
	| { op: "rows.insert"; rows: { rowId: RowId; cells: RowCells; pageOf?: RowId }[]; place: RowPlace }
	| { op: "rows.delete"; rowIds: RowId[] }
	/** `set` moves a card into another group in the same step. */
	| { op: "rows.move"; rowIds: RowId[]; place: RowPlace; set?: RowCells };
/** Need a connection: they are refused while offline, because only the server knows the rows. */
export type RangeOp =
	| { op: "range.clear"; range: CellRange }
	/** `values[row][column]` is repeated when the range is a multiple of it. */
	| { op: "range.set"; range: CellRange; values: CellValue[][] }
	/** Repeats the values of the rows `source` over the range. */
	| { op: "range.fill"; range: CellRange; source: { from: number; to: number } }
	| { op: "range.delete_rows"; range: Omit<CellRange, "columnIds"> };
export type ColumnOp =
	/** `after: null` is the first place. */
	| { op: "column.add"; column: TableColumn; after?: ColumnId | null }
	/** Not for another type. Options of a select change with `option.*`. */
	| { op: "column.update"; columnId: ColumnId; name?: string; options?: Patch<NumberOptions & DateOptions> }
	/** With the token of `previewColumnChange`. */
	| { op: "column.convert"; columnId: ColumnId; to: ColumnTarget; token: string }
	| { op: "column.move"; columnId: ColumnId; after: ColumnId | null }
	/** The primary column cannot be deleted. */
	| { op: "column.delete"; columnId: ColumnId }
	| { op: "column.set_primary"; columnId: ColumnId };
export type OptionOp =
	| { op: "option.add"; columnId: ColumnId; options: SelectOption[]; after?: OptionId | null }
	| { op: "option.update"; columnId: ColumnId; optionId: OptionId; name?: string; color?: SelectColor }
	| { op: "option.move"; columnId: ColumnId; optionId: OptionId; after: OptionId | null }
	/** Cells with it get `replaceWith`, or lose it. */
	| { op: "option.delete"; columnId: ColumnId; optionId: OptionId; replaceWith?: OptionId };
export type ViewOp =
	| { op: "view.add"; view: TableView; after?: ViewId | null }
	| { op: "view.update"; viewId: ViewId; name?: string; settings?: Patch<ViewSettings> }
	| { op: "view.move"; viewId: ViewId; after: ViewId | null }
	/** The last view cannot be deleted. */
	| { op: "view.delete"; viewId: ViewId };
export type TableOp = RowOp | RangeOp | ColumnOp | OptionOp | ViewOp;

export interface RowRefusal {
	/** Absent when the operation as a whole was refused. */
	rowId?: RowId;
	columnId?: ColumnId;
	/** Index in the list of operations. */
	op: number;
	code: DocumentErrorCode;
	message: string;
	/** Of an operation that is `too_large`: the limit the message names. Absent when there is no single one, and from older servers. */
	limit?: number;
	/** Set when the value of a cell was the reason. */
	reason?: CellRefusalReason;
	/** The value there now, when the edit expected another one. */
	current?: CellValue;
	/**
	 * Beside `current`, after `expected`: who wrote that. Beside `part`: who wrote there last. Absent when the history does not reach back to
	 * it, or an older server did not note it.
	 */
	author?: Author;
	/** Of a new row that an undo kept: what was written after the row was added. "cells" when both were. Older servers do not say it. */
	part?: "cells" | "page";
}
/**
 * All operations were applied, or none.
 * `waits`: the session was rejected or left before the answer, so nobody refused this edit. It is still on this device.
 */
export type EditResult = { ok: true; changeId: string; rows: number } | { ok: false; error: DocumentError; refused: RowRefusal[]; waits?: true };
export interface TableEdit {
	readonly changeId: string;
	/** Settles when the server answered; while offline that is after the next connection. Never rejects while the session is open. */
	readonly result: Promise<EditResult>;
}
/** Cells changed since by somebody else stay as they are and are named; the rest is undone. */
export interface UndoResult {
	changeId: string;
	/** Cells and rows changed back. */
	undone: number;
	refused: RowRefusal[];
	/** New rows that stay because somebody wrote in them since: all of them, `refused` names only the first. Absent when there are none, and from older servers. */
	kept?: number;
}

export type ColumnTarget = { [T in ColumnType]: { type: T; options: ColumnOptions[T] } }[Exclude<ColumnType, AutomaticColumnType>];
export interface ColumnChangePreview {
	/** Cells that keep their whole value. */
	converted: number;
	/** Cells that lose their value, or a part of it. */
	lost: number;
	empty: number;
	/** A few cells, those with a loss first. */
	samples: { rowId: RowId; before: string; after: string; refusal?: CellRefusal }[];
	/** Options the change creates, in order. More than allowed count as lost. */
	newOptions: string[];
	/** For `column.convert`; refused with `conflict` when the column changed since. */
	token: string;
}

// -------------------------------------------------------------------- CSV

export interface CsvFormat {
	delimiter: string;
	/** The first row has names. */
	header: boolean;
	conventions: TextConventions;
}
export type CsvColumnTarget = { to: "skip" } | { to: "column"; columnId: ColumnId } | { to: "new"; column: TableColumn };
export interface CsvPreview {
	format: CsvFormat;
	/** One per column of the file, with the type found and, for a select, its options. */
	columns: {
		name: string;
		suggested: TableColumn;
		/** The dates or numbers fit two readings: ask for `conventions`. */
		ambiguous?: "dateOrder" | "decimal";
	}[];
	/** The first rows as text. */
	rows: string[][];
}
export interface CsvImport {
	/** The bytes of the file, UTF-8, at most `importBytes`. */
	chunks: AsyncIterable<Uint8Array>;
	/** For the progress, when known. */
	bytes?: number;
	format: CsvFormat;
	/** By position in the file. */
	columns: CsvColumnTarget[];
	/** `refuse`: one unreadable cell refuses the whole import. `empty`: it stays empty and is reported. */
	invalid: "refuse" | "empty";
	/** Unknown names in select columns, new or not, become options, up to `optionsPerColumn`. Without it such a cell counts as unreadable. */
	createOptions?: boolean;
}
export interface ImportProgress {
	state: "sending" | "applying" | "done" | "cancelled" | "failed";
	bytesSent: number;
	rows: number;
}
export interface InvalidCsvCell {
	/** Counted from 1, the header included, as a spreadsheet does. */
	line: number;
	column: string;
	text: string;
	refusal: CellRefusal;
}
export interface ImportResult {
	changeId: string;
	rows: number;
	invalidCells: number;
	/** The first ones. */
	invalid: InvalidCsvCell[];
	/** With `createOptions`: how many there are now that were not there before. */
	createdOptions?: number;
}
/** One change: nobody sees a row before all are stored. */
export interface ImportJob {
	readonly progress: Store<ImportProgress>;
	/** Rejects with a `DocumentError`; `details.invalid` has the cells when these were the reason. */
	readonly result: Promise<ImportResult>;
	/** Takes everything back. Too late once `state` is "done". */
	cancel(): void;
}
/** Cells as `cellToText` in `@pika/docs-table` writes them, as UTF-8. */
export interface CsvExport {
	/** Rows and shown columns of a view or query in their order; without it every row and column. */
	query?: TableQueryInput;
	/**
	 * Puts an apostrophe before texts that a spreadsheet would run as a formula: those that begin with =, +, -, @, tab, or carriage
	 * return. Off by default, because the exported text then differs from the cell. Numbers stay as they are.
	 */
	safeForSpreadsheets?: boolean;
	/** Bytes EF BB BF first, for spreadsheet programs that need them. */
	byteOrderMark?: boolean;
}

export interface CsvExportInfo {
	rows: number;
	/** Texts that a spreadsheet may run as formulas, see `safeForSpreadsheets`: the dialog says so beside that option. */
	formulaCells: number;
}

// -------------------------------------------------------------------- the session

/** The parts of a document session that the text editor uses, on the page of a row. */
export interface RowTextSession
	extends Pick<DocumentSession, "doc" | "localOrigin" | "awareness" | "assets" | "summary" | "presence" | "readOnly" | "connection" | "close"> {
	readonly rowId: RowId;
	/**
	 * True once a refused page edit was discarded while this text was open: the document stays as it was for whoever still shows it,
	 * and `openRowText` opens a fresh session with the server's content. Anything still written with `localOrigin` goes to the new one.
	 */
	readonly isOver?: Store<boolean>;
}

/**
 * UTF-8 bytes of the longest pasted text that is kept on the device: as much as the operations of one edit, so nearly every paste that
 * can be sent at all is kept whole. The stored item then has at most about twice `editBytes`; Chromium refuses a value above 127 MiB (measured).
 */
export const KEPT_PASTE_BYTES = TABLE_LIMITS.editBytes;
/** What the owner pasted. It stays on the device, and is never sent. */
export interface PastedText {
	/** As the clipboard had it. Absent when it was larger than `KEPT_PASTE_BYTES`, or the device had no room for it. */
	readonly text?: string;
	/** Of the clipboard. */
	readonly rows: number;
	readonly columns: number;
	/** The name of the first column it was to go into. */
	readonly column: string;
	/** Cells it was to fill, when they are more than those of the clipboard. */
	readonly over?: number;
}

export interface RefusedEdit {
	readonly changeId: string;
	readonly message: string;
	/** What was written into cells and new rows, without emptied cells. */
	readonly rows: readonly { rowId: RowId; cells: RowCells }[];
	/** Names it gave to columns, options, and views. Absent when there are none. */
	readonly names?: readonly string[];
	/** Set when it was a paste. Older builds show `rows` instead. */
	readonly paste?: PastedText;
	/** Set when a row's page update was refused (nonexistent/purged page, size limit, or deleted table). */
	readonly page?: { readonly rowId: RowId; readonly title?: string; readonly text: string };
}

export interface TableSession {
	/** Undefined until the server said it. False: it does not know tables, and nothing here will answer. */
	readonly supported: Store<boolean | undefined>;
	readonly schema: Store<TableSchema | undefined>;
	/** Whether `assets.upload` takes any file, under `ANY_FILE_TYPE` when its own type is not in `ASSET_MIME_TYPES`. */
	readonly takesAnyFile?: Store<boolean>;
	/**
	 * Whether the server compares `expected` in `cells.set`. False until it answered; without a connection its last answer. While it is not
	 * true, `edit` refuses such an edit. One that waited and meets a server that does not compare is refused here too, and not sent.
	 */
	readonly checksExpected?: Store<boolean>;
	/** The same for `pageOf` in `rows.insert`. The copies have `hasPage` once the server answered. */
	readonly copiesPages?: Store<boolean>;
	/** Returns at once. At most `queriesPerConnection` are open. */
	openQuery(input: TableQueryInput): TableQuery;
	/** One list of values per row, in the order of `columnIds`. Waits until earlier edits are confirmed. */
	readRange(range: CellRange): Promise<{ rowId: RowId; values: CellValue[] }[]>;
	/**
	 * One change, shown at once. When it is refused it is taken back entirely. With `paste`, a refusal is always listed in `refusedEdits`,
	 * before `result` tells it.
	 */
	edit(ops: TableOp[], options?: { paste?: PastedText; changeId?: string; replaces?: string }): TableEdit;
	/**
	 * Only edits of this session; one edit is one step. An edit the server has not confirmed is undone at once, offline too; a confirmed
	 * one needs a connection. `canUndo` and `canRedo` are false while the next step cannot be done, for whatever reason, and calling
	 * `undo` or `redo` then rejects.
	 */
	readonly canUndo: Store<boolean>;
	readonly canRedo: Store<boolean>;
	undo(): Promise<UndoResult>;
	redo(): Promise<UndoResult>;
	previewColumnChange(columnId: ColumnId, next: ColumnTarget): Promise<ColumnChangePreview>;
	/** Returns at once and follows the row until it is closed. */
	openRow(rowId: RowId): OpenRow;
	/** Returns at once; the page is created with the first text. Of an old version it is read only, and loaded once. */
	openRowText(rowId: RowId): RowTextSession;
	/** Refused pastes, refused row pages (size limit or nonexistent page), and refused edits of which nobody is left whom `TableEdit.result` could tell. They stay on this device, also after a reload. */
	readonly refusedEdits?: Store<readonly RefusedEdit[]>;
	/** Also after the session was rejected. A deleted table leaves this device with the last of all that is listed. */
	discardRefusedEdit?(changeId: string): void;
	/** The view is gone and the session goes on: edits without an answer settle with `waits`, and a refusal is listed in `refusedEdits`. */
	leave?(): void;
	/** Reads the start of a file. `format` overrides what was found. */
	previewCsv(start: Uint8Array, format?: Partial<CsvFormat>): Promise<CsvPreview>;
	importCsv(input: CsvImport): ImportJob;
	exportCsv(input: CsvExport): AsyncIterable<Uint8Array>;
	/** What an export would contain, for its dialog. Counted by the server. */
	inspectCsvExport(input: Pick<CsvExport, "query">): Promise<CsvExportInfo>;
}

/**
 * Where anchors are, for a document whose content is not in `session.doc`. `resolve` answers at once for columns and for loaded rows.
 * Otherwise it returns undefined, asks the server once, and `subscribe` fires with the answer; undefined never means detached.
 * It returns the same object until the answer changes. A filtered-out row is attached, a deleted one is detached.
 */
export interface SessionAnchors {
	resolve(anchor: DocAnchor, forReview?: boolean): AnchorResolution | undefined;
	/** Raw cell for proposal comparison, including unconfirmed edits. Null means empty, undefined means not loaded. */
	loadedCell?(rowId: RowId, columnId: ColumnId): CellValue | undefined;
	subscribe(listener: () => void): () => void;
	/**
	 * How the owner reads a cell, "12%" and not 0.12: `formatCell` of `@pika/docs-table`, set by the mode. Used for the excerpts of loaded
	 * rows until the server's answer is there.
	 */
	formatWith?(format: (column: TableColumn, value: CellValue) => string): void;
}

// -------------------------------------------------------------------- places, anchors, and addresses

export type TablePlace =
	| { kind: "cell"; rowId: RowId; columnId: ColumnId }
	| { kind: "row"; rowId: RowId }
	| { kind: "column"; columnId: ColumnId };
export const TABLE_ANCHOR_KINDS = { cell: "table.cell", row: "table.row", column: "table.column" } as const;
const QUOTE_CHARS = 1_000;
const LABEL_CHARS = 200;

function requireId(id: string): string {
	if (!TABLE_ID.test(id)) throw new DocumentError("invalid_request", "Malformed id");
	return id;
}
function cut(text: string, chars: number): string {
	if (text.length <= chars) return text;
	// Not between the halves of a surrogate pair.
	return `${text.slice(0, chars - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}
/** Canonical: only ids, always in the same order, so that one place has one JSON. */
function placeData(place: TablePlace): { [key: string]: string } {
	switch (place.kind) {
		case "cell":
			return { rowId: requireId(place.rowId), columnId: requireId(place.columnId) };
		case "row":
			return { rowId: requireId(place.rowId) };
		case "column":
			return { columnId: requireId(place.columnId) };
	}
}
/** What a comment on more than one place was made on. Without `rowIds` it is on all rows, without `columnIds` on all columns; one of them is there. */
export interface TableRangeIds {
	rowIds?: readonly RowId[];
	columnIds?: readonly ColumnId[];
}
/**
 * `quote` and `label` are cut to a length that always fits `anchorBytes`. `range` is stored whole, or not at all when it does not fit: then
 * only `label` says what the comment is on.
 */
export function tableAnchor(place: TablePlace, shown: { quote: string; label: string }, range?: TableRangeIds): DocAnchor {
	const data = placeData(place);
	const anchor = { kind: TABLE_ANCHOR_KINDS[place.kind], data, quote: cut(shown.quote, QUOTE_CHARS), label: cut(shown.label, LABEL_CHARS) };
	if (!range) return anchor;
	const { rowIds, columnIds } = range;
	// An empty list would mean nothing, and leaving it out all of them.
	if ((!rowIds && !columnIds) || rowIds?.length === 0 || columnIds?.length === 0) throw new DocumentError("invalid_request", "A range needs rows or columns");
	const ids = { ...(rowIds && { rowIds: rowIds.map(requireId) }), ...(columnIds && { columnIds: columnIds.map(requireId) }) };
	const whole = { ...anchor, data: { ...data, range: ids } };
	return byteLength(JSON.stringify(whole)) <= DOCUMENT_LIMITS.anchorBytes ? whole : anchor;
}
/** Undefined when the anchor has none, as those of older clients and of large ranges, or malformed ones. */
export function rangeIdsOfAnchor(anchor: DocAnchor): TableRangeIds | undefined {
	if (!placeOfAnchor(anchor)) return undefined;
	const { range } = anchor.data as JsonObject;
	if (typeof range !== "object" || range === null || Array.isArray(range)) return undefined;
	const { rowIds, columnIds } = range;
	const isIds = (ids: JsonValue | undefined): ids is string[] => Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === "string" && TABLE_ID.test(id));
	if ((rowIds === undefined && columnIds === undefined) || (rowIds !== undefined && !isIds(rowIds)) || (columnIds !== undefined && !isIds(columnIds))) return undefined;
	return { ...(rowIds && { rowIds }), ...(columnIds && { columnIds }) };
}
export function cellAnchor(rowId: RowId, columnId: ColumnId, shown: { quote: string; label: string }): DocAnchor {
	return tableAnchor({ kind: "cell", rowId, columnId }, shown);
}
export function rowAnchor(rowId: RowId, shown: { quote: string; label: string }): DocAnchor {
	return tableAnchor({ kind: "row", rowId }, shown);
}
export function columnAnchor(columnId: ColumnId, shown: { quote: string; label: string }): DocAnchor {
	return tableAnchor({ kind: "column", columnId }, shown);
}
/** What a comment on several cells, rows, or columns is about. Its anchor is that of the first of them. */
export interface TableRange {
	/** Names of the first and the last column; absent for whole rows. */
	columns?: { first: string; last: string; count: number };
	/** Absent for whole columns. `from` counts from 1 in the view; absent for all rows of the view, and for cards, which have no number. */
	rows?: { count: number; from?: number; cards?: true };
	view: string;
}
const RANGE_NAME_CHARS = 55;
const RANGE_VIEW_CHARS = 40;
const RANGE_END = /(?:^|, )(?:row [\d,]+|[\d,]+ rows, from row [\d,]+|all [\d,]+ rows?|[\d,]+ (?:cards|columns)), view “.*”$/;
/**
 * "Task to Estimate, 2,500 rows, from row 2, view “All”", as the `label` of the first place. Names are cut one by one, so that the
 * numbers always fit. `rangeOfAnchor` knows it by its form, which the label of a single place never has: that of a cell has " · "
 * between row and column, unless it was cut and ends in "…", and that of a row or a column is its quote.
 */
export function rangeLabel({ columns, rows, view }: TableRange): string {
	const number = (n: number) => n.toLocaleString("en-US");
	const name = (text: string, chars = RANGE_NAME_CHARS) => cut(text.replace(/\s+/g, " ").trim(), chars);
	const parts: string[] = [];
	if (columns) parts.push(columns.count === 1 ? name(columns.first) : `${name(columns.first)} to ${name(columns.last)}`);
	if (!rows) parts.push(`${number(columns?.count ?? 0)} columns`);
	else if (rows.cards) parts.push(`${number(rows.count)} cards`);
	else if (rows.from === undefined) parts.push(`all ${number(rows.count)} ${rows.count === 1 ? "row" : "rows"}`);
	else parts.push(...(rows.count === 1 ? [`row ${number(rows.from)}`] : [`${number(rows.count)} rows`, `from row ${number(rows.from)}`]));
	return [...parts, `view “${name(view, RANGE_VIEW_CHARS)}”`].join(", ").replace(/(?<= )·(?= )/g, "•");
}
/** The stored label when the comment is on more than its place; undefined for a single place, and for every other kind of anchor. */
export function rangeOfAnchor(anchor: DocAnchor): string | undefined {
	const { kind, label, quote } = anchor;
	if (rangeIdsOfAnchor(anchor)) return label;
	if (!RANGE_END.test(label)) return undefined;
	if (kind === TABLE_ANCHOR_KINDS.cell) return label.includes(" · ") ? undefined : label;
	return (kind === TABLE_ANCHOR_KINDS.row || kind === TABLE_ANCHOR_KINDS.column) && label !== cut(quote, LABEL_CHARS) ? label : undefined;
}
/** Undefined for an anchor of another kind or a malformed one. */
export function placeOfAnchor(anchor: DocAnchor): TablePlace | undefined {
	const data = anchor.data;
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const { rowId, columnId } = data;
	const isRow = typeof rowId === "string" && TABLE_ID.test(rowId);
	const isColumn = typeof columnId === "string" && TABLE_ID.test(columnId);
	if (anchor.kind === TABLE_ANCHOR_KINDS.cell && isRow && isColumn) return { kind: "cell", rowId, columnId };
	if (anchor.kind === TABLE_ANCHOR_KINDS.row && isRow) return { kind: "row", rowId };
	if (anchor.kind === TABLE_ANCHOR_KINDS.column && isColumn) return { kind: "column", columnId };
	return undefined;
}
/** `row:<id>`, `row:<id>/<columnId>`, `column:<id>`: what agents see and may give back. */
export function addressOfPlace(place: TablePlace): string {
	if (place.kind === "column") return `column:${requireId(place.columnId)}`;
	const row = `row:${requireId(place.rowId)}`;
	return place.kind === "row" ? row : `${row}/${requireId(place.columnId)}`;
}
export function placeOfAddress(address: string): TablePlace | undefined {
	const [, kind, id, columnId] = /^(row|column):([A-Za-z0-9_-]{4,64})(?:\/([A-Za-z0-9_-]{4,64}))?$/.exec(address) ?? [];
	if (!id) return undefined;
	if (kind === "row") return columnId ? { kind: "cell", rowId: id, columnId } : { kind: "row", rowId: id };
	return columnId ? undefined : { kind: "column", columnId: id };
}

/** Names an author in filters and groups. */
export function authorKey(author: Author): string {
	return author.kind === "owner" ? "owner" : `agent:${author.agent.conversationId ?? author.agent.sessionId}`;
}

/** Finds a column by id, else by its exact name. */
export function resolveColumn<C extends { id: ColumnId; name: string }>(columns: readonly C[], ref: string): C {
	const byId = columns.find((column) => column.id === ref);
	if (byId) return byId;
	const byName = columns.filter((column) => column.name === ref.trim());
	if (byName.length === 1) return byName[0]!;
	if (byName.length > 1) {
		throw new DocumentError("ambiguous", `${byName.length} columns are named ${JSON.stringify(ref)}; use an id`, {
			candidates: byName.map((column) => column.id),
		});
	}
	throw new DocumentError("address_not_found", `There is no column ${JSON.stringify(ref)}`, {
		columns: columns.map(({ id, name }) => ({ id, name })),
	});
}

const STALE = "stale_revision";
/** A range named a revision that is no longer the present one. */
export function staleRevision(present: string): DocumentError {
	return new DocumentError("conflict", "The rows of this query changed their places; select them again", { reason: STALE, revision: present });
}
export function isStaleRevision(error: unknown): boolean {
	return error instanceof DocumentError && error.code === "conflict" && error.details.reason === STALE;
}
const LOST = "query_lost";
/** The server does not have the query, as after an eviction. Nothing was done: the client subscribes again, and repeats it if it can. */
export function queryLost(): DocumentError {
	return new DocumentError("not_found", "The query is not open", { reason: LOST });
}
export function isQueryLost(error: unknown): boolean {
	return error instanceof DocumentError && error.code === "not_found" && error.details.reason === LOST;
}

// -------------------------------------------------------------------- agents

/** A column id, or its name when only one column has it. */
export type ColumnRef = string;
/**
 * What agents read and write: options and authors by name, a date as `2026-03-04` or `start/end`, a moment as ISO text in UTC, a link as its
 * address or `[title](address)`, a checkbox as a boolean, files as `FileValue[]`; `null` is empty. The value read is accepted as `expected`.
 */
export type AgentCell = JsonValue;
export type AgentCells = Record<ColumnRef, AgentCell>;

/** As `FilterNode`, with names, and without `type`: the column has one. Values are written as in `AgentCell`. */
export type AgentFilter = { op: "and" | "or"; filters: AgentFilter[] } | { column: ColumnRef; op: string; value?: JsonValue };
export interface AgentSelection {
	/** Id or name of a view. Its filter and sorts apply; `filter` narrows it further, `sorts` replace its own. */
	view?: string;
	filter?: AgentFilter;
	search?: string;
	sorts?: { column: ColumnRef; direction?: "asc" | "desc" }[];
	timeZone?: string;
}

export interface AgentTableDescription {
	rows: number;
	columns: (Pick<TableColumn, "id" | "name" | "type"> & {
		primary?: true;
		editable: boolean;
		/** Without the options of a select. */
		settings?: JsonObject;
		/** Names, at most the first 100. */
		options?: string[];
		optionCount?: number;
		filled: number;
	})[];
	views: { id: ViewId; name: string; type: string; rows: number; filter?: AgentFilter; group?: string; sorts?: { column: string; direction: "asc" | "desc" }[] }[];
}

export interface AgentQueryRequest extends AgentSelection {
	/** Those of the view when absent, or all. */
	columns?: ColumnRef[];
	/** At most `agentRows`; an answer can be shorter because of its size. */
	limit?: number;
	/** `next` of the earlier answer, with the same request. */
	cursor?: string;
}
export interface AgentRow {
	id: RowId;
	/** By column name; by id where the name is not unique. Empty cells are absent. */
	cells: AgentCells;
	hasPage?: true;
}
export interface AgentQueryResult {
	/** The keys used in `cells`. */
	columns: { key: string; id: ColumnId; type: string }[];
	rows: AgentRow[];
	total: number;
	next?: string;
	/** Rows were added, removed, or moved since the first page: some can be missing or come twice. */
	changedSince?: true;
}

export interface AgentRowRequest {
	row: RowId;
	/** Continues the page. */
	cursor?: string;
	/** Of the page, at most half of `agentReadBytes`, which is also the default. */
	maxBytes?: number;
}
export interface AgentRowResult {
	row: AgentRow;
	address: string;
	/** As the `text` type reads it, with its addresses. Absent when there is no page. */
	page?: { content: string; next?: string };
}

/** All or nothing. */
export type AgentRowEdit =
	| {
			insert: AgentCells;
			/** At the end when absent. */
			after?: RowId;
			before?: RowId;
			/** Markdown for the page of the row. */
			page?: string;
			/**
			 * Instead of `page`: the row whose page the new row gets a copy of, as it was before the call. Without content it gives none. All
			 * copies of one change together have at most `copiedPageBytes`.
			 */
			pageOf?: RowId;
	  }
	| {
			update: RowId;
			cells: AgentCells;
			/** The present value of every column in `cells`; `null` for an empty one. */
			expected: AgentCells;
	  }
	/** With the present value of at least one cell, by default the primary one. */
	| { delete: RowId; expected: AgentCells }
	/** Operations of the `text` type on the page of the row. */
	| { page: RowId; ops: AgentOp[] };
export interface AgentEditRowsRequest {
	/** At most `rowsPerEdit`. */
	edits: AgentRowEdit[];
	/** Creates options that are missing instead of refusing the row. */
	createOptions?: boolean;
}
export interface AgentRefusedRow {
	/** Index in `edits`. */
	index: number;
	row?: RowId;
	code: DocumentErrorCode;
	message: string;
	/** Cells whose value is not the expected one. */
	conflicts?: Conflict[];
}
export type AgentEditRowsResult =
	| { ok: true; changeId: string; rows: { index: number; row: RowId; address: string }[]; createdOptions?: { column: string; name: string }[] }
	/** Every refused row, not only the first. Nothing was applied. */
	| { ok: false; refused: AgentRefusedRow[] };

export type AgentSchemaEdit =
	/** Options of a select as names or with a colour. */
	| { op: "add_column"; name: string; type: string; settings?: JsonObject; options?: (string | { name: string; color?: string })[]; after?: ColumnRef }
	| { op: "update_column"; column: ColumnRef; name?: string; settings?: JsonObject }
	/** Refused with a `ColumnChangePreview` while cells would lose something, until its `token` comes along. */
	| { op: "convert_column"; column: ColumnRef; type: string; settings?: JsonObject; token?: string }
	| { op: "move_column"; column: ColumnRef; after: ColumnRef | null }
	/** `expectedFilled`: how many filled cells the agent believes it deletes. */
	| { op: "delete_column"; column: ColumnRef; expectedFilled: number }
	| { op: "add_options"; column: ColumnRef; options: (string | { name: string; color?: string })[] }
	| { op: "update_option"; column: ColumnRef; option: string; name?: string; color?: string }
	| { op: "delete_option"; column: ColumnRef; option: string; replaceWith?: string }
	| { op: "add_view"; name: string; type: ViewType; settings?: AgentViewSettings }
	| { op: "update_view"; view: string; name?: string; settings?: AgentViewSettings }
	| { op: "delete_view"; view: string; expectedName: string };
export interface AgentViewSettings {
	filter?: AgentFilter | null;
	sorts?: { column: ColumnRef; direction?: "asc" | "desc" }[] | null;
	group?: ColumnRef | null;
	/** The shown ones in order; the others are hidden. */
	columns?: ColumnRef[];
}
export type AgentSchemaResult =
	| { ok: true; changeId: string; created: { index: number; id: string }[] }
	| { ok: false; index: number; code: DocumentErrorCode; message: string; preview?: ColumnChangePreview };

export interface AgentSummaryRequest extends Omit<AgentSelection, "sorts"> {
	groupBy?: ColumnRef;
	/** Only `count` needs no column. */
	summaries: { kind: SummaryKind; column?: ColumnRef }[];
}
export interface AgentSummaryResult {
	/** In the order of `summaries`. */
	total: AgentCell[];
	groups?: { value: AgentCell; summaries: AgentCell[] }[];
}

// -------------------------------------------------------------------- wire

/**
 * A server that serves tables lists this in `features` of its `hello`. Older servers do not send `features`, and would ignore every
 * message below without an answer: a client sends none of them before it has seen the feature.
 * An older client opens no document of type `table`; one that did would ignore the messages.
 */
export const TABLE_FEATURE = "table.1";
/** A server that takes files of any type for the cells of a table lists this too, see `ANY_FILE_TYPE`. */
export const ANY_FILE_FEATURE = "files.1";
/** A server that compares `expected` in `cells.set` lists this too. */
export const EXPECTED_FEATURE = "expected.1";
/** A server that copies pages for `pageOf` in `rows.insert` lists this too. */
export const COPIES_FEATURE = "copies.1";
export function servesTables(hello: { features?: readonly string[] }): boolean {
	return hello.features?.includes(TABLE_FEATURE) ?? false;
}

/** Revisions on the wire are the server's; the session translates its own. `q` is the query id, chosen by the client per connection. */
export type TableClientMessage =
	/**
	 * Also after every new connection, after `table.lost`, and with another `query` in place of the old one. Answered by
	 * `table.revision` or `nack`. `from` is the revision still shown: the answer then has `change`, made from `keep` and `pin` alone.
	 * Its `same` is found by comparing the whole order, also when the server has forgotten that revision.
	 */
	| ({ t: "table.subscribe" } & WireSubscription)
	/** Answered by `ack` with the `TableSchema` of an old version. */
	| { t: "table.version_schema"; n: number; versionId: string }
	/** Answered by `ack` with the Yjs document of the page of a row at an old version, in base64; `null` when it had no page. */
	| { t: "table.version_page"; n: number; versionId: string; rowId: RowId }
	/**
	 * `table.subscribe` on an old version, also repeated after a new connection. `q` is of the same kind, and every message with a `q` or
	 * a range works on it. Its rows never change: nothing is pushed, and nothing waits.
	 */
	| ({ t: "table.version_subscribe"; versionId: string } & WireSubscription)
	/** All windows the client wants. The server sends the rows of those that are new. */
	| { t: "table.window"; q: string; revision: string; windows: WindowBounds[] }
	/** Answered by `table.revision`, also when nothing waited. */
	| { t: "table.apply"; q: string; revision: string; windows: WindowBounds[]; keep?: WireKeep[]; pin?: RowId }
	/** A query is held or not. While it is, rows that own cell edits displaced stay; at the end a `table.revision` follows if any did. */
	| { t: "table.hold"; q: string; held: boolean }
	/** All rows open by themselves. `table.row` answers for the new ones, and follows them all from then on. */
	| { t: "table.open_rows"; rowIds: RowId[] }
	/** `null` releases the row: the answer is a `table.revision` when it moves or goes. */
	| { t: "table.pin"; q: string; revision: string; rowId: RowId | null }
	| { t: "table.unsubscribe"; q: string }
	/** Answered by `ack` with `RowPosition | null`. */
	| { t: "table.index"; n: number; q: string; revision: string; rowId: RowId }
	/** Answered by `ack` with the result of `readRange`. */
	| { t: "table.read"; n: number; range: CellRange }
	/**
	 * Answered by `ack` with `WireEditResult`, or `nack`. The same `changeId` never applies twice. Before the `ack` come the
	 * `table.revision` with `spliced` for each query of this connection that the edit changed.
	 */
	| { t: "table.edit"; n: number; changeId: string; ops: TableOp[] }
	/**
	 * Reverses `target`, an edit, undo, or redo of this client, as a new change. Answered by `ack` with `WireUndoResult`. A `target` that was
	 * refused or never arrived has nothing to undo: that is no error, because a client also undoes edits whose answer it never got.
	 */
	| { t: "table.reverse"; n: number; changeId: string; target: string }
	/** Answered by `ack` with `ColumnChangePreview`. */
	| { t: "table.preview"; n: number; columnId: ColumnId; next: ColumnTarget }
	/** Answered by `ack` with `CsvExportInfo`. */
	| { t: "table.inspect_export"; n: number; query?: TableQueryInput }
	/** Asks where anchors are; `table.anchors` answers, and follows them from then on. */
	| { t: "table.anchors"; addresses: string[] };
export interface WireSubscription {
	n: number;
	q: string;
	query: TableQueryInput;
	windows: WindowBounds[];
	from?: string;
	keep?: WireKeep[];
	pin?: RowId;
	held?: boolean;
}
export interface WireKeep {
	groupKey?: string;
	rowIds: RowId[];
}
export type WireEditResult = { ok: true; rows: number } | { ok: false; error: DocumentErrorCode; message: string; refused: RowRefusal[] };
export type WireUndoResult = UndoResult;

/** Without `index`, which follows from the window. */
export type WireRow = Omit<TableRow, "index" | "unconfirmed">;
export interface WireWindow extends WindowBounds {
	rows: WireRow[];
}
/** Only what changed. In `cells` and `marks`, `null` means that there is none any more. */
export interface WireRowPatch {
	id: RowId;
	cells?: Record<ColumnId, CellValue>;
	marks?: Record<ColumnId, string | null>;
	insertedBy?: string | null;
	moved?: boolean;
	deleted?: true;
	hasPage?: boolean;
}
export type TableServerMessage =
	/** After `hello`, and after every change of columns, options, or views. */
	| { t: "table.schema"; schema: TableSchema }
	/**
	 * A new revision, whole in one message. `change` is absent only as the answer to a `table.subscribe` without `from`.
	 */
	| {
			t: "table.revision";
			q: string;
			revision: string;
			change?: RevisionChange;
			total: number;
			groups?: GroupHeader[];
			summaries: Summaries;
			waiting: QueryState["waiting"];
			ignored: IgnoredPart[];
			/** The rows of the present windows; after a splice only those that came into view. */
			windows: WireWindow[];
	  }
	| { t: "table.rows"; q: string; revision: string; windows: WireWindow[] }
	/**
	 * The server no longer has the query or the order of its revision, as after hibernation: subscribe again. It answers any message
	 * with an unknown `q` so, and never sends rows of a new order under an old revision.
	 */
	| { t: "table.lost"; q: string }
	/** Values that changed in the windows, whoever changed them, and what follows from them. The order stays. */
	| { t: "table.patch"; q: string; revision: string; rows: WireRowPatch[]; summaries?: Summaries; groups?: GroupHeader[] }
	/** Others inserted, deleted, or moved rows. The session decides when to send `table.apply`. */
	| { t: "table.waiting"; q: string; revision: string; waiting: QueryState["waiting"] }
	/** A row of `table.open_rows`, with all columns, again after every change; `null` when it was deleted. */
	| { t: "table.row"; rowId: RowId; row: Omit<WireRow, "moved" | "deleted"> | null }
	/** By address. Unasked for open threads and pending changes, and whenever an answer changes. */
	| { t: "table.anchors"; places: Record<string, AnchorResolution> };
