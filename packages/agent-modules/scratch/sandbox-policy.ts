import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { systemTemporaryRoots } from "../shared/sandbox/temp-roots.ts";
import type { SandboxPolicy } from "../sandbox-contract.ts";
import { containsPath, resolveCanonicalPath, scratchDir } from "./policy.ts";
import { filterValidGrants, type SandboxGrant } from "./sandbox-grants.ts";

/**
 * Git layout discovery + base sandbox policy compilation (RFC-013 §6.2, §7.1).
 * The unified floor/lease meet table lives in
 * `shared/sandbox/launch-policy.ts` (Step 3); this module discovers the
 * verified layout and compiles the ordinary-checkout base policy that
 * `compileLaunchPolicy` refines.
 */
export type VerifiedGitLayout =
	| { kind: "checkout"; top: string; common: string; gitDir: string; owned: true }
	| { kind: "linked_worktree"; top: string; gitDir: string; common: string; mainRepoRoot: string; owned: true }
	| { kind: "submodule"; top: string; gitDir: string; common: string; owned: true }
	| { kind: "subdirectory"; top: string; common: string; gitDir: string; owned: true }
	| { kind: "separate_unverified"; gitDir: string; owned: false }
	| { kind: "none"; owned: false };

function isDir(p: string): boolean {
	try {
		return fs.lstatSync(p).isDirectory();
	} catch {
		return false;
	}
}
function isFile(p: string): boolean {
	try {
		return fs.lstatSync(p).isFile();
	} catch {
		return false;
	}
}
function validCommonDir(dir: string): boolean {
	return (
		isDir(dir) &&
		isFile(path.join(dir, "HEAD")) &&
		isDir(path.join(dir, "objects")) &&
		(isDir(path.join(dir, "refs")) || isDir(path.join(dir, "reftable")))
	);
}

function submoduleWorktree(gitDir: string): string | undefined {
	try {
		const out = execFileSync("git", ["config", "--file", path.join(gitDir, "config"), "--null", "--get", "core.worktree"], {
			encoding: "utf8",
			env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
			timeout: 5_000,
		});
		const value = out.split("\0")[0]?.trim();
		return value ? resolveCanonicalPath(value, gitDir) : undefined;
	} catch {
		return undefined;
	}
}

/** Discovers the verified Git layout for `cwd` via lstat/realpath only (never trusting unverified pointers). */
export function discoverVerifiedGitLayout(cwd: string): VerifiedGitLayout {
	const canonicalCwd = resolveCanonicalPath(cwd);
	let current = canonicalCwd;
	while (true) {
		const dotGit = path.join(current, ".git");
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(dotGit);
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return { kind: "none", owned: false };
			current = parent;
			continue;
		}
		const belowRoot = current !== canonicalCwd;
		if (stat.isDirectory()) {
			const gitDir = fs.realpathSync.native(dotGit);
			if (!validCommonDir(gitDir)) return { kind: "separate_unverified", gitDir, owned: false };
			return belowRoot
				? { kind: "subdirectory", top: current, common: gitDir, gitDir, owned: true }
				: { kind: "checkout", top: current, common: gitDir, gitDir, owned: true };
		}
		if (!stat.isFile()) return { kind: "separate_unverified", gitDir: dotGit, owned: false };
		let gitDirRaw: string | undefined;
		try {
			const firstLine = fs.readFileSync(dotGit, "utf8").split(/\r?\n/, 1)[0] ?? "";
			gitDirRaw = /^gitdir:\s*(.+)$/.exec(firstLine)?.[1]?.trim();
		} catch {
			return { kind: "separate_unverified", gitDir: dotGit, owned: false };
		}
		if (!gitDirRaw) return { kind: "separate_unverified", gitDir: dotGit, owned: false };
		const gitDir = resolveCanonicalPath(path.resolve(current, gitDirRaw));
		const commondirFile = path.join(gitDir, "commondir");
		if (isFile(commondirFile)) {
			try {
				const relCommon = fs.readFileSync(commondirFile, "utf8").split(/\r?\n/, 1)[0]?.trim();
				const common = relCommon ? resolveCanonicalPath(path.resolve(gitDir, relCommon)) : gitDir;
				// Backlink check: `<common>/worktrees/<id>/gitdir` must point at `<top>/.git`.
				const backlink = path.join(common, "worktrees", path.basename(gitDir), "gitdir");
				const backlinkOk = isFile(backlink) && fs.readFileSync(backlink, "utf8").trim() === dotGit;
				if (validCommonDir(common) && backlinkOk) {
					return { kind: belowRoot ? "subdirectory" : "linked_worktree", top: current, gitDir, common: belowRoot ? common : common, mainRepoRoot: path.dirname(common), owned: true } as VerifiedGitLayout;
				}
				return { kind: "separate_unverified", gitDir, owned: false };
			} catch {
				return { kind: "separate_unverified", gitDir, owned: false };
			}
		}
		// Submodule: no commondir; valid only with core.worktree resolving to top.
		const worktree = submoduleWorktree(gitDir);
		if (worktree !== undefined && worktree === current && isDir(gitDir)) {
			return { kind: belowRoot ? "subdirectory" : "submodule", top: current, gitDir, common: gitDir, owned: true } as VerifiedGitLayout;
		}
		return { kind: "separate_unverified", gitDir, owned: false };
	}
}

