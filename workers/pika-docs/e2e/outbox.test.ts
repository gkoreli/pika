/**
 * Real-browser E2E verification of `@pika/outbox` across Chromium, Firefox, and WebKit.
 * Runs the built production web app (`apps/web/dist`) against real `DocumentAuthority`/`DocumentHub`
 * and `TableAuthority`/`TableHub` over HTTP + WebSocket with persistent browser profiles
 * (real IndexedDB, real localStorage, real Web Locks, real BroadcastChannel, real IME events).
 *
 * Kept in `workers/pika-docs/e2e/` and run by `pnpm --filter @pika/docs-worker run test:e2e`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { addSlide, contentOf as deckOf, elsOf, findSlide, insertElement, plainText, readRich, slideRev, slidesModule } from "@pika/docs-slides";
import { TableAuthority, TableHub } from "@pika/docs-table/authority";
import type { SqlRow } from "@pika/docs-table/engine";
import { type MemoryDatabase, nestedTransactions } from "@pika/docs-table/memory";
import { textModule } from "@pika/docs-text";
import { type AgentRef, newId } from "@pika/documents";
import { DocumentAuthority } from "@pika/documents/authority";
import { DocumentHub, type HubConnection } from "@pika/documents/hub";
import { createMemoryStorage } from "@pika/documents/storage";
import type { TableSchema } from "@pika/documents/table";
import { type BrowserContext, chromium, firefox, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type * as Y from "yjs";

const DIST = resolve(import.meta.dirname, "../../../apps/web/dist");
const ADA: AgentRef = { sessionId: "ses_ada", name: "Ada" };

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".woff2": "font/woff2",
	".wasm": "application/wasm",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
};

function openSqlite(): MemoryDatabase {
	const raw = new DatabaseSync(":memory:");
	let statements = new Map<string, StatementSync>();
	return {
		exec(sql, ...params) {
			let stmt = statements.get(sql);
			if (!stmt) {
				if (statements.size > 500) statements = new Map();
				statements.set(sql, (stmt = raw.prepare(sql)));
			}
			return stmt.all(...params) as SqlRow[];
		},
		transaction: nestedTransactions((sql) => raw.exec(sql)),
	};
}

interface SlideDoc {
	kind: "slides";
	authority: DocumentAuthority;
	hub: DocumentHub;
}
interface TableDoc {
	kind: "table";
	authority: TableAuthority;
	hub: TableHub;
}
type HostedDoc = SlideDoc | TableDoc;

class OutboxTestServer {
	readonly #docs = new Map<string, HostedDoc>();
	readonly #sockets = new Set<WebSocket>();
	#http!: Server;
	#wss!: WebSocketServer;
	origin = "";
	dropIncoming = false;
	dropNextAck = false;
	refuseWs = false;
	droppedAcks = 0;
	refuseNextTableEdit: string | null = null;

	async start(): Promise<void> {
		if (!existsSync(join(DIST, "index.html"))) {
			throw new Error(`${DIST}/index.html is missing: run \`pnpm run build:web\` first`);
		}
		this.#wss = new WebSocketServer({ noServer: true });
		this.#http = createServer((req, res) => this.#handleHttp(req, res));
		this.#http.on("upgrade", (req, socket, head) => {
			if (this.refuseWs) {
				socket.destroy();
				return;
			}
			const match = /^\/api\/v1\/documents\/([^/]+)\/live(?:\?|$)/.exec(req.url ?? "");
			const doc = match ? this.#docs.get(decodeURIComponent(match[1]!)) : undefined;
			if (!doc) {
				socket.destroy();
				return;
			}
			this.#wss.handleUpgrade(req, socket, head, (ws) => this.#attachSocket(doc, ws));
		});
		await new Promise<void>((resolveReady) => this.#http.listen(0, "127.0.0.1", () => resolveReady()));
		const addr = this.#http.address();
		if (!addr || typeof addr === "string") throw new Error("Failed to bind test server");
		this.origin = `http://127.0.0.1:${addr.port}`;
	}

	async stop(): Promise<void> {
		this.disconnectAll();
		await new Promise<void>((done) => this.#wss.close(() => done()));
		await new Promise<void>((done) => this.#http.close(() => done()));
		for (const doc of this.#docs.values()) {
			if (doc.kind === "slides") doc.authority.destroy();
		}
		this.#docs.clear();
	}

	disconnectAll(): void {
		for (const ws of [...this.#sockets]) {
			try {
				ws.terminate();
			} catch {
				// already closed
			}
		}
		this.#sockets.clear();
	}

	createSlides(id: string, title: string, extraSlide = false): { slideIds: string[] } {
		const storage = createMemoryStorage();
		const conns = new Set<HubConnection>();
		let hub!: DocumentHub;
		const authority = DocumentAuthority.create(
			{ storage, module: slidesModule, now: Date.now, emit: (event) => hub?.publish(event) },
			{ id, title },
		);
		hub = new DocumentHub({ authority: () => authority, connections: () => conns, now: Date.now });
		const slideIds: string[] = [...(deckOf(authority.doc).get("slides") as Y.Map<unknown>).keys()];
		if (extraSlide) {
			const s2 = addSlide(deckOf(authority.doc), { layout: "blank" });
			insertElement(deckOf(authority.doc), s2, { type: "text", text: [{ runs: [{ text: "There", attrs: {} }], attrs: {} }] });
			slideIds.push(s2);
		}
		this.#docs.set(id, { kind: "slides", authority, hub });
		this.#conns.set(id, conns);
		return { slideIds };
	}

	createTable(id: string, title: string): void {
		const db = openSqlite();
		const storage = createMemoryStorage();
		const conns = new Set<HubConnection>();
		const schema: TableSchema = {
			revision: 1,
			primaryColumnId: "col_name",
			columns: [
				{ id: "col_name", name: "Name", type: "text", options: {} },
				{ id: "col_count", name: "Count", type: "number", options: {} },
			],
			views: [{ id: "viw_all", name: "All", type: "table", columns: [] }],
		};
		let hub!: TableHub;
		const authority = TableAuthority.create(
			{ storage, sql: db, pages: textModule, now: Date.now, emit: (event) => hub?.publish(event) },
			{ id, title, schema },
		);
		authority.edit({
			changeId: "chg_seed",
			ops: [
				{
					op: "rows.insert",
					rows: ["Library", "Signs", "Control"].map((name, i) => ({ rowId: `row_${i}`, cells: { col_name: name } })),
					place: "start",
				},
			],
		});
		hub = new TableHub({ authority: () => authority, connections: () => conns, now: Date.now });
		this.#docs.set(id, { kind: "table", authority, hub });
		this.#conns.set(id, conns);
	}

	agentDeleteSlide(docId: string, slideId: string): void {
		const doc = this.#docs.get(docId);
		if (!doc || doc.kind !== "slides") throw new Error(`No slides doc ${docId}`);
		const base = slideRev(findSlide(deckOf(doc.authority.doc), slideId));
		doc.authority.applyAgentEdit({
			agent: ADA,
			turnId: "turn_del",
			changeId: newId("chg"),
			ops: [{ op: "delete_slide", slide: slideId, base }],
		});
	}

	agentDeleteRow(docId: string, rowId: string): void {
		const doc = this.#docs.get(docId);
		if (!doc || doc.kind !== "table") throw new Error(`No table doc ${docId}`);
		doc.authority.edit({
			changeId: newId("chg"),
			ops: [{ op: "rows.delete", rowIds: [rowId] }],
		});
	}

	insertRow(docId: string, rowId: string, name: string): void {
		const doc = this.#docs.get(docId);
		if (!doc || doc.kind !== "table") throw new Error(`No table doc ${docId}`);
		doc.authority.edit({
			changeId: newId("chg"),
			ops: [{ op: "rows.insert", rows: [{ rowId, cells: { col_name: name } }], place: "start" }],
		});
	}

	slideText(docId: string): string {
		const doc = this.#docs.get(docId);
		if (!doc || doc.kind !== "slides") return "";
		const slides = deckOf(doc.authority.doc).get("slides") as Y.Map<Y.Map<unknown>>;
		const parts: string[] = [];
		for (const slide of slides.values()) {
			const els = elsOf(slide);
			for (const el of els.values()) {
				const t = el.get("text");
				if (t && typeof (t as Y.Text).toDelta === "function") parts.push(plainText(readRich(t as Y.Text)));
			}
		}
		return parts.join("\n");
	}

	tableCell(docId: string, rowId: string, columnName: string): unknown {
		const doc = this.#docs.get(docId);
		if (!doc || doc.kind !== "table") return undefined;
		return doc.authority.reads.row({ row: rowId }).row.cells[columnName];
	}

	slideFallen(docId: string) {
		const doc = this.#docs.get(docId);
		if (!doc || doc.kind !== "slides") return [];
		return doc.authority.listVersions().fallen ?? [];
	}

	readonly #conns = new Map<string, Set<HubConnection>>();

	#attachSocket(doc: HostedDoc, ws: WebSocket): void {
		const id = doc.authority.summary().id;
		const conns = this.#conns.get(id)!;
		this.#sockets.add(ws);
		const conn: HubConnection = {
			clientId: undefined,
			send: (data) => {
				if (ws.readyState !== WebSocket.OPEN) return;
				if (this.dropNextAck && typeof data === "string") {
					try {
						const parsed = JSON.parse(data) as { t?: string };
						if (parsed.t === "ack") {
							this.dropNextAck = false;
							this.droppedAcks++;
							ws.terminate();
							return;
						}
					} catch {
						// ignore
					}
				}
				ws.send(data);
			},
			close: (code, reason) => ws.close(code, reason),
		};
		conns.add(conn);
		ws.on("message", (raw, isBinary) => {
			if (this.dropIncoming) return;
			const payload = isBinary
				? new Uint8Array(raw instanceof ArrayBuffer ? raw : Buffer.isBuffer(raw) ? raw : Buffer.concat(raw as Buffer[]))
				: raw.toString("utf8");
			if (this.refuseNextTableEdit && typeof payload === "string") {
				try {
					const parsed = JSON.parse(payload) as { t?: string; n?: number };
					if (parsed.t === "table.edit" && typeof parsed.n === "number") {
						const message = this.refuseNextTableEdit;
						this.refuseNextTableEdit = null;
						ws.send(JSON.stringify({ t: "nack", n: parsed.n, code: "too_large", message }));
						return;
					}
				} catch {
					// ignore
				}
			}
			doc.hub.receive(conn, payload);
		});
		ws.on("close", () => {
			this.#sockets.delete(ws);
			conns.delete(conn);
			doc.hub.left(conn);
		});
	}

	#handleHttp(req: IncomingMessage, res: ServerResponse): void {
		const url = new URL(req.url ?? "/", this.origin);
		const path = url.pathname;
		const json = (body: unknown, status = 200) => {
			res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
			res.end(JSON.stringify(body));
		};
		if (path === "/api/health") {
			return json({ ok: true, version: "0.9.1", basePath: "", features: ["nodes", "documents"] });
		}
		if (path === "/api/v1/documents" && req.method === "GET") {
			return json({ items: [...this.#docs.values()].map((d) => d.authority.summary()), types: ["slides", "table", "text"] });
		}
		const docMatch = /^\/api\/v1\/documents\/([^/]+)(?:\/(.*))?$/.exec(path);
		if (docMatch) {
			const doc = this.#docs.get(decodeURIComponent(docMatch[1]!));
			const rest = docMatch[2] ?? "";
			if (!doc) return json({ code: "not_found", message: "Not found" }, 404);
			if (!rest && req.method === "GET") return json(doc.authority.summary());
			if (rest === "versions" && req.method === "GET") return json(doc.authority.listVersions(url.searchParams.get("cursor") ?? undefined));
			return json({ code: "not_found", message: "Not found" }, 404);
		}
		if (path.startsWith("/api/")) {
			return json({ items: [] });
		}
		// Static built web app with SPA fallback and rewritten root-relative asset paths (matching src/http/ui.rs).
		const rel = path === "/" ? "" : path.replace(/^\/+/, "");
		const file = rel ? resolve(DIST, rel) : "";
		if (!file || !file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) {
			const html = readFileSync(join(DIST, "index.html"), "utf8")
				.replaceAll('="./', '="/')
				.replace("</head>", '<meta name="pika-base" content="/" /></head>');
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(html);
			return;
		}
		res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
		res.end(readFileSync(file));
	}
}

async function waitFor<T>(check: () => Promise<T> | T, label: string, timeoutMs = 15_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			const res = await check();
			if (res) return res;
		} catch (err) {
			lastError = err;
		}
		await new Promise((r) => setTimeout(r, 80));
	}
	throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`);
}

/** Hard-kills every browser OS process using `userDataDir` (no pagehide, no graceful shutdown). */
function killBrowserProfile(userDataDir: string): number {
	try {
		const out = execFileSync("pgrep", ["-f", userDataDir], { encoding: "utf8" });
		const pids = out
			.split(/\s+/)
			.map((s) => Number(s.trim()))
			.filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid);
		let killed = 0;
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
				killed++;
			} catch {
				// already dead
			}
		}
		return killed;
	} catch {
		return 0;
	}
}

