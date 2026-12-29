/**
 * Private Service Binding identity, attribution, and outbound request construction for `workers/pika-docs`.
 *
 * Docs and Conv have no public address. Edge and Conv authenticate a caller first, then construct fresh
 * allowlisted outbound `X-Pika-*` headers; this module mirrors that contract on the Docs side so Docs can
 * verify reconstructed identity headers and build fresh outbound `Docs -> Edge` requests without copying
 * spoofed inbound headers. Legitimate inbound headers (for example Cloud Conv HMAC or webhook headers)
 * are never stripped at ingress.
 */
import { sha256Hex } from "@pika/documents";
import type { Env } from "./env.ts";

export const HEADER_SCOPE = "X-Pika-Docs-Scope";
export const HEADER_AUTH = "X-Pika-Docs-Auth";
export const HEADER_ACTOR = "X-Pika-Docs-Actor";
export const HEADER_MAX_EFFECT = "X-Pika-Docs-Max-Effect";
export const HEADER_EXPECTED_AGENT_WRITES = "X-Pika-Docs-Expected-Agent-Writes";

export const HEADER_ATTRIBUTION_PAIRING_ID = "X-Pika-Docs-Pairing-Id";
export const HEADER_ATTRIBUTION_SESSION_ID = "X-Pika-Docs-Session-Id";
export const HEADER_ATTRIBUTION_CONTROLLER_GEN = "X-Pika-Docs-Controller-Gen";
export const HEADER_ATTRIBUTION_ISSUING_ADMISSION_ID = "X-Pika-Docs-Issuing-Admission-Id";
export const HEADER_ATTRIBUTION_BOT_EPOCH = "X-Pika-Docs-Bot-Epoch";

export type DocsActor = { kind: "human"; id: "owner" } | { kind: "bot"; botId: string };
export type MaxEffect = "propose" | "edit";
export type ExpectedAgentWrites = "direct" | "review";

/** Turn-specific attribution injected by `pika-node` and resolved by `PikaDO`/Edge before forwarding. */
export interface Attribution {
	pairingId?: string;
	sessionId?: string;
	controllerGen?: number;
	issuingAdmissionId?: string;
	botEpoch?: number;
}

/** The allowlist of headers that private Service Binding calls may carry after authentication. */
export const PRIVATE_SERVICE_HEADERS = [
	HEADER_SCOPE,
	HEADER_AUTH,
	HEADER_ACTOR,
	HEADER_MAX_EFFECT,
	HEADER_EXPECTED_AGENT_WRITES,
	HEADER_ATTRIBUTION_PAIRING_ID,
	HEADER_ATTRIBUTION_SESSION_ID,
	HEADER_ATTRIBUTION_CONTROLLER_GEN,
	HEADER_ATTRIBUTION_ISSUING_ADMISSION_ID,
	HEADER_ATTRIBUTION_BOT_EPOCH,
] as const;

const BOT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const TOKEN_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

export function parseActorHeader(value: string | null): DocsActor | undefined | null {
	if (value === null || value.trim() === "") return undefined;
	const trimmed = value.trim();
	if (trimmed === "human:owner" || trimmed === "owner") return { kind: "human", id: "owner" };
	const match = /^bot:([A-Za-z0-9_.:-]{1,128})$/.exec(trimmed);
	if (!match || !BOT_ID.test(match[1]!)) return null;
	return { kind: "bot", botId: match[1]! };
}

export function parseMaxEffectHeader(value: string | null): MaxEffect | undefined | null {
	if (value === null || value.trim() === "") return undefined;
	const trimmed = value.trim();
	return trimmed === "propose" || trimmed === "edit" ? trimmed : null;
}

export function parseExpectedAgentWrites(value: string | null | undefined): ExpectedAgentWrites | undefined | null {
	if (value === null || value === undefined || value.trim() === "") return undefined;
	const trimmed = value.trim();
	return trimmed === "direct" || trimmed === "review" ? trimmed : null;
}

