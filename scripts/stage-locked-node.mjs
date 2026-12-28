import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { stageWorkspaceImports } from "./stage-node-workspace.mjs";

const ROOT_IMPORTER = "packages/pika-node";
const WORKSPACE_PARENT_DIRS = ["packages", "apps", "workers"];
const NON_RETRYABLE_LOCK_ERRORS = ["ERR_PNPM_OUTDATED_LOCKFILE", "ERR_PNPM_LOCKFILE_CONFIG_MISMATCH", "ERR_PNPM_NO_LOCKFILE"];

function unquoteYamlScalar(raw) {
	const t = raw.trim();
	if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
		return t.slice(1, -1).replace(/''/g, "'");
	}
	if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
		return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
	}
	return t;
}

function formatExecError(error) {
	const base = error instanceof Error ? error.message : String(error);
	const stderr = error?.stderr ? String(error.stderr).trim() : "";
	const stdout = error?.stdout ? String(error.stdout).trim() : "";
	const details = [stderr, stdout].filter(Boolean).join("\n");
	return details ? `${base}\n${details}` : base;
}

function isNonRetryableLockError(error) {
	const text = formatExecError(error);
	return NON_RETRYABLE_LOCK_ERRORS.some((code) => text.includes(code));
}

function detectHostLibc(targetOs) {
	if (targetOs !== "linux") return undefined;
	if (process.platform === "linux") {
		try {
			const report = process.report?.getReport?.();
			return report?.header?.glibcVersionRuntime ? "glibc" : "musl";
		} catch {
			return "glibc";
		}
	}
	return "glibc";
}

export function parseTargetPlatform(platform = `${process.platform}-${process.arch}`, libc) {
	const parts = String(platform).split("-");
	const os = parts[0]?.trim();
	const cpu = parts.slice(1).join("-").trim();
	if (!os || !cpu) {
		throw new Error(`Invalid target platform "${platform}" (expected "<os>-<cpu>", e.g. "darwin-arm64").`);
	}
	return {
		platform: `${os}-${cpu}`,
		os,
		cpu,
		libc: libc !== undefined ? libc : detectHostLibc(os),
	};
}

function matchesPlatformList(list, value) {
	if (!list || list.length === 0) return true;
	const positives = [];
	const negatives = [];
	for (const entry of list) {
		if (entry.startsWith("!")) negatives.push(entry.slice(1));
		else positives.push(entry);
	}
	if (value === undefined || value === null) {
		return positives.length === 0;
	}
	if (negatives.includes(value)) return false;
	if (positives.length > 0 && !positives.includes(value)) return false;
	return true;
}

export function matchesPlatformConstraints(pkgMeta, target) {
	if (!pkgMeta) return true;
	return (
		matchesPlatformList(pkgMeta.os, target.os) &&
		matchesPlatformList(pkgMeta.cpu, target.cpu) &&
		matchesPlatformList(pkgMeta.libc, target.libc)
	);
}

/**
 * Parses the `importers`, `packages` (`os`, `cpu`, `libc`), and `snapshots` sections of a
 * pnpm v9 `pnpm-lock.yaml` without any external YAML dependency.
 */