export interface BasePolicyInput {
	cwd: string;
	ownedScratchDirs: readonly string[];
	grants?: readonly SandboxGrant[];
	deniedRoots?: readonly string[];
	execFloor?: "read-only" | "propose-only" | "full";
	tempRoots?: readonly string[];
}

/**
 * Compiles the ordinary-checkout base policy. `deniedRoots` are always
 * `readOnly`+`fixed`; `<common>/{config,config.worktree,hooks}` and
 * `<common>/pika/worktrees` are always `readOnly` for owned layouts;
 * `<cwd>/.pi/scratch` is `readOnly` with owned children reopened writable.
 * Restricted floors ignore interactive grants and keep cwd/git read-only.
 */
export function compileBaseSandboxPolicy(input: BasePolicyInput): SandboxPolicy {
	const cwd = resolveCanonicalPath(input.cwd);
	const scratch = scratchDir(cwd);
	const layout = discoverVerifiedGitLayout(cwd);
	const floor = input.execFloor ?? "full";
	const deniedRoots = (input.deniedRoots ?? []).map((root) => resolveCanonicalPath(root));
	const tempRoots = input.tempRoots ?? (floor === "full" ? systemTemporaryRoots() : []);

	const writableDirectories: string[] = [];
	const writableFiles: string[] = [];
	const readOnly: string[] = [...deniedRoots];
	const fixed: string[] = [...deniedRoots];

	const scratchChildren = input.ownedScratchDirs.map((name) => path.join(scratch, name));

	if (floor === "read-only") {
		readOnly.push(cwd, scratch, ...tempRoots);
		if (layout.owned) {
			readOnly.push(layout.gitDir);
			if ("common" in layout) readOnly.push(layout.common);
		}
		return dedupePolicy({ writableDirectories: [], writableFiles: [], readOnly, fixed, deniedReadRoots: deniedRoots.length ? deniedRoots : undefined, readableReopens: [] });
	}

	if (floor === "propose-only") {
		// Interactive grants are excluded; only owned scratch + session temp open.
		for (const child of scratchChildren) writableDirectories.push(child);
		writableDirectories.push(...tempRoots);
		readOnly.push(cwd, scratch);
		if (layout.owned) {
			readOnly.push(layout.gitDir);
			if ("common" in layout) {
				readOnly.push(layout.common, path.join(layout.common, "config"), path.join(layout.common, "config.worktree"), path.join(layout.common, "hooks"));
			}
		}
		fixed.push(scratch);
		const hostTemp = systemTemporaryRoots();
		for (const t of hostTemp) if (!tempRoots.includes(t)) readOnly.push(t);
		return dedupePolicy({
			writableDirectories,
			writableFiles: [],
			readOnly,
			fixed,
			deniedReadRoots: deniedRoots.length ? deniedRoots : undefined,
			readableReopens: [...scratchChildren, ...tempRoots],
		});
	}

	// full
	writableDirectories.push(cwd, ...tempRoots, ...scratchChildren);
	if (layout.owned && "gitDir" in layout) writableDirectories.push(layout.gitDir);
	for (const grant of filterValidGrants(input.grants ?? [])) {
		if (grant.kind === "directory") writableDirectories.push(grant.path);
		else writableFiles.push(grant.path);
	}
	readOnly.push(scratch);
	fixed.push(scratch);
	if (layout.owned && "common" in layout) {
		const common = layout.common;
		readOnly.push(path.join(common, "config"), path.join(common, "config.worktree"), path.join(common, "hooks"), path.join(common, "pika", "worktrees"));
		fixed.push(path.join(common, "config"), path.join(common, "hooks"), path.join(common, "pika", "worktrees"));
	}
	// Subdirectory: top + git stay readOnly+fixed even when cwd is a child dir.
	if (layout.kind === "subdirectory") {
		readOnly.push(layout.top);
		fixed.push(layout.top, layout.gitDir);
	}
	return dedupePolicy({ writableDirectories, writableFiles, readOnly, fixed });
}

function dedupePolicy(policy: SandboxPolicy): SandboxPolicy {
	const dedupe = (list: string[] | undefined) => (list === undefined ? undefined : [...new Set(list)]);
	return {
		writableDirectories: dedupe(policy.writableDirectories) ?? [],
		writableFiles: dedupe(policy.writableFiles) ?? [],
		readOnly: dedupe(policy.readOnly) ?? [],
		fixed: dedupe(policy.fixed) ?? [],
		...(policy.deniedReadRoots !== undefined ? { deniedReadRoots: dedupe(policy.deniedReadRoots) } : {}),
		...(policy.readableReopens !== undefined ? { readableReopens: dedupe(policy.readableReopens) } : {}),
	};
}

export { containsPath };
