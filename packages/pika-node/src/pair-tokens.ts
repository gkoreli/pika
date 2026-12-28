/**
 * Process-local, in-memory one-time pair token store (`pair-v2`).
 *
 * Security invariants:
 * - Tokens live strictly in daemon memory (never written to `node.sqlite` or disk).
 * - Expiry is enforced solely against the monotonic process clock (`performance.now()`),
 *   so wall-clock jumps forward or backward can neither revive expired tokens nor break new ones.
 * - At most ONE `confirm_on_approver` (QR + 4-digit) invite exists for the entire node at any time;
 *   minting a new confirm invite immediately cancels any previous one (waiting request included).
 * - Secret byte buffers are zeroed and dropped immediately on use, cancellation, expiry, conflict,
 *   burn, replacement, or daemon shutdown.
 */
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import {
	fromBase64Url,
	LIMITS,
	sanitizeClientLabel,
	timing,
	type ClientKey,
	type PairTokenMode,
	type PendingPairRequest,
} from "@pika/protocol/protocol";
import { NodeError } from "./errors.ts";

export type PairTokenState = "open" | "waiting_approval" | "used" | "cancelled" | "expired";

export interface CreatedPairToken {
	pid: string;
	secret: string;
	mode: PairTokenMode;
	createdAt: number;
	remainingMs: number;
}

export interface PairTokenStatus {
	pid: string;
	mode: PairTokenMode;
	state: PairTokenState;
	createdAt: number;
	remainingMs: number;
	requesterFp?: string;
	requesterLabel?: string;
	checkCode?: string;
	usedAt?: number;
}

export type ConsumePairTokenResult =
	| { kind: "allowed"; client: ClientKey }
	| { kind: "waiting"; pid: string; remainingMs: number; expiresMono: number; checkCode: string; label: string }
	| { kind: "conflict"; pid: string; previousFp?: string }
	| {
			kind: "error";
			code: "pair_token_invalid" | "pair_token_expired" | "pair_token_used" | "pair_token_conflict";
			burnedWaiting?: boolean;
	  };

interface ActiveToken {
	pid: string;
	secretBytes: Buffer;
	mode: PairTokenMode;
	createdAt: number;
	createdMono: number;
	expiresMono: number;
	state: "open" | "waiting_approval";
	creatorFp?: string;
	requesterFp?: string;
	requesterPk?: string;
	requesterLabel?: string;
	checkCode?: string;
}

interface FinishedToken {
	pid: string;
	mode: PairTokenMode;
	state: "used" | "cancelled" | "expired";
	createdAt: number;
	requesterFp?: string;
	requesterLabel?: string;
	usedAt?: number;
}

const PAIR_PROOF_LABEL = "pika-node/1 pair";
const MAX_FINISHED_TOMBSTONES = 64;

function verifyPairProofSync(secretBytes: Uint8Array, th: Uint8Array, proofB64: string): boolean {
	const proof = fromBase64Url(proofB64);
	if (!proof || proof.length !== 32) return false;
	const expected = createHmac("sha256", secretBytes).update(PAIR_PROOF_LABEL, "utf8").update(th).digest();
	return expected.length === proof.length && timingSafeEqual(expected, proof);
}

function zeroSecret(entry: ActiveToken): void {
	entry.secretBytes.fill(0);
}

export class PairTokens {
	#direct = new Map<string, ActiveToken>();
	#confirm: ActiveToken | undefined;
	#finished = new Map<string, FinishedToken>();
	#monoNow: () => number;

	constructor(monoNow: () => number = () => performance.now()) {
		this.#monoNow = monoNow;
	}

