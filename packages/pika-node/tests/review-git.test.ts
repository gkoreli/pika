import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cleanups, fixture, git, init, read, snapshot } from "./review-setup.ts";
import { tempWorkspace } from "./support.ts";

it("runs no hooks, monitor or smudge program, and leaves config, refs, reflog and index untouched", async () => {
	const f = fixture();
	const script = join(f.home.home, "observe");
	const log = join(f.home.home, "called");
	writeFileSync(script, `#!/bin/sh\necho "$1" >> "${log}"\nif test "$1" = filter; then cat; fi\n`);
	chmodSync(script, 0o755);
	writeFileSync(join(f.dir, ".gitattributes"), "Note.md filter=probe\n*.bin filter=lfs\n");
	writeFileSync(join(f.dir, "lfs.bin"), "pointer");
	git(f.dir, "add", ".");
	git(f.dir, "commit", "-qm", "filter");
	git(f.dir, "tag", "keep");
	git(f.dir, "update-ref", "refs/remotes/origin/keep", "HEAD");
	const hook = join(f.dir, ".git/hooks/post-checkout");
	writeFileSync(hook, `#!/bin/sh\n"${script}" legacy\n`);
	chmodSync(hook, 0o755);
	for (const [key, value] of Object.entries({
		"filter.lfs.smudge": `${script} lfs`, "filter.lfs.clean": `${script} filter`, "filter.lfs.required": "true",
		"filter.probe.clean": `${script} filter`, "filter.probe.smudge": `${script} filter`, "core.fsmonitor": `${script} monitor`,
		"hook.test.command": `${script} named`, "hook.test.event": "post-checkout", "worktree.useRelativePaths": "true",
	})) git(f.dir, "config", key, value);
	const before = snapshot(f.dir);
	writeFileSync(log, "");
	await f.start();
	const p = await f.prepare();
	writeFileSync(p.copyPath, "work");
	await f.list();
	writeFileSync(p.copyPath, read(f.path));
	await f.turn("end");
	expect.soft(read(log)).toBe("");
	expect.soft(existsSync(p.tree)).toBe(false);
	expect.soft(snapshot(f.dir)).toEqual(before);
	expect(readFileSync(hook, "utf8")).toContain("legacy");
});

it("leaves a long footnote and private non-images out, tolerating a broken picture", async () => {
	const f = fixture();
	writeFileSync(f.path, `[^1]: ${"长".repeat(330)}\n![a](${"长".repeat(330)}.jpg)\n[img]: private\n[env]: .env\n![b][pic]\n[pic]: ok.png\n[^2]: omit.png\n`);
	writeFileSync(join(f.dir, ".env"), "private");
	writeFileSync(join(f.dir, "private"), "private");
	writeFileSync(join(f.dir, "ok.png"), "ok");
	writeFileSync(join(f.dir, "omit.png"), "footnote");
	await f.start();
	const p = await f.prepare();
	expect(read(join(p.tree, "ok.png"))).toBe("ok");
	for (const file of [".env", "private", "omit.png"]) expect(existsSync(join(p.tree, file))).toBe(false);
});

it("copies at most 20 MiB per image and 100 MiB total, and skips non-images", async () => {
	const f = fixture();
	const images = Array.from({ length: 7 }, (_, i) => `${i}.png`);
	writeFileSync(f.path, `[env]: .env\n${images.map(n => `![A](${n})`).join("\n")}\n`);
	writeFileSync(join(f.dir, ".env"), "ignored");
	for (const file of images) {
		writeFileSync(join(f.dir, file), "");
		truncateSync(join(f.dir, file), 20 * 1024 * 1024 + (file === "0.png" ? 1 : 0));
	}
	await f.start();
	const p = await f.prepare();
	expect.soft(existsSync(join(p.tree, ".env"))).toBe(false);
	expect(images.filter(n => existsSync(join(p.tree, n)))).toEqual(images.slice(1, 6));
});