export function parsePnpmLockfile(lockText) {
	const lines = lockText.split(/\r?\n/);
	const importers = new Map();
	const packages = new Map();
	const snapshots = new Map();
	let section = null;
	let curKey = null;
	let curSub = null;
	let curDepName = null;
	let curListField = null;

	for (const line of lines) {
		if (!line || line.trimStart().startsWith("#")) continue;
		const indent = line.length - line.trimStart().length;
		if (indent === 0) {
			const m = /^([A-Za-z0-9_-]+):/.exec(line);
			section = m ? m[1] : null;
			curKey = null;
			curSub = null;
			curDepName = null;
			curListField = null;
			continue;
		}
		if (section === "importers") {
			if (indent === 2) {
				const trimmed = line.slice(2);
				const emptyObj = trimmed.endsWith(": {}");
				const colon = emptyObj ? trimmed.length - 4 : trimmed.endsWith(":") ? trimmed.length - 1 : -1;
				if (colon > 0) {
					curKey = unquoteYamlScalar(trimmed.slice(0, colon));
					importers.set(curKey, { dependencies: new Map(), optionalDependencies: new Map(), devDependencies: new Map() });
					curSub = null;
					curDepName = null;
				}
			} else if (indent === 4 && curKey) {
				const trimmed = line.slice(4);
				const emptyObj = trimmed.endsWith(": {}");
				const colon = emptyObj ? trimmed.length - 4 : trimmed.endsWith(":") ? trimmed.length - 1 : -1;
				if (colon > 0) {
					curSub = unquoteYamlScalar(trimmed.slice(0, colon));
					curDepName = null;
				}
			} else if (indent === 6 && line.endsWith(":") && curKey && curSub) {
				curDepName = unquoteYamlScalar(line.slice(6, -1));
			} else if (indent === 8 && curKey && curSub && curDepName) {
				const sep = line.indexOf(":", 8);
				if (sep > 8) {
					const k = line.slice(8, sep).trim();
					const v = unquoteYamlScalar(line.slice(sep + 1));
					const targetMap = importers.get(curKey)?.[curSub];
					if (k === "version" && targetMap) {
						targetMap.set(curDepName, v);
					}
				}
			}
		} else if (section === "packages") {
			if (indent === 2) {
				const trimmed = line.slice(2);
				const emptyObj = trimmed.endsWith(": {}");
				const colon = emptyObj ? trimmed.length - 4 : trimmed.endsWith(":") ? trimmed.length - 1 : -1;
				if (colon > 0) {
					curKey = unquoteYamlScalar(trimmed.slice(0, colon));
					packages.set(curKey, {});
					curListField = null;
				}
			} else if (indent === 4 && curKey) {
				const trimmed = line.slice(4);
				const sep = trimmed.indexOf(":");
				if (sep > 0) {
					const field = trimmed.slice(0, sep).trim();
					const rest = trimmed.slice(sep + 1).trim();
					if (field === "os" || field === "cpu" || field === "libc") {
						if (rest.startsWith("[") && rest.endsWith("]")) {
							packages.get(curKey)[field] = rest
								.slice(1, -1)
								.split(",")
								.map(unquoteYamlScalar)
								.filter(Boolean);
							curListField = null;
						} else {
							packages.get(curKey)[field] = [];
							curListField = field;
						}
					} else {
						curListField = null;
					}
				}
			} else if (indent === 6 && curKey && curListField) {
				const trimmed = line.slice(6);
				if (trimmed.startsWith("- ")) {
					packages.get(curKey)[curListField].push(unquoteYamlScalar(trimmed.slice(2)));
				}
			}
		} else if (section === "snapshots") {
			if (indent === 2) {
				const trimmed = line.slice(2);
				const emptyObj = trimmed.endsWith(": {}");
				const colon = emptyObj ? trimmed.length - 4 : trimmed.endsWith(":") ? trimmed.length - 1 : -1;
				if (colon > 0) {
					curKey = unquoteYamlScalar(trimmed.slice(0, colon));
					snapshots.set(curKey, { dependencies: new Map(), optionalDependencies: new Map() });
					curSub = null;
				}
			} else if (indent === 4 && curKey) {
				const trimmed = line.slice(4);
				const emptyObj = trimmed.endsWith(": {}");
				const colon = emptyObj ? trimmed.length - 4 : trimmed.endsWith(":") ? trimmed.length - 1 : -1;
				if (colon > 0) {
					curSub = unquoteYamlScalar(trimmed.slice(0, colon));
				}
			} else if (indent === 6 && curKey && (curSub === "dependencies" || curSub === "optionalDependencies")) {
				const trimmed = line.slice(6);
				const sep = trimmed.indexOf(": ");
				if (sep > 0) {
					const dep = unquoteYamlScalar(trimmed.slice(0, sep));
					const ver = unquoteYamlScalar(trimmed.slice(sep + 2));
					snapshots.get(curKey)[curSub].set(dep, ver);
				}
			}
		}
	}

	if (importers.size === 0) {
		throw new Error("pnpm-lock.yaml is missing an importers section.");
	}
	return { importers, packages, snapshots };
}

