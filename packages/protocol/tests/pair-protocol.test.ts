import { describe, expect, it } from "vitest";
import {
	answerHandshake,
	ChannelError,
	computePairProof,
	constantTimeEqual,
	finishClientHandshake,
	finishNodeHandshake,
	fingerprintBase64Url,
	generateIdentity,
	startHandshake,
	verifyPairProof,
} from "../src/crypto.ts";
import {
	CAPABILITIES,
	CHANNEL_CLOSE_CODES,
	fingerprintBase64UrlToHex,
	fingerprintHexToBase64Url,
	formatPairLink,
	fromBase64Url,
	parseChannelBody,
	parseClientMessage,
	parseNodeMessage,
	parsePairLink,
	parseServerToNode,
	redactPairLinks,
	redactPairLinksBytes,
	sanitizeClientLabel,
	toBase64Url,
} from "../src/protocol.ts";

const ids = { channel: "ch_pair_1", node: "node-abc" };

const randB64 = (bytes: number): string => {
	const buf = new Uint8Array(bytes);
	globalThis.crypto.getRandomValues(buf);
	return toBase64Url(buf);
};

describe("pair-v2 protocol wire schemas", () => {
	it("includes pair-v2 capability and pair close codes additively", () => {
		expect(CAPABILITIES).toContain("pair-v2");
		for (const code of [
			"node_key_mismatch",
			"pair_token_invalid",
			"pair_token_expired",
			"pair_token_used",
			"pair_token_conflict",
			"pair_denied",
		]) {
			expect(CHANNEL_CLOSE_CODES).toContain(code);
		}
	});

	it("drops any unknown publicUrl field on node welcome (never accepts server-chosen origin)", () => {
		const base = {
			type: "welcome",
			node: "node-1",
			nodeName: "Demo",
			serverVersion: "0.6.0",
			transportVersion: 2,
			limits: { heartbeatSeconds: 20, maxFrameBytes: 1_048_576, maxChannels: 64 },
		};
		const parsed = parseServerToNode({ ...base, publicUrl: "https://evil.example" });
		expect(parsed.ok).toBe(true);
		if (parsed.ok && parsed.message.type === "welcome") {
			expect("publicUrl" in parsed.message).toBe(false);
		}
	});

	it("parses hs3 with optional pair proof, rejects plaintext hs_wait, and accepts encrypted inner hs_wait with checkCode and remainingMs", () => {
		const sig = randB64(64);
		const pid = randB64(6);
		const proof = randB64(32);

		expect(parseChannelBody({ t: "hs3", sig })).toMatchObject({ ok: true });
		expect(parseChannelBody({ t: "hs3", sig, pair: { pid, proof } })).toMatchObject({ ok: true });
		expect(parseChannelBody({ t: "hs3", sig, pair: { pid: "bad", proof } })).toMatchObject({ ok: false, reason: "invalid" });
		expect(parseChannelBody({ t: "hs3", sig, pair: { pid, proof: randB64(16) } })).toMatchObject({ ok: false, reason: "invalid" });

		// Plaintext hs_wait on the outer channel is strictly rejected (with or without checkCode)!
		expect(parseChannelBody({ t: "hs_wait", pid, checkCode: "4829", remainingMs: 60_000 })).toMatchObject({ ok: false, reason: "unknown" });

		// Encrypted inner hs_wait carries node-drawn 4-digit checkCode and monotonic remainingMs.
		const wait = parseNodeMessage({ type: "hs_wait", pid, checkCode: "4829", remainingMs: 60_000 });
		expect(wait.ok).toBe(true);
		if (wait.ok && wait.message.type === "hs_wait") {
			expect(wait.message.pid).toBe(pid);
			expect(wait.message.checkCode).toBe("4829");
			expect(wait.message.remainingMs).toBe(60_000);
		}
		expect(parseNodeMessage({ type: "hs_wait", pid, remainingMs: 60_000 })).toMatchObject({ ok: false, reason: "invalid" });
		expect(parseNodeMessage({ type: "hs_wait", pid, checkCode: "abcd", remainingMs: 60_000 })).toMatchObject({ ok: false, reason: "invalid" });
		expect(parseNodeMessage({ type: "hs_wait", pid: "x", checkCode: "1234", remainingMs: 100 })).toMatchObject({ ok: false, reason: "invalid" });
	});

	it("parses clients.pair_* inner requests and events", () => {
		const pid = randB64(6);
		expect(parseClientMessage({ type: "clients.pair_create", id: "r1" })).toMatchObject({ ok: true });
		expect(parseClientMessage({ type: "clients.pair_cancel", id: "r2", pid })).toMatchObject({ ok: true });
		expect(parseClientMessage({ type: "clients.pair_approve", id: "r3", pid, checkCode: "0482" })).toMatchObject({ ok: true });
		expect(parseClientMessage({ type: "clients.pair_approve", id: "r3", pid, checkCode: "482" })).toMatchObject({ ok: false, reason: "invalid" });
		expect(parseClientMessage({ type: "clients.pair_approve", id: "r3", pid, checkCode: "abcd" })).toMatchObject({ ok: false, reason: "invalid" });
		expect(parseClientMessage({ type: "clients.pair_deny", id: "r4", pid })).toMatchObject({ ok: true });

		expect(
			parseNodeMessage({
				type: "clients.pair_requested",
				pid,
				label: "Safari on iOS",
				checkCode: "4829",
				expiresAt: Date.now() + 300_000,
			}),
		).toMatchObject({ ok: true });
		for (const outcome of ["approved", "denied", "conflict", "expired", "cancelled"]) {
			expect(parseNodeMessage({ type: "clients.pair_resolved", pid, outcome })).toMatchObject({ ok: true });
		}
		expect(parseNodeMessage({ type: "clients.pair_resolved", pid, outcome: "unknown" })).toMatchObject({ ok: false, reason: "invalid" });
	});
});

