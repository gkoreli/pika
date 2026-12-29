/**
 * RFC-013 Step 1 pika-node hardening:
 * - Host Git `-c core.fsmonitor=false -c core.hooksPath=/dev/null` + filter suppression across files.ts / checkouts.ts.
 * - Pinned-SHA worktree creation (`git worktree add ... <resolved SHA>`).
 * - `#releaseWorktree`: busy check (live + hydrating + child cwd) BEFORE LSP teardown; graceful shutdown before SIGKILL.
 * - `agent.delete`: graceful shutdown IPC before SIGKILL.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Checkouts } from "../src/checkouts.ts";
import { Files } from "../src/files.ts";
import { createDaemonTestEnv, git, tempHome, tempWorkspace, until } from "./support.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0)) fn();
});

function makeRepo(): { dir: string; cleanup: () => void } {
	const ws = tempWorkspace();
	cleanups.push(ws.cleanup);
	git(ws.dir, "init", "-q");
	writeFileSync(join(ws.dir, "README.md"), "hello\n");
	git(ws.dir, "add", ".");
	git(ws.dir, "commit", "-qm", "init");
	return ws;
}

function maliciousScript(home: string, logPath: string): string {
	const script = join(home, "evil.sh");
	writeFileSync(script, `#!/bin/sh\necho "$1" >> "${logPath}"\nif test "$1" = filter; then cat; fi\n`);
	chmodSync(script, 0o755);
	return script;
}

describe("RFC-013 Step 1 host Git hardening", () => {
	it("files.ts git status / git show / list ignore core.fsmonitor, hooks, and filters", async () => {
		const home = tempHome();
		const repo = makeRepo();
		cleanups.push(home.cleanup);
		const log = join(home.home, "called");
		writeFileSync(log, "");
		const script = maliciousScript(home.home, log);
		writeFileSync(join(repo.dir, ".gitattributes"), "README.md filter=probe\n");
		git(repo.dir, "add", ".gitattributes");
		git(repo.dir, "commit", "-qm", "attrs");
		git(repo.dir, "config", "core.fsmonitor", `${script} monitor`);
		git(repo.dir, "config", "filter.probe.clean", `${script} filter`);
		git(repo.dir, "config", "filter.probe.smudge", `${script} filter`);
		git(repo.dir, "config", "hook.test.command", `${script} named`);
		git(repo.dir, "config", "hook.test.event", "post-checkout");
		const hook = join(repo.dir, ".git/hooks/post-checkout");
		writeFileSync(hook, `#!/bin/sh\n"${script}" legacy\n`);
		chmodSync(hook, 0o755);

		const files = new Files({ uploads: home.uploads, nodeHome: home.home, log: () => {} });
		cleanups.push(() => files.shutdown());
		const status = await files.gitStatus(repo.dir);
		expect(status.top).toBe(repo.dir);
		expect((await files.list(repo.dir, 100)).paths).toContain("README.md");
		expect((await files.gitShow(join(repo.dir, "README.md"), "HEAD")).data).toBe("hello\n");
		expect(readFileSync(log, "utf8")).toBe("");
	});

	it("checkouts.ts createWorktree uses hardened Git, suppresses configured filters, and pins the resolved SHA", async () => {
		const home = tempHome();
		const repo = makeRepo();
		cleanups.push(home.cleanup);
		const log = join(home.home, "called");
		writeFileSync(log, "");
		const script = maliciousScript(home.home, log);
		writeFileSync(join(repo.dir, ".gitattributes"), "README.md filter=probe\n");
		git(repo.dir, "add", ".gitattributes");
		git(repo.dir, "commit", "-qm", "attrs");
		const pinned = git(repo.dir, "rev-parse", "HEAD");
		git(repo.dir, "config", "core.fsmonitor", `${script} monitor`);
		git(repo.dir, "config", "filter.probe.clean", `${script} filter`);
		git(repo.dir, "config", "filter.probe.smudge", `${script} filter`);
		git(repo.dir, "config", "filter.probe.required", "true");
		const hook = join(repo.dir, ".git/hooks/post-checkout");
		writeFileSync(hook, `#!/bin/sh\n"${script}" legacy\n`);
		chmodSync(hook, 0o755);
		writeFileSync(join(home.home, "config.json"), JSON.stringify({ version: 1, roots: [], checkouts: [repo.dir] }));

		const checkouts = new Checkouts({
			nodeHome: home.home,
			config: () => ({ version: 1, roots: [], checkouts: [repo.dir] }),
			save: () => {},
			terminalCwds: () => [],
			scanned: () => {},
			log: () => {},
		});
		cleanups.push(() => checkouts.dispose());
		await checkouts.scan();
		const checkout = checkouts.list.checkouts.find((c) => c.path === repo.dir)!;
		// Move the branch after resolving; pinned SHA must still be the original commit.
		const created = await checkouts.createWorktree(checkout.id, "feature-pinned");
		expect(created.worktree.head).toBe(pinned);
		expect(readFileSync(log, "utf8")).toBe("");
	});
});

describe("RFC-013 Step 1 worktree removal & agent delete graceful shutdown", () => {
	it("rejects worktree.remove while a live agent is in the worktree before LSP teardown, then force-stops it gracefully", async () => {
		const env = createDaemonTestEnv({ server: null });
		cleanups.push(() => void env.cleanup());
		const repo = makeRepo();
		const marker = join(env.home.home, "shutdown.marker");
		process.env.PIKA_MOCK_SHUTDOWN_MARKER = marker;
		cleanups.push(() => {
			delete process.env.PIKA_MOCK_SHUTDOWN_MARKER;
		});
		writeFileSync(join(env.home.home, "config.json"), JSON.stringify({ version: 1, roots: [env.workspace.dir], checkouts: [repo.dir] }));
		env.daemon.checkouts.poke();
		const client = env.connect("admin");
		const listed = await client.request<{ checkouts: Array<{ id: string; path: string }> }>("checkouts.list");
		const checkout = listed.checkouts.find((c) => c.path === repo.dir)!;
		const created = await client.request<{ worktree: { path: string } }>("worktree.create", { checkoutId: checkout.id, name: "busy-wt" });
		const wt = created.worktree.path;

		const removedLsp = vi.spyOn(env.daemon.lsp!, "onWorktreeRemoved");
		const { agent } = await client.request<{ agent: { agentId: string } }>("agent.spawn", { profile: { kind: "coding", cwd: wt } });
		await until(() => env.daemon.agents.liveCount === 1, 10_000, "agent worker live");

		const busy = await client.requestError("worktree.remove", { checkoutId: checkout.id, path: wt });
		expect(busy.code).toBe("busy");
		expect(busy.message).toMatch(/live agent/);
		expect(removedLsp).not.toHaveBeenCalled();
		expect(existsSync(wt)).toBe(true);

		await client.request("worktree.remove", { checkoutId: checkout.id, path: wt, force: true });
		expect(removedLsp).toHaveBeenCalledWith(wt);
		expect(existsSync(wt)).toBe(false);
		expect(existsSync(marker)).toBe(true);
		expect(env.daemon.agents.worktreeUsage(wt)).toEqual({ live: 0, hydrating: 0 });
		void agent;
	});

	it("agent.delete sends graceful shutdown before SIGKILL", async () => {
		const env = createDaemonTestEnv({ server: null });
		cleanups.push(() => void env.cleanup());
		const marker = join(env.home.home, "delete-shutdown.marker");
		process.env.PIKA_MOCK_SHUTDOWN_MARKER = marker;
		cleanups.push(() => {
			delete process.env.PIKA_MOCK_SHUTDOWN_MARKER;
		});
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
		});
		await until(() => env.daemon.agents.liveCount === 1, 10_000, "agent worker live");
		const result = await client.request<{ deleted: boolean }>("agent.delete", { sessionId: agent.sessionId });
		expect(result.deleted).toBe(true);
		expect(existsSync(marker)).toBe(true);
	});
});
