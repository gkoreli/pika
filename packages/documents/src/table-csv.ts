/** Import and export of CSV over HTTP, beside the live connection, so that a large file does not hold up edits. */
import { newId } from "./encoding.ts";
import type { CsvCommit, DocumentsRemote } from "./remote.ts";
import { createStore } from "./store.ts";
import { type CsvExport, type CsvFormat, type CsvImport, type CsvPreview, type ImportJob, type ImportProgress, type ImportResult, TABLE_LIMITS } from "./table.ts";
import { DocumentError } from "./types.ts";

/** Of one upload, and the most a preview reads. */
export const CSV_CHUNK_BYTES = 1024 * 1024;
/** Waits before a request without an answer is repeated. */
const RETRY_MS = [500, 1_000, 2_000, 4_000, 8_000];

const tooLarge = () => new DocumentError("too_large", `A file is at most ${TABLE_LIMITS.importBytes} bytes`, { limit: TABLE_LIMITS.importBytes });
const isUnanswered = (error: unknown) => error instanceof DocumentError && error.code === "unavailable";

export class TableCsv {
	readonly #remote: DocumentsRemote;
	readonly #id: string;
	constructor(remote: DocumentsRemote, documentId: string) {
		this.#remote = remote;
		this.#id = documentId;
	}
	#need<K extends "previewCsv" | "sendCsvChunk" | "commitCsv" | "cancelCsv" | "exportCsv">(name: K): NonNullable<DocumentsRemote[K]> {
		const method = this.#remote[name];
		if (!method) throw new DocumentError("unavailable", "CSV files cannot be read or written here");
		return method.bind(this.#remote) as NonNullable<DocumentsRemote[K]>;
	}

