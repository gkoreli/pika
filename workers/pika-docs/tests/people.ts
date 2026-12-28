/** Who talks to the Worker in these tests, and what they can do to its objects. */
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach } from "vitest";
import type { AgentRef, DocumentSession, DocumentsClient, DocumentSummary } from "@pika/documents";
import { createDocumentsClient, createHttpRemote, createMemoryLocalStore } from "@pika/documents/browser";
import { HEADER_AUTH, HEADER_SCOPE, sign } from "../src/auth.ts";
import type { Env } from "../src/env.ts";
import { documentName } from "../src/names.ts";

export const bindings = env as unknown as Env;
export const worker = (exports as unknown as { default: Fetcher }).default;
export const SECRET = "test-secret-of-this-suite";
export const sessions: DocumentSession[] = [];
afterEach(() => {
	for (const session of sessions.splice(0)) session.close();
});

let tenants = 0;
export const newTenant = () => `tenant-${++tenants}`;

/** What pika-edge does after it has authenticated somebody. */
export async function call(uid: string, scope: string, path: string, init: RequestInit = {}): Promise<Response> {
	const url = new URL(`https://pika-docs.internal/u/${encodeURIComponent(uid)}${path}`);
	const headers = new Headers(init.headers as HeadersInit);
	headers.set(HEADER_SCOPE, scope);
	headers.set(HEADER_AUTH, await sign(SECRET, { uid, scope, method: init.method ?? "GET", target: url.pathname + url.search, timestampMs: Date.now() }));
	return worker.fetch(new Request(url, { ...init, headers }));
}

/** The real browser client on the real Worker. Only the socket of the handshake is handed over by hand. */
export function ownerOf(uid: string): DocumentsClient {
	const path = (address: string) => address.replace(/^owner:\/api\/v1/, "");
	const remote = createHttpRemote({
		url: (p) => `owner:${p}`,
		webSocketUrl: (p) => `owner:${p}`,
		fetch: (address, init) => call(uid, "owner", path(address), init),
		createWebSocket: (address) => {
			const target = new EventTarget();
			let socket: WebSocket | undefined;
			const fake = {
				readyState: 0,
				binaryType: "arraybuffer",
				onopen: null as (() => void) | null,
				onmessage: null as ((e: { data: unknown }) => void) | null,
				onclose: null as ((e: { code: number; reason: string }) => void) | null,
				send: (data: string | Uint8Array) => socket?.send(data),
				close: (code?: number) => {
					fake.readyState = 3;
					socket?.close(code);
				},
			};
			void call(uid, "owner", path(address), { headers: { upgrade: "websocket" } }).then((response) => {
				socket = response.webSocket ?? undefined;
				if (!socket) return fake.onclose?.({ code: 1006, reason: String(response.status) });
				socket.binaryType = "arraybuffer";
				socket.addEventListener("message", ({ data }) => fake.onmessage?.({ data }));
				socket.addEventListener("close", ({ code, reason }) => {
					fake.readyState = 3;
					fake.onclose?.({ code, reason });
				});
				socket.accept();
				fake.readyState = 1;
				fake.onopen?.();
			});
			return Object.assign(target, fake, { constructor: WebSocket }) && (fake as unknown as WebSocket);
		},
	});
	return createDocumentsClient({ remote, local: createMemoryLocalStore(), reconnectMs: () => 20 });
}

export const ada = { sessionId: "session-ada", name: "Ada" };
export const bob = { sessionId: "session-bob", name: "Bob" };
export async function agent<T = Record<string, unknown>>(uid: string, who: Pick<AgentRef, "sessionId" | "name">, path: string, body: object, scope = "node:node_1"): Promise<{ status: number; body: T }> {
	const response = await call(uid, scope, path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent: who, ...body }) });
	return { status: response.status, body: (await response.json()) as T };
}
let calls = 0;
export const edit = (uid: string, who: typeof ada, id: string, ...ops: object[]) =>
	agent<{ change: { id: string }; output: string }>(uid, who, `/documents/${id}/edit`, { turnId: "turn-1", requestId: `call|${++calls}`, ops });

export async function until(check: () => boolean | Promise<boolean>, what = "condition"): Promise<void> {
	for (let i = 0; i < 500; i++) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(`timed out waiting for ${what}`);
}
export async function create(client: DocumentsClient, source = ""): Promise<DocumentSummary> {
	return client.create({ type: "text", title: "Plan", idempotencyKey: crypto.randomUUID(), source });
}
export async function open(client: DocumentsClient, id: string): Promise<DocumentSession> {
	const session = client.open(id);
	sessions.push(session);
	await until(() => session.connection.get().state === "live", "live");
	return session;
}
export const body = (s: DocumentSession) => s.doc.getText("body");
export const type = (s: DocumentSession, at: number, text: string) => s.doc.transact(() => body(s).insert(at, text), s.localOrigin);
export const objectOf = async (uid: string, id: string) => bindings.DOCUMENT_DO.getByName(await documentName(uid, id));
/** Stops the object and its memory, as an eviction does. The next call loads it from storage. */
export async function evict(uid: string, id: string): Promise<void> {
	await runInDurableObject(await objectOf(uid, id), (_object, state) => state.abort("evicted by the test")).catch(() => {});
}
