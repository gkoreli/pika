/** From a query to SQL. Every rule of an operator has one place here; the tests compare them with a plain computation. */
import { DocumentError } from "@pika/documents";
import {
	authorKey,
	type CellValue,
	type ColumnId,
	EMPTY_GROUP,
	type FilterNode,
	type Grouping,
	type IgnoredPart,
	isColumnType,
	isFilterGroup,
	isKnownView,
	type SelectOption,
	type Sort,
	type SummaryKind,
	TABLE_LIMITS,
	type TableQueryInput,
	type ViewSettings,
} from "@pika/documents/table";
import type { SortKey } from "../column-type.ts";
import { columnType, sortKeyOf } from "../registry.ts";
import { foldText, wellFormed } from "../strings.ts";
import { wallClock } from "../zone.ts";
import { checkFilter, checkSorts, optionsOf } from "./schema.ts";
import { joined, type SqlParam } from "./sql.ts";
import type { PlacedColumn, SchemaState, Store } from "./store.ts";
import { AUTOMATIC, decode, FOLDED, KEYED } from "./values.ts";

const DAY = 86_400_000;
/** Added before a division, which in SQL rounds towards zero: moments of 1970 can be before 1970 in some zone. */
const BIAS_DAYS = 10;

export interface CompiledGroup {
	/** SQL for what tells groups apart. */
	raw: string;
	grouping: Grouping;
	column: PlacedColumn;
	keyOf(raw: SortKey): string;
	/** Orders the groups, before `raw` does. */
	rankOf(raw: SortKey): SortKey;
	/** Undefined for a text, whose value is that of one of its rows. */
	valueOf(raw: SortKey): CellValue | undefined;
}
export interface CompiledSummary {
	column: PlacedColumn;
	kind: SummaryKind;
	sql: string;
}
export interface Compiled {
	from: string;
	/** Deleted rows excluded. */
	where: string;
	params: SqlParam[];
	keys: { sql: string; descending: boolean }[];
	group?: CompiledGroup;
	summaries: CompiledSummary[];
	/** SQL columns that decide about membership and order; `AUTOMATIC` has the negative ones. */
	deps: ReadonlySet<number>;
	summaryDeps: ReadonlySet<number>;
	/** It names authors, whose names can change. */
	authors: boolean;
	/** Cells to send. */
	columns: PlacedColumn[];
	ignored: IgnoredPart[];
	/** "Today", when the query depends on it. */
	today?: string;
	timeZone: string;
	needs: { fold: ReadonlySet<number>; keys: ReadonlySet<number> };
	/** Equal when rows, order, and what is sent are decided in the same way. */
	signature: string;
}

// -------------------------------------------------------------------- time zones

const offsets = new Map<string, { from: number; to: number; sql: (moment: string) => string }>();
function offsetAt(moment: number, timeZone: string): number {
	const wall = wallClock(moment, timeZone);
	return Date.parse(`${wall.length === 16 ? `${wall}:00` : wall}Z`) - moment;
}
/** SQL for a moment shifted to the wall clock of the zone. The changes of its offset are looked up day by day from `from` on. */
function wallSql(moment: string, timeZone: string, from: number, now: number): string {
	if (timeZone === "UTC") return moment;
	const known = offsets.get(timeZone);
	if (known && known.from <= from && known.to >= now + 100 * DAY) return known.sql(moment);
	const [start, end] = [from - 30 * DAY, now + 400 * DAY];
	const parts: string[] = [];
	let offset = offsetAt(start, timeZone);
	for (let at = start; at < end; at += DAY) {
		const next = offsetAt(at + DAY, timeZone);
		if (next === offset) continue;
		let [low, high] = [at, at + DAY];
		while (high - low > 1) {
			const middle = Math.floor((low + high) / 2);
			if (offsetAt(middle, timeZone) === offset) low = middle;
			else high = middle;
		}
		parts.push(`WHEN @ < ${high} THEN ${offset}`);
		offset = next;
	}
	const sql = (m: string) => (parts.length === 0 ? `(${m} + ${offset})` : `(${m} + CASE ${parts.join(" ").replaceAll("@", m)} ELSE ${offset} END)`);
	offsets.set(timeZone, { from: start, to: end, sql });
	return sql(moment);
}
export function dayIn(moment: number, timeZone: string): string {
	try {
		return wallClock(moment, timeZone).slice(0, 10);
	} catch (error) {
		if (error instanceof RangeError) throw new DocumentError("invalid_request", `Unknown time zone ${JSON.stringify(timeZone)}`);
		throw error;
	}
}
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY;
const dayText = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);
function isDay(text: string): boolean {
	return /^\d{4}-\d\d-\d\d$/.test(text) && !Number.isNaN(dayNumber(text)) && dayText(dayNumber(text)) === text;
}

