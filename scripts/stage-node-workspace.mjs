import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const ROOT_PACKAGE_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
if (typeof ROOT_PACKAGE_VERSION !== "string" || ROOT_PACKAGE_VERSION.length === 0) {
	throw new Error("root package.json is missing a version");
}

/**
 * Writes symlink-free `.mjs` re-export shims under `node_modules/@pika/<pkg>` mirroring every
 * subpath in the staged workspace package's `package.json` `exports` map so Node 22.19+ native
 * TypeScript stripping resolves `.ts` sources placed under `packages/<dir>/` in any clean directory.
 */
export function writeWorkspacePackageShim({ pkgName, stagedPkgDir, shimDir, relativePackagesDir }) {
	const rawPkg = JSON.parse(readFileSync(join(stagedPkgDir, "package.json"), "utf8"));
	const rawExports =
		typeof rawPkg.exports === "string"
			? { ".": rawPkg.exports }
			: rawPkg.exports && typeof rawPkg.exports === "object"
				? rawPkg.exports
				: { ".": "./src/index.ts" };
	const shimExports = {};
	mkdirSync(shimDir, { recursive: true });

	for (const [subpath, targetSpec] of Object.entries(rawExports)) {
		const target =
			typeof targetSpec === "string" ? targetSpec : targetSpec && typeof targetSpec === "object" ? (targetSpec.import ?? targetSpec.default) : null;
		if (typeof target !== "string" || !target) continue;
		const cleanSubpath = subpath === "." ? "index" : subpath.replace(/^\.\//, "");
		const shimAbsPath = join(shimDir, `${cleanSubpath}.mjs`);
		const up = "../".repeat(3 + cleanSubpath.split("/").length - 1);
		mkdirSync(dirname(shimAbsPath), { recursive: true });
		writeFileSync(shimAbsPath, `export * from "${up}packages/${relativePackagesDir}/${target.replace(/^\.\//, "")}";\n`, "utf8");
		shimExports[subpath] = `./${cleanSubpath}.mjs`;
	}

	writeFileSync(
		join(shimDir, "package.json"),
		`${JSON.stringify({ name: pkgName, version: typeof rawPkg.version === "string" && rawPkg.version.length > 0 ? rawPkg.version : ROOT_PACKAGE_VERSION, private: true, type: "module", exports: shimExports }, null, 2)}\n`,
		"utf8",
	);
	return shimExports;
}

/** Workspace imports are outside the deployed node's own source directory.
 * This also runs in the offline packaging test, without pnpm deploy or signing. */
export function stageWorkspaceImports(stageDir, repoRoot) {
	const packagesDir = join(stageDir, "packages");
	// The editor shares these dependency-free helpers with the node.
	const textDir = join(packagesDir, "docs-text", "src");
	mkdirSync(textDir, { recursive: true });
	for (const file of ["merge.ts", "diff.ts", "local-images.ts"]) {
		copyFileSync(join(repoRoot, "packages", "docs-text", "src", file), join(textDir, file));
	}
	for (const name of ["protocol", "agent-modules"]) {
		const stagedPkgDir = join(packagesDir, name);
		const shimDir = join(stageDir, "node_modules", "@pika", name);
		if (existsSync(shimDir)) {
			if (lstatSync(shimDir).isSymbolicLink()) {
				rmSync(shimDir, { recursive: true, force: true });
				cpSync(join(repoRoot, "packages", name), stagedPkgDir, {
					recursive: true,
					filter: (src) => basename(src) !== "node_modules",
				});
			} else {
				renameSync(shimDir, stagedPkgDir);
			}
		} else {
			cpSync(join(repoRoot, "packages", name), stagedPkgDir, {
				recursive: true,
				filter: (src) => basename(src) !== "node_modules",
			});
		}
		writeWorkspacePackageShim({ pkgName: `@pika/${name}`, stagedPkgDir, shimDir, relativePackagesDir: name });
	}
}
