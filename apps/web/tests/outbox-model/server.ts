/**
 * Real DocumentAuthority (slides + text) and TableAuthority (node:sqlite) in memory,
 * behind per-page connections that can be cut before a message arrives or after it took effect.
 */
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { addSlide, contentOf, elsOf, findSlide, insertElement, slideRev, slidesModule } from "@pika/docs-slides";
import { TableAuthority, TableHub } from "@pika/docs-table/authority";
import type { SqlRow } from "@pika/docs-table/engine";
import { type MemoryDatabase, nestedTransactions } from "@pika/docs-table/memory";
import { textModule } from "@pika/docs-text";
import { type AgentRef, DocumentError, type DocumentSummary, newId } from "@pika/documents";
import { DocumentAuthority } from "@pika/documents/authority";
import { DocumentHub, type HubConnection } from "@pika/documents/hub";
import { createMemoryStorage } from "@pika/documents/storage";
import type { TableSchema } from "@pika/documents/table";
import type { FakeBrowser, FakePage } from "@pika/outbox/testing";
import * as Y from "yjs";
import type { AddressId } from "./actions.ts";

export const DOC_TABLE = "doc_table";
export const DOC_SLIDES = "doc_slides";
export const COL_NAME = "col_name";
export const COL_COUNT = "col_count";
export const ROW_IDS = ["row_000", "row_001", "row_002"] as const;

const ADA: AgentRef = { sessionId: "ses_ada", name: "Ada" };
const CLOSE_DELETED = 4404;
const EMPTY_SV = new Uint8Array([0]);

export const TABLE_SCHEMA: TableSchema = {
	revision: 1,
	primaryColumnId: COL_NAME,
	columns: [
		{ id: COL_NAME, name: "Name", type: "text", options: {} },
		{ id: COL_COUNT, name: "Count", type: "number", options: { format: "plain" } },
	],
	views: [{ id: "viw_all", name: "All", type: "table", columns: [] }],
};

function openSqlite(): MemoryDatabase {
	const raw = new DatabaseSync(":memory:");
	const statements = new Map<string, StatementSync>();
	return {
		exec(sql, ...params) {
			let stmt = statements.get(sql);
			if (!stmt) {
				stmt = raw.prepare(sql);
				statements.set(sql, stmt);
			}
			return stmt.all(...(params as (string | number | Uint8Array | null)[])) as SqlRow[];
		},
		transaction: nestedTransactions((sql) => raw.exec(sql)),
	};
}

function isPingFrame(data: string | Uint8Array): boolean {
	if (typeof data !== "string") return false;
	return data === '{"t":"ping"}' || data.includes('"t":"ping"');
}

function isAwarenessFrame(data: string | Uint8Array): boolean {
	return data instanceof Uint8Array && (data[0] === 2 || data[0] === 4);
}

function isDataFrame(data: string | Uint8Array): boolean {
	if (isPingFrame(data) || isAwarenessFrame(data)) return false;
	if (typeof data === "string") {
		try {
			const msg = JSON.parse(data) as { t?: string };
			return msg.t === "command" || msg.t === "table.edit" || msg.t === "table.reverse" || msg.t === "page.update";
		} catch {
			return false;
		}
	}
	return data instanceof Uint8Array && (data[0] === 1 || data[0] === 3);
}