function parseNameVersionFromSnapshotKey(snapshotKey) {
	const paren = snapshotKey.indexOf("(");
	const base = paren >= 0 ? snapshotKey.slice(0, paren) : snapshotKey;
	const at = base.lastIndexOf("@");
	if (at <= 0) {
		throw new Error(`Invalid snapshot key in pnpm-lock.yaml: "${snapshotKey}"`);
	}
	return { baseKey: base, name: base.slice(0, at), version: base.slice(at + 1) };
}

function addToSetMap(map, key, value) {
	let set = map.get(key);
	if (!set) {
		set = new Set();
		map.set(key, set);
	}
	set.add(value);
}

/**
 * Walks the production dependency closure of `rootImporter` in `pnpm-lock.yaml` strictly from
 * the lockfile, filtering by `os`, `cpu`, and `libc` of the target platform.
 */
export function collectLockedNodeDependencies(repoRoot, options = {}) {
	const resolvedOpts = typeof options === "string" ? { rootImporter: options } : options;
	const { rootImporter = ROOT_IMPORTER, platform = `${process.platform}-${process.arch}`, libc } = resolvedOpts;
	const target = parseTargetPlatform(platform, libc);

	const lockPath = join(repoRoot, "pnpm-lock.yaml");
	if (!existsSync(lockPath)) {
		throw new Error(`Missing pnpm-lock.yaml at ${lockPath}`);
	}
	const { importers, packages, snapshots } = parsePnpmLockfile(readFileSync(lockPath, "utf8"));
	if (!importers.has(rootImporter)) {
		throw new Error(`pnpm-lock.yaml does not contain importer "${rootImporter}".`);
	}

	const expectedVersions = new Map();
	const directRequired = new Map();
	const importerEdges = new Map();
	const snapshotsByNameVersion = new Map();
	const visitedImporters = new Set();
	const visitedSnapshots = new Set();
	const workspacePackages = new Map();
	const unresolved = [];

	const resolveSnapshotKey = (depName, depVer) => {
		const directKey = `${depName}@${depVer}`;
		if (snapshots.has(directKey)) return directKey;
		if (snapshots.has(depVer)) return depVer;
		return null;
	};

	const walkDep = (depName, depVer, isDirect = false) => {
		const snapKey = resolveSnapshotKey(depName, depVer);
		if (!snapKey) {
			unresolved.push(`${depName}@${depVer}`);
			return null;
		}
		const { baseKey, name, version } = parseNameVersionFromSnapshotKey(snapKey);
		const pkgMeta = packages.get(baseKey);
		if (!matchesPlatformConstraints(pkgMeta, target)) {
			return null;
		}
		addToSetMap(expectedVersions, name, version);
		if (depName !== name) addToSetMap(expectedVersions, depName, version);
		if (isDirect) {
			addToSetMap(directRequired, depName, version);
			importerEdges.set(depName, { name, version });
		}
		if (!visitedSnapshots.has(snapKey)) {
			visitedSnapshots.add(snapKey);
			const snap = snapshots.get(snapKey);
			const edges = new Map();
			for (const map of [snap.dependencies, snap.optionalDependencies]) {
				for (const [childName, childVer] of map) {
					const child = walkDep(childName, childVer, false);
					if (child) edges.set(childName, child);
				}
			}
			const nvKey = `${name}@${version}`;
			let list = snapshotsByNameVersion.get(nvKey);
			if (!list) {
				list = [];
				snapshotsByNameVersion.set(nvKey, list);
			}
			list.push({ snapKey, edges });
		}
		return { name, version, snapKey };
	};

	const walkImporter = (impPath) => {
		if (visitedImporters.has(impPath)) return;
		visitedImporters.add(impPath);
		const imp = importers.get(impPath);
		if (!imp) {
			throw new Error(`pnpm-lock.yaml is missing linked workspace importer "${impPath}".`);
		}
		const pkgJsonPath = join(repoRoot, impPath, "package.json");
		if (existsSync(pkgJsonPath)) {
			const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
			if (typeof pkg.name === "string" && typeof pkg.version === "string") {
				workspacePackages.set(pkg.name, { relDir: impPath, version: pkg.version });
			}
		}
		for (const map of [imp.dependencies, imp.optionalDependencies]) {
			for (const [depName, depVer] of map) {
				if (depVer.startsWith("link:")) {
					const targetImp = posix.normalize(posix.join(impPath, depVer.slice("link:".length)));
					walkImporter(targetImp);
				} else {
					walkDep(depName, depVer, true);
				}
			}
		}
	};

	walkImporter(rootImporter);

	if (unresolved.length > 0) {
		throw new Error(`pnpm-lock.yaml is missing snapshot entries for: ${unresolved.join(", ")}`);
	}

	return {
		target,
		workspaceImporters: [...visitedImporters].sort(),
		workspacePackages,
		expectedVersions,
		directRequired,
		importerEdges,
		snapshotsByNameVersion,
	};
}

