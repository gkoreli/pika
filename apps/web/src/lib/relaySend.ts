/**
 * Idempotent sender for Relay room & direct messages (`POST /api/v1/relay/messages`).
 * Passes the outbox entry id as `id` (Part B2) and fails closed on auto-resend: it only
 * auto-resends on a lost HTTP answer (while `< 5 min` old) once this server has echoed
 * `sent.id === id`, preventing double-posts on older servers that ignore `id` (`design.md` §A & §G).
 */
import { ApiError, type PikaApi } from "./api";
import type { RelaySendResult } from "./types";

/** Matches the relay's 5-minute queued message window (`design.md` §A). */
export const RELAY_RESEND_WINDOW_MS = 5 * 60_000;
const RETRY_DELAY_MS = 1_500;

/** API clients whose server has echoed a client-supplied `id`, confirming idempotent deduplication. */
const idempotentApis = new WeakSet<PikaApi>();

export type RelayMessageBody = {
	to?: string;
	room?: string;
	mentions?: string[];
	text: string;
	urgent: boolean;
	replyTo?: string;
};

/** True when a relay send failed without a definitive server refusal (network drop, 502/503/504). */
export function isLostRelayAnswer(error: unknown): boolean {
	if (error instanceof ApiError) {
		return error.status === 0 || error.status === 502 || error.status === 503 || error.status === 504;
	}
	return error instanceof TypeError || (error instanceof Error && /network|fetch|offline|abort|timeout/i.test(error.message));
}

export function isRelayServerIdempotent(api: PikaApi): boolean {
	return idempotentApis.has(api);
}

export function markRelayServerIdempotent(api: PikaApi): void {
	idempotentApis.add(api);
}

function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<boolean> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve(false);
		let done = false;
		const finish = (ok: boolean) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
			signal?.removeEventListener("abort", onAbort);
			resolve(ok);
		};
		const onOnline = () => finish(true);
		const onAbort = () => finish(false);
		const timer = setTimeout(() => finish(true), delayMs);
		if (typeof window !== "undefined") window.addEventListener("online", onOnline);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Sends a room or direct message with its outbox entry id.
 * - Fails closed before server idempotency is confirmed: if the first request to an older server
 *   loses its HTTP response, throws immediately without auto-resending.
 * - Once the server echoes `sent.id === id`, marks `api` idempotent and auto-resends on subsequent
 *   lost answers (network error or 502/503/504) with the exact same `id` while `< 5 minutes` old.
 */
export async function sendRelayIdempotent(
	api: PikaApi,
	body: RelayMessageBody,
	options: { id?: string; sentAt?: number; retryDelayMs?: number; signal?: AbortSignal } = {},
): Promise<RelaySendResult> {
	const { id, sentAt = Date.now(), retryDelayMs = RETRY_DELAY_MS, signal } = options;
	const payload = id ? { ...body, id } : body;
	for (;;) {
		try {
			const sent = await api.sendRelayMessage(payload);
			if (id && sent.id) {
				if (sent.id === id) idempotentApis.add(api);
				else idempotentApis.delete(api);
			}
			return sent;
		} catch (error) {
			if (!id || !idempotentApis.has(api) || !isLostRelayAnswer(error)) throw error;
			const remaining = sentAt + RELAY_RESEND_WINDOW_MS - Date.now();
			if (remaining <= 0) throw error;
			const ok = await waitForRetry(Math.min(retryDelayMs, remaining), signal);
			if (!ok || !idempotentApis.has(api)) throw error;
		}
	}
}
