/** The pages of rows: each a Yjs text of its own, over the connection of the table. */
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as Y from "yjs";
import type { ConnectionState, DocumentAssets, LocalOrigin, RemoteOrigin } from "./client.ts";
import { toBase64 } from "./encoding.ts";
import { peersOf } from "./presence.ts";
import { createStore } from "./store.ts";
import { type RowId, type RowTextSession, TABLE_LIMITS } from "./table.ts";
import { DocumentError, type DocumentSummary, type PresenceEntry, type Store } from "./types.ts";
import { type ClientMessage, FRAME_ROW_AWARENESS, FRAME_ROW_UPDATE, type Frame, ROW_PAGES_PER_CONNECTION, type RowPageServerMessage } from "./wire.ts";
import { currentClockOf, freshClientId, observeConfirmedClocks, rewriteUpdatePastWiped } from "./yjs-wipe.ts";

/** What the document session does for its pages. */
export interface RowPagesHost {
	readonly connection: Store<ConnectionState>;
	readonly summary: Store<DocumentSummary | undefined>;
	readonly assets: DocumentAssets;
	/** Sends a `row.open` and returns its number. */
	open(message: Omit<Extract<ClientMessage, { t: "row.open" }>, "t" | "n">): number;
	send(message: ClientMessage): void;
	sendFrame(frame: Frame): void;
	/** `base`: what the update can depend on and this device does not have, stored in the same step. `refusal`: of the page, so it is only kept. */
	enqueue(rowId: RowId, update: Uint8Array, base?: Uint8Array, refusal?: DocumentError): void;
	/** Stores what others wrote, beside the updates that wait. */
	keep(rowId: RowId, seen: Uint8Array): void;
	/** How many updates of the page the server has not confirmed. */
	unsaved(rowId: RowId): number;
	/** All that this device has of the page: something while an update waits, and shortly after. */
	stored(rowId: RowId): Uint8Array[];
	/** The server refused the page for good (nonexistent/purged page or size limit). Recorded like any other refusal. */
	refuse(rowId: RowId, error: DocumentError): void;
	/** Sends unsent items in order, then calls `flush`. */
	deliver(): void;
}

interface Page {
	readonly rowId: RowId;
	/** Absent when the page is only open to send updates of a text that was closed, or of an earlier visit. */
	text?: RowText;
	/** On the present connection. */
	number?: number;
	/** Of the `row.open`. */
	opening?: number;
	accepted: boolean;
	/** Updates that were sent and not answered. */
	unanswered: number;
}

/** False when it has updates that continue content which is not there. Yjs holds them back. */
export const isComplete = ({ store }: Y.Doc): boolean => store.pendingStructs === null && store.pendingDs === null;
const LOADING: RemoteOrigin = { kind: "remote" };

/** Extracts plain text from a row page's Yjs document (`source`, `body`, or any Y.Text root). */
export function pageDocText(doc: Y.Doc): string {
	for (const key of ["source", "body"]) {
		if (!doc.share.has(key)) continue;
		const text = doc.getText(key).toString();
		if (text) return text;
	}
	const parts: string[] = [];
	for (const [key, shared] of doc.share) {
		if (key === "source" || key === "body") continue;
		if (shared instanceof Y.Text) {
			const text = shared.toString();
			if (text) parts.push(text);
		}
	}
	return parts.join("\n");
}

class RowText {
	readonly doc = new Y.Doc();
	readonly localOrigin: LocalOrigin = { kind: "local" };
	readonly awareness = new Awareness(this.doc);
	readonly presence = createStore<PresenceEntry[]>([]);
	readonly connection: ReturnType<typeof createStore<ConnectionState>>;
	readonly isOver = createStore(false);
	/** Who has it open. */
	users = 0;
	/** The content of the server is here, on the present connection. */
	live = false;
	error: DocumentError | undefined;
	/** This device has the page, but for `#seen`. */
	#onDevice: boolean;
	#seen: Uint8Array[] = [];
	readonly #confirmedClocks = new Map<number, number>();
	readonly #wipedClocks = new Map<number, number>();
	readonly #rowId: RowId;
	readonly #host: RowPagesHost;
	readonly #unfollow: () => void;

