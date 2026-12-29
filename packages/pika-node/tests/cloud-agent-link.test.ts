/**
 * RFC-015 Phase 1 — zero-brick `"cloud_agent_v1"` handshake over `/api/node/ws`:
 * - `hello` advertises capability + pairingGen; control-capable `welcome` drives provider snapshot sync
 *   before control-ready + persists botMinEpochs and ACKs.
 * - Legacy 0.10.0 welcome omitting tenantId/pairingGen keeps E2E relay with ZERO reset.
 * - Retryable `4504` attachment loss never hard-resets.
 * - HTTP 401 `node_revoked` hard-resets; generic `401 unauthorized` does not.
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { Link } from "../src/link.ts";
import { openNodeDb } from "../src/node-db.ts";
import { loadConfig, loadIdentity, saveConfig } from "../src/store.ts";
import { createDaemonTestEnv, tempHome, tempWorkspace, until } from "./support.ts";

const CREDENTIAL = `pkn_${randomBytes(32).toString("base64url")}`;
const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

interface FakeServerOptions {
	rejectUpgradeError?: string;
	welcomeExtras?: Record<string, unknown>;
	onHello?: (ws: WebSocket, hello: Record<string, unknown>) => void;
	providerSnapshot?: Record<string, unknown>;
}

class FakeControlServer {
	httpServer: HttpServer;
	wss: WebSocketServer;
	hello: Record<string, unknown> | undefined;
	acks: Record<string, unknown>[] = [];
	outgoing: Record<string, unknown>[] = [];
	connections = 0;
	providerGets = 0;
	#ready: Promise<void>;
	#options: FakeServerOptions;

	constructor(options: FakeServerOptions = {}) {
		this.#options = options;
		this.httpServer = createServer((req, res) => {
			if (req.headers.authorization !== `Bearer ${CREDENTIAL}`) {
				res.writeHead(401, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}
			if (req.method === "GET" && req.url === "/api/node/sync/providers") {
				this.providerGets++;
				res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
				res.end(JSON.stringify(this.#options.providerSnapshot ?? { tenantId: "tenant-1", pairingGen: 1, snapshotRev: 0, snapshotLoaded: true, providers: [] }));
				return;
			}
			if (req.method === "POST" && req.url === "/api/node/sync/providers/ack") {
				const chunks: Buffer[] = [];
				req.on("data", (chunk: Buffer) => chunks.push(chunk));
				req.on("end", () => {
					try {
						this.acks.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
					} catch {
						/* ignore */
					}
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ ok: true }));
				});
				return;
			}
			res.writeHead(404);
			res.end();
		});
		this.#ready = new Promise((resolve) => this.httpServer.listen(0, "127.0.0.1", () => resolve()));
		this.wss = new WebSocketServer({ noServer: true });
		this.httpServer.on("upgrade", (req, socket, head) => {
			const rejectError = this.#options.rejectUpgradeError ?? (req.headers.authorization !== `Bearer ${CREDENTIAL}` ? "unauthorized" : undefined);
			if (rejectError) {
				const body = JSON.stringify({ error: rejectError });
				socket.write(
					`HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
				);
				socket.destroy();
				return;
			}
			this.wss.handleUpgrade(req, socket, head, (ws) => {
				this.connections++;
				ws.on("message", (data) => {
					const rawText = data.toString();
					if (rawText === '{"type":"ping"}') {
						ws.send('{"type":"pong"}');
						return;
					}
					const raw = JSON.parse(rawText) as Record<string, unknown>;
					if (raw.type === "hello") {
						this.hello = raw;
						const welcome: Record<string, unknown> = {
							type: "welcome",
							node: "11111111-2222-3333-4444-555555555555",
							nodeName: "test-node",
							serverVersion: "0.11.0",
							transportVersion: 2,
							limits: { heartbeatSeconds: 20, maxFrameBytes: 1 << 20, maxChannels: 64 },
							...(this.#options.welcomeExtras ?? {}),
						};
						ws.send(JSON.stringify(welcome));
						this.#options.onHello?.(ws, raw);
					} else {
						this.outgoing.push(raw);
					}
				});
			});
		});
	}

	async ready(): Promise<void> {
		await this.#ready;
	}
	get url(): string {
		return `http://127.0.0.1:${(this.httpServer.address() as AddressInfo).port}`;
	}
	async close(): Promise<void> {
		for (const ws of this.wss.clients) ws.terminate();
		await new Promise<void>((resolve) => this.wss.close(() => this.httpServer.close(() => resolve())));
	}
}

async function startLink(server: FakeControlServer, options: { tenantId?: string; pairingGen?: number; authSeed?: Record<string, unknown> } = {}) {
	const home = tempHome();
	const ws = tempWorkspace();
	cleanups.push(home.cleanup, ws.cleanup);
	const env = createDaemonTestEnv({
		home,
		workspace: ws,
		server: { url: server.url, credential: CREDENTIAL },
		beforeDaemon: (h, w) => {
			const cfg = loadConfig(h);
			cfg.roots = [w.dir];
			if (options.tenantId) cfg.tenantId = options.tenantId;
			if (options.pairingGen) cfg.pairingGen = options.pairingGen;
			saveConfig(h, cfg);
			if (options.authSeed) writeFileSync(h.agentAuth, JSON.stringify(options.authSeed), { mode: 0o600 });
		},
	});
	cleanups.push(() => void env.cleanup());
	const identity = await loadIdentity(home);
	const logs: string[] = [];
	const link = new Link({
		paths: home,
		daemon: env.daemon,
		identity,
		log: (line) => logs.push(line),
	});
	env.daemon.setCloudTransport((frame) => {
		server.outgoing.push(frame);
		return true;
	});
	link.start();
	cleanups.push(() => link.stop());
	return { home, env, link, logs };
}

describe("RFC-015 Phase 1 — zero-brick cloud_agent_v1 handshake", () => {
	it("advertises capability + pairingGen, syncs provider snapshot before control-ready, persists botMinEpochs, and ACKs", async () => {
		const snapshot = {
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 7,
			snapshotLoaded: true,
			providers: [
				{
					providerId: "openai",
					api: "openai-completions",
					baseUrl: "https://api.example",
					models: [{ id: "m1" }],
					credentials: { type: "api_key", key: "sk-tenant" },
				},
			],
		};
		const server = new FakeControlServer({
			welcomeExtras: {
				connGen: 1,
				tenantId: "tenant-1",
				pairingGen: 1,
				snapshotRev: 7,
				botMinEpochs: { bot_1: 3 },
			},
			providerSnapshot: snapshot,
		});
		cleanups.push(() => void server.close());
		await server.ready();
		const { home, env, logs } = await startLink(server);
		await until(() => env.daemon.cloudControlState().controlReady, 10_000, "control ready");
		expect(server.hello?.capabilities).toEqual(["cloud_agent_v1"]);
		expect(server.hello?.pairingGen).toBe(1);
		expect(server.providerGets).toBeGreaterThanOrEqual(1);
		expect(server.acks[0]).toMatchObject({ tenantId: "tenant-1", pairingGen: 1, snapshotRev: 7 });
		expect(env.daemon.cloudControlState()).toMatchObject({
			controlReady: true,
			legacyServer: false,
			tenantId: "tenant-1",
			pairingGen: 1,
			snapshotRev: 7,
			snapshotLoaded: true,
		});
		const auth = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, unknown>;
		expect(auth.openai).toMatchObject({ type: "api_key", key: "sk-tenant" });
		const db = openNodeDb(home.db);
		try {
			const row = db.prepare("SELECT min_epoch FROM node_bot_min_epoch WHERE bot_id = 'bot_1'").get() as { min_epoch: number };
			expect(row.min_epoch).toBe(3);
		} finally {
			db.close();
		}
		expect(server.outgoing.some((f) => f.type === "bot_epoch_ack" && f.botId === "bot_1" && f.ackedEpoch === 3)).toBe(true);
		expect(logs.some((l) => l.includes("control-ready"))).toBe(true);
	});

	it("treats a 0.10.0 legacy welcome (missing tenantId/pairingGen) as legacy server with ZERO hard reset", async () => {
		const server = new FakeControlServer({ welcomeExtras: {} });
		cleanups.push(() => void server.close());
		await server.ready();
		const { home, env } = await startLink(server, {
			tenantId: "tenant-1",
			pairingGen: 1,
			authSeed: { magpie: { type: "api_key", key: "keep-me" } },
		});
		await until(() => server.hello !== undefined, 10_000, "hello");
		await until(() => env.daemon.cloudControlState().legacyServer, 10_000, "legacy state");
		const cfg = loadConfig(home);
		expect(cfg.pairingGen).toBe(1);
		expect(cfg.tenantId).toBe("tenant-1");
		expect(existsSync(home.agentAuth)).toBe(true);
		expect(env.daemon.cloudControlState().controlReady).toBe(false);
	});

	it("does NOT hard reset on transient retryable 4504 attachment loss", async () => {
		let closes = 0;
		const server = new FakeControlServer({
			welcomeExtras: { connGen: 1, tenantId: "tenant-1", pairingGen: 1, snapshotRev: 0, botMinEpochs: {} },
			onHello: (ws) => {
				closes++;
				if (closes === 1) {
					setTimeout(() => ws.close(4504, "attachment_lost_retry"), 50);
				}
			},
		});
		cleanups.push(() => void server.close());
		await server.ready();
		const { home, env } = await startLink(server, {
			tenantId: "tenant-1",
			pairingGen: 1,
			authSeed: { openai: { type: "api_key", key: "keep" } },
		});
		await until(() => closes >= 2, 10_000, "reconnect after 4504");
		const cfg = loadConfig(home);
		expect(cfg.pairingGen).toBe(1);
		expect(cfg.tenantId).toBe("tenant-1");
		expect(existsSync(home.agentAuth)).toBe(true);
		expect(env.daemon.cloudControlState().legacyServer).toBe(false);
	});

	it("hard resets on HTTP 401 node_revoked, but NOT on generic 401 unauthorized", async () => {
		const revokedServer = new FakeControlServer({ rejectUpgradeError: "node_revoked" });
		cleanups.push(() => void revokedServer.close());
		await revokedServer.ready();
		const revoked = await startLink(revokedServer, {
			tenantId: "tenant-1",
			pairingGen: 1,
			authSeed: { openai: { type: "api_key", key: "wipe-me" } },
		});
		await until(() => loadConfig(revoked.home).pairingGen === 2, 10_000, "node_revoked hard reset");
		expect(loadConfig(revoked.home).tenantId).toBeUndefined();
		expect(existsSync(revoked.home.agentAuth)).toBe(false);

		const genericServer = new FakeControlServer({ rejectUpgradeError: "unauthorized" });
		cleanups.push(() => void genericServer.close());
		await genericServer.ready();
		const generic = await startLink(genericServer, {
			tenantId: "tenant-1",
			pairingGen: 1,
			authSeed: { openai: { type: "api_key", key: "keep-me" } },
		});
		// Wait for at least one rejected handshake, then confirm no reset happened.
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(loadConfig(generic.home).pairingGen).toBe(1);
		expect(loadConfig(generic.home).tenantId).toBe("tenant-1");
		expect(existsSync(generic.home.agentAuth)).toBe(true);
	});
});