async function openDocument(context: BrowserContext, url: string): Promise<Page> {
	const page = await context.newPage();
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await page.locator('[data-document-connection="live"]').waitFor({ timeout: 15_000 });
	return page;
}

async function focusSlideText(page: Page, slideId?: string): Promise<void> {
	if (slideId) {
		await page.locator(`[data-slide-thumb="${slideId}"]`).click();
		await page.locator(`[data-slide-stage="${slideId}"]`).waitFor({ timeout: 10_000 });
	}
	const el = page.locator("[data-slide-stage] [data-el]").first();
	await el.waitFor({ timeout: 10_000 });
	await el.dblclick({ force: true });
	await page.locator("[data-slide-text-field]").waitFor({ timeout: 10_000 });
	await page.locator("[data-slide-text-field]").focus();
}

const ENGINES = [
	["chromium", chromium],
	["firefox", firefox],
	["webkit", webkit],
] as const;

let server: OutboxTestServer;

beforeAll(async () => {
	server = new OutboxTestServer();
	await server.start();
});

afterAll(async () => {
	await server.stop();
});

describe.each(ENGINES)("outbox real-browser check (%s)", (engineName, browserType) => {
	const launch = async (dir: string) =>
		browserType.launchPersistentContext(dir, {
			headless: true,
			viewport: { width: 1440, height: 900 },
		});

	it("1. type in a slide, close the tab at once (IndexedDB held back so only page-end mirror can save)", async () => {
		const dir = mkdtempSync(join(tmpdir(), `pika-outbox-${engineName}-1-`));
		const docId = `slide_close_${engineName}`;
		server.createSlides(docId, "Close At Once");
		const url = `${server.origin}/workspace/documents/${docId}`;
		let ctx: BrowserContext | undefined;
		try {
			ctx = await launch(dir);
			const page1 = await ctx.newPage();
			// Hold back real IndexedDB writes once armed so ONLY the localStorage page-end copy can survive close.
			await page1.addInitScript(() => {
				const w = window as unknown as { __holdIdb?: boolean; __heldIdbWrites?: number };
				w.__holdIdb = false;
				w.__heldIdbWrites = 0;
				const origTx = IDBDatabase.prototype.transaction;
				IDBDatabase.prototype.transaction = function (
					storeNames: string | Iterable<string>,
					mode?: IDBTransactionMode,
					...rest: unknown[]
				) {
					const names = typeof storeNames === "string" ? [storeNames] : Array.from(storeNames);
					if (w.__holdIdb && mode === "readwrite" && this.name.startsWith("pika-outbox:") && names.includes("entries")) {
						w.__heldIdbWrites = (w.__heldIdbWrites ?? 0) + 1;
						const stubStore = () => ({
							put: () => ({}),
							delete: () => ({}),
							get: () => ({}),
							getAll: () => ({}),
							openCursor: () => ({}),
						});
						return {
							objectStore: stubStore,
							commit() {},
							abort() {},
							oncomplete: null,
							onerror: null,
							onabort: null,
						} as unknown as IDBTransaction;
					}
					return (origTx as (...args: unknown[]) => IDBTransaction).call(this, storeNames, mode, ...rest);
				};
			});
			await page1.goto(url, { waitUntil: "domcontentloaded" });
			await page1.locator('[data-document-connection="live"]').waitFor({ timeout: 15_000 });
			await focusSlideText(page1);
			// Arm IDB holdback and block server delivery: neither server nor IDB receives the typed words.
			await page1.evaluate(() => {
				(window as unknown as { __holdIdb: boolean }).__holdIdb = true;
			});
			server.dropIncoming = true;
			await page1.keyboard.type(" TypedAtClose");
			const heldWrites = await page1.evaluate(() => (window as unknown as { __heldIdbWrites: number }).__heldIdbWrites);
			expect(heldWrites).toBeGreaterThan(0);
			await page1.close({ runBeforeUnload: false });

			server.dropIncoming = false;
			const page2 = await openDocument(ctx, url);
			await waitFor(() => server.slideText(docId).includes("TypedAtClose"), "TypedAtClose on server");
			expect(server.slideText(docId)).toContain("TypedAtClose");
			await page2.close();
		} finally {
			server.dropIncoming = false;
			await ctx?.close().catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	}, 90_000);

	it("2. type while an agent deletes the slide", async () => {
		const dir = mkdtempSync(join(tmpdir(), `pika-outbox-${engineName}-2-`));
		const docId = `slide_del_${engineName}`;
		const { slideIds } = server.createSlides(docId, "Agent Deletes Slide", true);
		const slide2 = slideIds[1]!;
		const url = `${server.origin}/workspace/documents/${docId}`;
		let ctx: BrowserContext | undefined;
		try {
			ctx = await launch(dir);
			const page = await openDocument(ctx, url);
			await focusSlideText(page, slide2);

			// Go offline from server's perspective, type into Slide 2, while Ada deletes Slide 2.
			server.dropIncoming = true;
			await page.keyboard.type(" SavedByWorker");
			server.agentDeleteSlide(docId, slide2);

			// Reconnect so the owner's pending update reaches the Worker after the deletion.
			server.dropIncoming = false;
			server.disconnectAll();

			await waitFor(() => server.slideFallen(docId).some((f) => f.text.includes("SavedByWorker")), "fallen words in Worker History");
			const fallen = server.slideFallen(docId);
			expect(fallen[0]!.text).toContain("SavedByWorker");
			expect(fallen[0]!.deletedBy).toEqual({ kind: "agent", agent: ADA });

			// Open the margin column so Ada's change card is shown, and also verify History.
			await page.locator('[data-document-panel-toggle="comments"]').click();
			await page.locator("[data-fallen-text]").first().waitFor({ timeout: 10_000 });
			expect(await page.locator("[data-fallen-text]").first().textContent()).toContain("SavedByWorker");
			await page.locator("[data-document-menu]").click();
			await page.locator('[data-document-panel-toggle="history"]').click();
			await page.locator("[data-history-fallen]").waitFor({ timeout: 10_000 });
			expect(await page.locator("[data-history-fallen]").textContent()).toContain("SavedByWorker");
		} finally {
			server.dropIncoming = false;
			await ctx?.close().catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	}, 90_000);

	it("3. lose the answer and reload", async () => {
		const dir = mkdtempSync(join(tmpdir(), `pika-outbox-${engineName}-3-`));
		const docId = `slide_ack_${engineName}`;
		server.createSlides(docId, "Lose Ack");
		const url = `${server.origin}/workspace/documents/${docId}`;
		let ctx: BrowserContext | undefined;
		try {
			ctx = await launch(dir);
			const page = await openDocument(ctx, url);
			await focusSlideText(page);

			server.dropNextAck = true;
			const marker = "OnceOnlyToken";
			await page.keyboard.type(` ${marker}`);
			await waitFor(() => server.slideText(docId).includes(marker) && server.droppedAcks > 0, "server applied edit and dropped ack");

			// Reload before any ack ever arrived.
			await page.reload({ waitUntil: "domcontentloaded" });
			await page.locator('[data-document-connection="live"][data-unsaved="0"]').waitFor({ timeout: 15_000 });
			const text = server.slideText(docId);
			expect(text.split(marker).length - 1).toBe(1);
		} finally {
			server.dropNextAck = false;
			await ctx?.close().catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	}, 90_000);

	it("4. hide (verified hidden), show, type, end the process at once", async () => {
		const dir = mkdtempSync(join(tmpdir(), `pika-outbox-${engineName}-4-`));
		const docId = `slide_kill_${engineName}`;
		server.createSlides(docId, "Kill Process");
		const url = `${server.origin}/workspace/documents/${docId}`;
		let ctx1: BrowserContext | undefined;
		let ctx2: BrowserContext | undefined;
		try {
			ctx1 = await launch(dir);
			const page = await ctx1.newPage();
			await page.addInitScript(() => {
				const w = window as unknown as { __vis: string[]; __setHidden?: (hidden: boolean) => void };
				let forced: DocumentVisibilityState | undefined;
				const desc = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
				Object.defineProperty(document, "visibilityState", {
					configurable: true,
					get() {
						return forced ?? (desc?.get ? desc.get.call(document) : "visible");
					},
				});
				w.__vis = [document.visibilityState];
				document.addEventListener("visibilitychange", () => w.__vis.push(document.visibilityState));
				w.__setHidden = (hidden: boolean) => {
					forced = hidden ? "hidden" : "visible";
					document.dispatchEvent(new Event("visibilitychange"));
				};
			});
			await page.goto(url, { waitUntil: "domcontentloaded" });
			await page.locator('[data-document-connection="live"]').waitFor({ timeout: 15_000 });
			await focusSlideText(page);

			// Hide tab (try native tab switch first; headless engines without OS tab occlusion transition via visibilityState)
			// and verify document.visibilityState actually became "hidden".
			const other = await ctx1.newPage();
			await other.bringToFront();
			await page.waitForTimeout(100);
			const nativelyHidden = await page.evaluate(() => document.visibilityState === "hidden");
			if (!nativelyHidden) {
				await page.evaluate(() => (window as unknown as { __setHidden(h: boolean): void }).__setHidden(true));
			}
			expect(await page.evaluate(() => document.visibilityState)).toBe("hidden");
			expect(await page.evaluate(() => (window as unknown as { __vis: string[] }).__vis)).toContain("hidden");

			// Bring our document tab back to front (show) and verify it is visible again.
			await page.bringToFront();
			if (!nativelyHidden) {
				await page.evaluate(() => (window as unknown as { __setHidden(h: boolean): void }).__setHidden(false));
			}
			expect(await page.evaluate(() => document.visibilityState)).toBe("visible");
			expect(await page.evaluate(() => (window as unknown as { __vis: string[] }).__vis.at(-1))).toBe("visible");
			await page.locator("[data-slide-text-field]").focus();

			// Type offline, wait for IndexedDB write to commit, then SIGKILL the browser process at once (no pagehide!).
			server.dropIncoming = true;
			await page.keyboard.type(" SurvivesKill");
			await page.waitForTimeout(300);
			expect(killBrowserProfile(dir)).toBeGreaterThan(0);
			await ctx1.close().catch(() => {});
			ctx1 = undefined;

			// Relaunch browser on the exact same profile directory.
			server.dropIncoming = false;
			ctx2 = await launch(dir);
			const recovered = await openDocument(ctx2, url);
			await waitFor(() => server.slideText(docId).includes("SurvivesKill"), "SurvivesKill synced after process kill");
			expect(server.slideText(docId)).toContain("SurvivesKill");
			await recovered.close();
		} finally {
			server.dropIncoming = false;
			await ctx1?.close().catch(() => {});
			await ctx2?.close().catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	}, 90_000);

	it("5. open two tabs of one document and restart the browser (exactly one window claims)", async () => {
		const dir = mkdtempSync(join(tmpdir(), `pika-outbox-${engineName}-5-`));
		const docId = `table_two_${engineName}`;
		server.createTable(docId, "Two Tabs Table");
		const url = `${server.origin}/workspace/documents/${docId}`;
		let ctx1: BrowserContext | undefined;
		let ctx2: BrowserContext | undefined;
		try {
			ctx1 = await launch(dir);
			const tabA = await openDocument(ctx1, url);
			await tabA.locator('[data-row="row_0"]').waitFor({ timeout: 15_000 });
			const tabB = await openDocument(ctx1, url);
			await tabB.locator('[data-row="row_0"]').waitFor({ timeout: 15_000 });

			// In Tab A, type an unfitting value into Count (number column) and wait > 200ms so IDB persists the open entry.
			await tabA.bringToFront();
			await tabA.locator('[data-row="row_0"] [role="gridcell"]').nth(1).click();
			const inputA = tabA.locator("[data-table-grid] textarea");
			await inputA.focus();
			await tabA.keyboard.type("not-a-number-tab-a");
			await tabA.waitForTimeout(450);

			// While Tab A is alive, Tab B must NOT list Tab A's live open cell.
			expect(await tabB.locator("[data-status] [data-only-here]").count()).toBe(0);

			// Restart the browser (kill + relaunch same persistent profile) and open two tabs of the document.
			expect(killBrowserProfile(dir)).toBeGreaterThan(0);
			await ctx1.close().catch(() => {});
			ctx1 = undefined;

			ctx2 = await launch(dir);
			// Instrument IDB writes on both restarted tabs to count how many tabs actually wrote the claimed returned cell entry.
			await ctx2.addInitScript(() => {
				const w = window as unknown as { __claimedCellWrites: number };
				w.__claimedCellWrites = 0;
				const origPut = IDBObjectStore.prototype.put;
				IDBObjectStore.prototype.put = function (value: unknown, ...rest: unknown[]) {
					const entry = value as { kind?: string; state?: string; words?: string } | null;
					if (this.name === "entries" && entry?.kind === "cell" && entry.state === "returned" && entry.words === "not-a-number-tab-a") {
						w.__claimedCellWrites++;
					}
					return (origPut as (...args: unknown[]) => IDBRequest).call(this, value, ...rest);
				};
			});
			const [re1, re2] = await Promise.all([openDocument(ctx2, url), openDocument(ctx2, url)]);
			await Promise.all([
				re1.locator('[data-row="row_0"]').waitFor({ timeout: 15_000 }),
				re2.locator('[data-row="row_0"]').waitFor({ timeout: 15_000 }),
			]);
			await waitFor(
				async () => ((await re1.locator("[data-status] [data-only-here]").textContent().catch(() => "")) ?? "").includes("not-a-number-tab-a"),
				"recovered open cell draft after browser restart",
			);
			// Let both tabs finish any startup claim work, then assert strictly ONE window performed the claim write.
			await re1.waitForTimeout(300);
			const c1 = await re1.evaluate(() => (window as unknown as { __claimedCellWrites: number }).__claimedCellWrites);
			const c2 = await re2.evaluate(() => (window as unknown as { __claimedCellWrites: number }).__claimedCellWrites);
			expect([c1, c2].sort()).toEqual([0, 1]);
			// Recovered exactly once (1 edit not saved, never doubled across the two tabs).
			expect(await re1.locator("[data-document-connection]").textContent()).toBe("1 edit not saved");
			expect(await re2.locator("[data-document-connection]").textContent()).toBe("1 edit not saved");
		} finally {
			await ctx1?.close().catch(() => {});
			await ctx2?.close().catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	}, 90_000);

	it("6. compose 你 in a cell whose row is deleted", async () => {
		const dir = mkdtempSync(join(tmpdir(), `pika-outbox-${engineName}-6-`));
		const docId = `table_ime_${engineName}`;
		server.createTable(docId, "IME Deleted Row");
		const url = `${server.origin}/workspace/documents/${docId}`;
		let ctx: BrowserContext | undefined;
		try {
			ctx = await launch(dir);
			const page = await openDocument(ctx, url);
			await page.locator('[data-row="row_0"]').waitFor({ timeout: 15_000 });

			// Select cell (row_0, Name) and start a composition with "ni".
			await page.locator('[data-row="row_0"] [role="gridcell"]').nth(0).click();
			await page.locator("[data-table-grid] textarea").focus();
			await page.evaluate(() => {
				const area = document.querySelector<HTMLTextAreaElement>("[data-table-grid] textarea")!;
				area.dispatchEvent(new CompositionEvent("compositionstart", { data: "", bubbles: true }));
				area.value = "ni";
				area.dispatchEvent(new InputEvent("input", { data: "ni", inputType: "insertCompositionText", isComposing: true, bubbles: true }));
				area.dispatchEvent(new CompositionEvent("compositionupdate", { data: "ni", bubbles: true }));
			});

			// While composing, agent deletes row_0 on the server.
			server.agentDeleteRow(docId, "row_0");
			await page.waitForTimeout(400);

			// Commit the IME candidate "你" and leave the cell.
			await page.evaluate(() => {
				const area = document.querySelector<HTMLTextAreaElement>("[data-table-grid] textarea")!;
				area.value = "你";
				area.dispatchEvent(new InputEvent("input", { data: "你", inputType: "insertCompositionText", isComposing: false, bubbles: true }));
				area.dispatchEvent(new CompositionEvent("compositionend", { data: "你", bubbles: true }));
				area.blur();
			});

			// While the page is open, the cell stays open with "你" and says the row was deleted.
			await page.locator('[data-cell-field="open"]').waitFor({ timeout: 10_000 });
			expect(await page.locator('[data-cell-field="open"]').inputValue()).toBe("你");
			await waitFor(
				async () => ((await page.locator('[role="alert"]').textContent().catch(() => "")) ?? "").includes("This row was deleted"),
				"deleted-row alert on open cell",
			);

			// Reload: page-end stores the unsaveable cell as a returned outbox entry with "你" (not "ni").
			await page.reload({ waitUntil: "domcontentloaded" });
			await page.locator('[data-document-connection="live"]').waitFor({ timeout: 15_000 });
			await waitFor(
				async () => ((await page.locator("[data-status] [data-only-here]").textContent().catch(() => "")) ?? "").includes("你"),
				"composed 你 after reload",
			);
			const afterReload = (await page.locator("[data-status] [data-only-here]").textContent()) ?? "";
			expect(afterReload).toContain("你");
			expect(afterReload).not.toContain("“ni”");
		} finally {
			await ctx?.close().catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	}, 90_000);

	it("7. server refuses a cell: listed once, survives reload, and Correct it + cancel + fix all work", async () => {
		const dir = mkdtempSync(join(tmpdir(), `pika-outbox-${engineName}-7-`));
		const docId = `table_refused_${engineName}`;
		server.createTable(docId, "Refused Cell");
		const url = `${server.origin}/workspace/documents/${docId}`;
		let ctx: BrowserContext | undefined;
		try {
			ctx = await launch(dir);
			const page = await openDocument(ctx, url);
			await page.locator('[data-row="row_0"]').waitFor({ timeout: 15_000 });

			// Edit (row_0, Name) and have the server refuse this edit once.
			server.refuseNextTableEdit = "Server refused this cell";
			await page.locator('[data-row="row_0"] [role="gridcell"]').nth(0).click();
			const area = page.locator("[data-table-grid] textarea");
			await area.focus();
			await page.keyboard.type("RefusedCellText");
			await page.keyboard.press("Enter");

			// Listed once in this visit.
			await waitFor(
				async () => ((await page.locator("[data-status] [data-only-here]").textContent().catch(() => "")) ?? "").includes("RefusedCellText"),
				"refused cell listed once",
			);
			expect(await page.locator("[data-document-connection]").textContent()).toBe("1 edit not saved");
			expect(await page.locator("[data-status] [data-only-here] [data-notice]").count()).toBe(1);

			// Reload: still listed once with the exact refused text.
			await page.reload({ waitUntil: "domcontentloaded" });
			await page.locator('[data-row="row_0"]').waitFor({ timeout: 15_000 });
			await waitFor(
				async () => ((await page.locator("[data-status] [data-only-here]").textContent().catch(() => "")) ?? "").includes("RefusedCellText"),
				"refused cell survives reload",
			);
			expect(await page.locator("[data-document-connection]").textContent()).toBe("1 edit not saved");
			expect(await page.locator("[data-status] [data-only-here] [data-notice]").count()).toBe(1);

			// Click "Correct it": opens the cell with "RefusedCellText" and hides it from the list (entry is `open`).
			await page.getByRole("button", { name: "Correct it" }).click();
			await page.locator('[data-cell-field="open"]').waitFor({ timeout: 10_000 });
			expect(await page.locator('[data-cell-field="open"]').inputValue()).toBe("RefusedCellText");
			await waitFor(
				async () => (await page.locator("[data-document-connection]").textContent()) === "Saved",
				"status Saved while Correct it editor is open",
			);

			// Type extra text, then press Escape (cancel): restores the original "RefusedCellText" once!
			await page.keyboard.type(" Extra");
			await page.keyboard.press("Escape");
			await waitFor(
				async () => ((await page.locator("[data-status] [data-only-here]").textContent().catch(() => "")) ?? "").includes("RefusedCellText"),
				"original refused text restored on Escape",
			);
			const afterCancel = (await page.locator("[data-status] [data-only-here]").textContent()) ?? "";
			expect(afterCancel).toContain("RefusedCellText");
			expect(afterCancel).not.toContain("Extra");
			expect(await page.locator("[data-document-connection]").textContent()).toBe("1 edit not saved");

			// Reload after cancel: original "RefusedCellText" is still listed once.
			await page.reload({ waitUntil: "domcontentloaded" });
			await page.locator('[data-row="row_0"]').waitFor({ timeout: 15_000 });
			await waitFor(
				async () => ((await page.locator("[data-status] [data-only-here]").textContent().catch(() => "")) ?? "").includes("RefusedCellText"),
				"cancelled refused text still survives reload",
			);
			expect(await page.locator("[data-document-connection]").textContent()).toBe("1 edit not saved");

			// Click "Correct it" again and commit a valid value: server accepts it and the notice clears.
			await page.getByRole("button", { name: "Correct it" }).click();
			await page.locator('[data-cell-field="open"]').waitFor({ timeout: 10_000 });
			await page.locator('[data-cell-field="open"]').fill("FixedCellText");
			await page.keyboard.press("Enter");
			await waitFor(() => server.tableCell(docId, "row_0", "Name") === "FixedCellText", "FixedCellText accepted by server");
			await waitFor(
				async () => (await page.locator("[data-document-connection]").textContent()) === "Saved",
				"status returns to Saved after correction",
			);
			expect(await page.locator("[data-status] [data-only-here]").count()).toBe(0);
		} finally {
			server.refuseNextTableEdit = null;
			await ctx?.close().catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	}, 90_000);

	it("8. two tabs on one table offline: edit in A, A closed, B edits, back online sends B and shows new rows", async () => {
		const dir = mkdtempSync(join(tmpdir(), `pika-outbox-${engineName}-8-`));
		const docId = `table_two_tabs_${engineName}`;
		server.createTable(docId, "Two Tabs Table");
		const url = `${server.origin}/workspace/documents/${docId}`;
		let ctx: BrowserContext | undefined;
		try {
			ctx = await launch(dir);
			const tabA = await openDocument(ctx, url);
			await tabA.locator('[data-row="row_0"]').waitFor({ timeout: 15_000 });
			const tabB = await openDocument(ctx, url);
			await tabB.locator('[data-row="row_0"]').waitFor({ timeout: 15_000 });

			// Take both tabs offline (server drops and refuses sockets until online again).
			server.refuseWs = true;
			server.disconnectAll();
			await waitFor(
				async () => (await tabA.locator("[data-document-connection]").getAttribute("data-document-connection")) !== "live",
				"tabA offline",
			);
			await waitFor(
				async () => (await tabB.locator("[data-document-connection]").getAttribute("data-document-connection")) !== "live",
				"tabB offline",
			);

			// Tab A edits row_0 while offline, waits for it to persist, and closes.
			await tabA.locator('[data-row="row_0"] [role="gridcell"]').nth(0).click();
			await tabA.locator("[data-table-grid] textarea").focus();
			await tabA.keyboard.type("EditedInTabA");
			await tabA.keyboard.press("Enter");
			await new Promise((r) => setTimeout(r, 350));
			await tabA.close();

			// Tab B edits row_1 while offline, and another peer inserts a new row on the server meanwhile.
			await tabB.locator('[data-row="row_1"] [role="gridcell"]').nth(0).click();
			await tabB.locator("[data-table-grid] textarea").focus();
			await tabB.keyboard.type("EditedInTabB");
			await tabB.keyboard.press("Enter");
			server.insertRow(docId, "row_new", "ServerNewRow");

			// Bring the server back online: Tab B must send its own edit and show the new server row without reloading!
			server.refuseWs = false;
			await waitFor(() => server.tableCell(docId, "row_1", "Name") === "EditedInTabB", "Tab B edit reaches server");
			await waitFor(
				async () => (await tabB.locator('[data-row="row_new"]').count()) > 0,
				"Tab B shows new server row without reloading",
			);
			await waitFor(
				async () => (await tabB.locator("[data-document-connection]").textContent()) === "Saved",
				"Tab B settles to Saved",
			);

			// Opening the table next sends Tab A's edit left behind when Tab A closed.
			const tabC = await openDocument(ctx, url);
			await waitFor(() => server.tableCell(docId, "row_0", "Name") === "EditedInTabA", "Tab A edit sent on next open");
			await tabC.close();
		} finally {
			server.refuseWs = false;
			await ctx?.close().catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	}, 90_000);
});