/**
 * Recursively enumerates every package installed in `nodeModulesDir` (top-level and nested
 * `<pkg>/node_modules/<dep>`), skipping symlinks, `.bin`, `.pnpm`, and `.modules.yaml`.
 */
export function scanInstalledNodeModules(nodeModulesDir) {
	const found = [];
	if (!existsSync(nodeModulesDir)) return found;

	const walkNm = (dir, relBase) => {
		for (const entry of readdirSync(dir).sort()) {
			if (entry === ".bin" || entry === ".pnpm" || entry === ".modules.yaml") continue;
			const full = join(dir, entry);
			let st;
			try {
				st = lstatSync(full);
			} catch {
				continue;
			}
			if (st.isSymbolicLink() || !st.isDirectory()) continue;
			if (entry.startsWith("@")) {
				for (const sub of readdirSync(full).sort()) {
					const subFull = join(full, sub);
					let subSt;
					try {
						subSt = lstatSync(subFull);
					} catch {
						continue;
					}
					if (subSt.isSymbolicLink() || !subSt.isDirectory()) continue;
					const relPath = `${relBase}/${entry}/${sub}`;
					const pkgPath = join(subFull, "package.json");
					if (existsSync(pkgPath)) {
						const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
						found.push({ relPath, dirPath: subFull, dirName: `${entry}/${sub}`, name: pkg.name ?? `${entry}/${sub}`, version: String(pkg.version ?? "") });
					}
					const nested = join(subFull, "node_modules");
					if (existsSync(nested)) walkNm(nested, `${relPath}/node_modules`);
				}
			} else {
				const relPath = `${relBase}/${entry}`;
				const pkgPath = join(full, "package.json");
				if (existsSync(pkgPath)) {
					const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
					found.push({ relPath, dirPath: full, dirName: entry, name: pkg.name ?? entry, version: String(pkg.version ?? "") });
				}
				const nested = join(full, "node_modules");
				if (existsSync(nested)) walkNm(nested, `${relPath}/node_modules`);
			}
		}
	};

	walkNm(nodeModulesDir, "node_modules");
	return found;
}

/**
 * Verifies every package inside `stageDir/node_modules` against the complete target-platform
 * lockfile graph for `rootImporter`:
 *  1. No wrong versions, no unexpected packages, and no foreign-platform packages.
 *  2. No missing direct, transitive, or platform-matching optional packages (nor workspace shims).
 *  3. Every dependency edge resolves via Node.js `node_modules` lookup to the exact locked version,
 *     catching any missing nested copy as well.
 */
