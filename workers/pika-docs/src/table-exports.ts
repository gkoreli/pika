/** Exports of a table that somebody is downloading. Each holds the order of its rows in memory, and the history stays as it is meanwhile. */
import type { TableReads } from "@pika/docs-table/authority";
import { DocumentError } from "@pika/documents";
import type { CsvExport } from "@pika/documents/table";

/** At the same time. */
const EXPORTS = 8;
/** One that nobody read for so long is ended. Whoever goes away ends it at once, unless that gets lost on the way. */
export const EXPORT_IDLE_MS = 5 * 60_000;

interface OpenExport {
	readAt: number;
	/** Lets go of everything. Without `error` the reader has gone. */
	end(error?: DocumentError): void;
}

export class TableExports {
	readonly #open = new Set<OpenExport>();
	readonly #now: () => number;
	constructor(now: () => number) {
		this.#now = now;
	}

	/** One piece per read: nothing is made in advance. */
	open(reads: TableReads, input: CsvExport): ReadableStream<Uint8Array> {
		if (this.#open.size >= EXPORTS) throw new DocumentError("unavailable", `At most ${EXPORTS} exports of a table can run at the same time`);
		const file = reads.openExport(input);
		let controller: ReadableByteStreamController;
		const entry: OpenExport = {
			readAt: this.#now(),
			end: (error) => {
				if (!this.#open.delete(entry)) return;
				file.return();
				// An error, so that half a file does not look like a whole one.
				if (error) controller.error(error);
			},
		};
		this.#open.add(entry);
		return new ReadableStream({
			type: "bytes",
			start: (given) => {
				controller = given;
			},
			pull: () => {
				entry.readAt = this.#now();
				try {
					const { done, value } = file.next();
					if (!done) return controller.enqueue(value as Uint8Array<ArrayBuffer>);
				} catch (error) {
					entry.end();
					throw error;
				}
				entry.end();
				controller.close();
				controller.byobRequest?.respond(0);
			},
			cancel: () => entry.end(),
		});
	}

	/** Ends those that nobody reads. Returns when to look again. */
	expire(): number | undefined {
		const now = this.#now();
		for (const entry of [...this.#open]) if (now - entry.readAt >= EXPORT_IDLE_MS) entry.end(new DocumentError("unavailable", "The export was not read for too long; start it again"));
		return this.#open.size > 0 ? Math.min(...[...this.#open].map((entry) => entry.readAt)) + EXPORT_IDLE_MS : undefined;
	}
	close(): void {
		for (const entry of [...this.#open]) entry.end(new DocumentError("unavailable", "The document was closed"));
	}
}
