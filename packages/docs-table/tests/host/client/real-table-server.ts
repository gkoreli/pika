/**
 * The real server half in place of `packages/documents/tests/fake-table-server.ts`: the same names, so that the tests of the client run
 * against both. Only what those tests look at is here.
 */
import type { ClientMessage, DocumentSummary, ServerMessage } from "@pika/documents";
import { createDocumentsClient, createMemoryLocalStore, type LocalStore } from "@pika/documents/browser";
import { decodeFrame, type DocumentsRemote, FRAME_ROW_UPDATE, type LiveHandlers, newId, toWireError } from "@pika/documents";
import { DocumentError } from "@pika/documents";
import type { HubConnection } from "@pika/documents/hub";
import type { CellValue, TableOp, TableSchema } from "@pika/documents/table";
import { TABLE_FEATURE } from "@pika/documents/table";
import { createTestModule } from "@pika/documents/testing";
import { TableAuthority, TableHub } from "../../../src/host/index.ts";
import { createDatabaseStorage } from "../../../src/memory/storage.ts";
import { Unanswered } from "../../../../documents/tests/unanswered.ts";
import { openDatabase } from "../setup.ts";
import { RealCsv } from "./real-csv-server.ts";

/** The tests can leave out what only the fake does. */
export const IS_FAKE = false;

interface Row {
	id: string;
	cells: Record<string, CellValue>;
}
/** The fake takes `BAD` for a cell it cannot read, and "" for an empty one. */
const real = (cells: Record<string, CellValue>) => Object.fromEntries(Object.entries(cells).map(([id, value]) => [id, value === "BAD" ? 5 : id === "col_status" && value === "" ? null : value]));
const realOps = (ops: TableOp[]): TableOp[] =>
	ops.map((op) => {
		if (op.op === "cells.set" || op.op === "rows.insert") return { ...op, rows: op.rows.map((row) => ({ ...row, cells: real(row.cells) })) };
		return op.op === "rows.move" && op.set ? { ...op, set: real(op.set) } : op;
	});

export class FakeTable {
	features: string[] | undefined = [TABLE_FEATURE];
	readonly csv = new RealCsv(() => this.authority);
	received: ClientMessage[] = [];
	style = "runs";
	refuse: string | undefined;
	pageFrames: { rowId: string; n: number }[] = [];
	mostPages = 0;
	connections = new Set<HubConnection>();
	readonly #settings: ConstructorParameters<typeof TableAuthority>[0];
	authority: TableAuthority;
	hub!: TableHub;

