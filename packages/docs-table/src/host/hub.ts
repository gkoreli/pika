/**
 * Connects live clients to a table: queries, old versions, open rows, pages, and places of anchors.
 *
 * What an edit causes on its own connection goes out before its `ack`. What it causes elsewhere is collected, and each query hears of it at
 * most every `APPLY_INTERVAL_MS`. Queries live in memory only: after hibernation, or when the engine was reset, their clients get
 * `table.lost` and subscribe again.
 */
import { type AnchorResolution, byteLength, type ClientMessage, DocumentError, encodeFrame, type Frame, FRAME_ROW_AWARENESS, FRAME_ROW_UPDATE, fromBase64, ROW_PAGES_PER_CONNECTION, toBase64 } from "@pika/documents";
import type { SharedEvent } from "@pika/documents/authority";
import { type HubConnection, proposalFrame, SharedHub } from "@pika/documents/hub";
import {
	ANY_FILE_FEATURE, addressOfPlace, APPLY_INTERVAL_MS, COPIES_FEATURE, EXPECTED_FEATURE, placeOfAddress, placeOfAnchor, queryLost, type RowId, TABLE_FEATURE, TABLE_ID, TABLE_LIMITS, type TableClientMessage, type TableServerMessage, type WireSubscription,
} from "@pika/documents/table";
import { type LiveQuery, type Touched, touchedNothing } from "../engine/index.ts";
import type { TableAuthority, TableEvent } from "./authority.ts";

/** Addresses one connection can ask about. */
const ASKED = 5_000;
/** Of `HubConnection.kept`, as JSON. The attachment of a WebSocket in a Durable Object has at most 16,384 bytes. */
const KEPT_BYTES = 8_000;
/** An empty Yjs state vector, and an empty update. */
const EMPTY = { vector: new Uint8Array([0]), missing: new Uint8Array([0, 0]) };

interface OpenPage {
	rowId: RowId;
	/** Absent when the client only sends updates. */
	clientId?: number;
	/** An update was refused: later ones may build on it. */
	refused?: true;
}
interface Live {
	queries: Map<string, LiveQuery>;
	/** Queries on old versions, which never change. */
	versions: Map<string, { versionId: string; query: LiveQuery }>;
	openRows: RowId[];
	pages: Map<number, OpenPage>;
	/** Places the client asked for. */
	asked: Set<string>;
	/** Changes of others that the client does not know yet, besides those its queries hold. */
	news: Touched | undefined;
}
/** `HubConnection.kept`: short names, because the host has little room. */
interface Kept {
	/** Ids of queries. */
	q?: string[];
	/** Open rows. */
	r?: RowId[];
	/** Pages: number, row, awareness id. */
	p?: [number, RowId, number?][];
}

const merged = (a: Touched | undefined, b: Touched): Touched =>
	a ? { ...a, rows: new Set([...a.rows, ...b.rows]), order: new Set([...a.order, ...b.order]), schema: a.schema || b.schema, marks: a.marks || b.marks } : b;

export class TableHub extends SharedHub<TableAuthority> {
	protected override readonly features = [TABLE_FEATURE, ANY_FILE_FEATURE, EXPECTED_FEATURE, COPIES_FEATURE];
	readonly #live = new WeakMap<HubConnection, Live>();
	/** Places somebody follows, with the last answer. */
	#places = new Map<string, { text: string; answer: AnchorResolution }>();
	/** Places of open threads and pending changes, which everybody follows. */
	#watched: Set<string> | undefined;
	/** Of all connections, since the places were looked at. */
	#moved: Touched | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#toldAt = Number.NEGATIVE_INFINITY;

	// ------------------------------------------------------------------ connections

