/** The CSV half of the fake table server: first column only, a comma ends a cell, and `BAD` cannot be read. */
import type { CsvCommit, DocumentsRemote } from "../src/remote.ts";
import type { ImportResult } from "../src/table.ts";
import { DocumentError } from "../src/types.ts";
import type { FakeTable } from "./fake-table-server.ts";

type Operation = "preview" | "chunk" | "commit" | "cancel" | "export";
interface Upload {
	chunks: Uint8Array[];
	done?: ImportResult;
}
const lost = () => new DocumentError("unavailable", "The line was cut");

export class FakeCsv {
	readonly #table: FakeTable;
	uploads = new Map<string, Upload>();
	cancelled = new Set<string>();
	commits: CsvCommit[] = [];
	/** Every request that arrived, such as `chunk 0`. */
	log: string[] = [];
	/** The line is cut at the next requests of this kind: before they arrive, or before their answer does. */
	cuts: { at: Operation; when: "before" | "after" }[] = [];
	/** Answers of this kind wait until the promise is settled. */
	hold: { at: Operation; until: Promise<unknown> } | undefined;
	exportPart = 4;
	/** Set when a reader of an export went away. */
	stopped = false;

	constructor(table: FakeTable) {
		this.#table = table;
	}

	#cut(at: Operation, when: "before" | "after"): void {
		const index = this.cuts.findIndex((cut) => cut.at === at && cut.when === when);
		if (index < 0) return;
		this.cuts.splice(index, 1);
		throw lost();
	}
	async #request<T>(online: () => boolean, at: Operation, name: string, run: () => T): Promise<T> {
		await Promise.resolve();
		if (!online()) throw lost();
		this.#cut(at, "before");
		this.log.push(name);
		const answer = run();
		if (this.hold?.at === at) await this.hold.until;
		this.#cut(at, "after");
		return answer;
	}
	#upload(importId: string): Upload {
		if (this.cancelled.has(importId)) throw new DocumentError("not_found", "This import was cancelled");
		let upload = this.uploads.get(importId);
		if (!upload) this.uploads.set(importId, (upload = { chunks: [] }));
		return upload;
	}
	#apply(importId: string, input: CsvCommit): ImportResult {
		this.commits.push(input);
		const upload = this.#upload(importId);
		if (upload.done) return upload.done;
		const size = upload.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
		if (upload.chunks.length !== input.chunks || size !== input.bytes) throw new Error("the upload is not complete");
		const names = this.#text(upload.chunks).split("\n").filter(Boolean).slice(1).map((line) => line.split(",")[0]!);
		const invalid = names.flatMap((text, i) => (text === "BAD" ? [{ line: i + 2, column: "Name", text, refusal: { reason: "invalid" as const, message: "Bad" } }] : []));
		if (invalid.length > 0 && input.invalid === "refuse") throw new DocumentError("invalid_operation", "Some cells cannot be read", { invalid } as never);
		const primary = this.#table.schema.primaryColumnId;
		const rows = names.map((name, i) => ({ rowId: `row_${importId.slice(-6)}_${i}`, cells: { [primary]: name === "BAD" ? null : name } }));
		this.#table.applyOnce(importId, [{ op: "rows.insert", rows, place: { after: null, before: null } }]);
		upload.done = { changeId: importId, rows: rows.length, invalidCells: invalid.length, invalid, ...(input.createOptions && { createdOptions: 0 }) };
		return upload.done;
	}
	#text(chunks: Uint8Array[]): string {
		const decoder = new TextDecoder();
		return chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("");
	}

	remote(online: () => boolean): Partial<DocumentsRemote> {
		return {
			previewCsv: (_id, start, format) =>
				this.#request(online, "preview", `preview ${start.byteLength}`, () => ({
					format: { delimiter: ",", header: true, conventions: {}, ...format },
					columns: [],
					rows: this.#text([start]).split("\n").slice(0, 2).map((line) => line.split(format.delimiter ?? ",")),
				})),
			sendCsvChunk: (_id, importId, index, bytes, signal) =>
				this.#request(online, "chunk", `chunk ${index}`, () => {
					signal.throwIfAborted();
					const { chunks } = this.#upload(importId);
					if (index !== chunks.length && index !== chunks.length - 1) throw new DocumentError("invalid_request", "Not the next chunk");
					chunks[index] = bytes.slice();
				}),
			commitCsv: (_id, importId, input) => this.#request(online, "commit", "commit", () => this.#apply(importId, input)),
			cancelCsv: (_id, importId) =>
				this.#request(online, "cancel", "cancel", () => {
					if (this.cancelled.has(importId)) return;
					this.cancelled.add(importId);
					if (this.uploads.get(importId)?.done) this.#table.takeBack(importId);
					this.uploads.delete(importId);
				}),
			exportCsv: (_id, input, signal) =>
				this.#request(online, "export", "export", () => {
					const names = this.#table.rows.map((row) => String(row.cells[this.#table.schema.primaryColumnId] ?? ""));
					const bytes = new TextEncoder().encode(`${input.byteOrderMark ? "\uFEFF" : ""}Name\n${names.join("\n")}\n`);
					signal.addEventListener("abort", () => {
						this.stopped = true;
					});
					const cut = () => this.#cut("export", "after");
					const part = this.exportPart;
					return (async function* () {
						for (let at = 0; at < bytes.byteLength; at += part) {
							if (at > 0) cut();
							yield bytes.slice(at, at + part);
						}
					})();
				}),
		};
	}
}
