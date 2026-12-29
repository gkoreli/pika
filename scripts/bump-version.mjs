#!/usr/bin/env node
/**
 * Deterministic single-command version bump for Pika (COMPATIBILITY.md §2.3).
 *
 * Usage:
 *   node scripts/bump-version.mjs patch [--build <N>] [--dry-run] [--root <dir>]
 *   node scripts/bump-version.mjs minor [--build <N>] [--dry-run] [--root <dir>]
 *   node scripts/bump-version.mjs major [--build <N>] [--dry-run] [--root <dir>]
 *   node scripts/bump-version.mjs <X.Y.Z> [--build <N>] [--dry-run] [--root <dir>]
 *   node scripts/bump-version.mjs --check [--root <dir>]
 *
 * Every release version fact has one canonical place in the tree and is checked in lockstep:
 *   - root package.json (and every workspace/worker package.json except the explicit unversioned allowlist)
 *   - all 6 lockstep Cargo.toml manifests
 *   - the workspace package entries in all 3 Cargo.lock files
 *   - packages/pika-node/src/paths.ts (VERSION and BUILD_NUMBER)
 *   - packages/pika-node/src/upgrade.ts must read VERSION/BUILD_NUMBER from ./paths.ts
 *   - the five helper files that used to hardcode the release version must derive it dynamically
 *
 * Fail-closed guarantees:
 *   - `--check` never writes and fails on any missing/duplicate/unexpected match or drift.
 *   - A bump first verifies the current tree is consistent, computes every replacement in memory,
 *     verifies the planned tree against the same lockstep rules, and only then writes files.
 *   - After writing, the lockstep check runs again on disk.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_ROOT = resolve(dirname(SCRIPT_PATH), "..");

export const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
export const UNVERSIONED_ALLOWLIST = new Set(["packages/docs-script/package.json"]);
export const EXPLICIT_PACKAGE_FILES = ["package.json", "e2e/package.json", "workers/pika-conv/package.json"];
export const PACKAGE_PARENT_DIRS = ["packages", "apps", "workers"];
export const CARGO_MANIFESTS = [
	"crates/edge-store/Cargo.toml",
	"crates/pika-core/Cargo.toml",
	"crates/pika-backend/Cargo.toml",
	"crates/pika-server/Cargo.toml",
	"crates/pika-rtc-helper/Cargo.toml",
	"workers/pika-edge/Cargo.toml",
];
export const CARGO_LOCK_WORKSPACE_PACKAGES = new Map([
	["Cargo.lock", ["edge-store", "pika", "pika-backend", "pika-core"]],
	["workers/pika-edge/Cargo.lock", ["edge-store", "pika-backend", "pika-core", "pika-edge"]],
	["crates/pika-rtc-helper/Cargo.lock", ["pika-rtc-helper"]],
]);
export const PATHS_FILE = "packages/pika-node/src/paths.ts";
export const UPGRADE_FILE = "packages/pika-node/src/upgrade.ts";
export const DYNAMIC_VERSION_HELPERS = [
	"apps/desktop/src/main/rtcHelper.ts",
	"apps/desktop/scripts/build-mac.mjs",
	"crates/pika-rtc-helper/scripts/package-macos-app.sh",
	"scripts/stage-node-workspace.mjs",
	"packages/pika-node/tests/link.e2e.test.ts",
];

const CARGO_VERSION_LINE_RE = /^(version\s*=\s*")([^"]+)("[ \t]*)$/gm;
const PATHS_VERSION_RE = /^(export\s+const\s+VERSION\s*=\s*")([^"]+)(")/gm;
const PATHS_BUILD_RE = /^(export\s+const\s+BUILD_NUMBER\s*=\s*)(\d+)(;)/gm;
const PACKAGE_JSON_VERSION_RE = /^((?:\t| {2})"version"[ \t]*:[ \t]*")([^"]*)("[ \t]*,?)\r?$/gm;
const UPGRADE_PATHS_IMPORT_RE = /^import\s*\{([^}]*)\}\s*from\s*["']\.\/paths(?:\.ts)?["'];?/gm;

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseCargoLockPackages(src) {
	const blocks = [];
	const headers = [...src.matchAll(/^\[\[package\]\]\r?$/gm)];
	for (let i = 0; i < headers.length; i++) {
		const start = headers[i].index;
		const end = i + 1 < headers.length ? headers[i + 1].index : src.length;
		const text = src.slice(start, end);
		const nameMatch = /^name = "([^"]+)"\r?$/m.exec(text);
		const versionMatch = /^(version = ")([^"]+)(")\r?$/m.exec(text);
		blocks.push({
			start,
			end,
			name: nameMatch?.[1] ?? null,
			version: versionMatch?.[2] ?? null,
			versionValueStart: versionMatch ? start + versionMatch.index + versionMatch[1].length : null,
			versionValueEnd: versionMatch ? start + versionMatch.index + versionMatch[1].length + versionMatch[2].length : null,
			external: /^\s*(?:source|checksum)\s*=/m.test(text),
		});
	}
	return blocks;
}

function findCargoLockWorkspaceBlock(blocks, name, rel, errors) {
	const matching = blocks.filter((block) => block.name === name);
	if (matching.length !== 1) {
		errors.push(`${rel}: expected exactly 1 [[package]] block for ${name}, found ${matching.length}`);
		return null;
	}
	const block = matching[0];
	if (block.external) {
		errors.push(`${rel}: workspace package ${name} must not contain source/checksum lines (external registry block)`);
		return null;
	}
	if (block.version === null || block.versionValueStart === null || block.versionValueEnd === null) {
		errors.push(`${rel}: workspace package ${name} is missing a version line`);
		return null;
	}
	return block;
}

function replaceCargoLockWorkspaceVersion(src, name, nextVersion, rel, errors) {
	const block = findCargoLockWorkspaceBlock(parseCargoLockPackages(src), name, rel, errors);
	if (block === null) return null;
	return `${src.slice(0, block.versionValueStart)}${nextVersion}${src.slice(block.versionValueEnd)}`;
}

function hasVersionLiteral(text, version) {
	return new RegExp(`(?<![0-9.])${escapeRegExp(version)}(?![0-9.])`).test(text);
}

export function discoverPackageJsonFiles(root) {
	const files = new Set(EXPLICIT_PACKAGE_FILES);
	for (const parent of PACKAGE_PARENT_DIRS) {
		const dir = join(root, parent);
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const rel = `${parent}/${entry.name}/package.json`;
			if (existsSync(join(root, rel))) files.add(rel);
		}
	}
	return [...files].sort();
}

function parseSemver(version) {
	if (!SEMVER_RE.test(version)) return null;
	const parts = version.split(".").map((part) => Number(part));
	if (parts.some((part) => !Number.isSafeInteger(part))) return null;
	return parts;
}

function compareSemver(a, b) {
	const pa = parseSemver(a);
	const pb = parseSemver(b);
	if (!pa || !pb) throw new Error(`cannot compare invalid SemVer values "${a}" and "${b}"`);
	for (let i = 0; i < 3; i++) {
		if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
	}
	return 0;
}

/**
 * Verifies the whole lockstep version tree. Reads through `readText(rel)` so callers can validate
 * a planned in-memory tree before touching disk.
 */