	preview(start: Uint8Array, format: Partial<CsvFormat>): Promise<CsvPreview> {
		return this.#need("previewCsv")(this.#id, start.subarray(0, CSV_CHUNK_BYTES), format);
	}
	import(input: CsvImport, applied: (result: ImportResult) => void): ImportJob {
		const [send, commit, cancel] = [this.#need("sendCsvChunk"), this.#need("commitCsv"), this.#need("cancelCsv")];
		const importId = newId("imp");
		return new Import(input, applied, {
			send: (index, bytes, signal) => send(this.#id, importId, index, bytes, signal),
			commit: (body, signal) => commit(this.#id, importId, body, signal),
			cancel: () => cancel(this.#id, importId),
		});
	}
	/** Every iteration is an export of its own, which begins with the first `next`. */
	export(input: CsvExport): AsyncIterable<Uint8Array> {
		const open = this.#need("exportCsv");
		return { [Symbol.asyncIterator]: () => new ExportReader((signal) => open(this.#id, input, signal)) };
	}
}

const DONE: IteratorReturnResult<undefined> = { done: true, value: undefined };
/** Not a generator: there `return` waits behind a `next` that got no answer, and the server would go on until then. */
class ExportReader implements AsyncIterator<Uint8Array, undefined> {
	readonly #open: (signal: AbortSignal) => Promise<AsyncIterable<Uint8Array>>;
	readonly #abort = new AbortController();
	/** Settles when the reader goes away, and not when the server fails. */
	readonly #stopped: Promise<typeof DONE>;
	#stop!: (done: typeof DONE) => void;
	#parts: Promise<AsyncIterator<Uint8Array>> | undefined;
	/** One `next` after the other, as in a generator. */
	#last: Promise<unknown> = Promise.resolve();
	#ended = false;

	constructor(open: (signal: AbortSignal) => Promise<AsyncIterable<Uint8Array>>) {
		this.#open = open;
		this.#stopped = new Promise((resolve) => (this.#stop = resolve));
	}
	next(): Promise<IteratorResult<Uint8Array, undefined>> {
		const next = this.#last.then(() => this.#read());
		// What fails is told by `next` itself, unless the reader has gone.
		next.catch(() => {});
		this.#last = next.catch(() => {});
		return Promise.race([this.#stopped, next]);
	}
	async #read(): Promise<IteratorResult<Uint8Array, undefined>> {
		if (this.#ended) return DONE;
		try {
			this.#parts ??= this.#open(this.#abort.signal).then((parts) => parts[Symbol.asyncIterator]());
			const { done, value } = await (await this.#parts).next();
			if (!done) return { done: false, value };
			this.#ended = true;
			return DONE;
		} catch (error) {
			this.#ended = true;
			this.#abort.abort();
			throw error;
		}
	}
	/** Stops the server at once, and waits for nothing. */
	return(): Promise<IteratorResult<Uint8Array, undefined>> {
		this.#ended = true;
		this.#stop(DONE);
		this.#abort.abort();
		// A source that ends by itself lets go of what it holds; one that is stuck is only aborted.
		this.#parts?.then((parts) => parts.return?.()).catch(() => {});
		return Promise.resolve(DONE);
	}
}

/** The same bytes in pieces of `CSV_CHUNK_BYTES`, the last one shorter. */
async function* pieces(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
	let piece = new Uint8Array(CSV_CHUNK_BYTES);
	let used = 0;
	let total = 0;
	for await (const part of source) {
		total += part.byteLength;
		if (total > TABLE_LIMITS.importBytes) throw tooLarge();
		for (let at = 0; at < part.byteLength; ) {
			const taken = part.subarray(at, at + piece.byteLength - used);
			piece.set(taken, used);
			at += taken.byteLength;
			used += taken.byteLength;
			if (used < piece.byteLength) continue;
			yield piece;
			piece = new Uint8Array(CSV_CHUNK_BYTES);
			used = 0;
		}
	}
	if (used > 0) yield piece.subarray(0, used);
}

interface ImportCalls {
	send(index: number, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
	commit(body: CsvCommit, signal: AbortSignal): Promise<ImportResult>;
	/** Also takes back an import that was applied already. */
	cancel(): Promise<void>;
}

class Import implements ImportJob {
	readonly progress = createStore<ImportProgress>({ state: "sending", bytesSent: 0, rows: 0 });
	readonly result: Promise<ImportResult>;
	readonly #calls: ImportCalls;
	readonly #abort = new AbortController();
	/** Rejects when the import is cancelled, so that nothing has to be waited for. */
	readonly #cancelled: Promise<never>;

	constructor(input: CsvImport, applied: (result: ImportResult) => void, calls: ImportCalls) {
		this.#calls = calls;
		this.#cancelled = new Promise((_, reject) => {
			const stop = () => reject(new DocumentError("unavailable", "The import was cancelled", { reason: "cancelled" }));
			this.#abort.signal.addEventListener("abort", stop, { once: true });
		});
		this.#cancelled.catch(() => {});
		this.result = this.#run(input, applied);
		// `progress` tells the failure as well.
		this.result.catch(() => {});
	}
	cancel(): void {
		const { state } = this.progress.get();
		if (state === "sending" || state === "applying") this.#abort.abort();
	}
	#show(patch: Partial<ImportProgress>): void {
		this.progress.set({ ...this.progress.get(), ...patch });
	}

	async #run(input: CsvImport, applied: (result: ImportResult) => void): Promise<ImportResult> {
		// So that a listener added right after the call misses nothing.
		await Promise.resolve();
		let committing = false;
		try {
			if ((input.bytes ?? 0) > TABLE_LIMITS.importBytes) throw tooLarge();
			const { signal } = this.#abort;
			const chunks = await this.#send(input.chunks);
			committing = true;
			this.#show({ state: "applying" });
			const { format, columns, invalid, createOptions } = input;
			const body: CsvCommit = { chunks, bytes: this.progress.get().bytesSent, format, columns, invalid, ...(createOptions !== undefined && { createOptions }) };
			const result = await this.#stoppable(this.#repeat(() => this.#calls.commit(body, signal)));
			this.#show({ state: "done", rows: result.rows });
			applied(result);
			return result;
		} catch (cause) {
			const error = cause instanceof DocumentError ? cause : new DocumentError("unavailable", `The file could not be read (${cause instanceof Error ? cause.message : String(cause)})`);
			const cancelled = this.#abort.signal.aborted;
			// Without the answer to the commit nobody here knows whether it happened, so it must be taken back.
			if (committing && isUnanswered(error)) {
				try {
					await this.#repeat(() => this.#calls.cancel(), false);
				} catch {
					this.#show({ state: "failed" });
					throw new DocumentError("unavailable", "The server cannot be reached, so the rows may have been imported. Look at the table before you try again", { reason: "unknown" });
				}
			} else {
				// Nothing is visible yet. The server deletes an upload that is left alone, should this not reach it.
				this.#calls.cancel().catch(() => {});
			}
			this.#show({ state: cancelled ? "cancelled" : "failed" });
			throw error;
		}
	}

	async #send(source: AsyncIterable<Uint8Array>): Promise<number> {
		const { signal } = this.#abort;
		const file = pieces(source);
		let index = 0;
		try {
			for (;;) {
				const next = await this.#stoppable(file.next());
				if (next.done) break;
				await this.#stoppable(this.#repeat(() => this.#calls.send(index, next.value, signal)));
				index++;
				this.#show({ bytesSent: this.progress.get().bytesSent + next.value.byteLength });
			}
		} finally {
			// Not awaited: a file that does not answer must not hold up the cancelling. The reason for leaving early is thrown already.
			file.return(undefined).catch(() => {});
		}
		if (index === 0) throw new DocumentError("invalid_request", "The file is empty");
		return index;
	}

	#stoppable<T>(work: Promise<T>): Promise<T> {
		work.catch(() => {});
		return Promise.race([work, this.#cancelled]);
	}
	/** Every request can be repeated: the server knows the import and the number of the chunk. */
	async #repeat<T>(run: () => Promise<T>, stoppable = true): Promise<T> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await run();
			} catch (error) {
				const wait = RETRY_MS[attempt];
				if (!isUnanswered(error) || wait === undefined || (stoppable && this.#abort.signal.aborted)) throw error;
				const pause = new Promise<void>((resolve) => setTimeout(resolve, wait));
				await (stoppable ? this.#stoppable(pause) : pause);
			}
		}
	}
}
