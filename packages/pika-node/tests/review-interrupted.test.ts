import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as checkouts from "../src/checkouts.ts";
import { reviewGuard } from "../src/review-guard.ts";
import { decision, fixture, git, hash, read } from "./review-setup.ts";

it("does not lose an output in an uninitialised submodule", async () => {
	const f = fixture();
	const sub = fixture();
	git(f.dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.dir, "vendor/lib");
	git(f.dir, "commit", "-qm", "library");
	await f.start();
	const p = await f.prepare();
	const file = join(p.tree, "vendor/lib/report");
	writeFileSync(file, "result");
	await f.turn("end");
	expect(existsSync(file)).toBe(true);
	expect((await f.list()).proposals[0]?.otherFiles).toContain("vendor/lib");
});

it("can prepare again after the owner saved during checkout, including an ignored picture", async () => {
	const f = fixture();
	writeFileSync(f.path, "![](photo.png)");
	writeFileSync(join(f.dir, "photo.png"), "png");
	await f.start();
	const run = checkouts.execGit;
	const spy = vi.spyOn(checkouts, "execGit").mockImplementation(async (args, options) => {
		const result = await run(args, options);
		if (args.includes("add")) writeFileSync(f.path, "new words");
		return result;
	});
	await expect(f.prepare()).rejects.toThrow(/Try again/);
	spy.mockRestore();
	expect((await f.list()).proposals).toHaveLength(0);
	expect(read((await f.prepare()).copyPath)).toBe("new words");
});

it("bounds both lists, counts the omitted files, and still accepts a document", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	mkdirSync(join(p.tree, "private"));
	for (let i = 0; i < 3250; i++) writeFileSync(join(p.tree, "private", String(i).padStart(240, "x")), "");
	writeFileSync(p.copyPath, "proposal");
	const all = await f.service.request({ type: "review.list", id: "all" });
	expect(JSON.stringify(all).length).toBeLessThan(100_000);
	expect((await f.list()).proposals[0]).toMatchObject({ otherFileCount: 3250 });
	writeFileSync(f.path, "proposal");
	const result = await f.set({ kind: "accept", ...decision(p, "proposal"), savedHash: hash("proposal") });
	expect(result.proposals[0]?.otherFiles?.length).toBeLessThanOrEqual(100);
});

const receipt = (f: ReturnType<typeof fixture>, edit: (record: Record<string, unknown>) => void) => {
	const path = join(f.home.home, "file-review.json");
	const registry = JSON.parse(read(path));
	edit(registry.copies[0]);
	writeFileSync(path, JSON.stringify(registry));
};

it.each(["creating", "removing", "admin"] as const)("finishes a partial %s with an intact receipt", async (phase) => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	receipt(f, (c) => {
		c.phase = phase === "creating" ? phase : "removing";
	});
	if (phase === "admin") rmSync(p.tree, { recursive: true });
	else rmSync(p.copyPath);
	await f.restart();
	expect((await f.list()).proposals).toHaveLength(0);
	expect(existsSync(p.tree)).toBe(false);
	expect(git(f.dir, "worktree", "list", "--porcelain").toString()).not.toContain(p.tree);
});

it("a refused rebase leaves the worker's newer words readable on the old base", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	writeFileSync(f.path, "owner\ntwo\nthree\n");
	const write = f.files.write.bind(f.files);
	vi.spyOn(f.files, "write").mockImplementationOnce(async (...args) => {
		writeFileSync(p.copyPath, "one\ntwo\nworker\n");
		return write(...args);
	});
	await f.turn("start");
	expect((await f.list()).proposals[0]?.issue).toBeUndefined();
	expect(read(p.basePath)).toBe("one\ntwo\nthree\n");
	await f.set({ kind: "reject", ...decision(p, read(p.basePath)) });
});

it("a bad receipt does not cost another document its switch or its proposal", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	writeFileSync(p.copyPath, "new");
	const path = join(f.home.home, "file-review.json");
	const state = JSON.parse(read(path));
	state.copies.push({ id: "broken" });
	writeFileSync(path, JSON.stringify(state));
	await f.restart();
	expect(await f.list()).toMatchObject({ mode: "review", proposals: [{ id: p.id }] });
});

