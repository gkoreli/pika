/** Review 4: small behavioural checks. Each expectation states the promise, so a red test is a finding. */
import { createServer } from "node:net";
import { afterEach, expect, it } from "vitest";
import { generateIdentity } from "@pika/protocol/crypto";
import { redactPairLinks, toBase64Url } from "@pika/protocol/protocol";
import { runPairCommand } from "../../src/pair-cli.ts";
import { ensureDirs } from "../../src/paths.ts";
import { saveConfig, upsertClient } from "../../src/store.ts";
import { tempHome } from "../support.ts";
import { Chan, pairOf, world } from "../fresh/harness.ts";

let w: Awaited<ReturnType<typeof world>> | undefined;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!();
	await w?.stop();
	w = undefined;
});
const browser = async (label: string) => {
	const id = await generateIdentity();
	upsertClient(w!.home, { fingerprint: id.fingerprint, publicKey: toBase64Url(id.spki), label, addedAt: Date.now(), role: "admin" });
	const c = new Chan(w!.s, id);
	await c.hs1(label);
	await c.finish();
	await c.wait((m) => m.type === "welcome");
	return c;
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

it("a phone that leaves while its third message is being checked leaves no waiting request", async () => {
	w = await world();
	const owner = await browser("owner");
	const left: string[] = [];
	for (let ticks = 0; ticks <= 40; ticks += 2) {
		const inv = (await owner.ask("clients.pair_create")).result;
		const phone = new Chan(w.s, await generateIdentity());
		await phone.hs1("phone");
		await phone.finish(pairOf(inv));
		for (let i = 0; i < ticks; i++) await new Promise((r) => setImmediate(r));
		w.s.send({ type: "close", channel: phone.channel, code: "client_gone" });
		await pause(150);
		const n = (await owner.ask("clients.list")).result.pairRequests.length;
		const told = (await owner.drain()).some((m) => m.type === "clients.pair_requested" && m.pid === inv.pid);
		if (n > 0) left.push(`ticks ${ticks}: waiting request without a channel, state ${w.running.daemon.pairTokens.getStatus(inv.pid)?.state}, announced ${told}`);
	}
	console.log("LEFT-EARLY", JSON.stringify(left));
	expect(left).toEqual([]);
}, 60_000);

it("one request is resolved once: a late Allow after Deny sends no second pair_resolved", async () => {
	w = await world();
	const owner = await browser("owner");
	const inv = (await owner.ask("clients.pair_create")).result;
	const phone = new Chan(w.s, await generateIdentity());
	await phone.hs1("phone");
	await phone.finish(pairOf(inv));
	await phone.wait((m) => m.type === "hs_wait");
	await owner.ask("clients.pair_deny", { pid: inv.pid });
	await owner.ask("clients.pair_approve", { pid: inv.pid, checkCode: phone.code });
	await pause(200);
	const seen = (await owner.drain()).filter((m) => m.type === "clients.pair_resolved" && m.pid === inv.pid).map((m) => m.outcome);
	console.log("RESOLVED", JSON.stringify(seen));
	expect(seen).toEqual(["denied"]);
});

it("pair does not call the link dead while a busy daemon only answers late", async () => {
	const home = tempHome();
	cleanups.push(() => home.cleanup());
	ensureDirs(home);
	saveConfig(home, { version: 1, server: { url: "https://p.example", credential: `pkn_${"a".repeat(43)}` } });
	const id = await generateIdentity();
	const asked: string[] = [];
	const srv = createServer((s) => {
		s.on("error", () => {});
		s.setEncoding("utf8");
		let buf = "";
		s.on("data", (d) => {
			buf += d;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const m = JSON.parse(buf.slice(0, i));
				buf = buf.slice(i + 1);
				asked.push(m.type);
				const say = (x: unknown) => s.writable && s.write(`${JSON.stringify(x)}\n`);
				if (m.type === "hello") say({ type: "welcome" });
				else if (m.type === "local.pair_create")
					say({ type: "reply", id: m.id, result: { pid: "AbCdEf01", secret: "0123456789abcdefghijkl", nodeId: "n", nodeFingerprint: id.fingerprint, remainingMs: 300_000 } });
				else if (m.type === "local.pair_status")
					setTimeout(() => say({ type: "reply", id: m.id, result: { status: { pid: "AbCdEf01", mode: "direct", state: "used", createdAt: 1, remainingMs: 0, requesterLabel: "Safari", requesterFp: id.fingerprint } } }), 3_000);
			}
		});
	});
	await new Promise<void>((r) => srv.listen(home.socket, r));
	cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
	let out = "";
	const code = await runPairCommand(home, ["--no-open"], {
		env: {}, stdinIsTTY: true, onSigint: () => () => {},
		stdout: { isTTY: true, write: (x: unknown) => ((out += x), true) } as never,
		stderr: { write: (x: unknown) => ((out += x), true) } as never,
	});
	console.log("BUSY", code, JSON.stringify(out.split("\n").slice(2)), "cancel sent:", asked.includes("local.pair_cancel"));
	expect(out).not.toMatch(/no longer valid/);
}, 15_000);

it("a fragment after a line break inside JSON inside JSON is scrubbed and stays JSON", () => {
	const F = "AbCdEf01.0123456789abcdefghijkl.NodeFp0123456789abcdefghijklmnopqrstuvwxyz_";
	const once = redactPairLinks(JSON.stringify({ text: `x\n${F}` }));
	const twice = redactPairLinks(JSON.stringify({ tool: JSON.stringify({ text: `x\n${F}` }) }));
	console.log("NESTED once", !once.includes(F), "twice", !twice.includes(F));
	expect(() => JSON.parse(JSON.parse(twice).tool)).not.toThrow();
	expect(once).not.toContain(F);
	expect(twice).not.toContain(F);
});

it("time on long runs of backslashes", () => {
	const rows: number[] = [];
	for (const mb of [0.25, 0.5, 1]) {
		const text = `${"\\".repeat(mb * 1024 * 1024)}tabcdefgh.${"b".repeat(22)}.${"c".repeat(43)}`;
		const t0 = performance.now();
		redactPairLinks(text);
		rows.push(performance.now() - t0);
	}
	console.log("BACKSLASH 0.25/0.5/1 MB ms", rows.map((r) => r.toFixed(0)).join(" "));
	expect(rows[2]!).toBeLessThan(2_000);
}, 60_000);
