/** Stores the newest good output with the document: soon after a pause, else at most every 20 seconds. */
import { DOCUMENT_LIMITS, type DocumentOutputs } from "@pika/documents";
import { packStored, type StoredOutput } from "./stored";

export const SAVE_EVERY_MS = 20_000;
export const SAVE_PAUSE_MS = 5_000;

export class OutputSaver {
	readonly #outputs: DocumentOutputs;
	readonly #said: (what: { at: number } | { problem: string }) => void;
	/** Not stored yet. */
	#next: StoredOutput | undefined;
	/** What the document has now, or will have when the request that is running ends. */
	#stored: { revision: string; engine: string } | undefined;
	#savedAt = Number.NEGATIVE_INFINITY;
	#typedAt = Number.NEGATIVE_INFINITY;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#running = false;

	constructor(outputs: DocumentOutputs, said: (what: { at: number } | { problem: string }) => void) {
		this.#outputs = outputs;
		this.#said = said;
	}

	/** The document has this one already, so making the same again needs no request. */
	isStored({ revision, engine }: StoredOutput): void {
		this.#stored = { revision, engine };
	}
	typed(): void {
		this.#typedAt = Date.now();
		this.#plan();
	}
	offer(output: StoredOutput): void {
		this.#next = this.#stored?.revision === output.revision && this.#stored.engine === output.engine ? undefined : output;
		this.#plan();
	}
	/** Stores what is left at once, as the document closes. */
	finish(): void {
		this.#typedAt = Number.NEGATIVE_INFINITY;
		this.#savedAt = Number.NEGATIVE_INFINITY;
		this.#plan();
	}

	#plan(): void {
		clearTimeout(this.#timer);
		// The end of the running request plans again.
		if (!this.#next || this.#running) return;
		const wait = Math.min(this.#savedAt + SAVE_EVERY_MS, this.#typedAt + SAVE_PAUSE_MS) - Date.now();
		if (wait <= 0) void this.#save();
		else this.#timer = setTimeout(() => void this.#save(), wait);
	}

	async #save(): Promise<void> {
		const output = this.#next!;
		this.#next = undefined;
		const bytes = packStored(output);
		if (!bytes) {
			const problem = `The PDF is larger than ${DOCUMENT_LIMITS.outputBytes / 1024 / 1024} MB, so it is not stored with the document and can only be seen while a machine compiles it.`;
			console.error(`pika: ${problem}`);
			return this.#said({ problem });
		}
		this.#running = true;
		this.#savedAt = Date.now();
		const before = this.#stored;
		this.#stored = output;
		try {
			await this.#outputs.save(bytes);
			this.#said({ at: output.at });
		} catch (error) {
			this.#stored = before;
			console.error("pika: storing the PDF failed", error);
			this.#said({ problem: `The PDF could not be stored with the document: ${error instanceof Error ? error.message : String(error)}` });
		} finally {
			this.#running = false;
			this.#plan();
		}
	}
}