describe("pair-v2 crypto: HMAC proof, 4-digit SAS, and pre-hs3 key check", () => {
	it("computes and verifies HMAC-SHA-256 pair proof bound to transcript hash", async () => {
		const client = await generateIdentity();
		const node = await generateIdentity({ extractable: true });
		const pid = randB64(6);
		const secret = randB64(16);
		const secretBytes = fromBase64Url(secret)!;
		const expectedNodeFingerprintB64 = await fingerprintBase64Url(node.spki);

		const pending = await startHandshake(client, ids, "Chrome on macOS");
		const { hs2, pending: nodePending } = await answerHandshake(node, ids, pending.hs1);
		const finished = await finishClientHandshake(pending, hs2, undefined, { pid, secret, expectedNodeFingerprintB64 });

		expect(finished.hs3.pair?.pid).toBe(pid);
		expect("checkCode" in finished).toBe(false);
		expect(parseChannelBody(finished.hs3)).toMatchObject({ ok: true });

		const nodeSide = await finishNodeHandshake(nodePending, finished.hs3);
		expect(constantTimeEqual(finished.th, nodeSide.th)).toBe(true);
		expect(await verifyPairProof(secretBytes, nodeSide.th, finished.hs3.pair!.proof)).toBe(true);

		// Different secret or modified transcript fails proof verification
		const wrongSecret = fromBase64Url(randB64(16))!;
		expect(await verifyPairProof(wrongSecret, nodeSide.th, finished.hs3.pair!.proof)).toBe(false);
		const modifiedTh = new Uint8Array(nodeSide.th);
		modifiedTh[0]! ^= 1;
		expect(await verifyPairProof(secretBytes, modifiedTh, finished.hs3.pair!.proof)).toBe(false);
		expect(await computePairProof(secretBytes, modifiedTh)).not.toBe(finished.hs3.pair!.proof);
	});

	it("aborts with node_key_mismatch BEFORE signing hs3 when even 1 bit of the 256-bit key differs", async () => {
		const client = await generateIdentity();
		const realNode = await generateIdentity({ extractable: true });
		const imposterNode = await generateIdentity({ extractable: true });
		const pid = randB64(6);
		const secret = randB64(16);
		const expectedFpB64 = await fingerprintBase64Url(realNode.spki);

		// Case 1: completely different node key
		const pending1 = await startHandshake(client, ids, "Chrome on macOS");
		const { hs2: fakeHs2 } = await answerHandshake(imposterNode, ids, pending1.hs1);
		await expect(
			finishClientHandshake(pending1, fakeHs2, undefined, { pid, secret, expectedNodeFingerprintB64: expectedFpB64 }),
		).rejects.toMatchObject({ code: "node_key_mismatch" });

		// Case 2: 1-bit flip in the last byte of the 256-bit expected fingerprint
		const fpBytes = fromBase64Url(expectedFpB64)!;
		fpBytes[31]! ^= 0x01;
		const flippedFpB64 = toBase64Url(fpBytes);
		const pending2 = await startHandshake(client, ids, "Chrome on macOS");
		const { hs2: realHs2 } = await answerHandshake(realNode, ids, pending2.hs1);
		await expect(
			finishClientHandshake(pending2, realHs2, undefined, { pid, secret, expectedNodeFingerprintB64: flippedFpB64 }),
		).rejects.toBeInstanceOf(ChannelError);
		await expect(
			finishClientHandshake(pending2, realHs2, undefined, { pid, secret, expectedNodeFingerprintB64: flippedFpB64 }),
		).rejects.toMatchObject({ code: "node_key_mismatch" });
	});
});

