/**
 * Security regression tests for Findings 3 & 8 (restored full checks):
 * - Through a REAL running Link + Daemon (`world()`), an unallowed browser that completes `hs3`
 *   without `pair` lands in `clients.list.pending` with its attacker-chosen label, is NOT in
 *   `clients.list.clients`, is NOT in the live daemon's `clients.list.pairRequests`, and cannot
 *   execute inner RPCs without explicit approval.
 * - `redactPairLinks` and `redactPairLinksBytes` never throw and stay fast on 16 MiB adversarial inputs.
 */
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { generateIdentity } from "@pika/protocol/crypto";
import { redactPairLinks, redactPairLinksBytes, toBase64Url } from "@pika/protocol/protocol";
import { upsertClient } from "../../src/store.ts";
import { Chan, world } from "../fresh/harness.ts";
import { until } from "../support.ts";

let w: Awaited<ReturnType<typeof world>> | undefined;
afterEach(async () => {
	await w?.stop();
	w = undefined;
});

describe("Security Fix 3: legacy pending never appears as digit-verified pair request or auto-enrols (real daemon)", () => {
	it("no-pair browser finishes hs3 -> recorded in pending only, absent from allowlist and live pairRequests", async () => {
		w = await world();
		const ownerId = await generateIdentity();
		upsertClient(w.home, {
			fingerprint: ownerId.fingerprint,
			publicKey: toBase64Url(ownerId.spki),
			label: "Owner",
			addedAt: Date.now(),
			role: "admin",
		});
		const owner = new Chan(w.s, ownerId);
		await owner.hs1("Owner");
		await owner.finish();
		await owner.wait((m) => m.type === "welcome");

		// Unallowed browser finishes hs3 WITHOUT a pair proof using an attacker-chosen label.
		const strangerId = await generateIdentity();
		const stranger = new Chan(w.s, strangerId);
		await stranger.hs1("iPhone 15 Pro");
		await stranger.finish();
		await until(() => stranger.errors().length > 0, 3_000, "stranger rejected");
		expect(stranger.errors()).toContain("err:client_not_allowed");
		expect(stranger.errors()).toContain("close:client_not_allowed");

		// Live daemon `clients.list`: appears in `pending`, NOT in `clients`, NOT in `pairRequests`.
		const list = (await owner.ask("clients.list")).result as {
			clients: Array<{ fingerprint: string }>;
			pending: Array<{ fingerprint: string; label: string }>;
			pairRequests: Array<{ pid: string }>;
		};
		expect(list.pending.some((p) => p.fingerprint === strangerId.fingerprint && p.label === "iPhone 15 Pro")).toBe(true);
		expect(list.clients.some((c) => c.fingerprint === strangerId.fingerprint)).toBe(false);
		expect(list.pairRequests).toEqual([]);
	});
});

describe("Security Fix 8: 16 MiB linear-time redaction without throwing", () => {
	it("handles 16 MiB adversarial strings and raw buffers in under 2 seconds without throwing", () => {
		const mb16 = 16 * 1024 * 1024;
		const inputs = [
			`..${"a\x1b[0m".repeat(Math.ceil(mb16 / 5))}`,
			`https://pika.example/pair/a#${"A".repeat(mb16)}`,
			`..${"a\\n".repeat(Math.ceil(mb16 / 3))}`,
		];
		for (const text of inputs) {
			const t0 = performance.now();
			const outStr = redactPairLinks(text);
			const outBuf = redactPairLinksBytes(Buffer.from(text, "utf8"));
			const elapsed = performance.now() - t0;
			expect(outStr).toBe(text);
			expect(outBuf.length).toBe(Buffer.byteLength(text, "utf8"));
			expect(elapsed).toBeLessThan(2_000);
		}
	});
});
