/** One document: its content, comments, history, and live connections. */
import { DurableObject } from "cloudflare:workers";
import type { ScriptAnswer, ScriptCall } from "@pika/docs-script/contract";
import { scriptHelp } from "@pika/docs-script/reference";
import {
	type AgentChange,
	type AgentOp,
	type AgentRef,
	acceptsAsset,
	type AssetRef,
	type Author,
	CLOSE_DELETED,
	type CsvCommit,
	type DocumentCommand,
	DocumentError,
	type DocumentOutputReport,
	type DocumentSummary,
	type DocumentVersion,
	type FallenText,
	isBetterKnown,
	type JsonValue,
	DOCUMENT_LIMITS as LIMITS,
	type ReadRequest,
	type ReadResult,
	sha256Hex,
} from "@pika/documents";
import type { AgentCommentsView, AgentOutputView } from "@pika/documents/authority";
import type { HubConnection } from "@pika/documents/hub";
import type { CsvExport, ImportResult } from "@pika/documents/table";
import type { Env } from "./env.ts";
import type { CsvHost, DocumentHost, HostContext } from "./host.ts";
import { assetPrefix, libraryName } from "./names.ts";
import { type Result, toResult } from "./result.ts";
import type { ServedTypes } from "./served.ts";
import { createSqlStorage, createTables, hasTables } from "./sql-storage.ts";
import { EXPORT_IDLE_MS } from "./table-exports.ts";
import { calendarZone } from "./zone.ts";

/** After this time pika-edge checks a connection again, in case the message about a revoked client got lost. */
const MAX_SOCKET_AGE_MS = 15 * 60_000;
const CLOSE_CHECK_AGAIN = 4408;
const LIBRARY_DELAY_MS = 1_000;
const LIBRARY_RETRY_MS = 60_000;

interface Attachment {
	openedAt: number;
	clientId?: number;
	/** Of the hub, see `HubConnection.kept`. */
	kept?: JsonValue;
}
interface Identity {
	uid: string;
	id: string;
	type: string;
}

