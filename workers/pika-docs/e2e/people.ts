/** Who talks to the edge in these tests: owners with a cookie or a token, nodes, and the browser's document client. */
import { createHash, randomBytes, webcrypto } from "node:crypto";
import type { DocumentsClient } from "@pika/documents";
import { createDocumentsClient, createHttpRemote, createMemoryLocalStore } from "@pika/documents/browser";
import { generateIdentity, toBase64Url } from "@pika/protocol";
import WebSocket from "ws";

export type Headers = Record<string, string>;
/** `base` is the address of a tenant, such as `http://127.0.0.1:1234/u/alice`. */
export interface Caller {
	base: string;
	headers: Headers;
}

export async function send(who: Caller, method: string, path: string, body?: unknown, headers: Headers = {}): Promise<Response> {
	const raw = body instanceof Uint8Array;
	return fetch(who.base + path, {
		method,
		redirect: "manual",
		headers: { ...(body !== undefined && !raw && { "content-type": "application/json" }), ...who.headers, ...headers },
		...(body !== undefined && { body: raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body) }),
	});
}
export async function ask<T = Record<string, unknown>>(who: Caller, method: string, path: string, body?: unknown, headers?: Headers): Promise<{ status: number; headers: globalThis.Headers; body: T }> {
	const response = await send(who, method, path, body, headers);
	const text = await response.text();
	return { status: response.status, headers: response.headers, body: (text && response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text) as T };
}
async function must<T>(status: number, answer: Promise<{ status: number; body: T }>): Promise<T> {
	const { status: got, body } = await answer;
	if (got !== status) throw new Error(`expected ${status}, got ${got}: ${JSON.stringify(body)}`);
	return body;
}

/** Signs in with the password. A browser sends its cookie together with the page's origin. */
export async function signIn(base: string, password: string): Promise<Caller> {
	const origin = new URL(base).origin;
	const response = await send({ base, headers: { origin } }, "POST", "/api/v1/login", { password });
	await response.arrayBuffer();
	const cookie = response.headers.get("set-cookie")?.split(";")[0];
	if (response.status !== 200 || !cookie) throw new Error(`signing in answered ${response.status}`);
	return { base, headers: { cookie, origin } };
}

