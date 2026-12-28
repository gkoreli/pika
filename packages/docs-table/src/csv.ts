/**
 * Reading CSV text. `CsvParser` is the only parser: it takes the text in pieces, so that a large file is never one string. `readCsv` reads a
 * whole text, and `previewCsv` the first bytes of a file.
 */
import { DocumentError } from "@pika/documents";
import { type CsvFormat, type CsvPreview, TABLE_LIMITS, type TextConventions } from "@pika/documents/table";
import { suggestColumns, suggestConventions, suggestHeader } from "./csv-types.ts";

const [QUOTE, CR, LF, BYTE_ORDER_MARK] = [34, 13, 10, 0xfeff];
/** Characters of one row, with one more per cell. A quote that is never closed would otherwise make the rest of a file one cell. */
export const CSV_ROW_CHARS = 4 * 1024 * 1024;
/** What a preview reads, and one chunk of an upload. */
export const CSV_PREVIEW_BYTES = 1024 * 1024;
const PREVIEW_ROWS = 50;
/** Of a file that is imported or previewed: more than a table has, because some can be skipped. */
const FILE_COLUMNS = 1_000;
/** Enough to tell the delimiters apart. */
const SAMPLE_CHARS = 64 * 1024;
/** Of two that fit equally well the first one: commas and bars are more often a part of the text. */
const DELIMITERS = ["\t", ";", "|", ","];

/** Where the parser is: `quote` is behind a quote in a quoted cell, which is its end, or the first of two. */
type At = "start" | "plain" | "quoted" | "quote";

/**
 * RFC 4180, and what files really contain: lines end with CRLF, LF, or CR; the last one needs no end; a quote inside an unquoted cell, and
 * text behind a closing quote, are taken as they are. Lines without anything are left out, but count; `""` is a row with one empty cell.
 */
export class CsvParser {
	readonly #delimiter: number;
	readonly #emit: (cells: string[], line: number) => void;
	readonly #maxColumns: number;
	#at: At = "start";
	#cells: string[] = [];
	#cell = "";
	/** The cell began with a quote, so it is there although it can be empty. */
	#quoted = false;
	#started = false;
	/** A line feed that comes next belongs to the line end before. */
	#afterReturn = false;
	#chars = 0;
	#line = 1;