function entryIdFromFrame(data: string | Uint8Array): { entryId: string; n?: number } | undefined {
	if (typeof data !== "string") return undefined;
	try {
		const msg = JSON.parse(data) as { t?: string; n?: number; changeId?: string; id?: string };
		if ((msg.t === "table.edit" || msg.t === "table.reverse") && typeof msg.changeId === "string") {
			return { entryId: msg.changeId, n: msg.n };
		}
		if (msg.t === "command" && typeof msg.id === "string") {
			return { entryId: msg.id, n: msg.n };
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function extractPageDocText(bytes: Uint8Array): string {
	if (bytes.byteLength === 0) return "";
	const doc = new Y.Doc();
	try {
		Y.applyUpdate(doc, bytes);
		const parts: string[] = [];
		for (const key of ["source", "body"]) {
			if (!doc.share.has(key)) continue;
			const t = doc.getText(key).toString();
			if (t) parts.push(t);
		}
		for (const [key, shared] of doc.share) {
			if (key === "source" || key === "body") continue;
			if (shared instanceof Y.Text) {
				const t = shared.toString();
				if (t) parts.push(t);
			}
		}
		return parts.join("\n");
	} catch {
		return "";
	} finally {
		doc.destroy();
	}
}

export interface ServerReceiveEvent {
	readonly page: FakePage;
	readonly address: AddressId;
	readonly connectionId: number;
	readonly entryId: string;
}

export interface PageConnectionControl {
	online: boolean;
	paused: boolean;
	delayMs: number;
	dropNextBeforeServer: boolean;
	dropNextAfterServer: boolean;
	setOnline(online: boolean): void;
	pause(): void;
	resume(): void;
	remote: import("@pika/documents").DocumentsRemote;
}

interface HostedDoc {
	id: string;
	address: AddressId;
	authority: DocumentAuthority | TableAuthority;
	hub: Pick<DocumentHub, "receive" | "left">;
	connections: Set<HubConnection>;
	deleted: boolean;
}

export class ModelServer {
	readonly browser: FakeBrowser;
	readonly table: TableAuthority;
	readonly slides: DocumentAuthority;
	readonly slideIds: string[] = [];
	/** Words that were applied on the server at least once (including overwritten cells or later-deleted slides/rows). */
	readonly acceptedWords = new Set<string>();
	/** Entry ids whose server response confirmed acceptance (table edit ok or command ack). */
	readonly acceptedEntryIds = new Set<string>();
	/** Highest connectionId on which an entryId was refused (for Known-and-left check: earlier connection accepted after later refusal). */
	readonly refusedEntryIds = new Map<string, number>();
	/** Entry ids accepted on an earlier connection AFTER a later send of the same id was already refused. */
	readonly acceptedAfterRefusalIds = new Set<string>();
	/** Words belonging to frames currently in flight on an active WebSocket connection per page. */
	readonly #inFlightByWord = new Map<string, Map<FakePage, number>>();
	/** Optional observer invoked when the client puts an id-carrying entry onto its WebSocket. */
	onClientSend?: (event: ServerReceiveEvent) => void;
	/** Optional observer invoked whenever an id-carrying entry arrives at the server hub. */
	onServerReceive?: (event: ServerReceiveEvent) => void;
	/** Optional observer invoked when an earlier send of an entryId is accepted after a later send of the same id was refused. */
	onAcceptedAfterRefusal?: (entryId: string, words: readonly string[]) => void;

	isWordInFlightFromOtherPage(word: string, excludingPage: FakePage): boolean {
		const byPage = this.#inFlightByWord.get(word);
		if (!byPage) return false;
		for (const [p, count] of byPage) {
			if (p !== excludingPage && count > 0) return true;
		}
		return false;
	}
	readonly #docs = new Map<string, HostedDoc>();
	readonly #tableConns = new Set<HubConnection>();
	readonly #slidesConns = new Set<HubConnection>();
	#nextConnId = 1;

	constructor(browser: FakeBrowser) {
		this.browser = browser;
		const now = () => browser.now;

		// 1. Real TableAuthority on node:sqlite
		const sql = openSqlite();
		let tableHub!: TableHub;
		const table = TableAuthority.create(
			{
				storage: createMemoryStorage(),
				sql,
				pages: textModule,
				now,
				emit: (event) => tableHub.publish(event),
			},
			{ id: DOC_TABLE, title: "Model Table", schema: TABLE_SCHEMA },
		);
		tableHub = new TableHub({ authority: () => table, connections: () => this.#tableConns, now });
		table.edit({
			changeId: "chg_seed",
			ops: [
				{
					op: "rows.insert",
					rows: ROW_IDS.map((rowId, i) => ({ rowId, cells: { [COL_NAME]: `seed_${i}`, [COL_COUNT]: i } })),
					place: "start",
				},
			],
		});
		// Wrap table.edit to record every accepted word & changeId in the server's history (zero behavior change).
		const origEdit = table.edit.bind(table);
		table.edit = (input) => {
			const res = origEdit(input);
			if (res.result.ok) {
				this.acceptedEntryIds.add(input.changeId);
				const text = JSON.stringify(input.ops);
				for (const match of text.matchAll(/W\d{4}/g)) this.acceptedWords.add(match[0]);
			}
			return res;
		};
		this.table = table;
		this.#docs.set(DOC_TABLE, {
			id: DOC_TABLE,
			address: "table",
			authority: table,
			hub: tableHub,
			connections: this.#tableConns,
			deleted: false,
		});

		// 2. Real DocumentAuthority with slidesModule
		let slidesHub!: DocumentHub;
		const slides = DocumentAuthority.create(
			{
				storage: createMemoryStorage(),
				module: slidesModule,
				now,
				emit: (event) => slidesHub.publish(event),
			},
			{ id: DOC_SLIDES, title: "Model Slides" },
		);
		slidesHub = new DocumentHub({ authority: () => slides, connections: () => this.#slidesConns, now });
		const seedDoc = new Y.Doc();
		Y.applyUpdate(seedDoc, Y.encodeStateAsUpdate(slides.doc));
		const beforeSeed = Y.encodeStateVector(seedDoc);
		seedDoc.transact(() => {
			for (let i = 0; i < 2; i++) {
				const sid = addSlide(contentOf(seedDoc), { layout: "blank" });
				insertElement(contentOf(seedDoc), sid, { type: "text", text: [{ runs: [{ text: `Slide${i}`, attrs: {} }], attrs: {} }] });
				this.slideIds.push(sid);
			}
		});
		slides.applyOwnerUpdate(Y.encodeStateAsUpdate(seedDoc, beforeSeed));
		seedDoc.destroy();
		this.slides = slides;
		this.#docs.set(DOC_SLIDES, {
			id: DOC_SLIDES,
			address: "slides",
			authority: slides,
			hub: slidesHub,
			connections: this.#slidesConns,
			deleted: false,
		});
	}

	docId(address: AddressId): string {
		return address === "table" ? DOC_TABLE : DOC_SLIDES;
	}

	isDeleted(address: AddressId): boolean {
		return this.#docs.get(this.docId(address))?.deleted ?? true;
	}

	/** Creates a per-page DocumentsRemote whose deliveries run inside `page.run(...)` and support cut-before / cut-after faults. */
	connectPage(page: FakePage): PageConnectionControl {
		const browser = this.browser;
		const server = this;
		const queue: (() => void)[] = [];
		const openDrops = new Set<() => void>();

		const control: PageConnectionControl = {
			online: true,
			paused: false,
			delayMs: 0,
			dropNextBeforeServer: false,
			dropNextAfterServer: false,
			setOnline(online: boolean) {
				control.online = online;
				if (!online) {
					for (const drop of [...openDrops]) drop();
				}
			},
			pause() {
				control.paused = true;
			},
			resume() {
				control.paused = false;
				while (!control.paused && queue.length > 0) queue.shift()!();
			},
			remote: undefined as never,
		};

		const deliver = (run: () => void) => {
			const fire = () => {
				if (control.paused) {
					queue.push(run);
					return;
				}
				run();
			};
			if (control.delayMs > 0) {
				browser.scheduleSystem(fire, control.delayMs);
			} else {
				queueMicrotask(fire);
			}
		};

		const deliverToPage = (run: () => void) => {
			deliver(() => {
				if (!page.isAlive) return;
				if (page.isFrozen) {
					page.deferOnWake(run);
					return;
				}
				try {
					page.run(run);
				} catch (error) {
					if (browser.onError) browser.onError(error, page);
					else throw error;
				}
			});
		};

		const findLive = (id: string): HostedDoc => {
			const doc = server.#docs.get(id);
			if (!doc || doc.deleted) throw new DocumentError("not_found", "The document does not exist");
			return doc;
		};

		const checkOnline = async () => {
			if (!control.online) throw new DocumentError("unavailable", "Offline");
		};

		control.remote = {
			async list() {
				await checkOnline();
				const items: DocumentSummary[] = [];
				for (const d of server.#docs.values()) {
					if (!d.deleted) items.push(d.authority.summary());
				}
				return { items, types: ["slides", "table"] };
			},
			async get(id) {
				await checkOnline();
				return findLive(id).authority.summary();
			},
			async create() {
				throw new DocumentError("invalid_operation", "not used in model");
			},
			async rename(id, title) {
				await checkOnline();
				findLive(id).authority.execute({ type: "rename", title });
				return findLive(id).authority.summary();
			},
			async delete(id) {
				await checkOnline();
				server.deleteDoc(id === DOC_TABLE ? "table" : "slides");
			},
			connect(id, handlers) {
				const connectionId = server.#nextConnId++;
				let connected = true;
				let swallowReplies = false;
				const doc = server.#docs.get(id);
				const sentByN = new Map<number, { entryId: string; words: string[] }>();
				const inFlightFrames = new Set<string[]>();
				const trackWire = (words: string[], delta: number) => {
					for (const w of words) {
						let byPage = server.#inFlightByWord.get(w);
						if (!byPage) {
							if (delta < 0) continue;
							byPage = new Map();
							server.#inFlightByWord.set(w, byPage);
						}
						const next = (byPage.get(page) ?? 0) + delta;
						if (next <= 0) byPage.delete(page);
						else byPage.set(page, next);
						if (byPage.size === 0) server.#inFlightByWord.delete(w);
					}
				};

				const end = (code: number, reason: string) => {
					if (!connected) return;
					connected = false;
					for (const words of inFlightFrames) trackWire(words, -1);
					inFlightFrames.clear();
					openDrops.delete(drop);
					if (doc?.connections.delete(connection)) doc.hub.left(connection);
					deliverToPage(() => handlers.onClose(code, reason));
				};
				const drop = () => end(1006, "offline");

				const connection: HubConnection = {
					clientId: undefined,
					send: (data) => {
						if (typeof data === "string") {
							try {
								const msg = JSON.parse(data) as { t?: string; n?: number; result?: { ok?: boolean } };
								if (msg.t === "ack" && typeof msg.n === "number") {
									const info = sentByN.get(msg.n);
									if (info) {
										sentByN.delete(msg.n);
										if (msg.result === undefined || msg.result.ok !== false) {
											server.acceptedEntryIds.add(info.entryId);
											const maxRefusedConn = server.refusedEntryIds.get(info.entryId);
											// Contract ("Known and left"): "a request on an earlier connection arrives after the same entry was sent again on a later one and refused there, and the server accepts it."
											if (maxRefusedConn !== undefined && connectionId < maxRefusedConn) {
												server.acceptedAfterRefusalIds.add(info.entryId);
												server.onAcceptedAfterRefusal?.(info.entryId, info.words);
											}
										} else {
											const prevConn = server.refusedEntryIds.get(info.entryId);
											if (prevConn === undefined || connectionId > prevConn) {
												server.refusedEntryIds.set(info.entryId, connectionId);
											}
										}
									}
								} else if (msg.t === "nack" && typeof msg.n === "number") {
									const info = sentByN.get(msg.n);
									if (info) {
										sentByN.delete(msg.n);
										const prevConn = server.refusedEntryIds.get(info.entryId);
										if (prevConn === undefined || connectionId > prevConn) {
											server.refusedEntryIds.set(info.entryId, connectionId);
										}
									}
								}
							} catch {
								// Ignore non-JSON frames.
							}
						}
						if (swallowReplies) return;
						const payload = typeof data === "string" ? data : data.slice();
						deliverToPage(() => {
							if (connected && !swallowReplies) handlers.onMessage(payload);
						});
					},
					close: (code, reason) => deliver(() => end(code, reason)),
				};

				if (!control.online) {
					queueMicrotask(drop);
				} else if (!doc || doc.deleted) {
					queueMicrotask(() => end(CLOSE_DELETED, "The document does not exist"));
				} else {
					openDrops.add(drop);
					doc.connections.add(connection);
					deliverToPage(() => {
						if (connected) handlers.onOpen();
					});
				}

				return {
					send: (data) => {
						const payload = typeof data === "string" ? data : data.slice();
						const sendMeta = doc ? entryIdFromFrame(payload) : undefined;
						if (sendMeta && doc && connected && !doc.deleted) {
							server.onClientSend?.({ page, address: doc.address, connectionId, entryId: sendMeta.entryId });
						}
						const frameWords = typeof payload === "string" && isDataFrame(payload) ? [...payload.matchAll(/W\d{4}/g)].map((m) => m[0]) : [];
						if (frameWords.length > 0 && connected && control.online) {
							inFlightFrames.add(frameWords);
							trackWire(frameWords, 1);
						}
						deliver(() => {
							if (inFlightFrames.delete(frameWords)) trackWire(frameWords, -1);
							if (!connected || !doc || doc.deleted) return;
							if (isDataFrame(payload) && control.dropNextBeforeServer) {
								control.dropNextBeforeServer = false;
								end(1006, "dropped before server");
								return;
							}
							const meta = entryIdFromFrame(payload);
							if (meta) {
								if (meta.n !== undefined) sentByN.set(meta.n, { entryId: meta.entryId, words: frameWords });
								server.onServerReceive?.({ page, address: doc.address, connectionId, entryId: meta.entryId });
							}
							if (isDataFrame(payload) && control.dropNextAfterServer) {
								control.dropNextAfterServer = false;
								// Message takes effect on the server, then answer is swallowed and connection drops!
								swallowReplies = true;
								browser.runAsSystem(() => doc.hub.receive(connection, payload));
								end(1006, "answer lost");
								return;
							}
							browser.runAsSystem(() => doc.hub.receive(connection, payload));
						});
					},
					close: () => end(1000, "closed"),
				};
			},
			async listVersions(id, cursor) {
				await checkOnline();
				return findLive(id).authority.listVersions(cursor);
			},
			async versionState(id, versionId) {
				await checkOnline();
				const doc = findLive(id);
				if (!(doc.authority instanceof DocumentAuthority)) throw new DocumentError("unsupported_type", "No Yjs");
				return doc.authority.versionState(versionId);
			},
			async uploadAsset() {
				throw new DocumentError("invalid_operation", "not used in model");
			},
			async getAsset() {
				throw new DocumentError("not_found", "not used in model");
			},
			async copyAssets() {},
			async putOutputReport() {},
			async putOutput() {},
			async getOutput() {
				return undefined;
			},
			async announce() {
				return false;
			},
		};

		return control;
	}

	// Agent actions directly on real authorities
	agentEditCell(rowIdx: number, value: string): boolean {
		if (this.isDeleted("table")) return false;
		const rowId = ROW_IDS[rowIdx % ROW_IDS.length]!;
		return this.browser.runAsSystem(() => {
			try {
				const current = this.table.reads.row({ row: rowId }).row.cells.Name ?? null;
				const res = this.table.editRows({
					agent: ADA,
					turnId: "turn_agent",
					changeId: newId("chg"),
					request: { edits: [{ update: rowId, cells: { Name: value }, expected: { Name: current } }] },
				});
				return res.ok;
			} catch {
				return false;
			}
		});
	}

	agentDeleteRow(rowIdx: number): boolean {
		if (this.isDeleted("table")) return false;
		const rowId = ROW_IDS[rowIdx % ROW_IDS.length]!;
		return this.browser.runAsSystem(() => {
			try {
				const current = this.table.reads.row({ row: rowId }).row.cells.Name ?? null;
				const res = this.table.editRows({
					agent: ADA,
					turnId: "turn_agent",
					changeId: newId("chg"),
					request: { edits: [{ delete: rowId, expected: { Name: current } }] },
				});
				return res.ok;
			} catch {
				return false;
			}
		});
	}

	agentDeleteSlide(slideIdx: number): string | undefined {
		if (this.isDeleted("slides")) return undefined;
		const slideId = this.slideIds[slideIdx % this.slideIds.length];
		if (!slideId) return undefined;
		const slidesMap = contentOf(this.slides.doc).get("slides") as Y.Map<unknown> | undefined;
		if (!slidesMap?.has(slideId)) return undefined;
		this.browser.runAsSystem(() => {
			const base = slideRev(findSlide(contentOf(this.slides.doc), slideId));
			this.slides.applyAgentEdit({
				agent: ADA,
				turnId: "turn_agent",
				changeId: newId("chg"),
				ops: [{ op: "delete_slide", slide: slideId, base }],
			});
		});
		return slideId;
	}

	agentDeleteThread(address: AddressId): string | undefined {
		if (this.isDeleted(address)) return undefined;
		const auth = address === "table" ? this.table : this.slides;
		const first = auth.threads()[0];
		if (!first) return undefined;
		this.browser.runAsSystem(() => {
			auth.execute({ type: "thread.delete", threadId: first.id });
		});
		return first.id;
	}

	deleteDoc(address: AddressId): void {
		const doc = this.#docs.get(this.docId(address));
		if (!doc || doc.deleted) return;
		doc.deleted = true;
		for (const conn of [...doc.connections]) {
			conn.close(CLOSE_DELETED, "The document was deleted");
		}
	}

	/** Extracts all current text on the server across live slides, fallen words, table cells, row pages, and comments. */
	allServerTexts(): { address: AddressId; text: string }[] {
		const out: { address: AddressId; text: string }[] = [];

		// Slides: live slide text elements + fallen words + threads
		if (!this.isDeleted("slides")) {
			const content = contentOf(this.slides.doc);
			const slidesMap = content.get("slides") as Y.Map<unknown> | undefined;
			if (slidesMap) {
				for (const sid of slidesMap.keys()) {
					const slide = findSlide(content, sid);
					if (!slide) continue;
					for (const el of elsOf(slide).values()) {
						const t = el.get("text") as Y.Text | undefined;
						if (t) out.push({ address: "slides", text: t.toString() });
					}
				}
			}
			for (const f of this.slides.fallen()) {
				out.push({ address: "slides", text: f.text });
			}
			for (const thr of this.slides.threads()) {
				for (const msg of thr.messages) out.push({ address: "slides", text: msg.text });
			}
		}

		// Table: live rows + row pages + threads
		if (!this.isDeleted("table")) {
			const q = this.table.reads.query({ limit: 500 });
			for (const row of q.rows) {
				for (const v of Object.values(row.cells)) {
					if (typeof v === "string" && v) out.push({ address: "table", text: v });
				}
			}
			for (const rowId of ROW_IDS) {
				try {
					const bytes = this.table.pageContent(rowId, EMPTY_SV);
					const text = extractPageDocText(bytes);
					if (text) out.push({ address: "table", text });
				} catch {
					// Purged or nonexistent row page.
				}
			}
			for (const thr of this.table.threads()) {
				for (const msg of thr.messages) out.push({ address: "table", text: msg.text });
			}
		}

		for (const item of out) {
			for (const m of item.text.matchAll(/W\d{4}/g)) this.acceptedWords.add(m[0]);
		}
		return out;
	}
}