it("a branch created in the copy allows reading and deciding, never automatic removal", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	git(p.tree, "switch", "-qc", "new-place");
	writeFileSync(p.copyPath, "agent");
	expect((await f.list()).proposals[0]?.issue).toBeUndefined();
	await f.set({ kind: "reject", ...decision(p, read(p.basePath)) });
	expect(existsSync(p.tree)).toBe(true);
	expect((await f.list()).proposals[0]?.headChanged).toBe(true);
});

it("retains a removal receipt when the whole volume has gone away", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	receipt(f, (c) => {
		c.phase = "removing";
	});
	const moved = f.dir + "-unmounted";
	renameSync(f.dir, moved);
	try {
		await f.restart();
		expect((await f.list()).proposals[0]?.id).toBe(p.id);
	} finally {
		renameSync(moved, f.dir);
	}
});

it("refreshes HEAD and siblings of the document when changing branch", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	f.inUse.mockReturnValue(true);
	git(f.dir, "switch", "-qc", "next");
	writeFileSync(join(f.dir, "guide"), "new branch");
	git(f.dir, "add", "guide");
	git(f.dir, "commit", "-qm", "guide");
	await f.turn("start");
	expect(git(p.tree, "rev-parse", "HEAD")).toEqual(git(f.dir, "rev-parse", "HEAD"));
	expect(read(join(p.tree, "guide"))).toBe("new branch");
});

it("never advises writing a different file to the original document", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	await f.set({ kind: "mode", mode: "direct" });
	expect(await f.tool(join(p.tree, "chart.svg"))).toBeUndefined();
	rmSync(f.path);
	expect(await f.tool(join(p.tree, "chart.svg"))).toBeUndefined();
});

it.each(["staged", "scratch", "sparse"] as const)("removes an empty %s tree", async (what) => {
	const f = fixture();
	if (what === "sparse") {
		mkdirSync(join(f.dir, "elsewhere"));
		writeFileSync(join(f.dir, "elsewhere/a"), "other");
		git(f.dir, "add", "elsewhere");
		git(f.dir, "commit", "-qm", "other");
		git(f.dir, "sparse-checkout", "set", "--cone", "docs");
	}
	await f.start();
	const p = await f.prepare();
	if (what === "staged") {
		writeFileSync(p.copyPath, "agent");
		git(p.tree, "add", "Note.md");
		writeFileSync(f.path, "agent");
		await f.set({ kind: "accept", ...decision(p, "agent"), savedHash: hash("agent") });
	} else if (what === "scratch") {
		mkdirSync(join(p.tree, ".pi/scratch"), { recursive: true });
		writeFileSync(join(p.tree, ".pi/scratch/.gitignore"), "*\n");
	}
	await f.turn("end");
	expect(existsSync(p.tree)).toBe(false);
});

it("removes a verified copy on confirmed discard, preserving the original", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	writeFileSync(join(p.tree, "extra"), "left");
	await f.set({ kind: "discard", proposalId: p.id, remove: true });
	expect(existsSync(p.tree)).toBe(false);
	expect(read(f.path)).toBe("one\ntwo\nthree\n");
});

it.each(["new", "retry"] as const)("publishes a %s picture once and retires its copy", async (kind) => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	const data = "![](x.png)";
	writeFileSync(p.copyPath, data);
	writeFileSync(f.path, data);
	writeFileSync(join(p.tree, "x.png"), "image");
	const image = join(f.dir, "x.png");
	if (kind === "retry") writeFileSync(image, "image");
	const result = await f.set({ kind: "accept", ...decision(p, data), savedHash: hash(data) });
	expect(result.pictureIssues).toBeUndefined();
	expect(statSync(image).mode & 0o777).toBe(0o666 & ~process.umask());
	expect(existsSync(p.tree)).toBe(false);
});

