/** Messages of the live connection. Control messages are JSON text, content is binary. */
import type { AuthorityEvent } from "./authority.ts";
import type { DocumentCommand } from "./commands.ts";
import { type RowId, TABLE_LIMITS, type TableClientMessage, type TableServerMessage } from "./table.ts";
import {
	type AgentChange,
	type CommentBatch,
	DOCUMENT_ERROR_CODES,
	DocumentError,
	type DocumentErrorCode,
	type DocumentSummary,
	type JsonObject,
	type JsonValue,
	type PresenceEntry,
	type Thread,
} from "./types.ts";

export const WIRE_VERSION = 1;

export interface WireError {
	error: DocumentErrorCode;
	message: string;
	details?: JsonObject;
}
export function toWireError(error: unknown): WireError {
	if (error instanceof DocumentError) return { error: error.code, message: error.message, details: error.details };
	throw error;
}
export function fromWireError(value: unknown, fallback = "The server could not answer"): DocumentError {
	const { error, message, details } = (value ?? {}) as Partial<WireError>;
	const code = DOCUMENT_ERROR_CODES.find((known) => known === error) ?? "unavailable";
	const text = message || (error ? `${fallback} (${error})` : fallback);
	return new DocumentError(code, text, { ...details, ...(typeof error === "string" && error !== code && { serverError: error }) });
}

export type ClientMessage =
	/** `timeZone`: IANA name of the calendar of the owner. Older clients do not send it, and older servers ignore it. */
	| { t: "hello"; wire: number; vector: string; clientId: number; timeZone?: string }
	/** `id`: outbox entry id for comment commands so the server acts at most once on retries. Older clients omit it. */
	| { t: "command"; n: number; id?: string; command: DocumentCommand }
	| { t: "ping" }
	| TableClientMessage
	| RowPageClientMessage;

export type ServerMessage =
	| {
			t: "hello";
			wire: number;
			vector: string;
			summary: DocumentSummary;
			threads: Thread[];
			changes: AgentChange[];
			/** The initial proposal frames follow the content. Older peers omit this hint. */
			hasOpenProposals?: boolean;
			batches: CommentBatch[];
			agents: AgentPresence[];
			/** What this server can do beyond the messages here, such as `TABLE_FEATURE`. Older servers do not send it. */
			features?: string[];
	  }
	| { t: "ack"; n: number; result?: JsonValue }
	| ({ t: "nack"; n: number } & WireError)
	| { t: "event"; event: Exclude<AuthorityEvent, { type: "update" | "proposal" }> }
	| { t: "agent"; agent: AgentPresence }
	/** Others should send their awareness again: somebody joined. */
	| { t: "who" }
	| { t: "gone"; clientId: number }
	| { t: "pong" }
	| TableServerMessage
	| RowPageServerMessage;

/** Pages of rows, part of `TABLE_FEATURE`. The client numbers them, and uses a number once per connection. */
export type RowPageClientMessage =
	/**
	 * Answered by `row.opened` and then a frame of kind `FRAME_ROW_UPDATE` with what `vector` lacks, or by `nack`. A row without a page has
	 * an empty one, created with its first update. Without `vector` and `clientId` the client only sends updates: no frame ever comes for it.
	 */
	{ t: "row.open"; n: number; page: number; rowId: RowId; clientId?: number; vector?: string } | { t: "row.close"; page: number };
export type RowPageServerMessage =
	| { t: "row.opened"; page: number }
	/** The connection of another one on this page was lost, or closed it. */
	| { t: "row.gone"; page: number; clientId: number };
/** One more than the user can open, for updates of pages that were closed. */
export const ROW_PAGES_PER_CONNECTION = TABLE_LIMITS.openRows + 1;

export interface AgentPresence {
	entry: PresenceEntry;
	until: number;
}

export const FRAME_UPDATE = 1;
export const FRAME_AWARENESS = 2;
/** The same for the page of a row. The number of the page stands before the payload, in four bytes. */
export const FRAME_ROW_UPDATE = 4;
export const FRAME_ROW_AWARENESS = 5;
export const FRAME_PROPOSAL = 6;
const hasPage = (kind: number) => kind === FRAME_ROW_UPDATE || kind === FRAME_ROW_AWARENESS;

export interface Frame {
	kind: number;
	/** Number a client gives its update; the server answers with `ack` or `nack`. 0 from the server. */
	n: number;
	changeId?: string;
	/** Of a row, for the kinds that have it. */
	page?: number;
	payload: Uint8Array;
}

export function encodeFrame(frame: Frame): Uint8Array {
	const id = new TextEncoder().encode(frame.changeId ?? "");
	if (id.length > 255) throw new Error("change id too long");
	const paged = hasPage(frame.kind);
	if (paged !== (frame.page !== undefined)) throw new Error("only frames of rows have a page");
	const start = 6 + id.length + (paged ? 4 : 0);
	const out = new Uint8Array(start + frame.payload.byteLength);
	out[0] = frame.kind;
	const view = new DataView(out.buffer);
	view.setUint32(1, frame.n);
	out[5] = id.length;
	out.set(id, 6);
	if (frame.page !== undefined) view.setUint32(6 + id.length, frame.page);
	out.set(frame.payload, start);
	return out;
}

export function decodeFrame(bytes: Uint8Array): Frame {
	const idLength = bytes[5];
	const kind = bytes[0]!;
	const start = 6 + (idLength ?? 0) + (hasPage(kind) ? 4 : 0);
	if (idLength === undefined || bytes.length < start) throw new DocumentError("invalid_request", "Malformed frame");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const n = view.getUint32(1);
	const changeId = new TextDecoder().decode(bytes.subarray(6, 6 + idLength));
	return { kind, n, ...(changeId && { changeId }), ...(hasPage(kind) && { page: view.getUint32(6 + idLength) }), payload: bytes.subarray(start) };
}

/** Close codes of the live connection. After these a client does not connect again. */
export const CLOSE_MALFORMED = 4400;
export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_DELETED = 4404;
export const FINAL_CLOSE_CODES: Readonly<Record<number, DocumentErrorCode>> = {
	[CLOSE_MALFORMED]: "invalid_request",
	[CLOSE_UNAUTHORIZED]: "unauthorized",
	[CLOSE_DELETED]: "deleted",
};
