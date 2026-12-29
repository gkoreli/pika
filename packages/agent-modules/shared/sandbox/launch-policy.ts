import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { MAX_SANDBOX_POLICY_PATHS, countSandboxPolicyPaths, type SandboxPolicy } from "../../sandbox-contract.ts";
import { systemTemporaryRoots } from "./temp-roots.ts";
import type { SandboxGrantContract, VerifiedGitLayout } from "./git-layout.ts";
import { canonicalDirectoryIdentity, sameDirectory } from "./dir-identity.ts";

/**
 * Unified `LaunchLayout` compiler (RFC-013 §7.1) — the sole normative
 * `lease ⊓ execFloor` meet table. Every launch (`bash`, `process_start`,
 * `process_restart`, child foreground `bash`, opt-in `check`) compiles its OS
 * `SandboxPolicy` here. `read-only` strictly dominates every layout;
 * unsupported/inconsistent inputs fail closed before spawn. The returned
 * `revalidate()` re-checks directory identities synchronously at commit time
 * (Linux TOCTOU guard; macOS revalidation is a no-op identity check).
 */

export type ExecFloor = "read-only" | "propose-only" | "full";

export type LaunchLayout =
	| {
			kind: "ordinary_checkout";
			execFloor: ExecFloor;
			cwd: string;
			gitLayout?: VerifiedGitLayout;
			ownedScratchDirs: readonly string[];
			approvedGrants: readonly SandboxGrantContract[];
			tempRoots: readonly string[];
	  }
	| {
			kind: "allocated_scratch";
			execFloor: ExecFloor;
			allocationId: string;
			canonicalDest: string;
			dirIdentity: string;
			tempRoots: readonly string[];
	  }
	| {
			kind: "inherited_child";
			execFloor: ExecFloor;
			parentCwd: string;
			gitLayout?: VerifiedGitLayout;
			parentAllocation?: { allocationId: string; canonicalDest: string; dirIdentity: string };
			parentLease?: { leaseId: string; slotKind: "writable" | "readonly"; canonicalPath: string; dirIdentity: string; commonDir: string; mainRepoRoot: string };
			parentOwnedScratchDirs: readonly string[];
			parentGrants: readonly SandboxGrantContract[];
			tempRoots: readonly string[];
	  }
	| {
			kind: "verified_leased_worktree";
			execFloor: ExecFloor;
			leaseId: string;
			slotKind: "writable" | "readonly";
			canonicalPath: string;
			dirIdentity: string;
			commonDir: string;
			mainRepoRoot: string;
			tempRoots: readonly string[];
	  };

export interface CompiledLaunchPolicy {
	policy: SandboxPolicy;
	/** Canonical key for process-reuse matching (mode + sorted policy). */
	key: string;
	/** Synchronous identity re-check; call inside `commit()` before spawn. */
	revalidate(): void;
}

function canon(p: string): string {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return path.resolve(p);
	}
}

function requireIdentity(canonicalDest: string, dirIdentity: string, label: string): void {
	const current = canonicalDirectoryIdentity(canonicalDest);
	if (!current) throw new Error(`${label} is not a canonical directory: ${canonicalDest}`);
	if (!sameDirectory(dirIdentity, current)) throw new Error(`${label} identity mismatch (replaced?): ${canonicalDest}`);
}

function isManagedWorktreePath(commonDir: string, candidate: string): boolean {
	const base = path.join(commonDir, "pika", "worktrees");
	return candidate === base || candidate.startsWith(base + path.sep);
}

function dedupe(list: string[]): string[] {
	return [...new Set(list)];
}

