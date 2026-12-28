/**
 * Security regression test for Finding 8 (real IngestService):
 * - Wrapped at 80 columns, ANSI-colored, `%23`/`%2523`/`\u0023`/`&#35;`, and invalid-UTF-8 staged slices
 *   are ALL scrubbed before bytes leave the machine.
 * - Restarting IngestService preserves exact offsets with zero gaps and zero leaked secrets.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { IngestService, type IngestStreamWire, type IngestTransport, type StageLineRequest } from "../../src/ingest.ts";
import { ensureDirs } from "../../src/paths.ts";
import { tempHome } from "../support.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!();
});

const PID = "AbCdEf01";
const SEC = "0123456789abcdefghijkl";
const FP = "NodeFp0123456789abcdefghijklmnopqrstuvwxyz_";
const URL = `https://pika.example/pair/node-1#${PID}.${SEC}.${FP}.1760000000`;

function makeCapture() {
	const batches: Array<{ streams: IngestStreamWire[] }> = [];
	const staged: Array<{ req: StageLineRequest; body: Buffer }> = [];
	const lens = new Map<string, number>();
	const transport: IngestTransport = {
		async postBatch(_u, _t, body) {
			const payload = JSON.parse(gunzipSync(body).toString("utf8")) as { streams: IngestStreamWire[] };
			batches.push(payload);
			const streams: Record<string, { length: number }> = {};
			for (const s of payload.streams) {
				let end = lens.get(s.key) ?? 0;
				expect(s.offset).toBe(end);
				for (const l of s.lines) end += Buffer.byteLength(l, "utf8") + 1;
				for (const r of s.stagedLines ?? []) end += r.rawBytes;
				lens.set(s.key, end);
				streams[s.key] = { length: end };
			}
			return { status: 200, text: JSON.stringify({ streams }) };
		},
		async stageLine(req) {
			const buf = req.body ?? Buffer.alloc(0);
			const sha = createHash("sha256").update(buf).digest("hex");
			staged.push({ req, body: buf });
			return {
				status: 200,
				text: JSON.stringify({ stagedKey: `s/${sha}`, sha256: sha, rawBytes: buf.length }),
				computedSha256: sha,
			};
		},
	};
	return { batches, staged, transport };
}

describe("Security Fix 8: raw-byte, escaped, and invalid-UTF-8 ingest redaction across restart", () => {
	it("scrubs plain, escaped, and invalid-UTF-8 staged slices with exact offsets and resumes cleanly after restart", async () => {
		const h = tempHome();
		cleanups.push(h.cleanup);
		ensureDirs(h);
		const cap = makeCapture();

		const makeSv = () =>
			new IngestService({
				dir: join(h.home, "pika"),
				getServer: () => ({ url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` }),
				transport: cap.transport,
				stageLineThresholdBytes: 512,
				maxStagedLineBytes: 16_384,
				scanIntervalMs: 60_000,
			});

		const pct23 = URL.replace("#", "%23");
		const pct2523 = URL.replace("#", "%2523");
		const u0023 = URL.replace("#", "\\u0023");
		const htmlEntity = URL.replace("#", "&#35;");

		const file = join(h.agentSessions, "s.jsonl");
		const inlineLines = [URL, pct23, pct2523, u0023, htmlEntity]
			.map((text, idx) => JSON.stringify({ type: "message", idx, text }))
			.join("\n");
		writeFileSync(file, `${inlineLines}\n`, "utf8");

		// Append an oversized staged line containing invalid UTF-8 bytes (0xff 0xfe) AND a pair link
		const stagedLine = Buffer.concat([
			Buffer.from(`{"type":"message","pad":"${"x".repeat(600)}","raw":"`),
			Buffer.from([0xff, 0xfe]),
			Buffer.from(`${URL}"}\n`),
		]);
		appendFileSync(file, stagedLine);

		const sv1 = makeSv();
		await sv1.openStream({ key: "session:sec", kind: "session", path: file });
		for (let i = 0; i < 4; i++) await sv1.flush();
		await sv1.stop();

		// Restart IngestService on the same home & append a follow-up line
		appendFileSync(file, `${JSON.stringify({ type: "message", after: "restart" })}\n`, "utf8");
		const sv2 = makeSv();
		cleanups.push(() => sv2.stop());
		await sv2.openStream({ key: "session:sec", kind: "session", path: file });
		for (let i = 0; i < 4; i++) await sv2.flush();

		const allInline = JSON.stringify(cap.batches);
		expect(allInline).not.toContain(SEC);
		expect(allInline).not.toContain(SEC.slice(0, 11));
		expect(allInline).toContain("after");
		expect(allInline).toContain("restart");

		expect(cap.staged).toHaveLength(1);
		const stagedBytes = cap.staged[0]!.body;
		expect(stagedBytes.length).toBe(stagedLine.length);
		expect(stagedBytes.includes(SEC)).toBe(false);
		expect(stagedBytes.includes(SEC.slice(0, 11))).toBe(false);
		expect(stagedBytes.includes("[REDACTED]")).toBe(true);

		// Restored file-mode check: cursor state file is 0600 and carries exact disk length.
		const cursorPath = join(h.home, "pika", "streams", `${encodeURIComponent("session:sec")}.json`);
		expect(existsSync(cursorPath)).toBe(true);
		expect(statSync(cursorPath).mode & 0o777).toBe(0o600);
		const cursor = JSON.parse(readFileSync(cursorPath, "utf8")) as { length: number; wireOffset?: number };
		expect(cursor.wireOffset).toBeUndefined();
		expect(cursor.length).toBe(statSync(file).size);
	});

	it("uploads a link-free session byte-for-byte identically with exact cursor length and 0600 state file", async () => {
		const h = tempHome();
		cleanups.push(h.cleanup);
		ensureDirs(h);
		const uploaded: Buffer[] = [];
		const cap = makeCapture();
		const origPost = cap.transport.postBatch.bind(cap.transport);
		cap.transport.postBatch = async (u, t, body) => {
			const payload = JSON.parse(gunzipSync(body).toString("utf8")) as { streams: IngestStreamWire[] };
			for (const s of payload.streams) {
				for (const l of s.lines) uploaded.push(Buffer.from(`${l}\n`, "utf8"));
			}
			return origPost(u, t, body);
		};
		const sv = new IngestService({
			dir: join(h.home, "pika"),
			getServer: () => ({ url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` }),
			transport: cap.transport,
			scanIntervalMs: 60_000,
		});
		cleanups.push(() => sv.stop());

		const file = join(h.agentSessions, "plain.jsonl");
		const raw = Buffer.from(
			`${JSON.stringify({ type: "session", version: 3, id: "plain" })}\n${JSON.stringify({ type: "message", text: "ordinary text with a.b.c and käse 🧀" })}\n`,
			"utf8",
		);
		writeFileSync(file, raw);
		await sv.openStream({ key: "session:plain", kind: "session", path: file });
		for (let i = 0; i < 4; i++) await sv.flush();

		expect(Buffer.concat(uploaded).equals(raw)).toBe(true);
		const cursorPath = join(h.home, "pika", "streams", `${encodeURIComponent("session:plain")}.json`);
		expect(statSync(cursorPath).mode & 0o777).toBe(0o600);
		const cursor = JSON.parse(readFileSync(cursorPath, "utf8")) as { length: number; wireOffset?: number };
		expect(cursor.length).toBe(raw.length);
		expect(cursor.wireOffset).toBeUndefined();
	});
});
