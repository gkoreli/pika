/**
 * Unit & integration tests for Proposal 1 (`pair-v2`) in `packages/pika-node`:
 * - SQLite `pair_tokens` atomic state machine, active cap, retention, and `PRAGMA user_version = 1` rollback safety
 * - Direct one-time pair links (`pika-node pair`) and `confirm_on_approver` QR invites (`clients.pair_*`)
 * - Two-browser conflict cancellation, wrong-proof one-strike burn, expiry, restart persistence
 * - CLI agent-session / non-TTY safety guard, polling exits (`used`, `SIGINT`, expiry), `--qr`, and `join`
 * - Client-side transcript & diagnostics redaction BEFORE bytes leave the machine (inline, staged, Herder docs)
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import {
	computePairProof,
	finishClientHandshake,
	generateIdentity,
	startHandshake,
	verifyPairProof,
	type ClientPairHandshake,
	type Identity,
	type Session,
} from "@pika/protocol/crypto";
import {
	fingerprintHexToBase64Url,
	formatPairLink,
	fromBase64Url,
	LIMITS,
	parseNodeMessage,
	parseNodeToServer,
	parsePairLink,
	timing,
	toBase64Url,
	type Body,
	type Hs2,
	type HsWait,
	type NodeEvent,
	type Rec,
	type Results,
} from "@pika/protocol/protocol";
import { redactSecrets } from "../src/diagnostics.ts";
import { IngestService, type IngestStreamWire, type IngestTransport, type StageLineRequest } from "../src/ingest.ts";
import { openNodeDb } from "../src/node-db.ts";
import { checkPairLinkGuard, maybePrintJoinPairLink, runPairCommand } from "../src/pair-cli.ts";
import { PairTokens } from "../src/pair-tokens.ts";
import { ensureDirs } from "../src/paths.ts";
import { runDaemon, type Running } from "../src/run.ts";
import {
	allowPending,
	loadIdentity,
	readClients,
	readPending,
	saveConfig,
	upsertClient,
} from "../src/store.ts";
import { Inbox, innerClient, tempHome, tempWorkspace, until, type InnerClient } from "./support.ts";

const NODE_ID = "node-pair-v2-test-01";
const PUBLIC_URL = "https://pika.example.test";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()!();
	}
});

/** Minimal fake hub server routing `/api/node/ws` frames for one node. */
class FakeHub {
	httpServer: HttpServer;
	wss: WebSocketServer;
	node: WebSocket | undefined;
	readonly credential: string;
	#channels = new Map<string, (frame: Record<string, unknown>) => void>();
	#onlineWaiters: Array<() => void> = [];
	#ready: Promise<void>;

	constructor(options: { credential?: string } = {}) {
		this.credential = options.credential ?? `pkn_${randomBytes(32).toString("base64url")}`;
		this.httpServer = createServer((_req, res) => {
			res.writeHead(404);
			res.end();
		});
		this.#ready = new Promise((resolve) => this.httpServer.listen(0, "127.0.0.1", () => resolve()));
		this.wss = new WebSocketServer({
			server: this.httpServer,
			path: "/api/node/ws",
			verifyClient: (info, done) => done(info.req.headers.authorization === `Bearer ${this.credential}`),
		});
		this.wss.on("connection", (ws) => {
			this.node = ws;
			ws.on("message", (data) => {
				const rawText = data.toString();
				if (rawText === '{"type":"ping"}') {
					ws.send('{"type":"pong"}');
					return;
				}
				const parsed = parseNodeToServer(JSON.parse(rawText));
				if (!parsed.ok) return;
				const frame = parsed.message;
				if (frame.type === "hello") {
					ws.send(
						JSON.stringify({
							type: "welcome",
							node: NODE_ID,
							nodeName: "pair-test-node",
							serverVersion: "test",
							transportVersion: 2,
							limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 64 },
						}),
					);
					for (const fn of this.#onlineWaiters.splice(0)) fn();
				} else if (frame.type === "frame" || frame.type === "close") {
					this.#channels.get(frame.channel)?.(frame as unknown as Record<string, unknown>);
				}
			});
		});
	}

	async ready(): Promise<void> {
		await this.#ready;
	}

	get url(): string {
		return `http://127.0.0.1:${(this.httpServer.address() as AddressInfo).port}`;
	}