export abstract class DocumentObject extends DurableObject<Env> {
	protected abstract readonly served: ServedTypes;
	#host: DocumentHost | undefined;
	readonly #context: HostContext;
	readonly #connections = new WeakMap<WebSocket, HubConnection>();
	#libraryTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.#context = {
			storage: ctx.storage,
			connections: () => ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN).map((ws) => this.#connection(ws)),
			now: () => Date.now(),
			changed: () => this.#libraryIsBehind(),
		};
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
	}

	#identity(): Identity {
		const identity = hasTables(this.ctx.storage.sql) && createSqlStorage(this.ctx.storage).getRecord("host", "identity");
		if (!identity) throw new DocumentError("not_found", "The document does not exist");
		return identity as unknown as Identity;
	}
	#open(): DocumentHost {
		this.#host ??= this.served.get(this.#identity().type).open(this.#context);
		return this.#host;
	}

	// ------------------------------------------------------------------ life

	/** Repeating it with the same id changes nothing and returns the document. */
	init(input: Identity & { title: string; source?: string; author?: Author }): Promise<Result<DocumentSummary>> {
		return toResult(() => {
			const { sql } = this.ctx.storage;
			if (hasTables(sql)) return this.#open().authority.summary();
			const { uid, id, type, title, source, author } = input;
			const kind = this.served.forNew(type, source);
			this.ctx.storage.transactionSync(() => {
				createTables(sql);
				createSqlStorage(this.ctx.storage).putRecord("host", "identity", { uid, id, type });
				kind.create(this.#context, { id, title, ...(source !== undefined && { source }), ...(author && { author }) });
			});
			return this.#open().authority.summary();
		});
	}

	/** Deletes everything: files, content, comments, history. Safe to repeat. */
	async purge(uid: string, id: string): Promise<void> {
		for (const ws of this.ctx.getWebSockets()) ws.close(CLOSE_DELETED, "The document was deleted");
		if (this.#libraryTimer !== null) clearTimeout(this.#libraryTimer);
		this.#libraryTimer = null;
		this.#host?.close();
		this.#host = undefined;
		await this.ctx.storage.deleteAlarm();
		// Content first: from here on nothing can be read or added, also if deleting the files has to be repeated.
		await this.ctx.storage.deleteAll();
		await this.#deleteFiles(await assetPrefix(uid, id));
	}
	async #deleteFiles(prefix: string): Promise<void> {
		for (;;) {
			const { objects } = await this.env.DOCUMENT_ASSETS.list({ prefix, limit: 1_000 });
			if (objects.length === 0) return;
			await this.env.DOCUMENT_ASSETS.delete(objects.map((object) => object.key));
		}
	}

	#libraryIsBehind(): void {
		if (this.#libraryTimer !== null) return;
		createSqlStorage(this.ctx.storage).putRecord("host", "library-behind", true);
		this.#libraryTimer = setTimeout(() => {
			this.#libraryTimer = null;
			this.ctx.waitUntil(this.#updateLibrary());
		}, LIBRARY_DELAY_MS);
		// If this object stops before the timer fires, or the library cannot be reached, the alarm does it.
		this.ctx.waitUntil(this.#wakeAt(Date.now() + LIBRARY_RETRY_MS));
	}
	async #updateLibrary(): Promise<void> {
		if (!hasTables(this.ctx.storage.sql)) return;
		const storage = createSqlStorage(this.ctx.storage);
		if (!storage.getRecord("host", "library-behind")) return;
		storage.deleteRecord("host", "library-behind");
		const { uid } = this.#identity();
		try {
			await this.env.LIBRARY_DO.getByName(await libraryName(uid)).update(this.#open().authority.summary());
		} catch (error) {
			if (hasTables(this.ctx.storage.sql)) {
				storage.putRecord("host", "library-behind", true);
				await this.#wakeAt(Date.now() + LIBRARY_RETRY_MS);
			}
			console.error(JSON.stringify({ event: "documents.library_update_failed", error: String(error) }));
		}
	}

	async #wakeAt(at: number): Promise<void> {
		const next = await this.ctx.storage.getAlarm();
		if ((next === null || next > at) && hasTables(this.ctx.storage.sql)) await this.ctx.storage.setAlarm(at);
	}
	override async alarm(): Promise<void> {
		await this.#updateLibrary();
		const now = Date.now();
		let oldest = Number.POSITIVE_INFINITY;
		for (const ws of this.ctx.getWebSockets()) {
			const { openedAt } = ws.deserializeAttachment() as Attachment;
			if (now - openedAt >= MAX_SOCKET_AGE_MS) ws.close(CLOSE_CHECK_AGAIN, "Connect again");
			else oldest = Math.min(oldest, openedAt);
		}
		if (Number.isFinite(oldest)) await this.#wakeAt(oldest + MAX_SOCKET_AGE_MS);
		if (!hasTables(this.ctx.storage.sql)) return;
		try {
			const next = await this.#open().maintain();
			if (next !== undefined) await this.#wakeAt(next);
		} catch (error) {
			// Deleted meanwhile: nothing is left to maintain.
			if (hasTables(this.ctx.storage.sql)) throw error;
		}
	}

	// ------------------------------------------------------------------ live connections

	disconnect(): void {
		for (const ws of this.ctx.getWebSockets()) ws.close(CLOSE_CHECK_AGAIN, "Connect again");
	}

	#connection(ws: WebSocket): HubConnection {
		let connection = this.#connections.get(ws);
		if (!connection) {
			connection = {
				send: (data) => {
					try {
						ws.send(data);
					} catch {
						// The socket closed in between; `webSocketClose` follows.
					}
				},
				close: (code, reason) => ws.close(code, reason),
				get clientId() {
					return (ws.deserializeAttachment() as Attachment).clientId;
				},
				set clientId(clientId) {
					const attachment = ws.deserializeAttachment() as Attachment;
					ws.serializeAttachment({ ...attachment, ...(clientId !== undefined && { clientId }) } satisfies Attachment);
				},
				get kept() {
					return (ws.deserializeAttachment() as Attachment).kept;
				},
				set kept(kept) {
					const { kept: _old, ...attachment } = ws.deserializeAttachment() as Attachment;
					ws.serializeAttachment({ ...attachment, ...(kept !== undefined && { kept }) } satisfies Attachment);
				},
			};
			this.#connections.set(ws, connection);
		}
		return connection;
	}

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
		const { 0: client, 1: server } = new WebSocketPair();
		const refusal = await toResult(() => {
			this.#identity();
			if (this.ctx.getWebSockets().length >= LIMITS.socketsPerDocument) throw new DocumentError("unavailable", "Too many windows have this document open");
		});
		if (!refusal.ok) {
			// As a close code, because a browser does not show the status of a failed handshake.
			server.accept();
			server.close(refusal.error === "not_found" ? CLOSE_DELETED : 1013, refusal.message);
			return new Response(null, { status: 101, webSocket: client });
		}
		const openedAt = Date.now();
		// First, so that no connection exists that signing out would not find.
		const { uid, id } = this.#identity();
		await this.env.LIBRARY_DO.getByName(await libraryName(uid)).connected(id, openedAt + 2 * MAX_SOCKET_AGE_MS);
		this.ctx.acceptWebSocket(server);
		server.serializeAttachment({ openedAt } satisfies Attachment);
		await this.#wakeAt(openedAt + MAX_SOCKET_AGE_MS);
		return new Response(null, { status: 101, webSocket: client });
	}
	override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): void {
		if (ws.readyState !== WebSocket.OPEN) return;
		this.#open().hub.receive(this.#connection(ws), typeof data === "string" ? data : new Uint8Array(data));
	}
	/** The runtime answers the close by itself (compatibility date 2026-04-07 and later). */
	override webSocketClose(ws: WebSocket): void {
		this.#left(ws);
	}
	override webSocketError(ws: WebSocket): void {
		this.#left(ws);
	}
	#left(ws: WebSocket): void {
		// The connections of a deleted document close after it is gone.
		if (hasTables(this.ctx.storage.sql)) this.#open().hub.left(this.#connection(ws));
	}

	// ------------------------------------------------------------------ the owner

	summary(): Promise<Result<DocumentSummary>> {
		return toResult(() => this.#open().authority.summary());
	}
	execute(command: DocumentCommand): Promise<Result<JsonValue>> {
		return toResult(() => this.#open().authority.execute(command));
	}
	listVersions(cursor?: string): Promise<Result<{ items: DocumentVersion[]; next?: string; fallen?: FallenText[] }>> {
		return toResult(() => this.#open().authority.listVersions(cursor));
	}
	versionState(id: string): Promise<Result<Uint8Array>> {
		return toResult(() => this.#open().versionState(id));
	}
	exportAs(format: string): Promise<Result<{ bytes: Uint8Array; mimeType: string; extension: string }>> {
		return toResult(() => this.#open().exportAs(format, { get: (id) => this.#readAsset(id) }));
	}

	/** What a picture is drawn from. `assets` says which files exist and how large they are. */
	pictureSource(): Promise<Result<{ type: string; state: Uint8Array; assets: AssetRef[] }>> {
		return toResult(() => ({ type: this.#identity().type, state: this.#open().pictureState(), assets: this.#assets() }));
	}

	// ------------------------------------------------------------------ files

	#assets(): AssetRef[] {
		return createSqlStorage(this.ctx.storage).listRecords("asset") as unknown as AssetRef[];
	}
	async #assetKey(id: string): Promise<string> {
		const identity = this.#identity();
		return (await assetPrefix(identity.uid, identity.id)) + id;
	}
	putAsset(id: string | undefined, bytes: Uint8Array, mimeType: string): Promise<Result<AssetRef>> {
		return toResult(async () => {
			const { type } = this.#identity();
			if (!acceptsAsset(type, mimeType)) throw new DocumentError("invalid_request", `Files of type ${mimeType || "(none)"} are not supported`);
			if (bytes.byteLength === 0) throw new DocumentError("invalid_request", "The file is empty");
			if (bytes.byteLength > LIMITS.assetBytes) throw new DocumentError("too_large", `A file is at most ${LIMITS.assetBytes} bytes`, { limit: LIMITS.assetBytes });
			const hash = await sha256Hex(bytes);
			if (id !== undefined && id !== hash) throw new DocumentError("invalid_request", "The file does not match its id");
			// Read again after the file was stored: another request can have brought the same bytes meanwhile.
			const stored = (): AssetRef | undefined => {
				const known = this.#assets().find((asset) => asset.id === hash);
				if (!known || !isBetterKnown(known.mimeType, mimeType)) return known;
				const better = { ...known, mimeType };
				createSqlStorage(this.ctx.storage).putRecord("asset", hash, better);
				return better;
			};
			const known = stored();
			if (known) return known;
			const total = this.#assets().reduce((sum, asset) => sum + asset.size, 0);
			if (total + bytes.byteLength > LIMITS.assetBytesPerDocument) {
				throw new DocumentError("too_large", `The files of a document are at most ${LIMITS.assetBytesPerDocument} bytes`, { limit: LIMITS.assetBytesPerDocument });
			}
			const key = await this.#assetKey(hash);
			await this.env.DOCUMENT_ASSETS.put(key, bytes, { httpMetadata: { contentType: mimeType } });
			if (!hasTables(this.ctx.storage.sql)) {
				// Deleted while the file was on its way.
				await this.env.DOCUMENT_ASSETS.delete(key);
				throw new DocumentError("deleted", "The document was deleted");
			}
			const meanwhile = stored();
			if (meanwhile) return meanwhile;
			const asset: AssetRef = { id: hash, mimeType, size: bytes.byteLength };
			createSqlStorage(this.ctx.storage).putRecord("asset", hash, { ...asset });
			return asset;
		});
	}
	async #readAsset(id: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
		const asset = this.#assets().find((a) => a.id === id);
		const object = asset && (await this.env.DOCUMENT_ASSETS.get(await this.#assetKey(id)));
		if (!asset || !object) throw new DocumentError("not_found", "This file is not part of the document");
		return { bytes: new Uint8Array(await object.arrayBuffer()), mimeType: asset.mimeType };
	}
	getAsset(id: string): Promise<Result<{ bytes: Uint8Array; mimeType: string }>> {
		return toResult(() => {
			this.#identity();
			return this.#readAsset(id);
		});
	}

	// ------------------------------------------------------------------ output of a compilation

	setOutputReport(report: DocumentOutputReport): Promise<Result<null>> {
		return toResult(() => {
			this.#open().setOutputReport(report);
			return null;
		});
	}
	/** One object that is overwritten. Its name is no asset id, so it is never taken for a file of the document. */
	putOutput(bytes: Uint8Array): Promise<Result<null>> {
		return toResult(async () => {
			this.#open().requireOutput();
			const key = await this.#assetKey("output");
			await this.env.DOCUMENT_ASSETS.put(key, bytes);
			if (!hasTables(this.ctx.storage.sql)) {
				await this.env.DOCUMENT_ASSETS.delete(key);
				throw new DocumentError("deleted", "The document was deleted");
			}
			return null;
		});
	}
	getOutput(): Promise<Result<Uint8Array | null>> {
		return toResult(async () => {
			const object = await this.env.DOCUMENT_ASSETS.get(await this.#assetKey("output"));
			return object && new Uint8Array(await object.arrayBuffer());
		});
	}

	// ------------------------------------------------------------------ CSV

	#csv(): CsvHost {
		const { csv } = this.#open();
		if (!csv) throw new DocumentError("unsupported_type", "Only tables read and write CSV files");
		return csv;
	}
	csvReceive(importId: string, index: number, bytes: Uint8Array): Promise<Result<null>> {
		return toResult(async () => {
			const csv = this.#csv();
			csv.receive(importId, index, bytes);
			const expiry = csv.nextExpiry();
			if (expiry !== undefined) await this.#wakeAt(expiry);
			return null;
		});
	}
	csvCommit(importId: string, input: CsvCommit): Promise<Result<ImportResult>> {
		return toResult(() => this.#csv().commit(importId, input));
	}
	csvCancel(importId: string): Promise<Result<null>> {
		return toResult(async () => {
			const csv = this.#csv();
			await csv.cancel(importId);
			const expiry = csv.nextExpiry();
			if (expiry !== undefined) await this.#wakeAt(expiry);
			return null;
		});
	}
	csvExport(input: CsvExport): Promise<Result<ReadableStream<Uint8Array>>> {
		return toResult(async () => {
			const stream = this.#csv().export(input);
			await this.#wakeAt(Date.now() + EXPORT_IDLE_MS);
			return stream;
		});
	}

	// ------------------------------------------------------------------ agents

	/** `open`: some window shows the document, so a new state will be compiled. */
	agentOutput(agent: AgentRef): Promise<Result<AgentOutputView & { open: boolean }>> {
		return toResult(() => {
			const host = this.#open();
			const view = host.agentOutput();
			host.hub.showAgent(agent);
			return { ...view, open: this.ctx.getWebSockets().length > 0 };
		});
	}
	agentRead(
		agent: AgentRef,
		request: ReadRequest,
		scripts = false,
	): Promise<Result<ReadResult & { summary: DocumentSummary; help: string; seen?: number }>> {
		return toResult(() => {
			const host = this.#open();
			const summary = host.authority.summary();
			const topic = typeof request.options?.help === "string" ? request.options.help : undefined;
			const guide = scripts && topic && scriptHelp(summary.type, topic);
			if (guide) return { summary, help: guide, content: "" };
			const result = host.agentRead(request, scripts, agent);
			host.hub.showAgent(agent);
			return { ...result, summary };
		});
	}
	agentScript(input: ScriptCall): Promise<Result<ScriptAnswer>> {
		return toResult(async () => {
			const host = this.#open();
			if (host.authority.summary().agentWrites === "review" && !["slides", "diagram", "table"].includes(host.authority.summary().type))
				throw new DocumentError("forbidden", "Use document_edit to propose changes in Review mode.");
			const timeZone = calendarZone(input, host.authority.ownerZone);
			const answer = await host.runScript({ ...input, timeZone }, () => this.#open());
			if (answer.status === "applied" || answer.status === "proposed") this.#open().hub.showAgent(input.agent);
			return answer;
		});
	}
	agentEdit(input: {
		agent: AgentRef;
		turnId: string;
		changeId: string;
		ops: AgentOp[];
		proposal?: string;
	}): Promise<Result<{ change: AgentChange; output: string }>> {
		return toResult(() => {
			const host = this.#open();
			const result = host.agentEdit(input);
			host.hub.showAgent(input.agent, result.change.anchors[0]);
			return result;
		});
	}
	agentComments(input: { agent: AgentRef; batchId?: string; status?: "open" | "resolved" | "all" }): Promise<Result<AgentCommentsView>> {
		return toResult(() => {
			const view = this.#open().authority.agentComments(input);
			this.#open().hub.showAgent(input.agent);
			return view;
		});
	}
	agentReply(input: { agent: AgentRef; threadId: string; messageId: string; text: string }): Promise<Result<null>> {
		return toResult(() => {
			this.#open().authority.agentReply(input);
			this.#open().hub.showAgent(input.agent);
			return null;
		});
	}
}