	constructor(rowId: RowId, host: RowPagesHost, sendAwareness: (payload: Uint8Array) => void) {
		this.#rowId = rowId;
		this.#host = host;
		const stored = host.stored(rowId);
		for (const update of stored) Y.applyUpdate(this.doc, update, LOADING);
		this.#onDevice = stored.length > 0 && isComplete(this.doc);
		this.doc.on("update", (update: Uint8Array, origin: unknown) => {
			if (this.isOver.get()) return;
			if ((origin as RemoteOrigin | null)?.kind === "remote") {
				if (origin !== LOADING && this.#onDevice) this.#seen.push(update);
			} else {
				const cleanUpdate = rewriteUpdatePastWiped(this.doc, update, this.#wipedClocks);
				const rawBase = this.#onDevice ? this.#takeSeen() : Y.encodeStateAsUpdate(this.doc);
				const base = rawBase ? rewriteUpdatePastWiped(this.doc, rawBase, this.#wipedClocks) : undefined;
				this.#onDevice = true;
				host.enqueue(rowId, cleanUpdate, base, this.error);
			}
		});
		this.awareness.setLocalState({});
		this.awareness.on("update", ({ added, updated, removed }: Record<"added" | "updated" | "removed", number[]>, origin: unknown) => {
			const peers = peersOf(this.awareness);
			const before = this.presence.get();
			// `added` leaves out those who were here before and come back.
			const joined = peers.some((peer) => !before.some((p) => p.clientId === peer.clientId));
			if (JSON.stringify(peers) !== JSON.stringify(before)) this.presence.set(peers);
			const mine = origin !== "remote" && [...added, ...updated, ...removed].includes(this.doc.clientID);
			if (mine && peers.length > 0) sendAwareness(this.encodeAwareness());
			// Somebody who joined has not seen this one yet.
			if (joined) this.renewAwareness();
		});
		this.connection = createStore(this.#present());
		this.#unfollow = host.connection.subscribe(() => this.changed());
	}
	#takeSeen(): Uint8Array | undefined {
		const seen = this.#seen;
		this.#seen = [];
		return seen.length > 0 ? Y.mergeUpdates(seen) : undefined;
	}
	/** The page may not come again: what others wrote since the last own update is stored beside those that wait. */
	keepSeen(): void {
		if (this.#seen.length > 0 && this.#host.unsaved(this.#rowId) > 0) this.#host.keep(this.#rowId, this.#takeSeen()!);
	}
	/**
	 * What was refused was discarded, or goes into another row. Yjs cannot bring back what an edit deleted, and sends every deletion of a
	 * document with whatever is written next, so this document is not used again: whoever still shows it is told, and nothing of it is stored
	 * or sent. `carry` gets what is still written into it, as the end of a composition, with the name of its text.
	 */
	letGo(carry: (name: string, words: string) => void): void {
		this.error ??= new DocumentError("unavailable", "This text was let go. Open the page again");
		this.released();
		this.#unfollow();
		this.disconnected();
		this.doc.on("afterTransaction", ({ origin, changedParentTypes }: Y.Transaction) => {
			// Undo writes nothing new.
			if (origin !== this.localOrigin) return;
			for (const [type, events] of changedParentTypes) {
				if (!(type instanceof Y.Text)) continue;
				const words = events.flatMap((event) => (event.target === type ? event.delta.map(({ insert }) => (typeof insert === "string" ? insert : "")) : [])).join("");
				if (words) carry(Y.findRootTypeKey(type), words);
			}
		});
		this.isOver.set(true);
	}
	takeIn(updates: readonly Uint8Array[]): void {
		if (this.isOver.get() || updates.length === 0) return;
		for (const update of updates) Y.applyUpdate(this.doc, update, LOADING);
		if (isComplete(this.doc)) this.#onDevice = true;
		this.changed();
	}
	/** This device has nothing of the page any more. */
	released(): void {
		this.#onDevice = false;
		this.#seen = [];
	}
	/** Records clocks of a local update confirmed by the server. */
	observeConfirmed(update: Uint8Array): void {
		observeConfirmedClocks(this.#confirmedClocks, update);
	}
	/** Discards unconfirmed local Yjs clocks after `outbox.removeAll` and rotates `doc.clientID`. */
	onWiped(): void {
		const oldClientId = this.doc.clientID;
		const confirmed = this.#confirmedClocks.get(oldClientId) ?? 0;
		const current = currentClockOf(this.doc, oldClientId);
		if (current > confirmed) {
			const prev = this.#wipedClocks.get(oldClientId);
			if (prev === undefined || confirmed < prev) this.#wipedClocks.set(oldClientId, confirmed);
		}
		removeAwarenessStates(this.awareness, [oldClientId], "local");
		const nextClientId = freshClientId(this.doc);
		this.doc.clientID = nextClientId;
		(this.awareness as { clientID: number }).clientID = nextClientId;
		this.awareness.setLocalState({});
		this.#onDevice = false;
		this.#seen = [];
	}
	/** Others ignore a state they had before, also when they removed it since, unless its clock is a new one. */
	renewAwareness(): void {
		this.awareness.setLocalState(this.awareness.getLocalState());
	}
	encodeAwareness(): Uint8Array {
		return encodeAwarenessUpdate(this.awareness, [this.doc.clientID]);
	}
	#present(): ConnectionState {
		const { state, persistedLocally, error } = this.#host.connection.get();
		const refusal = this.error ?? (state === "rejected" ? error : undefined);
		return {
			state: refusal ? "rejected" : state === "live" && !this.live ? "connecting" : state,
			unsavedUpdates: this.#host.unsaved(this.#rowId),
			persistedLocally,
			...(refusal && { error: refusal }),
		};
	}
	changed(): void {
		const [now, next] = [this.connection.get(), this.#present()];
		if (now.state !== next.state || now.unsavedUpdates !== next.unsavedUpdates || now.persistedLocally !== next.persistedLocally) this.connection.set(next);
	}
	disconnected(): void {
		this.keepSeen();
		this.live = false;
		removeAwarenessStates(this.awareness, [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID), "remote");
		this.changed();
	}
	end(): void {
		this.keepSeen();
		this.#unfollow();
		this.awareness.destroy();
		this.doc.destroy();
	}
}

export class RowPages {
	readonly #host: RowPagesHost;
	#pages = new Map<RowId, Page>();
	#byNumber = new Map<number, Page>();
	/** A number is used once, so that a late frame of a closed page finds nothing. */
	#count = 0;

	constructor(host: RowPagesHost) {
		this.#host = host;
	}

	// ------------------------------------------------------------------ for the UI

	/** Several calls for one row share its document. */
	openText(rowId: RowId): RowTextSession {
		const page = this.#page(rowId);
		if (!page.text) {
			if ([...this.#pages.values()].filter((p) => p.text).length >= TABLE_LIMITS.openRows) {
				this.#tidy(page);
				throw new DocumentError("too_large", `At most ${TABLE_LIMITS.openRows} pages can be open`, { limit: TABLE_LIMITS.openRows });
			}
			// It was open without its content.
			this.#shut(page);
			page.text = new RowText(rowId, this.#host, (payload) => this.#sendAwareness(page, payload));
			this.#host.deliver();
		}
		const { text } = page;
		text.users++;
		let closed = false;
		return {
			rowId,
			doc: text.doc,
			localOrigin: text.localOrigin,
			awareness: text.awareness,
			assets: this.#host.assets,
			summary: this.#host.summary,
			presence: text.presence,
			readOnly: false,
			connection: text.connection,
			isOver: text.isOver,
			close: () => {
				if (closed) return;
				closed = true;
				if (--text.users > 0) return;
				// Says goodbye to the others, so before the page is closed.
				text.end();
				// It was let go, and the page can be open with another one.
				if (page.text !== text) return;
				delete page.text;
				this.#tidy(page);
				this.#host.deliver();
			},
		};
	}

	#page(rowId: RowId): Page {
		let page = this.#pages.get(rowId);
		if (!page) this.#pages.set(rowId, (page = { rowId, accepted: false, unanswered: 0 }));
		return page;
	}
	/** Closes a page that nobody looks at and that waits for no answer. Unsent updates open it again when their turn comes. */
	#tidy(page: Page): void {
		if (page.text || page.unanswered > 0) return;
		this.#shut(page);
		this.#pages.delete(page.rowId);
	}
	#shut(page: Page): void {
		if (page.number === undefined) return;
		this.#host.send({ t: "row.close", page: page.number });
		this.#byNumber.delete(page.number);
		delete page.number;
		delete page.opening;
	}
	#open(page: Page): number {
		const number = ++this.#count;
		page.number = number;
		page.accepted = false;
		this.#byNumber.set(number, page);
		const { doc } = page.text ?? {};
		page.opening = this.#host.open({
			page: number,
			rowId: page.rowId,
			...(doc && { clientId: doc.clientID, vector: toBase64(Y.encodeStateVector(doc)) }),
		});
		return number;
	}

	// ------------------------------------------------------------------ for the delivery

	/** The number to send an update of the page with; "wait" while too many pages are open. */
	numberFor(rowId: RowId): number | "wait" {
		const page = this.#page(rowId);
		if (page.number === undefined && this.#byNumber.size >= ROW_PAGES_PER_CONNECTION) {
			this.#tidy(page);
			return "wait";
		}
		const number = page.number ?? this.#open(page);
		page.unanswered++;
		return number;
	}
	/** Everything before was sent: a row that was inserted here is known to the server when its page is opened. */
	flush(): void {
		for (const page of this.#pages.values()) {
			if (!page.text || page.text.error || page.number !== undefined) continue;
			if (this.#byNumber.size >= ROW_PAGES_PER_CONNECTION) return;
			this.#open(page);
		}
	}
	/** An update was stored. */
	answered(rowId: RowId, updates?: readonly Uint8Array[]): void {
		const page = this.#pages.get(rowId);
		if (!page) throw new Error(`an update of the page of ${rowId} was answered, but the page is unknown`);
		if (page.text && updates) {
			for (const u of updates) page.text.observeConfirmed(u);
		}
		page.unanswered--;
		this.#tidy(page);
	}
	/** Resets open row-page Yjs client clocks after `outbox.removeAll` wiped unconfirmed edits. */
	onWiped(): void {
		for (const page of this.#pages.values()) {
			page.text?.onWiped();
		}
	}
	/** Plain text of the currently open row page, if any. */
	openDocText(rowId: RowId): string | undefined {
		const doc = this.#pages.get(rowId)?.text?.doc;
		return doc ? pageDocText(doc) : undefined;
	}
	/** Applies claimed or loaded updates to an already-open row page without creating a new local edit. */
	takeIn(rowId: RowId, updates: readonly Uint8Array[]): void {
		this.#pages.get(rowId)?.text?.takeIn(updates);
	}
	/** The content here now differs from the server's for good. It stays readable while it is open. */
	refused(rowId: RowId, error: DocumentError): void {
		const page = this.#pages.get(rowId);
		if (page) {
			this.#shut(page);
			page.unanswered = 0;
			page.text?.keepSeen();
			if (page.text) page.text.error = error;
			this.#tidy(page);
		}
		this.#host.refuse(rowId, error);
		page?.text?.disconnected();
	}
	/** This device let go of what it had of the page. */
	released(rowId: RowId): void {
		this.#pages.get(rowId)?.text?.released();
	}
	/** Its updates are not sent any more, and no answer to one of them counts. An open text is over: `openText` begins with what the server has. */
	withdrawn(rowId: RowId): void {
		const page = this.#pages.get(rowId);
		if (!page) return;
		this.#shut(page);
		page.unanswered = 0;
		const { text } = page;
		delete page.text;
		this.#tidy(page);
		text?.letGo((name, words) => this.#carry(rowId, name, words));
	}
	/** Puts words at the end of the page as it is now: open, or only on its way to the server. */
	#carry(rowId: RowId, name: string, words: string): void {
		const open = this.#pages.get(rowId)?.text;
		const text = open ?? new RowText(rowId, this.#host, () => {});
		const target = text.doc.getText(name);
		text.doc.transact(() => target.insert(target.length, words), text.localOrigin);
		if (!open) text.end();
	}
	/** True when the number was of a `row.open`. */
	nacked(n: number, error: DocumentError): boolean {
		const page = [...this.#byNumber.values()].find((p) => p.opening === n);
		if (page) this.refused(page.rowId, error);
		return page !== undefined;
	}

	// ------------------------------------------------------------------ from the server

	receive(message: RowPageServerMessage): void {
		const page = this.#byNumber.get(message.page);
		if (!page) return;
		if (message.t === "row.opened") page.accepted = true;
		else if (page.text) removeAwarenessStates(page.text.awareness, [message.clientId], "remote");
	}
	receiveFrame(frame: Frame): void {
		const page = this.#byNumber.get(frame.page ?? 0);
		const text = page?.text;
		if (!page || !text) return;
		if (frame.kind === FRAME_ROW_AWARENESS) return applyAwarenessUpdate(text.awareness, frame.payload, "remote");
		Y.applyUpdate(text.doc, frame.payload, { kind: "remote", ...(frame.changeId && { changeId: frame.changeId }) } satisfies RemoteOrigin);
		if (text.live || !page.accepted) return;
		// The first frame after `row.opened` completes the content.
		text.live = true;
		text.changed();
		text.renewAwareness();
		this.#sendAwareness(page, text.encodeAwareness());
	}
	#sendAwareness(page: Page, payload: Uint8Array): void {
		if (page.number === undefined || !page.text?.live) return;
		this.#host.sendFrame({ kind: FRAME_ROW_AWARENESS, n: 0, page: page.number, payload });
	}

	disconnected(): void {
		this.#byNumber.clear();
		for (const page of [...this.#pages.values()]) {
			delete page.number;
			delete page.opening;
			page.unanswered = 0;
			page.text?.disconnected();
			this.#tidy(page);
		}
	}
	close(): void {
		for (const page of this.#pages.values()) {
			page.text?.end();
			delete page.text;
		}
		this.#pages.clear();
		this.#byNumber.clear();
	}
}

export const rowUpdateFrame = (n: number, page: number, payload: Uint8Array): Frame => ({ kind: FRAME_ROW_UPDATE, n, page, payload });

/** Where the pages of an old version come from. */
export interface OldPageSource {
	/** Undefined when the row had no page. */
	read(rowId: RowId): Promise<Uint8Array | undefined>;
	readonly over: Store<ConnectionState>;
	readonly assets: DocumentAssets;
	readonly summary: Store<DocumentSummary | undefined>;
}
/** The page of a row at an old version. Its document is a copy: edits by mistake go nowhere. */
export function openOldPage(rowId: RowId, { read, over, assets, summary }: OldPageSource): RowTextSession {
	const doc = new Y.Doc();
	const awareness = new Awareness(doc);
	let status: "waiting" | "asked" | "here" | "closed" = "waiting";
	let failure: DocumentError | undefined;
	const present = (): ConnectionState => {
		const { state, error } = over.get();
		const refusal = failure ?? (state === "rejected" ? error : undefined);
		return { state: refusal ? "rejected" : state === "live" && status !== "here" ? "connecting" : state, unsavedUpdates: 0, persistedLocally: true, ...(refusal && { error: refusal }) };
	};
	const connection = createStore(present());
	const changed = () => {
		const next = present();
		if (next.state !== connection.get().state) connection.set(next);
	};
	const load = async () => {
		if (status !== "waiting" || failure || over.get().state !== "live") return;
		status = "asked";
		try {
			const state = await read(rowId);
			if ((status as string) === "closed") return;
			if (state) Y.applyUpdate(doc, state, { kind: "remote" } satisfies RemoteOrigin);
			status = "here";
		} catch (error) {
			if ((status as string) === "closed") return;
			if (!(error instanceof DocumentError)) throw error;
			status = "waiting";
			// It is asked for again when the connection is back.
			if (error.code !== "unavailable") failure = error;
		}
		changed();
	};
	const unfollow = over.subscribe(() => {
		changed();
		void load();
	});
	void load();
	return {
		rowId,
		doc,
		localOrigin: { kind: "local" },
		awareness,
		assets,
		summary,
		presence: createStore<PresenceEntry[]>([]),
		readOnly: true,
		connection,
		close() {
			if (status === "closed") return;
			status = "closed";
			unfollow();
			awareness.destroy();
			doc.destroy();
		},
	};
}