	#of(connection: HubConnection): Live {
		let live = this.#live.get(connection);
		if (live) return live;
		live = { queries: new Map(), versions: new Map(), openRows: [], pages: new Map(), asked: new Set(), news: undefined };
		this.#live.set(connection, live);
		// This hub was built anew under an open connection.
		const { q = [], r = [], p = [] } = (connection.kept ?? {}) as Kept;
		live.openRows = r;
		// What waited for this client was forgotten too. Queries begin anew, open rows do not.
		if (r.length > 0) live.news = { ...touchedNothing(0), schema: true };
		for (const [number, rowId, clientId] of p) live.pages.set(number, { rowId, ...(clientId !== undefined && { clientId }) });
		for (const id of q) this.tell(connection, { t: "table.lost", q: id });
		if (q.length > 0) this.#keep(connection, live);
		return live;
	}
	#keep(connection: HubConnection, live: Live): void {
		const q = [...live.queries.keys(), ...live.versions.keys()];
		const p = [...live.pages].map(([number, { rowId, clientId }]): [number, RowId, number?] => (clientId === undefined ? [number, rowId] : [number, rowId, clientId]));
		const kept: Kept = { ...(q.length > 0 && { q }), ...(live.openRows.length > 0 && { r: live.openRows }), ...(p.length > 0 && { p }) };
		if (q.length > 0 && byteLength(JSON.stringify(kept)) > KEPT_BYTES) {
			// Only the ids of queries can be that long. Nobody could tell this client later that its queries are gone, so it hears it now.
			for (const id of q) {
				this.#unsubscribe(live, id);
				this.tell(connection, { t: "table.lost", q: id });
			}
			return this.#keep(connection, live);
		}
		connection.kept = kept as never;
	}
	protected override content(): { vector: Uint8Array; missing: Uint8Array } {
		return EMPTY;
	}
	/** Clients keep the anchors of comments in their document. Here they are with the threads. */
	protected override applyUpdate(): void {}
	protected override welcome(connection: HubConnection): void {
		for (const query of this.#live.get(connection)?.queries.values() ?? []) query.close();
		connection.kept = undefined;
		this.#live.delete(connection);
		this.#of(connection);
		this.tell(connection, this.authority().reads.schemaMessage());
		const watched = this.#watch();
		this.#look([...watched].filter((address) => !this.#places.has(address)));
		this.#tellPlaces([connection], [...watched]);
	}
	override left(connection: HubConnection): void {
		const live = this.#live.get(connection);
		if (live) {
			for (const query of live.queries.values()) query.close();
			for (const number of [...live.pages.keys()]) this.#closePage(connection, live, number);
			this.#live.delete(connection);
		}
		super.left(connection);
	}

	// ------------------------------------------------------------------ from the authority

	/** Give this to the authority as `emit`. */
	publish(event: SharedEvent | TableEvent): void {
		switch (event.type) {
			case "proposal": {
				const frame = proposalFrame(event.id, event.entry);
				for (const c of this.others(undefined)) c.send(frame);
				return;
			}
			case "table": {
				const { touched, source } = event;
				for (const c of this.others(source)) {
					const live = this.#of(c);
					live.news = merged(live.news, touched);
				}
				this.#moved = merged(this.#moved, touched);
				return this.#later();
			}
			case "page": {
				const { rowId, bytes, changeId, source } = event;
				this.#toViewers(rowId, source, (page) => encodeFrame({ kind: FRAME_ROW_UPDATE, n: 0, page, payload: bytes, ...(changeId && { changeId }) }));
				return;
			}
			case "table.reset":
				for (const c of this.others(undefined)) {
					const live = this.#of(c);
					for (const q of live.queries.keys()) this.tell(c, { t: "table.lost", q });
					live.queries.clear();
					this.#keep(c, live);
				}
				return;
			case "table.versions_gone":
				for (const c of this.others(undefined)) {
					const live = this.#of(c);
					for (const [q, { versionId }] of live.versions) {
						if (!event.ids.includes(versionId)) continue;
						live.versions.delete(q);
						this.tell(c, { t: "table.lost", q });
					}
					this.#keep(c, live);
				}
				return;
			default:
				if (event.type === "thread" || event.type === "change") {
					this.#watched = undefined;
					this.#later();
				}
				return this.publishShared(event);
		}
	}

	#later(): void {
		this.#timer ??= setTimeout(() => {
			this.#timer = undefined;
			this.#toldAt = this.now();
			this.#tellNews();
		}, Math.min(APPLY_INTERVAL_MS, Math.max(0, this.#toldAt + APPLY_INTERVAL_MS - this.now())));
	}
	/** Everything that waits, to everybody. */
	#tellNews(): void {
		for (const c of this.others(undefined)) this.#tellNewsOf(c, this.#of(c));
		const moved = this.#moved;
		this.#moved = undefined;
		const followed = this.#followed();
		const known = (address: string) => this.#places.has(address);
		// A row that came or went moves the places behind it.
		const stale = moved && (moved.schema || moved.order.size > 0) ? [...followed] : [...(moved ? this.#touchedPlaces(followed, moved) : []), ...[...followed].filter((address) => !known(address))];
		this.#tellPlaces(this.others(undefined), this.#look(stale));
		for (const address of this.#places.keys()) if (!followed.has(address)) this.#places.delete(address);
		if (this.authority().maintain()) this.#later();
	}
	#tellNewsOf(connection: HubConnection, live: Live): void {
		const { news } = live;
		if (!news) return;
		live.news = undefined;
		const { reads } = this.authority();
		this.#send(connection, live, [
			...(news.schema ? [reads.schemaMessage()] : []),
			...[...live.queries.values()].flatMap((query) => query.others()),
			...reads.rowMessages(live.openRows, news),
		]);
	}
	/** Sends messages to the connection. A query that ended itself is gone here too. */
	#send(connection: HubConnection, live: Live, messages: readonly TableServerMessage[]): void {
		for (const message of messages) {
			this.tell(connection, message);
			if (message.t === "table.lost" && live.queries.delete(message.q)) this.#keep(connection, live);
		}
	}

	// ------------------------------------------------------------------ places of anchors

	#watch(): Set<string> {
		if (this.#watched) return this.#watched;
		const authority = this.authority();
		const anchors = [
			...authority.threads().filter((thread) => thread.status === "open").map((thread) => thread.anchor),
			...authority.changes().filter((change) => change.status === "pending").flatMap((change) => change.anchors),
		];
		this.#watched = new Set(anchors.flatMap((anchor) => {
			const place = placeOfAnchor(anchor);
			return place ? [addressOfPlace(place)] : [];
		}));
		return this.#watched;
	}
	#followed(): Set<string> {
		const all = new Set(this.#watch());
		for (const c of this.others(undefined)) for (const address of this.#of(c).asked) all.add(address);
		return all;
	}
	/** Those in rows the change touched. */
	#touchedPlaces(addresses: ReadonlySet<string>, touched: Touched): string[] {
		const byRow = new Map<RowId, string[]>();
		for (const address of addresses) {
			const place = placeOfAddress(address);
			if (place && place.kind !== "column") byRow.set(place.rowId, [...(byRow.get(place.rowId) ?? []), address]);
		}
		if (byRow.size === 0) return [];
		return this.authority().reads.rowMessages([...byRow.keys()], { ...touched, schema: false }).flatMap(({ rowId }) => byRow.get(rowId)!);
	}
	/** Asks the engine, and returns the addresses whose answer is another one now. */
	#look(addresses: readonly string[]): string[] {
		if (addresses.length === 0) return [];
		return Object.entries(this.authority().reads.resolve(addresses)).flatMap(([address, answer]) => {
			const text = JSON.stringify(answer);
			if (this.#places.get(address)?.text === text) return [];
			this.#places.set(address, { text, answer });
			return [address];
		});
	}
	#tellPlaces(connections: readonly HubConnection[], addresses: readonly string[]): void {
		if (addresses.length === 0) return;
		const watched = this.#watch();
		for (const c of connections) {
			const { asked } = this.#of(c);
			const places = addresses.filter((address) => watched.has(address) || asked.has(address)).map((address) => [address, this.#places.get(address)!.answer]);
			if (places.length > 0) this.tell(c, { t: "table.anchors", places: Object.fromEntries(places) as Record<string, AnchorResolution> });
		}
	}

	// ------------------------------------------------------------------ messages

	protected override receiveMessage(connection: HubConnection, message: ClientMessage): void {
		const live = this.#of(connection);
		if (message.t === "row.open") {
			try {
				this.#openPage(connection, live, message);
			} catch (error) {
				this.answer(connection, message.n, () => {
					throw error;
				});
			}
		} else if (message.t === "row.close") {
			this.#closePage(connection, live, message.page);
			this.#keep(connection, live);
		} else if (message.t.startsWith("table.")) this.#receiveTable(connection, live, message as TableClientMessage);
	}

	#receiveTable(connection: HubConnection, live: Live, message: TableClientMessage): void {
		const authority = this.authority();
		// The columns of an answer must be known, and the state it names must be true for everything the client shows.
		this.#tellNewsOf(connection, live);
		switch (message.t) {
			case "table.subscribe":
			case "table.version_subscribe":
				try {
					this.#subscribe(connection, live, message);
				} catch (error) {
					// The query in its place before is not what the client wants any more.
					this.#unsubscribe(live, message.q);
					this.answer(connection, message.n, () => {
						throw error;
					});
				}
				return this.#keep(connection, live);
			case "table.unsubscribe":
				this.#unsubscribe(live, message.q);
				return this.#keep(connection, live);
			case "table.version_schema":
				return this.answer(connection, message.n, () => authority.reads.openVersion(message.versionId).schema);
			case "table.version_page":
				return this.answer(connection, message.n, () => {
					const state = authority.pageOfVersion(message.versionId, message.rowId);
					return state === undefined ? null : toBase64(state);
				});
			case "table.edit":
			case "table.reverse":
				return this.answer(connection, message.n, () => {
					const by = { changeId: message.changeId, client: { queries: live.queries, openRows: live.openRows }, source: connection };
					const { result, messages, touched } = message.t === "table.edit" ? authority.edit({ ...by, ops: message.ops }) : authority.reverse({ ...by, target: message.target });
					this.#send(connection, live, messages);
					// The excerpts of the client must not fall back to the old value when the edit is confirmed.
					if (touched) this.#tellPlaces(this.others(undefined), this.#look(this.#touchedPlaces(this.#followed(), touched)));
					return result;
				});
			case "table.read":
				return this.answer(connection, message.n, () => {
					const query = this.#query(live, message.range.queryId);
					if (!query) throw queryLost();
					return query.readRange(message.range);
				});
			case "table.preview":
				return this.answer(connection, message.n, () => authority.reads.previewColumnChange(message.columnId, message.next));
			case "table.inspect_export":
				return this.answer(connection, message.n, () => authority.reads.inspectExport({ ...(message.query && { query: message.query }) }));
			case "table.open_rows": {
				if (message.rowIds.length > TABLE_LIMITS.openRows) throw new DocumentError("invalid_request", `At most ${TABLE_LIMITS.openRows} rows can be open`);
				if (message.rowIds.some((rowId) => typeof rowId !== "string" || !TABLE_ID.test(rowId))) throw new DocumentError("invalid_request", "Malformed id");
				const fresh = message.rowIds.filter((rowId) => !live.openRows.includes(rowId));
				live.openRows = [...message.rowIds];
				this.#keep(connection, live);
				return this.#send(connection, live, authority.reads.rowMessages(fresh));
			}
			case "table.anchors": {
				const fresh = message.addresses.filter((address) => !live.asked.has(address));
				if (live.asked.size + fresh.length > ASKED) throw new DocumentError("invalid_request", `At most ${ASKED} places can be followed`);
				for (const address of fresh) live.asked.add(address);
				this.#look(message.addresses.filter((address) => !this.#places.has(address)));
				return this.#tellPlaces([connection], message.addresses);
			}
		}
		const query = this.#query(live, message.q);
		if (!query) {
			if (message.t === "table.index") return this.answer(connection, message.n, () => {
				this.tell(connection, { t: "table.lost", q: message.q });
				throw queryLost();
			});
			return this.tell(connection, { t: "table.lost", q: message.q });
		}
		switch (message.t) {
			case "table.window":
				return this.#send(connection, live, query.setWindows(message.revision, message.windows));
			case "table.apply":
				return this.#send(connection, live, query.apply(message));
			case "table.hold":
				return this.#send(connection, live, query.hold(message.held));
			case "table.pin":
				return this.#send(connection, live, query.pin(message.rowId));
			case "table.index":
				return this.answer(connection, message.n, () => query.indexOf(message.revision, message.rowId));
		}
	}
	#query(live: Live, q: string): LiveQuery | undefined {
		return live.queries.get(q) ?? live.versions.get(q)?.query;
	}
	#unsubscribe(live: Live, q: string): void {
		live.queries.get(q)?.close();
		live.queries.delete(q);
		live.versions.delete(q);
	}
	#subscribe(connection: HubConnection, live: Live, message: { t: string; versionId?: string } & WireSubscription): void {
		const { q, versionId, query, windows, from, keep, pin, held } = message;
		const request = { query, windows, ...(from !== undefined && { from }), ...(keep && { keep }), ...(pin !== undefined && { pin }), ...(held !== undefined && { held }) };
		const { reads } = this.authority();
		const known = live.queries.get(q);
		if (known && versionId === undefined) return this.#send(connection, live, [known.open(request)]);
		this.#unsubscribe(live, q);
		const count = ({ queries, versions }: Live) => queries.size + versions.size;
		if (count(live) >= TABLE_LIMITS.queriesPerConnection) {
			throw new DocumentError("too_large", `At most ${TABLE_LIMITS.queriesPerConnection} queries can be open`, { limit: TABLE_LIMITS.queriesPerConnection });
		}
		if (this.others(undefined).reduce((sum, c) => sum + count(this.#of(c)), 0) >= TABLE_LIMITS.queriesPerDocument) {
			throw new DocumentError("too_large", `At most ${TABLE_LIMITS.queriesPerDocument} queries can be open on a table`, { limit: TABLE_LIMITS.queriesPerDocument });
		}
		const opened = versionId === undefined ? reads.openQuery(q, request) : reads.openVersion(versionId).openQuery(q, request);
		if (versionId === undefined) {
			live.queries.set(q, opened.query);
			return this.#send(connection, live, [opened.message]);
		}
		live.versions.set(q, { versionId, query: opened.query });
		this.tell(connection, opened.message);
	}

	// ------------------------------------------------------------------ pages of rows

	#toViewers(rowId: RowId, source: unknown, frame: (page: number) => Uint8Array): void {
		for (const c of this.others(source)) {
			for (const [number, page] of this.#of(c).pages) if (page.rowId === rowId && page.clientId !== undefined) c.send(frame(number));
		}
	}
	#openPage(connection: HubConnection, live: Live, { page: number, rowId, clientId, vector }: Extract<ClientMessage, { t: "row.open" }>): void {
		if (!Number.isSafeInteger(number) || live.pages.has(number)) throw new DocumentError("invalid_request", "The number of the page is in use");
		if (live.pages.size >= ROW_PAGES_PER_CONNECTION) throw new DocumentError("too_large", `At most ${ROW_PAGES_PER_CONNECTION} pages can be open`, { limit: ROW_PAGES_PER_CONNECTION });
		const missing = this.authority().pageContent(rowId, vector === undefined ? undefined : fromBase64(vector));
		live.pages.set(number, { rowId, ...(clientId !== undefined && vector !== undefined && { clientId }) });
		this.#keep(connection, live);
		this.tell(connection, { t: "row.opened", page: number });
		if (vector !== undefined) connection.send(encodeFrame({ kind: FRAME_ROW_UPDATE, n: 0, page: number, payload: missing }));
	}
	#closePage(connection: HubConnection, live: Live, number: number): void {
		const page = live.pages.get(number);
		live.pages.delete(number);
		if (page?.clientId === undefined) return;
		for (const c of this.others(connection)) {
			for (const [other, { rowId, clientId }] of this.#of(c).pages) if (rowId === page.rowId && clientId !== undefined) this.tell(c, { t: "row.gone", page: other, clientId: page.clientId });
		}
	}
	protected override receiveFrame(connection: HubConnection, frame: Frame): void {
		const page = this.#of(connection).pages.get(frame.page ?? 0);
		if (frame.kind === FRAME_ROW_UPDATE) {
			const payload = frame.payload.slice();
			return this.answer(connection, frame.n, () => {
				if (!page) throw new DocumentError("not_found", "The page is not open");
				if (page.refused) throw new DocumentError("invalid_operation", "An earlier edit of this page was refused");
				try {
					this.authority().applyPageUpdate(page.rowId, payload, connection);
				} catch (error) {
					page.refused = true;
					throw error;
				}
			});
		}
		if (frame.kind === FRAME_ROW_AWARENESS && page) {
			const payload = frame.payload.slice();
			this.#toViewers(page.rowId, connection, (number) => encodeFrame({ kind: FRAME_ROW_AWARENESS, n: 0, page: number, payload }));
		}
	}

	/** The host lets go of the document. */
	close(): void {
		if (this.#timer !== undefined) clearTimeout(this.#timer);
		this.#timer = undefined;
	}
}
