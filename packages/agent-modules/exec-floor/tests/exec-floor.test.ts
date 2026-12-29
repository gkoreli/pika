import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentHostContext } from "../../host-context.ts";
import { createModule, execFloorExcludeTools, guardProposeOnlyShell } from "../index.ts";
import { compileLaunchPolicy } from "../../shared/sandbox/launch-policy.ts";
import { canonicalDirectoryIdentity } from "../../shared/sandbox/dir-identity.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0).reverse()) fn();
});

function tempRoot(prefix: string): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("execFloor tool inventory", () => {
	it("read-only excludes all mutating tools", () => {
		const excluded = execFloorExcludeTools("read-only");
		for (const tool of ["write", "edit", "bash", "process_start", "process_restart", "agent_browser", "agent_desktop"]) {
			expect(excluded).toContain(tool);
		}
		expect(execFloorExcludeTools("propose-only")).toEqual([]);
		expect(execFloorExcludeTools("full")).toEqual([]);
		expect(execFloorExcludeTools(undefined)).toEqual([]);
	});

	it("propose-only shell guard blocks push/merge/sudo but allows reads", () => {
		expect(guardProposeOnlyShell("git push origin main")).toContain("git push");
		expect(guardProposeOnlyShell("git merge feature")).toContain("git merge");
		expect(guardProposeOnlyShell("sudo ls")).toContain("sudo");
		expect(guardProposeOnlyShell("bash -c 'git push'")).toBeDefined();
		expect(guardProposeOnlyShell("git status --short")).toBeUndefined();
		expect(guardProposeOnlyShell("ls -la")).toBeUndefined();
	});

	it("publishes proposeOnly only under propose-only", async () => {
		const host = createAgentHostContext({ config: { sandbox: { execFloor: "propose-only" } } });
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const pi = {
			on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, fn),
			registerTool: () => {},
			registerCommand: () => {},
		};
		createModule(host)(pi as never);
		const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "s1" } };
		await handlers.get("session_start")!({}, ctx);
		expect(host.proposeOnly.hasActive()).toBe(true);
		const blocked = handlers.get("tool_call")!({ toolName: "bash", input: { command: "git push" } }, ctx) as { block?: boolean } | undefined;
		expect(blocked?.block).toBe(true);
		const allowed = handlers.get("tool_call")!({ toolName: "bash", input: { command: "git status" } }, ctx);
		expect(allowed).toBeUndefined();
		await handlers.get("session_shutdown")!({}, ctx);
		expect(host.proposeOnly.hasActive()).toBe(false);
	});
});

describe("compileLaunchPolicy meet table", () => {
	it("read-only dominates every layout with zero writable roots", () => {
		const root = tempRoot("floor-readonly-");
		const leaseDir = path.join(root, "lease");
		fs.mkdirSync(leaseDir, { recursive: true });
		const compiled = compileLaunchPolicy(
			{
				kind: "verified_leased_worktree",
				execFloor: "read-only",
				leaseId: "l1",
				slotKind: "writable",
				canonicalPath: leaseDir,
				dirIdentity: canonicalDirectoryIdentity(leaseDir)!,
				commonDir: path.join(root, "common"),
				mainRepoRoot: root,
				tempRoots: [path.join(root, "tmp")],
			},
			[],
		);
		expect(compiled.policy.writableDirectories).toEqual([]);
		expect(compiled.policy.writableFiles).toEqual([]);
		expect(() => compiled.revalidate()).not.toThrow();
	});

	it("propose-only ordinary checkout opens only owned scratch + session temp", () => {
		const root = tempRoot("floor-propose-");
		const scratch = path.join(root, ".pi", "scratch");
		const owned = path.join(scratch, "owned");
		const sessionTmp = path.join(root, "session-tmp");
		fs.mkdirSync(owned, { recursive: true });
		fs.mkdirSync(sessionTmp, { recursive: true });
		const compiled = compileLaunchPolicy(
			{ kind: "ordinary_checkout", execFloor: "propose-only", cwd: root, ownedScratchDirs: ["owned"], approvedGrants: [], tempRoots: [sessionTmp] },
			[],
		);
		expect(compiled.policy.writableDirectories).toContain(owned);
		expect(compiled.policy.writableDirectories).toContain(sessionTmp);
		expect(compiled.policy.writableDirectories).not.toContain(root);
		expect(compiled.policy.readOnly).toContain(root);
	});

	it("propose-only without sessionTmpDir fails closed", () => {
		const root = tempRoot("floor-propose-fail-");
		expect(() =>
			compileLaunchPolicy({ kind: "ordinary_checkout", execFloor: "propose-only", cwd: root, ownedScratchDirs: [], approvedGrants: [], tempRoots: [] }, []),
		).toThrow(/sessionTmpDir/);
	});

	it("verified leased readonly slot keeps the worktree read-only", () => {
		const root = tempRoot("floor-lease-");
		const common = path.join(root, "repo", ".git");
		const leasePath = path.join(common, "pika", "worktrees", "worker", "w1");
		fs.mkdirSync(leasePath, { recursive: true });
		const compiled = compileLaunchPolicy(
			{
				kind: "verified_leased_worktree",
				execFloor: "propose-only",
				leaseId: "l2",
				slotKind: "readonly",
				canonicalPath: leasePath,
				dirIdentity: canonicalDirectoryIdentity(leasePath)!,
				commonDir: common,
				mainRepoRoot: path.join(root, "repo"),
				tempRoots: [path.join(root, "tmp")],
			},
			[],
		);
		expect(compiled.policy.readOnly).toContain(leasePath);
		expect(compiled.policy.writableDirectories).not.toContain(leasePath);
	});

	it("rejects leased worktrees outside <common>/pika/worktrees", () => {
		const root = tempRoot("floor-lease-bad-");
		const outside = path.join(root, "elsewhere");
		fs.mkdirSync(outside, { recursive: true });
		expect(() =>
			compileLaunchPolicy(
				{
					kind: "verified_leased_worktree",
					execFloor: "full",
					leaseId: "l3",
					slotKind: "writable",
					canonicalPath: outside,
					dirIdentity: canonicalDirectoryIdentity(outside)!,
					commonDir: path.join(root, "common"),
					mainRepoRoot: root,
					tempRoots: [],
				},
				[],
			),
		).toThrow(/outside/);
	});

	it("allocated scratch identity mismatch fails closed and revalidate catches replacement", () => {
		const root = tempRoot("floor-alloc-");
		const dest = path.join(root, "agent-scratch", "a1");
		fs.mkdirSync(dest, { recursive: true });
		const identity = canonicalDirectoryIdentity(dest)!;
		const compiled = compileLaunchPolicy(
			{ kind: "allocated_scratch", execFloor: "propose-only", allocationId: "al1", canonicalDest: dest, dirIdentity: identity, tempRoots: [path.join(root, "tmp")] },
			[],
		);
		expect(compiled.policy.writableDirectories).toContain(dest);
		expect(() => compiled.revalidate()).not.toThrow();
		expect(() =>
			compileLaunchPolicy({ kind: "allocated_scratch", execFloor: "full", allocationId: "al2", canonicalDest: dest, dirIdentity: "1:2:3", tempRoots: [] }, []),
		).toThrow(/identity mismatch/);
	});
});