function meetPolicy(input: {
	writableDirectories: string[];
	writableFiles: string[];
	readOnly: string[];
	fixed: string[];
	deniedReadRoots?: string[];
	readableReopens?: string[];
}): CompiledLaunchPolicy {
	const policy: SandboxPolicy = {
		writableDirectories: dedupe(input.writableDirectories),
		writableFiles: dedupe(input.writableFiles),
		readOnly: dedupe(input.readOnly),
		fixed: dedupe(input.fixed),
		...(input.deniedReadRoots !== undefined ? { deniedReadRoots: dedupe(input.deniedReadRoots) } : {}),
		...(input.readableReopens !== undefined ? { readableReopens: dedupe(input.readableReopens) } : {}),
	};
	if (countSandboxPolicyPaths(policy) > MAX_SANDBOX_POLICY_PATHS) {
		throw new Error(`Compiled sandbox policy exceeds ${MAX_SANDBOX_POLICY_PATHS} paths.`);
	}
	const key = createHash("sha256")
		.update(
			JSON.stringify({
				w: [...policy.writableDirectories].sort(),
				f: [...policy.writableFiles].sort(),
				r: [...policy.readOnly].sort(),
				x: [...policy.fixed].sort(),
				d: [...(policy.deniedReadRoots ?? [])].sort(),
				o: [...(policy.readableReopens ?? [])].sort(),
			}),
		)
		.digest("hex")
		.slice(0, 32);
	return { policy, key, revalidate: () => undefined };
}

function withIdentityRevalidation(base: CompiledLaunchPolicy, checks: Array<() => void>): CompiledLaunchPolicy {
	return {
		...base,
		revalidate: () => {
			for (const check of checks) check();
		},
	};
}

function commonReadOnly(common: string, extra: string[] = []): { readOnly: string[]; fixed: string[] } {
	const readOnly = [path.join(common, "index"), path.join(common, "HEAD"), path.join(common, "config"), path.join(common, "config.worktree"), path.join(common, "hooks"), path.join(common, "pika", "worktrees"), ...extra];
	const fixed = [path.join(common, "config"), path.join(common, "hooks"), path.join(common, "pika", "worktrees")];
	return { readOnly, fixed };
}

