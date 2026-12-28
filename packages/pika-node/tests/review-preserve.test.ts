import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentInfo, FileReview } from "@pika/protocol/protocol";
import { expect, it, vi } from "vitest";
import { cleanups, decision, fixture, git, hash, init, read } from "./review-setup.ts";
import { createDaemonTestEnv, REAL_AGENT_WORKER } from "./support.ts";

it("lists ignored, untracked, staged and committed changes, and never removes a changed HEAD", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	writeFileSync(join(p.tree, "code"), "source");
	git(p.tree, "add", "code");
	git(p.tree, "commit", "-qm", "work in the copy");
	writeFileSync(join(p.tree, "image.png"), "asset");
	writeFileSync(join(p.tree, "second.md"), "another document");
	writeFileSync(join(p.tree, ".gitignore"), "private\n*.png\n");
	git(p.tree, "add", ".gitignore");
	await f.turn("end");
	expect(existsSync(p.tree)).toBe(true);
	const item = (await f.list()).proposals[0]!;
	expect(item.otherFiles?.sort()).toEqual([".gitignore", "code", "image.png", "second.md"]);
	expect(item.headChanged).toBe(true);
	expect(item.state).toBe("open");
});

it("retains even a clean detached commit and an ignored file alone", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	git(p.tree, "commit", "--allow-empty", "-qm", "keep the commit");
	const other = await f.prepare("agent2");
	writeFileSync(join(other.tree, "private"), "notes");
	await f.restart();
	expect((await f.list()).proposals).toHaveLength(2);
	expect(existsSync(p.tree)).toBe(true);
	expect(read(join(other.tree, "private"))).toBe("notes");
});

it("publishes only new pictures of the accepted edit and never replaces an existing destination", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	mkdirSync(join(p.tree, "img"));
	writeFileSync(join(p.tree, "img/a.png"), "new");
	writeFileSync(join(p.tree, "img/b.png"), "later");
	writeFileSync(join(p.tree, "img/c.png"), "clash");
	mkdirSync(join(f.dir, "img"));
	writeFileSync(join(f.dir, "img/c.png"), "mine");
	const first = "![chart](img/a.png)\n![conflict](img/c.png)\n";
	writeFileSync(p.copyPath, `${first}![later](img/b.png)\n`);
	const listed = (await f.list()).proposals[0]!;
	expect(listed.pictures?.map(x => x.path).sort()).toEqual(["img/a.png", "img/b.png", "img/c.png"]);
	expect(listed.pictures?.find(x => x.path === "img/c.png")?.issue).toMatch(/exists/);
	writeFileSync(f.path, first);
	const after = await f.set({ kind: "accept", ...decision(p, first), savedHash: hash(first) });
	expect(after.pictureIssues).toEqual([{ path: "img/c.png", issue: expect.stringMatching(/exists/) }]);
	expect(read(join(f.dir, "img/a.png"))).toBe("new");
	expect(read(join(f.dir, "img/c.png"))).toBe("mine");
	expect(existsSync(join(f.dir, "img/b.png"))).toBe(false);
	expect(read(join(p.tree, "img/c.png"))).toBe("clash");
});

it("does not allow a write anywhere under a removed copy, even after switching to Direct", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	await f.turn("end");
	await f.set({ kind: "mode", mode: "direct" });
	expect(existsSync(p.tree)).toBe(false);
	expect(await f.tool(p.copyPath)).toMatch(/closed|no longer/);
	expect(await f.tool(join(p.tree, "sub", "other"))).toMatch(/closed|no longer/);
});

