/**
 * Unit and real-socket integration tests for ranged `fs.readBytes` (Step 2a):
 * multi-chunk binary reassembly, empty/EOF edge cases, symlink root confinement,
 * FIFO/dir non-blocking rejection, >20 MiB cap, pathPolicy enforcement, and daemon socket RPC.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	FS_READ_BYTES_CAPABILITY,
	fromBase64Url,
	LATEX_LIMITS,
	type Results,
	WEB_PAGE_READ_CAPABILITY,
} from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Files } from "../src/files.ts";
import { cli, git, socketClient, tempHome, tempWorkspace } from "./support.ts";

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(prefix = "pika-read-bytes-"): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeFiles(nodeHome: string, userHome: string): Files {
	const files = new Files({
		uploads: join(nodeHome, "uploads"),
		nodeHome,
		userHome,
		log: () => {},
	});
	cleanups.push(() => files.shutdown());
	return files;
}

describe("Files.readBytes", () => {
	it("reassembles multi-chunk binary PNG/PDF payloads byte-for-byte, and handles empty files and EOF offsets", async () => {
		const nodeHome = tempDir("pika-rb-home-");
		const work = tempDir("pika-rb-work-");
		const files = makeFiles(nodeHome, work);

		// 1. Multi-chunk binary file (~900 KiB > 2 * 384 KiB) with PNG header + random binary bytes
		const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const payload = Buffer.concat([pngHeader, randomBytes(900 * 1024)]);
		const pngPath = join(work, "figure.png");
		writeFileSync(pngPath, payload);

		const chunks: Uint8Array[] = [];
		let offset = 0;
		let iterations = 0;
		for (;;) {
			const res = await files.readBytes(pngPath, offset, LATEX_LIMITS.chunkBytes, work);
			iterations++;
			expect(res.offset).toBe(offset);
			expect(res.size).toBe(payload.length);
			expect(res.stat.size).toBe(payload.length);
			expect(res.stat.mtimeMs).toBeGreaterThan(0);
			expect(res.stat.ctimeMs).toBeGreaterThan(0);
			const decoded = fromBase64Url(res.data);
			expect(decoded).toBeDefined();
			chunks.push(decoded!);
			offset += decoded!.length;
			if (res.eof) break;
		}
		expect(iterations).toBe(3);
		expect(Buffer.concat(chunks).equals(payload)).toBe(true);

		// Custom small chunk length
		const small = await files.readBytes(pngPath, 0, 8, work);
		expect(small.eof).toBe(false);
		expect(Buffer.from(fromBase64Url(small.data)!).equals(pngHeader)).toBe(true);

		// Offset at exact EOF and past EOF
		const atEof = await files.readBytes(pngPath, payload.length, 64, work);
		expect(atEof).toMatchObject({ data: "", offset: payload.length, size: payload.length, eof: true });

		const pastEof = await files.readBytes(pngPath, payload.length + 100, 64, work);
		expect(pastEof).toMatchObject({ data: "", offset: payload.length + 100, size: payload.length, eof: true });

		// 2. Empty (0-byte) file
		const emptyPath = join(work, "empty.bin");
		writeFileSync(emptyPath, Buffer.alloc(0));
		const emptyRes = await files.readBytes(emptyPath, 0, undefined, work);
		expect(emptyRes).toMatchObject({ data: "", offset: 0, size: 0, eof: true, stat: { size: 0 } });
	});

	it("enforces root confinement (rejects outside symlinks/..), allows internal symlinks, rejects FIFOs/dirs, >20 MiB, and pathPolicy", async () => {
		const nodeHome = tempDir("pika-rb-sec-home-");
		const outside = tempDir("pika-rb-sec-out-");
		const root = tempDir("pika-rb-sec-root-");
		const files = makeFiles(nodeHome, outside);

		writeFileSync(join(nodeHome, "secret.json"), "NODE SECRET");
		writeFileSync(join(outside, "secret.pdf"), "%PDF-OUTSIDE");
		mkdirSync(join(root, "figs"), { recursive: true });
		writeFileSync(join(root, "figs", "ok.pdf"), "%PDF-INSIDE");
		symlinkSync(join(root, "figs", "ok.pdf"), join(root, "figs", "internal-link.pdf"));
		symlinkSync(join(outside, "secret.pdf"), join(root, "figs", "escape-link.pdf"));
		symlinkSync(join(nodeHome, "secret.json"), join(root, "figs", "node-home-link.json"));

		// Symlink strictly inside `root` is allowed
		const internal = await files.readBytes(join(root, "figs", "internal-link.pdf"), 0, undefined, root);
		expect(Buffer.from(fromBase64Url(internal.data)!).toString("utf8")).toBe("%PDF-INSIDE");
		expect(internal.eof).toBe(true);

		// Symlink escaping `root` is rejected with outside_roots
		await expect(
			files.readBytes(join(root, "figs", "escape-link.pdf"), 0, undefined, root),
		).rejects.toMatchObject({ code: "outside_roots" });

		// Two-level parent traversal inside `root`, and path stepping out of `root` and back in, are allowed
		mkdirSync(join(root, "a", "b"), { recursive: true });
		mkdirSync(join(root, "assets"), { recursive: true });
		writeFileSync(join(root, "assets", "a.png"), "PNG-INSIDE");
		const twoLevels = await files.readBytes(join(root, "a", "b", "..", "..", "assets", "a.png"), 0, undefined, root);
		expect(Buffer.from(fromBase64Url(twoLevels.data)!).toString("utf8")).toBe("PNG-INSIDE");
		const outAndBack = await files.readBytes(
			join(root, "a", "b", "..", "..", "..", root.split("/").pop()!, "assets", "a.png"),
			0,
			undefined,
			root,
		);
		expect(Buffer.from(fromBase64Url(outAndBack.data)!).toString("utf8")).toBe("PNG-INSIDE");

		// `..` path traversal escaping `root` is rejected with outside_roots
		await expect(
			files.readBytes(join(root, "..", outside.split("/").pop()!, "secret.pdf"), 0, undefined, root),
		).rejects.toMatchObject({ code: "outside_roots" });

		// Directory rejected with io (and root itself rejected with outside_roots)
		await expect(files.readBytes(join(root, "figs"), 0, undefined, root)).rejects.toMatchObject({ code: "io" });
		await expect(files.readBytes(root, 0, undefined, root)).rejects.toMatchObject({ code: "outside_roots" });

		// pathPolicy rejects direct $PIKA_NODE_HOME path AND symlink into $PIKA_NODE_HOME
		await expect(files.readBytes(join(nodeHome, "secret.json"), 0)).rejects.toMatchObject({
			code: "permission_denied",
		});
		await expect(
			files.readBytes(join(root, "figs", "node-home-link.json"), 0, undefined, root),
		).rejects.toMatchObject({ code: "permission_denied" });
		await expect(files.readBytes(join(root, "figs", "ok.pdf"), 0, undefined, nodeHome)).rejects.toMatchObject({
			code: "permission_denied",
		});

		// FIFO rejected without hanging (`O_NONBLOCK` + `!info.isFile()`)
		const fifoPath = join(root, "figs", "pipe.fifo");
		execFileSync("mkfifo", [fifoPath]);
		await expect(files.readBytes(fifoPath, 0, undefined, root)).rejects.toMatchObject({ code: "io" });

		// >20 MiB rejected with too_large
		const hugePath = join(root, "figs", "huge.png");
		writeFileSync(hugePath, "");
		truncateSync(hugePath, LATEX_LIMITS.fileBytes + 1);
		await expect(files.readBytes(hugePath, 0, undefined, root)).rejects.toMatchObject({ code: "too_large" });

		// Missing file returns ENOENT -> not_found via asNodeError (or throws ENOENT directly)
		await expect(files.readBytes(join(root, "figs", "missing.png"), 0, undefined, root)).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("enforces strict webPage allowlist, dotfile/symlink/git-ignored refusal, fs.list realRoot, and fs.read realPath budget", async () => {
		const nodeHome = tempDir("pika-rb-web-home-");
		const base = tempDir("pika-rb-web-base-");
		const repo = join(base, "repo");
		const site = join(repo, "site");
		mkdirSync(join(site, "img"), { recursive: true });
		mkdirSync(join(site, "fonts"), { recursive: true });
		mkdirSync(join(site, ".hidden"), { recursive: true });
		mkdirSync(join(site, "node_modules", "pkg"), { recursive: true });

		git(base, "init", "-q", repo);
		writeFileSync(join(repo, ".gitignore"), "site/gen.png\nsite/ignored.png\n");
		writeFileSync(join(repo, "secret.js"), "REPO_SECRET=1;\n");
		writeFileSync(join(site, "style.css"), "h1 { color: red; }\n");
		writeFileSync(join(site, "app.js"), "window.OK = 1;\n");
		writeFileSync(join(site, "data.json"), '{"ok":true}\n');
		writeFileSync(join(site, "img", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
		writeFileSync(join(site, "img", "icon.svg"), "<svg></svg>");
		writeFileSync(join(site, "fonts", "inter.woff2"), Buffer.from("wOF2"));
		writeFileSync(join(site, ".env"), "SECRET=1\n");
		writeFileSync(join(site, "notes.txt"), "plain text\n");
		writeFileSync(join(site, "key.pem"), "-----BEGIN PRIVATE KEY-----\n");
		writeFileSync(join(site, "Makefile"), "all:\n\techo hi\n");
		writeFileSync(join(site, ".hidden", "a.png"), Buffer.from("hidden"));
		writeFileSync(join(site, "node_modules", "pkg", "a.js"), "module.exports = 1;\n");
		writeFileSync(join(site, "gen.png"), Buffer.from("ignored-gen"));
		writeFileSync(join(site, "ignored.png"), Buffer.from("ignored-target"));

		// Symlinks: outside folder (`../secret.js`), inside repo pointing to `.git/config`, and git-ignored target inside folder
		symlinkSync("../secret.js", join(site, "up.js"));
		symlinkSync(".git/config", join(repo, "c.png"));
		symlinkSync("ignored.png", join(site, "link.png"));
		symlinkSync("img/logo.png", join(site, "ok-link.png"));

		git(repo, "add", ".gitignore", "secret.js", "c.png", "site/style.css", "site/app.js", "site/img/logo.png", "site/ok-link.png", "site/up.js", "site/link.png");
		git(repo, "commit", "-q", "-m", "init web site");

		// Untracked non-ignored files in subfolder (`data.json`, `img/icon.svg`, `fonts/inter.woff2`) stay untracked.
		const files = makeFiles(nodeHome, base);

		// Symlinked site root (like `/tmp` on macOS)
		const siteLink = join(base, "site-link");
		symlinkSync(site, siteLink);

		// 1. `Files.list` returns canonical `realRoot`
		const listed = await files.list(siteLink, 100);
		expect(listed.source).toBe("git");
		expect((listed as { realRoot?: string }).realRoot).toBe(realpathSync.native(site));

		// 2. `Files.read` ALWAYS includes `realPath` for symlinks or throws `too_large` (never silently omits `realPath`)
		const symPath = join(site, "ok-link.png");
		const symReal = realpathSync.native(symPath);
		const readFull = await files.read(symPath);
		expect(readFull.realPath).toBe(symReal);
		const withoutRealBytes = Buffer.byteLength(
			JSON.stringify({
				type: "reply",
				id: "x".repeat(64),
				result: { encoding: readFull.encoding, data: readFull.data, stat: readFull.stat },
			}),
			"utf8",
		);
		// Budget large enough for reply WITHOUT realPath, but too small WITH realPath -> MUST throw too_large!
		await expect(files.read(symPath, withoutRealBytes + 5)).rejects.toMatchObject({ code: "too_large" });

		// 3. `webPage: true` allows git-tracked and non-ignored untracked allowlisted assets/data (CSS, JS, JSON, CSV, TXT, SVG, images, fonts) in subfolder & via symlinked root
		writeFileSync(join(site, "table.csv"), "k,v\na,1\n");
		for (const rel of ["style.css", "app.js", "data.json", "table.csv", "notes.txt", "img/logo.png", "img/icon.svg", "fonts/inter.woff2", "ok-link.png"]) {
			const res = await files.readBytes(join(siteLink, rel), 0, undefined, siteLink, undefined, true);
			expect(res.eof, rel).toBe(true);
			expect(res.size, rel).toBeGreaterThan(0);
		}

		// 4. `webPage: true` works in a git review worktree (`git worktree add`)
		const wtRoot = join(base, "review-wt");
		git(repo, "worktree", "add", "-q", "--detach", wtRoot, "HEAD");
		const wtSite = join(wtRoot, "site");
		writeFileSync(join(wtSite, "gen.png"), Buffer.from("ignored-in-wt"));
		const wtOk = await files.readBytes(join(wtSite, "img", "logo.png"), 0, undefined, wtSite, undefined, true);
		expect(wtOk.size).toBe(4);
		await expect(
			files.readBytes(join(wtSite, "gen.png"), 0, undefined, wtSite, undefined, true),
		).rejects.toMatchObject({ code: "permission_denied" });

		// 5. `webPage: true` works in a plain non-git folder (still enforcing dot/ext/root rules)
		const plain = join(base, "plain-site");
		mkdirSync(plain, { recursive: true });
		writeFileSync(join(plain, "pic.png"), Buffer.from("plain-png"));
		writeFileSync(join(plain, "notes.txt"), "allowed plain text");
		writeFileSync(join(plain, "key.pem"), "nope");
		writeFileSync(join(plain, ".env"), "SECRET=1");
		const plainOk = await files.readBytes(join(plain, "pic.png"), 0, undefined, plain, undefined, true);
		expect(plainOk.size).toBe(9);
		const plainTxt = await files.readBytes(join(plain, "notes.txt"), 0, undefined, plain, undefined, true);
		expect(plainTxt.size).toBe(18);
		await expect(files.readBytes(join(plain, ".env"), 0, undefined, plain, undefined, true)).rejects.toMatchObject({
			code: "permission_denied",
		});
		await expect(files.readBytes(join(plain, "key.pem"), 0, undefined, plain, undefined, true)).rejects.toMatchObject({
			code: "permission_denied",
		});

		// 6. `webPage: true` REFUSES missing root, dotfiles, symlinks outside, symlinks to .git/config, git-ignored files/targets, disallowed extensions, node_modules
		await expect(files.readBytes(join(site, "app.js"), 0, undefined, undefined, undefined, true)).rejects.toMatchObject({
			code: "invalid",
		});
		await expect(files.readBytes(join(site, "up.js"), 0, undefined, site, undefined, true)).rejects.toMatchObject({
			code: "outside_roots",
		});
		for (const denied of [
			join(site, ".env"),
			join(repo, ".git", "config"),
			join(repo, "c.png"),
			join(site, "link.png"),
			join(site, "gen.png"),
			join(site, "key.pem"),
			join(site, "Makefile"),
			join(site, ".hidden", "a.png"),
			join(site, "node_modules", "pkg", "a.js"),
		]) {
			const rootArg = denied.startsWith(site) ? site : repo;
			await expect(files.readBytes(denied, 0, undefined, rootArg, undefined, true), denied).rejects.toMatchObject({
				code: "permission_denied",
			});
		}
	});
});

describe("fs.readBytes over the real daemon unix socket", () => {
	it("advertises fs-read-bytes in welcome.capabilities and serves ranged binary chunks over socket", async () => {
		const home = tempHome();
		const workspace = tempWorkspace();
		cleanups.push(() => {
			try {
				cli(home, ["stop"]);
			} catch {
				/* already stopped */
			}
			home.cleanup();
			workspace.cleanup();
		});

		const imgDir = join(workspace.dir, "paper", "fig");
		mkdirSync(imgDir, { recursive: true });
		const binary = randomBytes(450 * 1024);
		const imgPath = join(imgDir, "chart.png");
		writeFileSync(imgPath, binary);
		const outside = join(workspace.dir, "other.bin");
		writeFileSync(outside, "outside");
		symlinkSync(outside, join(imgDir, "leak.bin"));

		writeFileSync(home.config, JSON.stringify({ version: 1, roots: [workspace.dir] }));
		expect(cli(home, ["start"])).toMatch(/daemon started/);

		const client = await socketClient(home);
		try {
			const welcome = client.inbox.messages.find((m) => m.type === "welcome") as
				| { capabilities?: string[] }
				| undefined;
			expect(welcome?.capabilities).toContain(FS_READ_BYTES_CAPABILITY);
			expect(welcome?.capabilities).toContain(WEB_PAGE_READ_CAPABILITY);

			const paperRoot = join(workspace.dir, "paper");
			const collected: Uint8Array[] = [];
			let offset = 0;
			for (;;) {
				const res = await client.request<Results["fs.readBytes"]>("fs.readBytes", {
					path: imgPath,
					offset,
					length: LATEX_LIMITS.chunkBytes,
					root: paperRoot,
				});
				const decoded = fromBase64Url(res.data)!;
				collected.push(decoded);
				offset += decoded.length;
				if (res.eof) break;
			}
			expect(Buffer.concat(collected).equals(binary)).toBe(true);

			// Symlink escaping root rejected over socket
			const esc = await client.requestError("fs.readBytes", {
				path: join(imgDir, "leak.bin"),
				offset: 0,
				root: paperRoot,
			});
			expect(esc.code).toBe("outside_roots");

			// Denied $PIKA_NODE_HOME rejected over socket
			const denied = await client.requestError("fs.readBytes", {
				path: home.config,
				offset: 0,
			});
			expect(denied.code).toBe("permission_denied");
		} finally {
			client.close();
		}
	});
});