describe("pair link formatting, parsing, and redaction", () => {
	it("round-trips full URLs, basePaths, compact links, and 3/4/5-part fragments", async () => {
		const node = await generateIdentity({ extractable: true });
		const fpB64 = fingerprintHexToBase64Url(node.fingerprint)!;
		expect(fingerprintBase64UrlToHex(fpB64)).toBe(node.fingerprint);

		const pid = randB64(6);
		const secret = randB64(16);
		const expMs = Math.floor(Date.now() / 1000 + 300) * 1000;

		const url3 = formatPairLink({ origin: "https://pika.example.com", basePath: "/sub", nodeId: "node_1", pid, secret, nodeFingerprintB64: fpB64 });
		expect(url3).toBe(`https://pika.example.com/sub/pair/node_1#${pid}.${secret}.${fpB64}`);
		expect(parsePairLink(url3)).toEqual({
			nodeId: "node_1",
			pid,
			secret,
			nodeFingerprintB64: fpB64,
			nodeFingerprintHex: node.fingerprint,
		});

		const url4c = formatPairLink({
			origin: "https://pika.example.com/",
			nodeId: "node_1",
			pid,
			secret,
			nodeFingerprintB64: fpB64,
			mode: "confirm_on_approver",
		});
		expect(url4c).toBe(`https://pika.example.com/pair/node_1#${pid}.${secret}.${fpB64}.c`);
		expect(parsePairLink(url4c)).toEqual({
			nodeId: "node_1",
			pid,
			secret,
			nodeFingerprintB64: fpB64,
			nodeFingerprintHex: node.fingerprint,
			modeHint: "confirm_on_approver",
		});

		const url5 = formatPairLink({
			origin: "https://pika.example.com/",
			nodeId: "node_1",
			pid,
			secret,
			nodeFingerprintB64: fpB64,
			expiresAt: expMs,
			mode: "confirm_on_approver",
		});
		expect(parsePairLink(url5)).toEqual({
			nodeId: "node_1",
			pid,
			secret,
			nodeFingerprintB64: fpB64,
			nodeFingerprintHex: node.fingerprint,
			expiresAt: expMs,
			modeHint: "confirm_on_approver",
		});

		const compact = formatPairLink({ nodeId: "node_1", pid, secret, nodeFingerprintB64: fpB64 });
		expect(compact).toBe(`node_1#${pid}.${secret}.${fpB64}`);
		expect(parsePairLink(compact)?.nodeFingerprintHex).toBe(node.fingerprint);
		expect(parsePairLink(`#${pid}.${secret}.${fpB64}`, "node_1")?.nodeId).toBe("node_1");

		// Reject truncated fingerprint or short secret
		expect(parsePairLink(`https://pika.example.com/pair/node_1#${pid}.${secret}.${fpB64.slice(0, 20)}`)).toBeUndefined();
		expect(parsePairLink(`https://pika.example.com/pair/node_1#${pid}.${randB64(8)}.${fpB64}`)).toBeUndefined();
	});

	it("redacts full URLs, basePath URLs, URL-encoded fragments, and bare fragments", async () => {
		const node = await generateIdentity({ extractable: true });
		const fpB64 = fingerprintHexToBase64Url(node.fingerprint)!;
		const pid = randB64(6);
		const secret = randB64(16);
		const url = formatPairLink({
			origin: "https://pika.local:5300",
			basePath: "/app",
			nodeId: "648fead9",
			pid,
			secret,
			nodeFingerprintB64: fpB64,
			expiresAt: 1_800_000_000_000,
			mode: "confirm_on_approver",
		});
		const bare = `648fead9#${pid}.${secret}.${fpB64}`;
		const encoded = url.replace("#", "%23");
		const text = `Link: ${url}\nBare: ${bare}\nEnc: ${encoded}\nKeep: https://example.com/docs#section-1`;
		const scrubbed = redactPairLinks(text);
		expect(scrubbed.length).toBe(text.length);
		expect(scrubbed).not.toContain(secret);
		expect(scrubbed).not.toContain(pid);
		expect(scrubbed).toContain("https://example.com/docs#section-1");

		// Raw bytes with invalid UTF-8 (0xff, 0xfe) still scrub cleanly with exact same byte length
		// and without mutating the caller's Buffer in place.
		const invalidUtf8 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(` ${url}\n`, "utf8")]);
		const snapshot = Buffer.from(invalidUtf8);
		const scrubbedBytes = redactPairLinksBytes(invalidUtf8);
		expect(scrubbedBytes.length).toBe(invalidUtf8.length);
		expect(Buffer.from(scrubbedBytes).includes(Buffer.from(secret))).toBe(false);
		expect(scrubbedBytes[0]).toBe(0xff);
		expect(invalidUtf8.equals(snapshot)).toBe(true);

		// Long adversarial input (> 6 MiB) never throws
		expect(() => redactPairLinks(`/pair/a#${"A".repeat(6 * 1024 * 1024)}`)).not.toThrow();
	});

	it("sanitizes browser labels by stripping bidi/invisible chars and capping at 40 code points", () => {
		expect(sanitizeClientLabel("Chrome \u202e1284\u202c")).toBe("Chrome 1284");
		expect(sanitizeClientLabel("Chr\u200bome\u200d on\u2060 iPhone\ufeff")).toBe("Chrome on iPhone");
		expect(sanitizeClientLabel("A".repeat(60))).toBe("A".repeat(40));
		expect(sanitizeClientLabel("\u6f22".repeat(50))).toBe("\u6f22".repeat(40));
		expect(sanitizeClientLabel("\u202e\u200b   ")).toBe("Browser");
	});
});