// -------------------------------------------------------------------- the compiler

/** A condition that cannot be applied; the message says why. */
class Ignored extends Error {}

const TEXT_OPERATORS = new Set(["is", "is_not", "contains", "not_contains", "starts_with", "ends_with"]);
const DAY_COMPARISONS: Record<string, string> = { is: "=", is_not: "<>", before: "<", after: ">", on_or_before: "<=", on_or_after: ">=" };
const NUMBER_COMPARISONS: Record<string, string> = { eq: "=", ne: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=" };

class Compiler {
	readonly params: SqlParam[] = [];
	readonly deps = new Set<number>();
	readonly summaryDeps = new Set<number>();
	readonly fold = new Set<number>();
	readonly keys = new Set<number>();
	readonly ignored: IgnoredPart[] = [];
	/** What the SQL depends on besides itself. */
	readonly outside: unknown[] = [];
	authors = false;
	today: string | undefined;
	readonly #store: Store;
	readonly #columns: readonly PlacedColumn[];
	readonly #zone: string;
	readonly #now: number;
	#since: number | undefined;

	constructor(store: Store, columns: readonly PlacedColumn[], zone: string, now: number) {
		this.#store = store;
		this.#columns = columns;
		this.#zone = zone;
		this.#now = now;
	}

	param(value: SqlParam): string {
		const at = this.params.indexOf(value);
		return `?${at >= 0 ? at + 1 : this.params.push(value)}`;
	}
	#list(values: readonly SqlParam[]): string {
		return `(SELECT value FROM json_each(${this.param(JSON.stringify(values))}))`;
	}
	#use({ column, n }: PlacedColumn): void {
		this.deps.add(AUTOMATIC[column.type]?.dep ?? n);
	}
	#folded(n: number): string {
		this.fold.add(n);
		return `f.f${n}`;
	}
	#wall(moment: string): string {
		if (this.#zone === "UTC") return moment;
		this.#since ??= this.#store.db.first<{ at: number | null }>("SELECT min(made_at) AS at FROM tbl_rows")?.at ?? this.#now;
		return wallSql(moment, this.#zone, Math.min(this.#since, this.#now), this.#now);
	}
	/** Days since 1970 on the wall clock. */
	#dayOf(moment: string): string {
		return `((${this.#wall(moment)} + ${BIAS_DAYS * DAY}) / ${DAY} - ${BIAS_DAYS})`;
	}

	filter(node: FilterNode, part: "filter" | "quickFilter"): string | undefined {
		if (isFilterGroup(node)) {
			const terms = node.filters.flatMap((child) => this.filter(child, part) ?? []);
			return terms.length === 0 ? undefined : joined(terms, node.op === "or" ? "OR" : "AND");
		}
		try {
			const placed = this.#columns.find(({ column }) => column.id === node.columnId);
			if (!placed) throw new Ignored("This column does not exist");
			if (placed.column.type !== node.type) throw new Ignored(`The column is not of type ${node.type} any more`);
			if (!columnType(node.type).operators.includes(node.op)) throw new Ignored(`Columns of type ${node.type} have no operator ${node.op}`);
			const sql = this.#condition(placed, node.op, node.value);
			this.#use(placed);
			return `(${sql})`;
		} catch (error) {
			if (!(error instanceof Ignored)) throw error;
			this.ignored.push({ part, columnId: node.columnId, message: error.message });
			return undefined;
		}
	}
	/** The negative operators also match empty cells. */
	#condition(placed: PlacedColumn, op: string, value: unknown): string {
		const { column, n } = placed;
		const cell = AUTOMATIC[column.type]?.sql ?? `r.c${n}`;
		if (op === "is_empty") return `${cell} IS NULL`;
		if (op === "is_not_empty") return `${cell} IS NOT NULL`;
		const unless = (sql: string) => `${cell} IS NULL OR NOT (${sql})`;
		switch (column.type) {
			case "text":
			case "link":
			case "file": {
				if (!TEXT_OPERATORS.has(op) || typeof value !== "string" || value === "") throw new Ignored("There is no text to compare with yet");
				const positive = this.#text(column.type, this.#folded(n), op, foldText(wellFormed(value)).replaceAll("\0", "\x01"));
				return op === "is_not" || op === "not_contains" ? unless(positive) : `${cell} IS NOT NULL AND ${positive}`;
			}
			case "number": {
				if (typeof value !== "number" || !Number.isFinite(value)) throw new Ignored("There is no number to compare with yet");
				const compared = `${cell} ${NUMBER_COMPARISONS[op]!} ${this.param(value)}`;
				return op === "ne" ? `${cell} IS NULL OR ${compared}` : compared;
			}
			case "checkbox":
				if (typeof value !== "boolean") throw new Ignored("Say whether it is checked or not");
				return `${cell} IS ${value ? "NOT " : ""}NULL`;
			case "date":
			case "created_time":
			case "edited_time": {
				const day = this.#day(value);
				const moment = column.type !== "date";
				const compared = `${moment ? this.#dayOf(cell) : `substr(${cell}, 1, 10)`} ${DAY_COMPARISONS[op]!} ${moment ? dayNumber(day) : this.param(day)}`;
				return op === "is_not" ? `${cell} IS NULL OR ${compared}` : compared;
			}
			default: {
				if (!Array.isArray(value) || value.length === 0 || !value.every((id) => typeof id === "string")) throw new Ignored("Nothing was chosen yet");
				const ids = value as string[];
				if (column.type === "multi_select") {
					const has = (id: string) => `instr(${cell}, ${id}) > 0`;
					const each = `FROM json_each(${this.param(JSON.stringify(ids.map((id) => JSON.stringify(id))))}) j WHERE`;
					if (op === "all_of") return `${cell} IS NOT NULL AND NOT EXISTS (SELECT 1 ${each} NOT ${has("j.value")})`;
					const any = `EXISTS (SELECT 1 ${each} ${has("j.value")})`;
					return op === "none_of" ? unless(any) : `${cell} IS NOT NULL AND ${any}`;
				}
				const any = column.type === "select" ? `${cell} IN ${this.#list(ids)}` : `${cell} IN (SELECT n FROM tbl_authors WHERE key IN ${this.#list(ids)})`;
				return op === "none_of" ? unless(any) : any;
			}
		}
	}
	/** Links and files keep each of their texts between line breaks, see `foldOf`. */
	#text(type: string, cell: string, op: string, text: string): string {
		const lines = type !== "text";
		if (text === "" && op !== "is" && op !== "is_not") return "1";
		// Their texts have no line breaks; those in the cell are only between them.
		if (lines && text.includes("\n")) return "0";
		const p = (value: string) => this.param(value);
		switch (op) {
			case "is":
			case "is_not":
				return lines ? `instr(${cell}, ${p(`\n${text}\n`)}) > 0` : `${cell} = ${p(text)}`;
			case "starts_with":
				return lines ? `instr(${cell}, ${p(`\n${text}`)}) > 0` : `substr(${cell}, 1, length(${p(text)})) = ${p(text)}`;
			case "ends_with":
				return lines ? `instr(${cell}, ${p(`${text}\n`)}) > 0` : `substr(${cell}, -length(${p(text)})) = ${p(text)}`;
			default:
				return `instr(${cell}, ${p(text)}) > 0`;
		}
	}
	#day(value: unknown): string {
		if (typeof value === "string" && isDay(value.slice(0, 10))) return value.slice(0, 10);
		const days = typeof value === "object" && value !== null ? (value as { daysFromToday?: unknown }).daysFromToday : undefined;
		if (typeof days !== "number" || !Number.isSafeInteger(days) || Math.abs(days) > 1_000_000) throw new Ignored("There is no day to compare with yet");
		this.today = dayIn(this.#now, this.#zone);
		return dayText(dayNumber(this.today) + days);
	}

	/** Cells as they are shown; not checkboxes, and not types of newer versions. */
	search(text: string, columns: readonly PlacedColumn[]): string {
		const needle = foldText(wellFormed(text)).replaceAll("\0", "\x01");
		if (needle === "") return "1";
		const terms = columns.flatMap((placed) => {
			const sql = this.#searched(placed, needle);
			if (sql !== undefined) this.#use(placed);
			return sql ?? [];
		});
		return `(${joined(terms, "OR")})`;
	}
	#searched({ column, n }: PlacedColumn, needle: string): string | undefined {
		const has = (sql: string) => `ifnull(instr(${sql}, ${this.param(needle)}), 0) > 0`;
		// Line breaks in the folded cell of another type only separate its texts.
		if (FOLDED.has(column.type)) return column.type !== "text" && needle.includes("\n") ? undefined : has(this.#folded(n));
		switch (column.type) {
			case "date":
				return has(`replace(replace(r.c${n}, ' ', ' – '), 'T', ' ')`);
			case "created_time":
			case "edited_time":
				return has(`strftime('%Y-%m-%d %H:%M', ${this.#wall(AUTOMATIC[column.type]!.sql)} / 1000, 'unixepoch')`);
			case "select":
			case "multi_select": {
				const found = optionsOf(column).filter((option) => foldText(option.name).includes(needle)).map((option) => option.id);
				// Listed also when nothing matches: another name can match later.
				if (column.type === "select") return `ifnull(r.c${n} IN ${this.#list(found)}, 0)`;
				return `(r.c${n} IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(${this.param(JSON.stringify(found.map((id) => JSON.stringify(id))))}) j WHERE instr(r.c${n}, j.value) > 0))`;
			}
			case "created_by":
			case "edited_by": {
				this.authors = true;
				const authors = this.#store.db.all<{ n: number; author: string }>("SELECT n, author FROM tbl_authors");
				const found = authors.filter(({ author }) => foldText(columnType(column.type).format(JSON.parse(author), {}, {})).includes(needle));
				return `${AUTOMATIC[column.type]!.sql} IN ${this.#list(found.map((author) => author.n))}`;
			}
			default:
				return undefined;
		}
	}

	#sortable({ column, n }: PlacedColumn): string | undefined {
		if (KEYED.has(column.type)) {
			this.keys.add(n);
			if (column.type === "multi_select") this.outside.push(optionsOf(column).map((option) => option.id));
			return `k.k${n}`;
		}
		switch (column.type) {
			case "number":
			case "date":
				return `r.c${n}`;
			case "checkbox":
				return `(r.c${n} IS NOT NULL)`;
			case "select":
				this.outside.push(optionsOf(column).map((option) => option.id));
				return `(SELECT pos FROM tbl_options WHERE col = ${n} AND id = r.c${n})`;
			case "created_time":
			case "edited_time":
				return AUTOMATIC[column.type]!.sql;
			case "created_by":
			case "edited_by":
				this.authors = true;
				return `(SELECT sort FROM tbl_authors WHERE n = ${AUTOMATIC[column.type]!.sql})`;
			default:
				return undefined;
		}
	}
	sorts(sorts: readonly Sort[]): Compiled["keys"] {
		return sorts.flatMap(({ columnId, direction }) => {
			const placed = this.#columns.find(({ column }) => column.id === columnId);
			const sql = placed && this.#sortable(placed);
			if (!sql) {
				this.ignored.push({ part: "sort", columnId, message: placed ? `Columns of type ${placed.column.type} cannot be sorted` : "This column does not exist" });
				return [];
			}
			this.#use(placed);
			return [{ sql, descending: direction === "desc" }];
		});
	}
	group(grouping: Grouping): CompiledGroup | undefined {
		const column = this.#columns.find((placed) => placed.column.id === grouping.columnId);
		if (!column || !columnType(column.column.type).groupable) {
			const message = column ? `Rows cannot be grouped by a column of type ${column.column.type}` : "This column does not exist";
			this.ignored.push({ part: "group", columnId: grouping.columnId, message });
			return undefined;
		}
		this.#use(column);
		const { type } = column.column;
		type Of = Pick<CompiledGroup, "valueOf"> & Partial<Pick<CompiledGroup, "keyOf" | "rankOf">>;
		const keyed = (raw: string, { valueOf: value, keyOf: text = String, rankOf = () => null }: Of): CompiledGroup => ({
			raw, grouping, column, rankOf: (key) => (key === null ? null : rankOf(key)),
			keyOf: (key) => (key === null ? EMPTY_GROUP : `=${text(key)}`), valueOf: (key) => (key === null ? null : value(key)),
		});
		const cell = `r.c${column.n}`;
		switch (type) {
			case "date":
				return keyed(`substr(${cell}, 1, 10)`, { valueOf: (day) => ({ start: day as string }) });
			case "created_time":
			case "edited_time":
				return keyed(this.#dayOf(AUTOMATIC[type]!.sql), { valueOf: (day) => ({ start: dayText(day as number) }), keyOf: (day) => dayText(day as number) });
			case "select": {
				const positions = new Map(optionsOf(column.column).map((option, i) => [option.id, i]));
				return keyed(cell, { valueOf: (id) => id, rankOf: (id) => positions.get(id as string) ?? positions.size });
			}
			case "created_by":
			case "edited_by": {
				this.authors = true;
				const author = (n: SortKey) => this.#store.authorOf(n as number);
				return keyed(AUTOMATIC[type]!.sql, {
					valueOf: (n) => author(n) as unknown as CellValue, keyOf: (n) => authorKey(author(n)), rankOf: (n) => sortKeyOf(column.column, author(n) as unknown as CellValue),
				});
			}
			case "text":
				return keyed(this.#sortable(column)!, { valueOf: () => undefined });
			default:
				return keyed(cell, { valueOf: (value) => decode(type, value) });
		}
	}
	summary(columnId: ColumnId, kind: SummaryKind): CompiledSummary[] {
		const column = this.#columns.find((placed) => placed.column.id === columnId);
		if (!column || !columnType(column.column.type).summaries.includes(kind)) {
			this.ignored.push({ part: "summary", columnId, message: column ? `Columns of type ${column.column.type} have no ${kind}` : "This column does not exist" });
			return [];
		}
		this.summaryDeps.add(AUTOMATIC[column.column.type]?.dep ?? column.n);
		return [{ column, kind, sql: summarySql(column, kind) }];
	}
}

function summarySql({ column, n }: PlacedColumn, kind: SummaryKind): string {
	const cell = AUTOMATIC[column.type]?.sql ?? `r.c${n}`;
	switch (kind) {
		case "count":
			return "count(*)";
		case "filled":
			return `count(${cell})`;
		case "empty":
			return `count(*) - count(${cell})`;
		// As a float: whole numbers would overflow, and end with an error.
		case "sum":
			return `sum(CAST(${cell} AS REAL))`;
		case "average":
			return `avg(${cell})`;
		default:
			return `${kind}(${cell})`;
	}
}
export function summaryValue({ column, kind }: CompiledSummary, stored: SqlParam): CellValue {
	if (stored === null || (typeof stored === "number" && !Number.isFinite(stored))) return null;
	return (kind === "min" || kind === "max") && !AUTOMATIC[column.column.type] ? decode(column.column.type, stored) : stored;
}

/** The settings a query runs with, and the columns whose cells it sends. */
function settingsOf(state: SchemaState, input: TableQueryInput): { settings: Omit<ViewSettings, "columns">; columnIds: ColumnId[]; summaries: { columnId: ColumnId; kinds: SummaryKind[] }[] } {
	const { schema } = state;
	if ("definition" in input) {
		const { columnIds, summaries = [], ...settings } = input.definition;
		return { settings, columnIds: columnIds ?? schema.columns.map((column) => column.id), summaries };
	}
	const view = schema.views.find((v) => v.id === input.viewId);
	if (!view) throw new DocumentError("not_found", "This view does not exist");
	if (!isKnownView(view)) throw new DocumentError("unsupported_type", `Views of type ${JSON.stringify(view.type)} cannot be opened here`);
	const listed = new Map(view.columns.map((column) => [column.columnId, column]));
	const shown = new Set(view.columns.filter((column) => !column.hidden).map((column) => column.columnId));
	if (view.type === "table") for (const { id } of schema.columns) if (!listed.has(id)) shown.add(id);
	// Names the row on a card, and tells where a card belongs.
	shown.add(schema.primaryColumnId);
	if (view.group) shown.add(view.group.columnId);
	return {
		settings: view,
		columnIds: [...shown],
		summaries: view.columns.flatMap(({ columnId, hidden, summaries }) => (summaries && !hidden ? [{ columnId, kinds: summaries }] : [])),
	};
}

export interface CompileOptions {
	now: number;
	/** More groups than allowed were found. */
	withoutGroup?: boolean;
	/** Instead of the present one. */
	state?: SchemaState;
}
export function compile(store: Store, input: TableQueryInput, { now, withoutGroup, state = store.state }: CompileOptions): Compiled {
	const { settings, columnIds, summaries } = settingsOf(state, input);
	const sorts = input.quickSorts ?? settings.sorts ?? [];
	checkFilter(settings.filter);
	checkFilter(input.quickFilter);
	checkSorts(sorts);
	const timeZone = input.timeZone ?? "UTC";
	dayIn(now, timeZone);
	const placed = state.schema.columns.map((column) => ({ column, n: state.numbers[column.id]! }));
	const compiler = new Compiler(store, placed, timeZone, now);
	const sent = new Set(columnIds);
	const columns = placed.filter(({ column }) => sent.has(column.id));
	if (
		input.reviewRows !== undefined &&
		(!Array.isArray(input.reviewRows) ||
			input.reviewRows.length > TABLE_LIMITS.rows ||
			input.reviewRows.some((id) => typeof id !== "string" || id.length > 128))
	)
		throw new DocumentError("invalid_request", "Invalid rows for review");
	const where = joined(
		[
			"r.gone IS NULL",
			input.reviewRows ? "r.rid IN (SELECT value FROM json_each(" + compiler.param(JSON.stringify(input.reviewRows)) + "))" : [],
			(settings.filter && compiler.filter(settings.filter, "filter")) ?? [],
			(input.quickFilter && compiler.filter(input.quickFilter, "quickFilter")) ?? [],
			input.search ? compiler.search(input.search, columns) : [],
		].flat(),
		"AND",
	);
	const group = settings.group && !withoutGroup ? compiler.group(settings.group) : undefined;
	if (settings.group && withoutGroup) {
		compiler.ignored.push({ part: "group", columnId: settings.group.columnId, message: "This column has too many different values to group by" });
	}
	const keys = compiler.sorts(sorts);
	const compiledSummaries = summaries.flatMap(({ columnId, kinds }) => kinds.flatMap((kind) => compiler.summary(columnId, kind)));
	const from = [
		"tbl_rows r",
		compiler.fold.size > 0 ? "CROSS JOIN tbl_fold f ON f.id = r.id" : "",
		compiler.keys.size > 0 ? "CROSS JOIN tbl_keys k ON k.id = r.id" : "",
	].join(" ");
	const shape = (column: PlacedColumn) => [column.column.id, column.n, column.column.type];
	return {
		from, where, params: compiler.params, keys, ...(group && { group }), summaries: compiledSummaries,
		deps: compiler.deps, summaryDeps: compiler.summaryDeps, authors: compiler.authors, columns, ignored: compiler.ignored,
		...(compiler.today !== undefined && { today: compiler.today }), timeZone, needs: { fold: compiler.fold, keys: compiler.keys },
		signature: JSON.stringify([
			from, where, compiler.params, keys, group && [group.raw, group.grouping, optionIds(group.column)],
			compiledSummaries.map((s) => [shape(s.column), s.kind]), columns.map(shape), compiler.ignored, compiler.outside,
		]),
	};
}
const optionIds = ({ column }: PlacedColumn) => optionsOf(column).map((option: SelectOption) => option.id);
export const isAutomatic = (type: string) => isColumnType(type) && AUTOMATIC[type] !== undefined;
