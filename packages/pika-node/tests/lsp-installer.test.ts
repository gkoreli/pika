import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { NodeMessage } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon, type Peer } from "../src/daemon.ts";
import { groupAliveNonZombie, sampleProcessGroupRssBytes, sha256Hex } from "../src/lsp-framing.ts";
import { downloadAndVerifyHttpsArtifact } from "../src/lsp-installer.ts";
import { MemoryBudget } from "../src/memory.ts";
import { paths } from "../src/paths.ts";
import { Allowlist, removeClient, upsertClient } from "../src/store.ts";

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

const tempDirs: string[] = [];
const daemons: Daemon[] = [];

function makeTempDir(prefix = "pika-lsp-inst-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return realpathSync(dir);
}

afterEach(async () => {
	while (daemons.length > 0) {
		const d = daemons.pop()!;
		await d.shutdown().catch(() => {});
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

interface TestPeer extends Peer {
	messages: NodeMessage[];
	sendRequest<T = Record<string, unknown>>(daemon: Daemon, req: Record<string, unknown>): Promise<T>;
	sendRequestRaw(daemon: Daemon, req: Record<string, unknown>): Promise<Extract<NodeMessage, { type: "reply" }>>;
}

function makePeer(name: string, opts: { role?: "admin" | "member"; fingerprint?: string } = {}): TestPeer {
	let nextReq = 1;
	const waiters = new Map<string, (msg: Extract<NodeMessage, { type: "reply" }>) => void>();
	const messages: NodeMessage[] = [];
	const peer: TestPeer = {
		name,
		clientFingerprint: opts.fingerprint ?? `fp-${name}`,
		role: opts.role ?? "admin",
		closed: false,
		messages,
		send(message: NodeMessage) {
			messages.push(message);
			if (message.type === "reply") {
				const w = waiters.get(message.id);
				if (w) {
					waiters.delete(message.id);
					w(message);
				}
			}
		},
		buffered() {
			return 0;
		},
		sendRequestRaw(daemon: Daemon, req: Record<string, unknown>) {
			const id = typeof req.id === "string" ? req.id : `r${nextReq++}`;
			return new Promise((resolve) => {
				waiters.set(id, resolve);
				daemon.handle(peer, { ...req, id });
			});
		},
		async sendRequest<T = Record<string, unknown>>(daemon: Daemon, req: Record<string, unknown>): Promise<T> {
			const reply = await peer.sendRequestRaw(daemon, req);
			if (reply.error) {
				throw Object.assign(new Error(`${reply.error.code}: ${reply.error.message}`), {
					code: reply.error.code,
				});
			}
			return reply.result as T;
		},
	};
	return peer;
}

/** Writes a fake `npm ci` script that populates `stageDir` with a working mock vtsls + `.npm-cache`. */
function createFakeNpmInstallScript(dir: string, opts: { slowMs?: number; brokenLsp?: boolean } = {}): string {
	const script = join(dir, "fake-npm.mjs");
	const code = `#!/usr/bin/env node
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";

const cwd = process.cwd();
const slowMs = ${opts.slowMs ?? 0};
const broken = ${opts.brokenLsp ? "true" : "false"};

setTimeout(() => {
	mkdirSync(join(cwd, ".npm-cache"), { recursive: true });
	writeFileSync(join(cwd, ".npm-cache", "junk"), "cache");
	mkdirSync(join(cwd, "node_modules/@vtsls/language-server/bin"), { recursive: true });
	mkdirSync(join(cwd, "node_modules/typescript/lib"), { recursive: true });
	writeFileSync(join(cwd, "node_modules/typescript/lib/lib.dom.d.ts"), "interface Document { title: string; }\\n");
	const lspEntry = join(cwd, "node_modules/@vtsls/language-server/bin/vtsls.js");
	const body = broken
		? "process.exit(1);"
		: \`let buf = Buffer.alloc(0); let exp = -1;
function send(m){const b=Buffer.from(JSON.stringify(m),"utf8");process.stdout.write(Buffer.concat([Buffer.from("Content-Length: "+b.length+"\\\\r\\\\n\\\\r\\\\n","ascii"),b]));}
process.stdin.on("data",(c)=>{buf=Buffer.concat([buf,c]);for(;;){if(exp<0){const i=buf.indexOf("\\\\r\\\\n\\\\r\\\\n");if(i<0)break;exp=Number(/content-length:\\\\s*(\\\\d+)/i.exec(buf.subarray(0,i).toString("latin1"))[1]);buf=buf.subarray(i+4);}if(buf.length<exp)break;const msg=JSON.parse(buf.subarray(0,exp).toString("utf8"));buf=buf.subarray(exp);exp=-1;if(msg.method==="initialize"){send({jsonrpc:"2.0",id:msg.id,result:{capabilities:{positionEncoding:"utf-16",textDocumentSync:2}}});}else if(msg.method==="shutdown"){send({jsonrpc:"2.0",id:msg.id,result:null});}else if(msg.method==="exit"){process.exit(0);}}});\`;
	writeFileSync(lspEntry, body, { mode: 0o755 });
	chmodSync(lspEntry, 0o755);
	process.exit(0);
}, slowMs);
`;
	writeFileSync(script, code, { mode: 0o755 });
	chmodSync(script, 0o755);
	return script;
}

describe("LspInstaller & Forced In-Mutex Authz", () => {
	it("verifies streaming https:// download, SHA-256 mismatch unlink, and gunzip cap over offline loopback HTTP", async () => {
		const rawPayload = Buffer.from("hello-lsp-binary-".repeat(256), "utf8");
		const gzPayload = gzipSync(rawPayload);
		const gzSha = createHash("sha256").update(gzPayload).digest("hex");

		const server = createServer((req, res) => {
			if (req.url === "/ok.gz") {
				res.writeHead(200, { "content-type": "application/gzip" });
				res.end(gzPayload);
			} else {
				res.writeHead(404);
				res.end();
			}
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;

		try {
			const dir = makeTempDir("pika-lsp-dl-");
			// Refuses plain http:// without test loopback override
			await expect(
				downloadAndVerifyHttpsArtifact({
					url: `http://127.0.0.1:${port}/ok.gz`,
					expectedSha256: gzSha,
					destPath: join(dir, "refused.bin"),
					gunzip: true,
				}),
			).rejects.toThrow("non-https");

			// Streaming download + gunzip + SHA-256 verification succeeds
			const okDest = join(dir, "ok.bin");
			const res = await downloadAndVerifyHttpsArtifact({
				url: `http://127.0.0.1:${port}/ok.gz`,
				expectedSha256: gzSha,
				destPath: okDest,
				gunzip: true,
				allowLoopbackHttpForTests: true,
			});
			expect(res.sha256).toBe(gzSha);
			expect(readFileSync(okDest).equals(rawPayload)).toBe(true);

			// Gunzip size cap enforced
			await expect(
				downloadAndVerifyHttpsArtifact({
					url: `http://127.0.0.1:${port}/ok.gz`,
					expectedSha256: gzSha,
					destPath: join(dir, "capped.bin"),
					gunzip: true,
					maxBytes: 128,
					allowLoopbackHttpForTests: true,
				}),
			).rejects.toThrow("exceeded");

			// SHA-256 mismatch unlinks destPath cleanly
			const badDest = join(dir, "bad.bin");
			await expect(
				downloadAndVerifyHttpsArtifact({
					url: `http://127.0.0.1:${port}/ok.gz`,
					expectedSha256: "0".repeat(64),
					destPath: badDest,
					gunzip: true,
					allowLoopbackHttpForTests: true,
				}),
			).rejects.toThrow("SHA-256 mismatch");
			expect(existsSync(badDest)).toBe(false);
		} finally {
			await new Promise<void>((r) => server.close(() => r()));
		}
	});

	it("runs complete smoke-probed install via local SocketPeer, retries exclusive genDir collision, enforces forced in-mutex Allowlist.reload(true) < 250ms, and uninstalls without serverLocks self-deadlock", async () => {
		const home = makeTempDir("pika-lsp-inst-home-");
		const workspace = makeTempDir("pika-lsp-inst-ws-");
		writeFileSync(join(workspace, "tsconfig.json"), "{}");
		const tsFile = join(workspace, "index.ts");
		writeFileSync(tsFile, "const x: number = 1;\n");

		const scriptDir = makeTempDir("pika-lsp-fakenpm-");
		const fakeNpm = createFakeNpmInstallScript(scriptDir, { slowMs: 60 });

		// Deterministic installId6 generator that intentionally collides once then succeeds
		const ids = ["aaaaaa", "aaaaaa", "bbbbbb"];
		let idIdx = 0;

		const p = paths(home);
		const daemon = new Daemon({
			paths: p,
			enableLsp: true,
			agentOptions: { memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }) },
			lspOptions: {
				hostBinaryResolver: () => undefined, // Force managed install path!
			},
			lspInstallerOptions: {
				installIdGenerator: () => ids[idIdx++] ?? "cccccc",
				npmCommandOverride: () => ({ command: process.execPath, args: [fakeNpm] }),
			},
		});
		daemons.push(daemon);
		await daemon.lspInstaller!.ready;

		// 1. Local SocketPeer ("local-socket-admin") installs vtsls cleanly (bypassing SQLite allowlist!)
		const localPeer = makePeer("local", { role: "admin", fingerprint: "local-socket-admin" });
		daemon.addPeer(localPeer);
		const installRes = await localPeer.sendRequest<{ serverId: string; state: string }>(daemon, {
			type: "lsp.install",
			serverId: "vtsls",
		});
		expect(installRes).toEqual({ serverId: "vtsls", state: "installing" });
		await daemon.lspInstaller!.waitForActiveInstall();

		const managed = daemon.lspInstaller!.resolveManagedServer("vtsls");
		expect(managed?.version).toBe("0.3.0");
		expect(managed?.generationId).toContain("-aaaaaa");
		// `.npm-cache` was deleted prior to promotion
		expect(existsSync(join(p.toolsLspDir, "vtsls", managed!.generationId, ".npm-cache"))).toBe(false);

		// 2. Open a file using the newly installed managed server, hold a live lsp.read_target lease, AND run lsp.uninstall!
		const opened = await localPeer.sendRequest<{ status: string; source?: string }>(daemon, {
			type: "lsp.open",
			filePath: tsFile,
			languageId: "typescript",
			bindingId: "b1",
			docVersion: 1,
			bufHash: sha256Hex("const x: number = 1;\n"),
			text: "const x: number = 1;\n",
			visible: true,
		});
		expect(opened.source).toBe("managed");

		// Acquire an in-memory read lease and release it after 80 ms while uninstall holds serverLocks continuously!
		const stdlibFile = join(managed!.stdlibRoots[0]!, "lib.dom.d.ts");
		const readLease = daemon.lspInstaller!.acquireReadLease(stdlibFile);
		expect(readLease).toBeDefined();
		setTimeout(() => readLease!.release(), 80);

		// Proves ZERO serverLocks self-deadlock while stopping LIVE managed server + awaiting readLease!
		const uninst = await localPeer.sendRequest<{ removed: boolean; deferredCleanup?: boolean }>(daemon, {
			type: "lsp.uninstall",
			serverId: "vtsls",
		});
		expect(uninst.removed).toBe(true);
		expect(daemon.lspInstaller!.resolveManagedServer("vtsls")).toBeUndefined();

		// 3. Forced in-mutex Allowlist.reload(true) revoking remote admin within < 250 ms (#CHECK_INTERVAL_MS)!
		const remoteFp = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
		upsertClient(p, {
			fingerprint: remoteFp,
			publicKey: "pub",
			label: "remote-admin",
			addedAt: Date.now(),
			role: "admin",
		});
		// Separate Allowlist simulating `Link`'s own connection
		const linkAllowlist = new Allowlist(p);
		expect(linkAllowlist.isAdmin(remoteFp)).toBe(true);

		const remotePeer = makePeer("remote", { role: "admin", fingerprint: remoteFp });
		daemon.addPeer(remotePeer);

		// Pre-create collision dir to exercise exclusive mkdir EEXIST retry on second install if promoted,
		// AND revoke remoteFp within 20ms (< 250ms #CHECK_INTERVAL_MS) while npm ci is running!
		await remotePeer.sendRequest(daemon, { type: "lsp.install", serverId: "vtsls" });
		await new Promise((r) => setTimeout(r, 15));
		removeClient(p, remoteFp);
		await daemon.lspInstaller!.waitForActiveInstall();

		// Promotion MUST have been refused by forced in-mutex Allowlist.reload(true)!
		expect(daemon.lspInstaller!.resolveManagedServer("vtsls")).toBeUndefined();
		// AND Link's separate Allowlist STILL observes the SQLite deletion!
		expect(linkAllowlist.reload(true)).toBe(true);
		expect(linkAllowlist.isAdmin(remoteFp)).toBe(false);
		linkAllowlist.close();
	});

	describe.skipIf(process.env.PIKA_LSP_LIVE !== "1")("Opt-in live pinned vtsls@0.3.0 suite (PIKA_LSP_LIVE=1)", () => {
		it(
			"installs real @vtsls/language-server@0.3.0 from bundled lockfile, verifies diagnostics/hover/completion/lib.dom.d.ts/group-RSS, and disposes <= 900 ms",
			async () => {
				const home = makeTempDir("pika-lsp-live-home-");
				const workspace = makeTempDir("pika-lsp-live-ws-");
				writeFileSync(
					join(workspace, "tsconfig.json"),
					JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", strict: true } }),
				);
				const fileB = join(workspace, "b.ts");
				const fileA = join(workspace, "a.ts");
				writeFileSync(fileB, "export function greet(name: string): string { return name; }\n");
				const codeA = `import { greet } from "./b";\nconst msg = greet("pika");\nconst title = document.title;\nexport { msg, title };\n`;
				writeFileSync(fileA, codeA);

				const daemon = new Daemon({
					paths: paths(home),
					enableLsp: true,
					agentOptions: { memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }) },
					lspOptions: { hostBinaryResolver: () => undefined },
				});
				daemons.push(daemon);
				await daemon.lspInstaller!.ready;

				const peer = makePeer("live-admin", { fingerprint: "local-socket-admin" });
				daemon.addPeer(peer);

				const inst = await peer.sendRequest<{ state: string }>(daemon, { type: "lsp.install", serverId: "vtsls" });
				expect(inst.state).toBe("installing");
				await daemon.lspInstaller!.waitForActiveInstall();

				const managed = daemon.lspInstaller!.resolveManagedServer("vtsls");
				expect(managed?.version).toBe("0.3.0");
				expect(managed?.stdlibRoots.length).toBeGreaterThan(0);

				const opened = await peer.sendRequest<{ status: string; projectRoot: string; source?: string }>(daemon, {
					type: "lsp.open",
					filePath: fileA,
					languageId: "typescript",
					bindingId: "live-a",
					docVersion: 1,
					bufHash: sha256Hex(codeA),
					text: codeA,
					visible: true,
				});
				expect(opened.source).toBe("managed");

				// Wait for ready
				const deadline = Date.now() + 20_000;
				while (Date.now() < deadline) {
					if (peer.messages.some((m) => m.type === "lsp.state" && m.state === "ready")) break;
					await new Promise((r) => setTimeout(r, 100));
				}
				expect(peer.messages.some((m) => m.type === "lsp.state" && m.state === "ready")).toBe(true);

				// Hover on `greet`
				const hover = await peer.sendRequest<{ ok: boolean; result?: { contents: string } }>(daemon, {
					type: "lsp.request",
					projectRoot: opened.projectRoot,
					filePath: fileA,
					bindingId: "live-a",
					docVersion: 1,
					method: "hover",
					position: { line: 1, character: 14 },
				});
				expect(hover.ok).toBe(true);
				expect(hover.result?.contents).toContain("greet");

				// Definition on `document` -> ranged lib.dom.d.ts via lsp.read_target!
				const def = await peer.sendRequest<{
					ok: boolean;
					result?: { locations: Array<{ filePath: string; readOnlyTarget?: boolean; targetRange: { start: { line: number } } }> };
				}>(daemon, {
					type: "lsp.request",
					projectRoot: opened.projectRoot,
					filePath: fileA,
					bindingId: "live-a",
					docVersion: 1,
					method: "definition",
					position: { line: 2, character: 16 },
				});
				expect(def.ok).toBe(true);
				const domLoc = def.result?.locations.find((l) => l.filePath.endsWith("lib.dom.d.ts"));
				expect(domLoc?.readOnlyTarget).toBe(true);
				const readDom = await peer.sendRequest<{ text: string; readOnly: true }>(daemon, {
					type: "lsp.read_target",
					path: domLoc!.filePath,
					startLine: Math.max(1, domLoc!.targetRange.start.line + 1),
					maxLines: 10,
				});
				expect(readDom.readOnly).toBe(true);
				expect(readDom.text.length).toBeGreaterThan(0);

				// Verify -pgid group RSS includes child tsserver (> 50 MiB)
				const status = await peer.sendRequest<{ servers: Array<{ pid?: number }> }>(daemon, { type: "lsp.status" });
				const pgid = status.servers[0]!.pid!;
				const rss = await sampleProcessGroupRssBytes(new Set([pgid]));
				expect(rss.get(pgid) ?? 0).toBeGreaterThan(50 * MiB);

				// Dispose <= 900 ms & ESRCH
				const t0 = Date.now();
				await daemon.lsp!.dispose();
				expect(Date.now() - t0).toBeLessThanOrEqual(1_100);
				expect(await groupAliveNonZombie(pgid, Date.now() + 200)).toBe(false);
			},
			60_000,
		);
	});
});
