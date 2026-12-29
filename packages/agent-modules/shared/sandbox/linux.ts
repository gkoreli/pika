import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { MAX_SANDBOX_POLICY_PATHS, countSandboxPolicyPaths, type SandboxPolicy, type ShellLaunch } from "../../sandbox-contract.ts";

/**
 * Linux Bubblewrap backend (RFC-013 §5.3). Kernel write confinement with
 * `--ro-bind / /`, per-path `--bind`/`--ro-bind` mounts in ascending length
 * order, `--tmpfs` + `--remount-ro` read masks for `deniedReadRoots`, eager
 * materialization of read-only paths under writable ancestors, alias and
 * hard-link rejection, and synchronous TOCTOU `revalidate()` at commit time.
 * Live kernel execution is verified on CI Linux; unit tests here cover argv
 * generation and admission rules (no bwrap on this macOS host).
 */

const BWRAP = "/usr/bin/bwrap";

export function linuxBinaryOk(): boolean {
	if (process.platform !== "linux") return false;
	try {
		const entry = fs.lstatSync(BWRAP, { bigint: true });
		if (!entry.isFile()) return false;
		if ((entry.mode & 0o6000n) !== 0n) return false;
		fs.accessSync(BWRAP, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function bwrapIdentityAt(pathname: string = BWRAP): string {
	const entry = fs.lstatSync(pathname, { bigint: true });
	return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}:${entry.isDirectory()}`;
}

function validatePolicy(policy: SandboxPolicy): void {
	const arrays: Array<[string, string[] | undefined]> = [
		["writableDirectories", policy.writableDirectories],
		["writableFiles", policy.writableFiles],
		["readOnly", policy.readOnly],
		["fixed", policy.fixed],
		["deniedReadRoots", policy.deniedReadRoots],
		["readableReopens", policy.readableReopens],
	];
	for (const [name, list] of arrays) {
		if (list === undefined) continue;
		if (!Array.isArray(list)) throw new Error(`Sandbox policy ${name} must be an array.`);
		for (const entry of list) {
			if (typeof entry !== "string") throw new Error(`Sandbox policy ${name} entries must be strings.`);
			if (/[\0\ud800-\udfff]/u.test(entry)) throw new Error(`Sandbox policy path contains forbidden characters.`);
			if (!path.isAbsolute(entry)) throw new Error(`Sandbox policy path must be absolute: ${entry}`);
			if (entry === "/") throw new Error(`Sandbox policy path must not be "/".`);
			if (path.resolve(entry) !== entry) throw new Error(`Sandbox policy path is not normalized: ${entry}`);
			if (entry === "/dev" || entry.startsWith("/dev/")) throw new Error(`Sandbox policy path targets /dev: ${entry}`);
			if (entry === "/proc" || entry.startsWith("/proc/") || entry === "/sys" || entry.startsWith("/sys/")) {
				throw new Error(`Sandbox policy path targets kernel pseudo-filesystem: ${entry}`);
			}
		}
	}
	if (countSandboxPolicyPaths(policy) > MAX_SANDBOX_POLICY_PATHS) {
		throw new Error(`Sandbox policy exceeds ${MAX_SANDBOX_POLICY_PATHS} paths.`);
	}
}

export interface LinuxMountPlan {
	args: string[];
	observed: Map<string, string>;
	binaryIdentity: string;
}

export type LinuxMaterializationPlan = "mount" | "create-dir" | "create-file" | "skip";

/** Policy kinds `planLinuxMaterialization` distinguishes. */
export type LinuxMaterializationKind = "readOnly" | "fixed" | "deniedReadRoots" | "writableDirectories" | "writableFiles";

/** Basenames that are always files in a Git common dir (e.g. `<common>/config`). */
const GIT_FILE_BASENAMES: ReadonlySet<string> = new Set(["config", "config.worktree", "HEAD", "index", "packed-refs"]);

/**
 * Pure materialization decision for one policy path under a writable
 * ancestor, exported so the rule is unit-testable on hosts without bwrap
 * (the full `buildBwrapArgs` path requires Linux + `/usr/bin/bwrap`).
 *
 * - Existing path (`exists === true`) → `"mount"` (file or directory, via
 *   `source()`/`--ro-bind`).
 * - Absent known Git files (`config`, `HEAD`, `index`, `packed-refs`) and
 *   any path classified as a file (`writableFiles`) → `"skip"`: never
 *   create a directory where the caller expects an optional file.
 * - Absent `config.worktree` under a writable ancestor → `"create-file"`
 *   (empty 0600 regular file, so Git does not trip over a directory and
 *   later creates remain writable subjects of `--ro-bind`).
 * - Absent `config.worktree` under a read-only parent → `"skip"`: the
 *   parent mount already denies writes, so creating a file is impossible
 *   (and must not happen) — the mount loop must emit no mount for it.
 * - Any other absent path → `"create-dir"` (the historical default for
 *   directory-shaped read-only/denied paths such as `hooks/`).
 *
 * `hasWritableAncestor` defaults to `true` so existing two/three-argument
 * callers keep the writable-or-unknown behavior.
 */
export function planLinuxMaterialization(
	file: string,
	exists: boolean,
	kind: LinuxMaterializationKind,
	hasWritableAncestor = true,
): LinuxMaterializationPlan {
	if (exists) return "mount";
	if (kind === "writableFiles") return "skip";
	const base = path.posix.basename(file);
	if (base === "config.worktree") return hasWritableAncestor ? "create-file" : "skip";
	if (GIT_FILE_BASENAMES.has(base)) return "skip";
	return "create-dir";
}

/**
 * Builds bwrap argv for a policy. `materialize` creates absent read-only paths
 * under writable ancestors (host-side, before launch) when true.
 */
export function buildBwrapArgs(
	policy: SandboxPolicy,
	options: { materialize?: boolean } = {},
): LinuxMountPlan & { revalidate: () => void } {
	if (process.platform !== "linux") throw new Error("Bubblewrap backend requires Linux.");
	validatePolicy(policy);
	if (!linuxBinaryOk()) throw new Error(`Bubblewrap binary ${BWRAP} is missing or invalid.`);
	const binaryIdentity = bwrapIdentityAt();

	const directories = new Set(policy.writableDirectories);
	const files = new Set(policy.writableFiles);
	const readOnly = new Set(policy.readOnly);
	const denied = new Set(policy.deniedReadRoots ?? []);
	const reopens = new Set(policy.readableReopens ?? []);

	interface SourceInfo {
		file: string;
		id: string;
		isDir: boolean;
	}
	const observed = new Map<string, string>();
	const sources = new Map<string, SourceInfo>();

	const source = (file: string): SourceInfo => {
		const cached = sources.get(file);
		if (cached) return cached;
		let entry: fs.Stats | fs.BigIntStats;
		try {
			entry = fs.lstatSync(file, { bigint: true });
		} catch (error) {
			throw new Error(`Sandbox mount source does not exist: ${file} (${(error as Error).message})`);
		}
		if (!entry.isDirectory() && !(entry.isFile() && Number(entry.nlink) === 1)) {
			throw new Error(`Sandbox mount source is not a directory or single-link file: ${file}`);
		}
		if (fs.realpathSync.native(file) !== file) throw new Error(`Sandbox mount source is not canonical: ${file}`);
		if (directories.has(file) && !entry.isDirectory()) throw new Error(`Writable directory mount is not a directory: ${file}`);
		if (files.has(file) && !entry.isFile()) throw new Error(`Writable file mount is not a file: ${file}`);
		const id = `${entry.dev}:${entry.ino}:${"birthtimeNs" in entry ? String((entry as fs.BigIntStats).birthtimeNs) : String((entry as fs.Stats).birthtimeMs)}`;
		const prior = observed.get(id);
		if (prior !== undefined && prior !== file) throw new Error(`Aliased sandbox mount: ${file} aliases ${prior}`);
		observed.set(id, file);
		const info: SourceInfo = { file, id, isDir: entry.isDirectory() };
		sources.set(file, info);
		return info;
	};

	const pathExists = (file: string): boolean => {
		try {
			fs.lstatSync(file);
			return true;
		} catch {
			return false;
		}
	};

	const materializeDir = (dir: string): void => {
		if (options.materialize === false) return;
		try {
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		} catch (error) {
			throw new Error(`Failed to materialize sandbox path ${dir}: ${(error as Error).message}`);
		}
		const entry = fs.lstatSync(dir);
		if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`Sandbox path is not a directory: ${dir}`);
	};

	const materializeFile = (file: string): void => {
		if (options.materialize === false) return;
		try {
			fs.writeFileSync(file, "", { mode: 0o600, flag: "wx" });
		} catch (error) {
			throw new Error(`Failed to materialize sandbox path ${file}: ${(error as Error).message}`);
		}
		const entry = fs.lstatSync(file);
		if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(`Sandbox path is not a regular file: ${file}`);
	};

	// Universal rule: readOnly under a writable ancestor must exist to be mounted.
	// Missing optional files (known Git files, `writableFiles`) are SKIPPED —
	// under a read-only parent they are already protected, and under a
	// writable parent an absent optional file must never become a directory.
	// Only `config.worktree` under a writable ancestor is created (as an
	// empty 0600 regular file); under a read-only parent it is skipped
	// instead, so normal launches on repos without it succeed. Directory-
	// shaped paths keep the historical mkdir behavior. Denied roots are
	// always materialized as directories (tmpfs needs a target).
	const writableSet = new Set([...directories, ...files]);
	const nearestWritableAncestor = (file: string): string | undefined => {
		let current = path.dirname(file);
		for (;;) {
			if (writableSet.has(current)) return current;
			const parent = path.dirname(current);
			if (parent === current) return undefined;
			current = parent;
		}
	};
	const hasReadOnlyAncestor = (file: string): boolean => {
		let current = path.dirname(file);
		for (;;) {
			if (readOnly.has(current)) return true;
			const parent = path.dirname(current);
			if (parent === current) return false;
			current = parent;
		}
	};
	const skipped = new Set<string>();
	const planKind = (file: string): LinuxMaterializationKind =>
		files.has(file) ? "writableFiles" : readOnly.has(file) ? "readOnly" : denied.has(file) ? "deniedReadRoots" : directories.has(file) ? "writableDirectories" : "fixed";
	for (const file of [...readOnly, ...denied]) {
		if (nearestWritableAncestor(file) === undefined && !denied.has(file)) continue;
		const plan = denied.has(file)
			? pathExists(file)
				? "mount"
				: "create-dir"
			: planLinuxMaterialization(file, pathExists(file), planKind(file), nearestWritableAncestor(file) !== undefined && !hasReadOnlyAncestor(file));
		if (plan === "skip") {
			skipped.add(file);
		} else if (plan === "create-dir") {
			materializeDir(file);
		} else if (plan === "create-file") {
			materializeFile(file);
		}
	}

	const args: string[] = ["--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc"];

	// Fixed-only absent optional files (not also in readOnly/denied) were not
	// visited by the materialization loop above — exclude them too so the
	// mount loop never calls source() on a path that does not exist.
	for (const file of policy.fixed) {
		if (skipped.has(file) || pathExists(file)) continue;
		if (planLinuxMaterialization(file, pathExists(file), planKind(file), nearestWritableAncestor(file) !== undefined && !hasReadOnlyAncestor(file)) === "skip") skipped.add(file);
	}

	// Skipped paths are absent optional files: emit no mount for them.
	const allFiles = [...new Set([...directories, ...files, ...readOnly, ...policy.fixed])].filter((f) => !skipped.has(f)).sort((a, b) => a.length - b.length);
	const writable = new Map<string, boolean>();
	for (const file of allFiles) {
		const info = source(file);
		void info;
		const parent = path.dirname(file);
		const allowed = !readOnly.has(file) && (directories.has(file) || files.has(file) || writable.get(parent) === true);
		writable.set(file, allowed);
		args.push(allowed ? "--bind" : "--ro-bind", file, file);
	}

	// Read masks: tmpfs over each denied root, bind reopens, remount-ro.
	for (const root of [...denied].sort((a, b) => a.length - b.length)) {
		args.push("--tmpfs", root);
		const children = [...reopens].filter((r) => r.startsWith(root + path.sep)).sort((a, b) => a.length - b.length);
		const madeDirs = new Set<string>();
		for (const child of children) {
			// Intermediate parents inside the tmpfs.
			let current = path.dirname(child);
			const chain: string[] = [];
			while (current !== root && current.startsWith(root + path.sep)) {
				chain.push(current);
				current = path.dirname(current);
			}
			for (const dir of chain.reverse()) {
				if (!madeDirs.has(dir)) {
					args.push("--dir", dir);
					madeDirs.add(dir);
				}
			}
			let childExists = true;
			try {
				// Reopen sources must exist on the host to be bound.
				fs.lstatSync(child);
			} catch {
				childExists = false;
			}
			if (!childExists) continue;
			source(child);
			const isWritableReopen = directories.has(child) || files.has(child);
			args.push(isWritableReopen ? "--bind" : "--ro-bind", child, child);
		}
		args.push("--remount-ro", root);
	}

	const revalidate = (): void => {
		if (bwrapIdentityAt() !== binaryIdentity) throw new Error("Bubblewrap binary identity changed before launch.");
		for (const [file, info] of sources) {
			const entry = fs.lstatSync(file, { bigint: true });
			const id = `${entry.dev}:${entry.ino}:${"birthtimeNs" in entry ? String((entry as fs.BigIntStats).birthtimeNs) : String((entry as fs.Stats).birthtimeMs)}`;
			if (id !== info.id) throw new Error(`Sandbox mount source changed before launch: ${file}`);
			if (fs.realpathSync.native(file) !== file) throw new Error(`Sandbox mount source is no longer canonical: ${file}`);
		}
	};

	return { args, observed, binaryIdentity, revalidate };
}

/** Wraps a shell launch in bwrap. Throws fail-closed on any verification failure. */
export function wrapWithBwrap(policy: SandboxPolicy, launch: ShellLaunch): ShellLaunch & { revalidate: () => void } {
	const plan = buildBwrapArgs(policy);
	const env: NodeJS.ProcessEnv = { ...launch.env, PI_SANDBOX: "bubblewrap" };
	return {
		file: BWRAP,
		args: [...plan.args, "--", launch.file, ...launch.args],
		env,
		revalidate: plan.revalidate,
	};
}

/**
 * Probe script for `probeBwrap` (RFC-013 §5.3 item 6), exported for
 * structural tests. Every MUST-FAIL assertion uses explicit
 * `if <cmd>; then echo …; exit 1; fi` form: under `set -e`, POSIX errexit
 * ignores failures of `! cmd` pipelines, so negated lines never fail the
 * probe.
 */
export function bwrapProbeScript(root: string): string {
	const project = path.join(root, "project");
	const owned = path.join(project, ".pi", "scratch", "owned");
	const target = path.join(root, "target");
	const secretParent = path.join(root, "secretParent");
	const reopen = path.join(secretParent, "nested", "reopen");
	const absentSecretRoot = path.join(root, "absentSecret");
	const mustFail = (label: string, cmd: string): string => `if ${cmd}; then echo "probe failure: ${label}" >&2; exit 1; fi`;
	return [
		"set -e",
		`echo inside > ${JSON.stringify(path.join(project, "inside"))}`,
		`echo inside > ${JSON.stringify(path.join(project, ".pi", "inside"))}`,
		`echo inside > ${JSON.stringify(path.join(owned, "inside"))}`,
		`echo x > ${JSON.stringify(target)}`,
		`mv ${JSON.stringify(path.join(project, "movable"))} ${JSON.stringify(path.join(project, "moved"))} 2>/dev/null || touch ${JSON.stringify(path.join(project, "movable"))}`,
		mustFail("sibling write must be denied", `echo x > ${JSON.stringify(path.join(root, "sibling"))} 2>/dev/null`),
		mustFail("readOnly scratch write must be denied", `echo x > ${JSON.stringify(path.join(project, ".pi", "scratch", "protected"))} 2>/dev/null`),
		mustFail("secret write must be denied", `echo x > ${JSON.stringify(path.join(secretParent, "newfile"))} 2>/dev/null`),
		mustFail("absent secret write must be denied", `echo x > ${JSON.stringify(path.join(absentSecretRoot, "newfile"))} 2>/dev/null`),
		mustFail("fixed dir rename must be denied", `mv ${JSON.stringify(path.join(project, ".pi"))} ${JSON.stringify(path.join(project, "renamed"))} 2>/dev/null`),
		mustFail("secret read must be denied", `cat ${JSON.stringify(path.join(secretParent, "auth.json"))} >/dev/null 2>&1`),
		`cat ${JSON.stringify(path.join(reopen, "skill.md"))} >/dev/null`,
	].join("\n");
}

/** Real-write + read-mask probe (RFC-013 §5.3 item 6). Linux CI only. */
export function probeBwrap(): void {
	if (process.platform !== "linux") throw new Error("Bubblewrap probe requires Linux.");
	const tmpReal = fs.realpathSync.native("/tmp");
	if (tmpReal !== "/tmp") throw new Error(`Expected /tmp to canonicalize to /tmp on Linux, got ${tmpReal}.`);
	const root = fs.mkdtempSync("/tmp/pi-bwrap-");
	try {
		const project = path.join(root, "project");
		const owned = path.join(project, ".pi", "scratch", "owned");
		const target = path.join(root, "target");
		const secretParent = path.join(root, "secretParent");
		const reopen = path.join(secretParent, "nested", "reopen");
		const absentSecretRoot = path.join(root, "absentSecret");
		for (const dir of [owned, reopen]) fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(target, "original");
		fs.writeFileSync(path.join(secretParent, "auth.json"), "secret");
		fs.writeFileSync(path.join(reopen, "skill.md"), "public");

		const policy: SandboxPolicy = {
			writableDirectories: [project, owned],
			writableFiles: [target],
			readOnly: [path.join(project, ".pi", "scratch")],
			fixed: [path.join(project, ".pi")],
			deniedReadRoots: [secretParent, absentSecretRoot],
			readableReopens: [reopen],
		};
		const plan = buildBwrapArgs(policy, { materialize: true });
		const script = bwrapProbeScript(root);
		const result = spawnSync(BWRAP, [...plan.args, "--", "/bin/sh", "-ec", script], { cwd: root, encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024 });
		if ((result.status ?? 1) !== 0) {
			const stderr = String(result.stderr ?? "");
			const sanitized = /^bwrap: .{1,300}/m.exec(stderr)?.[0] ?? `exit ${result.status ?? 1}`;
			throw new Error(`Bubblewrap probe failed: ${sanitized}`);
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}
