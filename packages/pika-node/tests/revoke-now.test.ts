/**
 * Regression tests for out-of-process browser revocation (`pika-node clients remove`):
 * 1. Another allowed browser reconnecting before the next heartbeat must never swallow
 *    the allowlist reload — removed clients' open channels close immediately.
 * 2. A removed browser whose channel is busy must not be able to perform any action
 *    between SQLite deletion and channel close.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { finishClientHandshake, generateIdentity, startHandshake, type Identity, type Session } from "@pika/protocol/crypto";
import { toBase64Url, type Body, type Hs2, type Rec } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { runDaemon, type Running } from "../src/run.ts";
import { addPending, readClients, upsertClient } from "../src/store.ts";
import { BIN, ROOT, tempHome, tempWorkspace, until } from "./support.ts";

type Any = Record<string, any>;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

async function startWorld() {
	const home = tempHome();
	const ws = tempWorkspace();
	const cred = `pkn_${randomBytes(32).toString("base64url")}`;
	const http = createServer((_req, res) => {
		res.writeHead(404);
		res.end();
	});
	const wss = new WebSocketServer({ server: http });
	let nodeWs: WebSocket | undefined;
	const handlers = new Map<string, (frame: Any) => void>();
	wss.on("connection", (wsConn) => {
		nodeWs = wsConn;
		wsConn.on("message", (data) => {
			const f = JSON.parse(data.toString()) as Any;
			if (f.type === "ping") wsConn.send('{"type":"pong"}');
			else if (f.type === "hello") {
				wsConn.send(
					JSON.stringify({
						type: "welcome",
						node: "node-revoke-test",
						nodeName: "mac",
						serverVersion: "t",
						transportVersion: 2,
						limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 64 },
					}),
				);
			} else {
				handlers.get(f.channel)?.(f);
			}
		});
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
	const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
	writeFileSync(home.config, JSON.stringify({ version: 1, server: { url, credential: cred }, roots: [ws.dir] }));
	const running: Running = (await runDaemon(home, {
		daemonOptions: { agentOptions: { workerPath: join(ROOT, "tests", "fixtures", "mock-agent-host.mjs") } },
	}))!;
	await until(() => running.link.state.state === "online", 8_000, "online");

	cleanups.push(async () => {
		await running.stop("test");
		for (const c of wss.clients) c.terminate();
		await new Promise<void>((resolve) => wss.close(() => http.close(() => resolve())));
		home.cleanup();
		ws.cleanup();
	});

	const send = (frame: Any) => nodeWs!.send(JSON.stringify(frame));

	async function connect(id: Identity, label = "Browser") {
		const channel = randomBytes(16).toString("base64url");
		const frames: Any[] = [];
		const messages: Any[] = [];
		let readIdx = 0;
		handlers.set(channel, (f) => frames.push(f));
		send({ type: "open", channel, client: { session: "sess00001111" } });
		const pending = await startHandshake(id, { channel, node: "node-revoke-test" }, label);
		send({ type: "frame", channel, body: pending.hs1 });
		await until(() => frames.some((f) => f.type === "frame" && f.body?.t === "hs2"), 5_000, "hs2");
		const hs2 = frames.find((f) => f.type === "frame" && f.body?.t === "hs2")!.body as Hs2;
		const finished = await finishClientHandshake(pending, hs2, undefined);
		const session: Session = finished.session;
		send({ type: "frame", channel, body: finished.hs3 });

		const drain = async () => {
			while (readIdx < frames.length) {
				const f = frames[readIdx++]!;
				if (f.type === "frame" && f.body?.t === "rec") {
					messages.push(JSON.parse(await session.open(f.body as Rec)));
				}
			}
			return messages;
		};
		await until(async () => (await drain()).some((m) => m.type === "welcome"), 5_000, "welcome");

		let seq = 0;
		return {
			channel,
			id,
			session,
			frames,
			errors: () => frames.filter((f) => f.type === "close").map((f) => `close:${f.code}`),
			sendBody: (body: Body) => send({ type: "frame", channel, body }),
			ask: async (type: string, params: Any = {}) => {
				const reqId = `q${++seq}`;
				send({ type: "frame", channel, body: await session.seal(JSON.stringify({ type, id: reqId, ...params })) });
				let reply: Any | undefined;
				await until(async () => {
					const closed = frames.some((f) => f.type === "close");
					if (closed) return true;
					reply = (await drain()).find((m) => m.type === "reply" && m.id === reqId);
					return Boolean(reply);
				}, 5_000, "reply or close");
				return reply;
			},
		};
	}

	const allow = async (label: string) => {
		const id = await generateIdentity();
		upsertClient(home, {
			fingerprint: id.fingerprint,
			publicKey: toBase64Url(id.spki),
			label,
			addedAt: Date.now(),
			role: "admin",
		});
		return id;
	};

	const removeViaCli = (fp: string) =>
		new Promise<void>((resolve, reject) =>
			execFile(
				BIN,
				["clients", "remove", fp.slice(0, 32)],
				{ env: { ...process.env, PIKA_NODE_HOME: home.home } },
				(err) => (err ? reject(err) : resolve()),
			),
		);

	return { home, running, allow, connect, removeViaCli };
}

describe("out-of-process browser revocation", () => {
	it("closes a removed browser's open channel immediately when another allowed browser connects before the next heartbeat", async () => {
		const w = await startWorld();
		const ownerId = await w.allow("owner");
		const victimId = await w.allow("victim");
		await w.connect(ownerId, "owner");
		const victim = await w.connect(victimId, "victim");

		await w.removeViaCli(victimId.fingerprint);
		// Another allowed browser connects before the next heartbeat -> must NOT swallow the reload!
		await w.connect(ownerId, "owner-2");

		await until(() => victim.errors().includes("close:client_removed"), 3_000, "victim closed");
		const reply = await victim.ask("clients.list");
		expect(reply).toBeUndefined();
		expect(victim.errors()).toContain("close:client_removed");
	});

	it("blocks a busy removed browser from executing any request between SQLite removal and channel close", { timeout: 60_000 }, async () => {
		const w = await startWorld();
		const has = (fp: string) => readClients(w.home).clients.some((c) => c.fingerprint === fp);

		for (let i = 0; i < 6; i++) {
			const victimId = await w.allow(`victim-${i}`);
			const victim = await w.connect(victimId, `victim-${i}`);
			const stranger = await generateIdentity();
			addPending(w.home, {
				fingerprint: stranger.fingerprint,
				publicKey: toBase64Url(stranger.spki),
				label: `stranger-${i}`,
				at: Date.now(),
			});

			const removing = w.removeViaCli(victimId.fingerprint);
			let n = 0;
			while (has(victimId.fingerprint)) {
				victim.sendBody((await victim.session.seal(JSON.stringify({ type: "clients.list", id: `b${n++}` }))) as unknown as Body);
				await new Promise((r) => setTimeout(r, 3));
			}
			// From this instant the victim key is gone from node.sqlite.
			if (victim.errors().length === 0) {
				victim.sendBody(
					(await victim.session.seal(
						JSON.stringify({ type: "clients.allow", id: "late", fingerprint: stranger.fingerprint, role: "admin" }),
					)) as unknown as Body,
				);
			}
			await until(() => victim.errors().length > 0 || has(stranger.fingerprint), 4_000, "close or allow");
			await removing;
			await new Promise((r) => setTimeout(r, 150));

			expect(has(stranger.fingerprint)).toBe(false);
			expect(victim.errors()).toContain("close:client_removed");
		}
	});
});