	#nextPid(): string {
		let pid = randomBytes(6).toString("base64url");
		while (this.#direct.has(pid) || this.#confirm?.pid === pid || this.#finished.has(pid)) {
			pid = randomBytes(6).toString("base64url");
		}
		return pid;
	}

	#recordFinished(entry: ActiveToken, state: "used" | "cancelled" | "expired", usedAt?: number): void {
		zeroSecret(entry);
		this.#finished.delete(entry.pid);
		this.#finished.set(entry.pid, {
			pid: entry.pid,
			mode: entry.mode,
			state,
			createdAt: entry.createdAt,
			...(entry.requesterFp ? { requesterFp: entry.requesterFp } : {}),
			...(entry.requesterLabel ? { requesterLabel: entry.requesterLabel } : {}),
			...(usedAt !== undefined ? { usedAt } : {}),
		});
		while (this.#finished.size > MAX_FINISHED_TOMBSTONES) {
			const oldest = this.#finished.keys().next().value;
			if (oldest === undefined) break;
			this.#finished.delete(oldest);
		}
	}

	/** Sweeps any active tokens past their monotonic deadline, returning expired confirm pid if any. */
	sweepExpired(): string[] {
		const nowMono = this.#monoNow();
		const expiredPids: string[] = [];
		for (const [pid, entry] of [...this.#direct.entries()]) {
			if (nowMono >= entry.expiresMono) {
				this.#direct.delete(pid);
				this.#recordFinished(entry, "expired");
				expiredPids.push(pid);
			}
		}
		if (this.#confirm && nowMono >= this.#confirm.expiresMono) {
			const expired = this.#confirm;
			this.#confirm = undefined;
			this.#recordFinished(expired, "expired");
			expiredPids.push(expired.pid);
		}
		return expiredPids;
	}

	/** Mints a direct one-time pair token (`pika-node pair` / `join` via local socket). */
	createDirect(): CreatedPairToken {
		this.sweepExpired();
		const pid = this.#nextPid();
		const secretBytes = randomBytes(16);
		const secret = secretBytes.toString("base64url");
		const createdAt = Date.now();
		const ttl = timing.pairTokenTtlMs;
		const createdMono = this.#monoNow();
		const entry: ActiveToken = {
			pid,
			secretBytes,
			mode: "direct",
			createdAt,
			createdMono,
			expiresMono: createdMono + ttl,
			state: "open",
		};
		this.#direct.set(pid, entry);
		while (this.#direct.size > LIMITS.maxActivePairTokens) {
			const oldestKey = this.#direct.keys().next().value;
			if (oldestKey === undefined) break;
			const evicted = this.#direct.get(oldestKey)!;
			this.#direct.delete(oldestKey);
			this.#recordFinished(evicted, "cancelled");
		}
		return { pid, secret, mode: "direct", createdAt, remainingMs: ttl };
	}

	/**
	 * Mints the single active `confirm_on_approver` invite for this node.
	 * If another confirm invite (open or waiting for approval) is active, it is ended immediately.
	 */
	createConfirm(creatorFp?: string): { token: CreatedPairToken; replacedPid?: string } {
		this.sweepExpired();
		let replacedPid: string | undefined;
		if (this.#confirm) {
			replacedPid = this.#confirm.pid;
			const prev = this.#confirm;
			this.#confirm = undefined;
			this.#recordFinished(prev, "cancelled");
		}
		const pid = this.#nextPid();
		const secretBytes = randomBytes(16);
		const secret = secretBytes.toString("base64url");
		const createdAt = Date.now();
		const ttl = timing.pairTokenTtlMs;
		const createdMono = this.#monoNow();
		this.#confirm = {
			pid,
			secretBytes,
			mode: "confirm_on_approver",
			createdAt,
			createdMono,
			expiresMono: createdMono + ttl,
			state: "open",
			...(creatorFp ? { creatorFp } : {}),
		};
		return {
			token: { pid, secret, mode: "confirm_on_approver", createdAt, remainingMs: ttl },
			...(replacedPid ? { replacedPid } : {}),
		};
	}

	/**
	 * Verifies an `hs3.pair` proof and executes the atomic in-memory transition:
	 * - Wrong proof -> one-strike burn (`pair_token_invalid`).
	 * - Expired (monotonic) -> `pair_token_expired`.
	 * - Direct -> calls `onAllow(...)` first; marks `used` only on success, else `cancelled`.
	 * - Confirm -> `open -> waiting_approval` with 4 random digits drawn via `crypto.randomInt`,
	 *   or `waiting_approval -> conflict` on second browser.
	 */
	async consumeOrWait(params: {
		pid: string;
		proof: string;
		th: Uint8Array;
		clientFingerprint: string;
		clientPublicKey: string;
		clientLabel: string;
		onAllow: (entry: ClientKey) => ClientKey;
	}): Promise<ConsumePairTokenResult> {
		this.sweepExpired();

		const active = this.#confirm?.pid === params.pid ? this.#confirm : this.#direct.get(params.pid);
		if (!active) {
			const done = this.#finished.get(params.pid);
			if (!done) return { kind: "error", code: "pair_token_invalid" };
			if (done.state === "used") return { kind: "error", code: "pair_token_used" };
			if (done.state === "expired") return { kind: "error", code: "pair_token_expired" };
			return { kind: "error", code: "pair_token_conflict" };
		}

		const nowMono = this.#monoNow();
		if (nowMono >= active.expiresMono) {
			if (active === this.#confirm) this.#confirm = undefined;
			else this.#direct.delete(active.pid);
			this.#recordFinished(active, "expired");
			return { kind: "error", code: "pair_token_expired" };
		}

		if (!verifyPairProofSync(active.secretBytes, params.th, params.proof)) {
			const burnedWaiting = active.state === "waiting_approval";
			if (active === this.#confirm) this.#confirm = undefined;
			else this.#direct.delete(active.pid);
			this.#recordFinished(active, "cancelled");
			return {
				kind: "error",
				code: "pair_token_invalid",
				...(burnedWaiting ? { burnedWaiting: true } : {}),
			};
		}

		const label = sanitizeClientLabel(params.clientLabel, "Browser");
		if (active.mode === "direct") {
			const usedAt = Date.now();
			active.requesterFp = params.clientFingerprint;
			active.requesterLabel = label;
			this.#direct.delete(active.pid);
			let client: ClientKey;
			try {
				client = params.onAllow({
					fingerprint: params.clientFingerprint,
					publicKey: params.clientPublicKey,
					label,
					addedAt: usedAt,
					role: "admin",
				});
			} catch (error) {
				this.#recordFinished(active, "cancelled");
				throw error;
			}
			this.#recordFinished(active, "used", usedAt);
			return { kind: "allowed", client };
		}

		// confirm_on_approver
		if (active.state === "waiting_approval") {
			const previousFp = active.requesterFp;
			this.#confirm = undefined;
			this.#recordFinished(active, "cancelled");
			return {
				kind: "conflict",
				pid: active.pid,
				...(previousFp ? { previousFp } : {}),
			};
		}
		const checkCode = String(randomInt(0, 10_000)).padStart(4, "0");
		const remainingMs = Math.max(1, Math.ceil(active.expiresMono - nowMono));
		active.state = "waiting_approval";
		active.requesterFp = params.clientFingerprint;
		active.requesterPk = params.clientPublicKey;
		active.requesterLabel = label;
		active.checkCode = checkCode;
		return {
			kind: "waiting",
			pid: active.pid,
			remainingMs,
			expiresMono: active.expiresMono,
			checkCode,
			label,
		};
	}

	/** Cancels an `open` pair token (when an already-allowlisted client presents `hs3.pair`). */
	burn(pid: string): boolean {
		this.sweepExpired();
		if (this.#confirm?.pid === pid && this.#confirm.state === "open") {
			const entry = this.#confirm;
			this.#confirm = undefined;
			this.#recordFinished(entry, "cancelled");
			return true;
		}
		const direct = this.#direct.get(pid);
		if (direct && direct.state === "open") {
			this.#direct.delete(pid);
			this.#recordFinished(direct, "cancelled");
			return true;
		}
		return false;
	}

	/** Approves the active `waiting_approval` confirm invite after constant-time `checkCode` match. */
	approve(pid: string, checkCode: string, onAllow: (entry: ClientKey) => ClientKey): ClientKey {
		this.sweepExpired();
		if (this.#confirm?.pid !== pid) {
			const done = this.#finished.get(pid);
			if (done?.state === "used") throw new NodeError("conflict", "pair request already approved");
			if (done?.state === "expired") throw new NodeError("conflict", "pair request expired");
			if (done?.state === "cancelled") throw new NodeError("conflict", "pair request was cancelled");
			if (this.#direct.has(pid)) throw new NodeError("invalid", "pair token does not require approval");
			throw new NodeError("not_found", "pair request not found");
		}
		const entry = this.#confirm;
		if (entry.state !== "waiting_approval") {
			throw new NodeError("conflict", "no browser is waiting on this pair request");
		}
		const expectedBuf = Buffer.from(entry.checkCode ?? "", "utf8");
		const actualBuf = Buffer.from(checkCode, "utf8");
		if (expectedBuf.length === 0 || expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
			throw new NodeError("invalid", "check code does not match");
		}
		if (!entry.requesterFp || !entry.requesterPk) {
			throw new NodeError("invalid", "pair request missing requester identity");
		}
		const usedAt = Date.now();
		this.#confirm = undefined;
		let client: ClientKey;
		try {
			client = onAllow({
				fingerprint: entry.requesterFp,
				publicKey: entry.requesterPk,
				label: sanitizeClientLabel(entry.requesterLabel, "Browser"),
				addedAt: usedAt,
				role: "admin",
			});
		} catch (error) {
			this.#recordFinished(entry, "cancelled");
			throw error;
		}
		this.#recordFinished(entry, "used", usedAt);
		return client;
	}

	/** Cancels an active (`open` or `waiting_approval`) token and zeroes its secret. */
	cancel(pid: string): { changed: boolean; previousState?: PairTokenState } {
		this.sweepExpired();
		if (this.#confirm?.pid === pid) {
			const entry = this.#confirm;
			this.#confirm = undefined;
			this.#recordFinished(entry, "cancelled");
			return { changed: true, previousState: entry.state };
		}
		const direct = this.#direct.get(pid);
		if (direct) {
			this.#direct.delete(pid);
			this.#recordFinished(direct, "cancelled");
			return { changed: true, previousState: direct.state };
		}
		const done = this.#finished.get(pid);
		return done ? { changed: false, previousState: done.state } : { changed: false };
	}

	deny(pid: string): { changed: boolean; previousState?: PairTokenState } {
		return this.cancel(pid);
	}

	/** Marks an active token expired if its monotonic deadline has passed. */
	expire(pid: string): boolean {
		const expiredPids = this.sweepExpired();
		return expiredPids.includes(pid);
	}

	/** Cancels every active invite created by OR waiting for `fingerprint`, returning their pids. */
	cancelForClient(fingerprint: string): string[] {
		this.sweepExpired();
		const cancelled: string[] = [];
		if (this.#confirm && (this.#confirm.creatorFp === fingerprint || this.#confirm.requesterFp === fingerprint)) {
			const entry = this.#confirm;
			this.#confirm = undefined;
			this.#recordFinished(entry, "cancelled");
			cancelled.push(entry.pid);
		}
		for (const [pid, entry] of [...this.#direct.entries()]) {
			if (entry.creatorFp === fingerprint || entry.requesterFp === fingerprint) {
				this.#direct.delete(pid);
				this.#recordFinished(entry, "cancelled");
				cancelled.push(pid);
			}
		}
		return cancelled;
	}

	/** Cancels every active invite whose maker is no longer on the allowlist (e.g. direct SQLite removal). */
	cancelWhereCreatorNotIn(isAllowed: (fingerprint: string) => boolean): string[] {
		this.sweepExpired();
		const cancelled: string[] = [];
		if (this.#confirm && this.#confirm.creatorFp && !isAllowed(this.#confirm.creatorFp)) {
			const entry = this.#confirm;
			this.#confirm = undefined;
			this.#recordFinished(entry, "cancelled");
			cancelled.push(entry.pid);
		}
		for (const [pid, entry] of [...this.#direct.entries()]) {
			if (entry.creatorFp && !isAllowed(entry.creatorFp)) {
				this.#direct.delete(pid);
				this.#recordFinished(entry, "cancelled");
				cancelled.push(pid);
			}
		}
		return cancelled;
	}

	/** Lists the active waiting `confirm_on_approver` request (0 or 1 item, never includes any secret or wall-clock expiry). */
	listPendingRequests(): PendingPairRequest[] {
		this.sweepExpired();
		const c = this.#confirm;
		if (!c || c.state !== "waiting_approval" || !c.checkCode) return [];
		return [
			{
				pid: c.pid,
				label: sanitizeClientLabel(c.requesterLabel, "Browser"),
				checkCode: c.checkCode,
				remainingMs: Math.max(1, Math.ceil(c.expiresMono - this.#monoNow())),
				createdAt: c.createdAt,
			},
		];
	}

	/** Returns public status for CLI polling (never exposes the secret or wall-clock expiry). */
	getStatus(pid: string): PairTokenStatus | undefined {
		this.sweepExpired();
		const active = this.#confirm?.pid === pid ? this.#confirm : this.#direct.get(pid);
		if (active) {
			return {
				pid: active.pid,
				mode: active.mode,
				state: active.state,
				createdAt: active.createdAt,
				remainingMs: Math.max(0, Math.ceil(active.expiresMono - this.#monoNow())),
				...(active.requesterFp ? { requesterFp: active.requesterFp } : {}),
				...(active.requesterLabel ? { requesterLabel: active.requesterLabel } : {}),
				...(active.checkCode ? { checkCode: active.checkCode } : {}),
			};
		}
		const done = this.#finished.get(pid);
		if (!done) return undefined;
		return {
			pid: done.pid,
			mode: done.mode,
			state: done.state,
			createdAt: done.createdAt,
			remainingMs: 0,
			...(done.requesterFp ? { requesterFp: done.requesterFp } : {}),
			...(done.requesterLabel ? { requesterLabel: done.requesterLabel } : {}),
			...(done.usedAt !== undefined ? { usedAt: done.usedAt } : {}),
		};
	}

	/** Zeroes all in-memory secrets and drops all state on daemon shutdown. */
	clear(): void {
		if (this.#confirm) {
			zeroSecret(this.#confirm);
			this.#confirm = undefined;
		}
		for (const entry of this.#direct.values()) zeroSecret(entry);
		this.#direct.clear();
		this.#finished.clear();
	}
}
