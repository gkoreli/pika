import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Canonical user temp roots per platform (RFC-013 §5.2 item 6).
 * macOS: `/tmp` must canonicalize to `/private/tmp`, and `DARWIN_USER_TEMP_DIR`
 * comes from `getconf` (un-canonicalized, trailing slash) then `realpathSync`
 * before matching `/private/var/folders/<a>/<b>/T` and uid ownership.
 */
export function canonicalTmpRoot(): string {
	if (process.platform === "darwin") {
		const real = fs.realpathSync.native("/tmp");
		if (real !== "/private/tmp") throw new Error(`Expected /tmp to canonicalize to /private/tmp on macOS, got ${real}.`);
		return real;
	}
	if (process.platform === "linux") {
		const real = fs.realpathSync.native("/tmp");
		if (real !== "/tmp") throw new Error(`Expected /tmp to canonicalize to /tmp on Linux, got ${real}.`);
		return real;
	}
	return "/tmp";
}

export function darwinUserTempDir(): string | undefined {
	if (process.platform !== "darwin") return undefined;
	try {
		const raw = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8", env: {}, timeout: 3_000 }).trim();
		if (!raw) return undefined;
		const userTemp = fs.realpathSync.native(raw);
		if (!/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(userTemp)) return undefined;
		const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
		if (uid === undefined || fs.statSync(userTemp).uid !== uid) return undefined;
		return userTemp;
	} catch {
		return undefined;
	}
}

/** Validated system temp roots for unrestricted (`full`) launches. */
export function systemTemporaryRoots(): string[] {
	const roots: string[] = [];
	try {
		roots.push(canonicalTmpRoot());
	} catch {
		// Fall through to user temp only.
	}
	const userTemp = darwinUserTempDir();
	if (userTemp && !roots.includes(userTemp)) roots.push(userTemp);
	return roots;
}

/** Picks the clang module cache dir strictly from policy writable roots (never from TMPDIR). */
export function clangModuleCachePath(writableDirectories: readonly string[], env: NodeJS.ProcessEnv): string | undefined {
	if (env.CLANG_MODULE_CACHE_PATH !== undefined) return env.CLANG_MODULE_CACHE_PATH;
	for (const tmp of writableDirectories) {
		if (!tmp) continue;
		return path.join(tmp, "pi-clang-modules");
	}
	return undefined;
}