	constructor(schema: TableSchema, rows: Row[]) {
		const db = openDatabase();
		this.#settings = { storage: createDatabaseStorage(db), sql: db, pages: createTestModule(), now: Date.now, emit: (event) => this.hub?.publish(event), pause: async () => {} };
		this.authority = TableAuthority.create(this.#settings, { id: "doc_table", title: "Table", schema });
		// Before the hub is there: its first message to others must not be about this.
		if (rows.length > 0) this.others([{ op: "rows.insert", rows: rows.map(({ id, cells }) => ({ rowId: id, cells: real(cells) })), place: "start" }]);
		this.hub = this.#serve();
	}
	#serve(): TableHub {
		const { authority } = this;
		const [edit, write] = [authority.edit.bind(authority), authority.applyPageUpdate.bind(authority)];
		authority.edit = (input) => edit({ ...input, ops: realOps(input.ops) });
		authority.applyPageUpdate = (...input) => {
			if (this.refuse === "page") {
				this.refuse = undefined;
				throw new DocumentError("too_large", "Refused on purpose");
			}
			write(...input);
		};
		return new TableHub({ authority: () => authority, connections: () => this.connections, now: Date.now });
	}
	of<T extends ClientMessage["t"]>(t: T): Extract<ClientMessage, { t: T }>[] {
		return this.received.filter((m): m is Extract<ClientMessage, { t: T }> => m.t === t);
	}
	get rows(): Row[] {
		const { reads } = this.authority;
		const ids: string[] = [];
		for (let cursor: string | undefined; ; ) {
			const page = reads.query({ limit: 500, columns: [reads.schema.primaryColumnId], ...(cursor !== undefined && { cursor }) });
			ids.push(...page.rows.map((row) => row.id));
			cursor = page.next;
			if (cursor === undefined) break;
		}
		return reads.rowMessages(ids).map(({ rowId, row }) => ({ id: rowId, cells: { ...row!.cells } }));
	}
	ids = () => this.rows.map((row) => row.id);
	cell = (id: string, column: string) => this.rows.find((row) => row.id === id)?.cells[column];
	others(ops: TableOp[]): void {
		// Nothing happens when it is refused, as in the fake.
		this.authority.edit({ changeId: newId("chg"), ops });
	}
	/** As a hibernation: the memory of the server is gone, the connections stay. */
	forgetQueries(): void {
		this.hub.close();
		this.authority = new TableAuthority(this.#settings);
		this.hub = this.#serve();
	}
	recordVersion(versionId: string): void {
		this.authority.execute({ type: "version.create", versionId, name: versionId });
	}
	versions = {
		delete: (id: string) => {
			const authority = this.authority as unknown as { step(run: () => void): void; dropVersions(ids: string[]): void };
			authority.step(() => authority.dropVersions([id]));
		},
	};
	pageText = (rowId: string) => this.authority.reads.row({ row: rowId }).page?.content.replace(/\n---\n$/, "");
	pages = { has: (rowId: string) => this.pageText(rowId) !== undefined };
	writePage(rowId: string, text: string, changeId: string): void {
		const result = this.authority.editRows({ agent: { sessionId: "ses", name: "Agent" }, turnId: "t", changeId, request: { edits: [{ page: rowId, ops: [{ op: "append", content: text }] }] } });
		if (!result.ok) throw new Error(result.refused[0]!.message);
	}

	receive(c: HubConnection, data: string | Uint8Array, open: Map<number, string>): void {
		if (typeof data !== "string") {
			const frame = decodeFrame(data);
			if (frame.kind === FRAME_ROW_UPDATE) this.pageFrames.push({ rowId: open.get(frame.page!) ?? "", n: frame.n });
			return this.hub.receive(c, data);
		}
		const message = JSON.parse(data) as ClientMessage;
		if (message.t !== "hello" && message.t !== "ping") this.received.push(message);
		if (message.t === "row.open") {
			open.set(message.page, message.rowId);
			this.mostPages = Math.max(this.mostPages, open.size);
		} else if (message.t === "row.close") open.delete(message.page);
		// A server from before tables.
		if (!this.features && message.t !== "hello" && message.t !== "command") return;
		if (this.refuse === message.t && "n" in message) {
			this.refuse = undefined;
			// As the hub does when it refuses one itself.
			if (message.t === "table.subscribe" || message.t === "table.version_subscribe") this.hub.receive(c, JSON.stringify({ t: "table.unsubscribe", q: message.q }));
			return c.send(JSON.stringify({ t: "nack", n: message.n, ...toWireError(new DocumentError("too_large", "Refused on purpose")) }));
		}
		this.hub.receive(c, data);
	}
}

export interface FakeClient {
	client: ReturnType<typeof createDocumentsClient>;
	setOnline(online: boolean): void;
	pause(direction?: "up" | "down"): void;
	resume(): void;
	step(): boolean;
	/** The most subscriptions a query had without an answer at a time. */
	mostUnanswered(): number;
}
/** The network of the fake, over the real hub. */
export function connectTo(table: FakeTable, options: { local?: LocalStore; type?: string } = {}): FakeClient {
	let online = true;
	const queues = { up: [] as (() => void)[], down: [] as (() => void)[] };
	const paused = { up: false, down: false };
	const drops = new Set<() => void>();
	const unanswered = new Unanswered();
	const travel = (way: "up" | "down", run: () => void) => {
		queues[way].push(run);
		queueMicrotask(() => {
			if (!paused[way]) queues[way].shift()?.();
		});
	};
	const connect = (_id: string, { onMessage, ...others }: LiveHandlers) => {
		const handlers: LiveHandlers = {
			...others,
			onMessage: (data) => {
				unanswered.got(data);
				onMessage(data);
			},
		};
		let open = online;
		const pages = new Map<number, string>();
		const c: HubConnection = {
			clientId: undefined,
			send(data) {
				let sent = data;
				if (typeof data === "string") {
					const message = JSON.parse(data) as ServerMessage;
					if (message.t.startsWith("table.") && !table.features) return;
					if (message.t === "hello") {
						if (table.features) message.features = table.features;
						else delete message.features;
						if (options.type) (message.summary as DocumentSummary).type = options.type;
					}
					sent = JSON.stringify(message);
				}
				travel("down", () => open && handlers.onMessage(sent));
			},
			close: (code) => travel("down", () => end(code)),
		};
		const end = (code: number) => {
			if (!open) return;
			open = false;
			table.connections.delete(c);
			drops.delete(drop);
			table.hub.left(c);
			queueMicrotask(() => handlers.onClose(code, "lost"));
		};
		const drop = () => end(1006);
		if (open) {
			drops.add(drop);
			table.connections.add(c);
			travel("down", () => open && handlers.onOpen());
		} else queueMicrotask(() => handlers.onClose(1006, "offline"));
		return {
			close: () => end(1000),
			send: (data: string | Uint8Array) => {
				unanswered.sent(data);
				travel("up", () => open && table.receive(c, data, pages));
			},
		};
	};
	const remote = { connect, ...table.csv.remote(() => online) } as unknown as DocumentsRemote;
	return {
		client: createDocumentsClient({ remote, local: options.local ?? createMemoryLocalStore(), reconnectMs: () => 5 }),
		setOnline(next) {
			online = next;
			if (!next) for (const drop of [...drops]) drop();
		},
		pause(direction) {
			if (direction !== "down") paused.up = true;
			if (direction !== "up") paused.down = true;
		},
		resume() {
			paused.up = paused.down = false;
			for (const way of ["down", "up"] as const) for (const _ of [...queues[way]]) queueMicrotask(() => queues[way].shift()?.());
		},
		step() {
			const run = queues.down.shift();
			run?.();
			return run !== undefined;
		},
		mostUnanswered: () => unanswered.most,
	};
}