it("refuses symlink targets and parents, outside paths and a collision differing only in case", async (ctx) => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	const other = fixture();
	const name = join(f.dir, "A.png");
	writeFileSync(name, "mine");
	symlinkSync(other.path, join(f.dir, "b.png"));
	symlinkSync(other.dir, join(f.dir, "images"));
	const data = "![](a.png) ![](b.png) ![](images/c.png) ![](../outside.png)";
	for (const n of ["a.png", "b.png", "images/c.png"]) {
		mkdirSync(join(p.tree, "images"), { recursive: true });
		writeFileSync(join(p.tree, n), "image");
	}
	writeFileSync(f.path, data);
	writeFileSync(p.copyPath, data);
	const result = await f.set({ kind: "accept", ...decision(p, data), savedHash: hash(data) });
	expect(result.pictureIssues?.map((v) => v.path)).toContain("images/c.png");
	expect(result.pictureIssues?.map((v) => v.path)).toContain("b.png");
	expect(read(other.path)).toBe("one\ntwo\nthree\n");
	expect(existsSync(join(other.dir, "c.png"))).toBe(false);
	if (!existsSync(join(f.dir, "a.png"))) return ctx.skip();
	expect(readFileSync(name, "utf8")).toBe("mine");
});

it("keeps a replacement worktree even when asked to discard the old one", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	git(f.dir, "worktree", "move", p.tree, p.tree + "-saved");
	git(f.dir, "worktree", "add", "--detach", p.tree, "HEAD");
	writeFileSync(p.copyPath, "different checkout");
	const result = await f.set({ kind: "discard", proposalId: p.id, remove: true });
	expect(result.retainedTree).toBe(p.tree);
	expect(read(p.copyPath)).toBe("different checkout");
});
it("can acknowledge a complete LF proposal saved with the owner's original BOM and CRLF", async () => {
	const f = fixture();
	writeFileSync(f.path, "\ufeffone\r\ntwo\r\nthree\r\n");
	await f.start();
	const p = await f.prepare();
	const data = "one\nsecond\nthree\n";
	writeFileSync(p.copyPath, data);
	writeFileSync(f.path, "\ufeffowner\r\nsecond\r\nthree\r\n");
	const answer = await f.set({ kind: "accept", ...decision(p, data), savedHash: hash(read(f.path)) });
	expect(answer.proposals).toEqual([]);
});

it("recognises an inserted paragraph already present with a changed heading", async () => {
	const f = fixture();
	const base = "# Plan\n\nSeats 120\n\nThanks\n";
	const proposed = base.replace("Thanks", "Bring water\n\nThanks");
	const owner = proposed.replace("Plan", "Owner");
	writeFileSync(f.path, base);
	await f.start();
	const p = await f.prepare();
	writeFileSync(p.copyPath, proposed);
	writeFileSync(f.path, owner);
	await f.set({ kind: "accept", ...decision(p, proposed), savedHash: hash(owner) });
	expect(read(f.path)).toBe(owner);
});

it("follows a branch whose commit replaces an autosaved document in a resident copy", async () => {
	const f = fixture();
	writeFileSync(f.path, "owner autosave\n");
	const picture = join(f.dir, "art.png");
	writeFileSync(picture, "from previous branch");
	writeFileSync(f.path, "owner autosave\n![old](art.png)\n");
	await f.start();
	const p = await f.prepare();
	f.inUse.mockReturnValue(true);
	git(f.dir, "switch", "-qc", "next");
	writeFileSync(f.path, "committed document\n");
	git(f.dir, "add", "Note.md");
	git(f.dir, "commit", "-qm", "replace note");
	await f.tool(p.copyPath);
	expect(read(p.copyPath)).toBe(read(f.path));
	expect(read(p.basePath)).toBe(read(f.path));
	expect(existsSync(join(p.tree, "art.png"))).toBe(false);
});

it.each(["private", "Note.md"])("rechecks %s after a failed removal before retrying", async (name) => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	receipt(f, (c) => {
		c.phase = "removing";
	});
	const file = join(p.tree, name);
	writeFileSync(file, "a late write");
	await f.restart();
	expect((await f.list()).proposals[0]?.id).toBe(p.id);
	expect(read(file)).toBe("a late write");
});

it.each(["other.txt", "art.png", "Note.md"])("refuses a branch refresh with new work in %s", async (name) => {
	const f = fixture();
	writeFileSync(f.path, "first\n\n![old](art.png)\n");
	writeFileSync(join(f.dir, "art.png"), "my picture");
	await f.start();
	const p = await f.prepare();
	f.inUse.mockReturnValue(true);
	git(f.dir, "switch", "-qc", "second");
	writeFileSync(f.path, "second\n");
	git(f.dir, "add", "Note.md");
	git(f.dir, "commit", "-qm", "replace note");
	const extra = join(p.tree, name);
	writeFileSync(extra, "work of the agent");
	await expect(f.tool(p.copyPath)).rejects.toThrow(/changed|branch/);
	expect(read(extra)).toBe("work of the agent");
	expect(read(f.path)).toBe("second\n");
});