it("keeps the refused edit of a real background Pi child alive across the parent's agent_end", async () => {
	const env = createDaemonTestEnv({ server: null, agentOptions: {
		workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: false,
	} });
	cleanups.push(() => env.cleanup());
	const path = init(env.workspace.dir);
	const dir = join(env.home.agentDir, "agents");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "review-child.md"), "---\nname: review-child\ndescription: Review fixture\nwrite: true\ntools: write\n---\nEdit the document.\n");
	const client = env.connect();
	const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir } });
	const { agentId } = agent;
	await client.request("agent.attach", { agentId });
	await client.request("review.set", { path, change: { kind: "mode", mode: "review" } });
	const p = (await client.request<FileReview>("review.set", { path, change: { kind: "prepare", agentId } })).proposals[0]!;
	const calls = vi.spyOn(env.daemon.review, "call");
	const prompt = `__FAUX_CALL_TOOL__ write ${JSON.stringify({ path, content: "wrong" })} __FAUX_THEN_SLEEP__ 4500`;
	const message = `__FAUX_CALL_TOOL__ worker ${JSON.stringify({ action: "spawn", role: "review-child", prompt, description: "Review test", background: true })}`;
	await client.request("agent.command", { agentId, command: { type: "prompt", message } });
	await client.inbox.waitFor(m => m.type === "agent.event" && (m.event as { type: string }).type === "agent_end", 15_000);
	await vi.waitFor(() => expect(env.daemon.agents.catalogRecords().find(c => c.agentId === agentId)?.runState).toBe("idle"), { timeout: 5000 });
	expect((await client.request<{ agents: AgentInfo[] }>("agent.list")).agents[0]?.activeDescendants).toBeGreaterThan(0);
	expect(read(path)).toBe("one\ntwo\nthree\n");
	expect(existsSync(p.tree)).toBe(true);
	await vi.waitFor(async () => {
		const i = calls.mock.calls.findIndex(([, , c]) => c.kind === "tool" && c.path === path);
		expect(i).toBeGreaterThanOrEqual(0);
		expect(await calls.mock.results[i]?.value).toContain(p.copyPath);
	}, { timeout: 15_000 });
	await vi.waitFor(() => expect(existsSync(p.tree)).toBe(false), { timeout: 15_000 });
	expect(read(path)).toBe("one\ntwo\nthree\n");
	expect((await client.request<{ agents: AgentInfo[] }>("agent.list")).agents[0]?.activeDescendants).toBe(0);
}, 45_000);

it("does no recovery while a contender is still constructing a daemon before bind", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	const other = createDaemonTestEnv({ home: f.home, server: null });
	cleanups.push(() => other.cleanup());
	// Wait for a round trip on its queue while the daemon has no socket.
	await other.daemon.review.request({ type: "review.list", id: "test", path: f.path });
	expect(existsSync(p.tree)).toBe(true);
});

it("keeps work that replaced a picture installed by Review, even when the file is ignored", async () => {
	const f = fixture();
	writeFileSync(f.path, "![old](old.png)");
	writeFileSync(join(f.dir, "old.png"), "owner");
	await f.start();
	const p = await f.prepare();
	const other = await f.prepare("agent2");
	writeFileSync(join(p.tree, "old.png"), "different");
	await f.restart();
	const state = await f.list();
	expect(state.proposals.map(c => c.otherFiles)).toEqual([["old.png"]]);
	expect(existsSync(other.tree)).toBe(false);
	expect(read(join(p.tree, "old.png"))).toBe("different");
	expect(read(join(f.dir, "old.png"))).toBe("owner");
});

it("reports a picture created by the owner between listing and acceptance", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	const data = "![new](new.png)";
	writeFileSync(p.copyPath, data);
	writeFileSync(join(p.tree, "new.png"), "proposed");
	expect((await f.list()).proposals[0]?.pictures).toEqual([{ path: "new.png" }]);
	writeFileSync(join(f.dir, "new.png"), "owner");
	writeFileSync(f.path, data);
	const result = await f.set({ kind: "accept", ...decision(p, data), savedHash: hash(data) });
	expect(result.pictureIssues?.[0]?.issue).toContain("exists");
	expect(read(join(f.dir, "new.png"))).toBe("owner");
	expect(read(join(p.tree, "new.png"))).toBe("proposed");
});
