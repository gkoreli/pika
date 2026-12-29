import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { MAX_SANDBOX_POLICY_PATHS, countSandboxPolicyPaths, type SandboxPolicy, type ShellLaunch } from "../../sandbox-contract.ts";
import { clangModuleCachePath, darwinUserTempDir } from "./temp-roots.ts";

/**
 * macOS Seatbelt backend (RFC-013 §5.2). Kernel write confinement via
 * `/usr/bin/sandbox-exec` with `(allow default)` + `(deny file-write*)`, plus
 * read-deny masks for `deniedReadRoots` with `file-read-metadata` parent
 * literals and `readableReopens` below `execFloor !== "full"`.
 * Paths are NEVER interpolated into SBPL text: every canonical path is passed
 * as `-D P<n>=<path>` and referenced as `(param "P<n>")`.
 */

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const PS_BINARY = "/bin/ps";

const DEV_RDEV: Readonly<Record<string, number>> = {
	"/dev/null": 0x03000002,
	"/dev/zero": 0x03000003,
	"/dev/tty": 0x02000000,
};

function assertBinary(pathname: string): void {
	const entry = fs.lstatSync(pathname);
	if (!entry.isFile() || entry.uid !== 0 || (entry.mode & 0o022) !== 0) {
		throw new Error(`Sandbox binary ${pathname} failed ownership/mode verification.`);
	}
	fs.accessSync(pathname, fs.constants.X_OK);
	if (fs.realpathSync.native(pathname) !== pathname) {
		throw new Error(`Sandbox binary ${pathname} is not canonical.`);
	}
}

export function macosBinaryOk(): boolean {
	if (process.platform !== "darwin") return false;
	try {
		assertBinary(SANDBOX_EXEC);
		return true;
	} catch {
		return false;
	}
}

function assertDeviceRdev(device: string): void {
	const entry = fs.lstatSync(device);
	if (!entry.isCharacterDevice()) throw new Error(`Expected character device at ${device}.`);
	const expected = DEV_RDEV[device];
	// Darwin encodes rdev in st_rdev; accept exact match when readable.
	const rdev = Number(BigInt(entry.rdev ?? 0));
	if (expected !== undefined && rdev !== 0 && rdev !== expected) {
		throw new Error(`Unexpected rdev for ${device}: ${rdev}.`);
	}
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
		}
	}
	if (countSandboxPolicyPaths(policy) > MAX_SANDBOX_POLICY_PATHS) {
		throw new Error(`Sandbox policy exceeds ${MAX_SANDBOX_POLICY_PATHS} paths.`);
	}
}

function deepestExistingAncestor(candidate: string): string {
	let current = candidate;
	for (;;) {
		try {
			fs.lstatSync(current);
			return current;
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return candidate;
			current = parent;
		}
	}
}

function requireCanonicalDir(candidate: string, kindLabel: string): void {
	const entry = fs.lstatSync(candidate);
	if (!entry.isDirectory()) throw new Error(`${kindLabel} must be an existing directory: ${candidate}`);
	if (fs.realpathSync.native(candidate) !== candidate) throw new Error(`${kindLabel} is not canonical: ${candidate}`);
}

function requireExistingFile(candidate: string, kindLabel: string): void {
	const entry = fs.lstatSync(candidate);
	if (!entry.isFile()) throw new Error(`${kindLabel} must be an existing regular file: ${candidate}`);
	if (fs.realpathSync.native(candidate) !== candidate) throw new Error(`${kindLabel} is not canonical: ${candidate}`);
}

interface RuleEntry {
	kind: "writableDirectories" | "writableFiles" | "readOnly" | "fixed" | "deniedReadRoots" | "readableReopens";
	file: string;
}

/** True only for an existing regular file (symlinks/non-regular entries are false). */
function isExistingRegularFile(candidate: string): boolean {
	try {
		return fs.lstatSync(candidate).isFile();
	} catch {
		return false;
	}
}

/**
 * Every `(kind, file)` pair emits its own rule independently — a path present
 * in several kinds is NOT collapsed to one rule. The only dedupe is identical
 * `(kind, file)` pairs. Ordering keeps last-matching-rule-wins semantics:
 * shorter parents first, kinds in policy order, `fixed` strictly last (so a
 * `fixed` deny-unlink overrides a writable allow for unlink/rename while
 * other writes beneath a writable `fixed` directory stay allowed).
 */