it("never overwrites a previously allowed background edit on a branch refresh", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	f.background.mockReturnValue(true);
	expect(await f.tool(p.copyPath)).toBeUndefined();
	git(f.dir, "switch", "-qc", "next");
	writeFileSync(f.path, "on next\n");
	git(f.dir, "commit", "-qam", "new document");
	// Hold the worker just after permission, let it write immediately after
	// inventory if the parent attempts a destructive checkout.
	const run = checkouts.execGit;
	let switched = false;
	const finishTool = () => writeFileSync(p.copyPath, "from worker\n");
	vi.spyOn(checkouts, "execGit").mockImplementation(async (args, opts) => {
		if (args.includes("switch")) {
			switched = true;
			finishTool();
		}
		return run(args, opts);
	});
	await f.turn("start");
	if (!switched) finishTool();
	f.background.mockReturnValue(false);
	expect(read(p.copyPath)).toBe("from worker\n");
	expect(switched).toBe(false);
	await expect(f.tool(p.copyPath)).rejects.toThrow(/branch/);
	expect(read(f.path)).toBe("on next\n");
});

it("keeps a granted write protected through its Pi result even without a worker count", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	const handlers = new Map<string, (event: unknown, ctx: { cwd: string }) => Promise<unknown>>();
	const { child } = reviewGuard((request) => f.service.call("agent", "session", request));
	child({ on: (name: string, fn: (event: unknown, ctx: { cwd: string }) => Promise<unknown>) => handlers.set(name, fn) } as never);
	const ctx = { cwd: p.tree };
	const event = { toolName: "write", toolCallId: "t", input: { path: "Note.md" } };
	expect(await handlers.get("tool_call")!(event, ctx)).toBeUndefined();
	git(f.dir, "switch", "-qc", "next");
	writeFileSync(f.path, "next\n");
	git(f.dir, "commit", "-qam", "switch");
	await f.turn("start");
	expect(read(p.copyPath)).toBe("one\ntwo\nthree\n");
	writeFileSync(p.copyPath, "from child\n");
	await handlers.get("tool_result")!(event, ctx);
	await expect(f.tool(p.copyPath)).rejects.toThrow(/branch/);
	expect(read(p.copyPath)).toBe("from child\n");
	git(f.dir, "switch", "-q", "main");
	writeFileSync(p.copyPath, read(p.basePath));
	git(f.dir, "switch", "-q", "next");
	await f.tool(p.copyPath);
	expect(read(p.copyPath)).toBe("next\n");
});

it.each(["before", "after"])("releases a timed-out tool when its grant arrives %s agent_end", async (when) => {
	const f = fixture();
	await f.start();
	const copy = await f.prepare();
	const handlers = new Map<string, (event: unknown, ctx: { cwd: string }) => Promise<unknown>>();
	let grant: Promise<string | undefined> | undefined;
	const { child } = reviewGuard(async (request) => {
		if (request.kind !== "tool") return f.service.call("agent", "session", request);
		// Model the host's timeout while the request is still live in the node.
		grant = f.service.call("agent", "session", request);
		return "Review did not answer in time.";
	});
	child({ on: (name: string, fn: (event: unknown, ctx: { cwd: string }) => Promise<unknown>) => handlers.set(name, fn) } as never);
	const ctx = { cwd: copy.tree };
	const event = { toolName: "edit", toolCallId: "late", input: { path: "Note.md" } };
	expect(await handlers.get("tool_call")!(event, ctx)).toMatchObject({ block: true });
	expect(grant).toBeDefined();
	if (when === "before") await grant;
	await handlers.get("agent_end")!({}, ctx);
	expect(await grant).toBeUndefined();
	git(f.dir, "switch", "-qc", "next");
	writeFileSync(f.path, "new branch\n");
	git(f.dir, "commit", "-qam", "next");
	await f.tool(copy.copyPath);
	expect(read(copy.copyPath)).toBe("new branch\n");
});
