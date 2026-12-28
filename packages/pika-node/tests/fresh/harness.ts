/** A hostile routing server and a scriptable browser around the real daemon (runDaemon). */
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { finishClientHandshake, startHandshake, type ClientPairHandshake, type ClientPending, type Identity, type Session } from "@pika/protocol/crypto";
import { fingerprintHexToBase64Url, type Body, type Hs2, type Rec } from "@pika/protocol/protocol";
import { runDaemon, type Running } from "../../src/run.ts";
import { ROOT, tempHome, tempWorkspace, until } from "../support.ts";

export const NODE_ID = "node-fresh-1";
export const CRED = `pkn_${randomBytes(32).toString("base64url")}`;
type Any = Record<string, any>;

export class Hostile {
	http = createServer((_q, r) => { r.writeHead(404); r.end(); });
	wss = new WebSocketServer({ server: this.http });
	node?: WebSocket;
	handlers = new Map<string, (f: Any) => void>();
	hellos = 0;
	async listen() {
		this.wss.on("connection", ws => {
			this.node = ws;
			ws.on("message", d => {
				const f = JSON.parse(d.toString()) as Any;
				if (f.type === "ping") ws.send('{"type":"pong"}');
				else if (f.type === "hello") {
					ws.send(JSON.stringify({ type: "welcome", node: NODE_ID, nodeName: "mac", serverVersion: "t", transportVersion: 2, limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 64 } }));
					this.hellos++;
				} else this.handlers.get(f.channel)?.(f);
			});
		});
		await new Promise<void>(r => this.http.listen(0, "127.0.0.1", () => r()));
	}
	get url() { return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`; }
	send(f: Any) { this.node!.send(JSON.stringify(f)); }
	async close() { for (const c of this.wss.clients) c.terminate(); await new Promise<void>(r => this.wss.close(() => this.http.close(() => r()))); }
}

/** One browser channel. Every step is explicit so that the server can hold, repeat and reorder. */
export class Chan {
	frames: Any[] = [];
	messages: Any[] = [];
	pending!: ClientPending;
	session?: Session;
	code?: string;
	readonly s: Hostile;
	readonly id: Identity;
	readonly channel: string;
	constructor(s: Hostile, id: Identity, channel = randomBytes(16).toString("base64url")) {
		this.s = s; this.id = id; this.channel = channel;
	}
	openRoute() {
		this.s.handlers.set(this.channel, f => this.frames.push(f));
		this.s.send({ type: "open", channel: this.channel, client: { session: "abcdef012345" } });
	}
	body(b: Any | Body) { this.s.send({ type: "frame", channel: this.channel, body: b }); }
	async hs1(label = "Safari on iOS") {
		this.pending = await startHandshake(this.id, { channel: this.channel, node: NODE_ID }, label);
		this.openRoute();
		this.body(this.pending.hs1);
	}
	async reply(ms = 4000): Promise<Any> {
		await until(() => this.frames.some(f => f.type === "close" || (f.type === "frame" && ["hs2", "hs_error"].includes(f.body.t))), ms, "hs2");
		return this.frames.find(f => f.type === "frame") ?? this.frames[0]!;
	}
	async finish(pair?: ClientPairHandshake, send = true): Promise<Any> {
		const hs2 = (await this.reply()).body as Hs2;
		const f = await finishClientHandshake(this.pending, hs2, undefined, pair);
		this.session = f.session;
		if (send) this.body(f.hs3);
		return f.hs3;
	}
	#read = 0;
	async drain(): Promise<Any[]> {
		while (this.#read < this.frames.length) {
			const f = this.frames[this.#read++]!;
			if (f.type === "frame" && f.body.t === "rec") {
				const msg = JSON.parse(await this.session!.open(f.body as Rec)) as Any;
				if (msg?.type === "hs_wait" && typeof msg.checkCode === "string") this.code = msg.checkCode;
				this.messages.push(msg);
			}
		}
		return this.messages;
	}
	async wait(match: (m: Any) => boolean, ms = 5000): Promise<Any> {
		let hit: Any | undefined;
		await until(async () => { hit = (await this.drain()).find(match); return Boolean(hit); }, ms, `message; frames ${JSON.stringify(this.frames).slice(0, 400)}`);
		return hit!;
	}
	#n = 0;
	async ask(type: string, p: Any = {}): Promise<Any> {
		const id = `q${++this.#n}`;
		this.body(await this.session!.seal(JSON.stringify({ type, id, ...p })));
		return this.wait(m => m.type === "reply" && m.id === id);
	}
	errors(): string[] { return this.frames.map(f => (f.type === "close" ? `close:${f.code}` : f.body.t === "hs_error" ? `err:${f.body.code}` : "")).filter(Boolean); }
}

export const pairOf = (r: Any): ClientPairHandshake => ({
	pid: r.pid, secret: r.secret,
	expectedNodeFingerprintB64: r.nodeFingerprint ? fingerprintHexToBase64Url(r.nodeFingerprint)! : r.expectedNodeFingerprintB64,
});

export async function world() {
	const home = tempHome();
	const ws = tempWorkspace();
	const s = new Hostile();
	await s.listen();
	writeFileSync(home.config, JSON.stringify({ version: 1, server: { url: s.url, credential: CRED }, roots: [ws.dir] }));
	const logs: string[] = [];
	const start = async (): Promise<Running> => {
		const before = s.hellos;
		const r = (await runDaemon(home, { daemonOptions: { agentOptions: { workerPath: join(ROOT, "tests", "fixtures", "mock-agent-host.mjs") } } }))!;
		await until(() => s.hellos > before && r.link.state.state === "online", 8000, "online");
		return r;
	};
	let running = await start();
	return {
		home, s, logs,
		get running() { return running; },
		async restart() { await running.stop("restart"); running = await start(); },
		async stop() { await running.stop("done"); await s.close(); home.cleanup(); ws.cleanup(); },
	};
}
