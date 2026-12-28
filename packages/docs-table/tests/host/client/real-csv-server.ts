/** The CSV half of the real server, in place of `packages/documents/tests/fake-csv-server.ts`: the same names and the same bad line. */
import { type CsvCommit, DocumentError, type DocumentsRemote } from "@pika/documents";
import type { InvalidCsvCell } from "@pika/documents/table";
import type { TableAuthority } from "../../../src/host/index.ts";
import { previewCsv } from "../../../src/index.ts";

type Operation = "preview" | "chunk" | "commit" | "cancel" | "export";
const lost = () => new DocumentError("unavailable", "The line was cut");
/** The fake cannot read `BAD`. A text column reads everything that is not too long. */
const TOO_LONG = "x".repeat(40_000);
const bad = (bytes: Uint8Array): Uint8Array => {
	const text = new TextDecoder("latin1").decode(bytes);
	return text.includes("BAD") ? Uint8Array.from(text.replaceAll("BAD", TOO_LONG), (c) => c.charCodeAt(0)) : bytes.slice();
};
const named = (cells: InvalidCsvCell[]) => cells.map((cell) => (cell.text.startsWith("xxx") ? { ...cell, text: "BAD" } : cell));

export class RealCsv {
	readonly #authority: () => TableAuthority;
	cancelled = new Set<string>();
	log: string[] = [];
	commits: CsvCommit[] = [];
	cuts: { at: Operation; when: "before" | "after" }[] = [];
	hold: { at: Operation; until: Promise<unknown> } | undefined;
	exportPart = 4;
	stopped = false;
	/** What the bytes of each upload grew by. */
	readonly #grown = new Map<string, number>();
	readonly #open = new Set<string>();

	constructor(authority: () => TableAuthority) {
		this.#authority = authority;
	}
	get uploads(): { size: number } {
		return this.#open;
	}
	#cut(at: Operation, when: "before" | "after"): void {
		const index = this.cuts.findIndex((cut) => cut.at === at && cut.when === when);
		if (index < 0) return;
		this.cuts.splice(index, 1);
		throw lost();
	}
	async #request<T>(online: () => boolean, at: Operation, name: string, run: () => T | Promise<T>): Promise<T> {
		await Promise.resolve();
		if (!online()) throw lost();
		this.#cut(at, "before");
		this.log.push(name);
		const answer = await run();
		if (this.hold?.at === at) await this.hold.until;
		this.#cut(at, "after");
		return answer;
	}

	remote(online: () => boolean): Partial<DocumentsRemote> {
		const imports = () => this.#authority().imports;
		return {
			previewCsv: (_id, start, format) => this.#request(online, "preview", `preview ${start.byteLength}`, () => previewCsv(start, format)),
			sendCsvChunk: (_id, importId, index, bytes) =>
				this.#request(online, "chunk", `chunk ${index}`, () => {
					const real = bad(bytes);
					imports().receive(importId, index, real);
					if (real.byteLength !== bytes.byteLength) this.#grown.set(importId, real.byteLength - bytes.byteLength);
					this.#open.add(importId);
				}),
			commitCsv: (_id, importId, input) =>
				this.#request(online, "commit", "commit", async () => {
					this.commits.push(input);
					try {
						const result = await imports().commit(importId, { ...input, bytes: input.bytes + (this.#grown.get(importId) ?? 0) });
						return { ...result, invalid: named(result.invalid) };
					} catch (error) {
						if (error instanceof DocumentError && error.details.invalid) throw new DocumentError(error.code, error.message, { invalid: named(error.details.invalid as never) as never });
						throw error;
					}
				}),
			cancelCsv: (_id, importId) =>
				this.#request(online, "cancel", "cancel", async () => {
					this.cancelled.add(importId);
					this.#open.delete(importId);
					await imports().cancel(importId);
				}),
			exportCsv: (_id, input, signal) =>
				this.#request(online, "export", "export", () => {
					const pieces = this.#authority().reads.openExport(input, { pieceBytes: this.exportPart });
					signal.addEventListener("abort", () => {
						this.stopped = true;
						pieces.return();
					});
					const cut = () => this.#cut("export", "after");
					return (async function* () {
						let first = true;
						for (const piece of pieces) {
							if (!first) cut();
							first = false;
							yield piece;
						}
					})();
				}),
		};
	}
}