export function verifyStagedNodeModulesAgainstLockfile(
	stageDir,
	repoRoot,
	{ rootImporter = ROOT_IMPORTER, platform = `${process.platform}-${process.arch}`, libc, requireWorkspaceShims = true } = {},
) {
	const { target, workspacePackages, expectedVersions, importerEdges, snapshotsByNameVersion } = collectLockedNodeDependencies(repoRoot, {
		rootImporter,
		platform,
		libc,
	});
	const nodeModulesDir = join(stageDir, "node_modules");
	const installed = scanInstalledNodeModules(nodeModulesDir);
	const mismatches = [];
	const installedVersionsByName = new Map();
	const installedByDir = new Map();
	const installedByRelPath = new Map();

	for (const pkg of installed) {
		installedByDir.set(pkg.dirPath, pkg);
		installedByRelPath.set(pkg.relPath, pkg);
		addToSetMap(installedVersionsByName, pkg.name, pkg.version);
		if (pkg.dirName !== pkg.name) addToSetMap(installedVersionsByName, pkg.dirName, pkg.version);

		const wsPkg = workspacePackages.get(pkg.name);
		if (wsPkg && pkg.relPath === `node_modules/${pkg.name}`) {
			if (pkg.version !== wsPkg.version) {
				mismatches.push(`${pkg.name} (${pkg.relPath}): staged ${pkg.version}, workspace package.json expects ${wsPkg.version}`);
			}
			continue;
		}
		const allowed = expectedVersions.get(pkg.name) ?? expectedVersions.get(pkg.dirName);
		if (!allowed) {
			mismatches.push(`${pkg.name}@${pkg.version} (${pkg.relPath}): unexpected or foreign-platform package for ${target.platform}`);
		} else if (!allowed.has(pkg.version)) {
			mismatches.push(`${pkg.name} (${pkg.relPath}): staged ${pkg.version}, pnpm-lock.yaml expects ${[...allowed].sort().join(" | ")}`);
		}
	}

	// Check every expected external (name, version) for the target platform is present (direct, transitive, and optional).
	for (const [pkgName, versions] of expectedVersions) {
		const seen = installedVersionsByName.get(pkgName);
		for (const version of versions) {
			if (!seen?.has(version)) {
				mismatches.push(`${pkgName}@${version}: missing from staged node_modules for ${target.platform}`);
			}
		}
	}

	// Check every workspace shim is present at top-level node_modules/@pika/<pkg>.
	if (requireWorkspaceShims) {
		for (const [wsName, wsInfo] of workspacePackages) {
			if (wsInfo.relDir === rootImporter) continue;
			const expectedRel = `node_modules/${wsName}`;
			const found = installedByRelPath.get(expectedRel);
			if (!found) {
				mismatches.push(`${wsName}@${wsInfo.version} (${expectedRel}): missing workspace shim`);
			}
		}
	}

	// Standard Node.js node_modules resolution from `fromDir` up to `stageDir`.
	const resolveFrom = (fromDir, depName) => {
		const depParts = depName.split("/");
		let cur = fromDir;
		for (;;) {
			const candidate = join(cur, "node_modules", ...depParts);
			const hit = installedByDir.get(candidate);
			if (hit) return hit;
			if (cur === stageDir) break;
			const parent = dirname(cur);
			if (parent === cur) break;
			cur = parent;
		}
		return null;
	};

	// Check every direct workspace importer edge resolves cleanly from stageDir.
	for (const [depName, expected] of importerEdges) {
		const resolved = resolveFrom(stageDir, depName);
		if (!resolved) {
			mismatches.push(`${depName}@${expected.version}: unresolved direct dependency from ${rootImporter}`);
		} else if (resolved.version !== expected.version) {
			mismatches.push(`${depName}: resolves to ${resolved.version} (${resolved.relPath}), pnpm-lock.yaml expects ${expected.version}`);
		}
	}

	// Check every installed external package resolves all its target-platform dependency edges to locked versions
	// (catches any missing nested copy even when the same version exists elsewhere in the tree).
	for (const pkg of installed) {
		if (workspacePackages.has(pkg.name) && pkg.relPath === `node_modules/${pkg.name}`) continue;
		const candidates = snapshotsByNameVersion.get(`${pkg.name}@${pkg.version}`);
		if (!candidates || candidates.length === 0) continue;

		let bestErrors = null;
		for (const candidate of candidates) {
			const errs = [];
			for (const [childDepName, expectedChild] of candidate.edges) {
				const resolved = resolveFrom(pkg.dirPath, childDepName);
				if (!resolved) {
					errs.push(`${pkg.name}@${pkg.version} (${pkg.relPath}) missing dependency ${childDepName}@${expectedChild.version}`);
				} else if (resolved.version !== expectedChild.version) {
					errs.push(
						`${pkg.name}@${pkg.version} (${pkg.relPath}) resolves ${childDepName} to ${resolved.version} (${resolved.relPath}), pnpm-lock.yaml expects ${expectedChild.version}`,
					);
				}
			}
			if (errs.length === 0) {
				bestErrors = [];
				break;
			}
			if (bestErrors === null || errs.length < bestErrors.length) {
				bestErrors = errs;
			}
		}
		if (bestErrors && bestErrors.length > 0) {
			for (const err of bestErrors) mismatches.push(err);
		}
	}

	if (mismatches.length > 0) {
		const unique = [...new Set(mismatches)];
		throw new Error(
			`Staged node_modules does not match pnpm-lock.yaml for ${target.platform} (${unique.length} mismatch${unique.length === 1 ? "" : "es"}):\n` +
				unique.map((m) => `  - ${m}`).join("\n"),
		);
	}

	return { checkedCount: installed.length, packages: installed };
}

