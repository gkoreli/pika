/** Sends the edits that wait on this device for documents nobody has open. */
import type { LocalStore } from "./local.ts";
import type { DocumentsRemote } from "./remote.ts";
import { backoff, LiveSession } from "./session.ts";
import type { DocumentError, DocumentSummary } from "./types.ts";

export interface BackgroundSenderOptions {
	remote: DocumentsRemote;
	local: LocalStore;
	/** This client has the document open, and its session sends the edits. */
	isOpen(id: string): boolean;
	onSummary(summary: DocumentSummary): void;
	/** The answer of `listLocal` changed. */
	onLocal(): void;
	reconnectMs?: (attempt: number) => number;
}

/** `kept`: the server refused the text of a row page, an edit of a table, or a comment, or text went with what others deleted. It stays on this device. */
type Outcome = "sent" | "kept" | "unreachable" | "interrupted" | DocumentError;

export class BackgroundSender {
	readonly #options: BackgroundSenderOptions;
	#sending: { id: string; session: LiveSession; interrupt(): Promise<void> } | undefined;
	readonly #closing = new Map<string, Promise<void>>();
	#running = false;
	/** Asked to look again while it was looking. */
	#again = false;
	#attempt = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;
	/** The server does not take their edits. Another try needs a new start. */
	#refused = new Set<string>();
	#signedOut = false;
	#offline = false;

	constructor(options: BackgroundSenderOptions) {
		this.#options = options;
		globalThis.addEventListener?.("offline", () => {
			this.#offline = true;
		});
		globalThis.addEventListener?.("online", () => {
			this.#offline = false;
			this.#attempt = 0;
			this.look();
		});
	}

	/** Sends whatever waits now, one document after another. */
	look(): void {
		if (this.#signedOut || this.#offline) return;
		this.#again = true;
		if (this.#running) return;
		this.#running = true;
		clearTimeout(this.#timer);
		void this.#run().finally(() => {
			this.#running = false;
		});
	}

	/** Schedules a background check after the reconnect backoff (used when a closed session already knew the server was unreachable). */
	lookLater(): void {
		if (this.#signedOut || this.#offline || this.#running) return;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => this.look(), (this.#options.reconnectMs ?? backoff)(this.#attempt++));
	}

	async #run(): Promise<void> {
		while (this.#again && !this.#signedOut && !this.#offline) {
			this.#again = false;
			let waiting: string[];
			try {
				waiting = (await this.#options.local.list()).filter((d) => d.waiting > 0 && !d.deleted).map((d) => d.id);
			} catch {
				// Nothing can be read from this device. Every session says so itself, in `persistedLocally`.
				return;
			}
			let unreachable = false;
			for (const id of waiting) {
				if (this.#offline) return;
				if (this.#refused.has(id) || this.#options.isOpen(id)) continue;
				const outcome = await this.#send(id);
				if (outcome === "unreachable") unreachable = true;
				else if (outcome === "sent") this.#attempt = 0;
				else if (outcome === "kept") this.#refused.add(id);
				else if (outcome !== "interrupted") await this.#rejected(id, outcome);
				if (this.#signedOut) return;
			}
			if (unreachable && !this.#again) {
				this.#timer = setTimeout(() => this.look(), (this.#options.reconnectMs ?? backoff)(this.#attempt++));
				return;
			}
		}
	}

	async #rejected(id: string, error: DocumentError): Promise<void> {
		if (error.code === "unauthorized") {
			this.#signedOut = true;
			return;
		}
		this.#refused.add(id);
		if (error.code !== "deleted" || this.#options.isOpen(id)) return;
		try {
			await this.#options.local.markDeleted(id);
			this.#options.onLocal();
		} catch {
			// The edits are still there, and the next start asks the server again.
		}
	}

	#send(id: string): Promise<Outcome> {
		const { remote, local, onSummary, onLocal } = this.#options;
		return new Promise((resolve) => {
			const session = new LiveSession(id, { remote, local, onSummary, background: true });
			let stopOther: (() => void) | undefined;
			let holderReady = false;
			let activeHolder = session.holder.get();
			const end = (outcome: Outcome): Promise<void> => {
				if (this.#sending?.session !== session) return this.#closing.get(id) ?? Promise.resolve();
				this.#sending = undefined;
				unsubscribe();
				stopHolder();
				stopOther?.();
				stopOther = undefined;
				session.close();
				const closed = session.waitForClose().catch(() => {});
				this.#closing.set(id, closed);
				void closed.finally(() => {
					if (this.#closing.get(id) === closed) this.#closing.delete(id);
					resolve(outcome);
					if (outcome === "sent" || outcome === "kept") onLocal();
				});
				return closed;
			};
			const check = () => {
				const { state, unsavedUpdates, error } = session.connection.get();
				const others = session.holder.get().otherCount.get();
				const isKept = [session.table?.refusedEdits, session.refusedComments, session.lostTexts].some((refused) => refused !== undefined && refused.get().length > 0);
				if (holderReady && unsavedUpdates === 0 && others > 0) end("unreachable");
				else if (holderReady && state === "live" && unsavedUpdates === 0) end(isKept ? "kept" : "sent");
				else if (state === "rejected") end(error!);
				else if (state === "reconnecting" || state === "offline") end("unreachable");
			};
			const bindHolder = (holder: typeof activeHolder) => {
				stopOther?.();
				activeHolder = holder;
				holderReady = false;
				stopOther = holder.otherCount.subscribe(check);
				void holder.ready.finally(() => {
					if (activeHolder !== holder) return;
					holderReady = true;
					check();
				});
			};
			const unsubscribe = session.connection.subscribe(check);
			const stopHolder = session.holder.subscribe(() => bindHolder(session.holder.get()));
			this.#sending = { id, session, interrupt: () => end("interrupted") };
			bindHolder(activeHolder);
		});
	}

	/** Somebody opens or deletes the document. Closes the background holder and resolves once its lock is released. */
	interrupt(id: string): Promise<void> {
		this.#refused.delete(id);
		if (this.#sending?.id === id) return this.#sending.interrupt();
		return this.#closing.get(id) ?? Promise.resolve();
	}
	renamed(summary: DocumentSummary): void {
		if (this.#sending?.id === summary.id) this.#sending.session.renamed(summary);
	}
}
