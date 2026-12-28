/**
 * CSV files of the owner: uploaded in chunks, then applied as one change.
 *
 * Nothing holds a whole file or all of its rows. A commit reads 64 KiB of the file at a time, stores the rows of that piece where nobody sees
 * them, and lets other events run before the next piece. Only the last step, which makes the rows visible, is one transaction. When the
 * process ends before that, the chunks are still there: the client repeats the commit, and it starts again.
 */
import { type Author, type CsvCommit, DocumentError, type JsonValue } from "@pika/documents";
import { requireId } from "@pika/documents/authority";
import type { DocumentStorage } from "@pika/documents/storage";
import { type CellRefusal, type CellValue, type CsvColumnTarget, type CsvFormat, type ImportResult, type InvalidCsvCell, type SelectOptions, TABLE_LIMITS, type TableColumn, type TableSchema } from "@pika/documents/table";
import { type Parsed, refuse } from "../column-type.ts";
import { checkConventions, CSV_PREVIEW_BYTES, CsvDecoder, CsvParser } from "../csv.ts";
import type { Commit, Stage, TableEngine } from "../engine/index.ts";
import { applySchemaOp, newOptions, type SchemaOp } from "../engine/schema.ts";
import { Database, type SqlParam, type TableSql } from "../engine/sql.ts";
import { encode } from "../engine/values.ts";
import { columnType, parseCell } from "../registry.ts";
import { requireZone } from "./script.ts";

const OWNER: Author = { kind: "owner" };
const CHUNK_BYTES = CSV_PREVIEW_BYTES;
/** Of the file, between two pauses. */
const PIECE_BYTES = 64 * 1024;
/** Uploads that are neither applied nor cancelled. */
const UPLOADS = 8;
/** An upload that nobody goes on with. */
const ABANDONED_MS = 60 * 60_000;
/** How long the answer of an import can be asked for again, and a cancelled one is known as such. */
const SETTLED_MS = 24 * 60 * 60_000;
const NAMED_CELLS = 100;
const SHOWN_CHARS = 200;
/** How often a commit starts again because its columns were changed meanwhile. */
const ATTEMPTS = 3;
/** Different texts of a select column that are remembered. */
const KNOWN_TEXTS = 5_000;

export interface ImportHost {
	storage: DocumentStorage;
	/** The same database. */
	sql: TableSql;
	now: () => number;
	engine: Pick<TableEngine, "schema" | "stage" | "change">;
	/** One change of the owner. `record` stores what must be there together with it, or not at all. */
	write<T>(call: (engine: TableEngine) => Commit<T>, record: (result: T) => void): void;
	/** Lets other events run. */
	pause?: () => Promise<void>;
}
interface Upload {
	/** Also the number of its stage. */
	n: number;
	id: string;
	state: "sending" | "done" | "cancelled";
	chunks: number;
	bytes: number;
	/** Bytes of the last chunk. */
	last: number;
	/** Of the last request. */
	at: number;
	result: string | null;
}
interface Running {
	result: Promise<ImportResult>;
	stopped?: DocumentError;
}

const wrong = (message: string) => new DocumentError("invalid_request", message);
const cancelled = () => new DocumentError("not_found", "This import was cancelled");
const chunkKey = (importId: string, index: number) => `csv:${importId}:${index}`;

export class CsvImports {
	readonly #host: ImportHost;
	readonly #db: Database;
	readonly #running = new Map<string, Running>();