/**
 * Replaces the `packages:` list in `pnpm-workspace.yaml` with only `workspaceImporters`,
 * preserving `catalog`, `onlyBuiltDependencies`, `sideEffectsCache`, and all other settings verbatim.
 */
export function pruneWorkspaceYaml(workspaceYamlText, workspaceImporters) {
	const lines = workspaceYamlText.split(/\r?\n/);
	const out = [];
	let skippingPackages = false;
	let replaced = false;

	for (const line of lines) {
		if (!skippingPackages && line.trimEnd() === "packages:") {
			skippingPackages = true;
			replaced = true;
			out.push("packages:");
			for (const rel of workspaceImporters) {
				out.push(`  - "${rel}"`);
			}
			continue;
		}
		if (skippingPackages) {
			if (/^\s*-\s/.test(line) || line.trim() === "" || line.trimStart().startsWith("#")) {
				continue;
			}
			skippingPackages = false;
			out.push("");
		}
		out.push(line);
	}

	if (!replaced) {
		throw new Error("pnpm-workspace.yaml is missing a top-level packages: list.");
	}
	return `${out.join("\n").replace(/\n*$/, "")}\n`;
}

/**
 * Filters the `importers:` section of `pnpm-lock.yaml` to `keepImporters`,
 * keeping `lockfileVersion`, `settings`, `catalogs`, `packages`, and `snapshots` verbatim.
 */
export function pruneLockfileImporters(lockfileText, keepImporters) {
	const lines = lockfileText.split(/\r?\n/);
	const out = [];
	let inImporters = false;
	let keepingImporter = false;

	for (const line of lines) {
		if (!inImporters) {
			out.push(line);
			if (line === "importers:") inImporters = true;
			continue;
		}
		if (/^[A-Za-z0-9_-]+:/.test(line)) {
			inImporters = false;
			out.push(line);
			continue;
		}
		const indent = line.length - line.trimStart().length;
		if (indent === 2 && line.length > 2) {
			const trimmed = line.slice(2);
			const emptyObj = trimmed.endsWith(": {}");
			const colon = emptyObj ? trimmed.length - 4 : trimmed.endsWith(":") ? trimmed.length - 1 : -1;
			if (colon > 0) {
				const key = unquoteYamlScalar(trimmed.slice(0, colon));
				keepingImporter = keepImporters.has(key);
			}
		}
		if (keepingImporter) out.push(line);
	}

	return `${out.join("\n").replace(/\n*$/, "")}\n`;
}