export function verifyLockstep({ root, readText }) {
	const errors = [];
	const text = (rel) => {
		try {
			const value = readText(rel);
			if (typeof value !== "string") {
				errors.push(`${rel}: unreadable (expected UTF-8 text)`);
				return null;
			}
			return value;
		} catch (error) {
			errors.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`);
			return null;
		}
	};
	const checkVersionValue = (rel, actual, expected, label = "version") => {
		if (typeof actual !== "string" || !SEMVER_RE.test(actual)) {
			errors.push(`${rel}: ${label}=${JSON.stringify(actual)} is not strict SemVer X.Y.Z`);
			return;
		}
		if (expected !== null && actual !== expected) {
			errors.push(`${rel}: ${label}=${actual}, expected ${expected}`);
		}
	};
	const checked = {
		packages: 0,
		allowlistedUnversioned: 0,
		cargoManifests: 0,
		cargoLockEntries: 0,
		paths: 0,
		upgrade: 0,
		helpers: 0,
	};

	let expected = null;
	const rootPkgText = text("package.json");
	if (rootPkgText !== null) {
		try {
			const parsed = JSON.parse(rootPkgText);
			if (typeof parsed.version !== "string" || !SEMVER_RE.test(parsed.version)) {
				errors.push(`package.json: version=${JSON.stringify(parsed.version)} is not strict SemVer X.Y.Z`);
			} else {
				expected = parsed.version;
			}
		} catch (error) {
			errors.push(`package.json: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
		}
	}

	for (const parent of PACKAGE_PARENT_DIRS) {
		if (!existsSync(join(root, parent)) || !statSync(join(root, parent)).isDirectory()) {
			errors.push(`${parent}/: directory not found under root`);
		}
	}

	const pkgFiles = discoverPackageJsonFiles(root);
	for (const rel of pkgFiles) {
		const src = text(rel);
		if (src === null) continue;
		let parsed;
		try {
			parsed = JSON.parse(src);
		} catch (error) {
			errors.push(`${rel}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
			continue;
		}
		if (UNVERSIONED_ALLOWLIST.has(rel) && parsed.version === undefined) {
			checked.allowlistedUnversioned++;
			continue;
		}
		checked.packages++;
		if (typeof parsed.version !== "string" || parsed.version.length === 0) {
			errors.push(`${rel}: version=<missing>, expected ${expected ?? "<strict SemVer>"}`);
			continue;
		}
		checkVersionValue(rel, parsed.version, expected);
	}

	for (const rel of CARGO_MANIFESTS) {
		const src = text(rel);
		if (src === null) continue;
		const matches = [...src.matchAll(CARGO_VERSION_LINE_RE)];
		if (matches.length !== 1) {
			errors.push(`${rel}: expected exactly 1 package version line, found ${matches.length}`);
			continue;
		}
		checked.cargoManifests++;
		checkVersionValue(rel, matches[0][2], expected);
	}

	for (const [rel, names] of CARGO_LOCK_WORKSPACE_PACKAGES) {
		const src = text(rel);
		if (src === null) continue;
		const blocks = parseCargoLockPackages(src);
		for (const name of names) {
			const block = findCargoLockWorkspaceBlock(blocks, name, rel, errors);
			if (block === null) continue;
			checked.cargoLockEntries++;
			checkVersionValue(rel, block.version, expected, `${name} version`);
		}
	}

	let buildNumber = null;
	const pathsSrc = text(PATHS_FILE);
	if (pathsSrc !== null) {
		const versionMatches = [...pathsSrc.matchAll(PATHS_VERSION_RE)];
		const buildMatches = [...pathsSrc.matchAll(PATHS_BUILD_RE)];
		if (versionMatches.length !== 1) {
			errors.push(`${PATHS_FILE}: expected exactly 1 VERSION declaration, found ${versionMatches.length}`);
		} else {
			checkVersionValue(PATHS_FILE, versionMatches[0][2], expected, "VERSION");
		}
		if (buildMatches.length !== 1) {
			errors.push(`${PATHS_FILE}: expected exactly 1 BUILD_NUMBER declaration, found ${buildMatches.length}`);
		} else {
			const rawBuild = buildMatches[0][2];
			const parsedBuild = Number(rawBuild);
			if (!/^[1-9]\d*$/.test(rawBuild) || !Number.isSafeInteger(parsedBuild) || parsedBuild < 1) {
				errors.push(`${PATHS_FILE}: invalid BUILD_NUMBER=${rawBuild}`);
			} else {
				buildNumber = parsedBuild;
			}
		}
		if (versionMatches.length === 1 && buildMatches.length === 1) checked.paths++;
	}

	const upgradeSrc = text(UPGRADE_FILE);
	if (upgradeSrc !== null) {
		const imported = [...upgradeSrc.matchAll(UPGRADE_PATHS_IMPORT_RE)].map((match) => match[1]).join(", ");
		if (!/\bVERSION\b/.test(imported) || !/\bBUILD_NUMBER\b/.test(imported)) {
			errors.push(`${UPGRADE_FILE}: must import VERSION and BUILD_NUMBER from ./paths.ts (no duplicate version facts)`);
		} else {
			checked.upgrade++;
		}
	}

	for (const rel of DYNAMIC_VERSION_HELPERS) {
		const src = text(rel);
		if (src === null) continue;
		if (expected !== null && hasVersionLiteral(src, expected)) {
			errors.push(`${rel}: hardcodes release version ${expected}; derive it from the single version source instead`);
			continue;
		}
		checked.helpers++;
	}

	return { ok: errors.length === 0, errors, version: expected, buildNumber, checked };
}

function replaceExactly(src, regex, replacement, label, errors) {
	const matches = [...src.matchAll(regex)];
	if (matches.length !== 1) {
		errors.push(`${label}: expected exactly 1 match for ${regex}, found ${matches.length}`);
		return null;
	}
	return src.replace(regex, replacement);
}

function bumpJsonVersion(src, label, oldVersion, nextVersion, errors) {
	const matches = [...src.matchAll(PACKAGE_JSON_VERSION_RE)];
	if (matches.length !== 1) {
		errors.push(`${label}: expected exactly 1 top-level "version" field, found ${matches.length}`);
		return null;
	}
	if (matches[0][2] !== oldVersion) {
		errors.push(`${label}: matched top-level "version" value ${JSON.stringify(matches[0][2])} does not match parsed version ${JSON.stringify(oldVersion)}`);
		return null;
	}
	return src.replace(PACKAGE_JSON_VERSION_RE, (match, prefix, _old, suffix) => `${prefix}${nextVersion}${suffix}`);
}

/**
 * Computes all file updates in memory. Fails closed if any expected match count is not exact.
 */
export function planBump({ root, fromVersion, toVersion, fromBuild, toBuild }) {
	const errors = [];
	const updates = [];
	const readDisk = (rel) => readFileSync(join(root, rel), "utf8");
	const load = (rel) => {
		try {
			return readDisk(rel);
		} catch (error) {
			errors.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`);
			return null;
		}
	};

	const pkgFiles = discoverPackageJsonFiles(root);
	for (const rel of pkgFiles) {
		const src = load(rel);
		if (src === null) continue;
		let parsed;
		try {
			parsed = JSON.parse(src);
		} catch (error) {
			errors.push(`${rel}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
			continue;
		}
		if (UNVERSIONED_ALLOWLIST.has(rel) && parsed.version === undefined) continue;
		if (typeof parsed.version !== "string") {
			errors.push(`${rel}: version=<missing>`);
			continue;
		}
		const next = bumpJsonVersion(src, rel, parsed.version, toVersion, errors);
		if (next !== null) updates.push({ rel, content: next, previous: src });
	}

	for (const rel of CARGO_MANIFESTS) {
		const src = load(rel);
		if (src === null) continue;
		const next = replaceExactly(src, CARGO_VERSION_LINE_RE, (match, prefix, _old, suffix) => `${prefix}${toVersion}${suffix}`, rel, errors);
		if (next !== null) updates.push({ rel, content: next, previous: src });
	}

	for (const [rel, names] of CARGO_LOCK_WORKSPACE_PACKAGES) {
		const src = load(rel);
		if (src === null) continue;
		let next = src;
		for (const name of names) {
			const replaced = replaceCargoLockWorkspaceVersion(next, name, toVersion, rel, errors);
			if (replaced === null) {
				next = null;
				break;
			}
			next = replaced;
		}
		if (next !== null) updates.push({ rel, content: next, previous: src });
	}

	const pathsSrc = load(PATHS_FILE);
	if (pathsSrc !== null) {
		let next = replaceExactly(
			pathsSrc,
			PATHS_VERSION_RE,
			(match, prefix, _old, suffix) => `${prefix}${toVersion}${suffix}`,
			`${PATHS_FILE} (VERSION)`,
			errors,
		);
		if (next !== null) {
			next = replaceExactly(
				next,
				PATHS_BUILD_RE,
				(match, prefix, _old, suffix) => `${prefix}${toBuild}${suffix}`,
				`${PATHS_FILE} (BUILD_NUMBER)`,
				errors,
			);
		}
		if (next !== null) updates.push({ rel: PATHS_FILE, content: next, previous: pathsSrc });
	}

	if (errors.length > 0) return { ok: false, errors, updates };
	if (fromVersion !== toVersion && !updates.some((update) => update.rel === "package.json")) {
		return { ok: false, errors: ["package.json: planned bump did not include root package.json"], updates };
	}
	if (!updates.some((update) => update.rel === PATHS_FILE)) {
		return { ok: false, errors: [`${PATHS_FILE}: planned bump did not update VERSION/BUILD_NUMBER`], updates };
	}

	const overlay = new Map(updates.map((update) => [update.rel, update.content]));
	const planned = verifyLockstep({
		root,
		readText: (rel) => (overlay.has(rel) ? overlay.get(rel) : readDisk(rel)),
	});
	if (!planned.ok) {
		return { ok: false, errors: planned.errors.map((error) => `planned tree: ${error}`), updates };
	}
	if (planned.version !== toVersion) {
		return { ok: false, errors: [`planned tree: version=${planned.version}, expected ${toVersion}`], updates };
	}
	if (planned.buildNumber !== toBuild) {
		return { ok: false, errors: [`planned tree: BUILD_NUMBER=${planned.buildNumber}, expected ${toBuild}`], updates };
	}
	return { ok: true, errors: [], updates, fromBuild, fromVersion, toBuild, toVersion };
}

export function formatCheckSummary(result) {
	const { checked } = result;
	return `Verified lockstep release v${result.version} (BUILD_NUMBER=${result.buildNumber}) across ${checked.packages} package.json (${checked.allowlistedUnversioned} allowlisted unversioned), ${checked.cargoManifests} Cargo.toml, ${checked.cargoLockEntries} Cargo.lock entries, ${checked.paths} paths.ts, ${checked.upgrade} upgrade.ts, ${checked.helpers} dynamic helpers.`;
}

const HELP = `Usage: node scripts/bump-version.mjs <patch|minor|major|X.Y.Z> [options]
       node scripts/bump-version.mjs --check [options]

Bumps the lockstep release version and BUILD_NUMBER across the repository, or verifies them.

Options:
  --build <N>     Explicit BUILD_NUMBER (strictly greater than the current value)
  --dry-run       Validate and print the planned changes without writing any file
  --check         Read-only lockstep verification (no version argument)
  --root <dir>    Repository root to operate on (default: this repository)
  -h, --help      Show this help text`;

function parseArgs(argv) {
	const options = { check: false, dryRun: false, help: false, root: SCRIPT_ROOT, build: null, target: null };
	const positionals = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") continue;
		else if (arg === "--check") options.check = true;
		else if (arg === "--dry-run") options.dryRun = true;
		else if (arg === "-h" || arg === "--help") options.help = true;
		else if (arg === "--root" || arg.startsWith("--root=")) {
			const value = arg === "--root" ? argv[++i] : arg.slice("--root=".length);
			if (!value) throw new Error("--root requires a directory");
			options.root = resolve(value);
		} else if (arg === "--build" || arg.startsWith("--build=")) {
			const value = arg === "--build" ? argv[++i] : arg.slice("--build=".length);
			if (!value) throw new Error("--build requires a positive integer");
			options.build = value;
		} else if (arg.startsWith("-")) {
			throw new Error(`unknown option: ${arg}`);
		} else {
			positionals.push(arg);
		}
	}
	if (options.help) return options;
	if (options.check) {
		if (positionals.length > 0) throw new Error("--check takes no bump target");
		if (options.dryRun) throw new Error("--check cannot be combined with --dry-run");
		if (options.build !== null) throw new Error("--check cannot be combined with --build");
		return options;
	}
	if (positionals.length !== 1) {
		throw new Error(`expected exactly one bump target (patch, minor, major, or X.Y.Z), got ${positionals.length}`);
	}
	options.target = positionals[0];
	if (!existsSync(options.root) || !statSync(options.root).isDirectory()) {
		throw new Error(`--root is not a directory: ${options.root}`);
	}
	return options;
}

function computeNextVersion(current, target) {
	const parts = parseSemver(current);
	if (!parts) throw new Error(`current root package.json version "${current}" is not strict SemVer X.Y.Z`);
	const [major, minor, patch] = parts;
	let next;
	if (target === "patch") next = `${major}.${minor}.${patch + 1}`;
	else if (target === "minor") next = `${major}.${minor + 1}.0`;
	else if (target === "major") next = `${major + 1}.0.0`;
	else if (SEMVER_RE.test(target)) next = target;
	else {
		throw new Error(`invalid version bump target "${target}" (expected patch, minor, major, or strict X.Y.Z)`);
	}
	if (!parseSemver(next)) throw new Error(`computed version "${next}" is not strict SemVer X.Y.Z`);
	if (compareSemver(next, current) <= 0) {
		throw new Error(`target version ${next} must be greater than current version ${current}`);
	}
	return next;
}

function computeNextBuild(currentBuild, rawBuild) {
	if (rawBuild === null) {
		const next = currentBuild + 1;
		if (!Number.isSafeInteger(next)) throw new Error("BUILD_NUMBER overflow");
		return next;
	}
	if (!/^[1-9]\d*$/.test(rawBuild)) {
		throw new Error(`--build must be a positive integer without leading zeros, got "${rawBuild}"`);
	}
	const parsed = Number(rawBuild);
	if (!Number.isSafeInteger(parsed)) throw new Error(`--build value "${rawBuild}" is not a safe integer`);
	if (parsed <= currentBuild) {
		throw new Error(`--build ${parsed} must be greater than current BUILD_NUMBER ${currentBuild}`);
	}
	return parsed;
}

function diskReader(root) {
	return (rel) => readFileSync(join(root, rel), "utf8");
}

function main(argv) {
	let options;
	try {
		options = parseArgs(argv);
	} catch (error) {
		console.error(`bump-version: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
		return;
	}
	if (options.help) {
		console.log(HELP);
		return;
	}
	if (!existsSync(options.root) || !statSync(options.root).isDirectory()) {
		console.error(`bump-version: --root is not a directory: ${options.root}`);
		process.exitCode = 1;
		return;
	}

	const readText = diskReader(options.root);
	const current = verifyLockstep({ root: options.root, readText });
	if (options.check) {
		if (!current.ok) {
			for (const error of current.errors) console.error(`bump-version: ${error}`);
			process.exitCode = 1;
			return;
		}
		console.log(formatCheckSummary(current));
		return;
	}

	if (!current.ok) {
		console.error("bump-version: refusing to bump a tree that fails lockstep verification:");
		for (const error of current.errors) console.error(`bump-version: ${error}`);
		process.exitCode = 1;
		return;
	}

	let toVersion;
	let toBuild;
	try {
		toVersion = computeNextVersion(current.version, options.target);
		toBuild = computeNextBuild(current.buildNumber, options.build);
	} catch (error) {
		console.error(`bump-version: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
		return;
	}

	const plan = planBump({
		root: options.root,
		fromVersion: current.version,
		toVersion,
		fromBuild: current.buildNumber,
		toBuild,
	});
	if (!plan.ok) {
		console.error("bump-version: refusing to write because the planned bump failed validation:");
		for (const error of plan.errors) console.error(`bump-version: ${error}`);
		process.exitCode = 1;
		return;
	}

	if (options.dryRun) {
		console.log(`Dry run: ${current.version} -> ${toVersion}, build ${current.buildNumber} -> ${toBuild}`);
		console.log(`Would update ${plan.updates.length} files:`);
		for (const update of plan.updates) console.log(`  ${update.rel}`);
		return;
	}

	const attempted = [];
	try {
		for (const update of plan.updates) {
			attempted.push(update);
			writeFileSync(join(options.root, update.rel), update.content, "utf8");
		}
	} catch (error) {
		const rollbackErrors = [];
		for (const update of [...attempted].reverse()) {
			try {
				writeFileSync(join(options.root, update.rel), update.previous, "utf8");
			} catch (rollbackError) {
				rollbackErrors.push(`${update.rel}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
			}
		}
		console.error(`bump-version: write failed: ${error instanceof Error ? error.message : String(error)}`);
		if (rollbackErrors.length > 0) {
			console.error("bump-version: rollback failed for:");
			for (const rollbackError of rollbackErrors) console.error(`bump-version: ${rollbackError}`);
		} else {
			console.error(`bump-version: rolled back ${attempted.length} file(s).`);
		}
		process.exitCode = 1;
		return;
	}

	const after = verifyLockstep({ root: options.root, readText });
	if (!after.ok) {
		console.error("bump-version: post-write lockstep verification failed:");
		for (const error of after.errors) console.error(`bump-version: ${error}`);
		process.exitCode = 1;
		return;
	}
	console.log(`Bumped ${current.version} -> ${toVersion}, build ${current.buildNumber} -> ${toBuild}`);
	for (const update of plan.updates) console.log(`  updated ${update.rel}`);
	console.log(formatCheckSummary(after));
}

const invokedDirectly = (() => {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(process.argv[1]) === realpathSync(SCRIPT_PATH);
	} catch {
		return resolve(process.argv[1]) === SCRIPT_PATH;
	}
})();
if (invokedDirectly) {
	main(process.argv.slice(2));
}
