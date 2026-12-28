/** A read-only session on an old version of a document. */
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import type { ConnectionState, DocumentSession } from "./client.ts";
import { createAssets } from "./document-assets.ts";
import type { DocumentsRemote } from "./remote.ts";
import { createStore } from "./store.ts";
import { type OldPageSource, openOldPage } from "./row-pages.ts";
import type { TableSession } from "./table.ts";
import { type AgentChange, type CommentBatch, DocumentError, type DocumentSummary, type PresenceEntry, type Store, type Thread } from "./types.ts";

export function refuseChange(): never {
	throw new DocumentError("forbidden", "An old version cannot be changed; restore it first");
}
const refuseLater = async () => refuseChange();

export interface VersionContent {
	/** Encoded Yjs document; a table has none. */
	state?: Uint8Array;
	table?: TableSession;
	/** Of `table`: the page of a row, undefined when it had none. */
	readPage?: OldPageSource["read"];
	/** The connection that `table` asks over. Without a table everything is here already. */
	over?: Store<ConnectionState>;
	close?(): void;
}

/** Its document is a copy: edits by mistake go nowhere. */
export function createVersionSession(remote: DocumentsRemote, summary: DocumentSummary, content: VersionContent): DocumentSession {
	const doc = new Y.Doc();
	if (content.state) Y.applyUpdate(doc, content.state, { kind: "remote" });
	const awareness = new Awareness(doc);
	const assets = createAssets(remote, summary.id);
	const { over } = content;
	const present = (): ConnectionState => {
		const { state, error } = over?.get() ?? { state: "live" };
		return { state, unsavedUpdates: 0, persistedLocally: true, ...(state === "rejected" && error && { error }) };
	};
	const connection = createStore<ConnectionState>(present());
	const unfollow = over?.subscribe(() => {
		if (over.get().state !== connection.get().state) connection.set(present());
	});
	const told = createStore<DocumentSummary | undefined>(summary);
	const { table, readPage } = content;
	if (table && readPage && over) Object.assign(table, { openRowText: (rowId: string) => openOldPage(rowId, { read: readPage, over, assets, summary: told }) });
	return {
		id: summary.id,
		doc,
		awareness,
		assets,
		readOnly: true,
		localOrigin: { kind: "local" },
		summary: told,
		connection,
		presence: createStore<PresenceEntry[]>([]),
		threads: createStore<Thread[]>([]),
		changes: createStore<AgentChange[]>([]),
		batches: createStore<CommentBatch[]>([]),
		...(table && { table }),
		createThread: refuseChange,
		reply: refuseChange,
		editMessage: refuseChange,
		deleteThread: refuseChange,
		resolve: refuseChange,
		reopen: refuseChange,
		keepChange: refuseChange,
		sendThreads: refuseLater,
		announce: refuseLater,
		revertChange: refuseLater,
		listVersions: refuseLater,
		createVersion: refuseLater,
		nameVersion: refuseLater,
		openVersion: refuseLater,
		restoreVersion: refuseLater,
		stored: async () => {},
		flush: async () => {},
		close() {
			unfollow?.();
			content.close?.();
			assets.release();
			awareness.destroy();
			doc.destroy();
		},
	};
}