	constructor(host: ImportHost) {
		this.#host = host;
		this.#db = new Database(host.sql);
		this.#db.run(`CREATE TABLE IF NOT EXISTS tbl_imports (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, state TEXT NOT NULL, chunks INTEGER NOT NULL,
			bytes INTEGER NOT NULL, last INTEGER NOT NULL, at INTEGER NOT NULL, result TEXT)`);
	}
	#upload(importId: string): Upload | undefined {
		return this.#db.first<Upload>("SELECT * FROM tbl_imports WHERE id = ?", requireId(importId));
	}
	#create(importId: string, state: Upload["state"]): void {
		this.#db.run("INSERT INTO tbl_imports (id, state, chunks, bytes, last, at) VALUES (?, ?, 0, 0, 0, ?)", importId, state, this.#host.now());
	}

	// ------------------------------------------------------------------ the routes

	/** In order from 0. The last one can come again. Afterwards the alarm must be set to `nextExpiry`. */
	receive(importId: string, index: number, bytes: Uint8Array): void {
		const { storage, now } = this.#host;
		storage.transaction(() => {
			const known = this.#upload(importId);
			if (known?.state === "cancelled") throw cancelled();
			const { chunks, bytes: size, last } = known ?? { chunks: 0, bytes: 0, last: 0 };
			if (known && index === chunks - 1 && bytes.byteLength === last) return;
			if (known && (known.state !== "sending" || this.#running.has(importId))) throw wrong("This import takes no more chunks");
			if (index !== chunks) throw wrong(`Chunk ${chunks} is the next one`);
			if (bytes.byteLength === 0) throw wrong("The chunk is empty");
			if (bytes.byteLength > CHUNK_BYTES) throw new DocumentError("too_large", `A chunk is at most ${CHUNK_BYTES} bytes`, { limit: CHUNK_BYTES });
			if (size + bytes.byteLength > TABLE_LIMITS.importBytes) throw new DocumentError("too_large", `A file is at most ${TABLE_LIMITS.importBytes} bytes`, { limit: TABLE_LIMITS.importBytes });
			if (!known) {
				const { open } = this.#db.first<{ open: number }>("SELECT count(*) AS open FROM tbl_imports WHERE state = 'sending'")!;
				if (open >= UPLOADS) throw new DocumentError("too_large", `At most ${UPLOADS} files can be uploaded at the same time`, { limit: UPLOADS });
				this.#create(importId, "sending");
			}
			storage.putBlob(chunkKey(importId, index), bytes);
			this.#db.run("UPDATE tbl_imports SET chunks = chunks + 1, bytes = bytes + ?, last = ?, at = ? WHERE id = ?", bytes.byteLength, bytes.byteLength, now(), importId);
		});
	}
	/** Repeated, it gives the first answer, or waits for it. The `changeId` of the change is `importId`. */
	async commit(importId: string, input: CsvCommit): Promise<ImportResult> {
		const running = this.#running.get(importId);
		if (running) return running.result;
		const upload = this.#upload(importId);
		if (upload?.state === "cancelled") throw cancelled();
		if (upload?.state === "done") return JSON.parse(upload.result!) as ImportResult;
		if (!upload) throw new DocumentError("not_found", "This import does not exist any more; send the file again");
		if (upload.chunks !== input?.chunks || upload.bytes !== input.bytes) throw wrong("The upload is not complete");
		if (this.#host.engine.change(importId)) throw wrong("This id belongs to another change");
		const run: Running = { result: undefined as never };
		run.result = this.#run(upload, checkedCommit(input), run).finally(() => this.#running.delete(importId));
		this.#running.set(importId, run);
		return run.result;
	}
	/**
	 * Forgets the upload, or takes the import back when it was applied: rows that were edited since stay, as after any undo. Nothing with this
	 * id is accepted afterwards.
	 */
	async cancel(importId: string): Promise<void> {
		const upload = this.#upload(importId);
		if (upload?.state === "cancelled") return;
		const settle = () => this.#db.run("UPDATE tbl_imports SET state = 'cancelled', at = ?, result = NULL WHERE id = ?", this.#host.now(), importId);
		if (!upload) return this.#create(importId, "cancelled");
		if (upload.state === "done") {
			this.#host.write((engine) => engine.reverse({ changeId: `${importId}.cancel`, author: OWNER, target: importId }), settle);
		} else settle();
		const running = this.#running.get(importId);
		// It cleans up behind itself.
		if (running) running.stopped = cancelled();
		else await this.#clear(upload);
	}

	/** When `expire` has something to do, in milliseconds since 1970. */
	nextExpiry(): number | undefined {
		const { at } = this.#db.first<{ at: number | null }>("SELECT min(at + CASE state WHEN 'sending' THEN ? ELSE ? END) AS at FROM tbl_imports", ABANDONED_MS, SETTLED_MS)!;
		return at ?? undefined;
	}
	/** For the alarm of the host: removes abandoned uploads, and what is left of old ones. Returns `nextExpiry`. */
	async expire(): Promise<number | undefined> {
		const now = this.#host.now();
		for (const upload of this.#db.all<Upload>("SELECT * FROM tbl_imports")) {
			if (this.#running.has(upload.id) || upload.at + (upload.state === "sending" ? ABANDONED_MS : SETTLED_MS) > now) continue;
			// First, so that nobody goes on with it while it is removed.
			this.#db.run("UPDATE tbl_imports SET state = 'cancelled' WHERE n = ?", upload.n);
			await this.#clear(upload);
			this.#db.run("DELETE FROM tbl_imports WHERE n = ?", upload.n);
		}
		return this.nextExpiry();
	}
	/** The host lets go of the document, or deletes it: commits that go on end with an error, and touch nothing any more. */
	stop(): void {
		for (const run of this.#running.values()) run.stopped = new DocumentError("unavailable", "The document was closed");
		this.#closed = true;
	}
	#closed = false;

	// ------------------------------------------------------------------ a commit

	async #pause(run?: Running): Promise<void> {
		await (this.#host.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0))))();
		if (this.#closed) throw new DocumentError("unavailable", "The document was closed");
		if (run?.stopped) throw run.stopped;
	}
	async #run(upload: Upload, input: CsvCommit, run: Running): Promise<ImportResult> {
		const { engine, now, write } = this.#host;
		let result: ImportResult;
		this.#db.run("UPDATE tbl_imports SET at = ? WHERE n = ?", now(), upload.n);
		try {
			for (let attempt = 1; ; attempt++) {
				// Of an earlier process, or an earlier attempt.
				await this.#clearStage(upload.n, run);
				const stage = engine.stage(upload.n);
				const reading = new Reading(engine.schema, stage, input, now());
				await this.#read(upload, reading, run);
				result = reading.result(upload.id);
				// From here on nothing waits.
				if (reading.isCurrent(engine.schema)) {
					write(
						(table) => table.commitStage({ changeId: upload.id, author: OWNER, stage, schema: reading.schemaOps(), result }),
						() => this.#db.run("UPDATE tbl_imports SET state = 'done', at = ?, result = ? WHERE n = ?", now(), JSON.stringify(result), upload.n),
					);
					break;
				}
				if (attempt === ATTEMPTS) throw new DocumentError("conflict", "The columns of the table are being changed; import the file again");
			}
		} catch (error) {
			if (!this.#closed) {
				if (run.stopped) await this.#clear(upload);
				// The chunks stay: the client can commit again with another wish.
				else await this.#clearStage(upload.n);
			}
			throw error;
		}
		// Should the process end here, the client gets the same answer when it asks again, and the chunks go with `expire`.
		await this.#clearChunks(upload);
		// Taken back meanwhile.
		if (run.stopped) throw run.stopped;
		return result;
	}
	async #read({ id, chunks }: Upload, reading: Reading, run: Running): Promise<void> {
		const decoder = new CsvDecoder();
		for (let index = 0; index < chunks; index++) {
			const bytes = this.#host.storage.getBlob(chunkKey(id, index));
			if (!bytes) throw new Error(`chunk ${index} of an import is gone`);
			for (let at = 0; at < bytes.byteLength; at += PIECE_BYTES) {
				reading.read(decoder.decode(bytes.subarray(at, at + PIECE_BYTES)));
				await this.#pause(run);
			}
		}
		reading.read(decoder.decode());
		reading.end();
	}

	async #clear(upload: Upload): Promise<void> {
		await this.#clearStage(upload.n);
		await this.#clearChunks(upload);
	}
	async #clearStage(n: number, run?: Running): Promise<void> {
		while (this.#host.engine.stage(n).discard()) await this.#pause(run);
	}
	async #clearChunks({ id, chunks }: Upload): Promise<void> {
		for (let index = 0; index < chunks; index++) {
			this.#host.storage.deleteBlob(chunkKey(id, index));
			await this.#pause();
		}
	}
}

function checkedCommit(input: CsvCommit): CsvCommit {
	const { format, columns, invalid, createOptions } = input;
	if (typeof format !== "object" || format === null || typeof format.header !== "boolean" || typeof format.delimiter !== "string") throw wrong("format has delimiter, header, and conventions");
	checkConventions(format.conventions);
	if (format.conventions.timeZone !== undefined) requireZone(format.conventions.timeZone);
	if (!Array.isArray(columns)) throw wrong("columns is a list");
	if (invalid !== "refuse" && invalid !== "empty") throw wrong("invalid is refuse or empty");
	if (createOptions !== undefined && typeof createOptions !== "boolean") throw wrong("createOptions is true or false");
	return input;
}

interface Target {
	column: TableColumn;
	/** SQL column. */
	n: number;
	isNew: boolean;
	/** Options that the file adds to a column which was there. */
	added: SelectOptions["options"];
	/** The same few texts come again and again. Only for columns with options. */
	known: Map<string, Parsed<CellValue>>;
}
const hasOptions = ({ type }: TableColumn) => type === "select" || type === "multi_select";
const definitionOf = ({ type, options }: TableColumn) => JSON.stringify([type, options]);

/** One pass over the file: from its text to rows on the stage. */
class Reading {
	readonly #stage: Stage;
	readonly #format: CsvFormat;
	readonly #refuses: boolean;
	readonly #createOptions: boolean;
	readonly #at: number;
	readonly #targets: (Target | undefined)[];
	/** Of the columns that were there, when the file began to be read. */
	readonly #before = new Map<string, string>();
	readonly #parser: CsvParser;
	#rows: Map<number, SqlParam>[] = [];
	#headerRead: boolean;
	#invalid: InvalidCsvCell[] = [];
	#invalidCells = 0;
	#createdOptions = 0;

	constructor(schema: TableSchema, stage: Stage, { format, columns, invalid, createOptions = false }: CsvCommit, at: number) {
		this.#stage = stage;
		this.#format = format;
		this.#refuses = invalid === "refuse";
		this.#createOptions = createOptions;
		this.#at = at;
		this.#headerRead = !format.header;
		this.#parser = new CsvParser(format.delimiter, (cells, line) => this.#row(cells, line));
		this.#targets = this.#prepare(schema, columns);
	}
	#prepare(schema: TableSchema, columns: readonly CsvColumnTarget[]): (Target | undefined)[] {
		const seen = new Set<string>();
		// Everything is checked before room is made for the first column.
		let next = schema;
		const chosen = columns.map((target) => {
			if (target?.to === "skip") return undefined;
			if (target?.to === "new") next = applySchemaOp(next, { op: "column.add", column: target.column });
			else if (target?.to !== "column") throw wrong("A column of the file is skipped, new, or goes into a column of the table");
			const id = target.to === "new" ? target.column.id : target.columnId;
			const column = next.columns.find((c) => c.id === id);
			if (!column) throw new DocumentError("address_not_found", "A column of the table does not exist any more");
			if (seen.has(id)) throw new DocumentError("invalid_operation", `Column ${JSON.stringify(column.name)} comes twice`);
			seen.add(id);
			if (!columnType(column.type).editable) throw new DocumentError("invalid_operation", `Column ${JSON.stringify(column.name)} cannot be filled from a file`);
			return { column, isNew: target.to === "new" };
		});
		if (seen.size === 0) throw new DocumentError("invalid_operation", "Every column of the file is skipped");
		const added = chosen.flatMap((target) => (target?.isNew ? [target.column] : []));
		this.#stage.addColumns(added);
		return chosen.map((target) => {
			if (!target) return undefined;
			const { column, isNew } = target;
			if (!isNew) this.#before.set(column.id, definitionOf(column));
			return { column, isNew, n: isNew ? this.#stage.numbers[column.id]! : this.#stage.numberOf(column.id), added: [], known: new Map() };
		});
	}
	/** Whether the columns still are what the cells were read for. */
	isCurrent({ columns }: TableSchema): boolean {
		return [...this.#before].every(([id, definition]) => columns.some((column) => column.id === id && definitionOf(column) === definition));
	}

	read(text: string): void {
		this.#parser.push(text);
		this.#flush();
	}
	end(): void {
		this.#parser.end();
		this.#flush();
	}
	#flush(): void {
		const rows = this.#rows;
		this.#rows = [];
		// After the first refusal only the unreadable cells are of interest.
		if (this.#refuses && this.#invalidCells > 0) return;
		this.#stage.add(rows, OWNER, this.#at);
	}
	#row(cells: readonly string[], line: number): void {
		if (!this.#headerRead) {
			this.#headerRead = true;
			return;
		}
		const row = new Map<number, SqlParam>();
		for (const [c, text] of cells.entries()) {
			const target = this.#targets[c];
			if (!target) {
				// Nothing was said about this column, so it was not in the preview.
				if (c >= this.#targets.length && text.trim() !== "") this.#refuse(line, `Column ${c + 1}`, text, refuse("invalid", "The rows before have fewer columns").refusal);
				continue;
			}
			const result = this.#cell(target, text);
			if (!result.ok) this.#refuse(line, target.column.name, text, result.refusal);
			else if (result.value !== null) row.set(target.n, encode(target.column.type, result.value));
		}
		this.#rows.push(row);
	}
	#refuse(line: number, column: string, text: string, refusal: CellRefusal): void {
		this.#invalidCells++;
		if (this.#invalid.length === NAMED_CELLS) return;
		const cut = (value: string) => (value.length > SHOWN_CHARS ? `${value.slice(0, SHOWN_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : value);
		// The names that are missing are in the text.
		this.#invalid.push({ line, column, text: cut(text), refusal: { reason: refusal.reason, message: cut(refusal.message) } });
	}
	#cell(target: Target, text: string): Parsed<CellValue> {
		const { conventions } = this.#format;
		if (!hasOptions(target.column)) return parseCell(target.column, text, conventions);
		let result = target.known.get(text);
		if (result) return result;
		result = parseCell(target.column, text, conventions);
		if (!result.ok && result.refusal.missing && this.#createOptions && this.#addOptions(target, result.refusal.missing)) result = parseCell(target.column, text, conventions);
		if (target.known.size >= KNOWN_TEXTS) target.known.clear();
		target.known.set(text, result);
		return result;
	}
	/** All that a cell needs, or none. */
	#addOptions(target: Target, names: readonly string[]): boolean {
		const { options } = target.column.options as SelectOptions;
		if (options.length + names.length > TABLE_LIMITS.optionsPerColumn) return false;
		const made = newOptions(names, options.length);
		target.column = { ...target.column, options: { ...target.column.options, options: [...options, ...made] } } as TableColumn;
		if (!target.isNew) target.added.push(...made);
		this.#createdOptions += made.length;
		// A text that was refused before can be read now.
		for (const [text, result] of target.known) if (!result.ok) target.known.delete(text);
		return true;
	}

	schemaOps(): SchemaOp[] {
		return this.#targets.flatMap((target): SchemaOp[] => {
			if (!target) return [];
			const { column, isNew, added } = target;
			if (isNew) return [{ op: "column.add", column }];
			return added.length > 0 ? [{ op: "option.add", columnId: column.id, options: added }] : [];
		});
	}
	/** Throws when unreadable cells refuse the import. */
	result(changeId: string): ImportResult {
		const [invalidCells, invalid] = [this.#invalidCells, this.#invalid];
		const [first] = invalid;
		if (first && this.#refuses) {
			const message = `${invalidCells === 1 ? "A cell" : `${invalidCells} cells`} cannot be read. The first: line ${first.line}, column ${JSON.stringify(first.column)}: ${first.refusal.message}`;
			throw new DocumentError("invalid_operation", message, { invalidCells, invalid: invalid as unknown as JsonValue });
		}
		return { changeId, rows: this.#stage.rows, invalidCells, invalid, ...(this.#createOptions && { createdOptions: this.#createdOptions }) };
	}
}