export function attributionFromHeaders(headers: Headers): Attribution {
	const pairingId = headers.get(HEADER_ATTRIBUTION_PAIRING_ID)?.trim();
	const sessionId = headers.get(HEADER_ATTRIBUTION_SESSION_ID)?.trim();
	const controllerGenRaw = headers.get(HEADER_ATTRIBUTION_CONTROLLER_GEN)?.trim();
	const issuingAdmissionId = headers.get(HEADER_ATTRIBUTION_ISSUING_ADMISSION_ID)?.trim();
	const botEpochRaw = headers.get(HEADER_ATTRIBUTION_BOT_EPOCH)?.trim();
	const attribution: Attribution = {};
	if (pairingId && TOKEN_ID.test(pairingId)) attribution.pairingId = pairingId;
	if (sessionId && TOKEN_ID.test(sessionId)) attribution.sessionId = sessionId;
	if (controllerGenRaw && /^\d{1,15}$/.test(controllerGenRaw)) attribution.controllerGen = Number(controllerGenRaw);
	if (issuingAdmissionId && TOKEN_ID.test(issuingAdmissionId)) attribution.issuingAdmissionId = issuingAdmissionId;
	if (botEpochRaw && /^\d{1,15}$/.test(botEpochRaw)) attribution.botEpoch = Number(botEpochRaw);
	return attribution;
}

/** Merge header attribution with optional body attribution; headers win. */
export function mergeAttribution(headerAttribution: Attribution, raw: unknown): Attribution {
	const out: Attribution = { ...headerAttribution };
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		const value = raw as Record<string, unknown>;
		const pairingId = typeof value.pairingId === "string" && TOKEN_ID.test(value.pairingId) ? value.pairingId : undefined;
		const sessionId = typeof value.sessionId === "string" && TOKEN_ID.test(value.sessionId) ? value.sessionId : undefined;
		const issuingAdmissionId = typeof value.issuingAdmissionId === "string" && TOKEN_ID.test(value.issuingAdmissionId) ? value.issuingAdmissionId : undefined;
		const controllerGen = typeof value.controllerGen === "number" && Number.isSafeInteger(value.controllerGen) && value.controllerGen >= 0 ? value.controllerGen : undefined;
		const botEpoch = typeof value.botEpoch === "number" && Number.isSafeInteger(value.botEpoch) && value.botEpoch >= 0 ? value.botEpoch : undefined;
		if (out.pairingId === undefined && pairingId) out.pairingId = pairingId;
		if (out.sessionId === undefined && sessionId) out.sessionId = sessionId;
		if (out.controllerGen === undefined && controllerGen !== undefined) out.controllerGen = controllerGen;
		if (out.issuingAdmissionId === undefined && issuingAdmissionId) out.issuingAdmissionId = issuingAdmissionId;
		if (out.botEpoch === undefined && botEpoch !== undefined) out.botEpoch = botEpoch;
	}
	return out;
}

export function hasAttribution(attribution: Attribution | undefined): attribution is Attribution {
	return Boolean(attribution && Object.keys(attribution).length > 0);
}

export interface ReconstructedHeadersInput {
	scope: string;
	auth?: string;
	actor?: DocsActor;
	maxEffect?: MaxEffect;
	expectedAgentWrites?: ExpectedAgentWrites;
	attribution?: Attribution;
	contentType?: string;
	accept?: string;
}

/**
 * Builds a brand-new outbound header set from allowlisted identity fields only. Never mutates or copies
 * an inbound `Headers` object, so a spoofed inbound `X-Pika-Docs-Actor` or `X-Pika-Docs-Max-Effect`
 * cannot survive onto a newly constructed outbound request.
 */