it("recognises hard links, case variants and differently normalised paths on a case-insensitive disk", async (ctx) => {
	const f = fixture();
	const path = join(f.dir, "Étage.md");
	renameSync(f.path, path);
	await f.start(path);
	const alias = join(f.dir, "link");
	linkSync(path, alias);
	const variant = join(f.dir, "e\u0301TAGE.md");
	expect(await f.tool(alias)).toContain("copy at");
	if (!existsSync(variant)) return ctx.skip();
	expect(await f.tool(variant)).toContain("copy at");
	expect((await f.list(variant)).mode).toBe("review");
});

it("follows another branch for an empty proposal in a live working directory", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	f.inUse.mockReturnValue(true);
	git(f.dir, "switch", "-qc", "next");
	writeFileSync(f.path, "on the other branch");
	await f.turn("start");
	expect(await f.tool()).toContain(p.copyPath);
	expect(read(p.copyPath)).toBe(read(f.path));
	expect(read(p.basePath)).toBe(read(f.path));
});

it("prepares and removes a detached copy under both a linked checkout and a submodule", async () => {
	const f = fixture();
	const parent = tempWorkspace();
	cleanups.push(parent.cleanup);
	init(parent.dir);
	git(parent.dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", f.dir, "sub");
	const linked = join(parent.dir, "linked");
	git(f.dir, "worktree", "add", "--detach", linked, "HEAD");
	for (const dir of [join(parent.dir, "sub"), linked]) {
		const file = join(dir, "Note.md");
		writeFileSync(file, "here");
		await f.start(file);
		const p = await f.prepare("agent", file);
		expect(read(p.copyPath)).toBe("here");
		await f.turn("end");
		expect(existsSync(p.tree)).toBe(false);
	}
});

it("supports a bare common directory under explicit-only discovery", async () => {
	const f = fixture();
	const common = join(f.dir, "bare.git");
	git(f.dir, "clone", "-q", "--bare", f.dir, common);
	const dir = join(f.dir, "linked");
	git(f.dir, `--git-dir=${common}`, "worktree", "add", "--detach", dir, "HEAD");
	const config = join(f.home.home, ".gitconfig");
	writeFileSync(config, "[safe]\n bareRepository = explicit\n");
	const old = process.env.HOME;
	process.env.HOME = f.home.home;
	try {
		const path = join(dir, "Note.md");
		await f.start(path);
		const p = await f.prepare("agent", path);
		await f.turn("end");
		expect(existsSync(p.tree)).toBe(false);
	} finally { process.env.HOME = old; }
});

it("verifies the detached HEAD in a reftable repository through Git", async (ctx) => {
	const f = fixture();
	const repo = join(f.dir, "reftable");
	mkdirSync(repo);
	try { git(repo, "init", "-q", "--ref-format=reftable"); }
	catch { return ctx.skip(); } // Old Git versions cannot create this format.
	const path = join(repo, "Note.md");
	writeFileSync(path, "note");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "initial");
	await f.start(path);
	const p = await f.prepare("agent", path);
	await f.turn("end");
	expect(existsSync(p.tree)).toBe(false);
});

it("keeps an edit that Git status hides and a staged version of the document", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	git(p.tree, "update-index", "--assume-unchanged", ".gitignore");
	writeFileSync(join(p.tree, ".gitignore"), "keep this");
	const text = read(p.copyPath);
	writeFileSync(p.copyPath, "staged only");
	git(p.tree, "add", "Note.md");
	writeFileSync(p.copyPath, text);
	await f.turn("end");
	const proposal = (await f.list()).proposals[0]!;
	expect(proposal.otherFiles?.sort()).toEqual([".gitignore", "Note.md"]);
	expect(git(p.tree, "show", ":Note.md").toString()).toBe("staged only");
	expect(read(join(p.tree, ".gitignore"))).toBe("keep this");
});