function discoverWorkspaceImporters(repoRoot, rootImporter = ROOT_IMPORTER) {
	const byName = new Map();
	const register = (relDir) => {
		const pkgPath = join(repoRoot, relDir, "package.json");
		if (!existsSync(pkgPath)) return;
		const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
		if (typeof pkg.name === "string") {
			byName.set(pkg.name, { relDir, pkg });
		}
	};
	for (const parent of WORKSPACE_PARENT_DIRS) {
		const abs = join(repoRoot, parent);
		if (!existsSync(abs)) continue;
		for (const entry of readdirSync(abs)) {
			register(`${parent}/${entry}`);
		}
	}
	register("e2e");

	const rootPkgPath = join(repoRoot, rootImporter, "package.json");
	if (!existsSync(rootPkgPath)) {
		throw new Error(`Missing ${rootImporter}/package.json at ${rootPkgPath}`);
	}
	const visited = new Set();
	const walk = (relDir) => {
		if (visited.has(relDir)) return;
		visited.add(relDir);
		const pkg = JSON.parse(readFileSync(join(repoRoot, relDir, "package.json"), "utf8"));
		for (const field of ["dependencies", "optionalDependencies"]) {
			const deps = pkg[field];
			if (!deps || typeof deps !== "object") continue;
			for (const [depName, spec] of Object.entries(deps)) {
				if (typeof spec === "string" && spec.startsWith("workspace:")) {
					const target = byName.get(depName);
					if (target) walk(target.relDir);
				}
			}
		}
	};
	walk(rootImporter);
	return [...visited].sort();
}

function assertNoNestedWorkspaceExternalPackages(workDir, workspaceImporters) {
	const unexpected = [];
	for (const rel of workspaceImporters) {
		const nm = join(workDir, rel, "node_modules");
		for (const pkg of scanInstalledNodeModules(nm)) {
			unexpected.push(`${rel}/${pkg.relPath} (${pkg.name}@${pkg.version})`);
		}
	}
	if (unexpected.length > 0) {
		throw new Error(`Unexpected non-hoisted packages inside staged workspace packages: ${unexpected.join(", ")}`);
	}
}

export function assertMatchingHostPlatform(platform, hostPlatform = `${process.platform}-${process.arch}`) {
	if (platform !== hostPlatform) {
		throw new Error(
			`Cannot pack pika-node for ${platform} on host ${hostPlatform}: native addons and platform binaries must be packed on a matching ${platform} runner.`,
		);
	}
}

