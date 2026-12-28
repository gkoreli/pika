/**
 * Review-3 upload & JSON-escape redaction regression suite (Item 5 & P7).
 * Mirrors every active check from `review3/upload.test.ts` (omitting the unpublished `wireOffset` state check).
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { redactPairLinks, redactPairLinksBytes } from "@pika/protocol";
import { IngestService } from "../../src/ingest.ts";
import { ensureDirs } from "../../src/paths.ts";
import { tempHome } from "../support.ts";

const SEC = "0123456789abcdefghijkl";
const FP = "NodeFp0123456789abcdefghijklmnopqrstuvwxyz_";
const F = `AbCdEf01.${SEC}.${FP}`;

function server() {
	const st = { data: Buffer.alloc(0), log: [] as string[] };
	const staged = new Map<string, Buffer>();
	return {
		st,
		transport: {
			async postBatch(_u: string, _t: string, body: Buffer) {
				const lengths: Record<string, { length: number }> = {};
				for (const s of JSON.parse(gunzipSync(body).toString()).streams) {
					st.log.push(`${s.offset}/${st.data.length}`);
					if (s.offset > st.data.length) {
						return { status: 409, text: JSON.stringify({ error: "gap", details: { key: s.key, length: st.data.length } }) };
					}
					st.data = Buffer.concat([
						st.data.subarray(0, s.offset),
						...s.lines.map((l: string) => Buffer.from(`${l}\n`)),
						...(s.stagedLines ?? []).map((r: any) => staged.get(r.stagedKey)!),
					]);
					lengths[s.key] = { length: st.data.length };
				}
				return { status: 200, text: JSON.stringify({ streams: lengths }) };
			},
			async stageLine(r: any) {
				const sha = createHash("sha256").update(r.body).digest("hex");
				staged.set(sha, Buffer.from(r.body));
				return {
					status: 200,
					text: JSON.stringify({ stagedKey: sha, sha256: sha, rawBytes: r.body.length, wireBytes: r.body.length }),
					computedSha256: sha,
				};
			},
		},
	};
}

const make = (home: any, transport: any) =>
	new IngestService({
		dir: join(home.home, "pika"),
		getServer: () => ({ url: "https://p.example", credential: `pkn_${"a".repeat(43)}` }),
		transport,
		scanIntervalMs: 60_000,
		stageLineThresholdBytes: 4096,
	} as any);
const line = (id: number, text: string) => `${JSON.stringify({ id, text })}\n`;

it("P7 ordinary text goes up byte for byte: LF, CRLF, unicode, staged, staged with invalid UTF-8", async () => {
	const home = tempHome();
	ensureDirs(home);
	const { st, transport } = server();
	const file = join(home.agentSessions, "s.jsonl");
	const all = Buffer.concat([
		Buffer.from(line(1, "a.b.c käse 🧀")),
		Buffer.from(line(2, "crlf").replace("\n", "\r\n")),
		Buffer.from(line(3, "v".repeat(5000))),
		Buffer.from(`{"id":4,"text":"${"w".repeat(5000)}`),
		Buffer.from([0xff, 0xfe]),
		Buffer.from('"}\r\n'),
		Buffer.from(line(5, "end")),
	]);
	writeFileSync(file, all);
	const sv = make(home, transport);
	await sv.openStream({ key: "session:s", kind: "session", path: file });
	for (let i = 0; i < 8; i++) await sv.flush();
	await sv.stop();
	home.cleanup();
	expect(st.data.equals(all)).toBe(true);
});

it("P7 a scrubbed line keeps its length and stays JSON, LF and CRLF, inline and staged", async () => {
	const home = tempHome();
	ensureDirs(home);
	const { st, transport } = server();
	const file = join(home.agentSessions, "s.jsonl");
	const url = `https://p.example/pair/n#${F}.c`;
	const all = [
		line(1, url),
		line(2, url).replace("\n", "\r\n"),
		line(3, `${"v".repeat(5000)}${url}`),
		line(4, `${"v".repeat(5000)}${url}`).replace("\n", "\r\n"),
		line(5, "end"),
	].join("");
	writeFileSync(file, all);
	const sv = make(home, transport);
	await sv.openStream({ key: "session:s", kind: "session", path: file });
	for (let i = 0; i < 8; i++) await sv.flush();
	await sv.stop();
	home.cleanup();
	expect(st.data.length).toBe(Buffer.byteLength(all));
	expect(st.data.includes(SEC)).toBe(false);
	expect(
		st.data
			.toString()
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l).id),
	).toEqual([1, 2, 3, 4, 5]);
	expect(st.data.toString().split("\r\n").length).toBe(3);
});

it("Item 5: JSON stays valid when dotted words follow an escaped line break, and tabs/escapes before real fragments still scrub", () => {
	const benign = JSON.stringify({ text: `see\n${"a".repeat(7)}.${"b".repeat(22)}.${"c".repeat(43)}` });
	const outBenign = redactPairLinks(benign);
	expect(() => JSON.parse(outBenign)).not.toThrow();
	expect(JSON.parse(outBenign)).toEqual(JSON.parse(benign));

	for (const sep of [" ", "\t", "\n", "\r", "\\"]) {
		const real = JSON.stringify({ text: `x${sep}${F}` });
		const scrubbed = redactPairLinks(real);
		expect(scrubbed).not.toContain(SEC);
		expect(() => JSON.parse(scrubbed)).not.toThrow();
	}
});

it("P7 time grows linearly with input length", () => {
	const rows: number[] = [];
	for (const mb of [2, 4, 8]) {
		const buf = Buffer.from(`${"abcdefgh.".repeat(3)}${"b".repeat(22)}. word `.repeat(Math.ceil((mb << 20) / 57)));
		const t0 = performance.now();
		redactPairLinksBytes(buf);
		rows.push(performance.now() - t0);
	}
	expect(rows[2]! / rows[0]!).toBeLessThan(10);
});
