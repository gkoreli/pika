import fs from "node:fs/promises";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fixture, git, read, decision, hash } from "./review-setup.ts";

it("refuses before adding a tree when checkout would leave less than two GiB", async () => {
	const f = fixture();
	await f.start();
	const real = await fs.statfs(f.dir, { bigint: true });
	const bytes = 2n * 1024n ** 3n;
	vi.spyOn(fs, "statfs").mockResolvedValue({ ...real, bavail: bytes / real.bsize });
	await expect(f.prepare()).rejects.toThrow(/free.*checkout.*2 GiB/i);
	expect(existsSync(join(f.dir, ".git", "worktrees"))).toBe(false);
	expect((await f.list()).proposals).toHaveLength(0);
});

it("keeps the sole reflog for an agent commit even after resetting HEAD and rejecting", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	writeFileSync(join(p.tree, "work"), "saved");
	git(p.tree, "add", "work");
	git(p.tree, "commit", "-qm", "agent");
	const commit = git(p.tree, "rev-parse", "HEAD").toString().trim();
	git(p.tree, "checkout", "-q", "--detach", "main");
	writeFileSync(p.copyPath, "new text");
	const answer = await f.set({ kind: "reject", ...decision(p, read(p.basePath)) });
	expect(answer.proposals[0]?.headChanged).toBe(true);
	expect(git(p.tree, "reflog", "show", "--format=%H", "HEAD").toString()).toContain(commit);
	git(f.dir, "tag", "kept", commit);
	await f.turn("end");
	expect(existsSync(p.tree)).toBe(false);
});

it("keeps a new nested Git history in a previously tracked directory", async () => {
	const f = fixture();
	mkdirSync(join(f.dir, "src"));
	writeFileSync(join(f.dir, "src", "code"), "tracked");
	git(f.dir, "add", ".");
	git(f.dir, "commit", "-qm", "tracked");
	await f.start();
	const p = await f.prepare();
	const dir = join(p.tree, "src");
	git(dir, "init", "-q");
	git(dir, "add", ".");
	git(dir, "commit", "-qm", "nested");
	await f.turn("end");
	expect((await f.list()).proposals[0]?.otherFiles).toContain("src/.git");
	expect(git(dir, "log", "-1", "--format=%s").toString()).toContain("nested");
});

it.each(["rename", "detached"] as const)("preserves an open proposal over %s", async (mode) => {
	const f = fixture();
	if (mode === "detached") git(f.dir, "switch", "--detach");
	await f.start();
	const p = await f.prepare();
	const change = read(p.copyPath).replace("one", "first");
	writeFileSync(p.copyPath, change);
	if (mode === "rename") git(f.dir, "branch", "-m", "new-name");
	else git(f.dir, "commit", "-q", "--allow-empty", "-m", "later");
	expect((await f.list()).proposals[0]?.issue).toBeUndefined();
	expect(await f.tool(p.copyPath)).toBeUndefined();
	writeFileSync(f.path, change);
	await f.set({ kind: "accept", ...decision(p, change), savedHash: hash(change) });
	expect(read(f.path)).toBe(change);
});

it.each(["list", "turn"] as const)("finishes picture publication on %s after a lost reply without replacing an existing file", async (trigger) => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	const proposal = read(f.path) + "\n![n](new.png)\n![o](old.png)\n![other](later.png)\n";
	writeFileSync(p.copyPath, proposal);
	for (const name of ["new", "old", "later"]) writeFileSync(join(p.tree, name + ".png"), name);
	writeFileSync(join(f.dir, "old.png"), "owner");
	await f.list();
	expect(existsSync(join(f.dir, "new.png"))).toBe(false);
	const selected = proposal.replace("![other](later.png)\n", "");
	const saved = selected.replace("two", "changed by owner");
	writeFileSync(f.path, read(f.path).replace("two", "changed by owner"));
	expect((await f.list()).proposals[0]?.pictureReceipts).toBe(true);
	await f.set({ kind: "preparePictures", ...decision(p, selected), ownerHash: hash(read(f.path)), textHash: hash(saved) });
	expect(existsSync(join(f.dir, "new.png"))).toBe(false);
	writeFileSync(f.path, "\ufeff" + saved.replaceAll("\n", "\r\n"));
	await f.restart();
	if (trigger === "list") await f.list();
	else await f.turn("start");
	expect(read(join(f.dir, "new.png"))).toBe("new");
	expect(read(join(f.dir, "old.png"))).toBe("owner");
	expect(existsSync(join(f.dir, "later.png"))).toBe(false);
});

it("includes ignored local pictures when reserving room for a copy", async () => {
	const f = fixture();
	writeFileSync(f.path, "![local](photo.png)\n");
	writeFileSync(join(f.dir, "photo.png"), Buffer.alloc(1024 * 1024));
	await f.start();
	const real = await fs.statfs(f.dir, { bigint: true });
	const available = 2n * 1024n ** 3n + 512n * 1024n;
	vi.spyOn(fs, "statfs").mockResolvedValue({ ...real, bavail: available / real.bsize });
	await expect(f.prepare()).rejects.toThrow(/free.*checkout.*2 GiB/i);
	expect(existsSync(join(f.dir, ".git", "worktrees"))).toBe(false);
});

it("restores the tracked picture under a private version on a switch at the same commit", async () => {
	const f = fixture();
	const picture = join(f.dir, "tracked.png");
	writeFileSync(picture, "tracked");
	git(f.dir, "add", "-f", "tracked.png");
	git(f.dir, "commit", "-qm", "tracked image");
	writeFileSync(picture, "from disk");
	writeFileSync(f.path, "![local](tracked.png)\n");
	await f.start();
	const p = await f.prepare();
	expect(read(join(p.tree, "tracked.png"))).toBe("from disk");
	git(f.dir, "switch", "-qc", "other");
	writeFileSync(f.path, "No picture\n");
	await f.tool(p.copyPath);
	expect(read(join(p.tree, "tracked.png"))).toBe("tracked");
	expect(read(picture)).toBe("from disk");
	expect((await f.list()).proposals[0]?.otherFiles).toBeUndefined();
});

it("keeps a copy whose empty HEAD log cannot rule out an agent commit", async () => {
	const f = fixture();
	git(f.dir, "config", "core.logAllRefUpdates", "false");
	await f.start();
	const p = await f.prepare();
	writeFileSync(p.copyPath, "agent\n");
	git(p.tree, "commit", "-qam", "agent edit");
	git(p.tree, "checkout", "-q", "--detach", "main");
	expect(git(p.tree, "reflog", "show", "--format=%H", "HEAD").length).toBe(0);
	await f.turn("end");
	expect(existsSync(p.tree)).toBe(true);
	expect((await f.list()).proposals[0]?.headChanged).toBe(true);
});

it.each(["owner", "copy", "image"] as const)("does not publish a picture when %s changed after the receipt", async (what) => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	const selected = read(f.path) + "\n![n](new.png)\n";
	writeFileSync(p.copyPath, selected);
	writeFileSync(join(p.tree, "new.png"), "approved");
	await f.set({ kind: "preparePictures", ...decision(p, selected), ownerHash: hash(read(f.path)), textHash: hash(selected) });
	writeFileSync(f.path, what === "owner" ? selected.replace("one", "changed") : selected);
	if (what === "copy") writeFileSync(p.copyPath, "changed\n" + selected);
	if (what === "image") writeFileSync(join(p.tree, "new.png"), "different");
	await f.list();
	expect(existsSync(join(f.dir, "new.png"))).toBe(false);
	expect(existsSync(join(p.tree, "new.png"))).toBe(true);
});