/** Compiles a launch policy for `layout` met with `deniedRoots`. The sole normative table. */
export function compileLaunchPolicy(layout: LaunchLayout, deniedRoots: readonly string[]): CompiledLaunchPolicy {
	const denied = deniedRoots.map((root) => canon(root));
	const checks: Array<() => void> = [];

	if (layout.execFloor === "read-only") {
		// read-only strictly dominates every layout and lease: zero writes anywhere.
		const readOnly = [...denied];
		if (layout.kind === "ordinary_checkout") {
			const cwd = canon(layout.cwd);
			readOnly.push(cwd);
			if (layout.gitLayout?.owned && "common" in layout.gitLayout) readOnly.push(layout.gitLayout.common, layout.gitLayout.gitDir!);
		} else if (layout.kind === "allocated_scratch") {
			readOnly.push(layout.canonicalDest);
		} else if (layout.kind === "inherited_child") {
			readOnly.push(canon(layout.parentCwd));
			if (layout.parentAllocation) readOnly.push(layout.parentAllocation.canonicalDest);
			if (layout.parentLease) readOnly.push(layout.parentLease.canonicalPath);
		} else {
			readOnly.push(layout.canonicalPath, layout.mainRepoRoot, layout.commonDir);
			checks.push(() => requireIdentity(layout.canonicalPath, layout.dirIdentity, "Leased worktree"));
		}
		readOnly.push(...systemTemporaryRoots());
		const compiled = meetPolicy({ writableDirectories: [], writableFiles: [], readOnly, fixed: [...denied], deniedReadRoots: denied, readableReopens: [] });
		return withIdentityRevalidation(compiled, checks);
	}

	const floor = layout.execFloor;

	if (layout.kind === "ordinary_checkout") {
		const cwd = canon(layout.cwd);
		const scratchRoot = path.join(cwd, ".pi", "scratch");
		const ownedDirs = layout.ownedScratchDirs.map((name) => path.join(scratchRoot, name));
		const tempRoots = layout.tempRoots.map((t) => canon(t));
		const git = layout.gitLayout;
		const common = git && git.owned && "common" in git ? git.common : undefined;
		const gitDir = git && "gitDir" in git ? (git as { gitDir: string }).gitDir : undefined;

		if (floor === "propose-only") {
			if (tempRoots.length === 0) throw new Error("propose-only ordinary checkout requires a private sessionTmpDir.");
			const readOnly = [...denied, cwd, scratchRoot, ...systemTemporaryRoots().filter((t) => !tempRoots.includes(t))];
			const fixed = [...denied, scratchRoot];
			if (common) {
				readOnly.push(common, ...commonReadOnly(common).readOnly);
				fixed.push(...commonReadOnly(common).fixed);
			}
			if (gitDir) readOnly.push(gitDir);
			const compiled = meetPolicy({
				writableDirectories: [...ownedDirs, ...tempRoots],
				writableFiles: [],
				readOnly,
				fixed,
				deniedReadRoots: denied,
				readableReopens: [...ownedDirs, ...tempRoots],
			});
			return compiled;
		}

		// full
		const writableDirectories = [cwd, ...tempRoots, ...ownedDirs];
		const writableFiles: string[] = [];
		for (const grant of layout.approvedGrants) {
			if (grant.kind === "directory") writableDirectories.push(grant.path);
			else writableFiles.push(grant.path);
		}
		const readOnly = [...denied, scratchRoot];
		const fixed = [...denied, scratchRoot];
		if (common) {
			const parts = commonReadOnly(common);
			// Ordinary checkouts keep <common>/{index,HEAD} writable for git add/commit.
			readOnly.push(path.join(common, "config"), path.join(common, "config.worktree"), path.join(common, "hooks"), path.join(common, "pika", "worktrees"));
			fixed.push(...parts.fixed);
		}
		if (git?.kind === "subdirectory") {
			readOnly.push(canon(git.top));
			fixed.push(canon(git.top));
			if (gitDir) fixed.push(gitDir);
		}
		if (gitDir && git?.owned) writableDirectories.push(gitDir);
		return meetPolicy({ writableDirectories, writableFiles, readOnly, fixed });
	}

	if (layout.kind === "allocated_scratch") {
		const dest = canon(layout.canonicalDest);
		requireIdentity(layout.canonicalDest, layout.dirIdentity, "Allocated scratch");
		checks.push(() => requireIdentity(layout.canonicalDest, layout.dirIdentity, "Allocated scratch"));
		const tempRoots = layout.tempRoots.map((t) => canon(t));
		if (floor === "propose-only") {
			if (tempRoots.length === 0) throw new Error("propose-only allocated scratch requires a private sessionTmpDir.");
			const readOnly = [...denied, ...systemTemporaryRoots().filter((t) => !tempRoots.includes(t))];
			const compiled = meetPolicy({
				writableDirectories: [dest, ...tempRoots],
				writableFiles: [],
				readOnly,
				fixed: [...denied],
				deniedReadRoots: denied,
				readableReopens: [dest, ...tempRoots],
			});
			return withIdentityRevalidation(compiled, checks);
		}
		const compiled = meetPolicy({ writableDirectories: [dest, ...tempRoots], writableFiles: [], readOnly: [...denied], fixed: [...denied], deniedReadRoots: denied, readableReopens: [dest] });
		return withIdentityRevalidation(compiled, checks);
	}

	if (layout.kind === "inherited_child") {
		const parentCwd = canon(layout.parentCwd);
		const scratchRoot = path.join(parentCwd, ".pi", "scratch");
		const ownedDirs = layout.parentOwnedScratchDirs.map((name) => path.join(scratchRoot, name));
		const tempRoots = layout.tempRoots.map((t) => canon(t));
		const git = layout.gitLayout;
		const common = git && git.owned && "common" in git ? git.common : undefined;
		if (layout.parentAllocation) { const alloc = layout.parentAllocation; checks.push(() => requireIdentity(alloc.canonicalDest, alloc.dirIdentity, "Parent allocation")); }
		if (layout.parentLease) { const lease = layout.parentLease; checks.push(() => requireIdentity(lease.canonicalPath, lease.dirIdentity, "Parent lease")); }

		if (floor === "propose-only") {
			if (tempRoots.length === 0) throw new Error("propose-only inherited child requires a private sessionTmpDir.");
			const writableDirectories: string[] = [...ownedDirs, ...tempRoots];
			const readOnly = [...denied, parentCwd, scratchRoot, ...systemTemporaryRoots().filter((t) => !tempRoots.includes(t))];
			const opens: string[] = [...ownedDirs, ...tempRoots];
			if (layout.parentAllocation) {
				writableDirectories.push(layout.parentAllocation.canonicalDest);
				opens.push(layout.parentAllocation.canonicalDest);
			}
			if (layout.parentLease?.slotKind === "writable") {
				writableDirectories.push(layout.parentLease.canonicalPath, layout.parentLease.commonDir);
				opens.push(layout.parentLease.canonicalPath);
				readOnly.push(...commonReadOnly(layout.parentLease.commonDir).readOnly);
			} else if (layout.parentLease?.slotKind === "readonly") {
				readOnly.push(layout.parentLease.canonicalPath);
			}
			if (common) readOnly.push(common);
			const compiled = meetPolicy({
				writableDirectories,
				writableFiles: [],
				readOnly,
				fixed: [...denied, scratchRoot],
				deniedReadRoots: denied,
				readableReopens: opens,
			});
			return withIdentityRevalidation(compiled, checks);
		}

		// full: inherit parent writable roots (readonly lease stays read-only).
		const writableDirectories: string[] = [parentCwd, ...tempRoots, ...ownedDirs];
		const writableFiles: string[] = [];
		for (const grant of layout.parentGrants) {
			if (grant.kind === "directory") writableDirectories.push(grant.path);
			else writableFiles.push(grant.path);
		}
		const readOnly = [...denied, scratchRoot];
		if (layout.parentAllocation) writableDirectories.push(layout.parentAllocation.canonicalDest);
		if (layout.parentLease?.slotKind === "writable") {
			writableDirectories.push(layout.parentLease.canonicalPath);
			readOnly.push(...commonReadOnly(layout.parentLease.commonDir).readOnly);
		} else if (layout.parentLease?.slotKind === "readonly") {
			readOnly.push(layout.parentLease.canonicalPath);
		}
		if (common) readOnly.push(path.join(common, "config"), path.join(common, "config.worktree"), path.join(common, "hooks"), path.join(common, "pika", "worktrees"));
		const compiled = meetPolicy({ writableDirectories, writableFiles, readOnly, fixed: [...denied, scratchRoot] });
		return withIdentityRevalidation(compiled, checks);
	}

	// verified_leased_worktree
	const canonicalPath = canon(layout.canonicalPath);
	const commonDir = canon(layout.commonDir);
	const mainRepoRoot = canon(layout.mainRepoRoot);
	if (!isManagedWorktreePath(commonDir, canonicalPath)) {
		throw new Error(`Leased worktree is outside <common>/pika/worktrees: ${canonicalPath}`);
	}
	requireIdentity(layout.canonicalPath, layout.dirIdentity, "Leased worktree");
	checks.push(() => requireIdentity(layout.canonicalPath, layout.dirIdentity, "Leased worktree"));
	const tempRoots = layout.tempRoots.map((t) => canon(t));
	const gitDir = path.join(commonDir, "worktrees", path.basename(canonicalPath));
	const parts = commonReadOnly(commonDir, [mainRepoRoot]);

	if (layout.slotKind === "readonly") {
		const readOnly = [...denied, canonicalPath, mainRepoRoot, commonDir, ...parts.readOnly, canonicalPath];
		if (floor === "propose-only") readOnly.push(...systemTemporaryRoots().filter((t) => !tempRoots.includes(t)));
		const compiled = meetPolicy({
			writableDirectories: [...tempRoots],
			writableFiles: [],
			readOnly,
			fixed: [...denied, ...parts.fixed],
			deniedReadRoots: denied,
			readableReopens: floor === "propose-only" ? [...tempRoots] : [],
		});
		return withIdentityRevalidation(compiled, checks);
	}

	// writable slot
	const writableDirectories = [canonicalPath, gitDir, path.join(commonDir, "objects"), path.join(commonDir, "refs"), path.join(commonDir, "logs"), ...tempRoots];
	const readOnly = [...denied, mainRepoRoot, commonDir, ...parts.readOnly, path.join(commonDir, "pika", "worktrees")];
	if (floor === "propose-only") readOnly.push(...systemTemporaryRoots().filter((t) => !tempRoots.includes(t)));
	const compiled = meetPolicy({
		writableDirectories,
		writableFiles: [],
		readOnly,
		fixed: [...denied, ...parts.fixed],
		deniedReadRoots: denied,
		readableReopens: floor === "propose-only" ? [canonicalPath, ...tempRoots] : [canonicalPath],
	});
	return withIdentityRevalidation(compiled, checks);
}

