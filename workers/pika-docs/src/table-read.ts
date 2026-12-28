/** A table as text for an agent: columns, views, and rows with their addresses, in parts that fit. */
import { scriptHelp } from "@pika/docs-script/reference";
import type { TableAuthority, TableReads } from "@pika/docs-table/authority";
import { byteLength, DocumentError, DOCUMENT_LIMITS as LIMITS, type JsonValue, type ReadRequest, type ReadResult } from "@pika/documents";
import { type AgentRow, type AgentTableDescription, placeOfAddress, type RowId, TABLE_LIMITS } from "@pika/documents/table";

export const TABLE_HELP = `A table has typed columns, views, and rows. Reading it lists the columns and views with their ids, and then the rows, one per line: the address of the row and its filled cells as JSON.
Addresses: \`row:<id>\` is one row with all its cells and its page, \`row:<id>/<column id>\` one cell, \`column:<id>\` one column with all its options. Read one of them to see what a list had to cut.
Tables are changed with the tool document_script. Without that tool you can read a table, and read and answer its comments.`;

/** Characters of one text in a list of rows. */
const LISTED_CHARS = 300;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Bytes `from` to at most `from + size`, not in the middle of a character. */
function slice(bytes: Uint8Array, from: number, size: number): { text: string; end: number } {
	let end = Math.min(bytes.byteLength, from + size);
	while (end < bytes.byteLength && end > from && (bytes[end]! & 0xc0) === 0x80) end--;
	return { text: decoder.decode(bytes.subarray(from, end)), end };
}
const cut = (line: string, size: number) => (byteLength(line) <= size ? line : `${slice(encoder.encode(line), 0, size - 3).text}…`);
const badCursor = () => new DocumentError("invalid_request", "This cursor does not belong here; read again without it");

function columnLine({ id, name, type, primary, editable, settings, options, optionCount = 0, filled }: AgentTableDescription["columns"][number]): string {
	const parts = [
		`column:${id} ${JSON.stringify(name)} ${type}`,
		...(primary ? ["primary"] : []),
		...(editable ? [] : ["not editable"]),
		`${filled} filled`,
		...(settings && Object.keys(settings).length > 0 ? [JSON.stringify(settings)] : []),
		...(options ? [`${optionCount} options: ${options.map((option) => JSON.stringify(option)).join(", ")}${optionCount > options.length ? ", …" : ""}`] : []),
	];
	return parts.join(" · ");
}
function viewLine({ id, name, type, rows, filter, group, sorts }: AgentTableDescription["views"][number]): string {
	const more = { ...(filter && { filter }), ...(group && { group }), ...(sorts && { sorts }) };
	return `view ${id} ${JSON.stringify(name)} ${type} · ${rows} rows${Object.keys(more).length > 0 ? ` · ${JSON.stringify(more)}` : ""}`;
}
function listed(value: JsonValue): JsonValue {
	if (typeof value === "string") return value.length > LISTED_CHARS ? `${value.slice(0, LISTED_CHARS).replace(/[\uD800-\uDBFF]$/, "")}…` : value;
	return Array.isArray(value) ? value.map(listed) : value;
}
const rowLine = ({ id, cells, hasPage }: AgentRow) =>
	`row:${id} ${JSON.stringify(Object.fromEntries(Object.entries(cells).map(([key, value]) => [key, listed(value)])))}${hasPage ? " · has a page" : ""}`;

/**
 * The whole table. The cursor carries the revision at the first part, and every part gives that one as `seen`: what changed after it is
 * unknown to the agent, also when a later part shows it.
 */
function readAll(reads: TableReads, cursor: string | undefined, maxBytes: number): ReadResult & { seen: number } {
	const [, part = "head", at = "", place = ""] = cursor === undefined ? [] : (/^(head|rows)\.(\d+)\.([\w.]*)$/.exec(cursor) ?? ["", "?"]);
	if (part === "?") throw badCursor();
	const seen = cursor === undefined ? reads.revision : Number(at);
	const lineBytes = Math.floor(maxBytes / 3);
	const lines: string[] = [];
	let room = maxBytes;
	const add = (line: string): boolean => {
		const size = byteLength(line) + 1;
		if (size > room) return false;
		lines.push(line);
		room -= size;
		return true;
	};
	const answer = (next?: string) => ({ content: lines.join("\n"), ...(next !== undefined && { next }), seen });

	if (part === "head") {
		const [, schema, from] = cursor === undefined ? [] : (/^(\d+)\.(\d+)$/.exec(place) ?? []);
		if (cursor !== undefined && (schema === undefined || Number(schema) !== reads.schema.revision)) throw new DocumentError("conflict", "The columns or views changed meanwhile; read again without the cursor");
		const { rows, columns, views } = reads.describe();
		const head = [`${rows} rows, ${columns.length} columns, ${views.length} views. A text that ends with … is cut; read its address to see all of it.`, ...columns.map(columnLine), ...views.map(viewLine)];
		for (let i = Number(from ?? 0); i < head.length; i++) if (!add(cut(head[i]!, lineBytes))) return answer(`head.${seen}.${reads.schema.revision}.${i}`);
	}
	const after = part === "rows" && place !== "" ? { cursor: place } : {};
	const page = reads.query({ limit: TABLE_LIMITS.agentRows, ...after });
	if (page.changedSince) add("Rows were added, deleted, or moved since the first part: some can be missing here or come twice.");
	const start = place !== "" && part === "rows" ? Number.parseInt(place, 10) : 0;
	const texts = page.rows.map((row) => cut(rowLine(row), lineBytes));
	const heading = (shown: number) => (page.total === 0 ? "There are no rows." : `Rows ${start + 1} to ${start + shown} of ${page.total}:`);
	const reserved = byteLength(heading(TABLE_LIMITS.agentRows)) + 1;
	let count = 0;
	for (let left = room - reserved; count < texts.length; count++) {
		left -= byteLength(texts[count]!) + 1;
		if (left < 0) break;
	}
	if (count === 0 && page.total > start) return answer(`rows.${seen}.${place && part === "rows" ? place : ""}`);
	if (page.rows.length > 0 || start === 0) for (const line of [heading(count), ...texts.slice(0, count)]) lines.push(line);
	// The engine names the place behind the last row that fits.
	const next = count === page.rows.length ? page.next : reads.query({ limit: count, ...after }).next;
	return answer(next === undefined ? undefined : `rows.${seen}.${next}`);
}