function flattenPolicy(policy: SandboxPolicy): RuleEntry[] {
	const order: RuleEntry["kind"][] = ["writableDirectories", "writableFiles", "readOnly", "fixed", "deniedReadRoots", "readableReopens"];
	const lists: Record<RuleEntry["kind"], string[]> = {
		writableDirectories: policy.writableDirectories,
		writableFiles: policy.writableFiles,
		readOnly: policy.readOnly,
		fixed: policy.fixed,
		deniedReadRoots: policy.deniedReadRoots ?? [],
		readableReopens: policy.readableReopens ?? [],
	};
	const seen = new Set<string>();
	const entries: RuleEntry[] = [];
	for (const kind of order) {
		for (const file of lists[kind]) {
			const key = `${kind}\0${file}`;
			if (seen.has(key)) continue;
			seen.add(key);
			entries.push({ kind, file });
		}
	}
	entries.sort((a, b) => Number(a.kind === "fixed") - Number(b.kind === "fixed") || a.file.length - b.file.length || order.indexOf(a.kind) - order.indexOf(b.kind));
	return entries;
}

function strictParentsBetween(deniedRoot: string, reopen: string): string[] {
	const parents: string[] = [];
	let current = reopen;
	while (current !== deniedRoot && current.length > deniedRoot.length) {
		const parent = path.dirname(current);
		if (parent === current) break;
		parents.push(parent);
		current = parent;
		if (current === deniedRoot) break;
	}
	// deniedRoot itself needs the metadata literal too.
	if (!parents.includes(deniedRoot)) parents.push(deniedRoot);
	return parents.filter((p) => p === deniedRoot || (p.startsWith(deniedRoot + path.sep)));
}

/** Builds the SBPL profile text and `-D` params for a policy. Exported for tests (no spawn). */
export function buildSeatbeltProfile(policy: SandboxPolicy): { profile: string; params: string[] } {
	validatePolicy(policy);
	for (const kind of ["writableDirectories"] as const) {
		for (const file of policy[kind]) requireCanonicalDir(file, kind);
	}
	for (const file of policy.writableFiles) {
		// Existing file must be regular; missing leaf requires canonical parent (macOS only).
		try {
			requireExistingFile(file, "writableFiles");
		} catch {
			const parent = path.dirname(file);
			requireCanonicalDir(parent, "writableFiles parent");
		}
	}
	// readOnly/fixed/deniedReadRoots entries may be existing regular files
	// (e.g. `<common>/config`): the deepest existing ancestor is then the
	// file itself; only a non-directory ancestor that is not the entry
	// itself fails. Missing paths validate via their deepest ancestor dir.
	const requireDirOrSelfFile = (file: string, label: string): void => {
		const ancestor = deepestExistingAncestor(file);
		if (ancestor === file && isExistingRegularFile(file)) {
			if (fs.realpathSync.native(file) !== file) throw new Error(`${label} is not canonical: ${file}`);
			return;
		}
		requireCanonicalDir(ancestor, `${label} ancestor`);
	};
	for (const file of policy.readOnly) requireDirOrSelfFile(file, "readOnly");
	for (const file of policy.fixed) requireDirOrSelfFile(file, "fixed");
	for (const file of policy.deniedReadRoots ?? []) requireDirOrSelfFile(file, "deniedReadRoots");

	const entries = flattenPolicy(policy);
	const params: string[] = [];
	const rules: string[] = ["(version 1)", "(allow default)", "(deny file-write*)"];

	// Character devices: data-write only, after lstat + rdev checks.
	for (const device of Object.keys(DEV_RDEV)) assertDeviceRdev(device);
	rules.push(
		'(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/fd/1") (literal "/dev/fd/2") (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9][0-9][0-9]$"))',
	);

	// /bin/ps setuid exception.
	try {
		const psEntry = fs.lstatSync(PS_BINARY);
		if (psEntry.isFile() && psEntry.uid === 0 && (psEntry.mode & 0o022) === 0 && fs.realpathSync.native(PS_BINARY) === PS_BINARY && (psEntry.mode & 0o4000) !== 0) {
			rules.push(`(allow process-exec (with no-sandbox) (literal "${PS_BINARY}"))`);
		}
	} catch {
		// ps exception is best-effort hardening, never fatal to other rules.
	}

	const paramFor = (file: string): string => {
		const name = `P${params.length}`;
		params.push(`-D`, `${name}=${file}`);
		return name;
	};

	// Read-mask rules first (after allow default): deny, then metadata parents, then reopens.
	const denied = (policy.deniedReadRoots ?? []).filter((f) => policy.readableReopens === undefined || true);
	for (const file of denied) {
		const name = paramFor(file);
		rules.push(`(deny file-read* (subpath (param "${name}")))`);
	}
	const metadataParents = new Set<string>();
	for (const reopen of policy.readableReopens ?? []) {
		for (const deniedRoot of policy.deniedReadRoots ?? []) {
			if (reopen === deniedRoot || reopen.startsWith(deniedRoot + path.sep)) {
				for (const parent of strictParentsBetween(deniedRoot, reopen)) metadataParents.add(parent);
			}
		}
	}
	for (const parent of [...metadataParents].sort((a, b) => a.length - b.length)) {
		const name = paramFor(parent);
		rules.push(`(allow file-read-metadata (literal (param "${name}")))`);
	}
	for (const reopen of policy.readableReopens ?? []) {
		const name = paramFor(reopen);
		rules.push(`(allow file-read* (subpath (param "${name}")))`);
	}

	for (const entry of entries) {
		if (entry.kind === "deniedReadRoots" || entry.kind === "readableReopens") continue;
		const name = paramFor(entry.file);
		switch (entry.kind) {
			case "writableDirectories":
				rules.push(`(allow file-write* (subpath (param "${name}")))`);
				break;
			case "writableFiles":
				rules.push(`(allow file-write* (require-all (literal (param "${name}")) (vnode-type REGULAR-FILE)))`);
				break;
			case "readOnly":
				// Existing regular files (e.g. `<common>/config`) get a literal deny —
				// a subpath rule would not match the file itself. Directories and
				// missing paths (deepest existing ancestor is a dir) keep subpath.
				if (isExistingRegularFile(entry.file)) {
					rules.push(`(deny file-write* (require-all (literal (param "${name}")) (vnode-type REGULAR-FILE)))`);
				} else {
					rules.push(`(deny file-write* (subpath (param "${name}")))`);
				}
				break;
			case "fixed":
				rules.push(`(deny file-write-unlink (literal (param "${name}")))`);
				break;
		}
	}

	return { profile: rules.join("\n"), params };
}