	online(): Promise<void> {
		if (this.node) return Promise.resolve();
		return new Promise((resolve) => this.#onlineWaiters.push(resolve));
	}

	open(onFrame: (frame: Record<string, unknown>) => void): { channel: string; send: (body: Body) => void } {
		const channel = randomBytes(16).toString("base64url");
		this.#channels.set(channel, onFrame);
		this.node!.send(JSON.stringify({ type: "open", channel, client: { session: "sess00001111" } }));
		return {
			channel,
			send: (body) => this.node!.send(JSON.stringify({ type: "frame", channel, body })),
		};
	}

	close(): Promise<void> {
		return new Promise((resolve) => this.wss.close(() => this.httpServer.close(() => resolve())));
	}
}

interface TestBrowserChannel {
	channel: string;
	closed: Promise<{ code: string }>;
	hsError: Promise<{ code: string; fingerprint?: string }>;
	hsWait: Promise<HsWait>;
	checkCode: Promise<string | undefined>;
	nodeFingerprint: Promise<string>;
	failure: Promise<Error>;
	client: InnerClient;
	nextEvent<K extends NodeEvent["type"]>(
		type: K,
		pred?: (event: Extract<NodeEvent, { type: K }>) => boolean,
	): Promise<Extract<NodeEvent, { type: K }>>;
}

function openBrowserChannel(
	hub: FakeHub,
	identity: Identity,
	options: {
		label?: string;
		pinned?: string;
		pair?: ClientPairHandshake;
		tamperProof?: boolean;
	} = {},
): TestBrowserChannel {
	const inbox = new Inbox();
	let resolveClosed!: (value: { code: string }) => void;
	let resolveHsError!: (value: { code: string; fingerprint?: string }) => void;
	let resolveHsWait!: (value: HsWait) => void;
	let resolveCheckCode!: (value: string | undefined) => void;
	let resolveFingerprint!: (value: string) => void;
	let resolveFailure!: (error: Error) => void;

	const closed = new Promise<{ code: string }>((r) => (resolveClosed = r));
	const hsError = new Promise<{ code: string; fingerprint?: string }>((r) => (resolveHsError = r));
	const hsWait = new Promise<HsWait>((r) => (resolveHsWait = r));
	const checkCode = new Promise<string | undefined>((r) => (resolveCheckCode = r));
	const nodeFingerprint = new Promise<string>((r) => (resolveFingerprint = r));
	const failure = new Promise<Error>((r) => (resolveFailure = r));

	let tail = Promise.resolve();
	let pending: Awaited<ReturnType<typeof startHandshake>>;
	let live: Session | undefined;

	const { channel, send } = hub.open((frame) => {
		tail = tail.then(async () => {
			if (frame.type === "close") {
				resolveClosed({ code: frame.code as string });
				return;
			}
			const body = frame.body as Record<string, unknown>;
			if (body.t === "hs2") {
				try {
					const finished = await finishClientHandshake(pending, body as Hs2, options.pinned, options.pair);
					live = finished.session;
					resolveFingerprint(finished.nodeFingerprint);
					const hs3 =
						options.tamperProof && finished.hs3.pair
							? {
									...finished.hs3,
									pair: {
										...finished.hs3.pair,
										proof: toBase64Url(randomBytes(32)),
									},
								}
							: finished.hs3;
					send(hs3 as unknown as Body);
				} catch (error) {
					resolveFailure(error as Error);
				}
			} else if (body.t === "hs_error") {
				resolveHsError({
					code: body.code as string,
					...(typeof body.fingerprint === "string" ? { fingerprint: body.fingerprint } : {}),
				});
			} else if (body.t === "rec" && live) {
				const text = await live.open(body as Rec);
				const parsed = parseNodeMessage(JSON.parse(text));
				if (!parsed.ok) throw new Error(`bad inner message: ${text}`);
				if (parsed.message.type === "hs_wait") {
					resolveCheckCode(parsed.message.checkCode);
					resolveHsWait(parsed.message);
				}
				inbox.push(parsed.message);
			}
		});
	});

	tail = tail.then(async () => {
		pending = await startHandshake(identity, { channel, node: NODE_ID }, options.label ?? "Test Browser");
		send(pending.hs1 as unknown as Body);
	});

	const client = innerClient(
		inbox,
		(message: object) => {
			tail = tail.then(async () => {
				if (!live) throw new Error("channel not open yet");
				send((await live.seal(JSON.stringify(message))) as unknown as Body);
			});
		},
		() => {
			hub.node?.send(JSON.stringify({ type: "close", channel, code: "closed" }));
		},
	);

	const consumed = new Set<object>();
	const nextEvent = <K extends NodeEvent["type"]>(
		type: K,
		pred?: (event: Extract<NodeEvent, { type: K }>) => boolean,
	): Promise<Extract<NodeEvent, { type: K }>> => {
		const match = (m: Record<string, unknown>): boolean => {
			if (consumed.has(m) || m.type !== type) return false;
			if (pred && !pred(m as unknown as Extract<NodeEvent, { type: K }>)) return false;
			consumed.add(m);
			return true;
		};
		return inbox.waitFor(match, 10_000, type) as Promise<Extract<NodeEvent, { type: K }>>;
	};

	return { channel, closed, hsError, hsWait, checkCode, nodeFingerprint, failure, client, nextEvent };
}

async function startTestDaemon(options: { home?: ReturnType<typeof tempHome> } = {}): Promise<{
	home: ReturnType<typeof tempHome>;
	hub: FakeHub;
	running: Running;
	nodeFpHex: string;
	nodeFpB64: string;
}> {
	const home = options.home ?? tempHome();
	if (!options.home) cleanups.push(() => home.cleanup());
	const hub = new FakeHub();
	await hub.ready();
	cleanups.push(() => hub.close());

	ensureDirs(home);
	saveConfig(home, { version: 1, server: { url: hub.url, credential: hub.credential } });
	const running = (await runDaemon(home))!;
	expect(running).toBeDefined();
	cleanups.push(() => running.stop("test"));
	await hub.online();
	await until(() => running.link.state.state === "online", 5_000, "link online");

	const nodeId = await loadIdentity(home);
	const nodeFpB64 = fingerprintHexToBase64Url(nodeId.fingerprint)!;
	return { home, hub, running, nodeFpHex: nodeId.fingerprint, nodeFpB64 };
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Direct token & confirm_on_approver end-to-end flows over Link + Daemon

describe("pair-v2 end-to-end Link & Daemon flows", () => {
	it("allows direct one-time pair token, enforces single-use & expiry, burns on wrong proof, and advertises pair-v2", async () => {
		const { home, hub, running, nodeFpHex, nodeFpB64 } = await startTestDaemon();
		const tokens = running.daemon.pairTokens;

		// 1. Direct token happy path
		const directToken = tokens.createDirect();
		const browser1 = await generateIdentity();
		const ch1 = openBrowserChannel(hub, browser1, {
			label: "Safari on Mac",
			pair: { pid: directToken.pid, secret: directToken.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});
		const welcome = await ch1.nextEvent("welcome");
		expect(welcome.capabilities).toContain("pair-v2");
		expect(await ch1.nodeFingerprint).toBe(nodeFpHex);

		// Token is marked used and client is allowlisted with role = admin
		const usedStatus = tokens.getStatus(directToken.pid);
		expect(usedStatus?.state).toBe("used");
		expect(usedStatus?.requesterFp).toBe(browser1.fingerprint);
		expect(usedStatus?.requesterLabel).toBe("Safari on Mac");
		expect(readClients(home).clients.find((c) => c.fingerprint === browser1.fingerprint)?.role).toBe("admin");

		// 2. Single-use enforcement: a second browser using the same token gets pair_token_used
		const browser2 = await generateIdentity();
		const ch2 = openBrowserChannel(hub, browser2, {
			label: "Chrome",
			pair: { pid: directToken.pid, secret: directToken.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});
		expect(await ch2.hsError).toMatchObject({ code: "pair_token_used" });
		expect(await ch2.closed).toMatchObject({ code: "pair_token_used" });
		expect(readClients(home).clients.some((c) => c.fingerprint === browser2.fingerprint)).toBe(false);

		// 3. Wrong proof -> one-strike burn (pair_token_invalid, then retrying with RIGHT proof returns pair_token_conflict)
		const burnToken = tokens.createDirect();
		const chBad = openBrowserChannel(hub, browser2, {
			label: "Attacker",
			pair: { pid: burnToken.pid, secret: burnToken.secret, expectedNodeFingerprintB64: nodeFpB64 },
			tamperProof: true,
		});
		expect(await chBad.hsError).toMatchObject({ code: "pair_token_invalid" });
		expect(await chBad.closed).toMatchObject({ code: "pair_token_invalid" });
		expect(tokens.getStatus(burnToken.pid)?.state).toBe("cancelled");

		const chRetryGood = openBrowserChannel(hub, browser2, {
			label: "Legit After Burn",
			pair: { pid: burnToken.pid, secret: burnToken.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});
		expect(await chRetryGood.hsError).toMatchObject({ code: "pair_token_conflict" });
		expect(await chRetryGood.closed).toMatchObject({ code: "pair_token_conflict" });
		expect(readClients(home).clients.some((c) => c.fingerprint === browser2.fingerprint)).toBe(false);

		// 4. Short TTL expiry -> pair_token_expired
		const prevTtl = timing.pairTokenTtlMs;
		timing.pairTokenTtlMs = 20;
		const expiredToken = tokens.createDirect();
		timing.pairTokenTtlMs = prevTtl;
		await new Promise((r) => setTimeout(r, 40));
		const chExpired = openBrowserChannel(hub, browser2, {
			label: "Late Browser",
			pair: { pid: expiredToken.pid, secret: expiredToken.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});
		expect(await chExpired.hsError).toMatchObject({ code: "pair_token_expired" });
		expect(await chExpired.closed).toMatchObject({ code: "pair_token_expired" });
		expect(readClients(home).clients.some((c) => c.fingerprint === browser2.fingerprint)).toBe(false);

		// 5. Already-allowlisted client presenting an open direct token burns it so it isn't left dangling
		const dangling = tokens.createDirect();
		const chExisting = openBrowserChannel(hub, browser1, {
			label: "Safari on Mac",
			pair: { pid: dangling.pid, secret: dangling.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});
		await chExisting.nextEvent("welcome");
		expect(tokens.getStatus(dangling.pid)?.state).toBe("cancelled");
	});

	it("runs confirm_on_approver happy path (clients.pair_create -> hs_wait without checkCode -> clients.pair_requested -> approve -> welcome), rejects wrong checkCode, and supports deny/cancel", async () => {
		const { home, hub, running, nodeFpHex, nodeFpB64 } = await startTestDaemon();

		// Pre-authorize approver browser
		const approver = await generateIdentity();
		upsertClient(home, {
			fingerprint: approver.fingerprint,
			publicKey: toBase64Url(approver.spki),
			label: "MacBook Chrome",
			addedAt: Date.now(),
			role: "admin",
		});
		const approverCh = openBrowserChannel(hub, approver, { label: "MacBook Chrome", pinned: nodeFpHex });
		await approverCh.nextEvent("welcome");

		// 1. Approver creates a confirm_on_approver invite via E2E RPC
		const invite = await approverCh.client.request<Results["clients.pair_create"]>("clients.pair_create", {});
		expect(invite.nodeFingerprint).toBe(nodeFpHex);
		expect("publicUrl" in invite).toBe(false);
		expect(running.daemon.pairTokens.getStatus(invite.pid)?.mode).toBe("confirm_on_approver");

		// 2. Phone connects using the invite
		const phone = await generateIdentity();
		const phoneCh = openBrowserChannel(hub, phone, {
			label: "iPhone Safari",
			pair: { pid: invite.pid, secret: invite.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});

		// Phone receives encrypted hs_wait carrying node-drawn 4-digit checkCode and monotonic remainingMs (never expiresAt!)
		const waitFrame = await phoneCh.hsWait;
		expect(waitFrame.type).toBe("hs_wait");
		expect(waitFrame.pid).toBe(invite.pid);
		expect(waitFrame.checkCode).toMatch(/^[0-9]{4}$/);
		expect(waitFrame.remainingMs).toBeGreaterThan(0);
		expect("expiresAt" in waitFrame).toBe(false);

		// Approver receives encrypted clients.pair_requested with matching 4-digit checkCode
		const reqEvent = await approverCh.nextEvent("clients.pair_requested");
		const phoneCheckCode = await phoneCh.checkCode;
		expect(phoneCheckCode).toMatch(/^[0-9]{4}$/);
		expect(reqEvent.pid).toBe(invite.pid);
		expect(reqEvent.label).toBe("iPhone Safari");
		expect(reqEvent.checkCode).toBe(phoneCheckCode);

		// clients.list includes pairRequests and NEVER leaks secret_b64
		const listed = await approverCh.client.request<Results["clients.list"]>("clients.list", {});
		expect(listed.pairRequests).toEqual([
			expect.objectContaining({ pid: invite.pid, label: "iPhone Safari", checkCode: phoneCheckCode }),
		]);
		expect(JSON.stringify(listed)).not.toContain(invite.secret);

		// 3. Wrong checkCode is rejected without cancelling the waiting request
		const wrongCode = phoneCheckCode === "0000" ? "9999" : "0000";
		const wrongErr = await approverCh.client.requestError("clients.pair_approve", {
			pid: invite.pid,
			checkCode: wrongCode,
		});
		expect(wrongErr.code).toBe("invalid");
		expect(readClients(home).clients.some((c) => c.fingerprint === phone.fingerprint)).toBe(false);

		// 4. Correct checkCode approves, broadcasts resolved, transitions held channel to open, sends welcome
		const approved = await approverCh.client.request<Results["clients.pair_approve"]>("clients.pair_approve", {
			pid: invite.pid,
			checkCode: phoneCheckCode!,
		});
		expect(approved.client.fingerprint).toBe(phone.fingerprint);
		expect(approved.client.role).toBe("admin");

		const resolved = await approverCh.nextEvent("clients.pair_resolved");
		expect(resolved).toEqual({ type: "clients.pair_resolved", pid: invite.pid, outcome: "approved" });

		const phoneWelcome = await phoneCh.nextEvent("welcome");
		expect(phoneWelcome.node).toBe(NODE_ID);
		expect(phoneWelcome.role).toBe("admin");

		// 5. clients.pair_deny closes waiting channel with pair_denied and broadcasts denied
		const denyInvite = await approverCh.client.request<Results["clients.pair_create"]>("clients.pair_create", {});
		const browserDeny = await generateIdentity();
		const denyCh = openBrowserChannel(hub, browserDeny, {
			label: "Stranger",
			pair: { pid: denyInvite.pid, secret: denyInvite.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});
		await denyCh.hsWait;
		await approverCh.nextEvent("clients.pair_requested");
		const denyRes = await approverCh.client.request<Results["clients.pair_deny"]>("clients.pair_deny", { pid: denyInvite.pid });
		expect(denyRes).toEqual({ denied: true });
		expect(await denyCh.hsError).toMatchObject({ code: "pair_denied" });
		expect(await denyCh.closed).toMatchObject({ code: "pair_denied" });
		expect(await approverCh.nextEvent("clients.pair_resolved")).toEqual({
			type: "clients.pair_resolved",
			pid: denyInvite.pid,
			outcome: "denied",
		});
		expect(readClients(home).clients.some((c) => c.fingerprint === browserDeny.fingerprint)).toBe(false);

		// 6. clients.pair_cancel closes waiting channel with pair_denied and broadcasts cancelled
		const cancelInvite = await approverCh.client.request<Results["clients.pair_create"]>("clients.pair_create", {});
		const browserCancel = await generateIdentity();
		const cancelCh = openBrowserChannel(hub, browserCancel, {
			label: "Cancelled Browser",
			pair: { pid: cancelInvite.pid, secret: cancelInvite.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});
		await cancelCh.hsWait;
		await approverCh.nextEvent("clients.pair_requested");
		const cancelRes = await approverCh.client.request<Results["clients.pair_cancel"]>("clients.pair_cancel", {
			pid: cancelInvite.pid,
		});
		expect(cancelRes).toEqual({ cancelled: true });
		expect(await cancelCh.hsError).toMatchObject({ code: "pair_denied" });
		expect(await cancelCh.closed).toMatchObject({ code: "pair_denied" });
		expect(await approverCh.nextEvent("clients.pair_resolved")).toEqual({
			type: "clients.pair_resolved",
			pid: cancelInvite.pid,
			outcome: "cancelled",
		});
	});

	it("cancels invite on two-browser conflict and closes BOTH channels with pair_token_conflict (neither allowed)", async () => {
		const { home, hub, running, nodeFpHex, nodeFpB64 } = await startTestDaemon();

		const approver = await generateIdentity();
		upsertClient(home, {
			fingerprint: approver.fingerprint,
			publicKey: toBase64Url(approver.spki),
			label: "Owner Desktop",
			addedAt: Date.now(),
			role: "admin",
		});
		const approverCh = openBrowserChannel(hub, approver, { label: "Owner Desktop", pinned: nodeFpHex });
		await approverCh.nextEvent("welcome");

		const invite = await approverCh.client.request<Results["clients.pair_create"]>("clients.pair_create", {});

		const browserA = await generateIdentity();
		const browserB = await generateIdentity();

		const chA = openBrowserChannel(hub, browserA, {
			label: "Browser A",
			pair: { pid: invite.pid, secret: invite.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});
		await chA.hsWait;
		await approverCh.nextEvent("clients.pair_requested");

		// Second browser presents the SAME invite while Browser A is waiting_approval
		const chB = openBrowserChannel(hub, browserB, {
			label: "Browser B",
			pair: { pid: invite.pid, secret: invite.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});

		const [errA, closeA, errB, closeB, resolved] = await Promise.all([
			chA.hsError,
			chA.closed,
			chB.hsError,
			chB.closed,
			approverCh.nextEvent("clients.pair_resolved"),
		]);

		expect(errA).toMatchObject({ code: "pair_token_conflict" });
		expect(closeA).toMatchObject({ code: "pair_token_conflict" });
		expect(errB).toMatchObject({ code: "pair_token_conflict" });
		expect(closeB).toMatchObject({ code: "pair_token_conflict" });
		expect(resolved).toEqual({ type: "clients.pair_resolved", pid: invite.pid, outcome: "conflict" });

		// Token is cancelled and NEITHER browser is allowlisted
		expect(running.daemon.pairTokens.getStatus(invite.pid)?.state).toBe("cancelled");
		const allowedFps = readClients(home).clients.map((c) => c.fingerprint);
		expect(allowedFps).not.toContain(browserA.fingerprint);
		expect(allowedFps).not.toContain(browserB.fingerprint);
	});

	it("expires awaiting_approval channel after expiresAt and broadcasts expired", async () => {
		const prevTtl = timing.pairTokenTtlMs;
		timing.pairTokenTtlMs = 250;
		cleanups.push(() => {
			timing.pairTokenTtlMs = prevTtl;
		});

		const { home, hub, running, nodeFpHex, nodeFpB64 } = await startTestDaemon();
		const approver = await generateIdentity();
		const phone = await generateIdentity();
		upsertClient(home, {
			fingerprint: approver.fingerprint,
			publicKey: toBase64Url(approver.spki),
			label: "Owner",
			addedAt: Date.now(),
			role: "admin",
		});
		const approverCh = openBrowserChannel(hub, approver, { label: "Owner", pinned: nodeFpHex });
		await approverCh.nextEvent("welcome");

		const invite = await approverCh.client.request<Results["clients.pair_create"]>("clients.pair_create", {});
		const phoneCh = openBrowserChannel(hub, phone, {
			label: "Phone",
			pair: { pid: invite.pid, secret: invite.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});
		await phoneCh.hsWait;
		await approverCh.nextEvent("clients.pair_requested");

		expect(await phoneCh.hsError).toMatchObject({ code: "pair_token_expired" });
		expect(await phoneCh.closed).toMatchObject({ code: "pair_token_expired" });
		expect(await approverCh.nextEvent("clients.pair_resolved")).toEqual({
			type: "clients.pair_resolved",
			pid: invite.pid,
			outcome: "expired",
		});
		expect(running.daemon.pairTokens.getStatus(invite.pid)?.state).toBe("expired");
		expect(readClients(home).clients.some((c) => c.fingerprint === phone.fingerprint)).toBe(false);
	});

	it("re-arms pair wait expiry timer instead of cancelling if setTimeout fires early relative to performance.now()", async () => {
		const prevTtl = timing.pairTokenTtlMs;
		timing.pairTokenTtlMs = 300;
		cleanups.push(() => {
			timing.pairTokenTtlMs = prevTtl;
		});

		const { home, hub, running, nodeFpHex, nodeFpB64 } = await startTestDaemon();
		const approver = await generateIdentity();
		const phone = await generateIdentity();
		upsertClient(home, {
			fingerprint: approver.fingerprint,
			publicKey: toBase64Url(approver.spki),
			label: "Owner",
			addedAt: Date.now(),
			role: "admin",
		});
		const approverCh = openBrowserChannel(hub, approver, { label: "Owner", pinned: nodeFpHex });
		await approverCh.nextEvent("welcome");

		// Simulate Linux/libuv timer firing early before performance.now() reaches expiresMono.
		const realSetTimeout = globalThis.setTimeout;
		let shortenedOnce = false;
		const wrappedSetTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
			if (!shortenedOnce && typeof delay === "number" && delay >= 100 && delay <= 350) {
				shortenedOnce = true;
				return realSetTimeout(fn, Math.max(1, delay - 50), ...args);
			}
			return realSetTimeout(fn, delay, ...args);
		}) as typeof setTimeout;
		globalThis.setTimeout = wrappedSetTimeout;
		cleanups.push(() => {
			globalThis.setTimeout = realSetTimeout;
		});

		const invite = await approverCh.client.request<Results["clients.pair_create"]>("clients.pair_create", {});
		const phoneCh = openBrowserChannel(hub, phone, {
			label: "Phone",
			pair: { pid: invite.pid, secret: invite.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});
		await phoneCh.hsWait;
		await approverCh.nextEvent("clients.pair_requested");

		expect(shortenedOnce).toBe(true);
		expect(await phoneCh.hsError).toMatchObject({ code: "pair_token_expired" });
		expect(await phoneCh.closed).toMatchObject({ code: "pair_token_expired" });
		expect(await approverCh.nextEvent("clients.pair_resolved")).toEqual({
			type: "clients.pair_resolved",
			pid: invite.pid,
			outcome: "expired",
		});
		expect(running.daemon.pairTokens.getStatus(invite.pid)?.state).toBe("expired");
	});

	it("ends all in-memory pair tokens on a node daemon restart while preserving enrolled clients", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());

		// Boot #1: create two direct tokens, consume one
		const first = await startTestDaemon({ home });
		const unusedDirect = first.running.daemon.pairTokens.createDirect();
		const usedDirect = first.running.daemon.pairTokens.createDirect();
		const browser1 = await generateIdentity();
		const ch1 = openBrowserChannel(first.hub, browser1, {
			label: "Before Restart",
			pair: { pid: usedDirect.pid, secret: usedDirect.secret, expectedNodeFingerprintB64: first.nodeFpB64 },
		});
		await ch1.nextEvent("welcome");
		await first.running.stop("restart-test");
		await first.hub.close();

		// Boot #2 against the SAME $PIKA_NODE_HOME (fresh in-memory PairTokens)
		const second = await startTestDaemon({ home });
		const browser2 = await generateIdentity();

		// Both previously used and previously unused tokens are gone after restart -> pair_token_invalid
		const chReplay = openBrowserChannel(second.hub, browser2, {
			label: "Replay After Restart",
			pair: { pid: usedDirect.pid, secret: usedDirect.secret, expectedNodeFingerprintB64: second.nodeFpB64 },
		});
		expect(await chReplay.hsError).toMatchObject({ code: "pair_token_invalid" });
		expect(await chReplay.closed).toMatchObject({ code: "pair_token_invalid" });

		const chUnused = openBrowserChannel(second.hub, browser2, {
			label: "Unused After Restart",
			pair: { pid: unusedDirect.pid, secret: unusedDirect.secret, expectedNodeFingerprintB64: second.nodeFpB64 },
		});
		expect(await chUnused.hsError).toMatchObject({ code: "pair_token_invalid" });
		expect(await chUnused.closed).toMatchObject({ code: "pair_token_invalid" });
		expect(readClients(home).clients.some((c) => c.fingerprint === browser2.fingerprint)).toBe(false);
		// Previously enrolled browser1 stays allowed across restart
		expect(readClients(home).clients.some((c) => c.fingerprint === browser1.fingerprint)).toBe(true);
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 2. In-memory PairTokens state machine, monotonic clock, races, cap, and N-1 rollback safety

describe("in-memory PairTokens state machine, monotonic expiry, cap, and N-1 rollback safety", () => {
	it("enforces max active direct cap of 8, single confirm invite, monotonic expiry, and atomic races", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		let mono = 1_000;
		const tokens = new PairTokens(() => mono);

		// Create 10 direct tokens -> oldest 2 evicted (cancelled), newest 8 remain open
		const created = [];
		for (let i = 0; i < LIMITS.maxActivePairTokens + 2; i++) {
			mono += 10;
			created.push(tokens.createDirect());
		}
		expect(tokens.getStatus(created[0]!.pid)?.state).toBe("cancelled");
		expect(tokens.getStatus(created[1]!.pid)?.state).toBe("cancelled");
		for (let i = 2; i < created.length; i++) {
			expect(tokens.getStatus(created[i]!.pid)?.state).toBe("open");
		}

		// Race: two browsers call consumeOrWait concurrently on a single direct token -> strictly ONE succeeds
		const raceDirect = tokens.createDirect();
		const th1 = randomBytes(32);
		const th2 = randomBytes(32);
		const secretBytes = fromBase64Url(raceDirect.secret)!;
		const proof1 = await computePairProof(secretBytes, th1);
		const proof2 = await computePairProof(secretBytes, th2);
		expect(await verifyPairProof(secretBytes, th1, proof1)).toBe(true);

		const id1 = await generateIdentity();
		const id2 = await generateIdentity();
		const [r1, r2] = await Promise.all([
			tokens.consumeOrWait({
				pid: raceDirect.pid,
				proof: proof1,
				th: th1,
				clientFingerprint: id1.fingerprint,
				clientPublicKey: toBase64Url(id1.spki),
				clientLabel: "Racer 1",
				onAllow: (entry) => upsertClient(home, entry),
			}),
			tokens.consumeOrWait({
				pid: raceDirect.pid,
				proof: proof2,
				th: th2,
				clientFingerprint: id2.fingerprint,
				clientPublicKey: toBase64Url(id2.spki),
				clientLabel: "Racer 2",
				onAllow: (entry) => upsertClient(home, entry),
			}),
		]);
		const kinds = [r1.kind, r2.kind].sort();
		expect(kinds).toEqual(["allowed", "error"]);
		const errRes = r1.kind === "error" ? r1 : r2;
		expect(errRes).toEqual({ kind: "error", code: "pair_token_used" });

		// Confirm invite: open -> waiting (drawn random 4 digits) -> conflict
		const { token: raceConfirm } = tokens.createConfirm();
		const cSecret = fromBase64Url(raceConfirm.secret)!;
		const cTh1 = randomBytes(32);
		const cTh2 = randomBytes(32);
		const cProof1 = await computePairProof(cSecret, cTh1);

		const w1 = await tokens.consumeOrWait({
			pid: raceConfirm.pid,
			proof: cProof1,
			th: cTh1,
			clientFingerprint: id1.fingerprint,
			clientPublicKey: toBase64Url(id1.spki),
			clientLabel: "Phone 1",
			onAllow: (entry) => upsertClient(home, entry),
		});
		expect(w1.kind).toBe("waiting");
		const drawnCode = w1.kind === "waiting" ? w1.checkCode : "";
		expect(drawnCode).toMatch(/^[0-9]{4}$/);
		expect(tokens.listPendingRequests().some((r) => r.pid === raceConfirm.pid && r.checkCode === drawnCode)).toBe(true);

		// Two requests with IDENTICAL transcript inputs get independent random digits (not derived from `th`).
		const sameTh = new Uint8Array(32).fill(0x42);
		const drawnSet = new Set<string>();
		for (let i = 0; i < 8; i++) {
			const { token: inv } = tokens.createConfirm();
			const proof = await computePairProof(fromBase64Url(inv.secret)!, sameTh);
			const res = await tokens.consumeOrWait({
				pid: inv.pid,
				proof,
				th: sameTh,
				clientFingerprint: id1.fingerprint,
				clientPublicKey: toBase64Url(id1.spki),
				clientLabel: `Phone ${i}`,
				onAllow: (entry) => upsertClient(home, entry),
			});
			expect(res.kind).toBe("waiting");
			if (res.kind === "waiting") {
				expect(res.checkCode).toMatch(/^[0-9]{4}$/);
				expect(res.remainingMs).toBeGreaterThan(0);
				drawnSet.add(res.checkCode);
			}
		}
		expect(drawnSet.size).toBeGreaterThan(1);

		// Re-create confirm invite to verify conflict + approval rejection after conflict
		const { token: raceConfirm2 } = tokens.createConfirm();
		const c2Secret = fromBase64Url(raceConfirm2.secret)!;
		const w1b = await tokens.consumeOrWait({
			pid: raceConfirm2.pid,
			proof: await computePairProof(c2Secret, cTh1),
			th: cTh1,
			clientFingerprint: id1.fingerprint,
			clientPublicKey: toBase64Url(id1.spki),
			clientLabel: "Phone 1",
			onAllow: (entry) => upsertClient(home, entry),
		});
		expect(w1b.kind).toBe("waiting");
		const w1bCode = w1b.kind === "waiting" ? w1b.checkCode : "";

		const w2 = await tokens.consumeOrWait({
			pid: raceConfirm2.pid,
			proof: await computePairProof(c2Secret, cTh2),
			th: cTh2,
			clientFingerprint: id2.fingerprint,
			clientPublicKey: toBase64Url(id2.spki),
			clientLabel: "Phone 2",
			onAllow: (entry) => upsertClient(home, entry),
		});
		expect(w2).toMatchObject({ kind: "conflict", previousFp: id1.fingerprint });
		expect(() => tokens.approve(raceConfirm2.pid, w1bCode, (entry) => upsertClient(home, entry))).toThrow(/cancelled/);

		// Monotonic expiry & cancel transitions
		const { token: expTok } = tokens.createConfirm();
		const eSecret = fromBase64Url(expTok.secret)!;
		const eTh = randomBytes(32);
		const eProof = await computePairProof(eSecret, eTh);
		const ew = await tokens.consumeOrWait({
			pid: expTok.pid,
			proof: eProof,
			th: eTh,
			clientFingerprint: id1.fingerprint,
			clientPublicKey: toBase64Url(id1.spki),
			clientLabel: "Expiring Phone",
			onAllow: (entry) => upsertClient(home, entry),
		});
		expect(ew.kind).toBe("waiting");
		mono += timing.pairTokenTtlMs + 1;
		expect(tokens.expire(expTok.pid)).toBe(true);
		expect(tokens.cancel(expTok.pid).changed).toBe(false);
	});

	it("keeps PRAGMA user_version = 1 with ZERO pair_tokens table and preserves legacy clients add and N-1 rollback allowlist", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const legacyClient = await generateIdentity();
		const seedDb = openNodeDb(home.db);
		seedDb
			.prepare("INSERT INTO clients (fingerprint, public_key, label, added_at, role, extras_json) VALUES (?, ?, ?, ?, ?, ?)")
			.run(legacyClient.fingerprint, toBase64Url(legacyClient.spki), "Legacy Browser", 1_700_000_000_000, "admin", '{"futureField":true}');
		seedDb.close();

		const upgraded = openNodeDb(home.db);
		const verRow = upgraded.prepare("PRAGMA user_version").get() as { user_version: number };
		// RFC-015: fresh/pre-activation boot stays strictly additive at user_version = 1 (v2 commits only with first Cloud controller).
		expect(verRow.user_version).toBe(1);
		expect(upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pair_tokens'").get()).toBeUndefined();
		upgraded.close();

		// Legacy flow (no hs3.pair -> addPending -> allowPending) still works end-to-end
		const { hub, running, nodeFpHex } = await startTestDaemon({ home });
		running.daemon.pairTokens.createDirect();
		const clients = readClients(home).clients;
		expect(clients).toHaveLength(1);
		expect(clients[0]).toMatchObject({
			fingerprint: legacyClient.fingerprint,
			label: "Legacy Browser",
			futureField: true,
		});

		const legacyNew = await generateIdentity();
		const firstAttempt = openBrowserChannel(hub, legacyNew, { label: "Old Web UI", pinned: nodeFpHex });
		expect(await firstAttempt.hsError).toEqual({ code: "client_not_allowed", fingerprint: legacyNew.fingerprint });
		expect(await firstAttempt.closed).toMatchObject({ code: "client_not_allowed" });
		expect(readPending(home).some((p) => p.fingerprint === legacyNew.fingerprint)).toBe(true);

		const added = allowPending(home, legacyNew.fingerprint.slice(0, 24));
		expect(added.fingerprint).toBe(legacyNew.fingerprint);

		const secondAttempt = openBrowserChannel(hub, legacyNew, { label: "Old Web UI", pinned: nodeFpHex });
		const welcome = await secondAttempt.nextEvent("welcome");
		expect(welcome.node).toBe(NODE_ID);
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 3. CLI `pika-node pair` & `join` agent-session guard and exit modes

describe("pika-node pair CLI & agent-session safety guard", () => {
	function memStream(isTTY: boolean): { stream: { write: (s: string) => boolean; isTTY: boolean }; text: () => string } {
		let buf = "";
		return {
			stream: {
				isTTY,
				write: (s: string) => {
					buf += s;
					return true;
				},
			},
			text: () => buf,
		};
	}

	it("refuses inside agent sessions and non-TTY without creating any token, unless --print-link is passed", async () => {
		const { home } = await startTestDaemon();

		for (const envVar of ["PIKA_AGENT_SESSION", "PI_CODING_AGENT", "ORCA_SESSION_ID", "CLAUDECODE", "CODEX_CI", "CURSOR_AGENT"]) {
			const guard = checkPairLinkGuard({
				env: { [envVar]: "1" },
				stdoutIsTTY: true,
				stdinIsTTY: true,
				printLink: false,
			});
			expect(guard.ok).toBe(false);
		}

		// Refuses in agent session: exit 1, NO link printed
		const out1 = memStream(true);
		const err1 = memStream(true);
		const code1 = await runPairCommand(home, [], {
			env: { PIKA_AGENT_SESSION: "1" },
			stdout: out1.stream,
			stderr: err1.stream,
			stdinIsTTY: true,
		});
		expect(code1).toBe(1);
		expect(out1.text()).toBe("");
		expect(err1.text()).toMatch(/refused inside an agent session/i);

		// Refuses without TTY: exit 1, NO link printed
		const out2 = memStream(false);
		const err2 = memStream(false);
		const code2 = await runPairCommand(home, [], {
			env: {},
			stdout: out2.stream,
			stderr: err2.stream,
			stdinIsTTY: false,
		});
		expect(code2).toBe(1);
		expect(out2.text()).toBe("");
		expect(err2.text()).toMatch(/refused without an interactive/i);

		// join helper also refuses in agent session / non-TTY
		const joinOut = memStream(false);
		const joinSkip = await maybePrintJoinPairLink(home, {
			nodeId: NODE_ID,
			origin: PUBLIC_URL,
			printLink: false,
			env: { PIKA_AGENT_SESSION: "1" },
			stdout: joinOut.stream,
			stdinIsTTY: false,
		});
		expect(joinSkip.printed).toBe(false);
		expect(joinOut.text()).toContain("pika-node pair");
		expect(joinOut.text()).not.toContain("/pair/");

		// join helper prints link in human TTY by asking the running daemon over its socket
		const joinTtyOut = memStream(true);
		const joinOk = await maybePrintJoinPairLink(home, {
			nodeId: NODE_ID,
			origin: PUBLIC_URL,
			printLink: false,
			env: {},
			stdout: joinTtyOut.stream,
			stdinIsTTY: true,
		});
		expect(joinOk.printed).toBe(true);
		expect(joinOk.link).toContain(`${PUBLIC_URL}/pair/${NODE_ID}#`);
		expect(parsePairLink(joinOk.link!)?.pid).toBe(joinOk.pid);
	});

	it("prints link & QR, auto-opens pair link directly, and exits cleanly on used (0), SIGINT (130), and expiry (1)", async () => {
		const { home, hub, running, nodeFpB64 } = await startTestDaemon();

		// 1. Exit 0 on `used` + GUI auto-open + --qr
		const opened: Array<{ cmd: string; args: string[] }> = [];
		const outUsed = memStream(true);
		const errUsed = memStream(true);
		const usedPromise = runPairCommand(home, ["--qr"], {
			env: {},
			platform: "darwin",
			stdout: outUsed.stream,
			stderr: errUsed.stream,
			stdinIsTTY: true,
			openUrl: (cmd, args) => opened.push({ cmd, args }),
			pollIntervalMs: 20,
			onSigint: () => () => {},
		});

		await until(() => outUsed.text().includes(`${hub.url}/pair/${NODE_ID}#`), 3_000, "pair link printed");
		const printedLink = outUsed
			.text()
			.split("\n")
			.find((l) => l.startsWith(`${hub.url}/pair/`))!;
		const parsed = parsePairLink(printedLink)!;
		expect(parsed.nodeFingerprintB64).toBe(nodeFpB64);
		expect(outUsed.text()).toMatch(/[█▀▄]/); // QR rendered
		expect(opened).toHaveLength(1);
		expect(opened[0]!.cmd).toBe("open");
		expect(opened[0]!.args).toEqual([printedLink]);

		// Consume the token as a real browser over Link
		const browser = await generateIdentity();
		const ch = openBrowserChannel(hub, browser, {
			label: "Firefox on macOS",
			pair: { pid: parsed.pid, secret: parsed.secret, expectedNodeFingerprintB64: nodeFpB64 },
		});
		await ch.nextEvent("welcome");

		expect(await usedPromise).toBe(0);
		expect(outUsed.text()).toContain(
			`Connected: Firefox on macOS (remove anytime with: pika-node clients remove ${browser.fingerprint.slice(0, 20)})`,
		);

		// 2. Exit 130 on SIGINT + cancels token in daemon memory (with --print-link in agent session, no auto-open)
		const openedSigint: string[] = [];
		let triggerSigint: (() => void) | undefined;
		const outSig = memStream(false);
		const errSig = memStream(false);
		const sigPromise = runPairCommand(home, ["--print-link"], {
			env: { PIKA_AGENT_SESSION: "1" },
			platform: "darwin",
			stdout: outSig.stream,
			stderr: errSig.stream,
			stdinIsTTY: false,
			openUrl: (cmd) => openedSigint.push(cmd),
			pollIntervalMs: 20,
			onSigint: (handler) => {
				triggerSigint = handler;
				return () => {};
			},
		});
		await until(() => Boolean(triggerSigint) && outSig.text().includes("/pair/"), 3_000, "sigint handler ready");
		const sigLink = outSig
			.text()
			.split("\n")
			.find((l) => l.startsWith(`${hub.url}/pair/`))!;
		const sigPid = parsePairLink(sigLink)!.pid;
		expect(openedSigint).toEqual([]);
		triggerSigint!();
		expect(await sigPromise).toBe(130);
		expect(running.daemon.pairTokens.getStatus(sigPid)?.state).toBe("cancelled");

		// 3. Exit 1 on expiry (short monotonic TTL)
		const prevTtl = timing.pairTokenTtlMs;
		timing.pairTokenTtlMs = 80;
		cleanups.push(() => {
			timing.pairTokenTtlMs = prevTtl;
		});
		const outExp = memStream(true);
		const errExp = memStream(true);
		const expPromise = runPairCommand(home, ["--no-open"], {
			env: {},
			platform: "darwin",
			stdout: outExp.stream,
			stderr: errExp.stream,
			stdinIsTTY: true,
			pollIntervalMs: 20,
			onSigint: () => () => {},
		});
		expect(await expPromise).toBe(1);
		expect(outExp.text()).toContain("Link expired; nothing was connected.");
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 4. Transcript & diagnostics redaction BEFORE leaving the machine (Requirement 1)

describe("client-side pair link redaction before anything leaves the machine", () => {
	it("scrubs pair links from inline JSONL lines, oversized staged lines, Herder goalMd/planMd, and diagnostics BEFORE upload", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		const identity = await loadIdentity(home);
		const nodeFpB64 = fingerprintHexToBase64Url(identity.fingerprint)!;
		const token = new PairTokens().createDirect();
		const secretUrl = formatPairLink({
			origin: PUBLIC_URL,
			nodeId: NODE_ID,
			pid: token.pid,
			secret: token.secret,
			nodeFingerprintB64: nodeFpB64,
		});
		const bareFragment = `#${token.pid}.${token.secret}.${nodeFpB64}`;

		// Diagnostics redaction
		const diagRedacted = redactSecrets(`opened ${secretUrl} and bare ${bareFragment}`);
		expect(diagRedacted).not.toContain(token.secret);
		expect(diagRedacted).not.toContain(token.pid);
		expect(diagRedacted).toContain(`/pair/${NODE_ID}#[REDACTED]`);
		expect(diagRedacted).toContain("bare #[REDACTED]");

		// IngestService redaction over a captured server transport
		const batches: Array<{ streams: IngestStreamWire[] }> = [];
		const stagedBodies: Array<{ req: StageLineRequest; bodyText: string; sha256: string }> = [];
		const serverStreamLengths = new Map<string, number>();

		const transport: IngestTransport = {
			async postBatch(_url, _tok, body) {
				const payload = JSON.parse(gunzipSync(body).toString("utf8")) as { streams: IngestStreamWire[] };
				batches.push(payload);
				const streams: Record<string, { length: number }> = {};
				for (const s of payload.streams) {
					const cur = serverStreamLengths.get(s.key) ?? 0;
					expect(s.offset).toBe(cur);
					let end = s.offset;
					for (const line of s.lines) end += Buffer.byteLength(line, "utf8") + 1;
					for (const ref of s.stagedLines ?? []) end += ref.rawBytes;
					serverStreamLengths.set(s.key, end);
					streams[s.key] = { length: end };
				}
				return { status: 200, text: JSON.stringify({ streams }) };
			},
			async stageLine(req) {
				const buf = req.body ?? Buffer.alloc(0);
				const sha = createHash("sha256").update(buf).digest("hex");
				expect(req.rawBytes).toBe(buf.length);
				stagedBodies.push({ req, bodyText: buf.toString("utf8"), sha256: sha });
				return {
					status: 200,
					text: JSON.stringify({ stagedKey: `staged/${sha}`, sha256: sha, rawBytes: buf.length }),
					computedSha256: sha,
				};
			},
		};

		const cred = `pkn_${randomBytes(32).toString("base64url")}`;
		const ingest = new IngestService({
			dir: join(home.home, "pika"),
			getServer: () => ({ url: PUBLIC_URL, credential: cred }),
			transport,
			stageLineThresholdBytes: 256,
			maxStagedLineBytes: 8_192,
			scanIntervalMs: 60_000,
		});
		cleanups.push(() => ingest.stop());

		// 1. Inline session JSONL line containing a leaked pair link, followed by a second normal line
		const sessionFile = join(home.agentSessions, "sess-leak.jsonl");
		const leakLine = JSON.stringify({ type: "message", text: `Run link: ${secretUrl}` });
		const followLine = JSON.stringify({ type: "message", text: "after leak" });
		writeFileSync(sessionFile, `${leakLine}\n`, "utf8");

		await ingest.openStream({ key: "session:leak", kind: "session", path: sessionFile });
		await ingest.flush();

		// Append another line after redaction shrunk wireOffset vs disk offset -> must NOT gap or split mid-line!
		appendFileSync(sessionFile, `${followLine}\n`, "utf8");
		await ingest.flush();

		// 2. Oversized staged line (> 256 B threshold) containing a leaked pair link
		const bigLeakLine = JSON.stringify({ type: "message", pad: "a".repeat(300), leak: secretUrl });
		appendFileSync(sessionFile, `${bigLeakLine}\n`, "utf8");
		await ingest.flush();

		// 3. Herder goal.md and plan.md containing leaked pair links
		const herderDir = join(ws.dir, "herder-leak");
		mkdirSync(herderDir, { recursive: true });
		const journalPath = join(herderDir, "journal.jsonl");
		const goalPath = join(herderDir, "goal.md");
		const planPath = join(herderDir, "plan.md");
		writeFileSync(journalPath, "", "utf8");
		writeFileSync(goalPath, `Goal with leaked link ${secretUrl}\n`, "utf8");
		writeFileSync(planPath, `Plan with bare fragment ${bareFragment}\n`, "utf8");
		ingest.herderRun({ runId: "run_leak", journalPath, goalPath, planPath });
		await ingest.flush();

		// Assert the secret NEVER appeared in ANY uploaded batch or staged PUT body!
		const allBatchesJson = JSON.stringify(batches);
		expect(allBatchesJson).not.toContain(token.secret);
		expect(allBatchesJson).not.toContain(token.pid);
		expect(allBatchesJson).toContain(`/pair/${NODE_ID}#[REDACTED]`);
		expect(allBatchesJson).toContain("#[REDACTED]");
		expect(allBatchesJson).toContain("after leak");

		expect(stagedBodies).toHaveLength(1);
		expect(stagedBodies[0]!.bodyText).not.toContain(token.secret);
		expect(stagedBodies[0]!.bodyText).not.toContain(token.pid);
		expect(stagedBodies[0]!.bodyText).toContain(`/pair/${NODE_ID}#[REDACTED]`);
	});
});