export function reconstructPrivateServiceHeaders(input: ReconstructedHeadersInput): Headers {
	const headers = new Headers();
	if (input.contentType) headers.set("content-type", input.contentType);
	if (input.accept) headers.set("accept", input.accept);
	headers.set(HEADER_SCOPE, input.scope);
	if (input.auth) headers.set(HEADER_AUTH, input.auth);
	if (input.actor) headers.set(HEADER_ACTOR, input.actor.kind === "bot" ? `bot:${input.actor.botId}` : "human:owner");
	if (input.maxEffect) headers.set(HEADER_MAX_EFFECT, input.maxEffect);
	if (input.expectedAgentWrites) headers.set(HEADER_EXPECTED_AGENT_WRITES, input.expectedAgentWrites);
	if (input.attribution) {
		if (input.attribution.pairingId) headers.set(HEADER_ATTRIBUTION_PAIRING_ID, input.attribution.pairingId);
		if (input.attribution.sessionId) headers.set(HEADER_ATTRIBUTION_SESSION_ID, input.attribution.sessionId);
		if (input.attribution.controllerGen !== undefined) headers.set(HEADER_ATTRIBUTION_CONTROLLER_GEN, String(input.attribution.controllerGen));
		if (input.attribution.issuingAdmissionId) headers.set(HEADER_ATTRIBUTION_ISSUING_ADMISSION_ID, input.attribution.issuingAdmissionId);
		if (input.attribution.botEpoch !== undefined) headers.set(HEADER_ATTRIBUTION_BOT_EPOCH, String(input.attribution.botEpoch));
	}
	return headers;
}

export const CLOUD_CONV_PROTO_VERSION = "1";
export const CLOUD_CONV_KEY_ID = "primary";
export const CLOUD_CONV_HMAC_DOMAIN = "pika-cloud-conv/v1";
export const CLOUD_CONV_HMAC_MAX_SKEW_MS = 300_000;

export const HEADER_CLOUD_CONV_PROTO = "X-Pika-Cloud-Conv-Proto";
export const HEADER_CLOUD_CONV_KEY_ID = "X-Pika-Cloud-Conv-Key-Id";
export const HEADER_CLOUD_CONV_TIMESTAMP = "X-Pika-Cloud-Conv-Timestamp";
export const HEADER_CLOUD_CONV_TOKEN = "X-Pika-Cloud-Conv-Token";
export const HEADER_CLOUD_CONV_SCOPE = "X-Pika-Cloud-Conv-Scope";
export const HEADER_CLOUD_CONV_CONV_ID = "X-Pika-Cloud-Conv-Id";

const encoder = new TextEncoder();
const utf8ByteLength = (value: string) => encoder.encode(value).byteLength;
const bytesOf = (value: string | Uint8Array): Uint8Array => (typeof value === "string" ? encoder.encode(value) : value);
const normalizeRelPath = (path: string) => {
	const trimmed = path.replace(/\/+$/, "");
	return trimmed === "" ? "/" : trimmed;
};

/** Same canonical string as `crates/pika-backend/src/cloud_auth.rs:120-145`. */
export function buildCloudConvSigningInput(params: {
	dir: "c2e" | "e2c";
	timestampMs: number;
	uid: string;
	convId: string;
	method: string;
	relPath: string;
	scopeExtra?: string;
}): string {
	const scopeExtra = params.scopeExtra ?? "";
	return [
		CLOUD_CONV_HMAC_DOMAIN,
		params.dir,
		CLOUD_CONV_KEY_ID,
		String(params.timestampMs),
		`${utf8ByteLength(params.uid)}:${params.uid}`,
		`${utf8ByteLength(params.convId)}:${params.convId}`,
		params.method.toUpperCase(),
		normalizeRelPath(params.relPath),
		`${utf8ByteLength(scopeExtra)}:${scopeExtra}`,
	].join("\n");
}

