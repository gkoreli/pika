import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { cleanups, fixture, git, read } from "./review-setup.ts";
import { tempWorkspace } from "./support.ts";

it("does not mistake a former checkout of the owner's amended commit for an agent commit", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	f.inUse.mockReturnValue(true);
	git(f.dir, "commit", "-q", "--amend", "-m", "owner corrects title");
	git(f.dir, "switch", "-qc", "next");
	writeFileSync(f.path, "second branch\n");
	git(f.dir, "commit", "-qam", "second");
	await f.tool(p.copyPath);
	expect(read(p.copyPath)).toBe("second branch\n");
	await f.restart();
	git(f.dir, "switch", "-q", "main");
	await f.tool(p.copyPath);
	expect(read(p.copyPath)).toBe(read(f.path));
	f.inUse.mockReturnValue(false);
	await f.turn("end");
	expect(existsSync(p.tree)).toBe(false);
});

it.each([true, false])("prepares a sparse copy without fetching omitted blobs (offline %s)", async (offline) => {
	const f = fixture();
	git(f.dir, "config", "uploadpack.allowFilter", "true");
	mkdirSync(join(f.dir, "big"));
	for (let i = 0; i < 5; i++) writeFileSync(join(f.dir, "big", "file" + i), "omitted content " + i);
	git(f.dir, "add", ".");
	git(f.dir, "commit", "-qm", "omitted");
	const clone = tempWorkspace();
	cleanups.push(clone.cleanup);
	git(clone.dir, "clone", "-q", "--filter=blob:none", "--sparse", pathToFileURL(f.dir).href, ".");
	const missing = () =>
		git(clone.dir, "rev-list", "--objects", "--all", "--missing=print")
			.toString()
			.split("\n")
			.filter((s) => s.startsWith("?"))
			.sort();
	const before = missing();
	expect(before.length).toBeGreaterThanOrEqual(5);
	if (offline) git(clone.dir, "remote", "set-url", "origin", pathToFileURL(join(clone.dir, "no-remote")).href);
	const doc = join(clone.dir, "Note.md");
	await f.start(doc);
	const p = await f.prepare("agent", doc);
	expect(read(p.copyPath)).toBe(read(doc));
	expect(missing()).toEqual(before);
	expect(existsSync(join(p.tree, "big"))).toBe(false);
});

it.each(["list", "turn"] as const)("does not publish an unaccepted picture on %s even if the owner mentions it", async (trigger) => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	const base = read(f.path);
	writeFileSync(join(p.tree, "new.png"), "agent's picture");
	writeFileSync(p.copyPath, base + "\n![agent](new.png)\n");
	writeFileSync(f.path, base.replace("one", "![my picture](new.png) one"));
	if (trigger === "list") await f.list();
	else await f.turn("start");
	expect(existsSync(join(f.dir, "new.png"))).toBe(false);
	expect(read(join(p.tree, "new.png"))).toBe("agent's picture");
});

it("keeps a populated scratch registry on refresh and on cleanup", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	const folder = join(p.tree, ".pi", "scratch");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, ".gitignore"), "*\n");
	const file = join(folder, ".registry.json");
	const data = JSON.stringify({ lastSweepAt: new Date().toISOString(), scratch: [{ name: "work" }] }, null, 2) + "\n";
	writeFileSync(file, data);
	git(f.dir, "switch", "-qc", "next");
	await expect(f.tool(p.copyPath)).rejects.toThrow(/other work/);
	await f.turn("end");
	expect(read(file)).toBe(data);
	expect((await f.list()).proposals[0]?.otherFiles).toContain(".pi/scratch/.registry.json");
});