	/** `line` counts rows from 1, as a spreadsheet does: a line break in a cell does not count. */
	constructor(delimiter: string, emit: (cells: string[], line: number) => void, maxColumns = FILE_COLUMNS) {
		this.#delimiter = checkedDelimiter(delimiter).charCodeAt(0);
		this.#emit = emit;
		this.#maxColumns = maxColumns;
	}
	push(text: string): void {
		let i = 0;
		if (!this.#started && text !== "") {
			this.#started = true;
			if (text.charCodeAt(0) === BYTE_ORDER_MARK) i = 1;
		}
		while (i < text.length) {
			switch (this.#at) {
				case "start": {
					const code = text.charCodeAt(i);
					const skip = this.#afterReturn && code === LF;
					this.#afterReturn = false;
					if (skip) {
						i++;
						break;
					}
					this.#at = code === QUOTE ? "quoted" : "plain";
					if (code === QUOTE) {
						this.#quoted = true;
						i++;
					}
					break;
				}
				case "plain": {
					let end = i;
					let code = 0;
					for (; end < text.length; end++) {
						code = text.charCodeAt(end);
						if (code === this.#delimiter || code === LF || code === CR) break;
					}
					this.#add(text, i, end);
					i = end + 1;
					if (end === text.length) break;
					if (code === this.#delimiter) this.#endCell();
					else {
						this.#afterReturn = code === CR;
						this.#endRow();
					}
					break;
				}
				case "quoted": {
					const found = text.indexOf('"', i);
					const end = found < 0 ? text.length : found;
					this.#add(text, i, end);
					i = end + 1;
					if (found >= 0) this.#at = "quote";
					break;
				}
				case "quote":
					if (text.charCodeAt(i) === QUOTE) {
						this.#cell += '"';
						this.#at = "quoted";
						i++;
					} else this.#at = "plain";
			}
		}
	}
	/** Returns whether the last row had no line end. `cut`: more of the file is to come, but not here. */
	end({ cut = false } = {}): boolean {
		if (this.#at === "quoted" && !cut) throw new DocumentError("invalid_operation", `Row ${this.#line} of the file has a quote that is never closed`, { line: this.#line });
		const open = this.#at !== "start" || this.#cells.length > 0;
		if (open) this.#endRow();
		return open;
	}
	#add(text: string, from: number, to: number): void {
		if (from === to) return;
		this.#count(to - from);
		this.#cell = this.#cell === "" ? text.slice(from, to) : this.#cell + text.slice(from, to);
	}
	#count(chars: number): void {
		this.#chars += chars;
		if (this.#chars <= CSV_ROW_CHARS) return;
		throw new DocumentError("too_large", `Row ${this.#line} of the file is too long; is a quote missing?`, { limit: CSV_ROW_CHARS, line: this.#line });
	}
	#endCell(): void {
		this.#count(1);
		if (this.#cells.length >= this.#maxColumns) throw tooMany("columns", this.#maxColumns);
		this.#cells.push(this.#cell);
		this.#cell = "";
		this.#quoted = false;
		this.#at = "start";
	}
	#endRow(): void {
		const blank = this.#cells.length === 0 && this.#cell === "" && !this.#quoted;
		this.#endCell();
		const [cells, line] = [this.#cells, this.#line++];
		this.#cells = [];
		this.#chars = 0;
		if (!blank) this.#emit(cells, line);
	}
}

/** What `readCsv` accepts. `maxCells` counts the rows without the header, each as long as the longest one, the header included. */
export interface CsvLimits {
	maxRows?: number;
	maxCells?: number;
	maxColumns?: number;
}
function tooMany(kind: "rows" | "cells" | "columns", limit: number): DocumentError {
	return new DocumentError("too_large", `The file has too many ${kind}; at most ${limit} can be read`, { limit, kind });
}

function checkedDelimiter(delimiter: unknown): string {
	if (typeof delimiter === "string" && delimiter.length === 1 && !'"\r\n\uFEFF'.includes(delimiter)) return delimiter;
	throw new DocumentError("invalid_request", "A delimiter is one character, and no quote or line break");
}
/** Fields that are absent are found from the text. */
function checkedWishes(format: Partial<CsvFormat>): Partial<CsvFormat> {
	const { delimiter, header, conventions } = format;
	if (delimiter !== undefined) checkedDelimiter(delimiter);
	if (header !== undefined && typeof header !== "boolean") throw new DocumentError("invalid_request", "header is true or false");
	if (conventions !== undefined) checkConventions(conventions);
	return format;
}
export function checkConventions(conventions: TextConventions): void {
	const { dateOrder, decimal } = typeof conventions === "object" && conventions !== null ? conventions : { decimal: "" };
	if (dateOrder !== undefined && dateOrder !== "dmy" && dateOrder !== "mdy") throw new DocumentError("invalid_request", "dateOrder is dmy or mdy");
	if (decimal !== undefined && decimal !== "." && decimal !== ",") throw new DocumentError("invalid_request", "The decimal sign is a point or a comma");
}

interface Rows {
	/** As in the file: of different lengths. */
	rows: string[][];
	/** Cells of the longest row. */
	width: number;
	/** The last row had no line end. */
	open: boolean;
}
/** Stops at the first row that is too much. While `header` is not known, the first row is not counted. */
function rowsOf(text: string, delimiter: string, { cut, header, maxRows, maxCells, maxColumns }: { cut: boolean; header?: boolean | undefined } & Required<CsvLimits>): Rows {
	const rows: string[][] = [];
	let width = 0;
	const parser = new CsvParser(delimiter, (cells) => {
		rows.push(cells);
		width = Math.max(width, cells.length);
		checkSize(rows.length - (header === false ? 0 : 1), width, { maxRows, maxCells });
	}, maxColumns);
	parser.push(text);
	const open = parser.end({ cut });
	return { rows, width, open };
}
function checkSize(rows: number, width: number, { maxRows, maxCells }: Pick<Required<CsvLimits>, "maxRows" | "maxCells">): void {
	if (rows > maxRows) throw tooMany("rows", maxRows);
	if (rows * width > maxCells) throw tooMany("cells", maxCells);
}
const UNLIMITED = { maxRows: Number.POSITIVE_INFINITY, maxCells: Number.POSITIVE_INFINITY, maxColumns: Number.POSITIVE_INFINITY };
/** The one that cuts most rows into the same number of cells, more than one. A comma when there is none. */
export function findCsvDelimiter(text: string): string {
	const sample = text.slice(0, SAMPLE_CHARS);
	let best = { delimiter: ",", share: 0 };
	for (const delimiter of DELIMITERS) {
		const { rows, open } = rowsOf(sample, delimiter, { cut: true, ...UNLIMITED });
		if (open && rows.length > 1 && sample.length < text.length) rows.pop();
		const widths = new Map<number, number>();
		for (const { length } of rows) if (length > 1) widths.set(length, (widths.get(length) ?? 0) + 1);
		const share = Math.max(0, ...widths.values()) / Math.max(1, rows.length);
		if (share > best.share) best = { delimiter, share };
	}
	return best.delimiter;
}

interface Read extends Pick<CsvPreview, "format" | "columns"> {
	/** As in the file, the header included. */
	rows: string[][];
}
/** Nothing here is padded, so that one long row among many short ones costs no more than its text. */
function read(text: string, wishes: Partial<CsvFormat>, cut: boolean, limits: Required<CsvLimits>): Read {
	const { header: wanted, conventions: given = {} } = checkedWishes(wishes);
	const delimiter = wishes.delimiter ?? findCsvDelimiter(text);
	const { rows, width, open } = rowsOf(text, delimiter, { cut, header: wanted, ...limits });
	// The first row whole, and then the cells that are there.
	const texts = Array.from({ length: width }, (_, c) => [rows[0]![c] ?? ""]);
	for (let r = 1; r < rows.length; r++) for (const [c, cell] of rows[r]!.entries()) texts[c]!.push(cell);
	// Only the last cell of a cut text can be incomplete, so it says nothing about its column.
	if (cut && open) texts[rows.at(-1)!.length - 1]!.splice(-1, 1, "");
	const header = wanted ?? suggestHeader(texts);
	checkSize(rows.length - (header ? 1 : 0), width, limits);
	const filled = texts.map((column) => column.slice(header ? 1 : 0).filter((cell) => cell.trim() !== ""));
	const conventions = suggestConventions(filled, given);
	const names = Array.from({ length: width }, (_, c) => (header ? nameOf(rows[0]![c] ?? "") : "") || `Column ${c + 1}`);
	return { format: { delimiter, header, conventions }, columns: suggestColumns(names, filled, conventions), rows };
}
/** Fills short rows. */
function padded(rows: string[][], width: number): string[][] {
	for (const row of rows) while (row.length < width) row.push("");
	return rows;
}
function nameOf(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, TABLE_LIMITS.nameChars).replace(/[\uD800-\uDBFF]$/, "").trim();
}

/**
 * `rows` has no header, and every row as many cells as there are columns. A quote that is never closed is an error, and so is a file above
 * `limits`: `too_large` with `limit` and `kind`, before anything is padded. Without them it is what a table holds: `TABLE_LIMITS.rows`,
 * `TABLE_LIMITS.columns`, and the product of both as cells.
 */
export function readCsv(text: string, format: Partial<CsvFormat> = {}, limits: CsvLimits = {}): { format: CsvFormat; columns: CsvPreview["columns"]; rows: string[][] } {
	const { maxRows = TABLE_LIMITS.rows, maxColumns = TABLE_LIMITS.columns, maxCells = TABLE_LIMITS.rows * TABLE_LIMITS.columns } = limits;
	const found = read(text, format, false, { maxRows, maxColumns, maxCells });
	return { ...found, rows: padded(found.format.header ? found.rows.slice(1) : found.rows, found.columns.length) };
}

/** The bytes of a file as text, piece by piece. Another encoding than UTF-8 is an error: replaced characters would be lost unseen. */
export class CsvDecoder {
	// The parser takes the byte order mark away.
	readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	decode(bytes?: Uint8Array): string {
		try {
			return bytes ? this.#decoder.decode(bytes, { stream: true }) : this.#decoder.decode();
		} catch (error) {
			if (!(error instanceof TypeError)) throw error;
			throw new DocumentError("invalid_operation", "The file is not UTF-8. Save it as CSV with the encoding UTF-8", { reason: "encoding" });
		}
	}
}

/** The first bytes of a file, which may end anywhere. The first of `rows` is the header, when there is one. */
export function previewCsv(start: Uint8Array, format: Partial<CsvFormat> = {}): CsvPreview {
	const found = read(new CsvDecoder().decode(start.subarray(0, CSV_PREVIEW_BYTES)), format, true, { ...UNLIMITED, maxColumns: FILE_COLUMNS });
	return { ...found, rows: padded(found.rows.slice(0, PREVIEW_ROWS), found.columns.length) };
}
