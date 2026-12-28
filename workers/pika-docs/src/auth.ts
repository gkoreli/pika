/**
 * Requests come only from pika-edge and pika-conv through service bindings, after those checked who is asking.
 * The signature binds that answer (tenant and scope) to the request. Same bytes as crates/pika-backend/src/docs_auth.rs.
 */
import type { Env } from "./env.ts";

export const HEADER_SCOPE = "X-Pika-Docs-Scope";
export const HEADER_AUTH = "X-Pika-Docs-Auth";
const MAX_SKEW_MS = 300_000;

/** `owner`, `node:<nodeId>` for the agents of one node, or `conversation:<conversationId>`. */
export type Scope = { kind: "owner" } | { kind: "node"; nodeId: string } | { kind: "conversation"; conversationId: string };

export interface SignedRequest {
	uid: string;
	scope: string;
	method: string;
	/** Path and query, as sent. */
	target: string;
	timestampMs: number;
}

const encoder = new TextEncoder();
const sized = (text: string) => `${encoder.encode(text).byteLength}:${text}`;

export function signingInput(r: SignedRequest): string {
	return ["pika-docs/v1", String(r.timestampMs), sized(r.uid), sized(r.scope), r.method.toUpperCase(), sized(r.target)].join("\n");
}

const keyOf = (secret: string) => crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

export async function sign(secret: string, request: SignedRequest): Promise<string> {
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await keyOf(secret), encoder.encode(signingInput(request))));
	return `v1.${request.timestampMs}.${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export async function verify(env: Env, header: string | null, request: Omit<SignedRequest, "timestampMs">, now: number): Promise<boolean> {
	const match = /^v1\.(\d{1,16})\.([0-9a-f]{64})$/.exec(header ?? "");
	if (!match) return false;
	const timestampMs = Number(match[1]);
	if (Math.abs(now - timestampMs) > MAX_SKEW_MS) return false;
	const mac = Uint8Array.from(match[2]!.match(/../g)!, (hex) => Number.parseInt(hex, 16));
	const input = encoder.encode(signingInput({ ...request, timestampMs }));
	for (const secret of [env.PIKA_DOCS_SECRET, env.PIKA_DOCS_SECRET_NEXT]) {
		if (secret?.trim() && (await crypto.subtle.verify("HMAC", await keyOf(secret.trim()), mac, input))) return true;
	}
	return false;
}

export function parseScope(text: string): Scope | undefined {
	if (text === "owner") return { kind: "owner" };
	const match = /^(node|conversation):([A-Za-z0-9_.:-]{1,128})$/.exec(text);
	if (!match) return undefined;
	return match[1] === "node" ? { kind: "node", nodeId: match[2]! } : { kind: "conversation", conversationId: match[2]! };
}