/** A text in parts; the cursor counts bytes. */
function readText(text: string, cursor: string | undefined, maxBytes: number): ReadResult {
	const bytes = encoder.encode(text);
	const from = cursor === undefined ? 0 : /^\d+$/.test(cursor) ? Number(cursor) : Number.NaN;
	if (!(from <= bytes.byteLength)) throw badCursor();
	const { text: content, end } = slice(bytes, from, maxBytes);
	return { content, ...(end < bytes.byteLength && { next: String(end) }) };
}
/** The cells, then the page of the row as the type `text` reads it. */
function readRow(reads: TableReads, rowId: RowId, cursor: string | undefined, maxBytes: number): ReadResult {
	const inPage = cursor?.startsWith("page.");
	const pageCursor = inPage ? cursor!.slice(5) : "";
	const { row, page } = reads.row({ row: rowId, maxBytes, ...(pageCursor && { cursor: pageCursor }) });
	const pageResult = (): ReadResult => (page ? { content: page.content, ...(page.next !== undefined && { next: `page.${page.next}` }) } : { content: "" });
	if (inPage) return pageResult();
	const names = new Map(reads.schema.columns.map((column) => [column.name, column.id]));
	const cells = Object.entries(row.cells).map(([key, value]) => `row:${rowId}/${names.get(key) ?? key} ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
	const text = [`row:${rowId}`, ...(cells.length > 0 ? cells : ["All cells are empty."]), page ? "The page of the row:" : "The row has no page."].join("\n");
	const part = readText(text, cursor, maxBytes);
	if (part.next !== undefined || !page) return part;
	const whole = `${part.content}\n${page.content}`;
	return page.next === undefined && byteLength(whole) <= maxBytes ? { content: whole } : { ...part, next: "page." };
}
function readAt(reads: TableReads, { address, cursor }: ReadRequest & { address: string }, maxBytes: number): ReadResult {
	const place = placeOfAddress(address);
	if (!place) throw new DocumentError("address_not_found", `There is no place ${JSON.stringify(address)}; addresses look like row:<id>, row:<id>/<column id>, and column:<id>`);
	if (place.kind === "row") return readRow(reads, place.rowId, cursor, maxBytes);
	const column = reads.schema.columns.find(({ id }) => id === place.columnId);
	if (!column) throw new DocumentError("address_not_found", `There is no column ${place.columnId}`);
	if (place.kind === "column") return readText(JSON.stringify(column), cursor, maxBytes);
	const { cells } = reads.row({ row: place.rowId, maxBytes: 1 }).row;
	const value = cells[column.id] ?? cells[column.name] ?? null;
	return readText(typeof value === "string" ? value : JSON.stringify(value), cursor, maxBytes);
}

export function readTableProposal(proposal: ReturnType<TableAuthority["proposalForRead"]>, request: ReadRequest) {
	const text = [
		"Proposal by " + proposal.author + " (not applied)",
		proposal.summary,
		...proposal.places.map((place) => JSON.stringify(place)),
	].join("\n");
	return { ...readText(text, request.cursor, Math.min(request.maxBytes, LIMITS.agentReadBytes)), help: TABLE_HELP };
}

export function readTable(reads: TableReads, request: ReadRequest, scripts: boolean): ReadResult & { help: string; seen?: number } {
	const help = (scripts && scriptHelp("table")) || TABLE_HELP;
	const maxBytes = Math.min(request.maxBytes, LIMITS.agentReadBytes);
	const { address, cursor } = request;
	return { ...(address === undefined ? readAll(reads, cursor, maxBytes) : readAt(reads, { ...request, address }, maxBytes)), help };
}