async function hmacSha256Hex(secret: string, input: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(input)));
	return [...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface DocsToEdgeHeadersInput {
	secret: string;
	uid: string;
	method?: string;
	relPath?: string;
	body: string | Uint8Array;
	nowMs?: number;
	attribution?: Attribution;
	actor?: DocsActor;
	maxEffect?: MaxEffect;
}

/**
 * Builds the `Docs -> Edge` private Service Binding request headers pinned to `cloud_auth.rs:120-145`:
 * `dir = "c2e"`, empty `convId = ""` (`0:`), `POST`, `/__internal/doc-batch-admit`, and
 * `scopeExtra = "docs_to_edge:" + sha256_hex(body)`.
 */
export async function buildDocsToEdgeHeaders(input: DocsToEdgeHeadersInput): Promise<Headers> {
	const method = (input.method ?? "POST").toUpperCase();
	const relPath = normalizeRelPath(input.relPath ?? "/__internal/doc-batch-admit");
	const timestampMs = Math.trunc(input.nowMs ?? Date.now());
	const bodyHash = await sha256Hex(bytesOf(input.body));
	const scopeExtra = `docs_to_edge:${bodyHash}`;
	const signingInput = buildCloudConvSigningInput({
		dir: "c2e",
		timestampMs,
		uid: input.uid,
		convId: "",
		method,
		relPath,
		scopeExtra,
	});
	const token = await hmacSha256Hex(input.secret, signingInput);
	const headers = reconstructPrivateServiceHeaders({
		scope: "owner",
		actor: input.actor,
		maxEffect: input.maxEffect,
		attribution: input.attribution,
		contentType: "application/json; charset=utf-8",
	});
	headers.set(HEADER_CLOUD_CONV_PROTO, CLOUD_CONV_PROTO_VERSION);
	headers.set(HEADER_CLOUD_CONV_KEY_ID, CLOUD_CONV_KEY_ID);
	headers.set(HEADER_CLOUD_CONV_TIMESTAMP, String(timestampMs));
	headers.set(HEADER_CLOUD_CONV_TOKEN, token);
	headers.set(HEADER_CLOUD_CONV_SCOPE, scopeExtra);
	// Empty convId is signed as `0:` and deliberately omitted from the wire headers.
	headers.delete(HEADER_CLOUD_CONV_CONV_ID);
	return headers;
}

/** Verifies a `Docs -> Edge` HMAC token for tests and local callers. */
export async function verifyDocsToEdgeHeaders(
	env: Pick<Env, "PIKA_CLOUD_CONV_SECRET">,
	headers: Headers,
	request: { uid: string; method: string; relPath: string; body: string | Uint8Array },
	nowMs = Date.now(),
): Promise<boolean> {
	const secret = env.PIKA_CLOUD_CONV_SECRET?.trim();
	if (!secret) return false;
	if (headers.get(HEADER_CLOUD_CONV_PROTO) !== CLOUD_CONV_PROTO_VERSION) return false;
	if (headers.get(HEADER_CLOUD_CONV_KEY_ID) !== CLOUD_CONV_KEY_ID) return false;
	const timestampRaw = headers.get(HEADER_CLOUD_CONV_TIMESTAMP);
	if (!timestampRaw || !/^\d{1,16}$/.test(timestampRaw)) return false;
	const timestampMs = Number(timestampRaw);
	if (Math.abs(nowMs - timestampMs) > CLOUD_CONV_HMAC_MAX_SKEW_MS) return false;
	const token = headers.get(HEADER_CLOUD_CONV_TOKEN);
	if (!token || !/^[0-9a-f]{64}$/.test(token)) return false;
	const scopeExtra = headers.get(HEADER_CLOUD_CONV_SCOPE) ?? "";
	if (scopeExtra !== `docs_to_edge:${await sha256Hex(bytesOf(request.body))}`) return false;
	const expected = await hmacSha256Hex(
		secret,
		buildCloudConvSigningInput({
			dir: "c2e",
			timestampMs,
			uid: request.uid,
			convId: "",
			method: request.method,
			relPath: request.relPath,
			scopeExtra,
		}),
	);
	return expected === token;
}

export function buildEdgeInternalUrl(basePath: string | undefined, uid: string, relPath: string): string {
	const trimmed = (basePath ?? "").trim().replace(/\/+$/, "");
	const base = trimmed === "" || trimmed === "/" ? "" : trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
	const rel = relPath.startsWith("/") ? relPath : `/${relPath}`;
	return `https://pika-edge.internal${base}/u/${encodeURIComponent(uid)}${rel}`;
}
