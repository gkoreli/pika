import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FileProposal, Requests } from "@pika/protocol/protocol";
import { afterEach, vi } from "vitest";
import { gitEnv } from "../src/checkouts.ts";
import { Files } from "../src/files.ts";
import { LocalReview } from "../src/local-review.ts";
import { tempHome, tempWorkspace } from "./support.ts";

export const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// All Git invocations run in a new disposable checkout. Even the observations must not refresh its index.
export function git(cwd: string, ...args: string[]) {
	return execFileSync("git", ["--no-optional-locks", "-C", cwd, "-c", "core.hooksPath=/dev/null",
		"-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { env: gitEnv() });
}
export function init(root: string) {
	git(root, "init", "-q", "-b", "main");
	const path = join(root, "Note.md");
	writeFileSync(path, "one\ntwo\nthree\n");
	writeFileSync(join(root, ".gitignore"), "*.png\nprivate\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "initial");
	return path;
}
export function snapshot(dir: string) {
	return {
		status: git(dir, "status", "--porcelain=v1", "-z", "--untracked-files=all"),
		index: readFileSync(join(dir, ".git/index")),
		head: readFileSync(join(dir, ".git/HEAD")),
		commit: git(dir, "rev-parse", "HEAD"),
		branches: git(dir, "for-each-ref", "refs/heads/", "refs/stash", "refs/tags/", "refs/remotes/"),
		config: readFileSync(join(dir, ".git/config")),
		reflog: readFileSync(join(dir, ".git/logs/HEAD")),
	};
}
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const read = (p: string) => readFileSync(p, "utf8");
export const decision = (p: FileProposal, data: string) => ({
	proposalId: p.id, baseHash: hash(read(p.basePath)), copyHash: hash(read(p.copyPath)), data: Buffer.from(data).toString("base64url"),
});

export function fixture() {
	const home = tempHome();
	const { dir, cleanup } = tempWorkspace();
	cleanups.push(home.cleanup, cleanup);
	const path = init(dir);
	const changed = vi.fn();
	const inUse = vi.fn(() => false);
	const background = vi.fn(() => false);
	const files = new Files({ nodeHome: home.home, uploads: home.uploads, log: () => {} });
	const create = () => new LocalReview({ nodeHome: home.home, files, changed, inUse, activity: () => ({ background: background() }), log: () => {} });
	let service = create();
	cleanups.push(async () => { await service.close(); files.shutdown(); });
	const set = (change: Requests["review.set"]["change"], target = path) =>
		service.request({ id: "a", type: "review.set", path: target, change });
	const list = (target = path) => service.request({ id: "b", type: "review.list", path: target });
	const start = (target = path) => set({ kind: "mode", mode: "review" }, target);
	const prepare = async (agentId = "agent", target = path) =>
		(await set({ kind: "prepare", agentId, sessionId: "session" }, target)).proposals.find(c => c.agentId === agentId)!;
	const tool = (target = path) => service.call("agent", "session", { kind: "tool", path: target, turnId: "turn" });
	const turn = (kind: "start" | "end") => service.call("agent", "session", { kind, turnId: "turn" });
	return { get service() { return service; }, dir, path, home, files, start, list, set, prepare, tool, turn, changed, inUse, background, async restart() { await service.close(); service = create(); service.recover(); } };
}