/** Wraps a shell launch in sandbox-exec. Throws fail-closed on any verification failure. */
export function wrapWithSeatbelt(policy: SandboxPolicy, launch: ShellLaunch): ShellLaunch {
	if (process.platform !== "darwin") throw new Error("Seatbelt backend requires macOS.");
	assertBinary(SANDBOX_EXEC);
	const { profile, params } = buildSeatbeltProfile(policy);
	const env: NodeJS.ProcessEnv = { ...launch.env, PI_SANDBOX: "seatbelt" };
	const cachePath = clangModuleCachePath(policy.writableDirectories, env);
	if (cachePath !== undefined && env.CLANG_MODULE_CACHE_PATH === undefined) env.CLANG_MODULE_CACHE_PATH = cachePath;
	// Canonical user temp is informational only; TMPDIR is never trusted as a grant.
	void darwinUserTempDir();
	return { file: SANDBOX_EXEC, args: [...params, "-p", profile, "--", launch.file, ...launch.args], env };
}

function runShellProbe(argv: string[], cwd: string): { code: number; output: string } {
	const result = spawnSync(argv[0]!, argv.slice(1), { cwd, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 });
	return { code: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

/**
 * Probe script for `probeSeatbelt` (RFC-013 §5.2 item 7), exported for
 * structural tests. Every MUST-FAIL assertion uses explicit
 * `if <cmd>; then echo …; exit 1; fi` form: under `set -e`, POSIX errexit
 * ignores failures of `! cmd` pipelines, so negated lines never fail the
 * probe (and a trailing `|| true` masks them entirely).
 */
export function seatbeltProbeScript(root: string): string {
	const allowed = path.join(root, "allowed");
	const sibling = path.join(root, "sibling");
	const readOnly = path.join(root, "readOnly");
	const fixed = path.join(root, "fixedDir");
	const removable = path.join(root, "removable");
	const secretParent = path.join(root, "secretParent");
	const reopen = path.join(secretParent, "nested", "reopen");
	const exact = path.join(root, "exact.txt");
	const mustFail = (label: string, cmd: string): string => `if ${cmd}; then echo "probe failure: ${label}" >&2; exit 1; fi`;
	return [
		"set -e",
		`/bin/ps -p $$ -o pid= >/dev/null`,
		`echo inside > ${JSON.stringify(path.join(allowed, "inside"))}`,
		`echo x > ${JSON.stringify(exact)}`,
		`rmdir ${JSON.stringify(removable)}`,
		`cat ${JSON.stringify(path.join(reopen, "skill.md"))} >/dev/null`,
		`node -e 'const fs=require("fs");fs.realpathSync(process.argv[1])' ${JSON.stringify(path.join(reopen, "skill.md"))}`,
		mustFail("sibling write must be denied", `echo x > ${JSON.stringify(path.join(sibling, "child"))} 2>/dev/null`),
		mustFail("readOnly write must be denied", `echo x > ${JSON.stringify(path.join(readOnly, "child"))} 2>/dev/null`),
		mustFail("fixed dir removal must be denied", `rmdir ${JSON.stringify(fixed)} 2>/dev/null`),
		mustFail("secret read must be denied", `cat ${JSON.stringify(path.join(secretParent, "auth.json"))} >/dev/null 2>&1`),
		mustFail("secret listing must be denied", `ls ${JSON.stringify(secretParent)} >/dev/null 2>&1`),
		mustFail("secret nested read must be denied", `cat ${JSON.stringify(path.join(secretParent, "nested"))} >/dev/null 2>&1`),
	].join("\n");
}

/** Real-write + read-mask probe (RFC-013 §5.2 item 7). Throws on any deviation. */
export function probeSeatbelt(): void {
	if (process.platform !== "darwin") throw new Error("Seatbelt probe requires macOS.");
	assertBinary(SANDBOX_EXEC);
	const root = fs.mkdtempSync(path.join("/private/tmp", "pi-seatbelt-"));
	try {
		const allowed = path.join(root, "allowed");
		const sibling = path.join(root, "sibling");
		const readOnly = path.join(root, "readOnly");
		const fixed = path.join(root, "fixedDir");
		const removable = path.join(root, "removable");
		const secretParent = path.join(root, "secretParent");
		const reopen = path.join(secretParent, "nested", "reopen");
		for (const dir of [allowed, sibling, readOnly, fixed, removable, reopen]) fs.mkdirSync(dir, { recursive: true });
		const exact = path.join(root, "exact.txt");
		fs.writeFileSync(exact, "original");
		fs.writeFileSync(path.join(sibling, "child"), "original");
		fs.writeFileSync(path.join(readOnly, "child"), "original");
		fs.writeFileSync(path.join(secretParent, "auth.json"), "secret");
		fs.writeFileSync(path.join(reopen, "skill.md"), "public");

		const policy: SandboxPolicy = {
			writableDirectories: [allowed, fixed, removable, reopen],
			writableFiles: [exact],
			readOnly: [readOnly],
			fixed: [fixed],
			deniedReadRoots: [secretParent],
			readableReopens: [reopen],
		};
		const { profile, params } = buildSeatbeltProfile(policy);
		const script = seatbeltProbeScript(root);
		const res = runShellProbe([SANDBOX_EXEC, ...params, "-p", profile, "--", "/bin/sh", "-ec", script], root);
		if (res.code !== 0) throw new Error(`Seatbelt probe failed (exit ${res.code}): ${res.output.slice(0, 512)}`);
		const checks: Array<[string, () => void]> = [
			["allowed/inside", () => { if (fs.readFileSync(path.join(allowed, "inside"), "utf8").trim() !== "inside") throw new Error("allowed write missing"); }],
			["sibling untouched", () => { if (fs.readFileSync(path.join(sibling, "child"), "utf8") !== "original") throw new Error("sibling was written"); }],
			["readOnly untouched", () => { if (fs.readFileSync(path.join(readOnly, "child"), "utf8") !== "original") throw new Error("readOnly was written"); }],
			["fixed remains", () => { if (!fs.existsSync(fixed)) throw new Error("fixed dir removed"); }],
			["removable gone", () => { if (fs.existsSync(removable)) throw new Error("removable still exists"); }],
		];
		for (const [label, check] of checks) {
			try {
				check();
			} catch (error) {
				throw new Error(`Seatbelt probe failed at ${label}: ${(error as Error).message}`);
			}
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

export { execFileSync as _execFileSyncForTests };