function prepareStagingWorkspace(repoRoot, rootImporter) {
	for (const required of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", join(rootImporter, "package.json")]) {
		const abs = join(repoRoot, required);
		if (!existsSync(abs)) {
			throw new Error(`Cannot stage locked pika-node runtime: missing ${required} in ${repoRoot}`);
		}
	}

	const workspaceImporters = discoverWorkspaceImporters(repoRoot, rootImporter);
	const keepImporters = new Set([".", ...workspaceImporters]);
	const workDir = mkdtempSync(join(tmpdir(), "pika-node-stage-"));

	copyFileSync(join(repoRoot, "package.json"), join(workDir, "package.json"));
	writeFileSync(
		join(workDir, "pnpm-workspace.yaml"),
		pruneWorkspaceYaml(readFileSync(join(repoRoot, "pnpm-workspace.yaml"), "utf8"), workspaceImporters),
		"utf8",
	);
	writeFileSync(
		join(workDir, "pnpm-lock.yaml"),
		pruneLockfileImporters(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8"), keepImporters),
		"utf8",
	);
	for (const rel of workspaceImporters) {
		mkdirSync(join(workDir, rel), { recursive: true });
		copyFileSync(join(repoRoot, rel, "package.json"), join(workDir, rel, "package.json"));
	}

	const resetWorkNodeModules = () => {
		rmSync(join(workDir, "node_modules"), { recursive: true, force: true });
		for (const rel of workspaceImporters) {
			rmSync(join(workDir, rel, "node_modules"), { recursive: true, force: true });
		}
	};

	return { workDir, workspaceImporters, resetWorkNodeModules };
}

function finalizeStagedRuntime({ workDir, stageDir, repoRoot, prune, rootImporter, platform, libc }) {
	const packagesDir = join(stageDir, "packages");
	const stagedNodePkgDir = join(packagesDir, "pika-node");
	mkdirSync(stagedNodePkgDir, { recursive: true });

	const srcNodeModules = join(workDir, "node_modules");
	if (!existsSync(srcNodeModules)) {
		throw new Error(`Locked pnpm install produced no node_modules directory in ${workDir}`);
	}
	cpSync(srcNodeModules, join(stageDir, "node_modules"), { recursive: true });
	// Remove pnpm's workspace-state metadata file which records temporary staging directory paths.
	rmSync(join(stageDir, "node_modules", ".pnpm-workspace-state-v1.json"), { force: true });

	stageWorkspaceImports(stageDir, repoRoot);

	const repoNodePkgDir = join(repoRoot, "packages", "pika-node");
	for (const item of ["package.json", "bin", "src", "scripts"]) {
		const srcItem = join(repoNodePkgDir, item);
		if (existsSync(srcItem)) {
			cpSync(srcItem, join(stagedNodePkgDir, item), {
				recursive: true,
				filter: (src) => basename(src) !== "node_modules",
			});
		}
	}
	const launcherBin = join(stagedNodePkgDir, "bin", "pika-node");
	if (existsSync(launcherBin)) chmodSync(launcherBin, 0o755);
	const supervisorScript = join(stagedNodePkgDir, "src", "upgrade-supervisor.mjs");
	if (existsSync(supervisorScript)) chmodSync(supervisorScript, 0o755);

	prune?.(stageDir);

	const verification = verifyStagedNodeModulesAgainstLockfile(stageDir, repoRoot, {
		rootImporter,
		platform,
		libc,
		requireWorkspaceShims: true,
	});
	return { stageDir, checkedCount: verification.checkedCount, packages: verification.packages };
}

/**
 * Enforces host platform match, runs `--frozen-lockfile --prod` in an isolated workspace
 * (retrying `--prefer-offline` if `--offline` fails OR omits any target-platform package),
 * and verifies every staged package and dependency edge against `pnpm-lock.yaml`.
 */
export function stageLockedNodeRuntime({
	repoRoot,
	stageDir,
	platform = `${process.platform}-${process.arch}`,
	hostPlatform = `${process.platform}-${process.arch}`,
	libc,
	env = process.env,
	execFile = execFileSync,
	pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm",
	prune,
	rootImporter = ROOT_IMPORTER,
} = {}) {
	assertMatchingHostPlatform(platform, hostPlatform);

	const { workDir, workspaceImporters, resetWorkNodeModules } = prepareStagingWorkspace(repoRoot, rootImporter);

	try {
		const runInstall = (extraArgs) =>
			execFile(
				pnpmBin,
				["install", "--frozen-lockfile", "--prod", "--config.node-linker=hoisted", "--config.side-effects-cache=false", ...extraArgs],
				{ cwd: workDir, env, stdio: ["ignore", "pipe", "pipe"] },
			);

		const installAndVerify = (modeFlag) => {
			runInstall([modeFlag]);
			assertNoNestedWorkspaceExternalPackages(workDir, workspaceImporters);
			verifyStagedNodeModulesAgainstLockfile(workDir, repoRoot, {
				rootImporter,
				platform,
				libc,
				requireWorkspaceShims: false,
			});
		};

		try {
			installAndVerify("--offline");
		} catch (offlineErr) {
			if (isNonRetryableLockError(offlineErr)) {
				throw new Error(formatExecError(offlineErr));
			}
			resetWorkNodeModules();
			try {
				installAndVerify("--prefer-offline");
			} catch (retryErr) {
				throw new Error(formatExecError(retryErr));
			}
		}

		return finalizeStagedRuntime({ workDir, stageDir, repoRoot, prune, rootImporter, platform, libc });
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}
