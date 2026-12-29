import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { buildSeatbeltProfile, probeSeatbelt, seatbeltProbeScript } from "../../shared/sandbox/macos.ts";
import { buildBwrapArgs, bwrapProbeScript, planLinuxMaterialization } from "../../shared/sandbox/linux.ts";
import type { SandboxPolicy } from "../../sandbox-contract.ts";

/**
 * Real macOS Seatbelt boundary tests (write confinement + secret-file read
 * deny) and Linux bwrap argv-generation unit tests. Linux kernel live
 * execution runs on CI Linux (bwrap is unavailable on this macOS host).
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0).reverse()) fn();
});

function tempRoot(prefix: string): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/**
 * Seatbelt capability probe: nested sandboxes can refuse `sandbox_apply`
 * (exit 71 / Operation not permitted), so kernel live tests probe with
 * `/usr/bin/true` (macOS has `/usr/bin/true`, not `/bin/true`) and skip
 * honestly only when the host environment blocks Seatbelt execution.
 */
function seatbeltUsable(): boolean {
	const result = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1) (allow default)", "/usr/bin/true"], { encoding: "utf8", timeout: 5_000 });
	return result.status === 0;
}

const SEATBELT_OK = process.platform === "darwin" && seatbeltUsable();

function runWrapped(profile: string, params: string[], script: string, cwd: string): { code: number; output: string } {
	const result = spawnSync("/usr/bin/sandbox-exec", [...params, "-p", profile, "--", "/bin/sh", "-ec", script], {
		cwd,
		encoding: "utf8",
		timeout: 10_000,
		maxBuffer: 64 * 1024,
	});
	return { code: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

describe.skipIf(!SEATBELT_OK)("macOS Seatbelt kernel boundary", () => {
	it("confines writes and denies secret-file reads under deniedReadRoots", () => {
		const root = tempRoot("seatbelt-boundary-");
		const allowed = path.join(root, "allowed");
		const outside = path.join(root, "outside");
		const secretParent = path.join(root, "node-home");
		const reopen = path.join(secretParent, "runtime");
		fs.mkdirSync(path.join(secretParent, "agent"), { recursive: true });
		fs.mkdirSync(reopen, { recursive: true });
		fs.mkdirSync(allowed, { recursive: true });
		// Representative $PIKA_NODE_HOME secrets (RFC-013 §5.2 item 7).
		for (const name of ["config.json", "identity.json", "node.sqlite", "node.sqlite-wal"]) {
			fs.writeFileSync(path.join(secretParent, name), "secret");
		}
		fs.writeFileSync(path.join(secretParent, "agent", "auth.json"), "secret");
		fs.writeFileSync(path.join(reopen, "skill.md"), "public");

		const policy: SandboxPolicy = {
			writableDirectories: [allowed, reopen],
			writableFiles: [],
			readOnly: [],
			fixed: [],
			deniedReadRoots: [secretParent],
			readableReopens: [reopen],
		};
		const { profile, params } = buildSeatbeltProfile(policy);
		const mustFail = (label: string, cmd: string): string => `if ${cmd}; then echo "unexpected success: ${label}" >&2; exit 1; fi`;
		const script = [
			`echo ok > ${JSON.stringify(path.join(allowed, "inside"))}`,
			`cat ${JSON.stringify(path.join(reopen, "skill.md"))} >/dev/null`,
			`node -e 'const fs=require("fs");fs.realpathSync(process.argv[1])' ${JSON.stringify(path.join(reopen, "skill.md"))}`,
			mustFail("outside write", `echo bad > ${JSON.stringify(outside)} 2>/dev/null`),
			mustFail("config.json read", `cat ${JSON.stringify(path.join(secretParent, "config.json"))} >/dev/null 2>&1`),
			mustFail("identity.json read", `cat ${JSON.stringify(path.join(secretParent, "identity.json"))} >/dev/null 2>&1`),
			mustFail("node.sqlite read", `cat ${JSON.stringify(path.join(secretParent, "node.sqlite"))} >/dev/null 2>&1`),
			mustFail("node.sqlite-wal read", `cat ${JSON.stringify(path.join(secretParent, "node.sqlite-wal"))} >/dev/null 2>&1`),
			mustFail("secretParent listing", `ls ${JSON.stringify(secretParent)} >/dev/null 2>&1`),
			mustFail("agent/auth.json read", `cat ${JSON.stringify(path.join(secretParent, "agent", "auth.json"))} >/dev/null 2>&1`),
		].join("\n");
		const res = runWrapped(profile, params, script, root);
		expect(res.code, res.output).toBe(0);
		expect(fs.readFileSync(path.join(allowed, "inside"), "utf8")).toContain("ok");
		expect(fs.existsSync(outside)).toBe(false);
	});

	it("enforces readOnly and fixed rules on regular files inside a writable directory", () => {
		const root = tempRoot("seatbelt-ro-file-");
		const allowed = path.join(root, "allowed");
		fs.mkdirSync(allowed, { recursive: true });
		const config = path.join(allowed, "config");
		fs.writeFileSync(config, "original");
		const policy: SandboxPolicy = {
			writableDirectories: [allowed],
			writableFiles: [],
			readOnly: [config],
			fixed: [config],
		};
		const { profile, params } = buildSeatbeltProfile(policy);
		const mustFail = (label: string, cmd: string): string => `if ${cmd}; then echo "unexpected success: ${label}" >&2; exit 1; fi`;
		const script = [
			`echo ok > ${JSON.stringify(path.join(allowed, "sibling"))}`,
			mustFail("readOnly regular file overwrite", `echo hacked > ${JSON.stringify(config)} 2>/dev/null`),
			mustFail("fixed regular file unlink", `rm ${JSON.stringify(config)} 2>/dev/null`),
		].join("\n");
		const res = runWrapped(profile, params, script, root);
		expect(res.code, res.output).toBe(0);
		expect(fs.readFileSync(config, "utf8")).toBe("original");
		expect(fs.readFileSync(path.join(allowed, "sibling"), "utf8")).toContain("ok");
	});

	it("passes the full backend probe (writes, fixed dirs, read masks)", () => {
		expect(() => probeSeatbelt()).not.toThrow();
	});

	it("rejects SBPL-injection filenames fail-closed and passes quotes via -D params", () => {
		const root = tempRoot("seatbelt-inject-");
		const allowed = path.join(root, 'we"ird\\name');
		fs.mkdirSync(allowed, { recursive: true });
		const policy: SandboxPolicy = { writableDirectories: [allowed], writableFiles: [], readOnly: [], fixed: [] };
		const { profile, params } = buildSeatbeltProfile(policy);
		// Path text must never appear inside the SBPL program itself.
		expect(profile).not.toContain('we"ird');
		expect(params.join(" ")).toContain(allowed);
		const res = runWrapped(profile, params, `echo ok > ${JSON.stringify(path.join(allowed, "file"))}`, root);
		expect(res.code, res.output).toBe(0);

		expect(() =>
			buildSeatbeltProfile({ writableDirectories: ["/tmp/\0bad"], writableFiles: [], readOnly: [], fixed: [] } as unknown as SandboxPolicy),
		).toThrow();
		expect(() =>
			buildSeatbeltProfile({ writableDirectories: ["\ud800"], writableFiles: [], readOnly: [], fixed: [] } as unknown as SandboxPolicy),
		).toThrow();
		expect(() =>
			buildSeatbeltProfile({ writableDirectories: ["/"], writableFiles: [], readOnly: [], fixed: [] }),
		).toThrow();
	});
});

describe.skipIf(process.platform !== "linux")("Linux Bubblewrap kernel boundary (CI Linux)", () => {
	it("generates tmpfs + remount-ro read-mask argv for denied roots", () => {
		const root = tempRoot("bwrap-argv-");
		const project = path.join(root, "project");
		const scratch = path.join(project, ".pi", "scratch");
		const owned = path.join(scratch, "owned");
		const secretParent = path.join(root, "node-home");
		const reopen = path.join(secretParent, "runtime");
		fs.mkdirSync(owned, { recursive: true });
		fs.mkdirSync(reopen, { recursive: true });
		const policy: SandboxPolicy = {
			writableDirectories: [project, owned],
			writableFiles: [],
			readOnly: [scratch],
			fixed: [path.join(project, ".pi")],
			deniedReadRoots: [secretParent],
			readableReopens: [reopen],
		};
		const plan = buildBwrapArgs(policy);
		expect(plan.args).toContain("--tmpfs");
		expect(plan.args).toContain("--remount-ro");
		// Parent mounts precede children (ascending length order).
		const scratchIdx = plan.args.indexOf(scratch);
		const ownedIdx = plan.args.indexOf(owned);
		expect(scratchIdx).toBeGreaterThan(-1);
		expect(ownedIdx).toBeGreaterThan(scratchIdx);
		expect(() => plan.revalidate()).not.toThrow();
	});

	it("rejects hard-linked mount sources and aliased mounts", () => {
		const root = tempRoot("bwrap-alias-");
		const fileA = path.join(root, "a.txt");
		const fileB = path.join(root, "b.txt");
		fs.writeFileSync(fileA, "x");
		fs.linkSync(fileA, fileB);
		expect(() =>
			buildBwrapArgs({ writableDirectories: [], writableFiles: [fileA, fileB], readOnly: [], fixed: [] }),
		).toThrow();
	});
});

// FIX 2: flattenPolicy emits one rule per (kind, file) pair — a path in
// several kinds is never collapsed to a single rule — and existing regular
// files in readOnly/fixed get literal-based rules instead of subpath.
describe.skipIf(process.platform !== "darwin")("Seatbelt profile generation (exact SBPL)", () => {
	// Each (kind,file) entry allocates its own `-D Pn=<file>` param, so resolve
	// a rule line to its file via params instead of assuming one shared P<n>.
	const paramNamesFor = (params: string[], file: string): string[] =>
		params.filter((p, i) => i % 2 === 1 && p.endsWith(`=${file}`)).map((p) => /^P\d+=/.exec(p)?.[0].slice(0, -1) ?? "");
	const lineIndexFor = (lines: string[], params: string[], file: string, rule: (name: string) => string): number => {
		for (let i = 0; i < lines.length; i++) {
			if (paramNamesFor(params, file).some((n) => rule(n) === lines[i])) return i;
		}
		return -1;
	};
	const countLinesFor = (lines: string[], params: string[], file: string, rule: (name: string) => string): number =>
		lines.filter((l) => paramNamesFor(params, file).some((n) => rule(n) === l)).length;

	it("(a) path in fixed+writableDirectories produces both allow subpath AND deny unlink literal rules", () => {
		const root = tempRoot("seatbelt-fix2a-");
		const dir = path.join(root, "both");
		fs.mkdirSync(dir, { recursive: true });
		const policy: SandboxPolicy = { writableDirectories: [dir], writableFiles: [], readOnly: [], fixed: [dir] };
		const { profile, params } = buildSeatbeltProfile(policy);
		const lines = profile.split("\n");
		const allowAt = lineIndexFor(lines, params, dir, (n) => `(allow file-write* (subpath (param "${n}")))`);
		const denyAt = lineIndexFor(lines, params, dir, (n) => `(deny file-write-unlink (literal (param "${n}")))`);
		expect(allowAt, profile).toBeGreaterThan(-1);
		expect(denyAt, profile).toBeGreaterThan(allowAt);
		expect(lines).toContain("(deny file-write*)");
	});

	it("(b) existing regular file in readOnly produces literal deny, not subpath", () => {
		const root = tempRoot("seatbelt-fix2b-");
		const common = path.join(root, "git-common");
		fs.mkdirSync(common, { recursive: true });
		const config = path.join(common, "config");
		fs.writeFileSync(config, "[core]\n");
		const policy: SandboxPolicy = { writableDirectories: [], writableFiles: [], readOnly: [config], fixed: [] };
		const { profile, params } = buildSeatbeltProfile(policy);
		const name = params.find((p, i) => i % 2 === 1 && p.endsWith(`=${config}`))!.replace(/^P(\d+)=.*$/, "P$1");
		const lines = profile.split("\n");
		expect(lines).toContain(`(deny file-write* (require-all (literal (param "${name}")) (vnode-type REGULAR-FILE)))`);
		expect(lines).not.toContain(`(deny file-write* (subpath (param "${name}")))`);
	});

	it("(b2) readOnly directory keeps subpath deny; missing readOnly path keeps subpath", () => {
		const root = tempRoot("seatbelt-fix2b2-");
		const dir = path.join(root, "ro-dir");
		fs.mkdirSync(dir, { recursive: true });
		const missing = path.join(dir, "config.worktree");
		const policy: SandboxPolicy = { writableDirectories: [], writableFiles: [], readOnly: [dir, missing], fixed: [] };
		const { profile, params } = buildSeatbeltProfile(policy);
		const nameFor = (file: string): string => params.find((p, i) => i % 2 === 1 && p.endsWith(`=${file}`))!.replace(/^P(\d+)=.*$/, "P$1");
		const lines = profile.split("\n");
		expect(lines).toContain(`(deny file-write* (subpath (param "${nameFor(dir)}")))`);
		expect(lines).toContain(`(deny file-write* (subpath (param "${nameFor(missing)}")))`);
	});

	it("(c) regular file in fixed produces unlink deny literal and dedupes identical (kind,file)", () => {
		const root = tempRoot("seatbelt-fix2c-");
		const common = path.join(root, "git-common");
		fs.mkdirSync(common, { recursive: true });
		const config = path.join(common, "config");
		fs.writeFileSync(config, "x");
		// Same (fixed, config) pair twice — must emit exactly one rule.
		const policy: SandboxPolicy = { writableDirectories: [], writableFiles: [], readOnly: [config], fixed: [config, config] };
		const { profile, params } = buildSeatbeltProfile(policy);
		const lines = profile.split("\n");
		expect(countLinesFor(lines, params, config, (n) => `(deny file-write-unlink (literal (param "${n}")))`)).toBe(1);
		// readOnly regular file: literal deny file-write* alongside the fixed rule.
		expect(countLinesFor(lines, params, config, (n) => `(deny file-write* (require-all (literal (param "${n}")) (vnode-type REGULAR-FILE)))`)).toBe(1);
	});

	it("(a2) path in fixed+readOnly emits BOTH unlink deny AND write* deny", () => {
		const root = tempRoot("seatbelt-fix2a2-");
		const dir = path.join(root, "protected");
		fs.mkdirSync(dir, { recursive: true });
		const policy: SandboxPolicy = { writableDirectories: [], writableFiles: [], readOnly: [dir], fixed: [dir] };
		const { profile, params } = buildSeatbeltProfile(policy);
		const lines = profile.split("\n");
		const unlinkAt = lineIndexFor(lines, params, dir, (n) => `(deny file-write-unlink (literal (param "${n}")))`);
		const writeAt = lineIndexFor(lines, params, dir, (n) => `(deny file-write* (subpath (param "${n}")))`);
		expect(unlinkAt, profile).toBeGreaterThan(-1);
		expect(writeAt, profile).toBeGreaterThan(-1);
		// fixed strictly last.
		expect(unlinkAt).toBeGreaterThan(writeAt);
	});
});

// FIX 3: pure materialization planner — must NOT mkdir for absent optional
// Git files under a writable ancestor. `buildBwrapArgs` needs Linux+bwrap,
// so the decision rule is factored into `planLinuxMaterialization`.
describe("planLinuxMaterialization (pure, cross-platform)", () => {
	it("missing optional config.worktree under writable common -> create-file, never create-dir", () => {
		const plan = planLinuxMaterialization("/repo/.git/config.worktree", false, "readOnly");
		expect(plan).toBe("create-file");
		expect(plan).not.toBe("create-dir");
	});

	it("missing optional config.worktree under read-only parent -> skip (no source(), no materialize)", () => {
		expect(planLinuxMaterialization("/repo/.git/config.worktree", false, "readOnly", false)).toBe("skip");
		// Explicit writable ancestor keeps the create-file behavior.
		expect(planLinuxMaterialization("/repo/.git/config.worktree", false, "readOnly", true)).toBe("create-file");
	});

	it("missing known Git files -> skip (no dir created, no throw)", () => {
		for (const base of ["config", "HEAD", "index", "packed-refs"]) {
			expect(planLinuxMaterialization(`/repo/.git/${base}`, false, "readOnly")).toBe("skip");
		}
	});

	it("missing writableFiles path -> skip", () => {
		expect(planLinuxMaterialization("/tmp/some-file", false, "writableFiles")).toBe("skip");
	});

	it("existing regular config file -> mount (ro-bind file); existing dir -> mount", () => {
		expect(planLinuxMaterialization("/repo/.git/config", true, "readOnly")).toBe("mount");
		expect(planLinuxMaterialization("/repo/.git/hooks", true, "readOnly")).toBe("mount");
	});

	it("missing directory-shaped readOnly path -> create-dir", () => {
		expect(planLinuxMaterialization("/repo/.git/hooks", false, "readOnly")).toBe("create-dir");
		expect(planLinuxMaterialization("/repo/.git/pika/worktrees", false, "readOnly")).toBe("create-dir");
	});
});

describe.skipIf(process.platform !== "linux")("Linux materialization on disk (CI Linux)", () => {
	it("missing optional config.worktree under writable common does NOT create a directory and does not throw", () => {
		const root = tempRoot("bwrap-fix3-");
		const common = path.join(root, ".git");
		fs.mkdirSync(path.join(common, "objects"), { recursive: true });
		fs.mkdirSync(path.join(common, "refs"), { recursive: true });
		fs.writeFileSync(path.join(common, "HEAD"), "ref: refs/heads/main\n");
		fs.writeFileSync(path.join(common, "config"), "[core]\n");
		const configWorktree = path.join(common, "config.worktree");
		const policy: SandboxPolicy = {
			writableDirectories: [root, common],
			writableFiles: [],
			readOnly: [path.join(common, "config"), configWorktree],
			fixed: [path.join(common, "config")],
		};
		expect(() => buildBwrapArgs(policy, { materialize: true })).not.toThrow();
		// config.worktree must be an (empty) regular file, never a directory.
		const st = fs.lstatSync(configWorktree);
		expect(st.isDirectory()).toBe(false);
		expect(st.isFile()).toBe(true);
		expect(fs.readFileSync(configWorktree, "utf8")).toBe("");
	});

	it("existing regular config file mounts ro-bind successfully", () => {
		const root = tempRoot("bwrap-fix3b-");
		const common = path.join(root, ".git");
		fs.mkdirSync(path.join(common, "objects"), { recursive: true });
		fs.mkdirSync(path.join(common, "refs"), { recursive: true });
		fs.writeFileSync(path.join(common, "HEAD"), "ref: refs/heads/main\n");
		const config = path.join(common, "config");
		fs.writeFileSync(config, "[core]\n");
		const policy: SandboxPolicy = {
			writableDirectories: [root, common],
			writableFiles: [],
			readOnly: [config],
			fixed: [config],
		};
		const plan = buildBwrapArgs(policy, { materialize: true });
		const idx = plan.args.indexOf("--ro-bind");
		void idx;
		// --ro-bind <config> <config> pair present.
		let found = false;
		for (let i = 0; i + 2 < plan.args.length; i++) {
			if (plan.args[i] === "--ro-bind" && plan.args[i + 1] === config && plan.args[i + 2] === config) found = true;
		}
		expect(found).toBe(true);
		expect(fs.lstatSync(config).isFile()).toBe(true);
	});

	it("normal repo layout: absent config.worktree under read-only common is excluded, never throws", () => {
		const root = tempRoot("bwrap-normal-");
		const project = path.join(root, "project");
		const common = path.join(project, ".git");
		fs.mkdirSync(path.join(common, "objects"), { recursive: true });
		fs.mkdirSync(path.join(common, "refs"), { recursive: true });
		fs.writeFileSync(path.join(common, "HEAD"), "ref: refs/heads/main\n");
		fs.writeFileSync(path.join(common, "config"), "[core]\n");
		// No config.worktree on disk (normal repo without extensions.worktreeConfig).
		const configWorktree = path.join(common, "config.worktree");
		expect(fs.existsSync(configWorktree)).toBe(false);
		const policy: SandboxPolicy = {
			writableDirectories: [project],
			writableFiles: [],
			readOnly: [common, path.join(common, "config"), configWorktree, path.join(common, "hooks")],
			fixed: [path.join(common, "config"), path.join(common, "hooks")],
		};
		const plan = buildBwrapArgs(policy, { materialize: true });
		// config.worktree was excluded from mounts entirely and stays absent.
		expect(plan.args).not.toContain(configWorktree);
		expect(fs.existsSync(configWorktree)).toBe(false);
	});
});

// FIX 5: probe scripts must use explicit `if …; then …; exit 1; fi` form.
// `! cmd` under `set -e` never fails (POSIX errexit ignores `!` pipelines),
// and a trailing `|| true` masks the assertion entirely.
describe("probe scripts (FIX 5 structure)", () => {
	const assertProbeScript = (label: string, script: string, expectedMustFailCount: number): void => {
		const lines = script.split("\n");
		// No line (after trim) starts with `! `.
		for (const line of lines) {
			expect(line.trim().startsWith("! "), `${label}: negated line present: ${line}`).toBe(false);
		}
		// No `|| true` masking.
		expect(script.includes("|| true"), `${label}: || true present`).toBe(false);
		// One explicit exit-1 assertion per must-fail case.
		const exitCount = lines.filter((l) => l.includes("exit 1")).length;
		expect(exitCount, `${label}: exit 1 count`).toBe(expectedMustFailCount);
		for (const line of lines.filter((l) => l.includes("exit 1"))) {
			expect(line.trim().startsWith("if "), `${label}: exit 1 line must be an if-assertion: ${line}`).toBe(true);
			expect(line.includes("; then echo \"probe failure:"), `${label}: missing probe-failure echo: ${line}`).toBe(true);
			expect(line.trim().endsWith("fi"), `${label}: assertion must end with fi: ${line}`).toBe(true);
		}
		// Valid shell syntax.
		const syntax = spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" });
		expect(syntax.status, `${label}: sh -n failed: ${syntax.stderr}`).toBe(0);
	};

	it("seatbeltProbeScript: no `!` assertions, explicit exit 1 per must-fail, sh -n clean", () => {
		assertProbeScript("seatbelt", seatbeltProbeScript("/tmp/pi-seatbelt-structure"), 6);
	});

	it("bwrapProbeScript: no `!` assertions, explicit exit 1 per must-fail, sh -n clean", () => {
		assertProbeScript("bwrap", bwrapProbeScript("/tmp/pi-bwrap-structure"), 6);
	});
});

// On this macOS host bwrap cannot run; assert the admission rules still hold
// structurally by exercising validation through the Seatbelt builder instead.
describe("sandbox admission (cross-platform)", () => {
	it("caps total policy paths at 256", () => {
		const root = tempRoot("sandbox-cap-");
		const many = Array.from({ length: 300 }, (_, i) => path.join(root, `d${i}`));
		for (const dir of many) fs.mkdirSync(dir, { recursive: true });
		const policy: SandboxPolicy = { writableDirectories: many, writableFiles: [], readOnly: [], fixed: [] };
		if (process.platform === "darwin") {
			expect(() => buildSeatbeltProfile(policy)).toThrow(/256/);
		}
	});
});
