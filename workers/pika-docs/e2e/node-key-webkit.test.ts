/**
 * Real-browser Playwright WebKit + Chromium test verifying browser node identity key generation,
 * IndexedDB persistence, and reload across fresh persistent browser profiles (Run 22 Point 7).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

const DIST = resolve(import.meta.dirname, "../../../apps/web/dist");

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

class AgentsTestServer {
	#http!: Server;
	#wss!: WebSocketServer;
	origin = "";
	wsConnections = 0;

	async start(): Promise<void> {
		if (!existsSync(join(DIST, "index.html"))) {
			throw new Error(`${DIST}/index.html is missing: run \`pnpm run build:web\` first`);
		}
		this.#wss = new WebSocketServer({ noServer: true });
		this.#http = createServer((req, res) => this.#handleHttp(req, res));
		this.#http.on("upgrade", (req, socket, head) => {
			if (req.url?.startsWith("/api/v1/node/connect")) {
				this.#wss.handleUpgrade(req, socket, head, (ws) => {
					this.wsConnections++;
					ws.send(JSON.stringify({ t: "nodes", nodes: [] }));
				});
				return;
			}
			socket.destroy();
		});
		await new Promise<void>((resolveReady) => this.#http.listen(0, "127.0.0.1", () => resolveReady()));
		const addr = this.#http.address();
		if (!addr || typeof addr === "string") throw new Error("Failed to bind test server");
		this.origin = `http://127.0.0.1:${addr.port}`;
	}

	async stop(): Promise<void> {
		for (const ws of this.#wss.clients) ws.terminate();
		await new Promise<void>((done) => this.#wss.close(() => done()));
		await new Promise<void>((done) => this.#http.close(() => done()));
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
		if (path === "/api/v1/auth/me") {
			return json({ authenticated: true, user: { id: "u1", name: "Owner" } });
		}
		if (path.startsWith("/api/")) {
			return json({ items: [] });
		}
		const rel = path.replace(/^\/+/, "");
		let target = resolve(DIST, rel || "index.html");
		if (!target.startsWith(DIST) || !existsSync(target) || statSync(target).isDirectory()) {
			target = join(DIST, "index.html");
		}
		res.writeHead(200, { "content-type": MIME[extname(target)] ?? "application/octet-stream" });
		res.end(readFileSync(target));
	}
}

async function readStoredClientKey(page: Page): Promise<{ kind: string; publicKey?: string } | null> {
	return page.evaluate(async () => {
		const dbs = typeof indexedDB.databases === "function" ? await indexedDB.databases() : [{ name: "pika-nodes" }];
		const name = dbs.find((d) => d.name?.startsWith("pika-nodes"))?.name ?? "pika-nodes";
		const db = await new Promise<IDBDatabase>((resolveDb, rejectDb) => {
			const req = indexedDB.open(name);
			req.onsuccess = () => resolveDb(req.result);
			req.onerror = () => rejectDb(req.error);
		});
		try {
			if (!db.objectStoreNames.contains("identity")) return null;
			const raw = await new Promise<Record<string, unknown> | undefined>((resolveGet, rejectGet) => {
				const req = db.transaction("identity", "readonly").objectStore("identity").get("client");
				req.onsuccess = () => resolveGet(req.result as Record<string, unknown> | undefined);
				req.onerror = () => rejectGet(req.error);
			});
			if (!raw) return null;
			if (raw.version === 1 && typeof raw.publicKey === "string") {
				return { kind: "portable", publicKey: raw.publicKey };
			}
			return { kind: "native", publicKey: typeof raw.fingerprint === "string" ? raw.fingerprint : undefined };
		} finally {
			db.close();
		}
	});
}

async function waitForWorkspaceReadyOrKeyError(page: Page, server: AgentsTestServer, prevWs: number): Promise<void> {
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		const text = await page.locator("body").innerText();
		if (text.includes("This browser's node key could not be loaded")) return;
		if (server.wsConnections > prevWs) {
			const stored = await readStoredClientKey(page);
			if (stored?.publicKey) return;
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error("Timed out waiting for workspace node key initialization");
}

describe("Browser node key persistence (WebKit & Chromium)", () => {
	const server = new AgentsTestServer();

	beforeAll(async () => {
		await server.start();
	});

	afterAll(async () => {
		await server.stop();
	});

	it("generates, stores, and reloads the browser node identity in a fresh WebKit profile without DataCloneError", async () => {
		const userDataDir = mkdtempSync(join(tmpdir(), "pika-webkit-key-"));
		try {
			let firstKey: { kind: string; publicKey?: string } | null = null;
			const prevWs1 = server.wsConnections;
			const ctx1 = await webkit.launchPersistentContext(userDataDir, { viewport: { width: 1280, height: 800 } });
			try {
				const page = ctx1.pages()[0] ?? (await ctx1.newPage());
				await page.goto(`${server.origin}/workspace`, { waitUntil: "domcontentloaded" });
				await waitForWorkspaceReadyOrKeyError(page, server, prevWs1);
				const body1 = await page.locator("body").innerText();
				expect(body1).not.toContain("This browser's node key could not be loaded");
				expect(body1).not.toContain("The object can not be cloned");
				expect(server.wsConnections).toBeGreaterThan(prevWs1);

				firstKey = await readStoredClientKey(page);
				expect(firstKey).not.toBeNull();
				expect(firstKey?.publicKey).toBeTruthy();
			} finally {
				await ctx1.close();
			}

			// Reopen the same persistent WebKit profile and verify the stored identity reloads cleanly.
			const prevWs2 = server.wsConnections;
			const ctx2 = await webkit.launchPersistentContext(userDataDir, { viewport: { width: 1280, height: 800 } });
			try {
				const page = ctx2.pages()[0] ?? (await ctx2.newPage());
				await page.goto(`${server.origin}/workspace`, { waitUntil: "domcontentloaded" });
				await waitForWorkspaceReadyOrKeyError(page, server, prevWs2);
				const body2 = await page.locator("body").innerText();
				expect(body2).not.toContain("This browser's node key could not be loaded");
				expect(body2).not.toContain("The object can not be cloned");
				expect(server.wsConnections).toBeGreaterThan(prevWs2);

				const secondKey = await readStoredClientKey(page);
				expect(secondKey).toEqual(firstKey);
			} finally {
				await ctx2.close();
			}
		} finally {
			rmSync(userDataDir, { recursive: true, force: true });
		}
	});

	it("keeps native CryptoKey structured-clone storage in Chromium across restarts", async () => {
		const userDataDir = mkdtempSync(join(tmpdir(), "pika-chromium-key-"));
		try {
			let firstKey: { kind: string; publicKey?: string } | null = null;
			const prevWs1 = server.wsConnections;
			const ctx1 = await chromium.launchPersistentContext(userDataDir, { viewport: { width: 1280, height: 800 } });
			try {
				const page = ctx1.pages()[0] ?? (await ctx1.newPage());
				await page.goto(`${server.origin}/workspace`, { waitUntil: "domcontentloaded" });
				await waitForWorkspaceReadyOrKeyError(page, server, prevWs1);
				firstKey = await readStoredClientKey(page);
				expect(firstKey?.kind).toBe("native");
				expect(firstKey?.publicKey).toMatch(/^[0-9a-f]{64}$/);
			} finally {
				await ctx1.close();
			}

			const prevWs2 = server.wsConnections;
			const ctx2 = await chromium.launchPersistentContext(userDataDir, { viewport: { width: 1280, height: 800 } });
			try {
				const page = ctx2.pages()[0] ?? (await ctx2.newPage());
				await page.goto(`${server.origin}/workspace`, { waitUntil: "domcontentloaded" });
				await waitForWorkspaceReadyOrKeyError(page, server, prevWs2);
				const secondKey = await readStoredClientKey(page);
				expect(secondKey).toEqual(firstKey);
			} finally {
				await ctx2.close();
			}
		} finally {
			rmSync(userDataDir, { recursive: true, force: true });
		}
	});
});