/** Gets a `pko_` token the way a desktop app does: a page the owner approves, then a code exchanged for the token. */
export async function ownerToken(owner: Caller): Promise<Caller> {
	const verifier = randomBytes(32).toString("base64url");
	const query = new URLSearchParams({
		response_type: "code",
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
		redirect_uri: "http://127.0.0.1:45123/callback",
		state: "state",
		client_name: "e2e",
	});
	const path = `/auth/client/authorize?${query}`;
	const page = await (await send(owner, "GET", path)).text();
	const csrf = /name=["']csrf_token["'][^>]*value=["']([^"']+)/i.exec(page)?.[1];
	if (!csrf) throw new Error(`the page to approve has no CSRF token: ${page.slice(0, 300)}`);
	const approved = await fetch(owner.base + path, {
		method: "POST",
		redirect: "manual",
		headers: { ...owner.headers, "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ approve: "1", csrf_token: csrf }).toString(),
	});
	await approved.arrayBuffer();
	const code = new URL(approved.headers.get("location") ?? "invalid:").searchParams.get("code");
	const { token } = await must(
		200,
		ask<{ token: string }>({ base: owner.base, headers: {} }, "POST", "/auth/clients/token", { code, code_verifier: verifier, redirect_uri: "http://127.0.0.1:45123/callback" }),
	);
	return { base: owner.base, headers: { authorization: `Bearer ${token}` } };
}

export interface Node extends Caller {
	id: string;
	publicKey: string;
}
/** Joins a node with a ticket and a proof of its key (docs/specs/NODE.md), which gives a real `pkn_` credential. */
export async function joinNode(owner: Caller, name: string, access: { readAccess?: boolean; documentAccess?: boolean }): Promise<Node> {
	const { ticket } = await must(201, ask<{ ticket: string }>(owner, "POST", "/api/v1/nodes/join-tickets", { name }));
	const secret = ticket.split(".")[0]!;
	const identity = await generateIdentity();
	const digest = createHash("sha256").update("pika-node/1 join").update(secret).update(identity.spki).digest();
	const signature = await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, identity.privateKey, digest);
	const publicKey = toBase64Url(identity.spki);
	const joined = await must(
		200,
		ask<{ nodeId: string; credential: string }>({ base: owner.base, headers: {} }, "POST", "/api/node/join", {
			ticket: secret,
			nodePublicKey: publicKey,
			signature: toBase64Url(new Uint8Array(signature)),
			name,
		}),
	);
	if (Object.keys(access).length > 0) await must(200, ask(owner, "PATCH", `/api/v1/nodes/${joined.nodeId}`, access));
	return { base: owner.base, headers: { authorization: `Bearer ${joined.credential}` }, id: joined.nodeId, publicKey };
}

/** A node on its real connection `/api/node/ws`: says hello, offers one session, and confirms what it receives. */
export async function connectNode(node: Node, sessionId: string): Promise<{ messages: { text: string }[]; close(): Promise<void> }> {
	const socket = new WebSocket(`${node.base.replace(/^http/, "ws")}/api/node/ws`, { headers: node.headers });
	const frames: Record<string, unknown>[] = [];
	const messages: { text: string }[] = [];
	const tell = (frame: object) => socket.send(JSON.stringify(frame));
	socket.on("message", (data) => {
		const frame = JSON.parse(data.toString()) as Record<string, unknown>;
		frames.push(frame);
		if (frame.type === "message" && frame.toSessionId === sessionId) {
			messages.push({ text: String(frame.text) });
			tell({ type: "ack", sessionId, messageId: frame.messageId });
		}
	});
	await new Promise<void>((resolve, reject) => {
		socket.once("open", resolve);
		socket.once("error", reject);
	});
	const got = (type: string) => until(() => frames.some((frame) => frame.type === type), `${type}, got ${JSON.stringify(frames)}`);
	tell({ type: "hello", protocolVersions: [1], nodeVersion: "e2e", publicKey: node.publicKey, host: "e2e" });
	await got("welcome");
	tell({ type: "session.upsert", sessions: [{ sessionId, name: "Ada", cwd: "/tmp/e2e", project: "e2e" }] });
	await got("session.upsert.ok");
	return {
		messages,
		async close() {
			const closed = new Promise((resolve) => socket.once("close", resolve));
			socket.close(1000);
			await closed;
		},
	};
}

/** Status of a WebSocket handshake; 101 when it was accepted. */
export function handshake(who: Caller, path: string, headers: Headers = {}): Promise<number> {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(who.base.replace(/^http/, "ws") + path, { headers: { ...who.headers, ...headers } });
		socket.once("open", () => {
			socket.terminate();
			resolve(101);
		});
		socket.once("unexpected-response", (request, response) => {
			response.resume();
			request.destroy();
			resolve(response.statusCode ?? 0);
		});
		socket.once("error", reject);
	});
}

/** The client of the web app, with the credentials a browser would add by itself. */
export function clientOf(who: Caller): DocumentsClient {
	const remote = createHttpRemote({
		url: (path) => who.base + path,
		webSocketUrl: (path) => who.base.replace(/^http/, "ws") + path,
		fetch: (url, init) => fetch(url, { ...init, headers: { ...(init?.headers as Headers), ...who.headers } }),
		createWebSocket: (url) => {
			const socket = new WebSocket(url, { headers: who.headers });
			// `close` follows and is what the client listens to; without a listener, Node would end the process.
			socket.on("error", () => {});
			return socket as unknown as globalThis.WebSocket;
		},
	});
	return createDocumentsClient({ remote, local: createMemoryLocalStore(), reconnectMs: () => 100 });
}

export async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 15_000;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 25));
	}
}
