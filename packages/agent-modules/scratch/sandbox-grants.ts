import * as fs from "node:fs";
import * as path from "node:path";
import { MAX_SANDBOX_POLICY_PATHS, countSandboxPolicyPaths, type SandboxPolicy } from "../sandbox-contract.ts";
import { containsPath, resolveCanonicalPath, scratchDir, writeJsonAtomicSync } from "./policy.ts";
import { canonicalDirectoryIdentity, sameDirectory } from "./holds.ts";

/**
 * Typed external-path grants persisted in the additive `sandbox-grants.json`
 * sidecar (RFC-013 §6.3). `policy.json` keeps its `v0.10.0` schema untouched;
 * on downgrade `v0.10.0` only touches `policy.json`/`.registry.json`, leaving
 * this sidecar intact. Admission enforces ancestor/descendant denial against
 * `deniedRoots` and the eager 256-path expanded-policy cap.
 */
export interface SandboxGrant {
	path: string;
	kind: "file" | "directory";
	identity: string;
}

export interface SandboxGrantsFile {
	version: 1;
	grants: SandboxGrant[];
}

export const sandboxGrantsFilePath = (cwd: string): string => path.join(scratchDir(cwd), "sandbox-grants.json");

export const MAX_PROJECT_GRANTS = 64;
export const MAX_SESSION_GRANTS = 64;

export function readSandboxGrants(cwd: string): SandboxGrant[] {
	try {
		const parsed = JSON.parse(fs.readFileSync(sandboxGrantsFilePath(cwd), "utf8")) as { grants?: unknown } | null;
		if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.grants)) return [];
		const grants: SandboxGrant[] = [];
		for (const item of parsed.grants) {
			if (!item || typeof item !== "object") continue;
			const grant = item as Record<string, unknown>;
			if (typeof grant.path !== "string" || typeof grant.identity !== "string") continue;
			if (grant.kind !== "file" && grant.kind !== "directory") continue;
			grants.push({ path: grant.path, kind: grant.kind, identity: grant.identity });
		}
		return grants;
	} catch {
		return [];
	}
}

export function writeSandboxGrants(cwd: string, grants: readonly SandboxGrant[]): void {
	const file: SandboxGrantsFile = { version: 1, grants: [...grants] };
	writeJsonAtomicSync(sandboxGrantsFilePath(cwd), file);
}

/** Identity binding for a grant candidate. Directory grants bind to the directory; file grants to the parent. */
export function grantIdentityFor(candidate: string, createIfMissing = false): { kind: "file" | "directory"; identity: string } {
	const canonical = resolveCanonicalPath(candidate);
	let entry: fs.Stats | fs.BigIntStats;
	try {
		entry = fs.lstatSync(canonical, { bigint: true });
	} catch {
		if (!createIfMissing) throw new Error(`Path does not exist: ${canonical}`);
		const parent = path.dirname(canonical);
		const parentIdentity = canonicalDirectoryIdentity(parent);
		if (!parentIdentity) throw new Error(`Parent directory is not canonical: ${parent}`);
		return { kind: "file", identity: parentIdentity };
	}
	if (entry.isDirectory()) {
		const identity = canonicalDirectoryIdentity(canonical);
		if (!identity) throw new Error(`Not a canonical directory: ${canonical}`);
		return { kind: "directory", identity };
	}
	if (entry.isFile()) {
		if (Number(entry.nlink) !== 1) throw new Error(`File grant requires a single-link regular file: ${canonical}`);
		if (fs.realpathSync.native(canonical) !== canonical) throw new Error(`File grant is not canonical: ${canonical}`);
		const parentIdentity = canonicalDirectoryIdentity(path.dirname(canonical));
		if (!parentIdentity) throw new Error(`Parent directory is not canonical: ${path.dirname(canonical)}`);
		return { kind: "file", identity: parentIdentity };
	}
	throw new Error(`Unsupported grant target type: ${canonical}`);
}

export function isProtectedSandboxPath(candidate: string, cwd: string): boolean {
	const canonical = resolveCanonicalPath(candidate, cwd);
	const scratch = scratchDir(cwd);
	// Guard state itself is never grantable.
	return (
		canonical === scratch ||
		containsPath(scratch, canonical) ||
		canonical.endsWith(path.join(".pi", "scratch", "policy.json")) ||
		canonical.endsWith(path.join(".pi", "scratch", "sandbox-grants.json"))
	);
}

function isDeniedRootAncestorOrDescendant(candidate: string, deniedRoots: readonly string[], permittedRoots: readonly string[]): boolean {
	for (const denied of deniedRoots) {
		if (permittedRoots.includes(denied)) continue;
		if (containsPath(denied, candidate) || containsPath(candidate, denied)) return true;
	}
	return false;
}

export interface SaveGrantInput {
	cwd: string;
	path: string;
	kind?: "file" | "directory";
	createIfMissing?: boolean;
	deniedRoots?: readonly string[];
	/** Roots explicitly permitted beneath a denied root (e.g. `<nodeHome>/uploads`). */
	permittedRoots?: readonly string[];
	existingGrants?: readonly SandboxGrant[];
	/** Simulates the expanded policy (layout) and counts paths; throws code "limit" when over cap. */
	expandedPolicy?: (grants: readonly SandboxGrant[]) => SandboxPolicy;
	projectGrants?: readonly SandboxGrant[];
	sessionGrants?: readonly SandboxGrant[];
	scope?: "project" | "session";
}

/**
 * Validates and builds a grant, enforcing protected-path refusal, deniedRoots
 * ancestor/descendant refusal, per-scope caps (64), and the eager 256-path cap.
 */
export function buildSandboxGrant(input: SaveGrantInput): SandboxGrant {
	const canonical = resolveCanonicalPath(input.path, input.cwd);
	if (isProtectedSandboxPath(canonical, input.cwd)) {
		throw new Error(`Refusing to approve a path inside the scratch guard state: ${canonical}`);
	}
	const denied = input.deniedRoots ?? [];
	const permitted = input.permittedRoots ?? [];
	if (isDeniedRootAncestorOrDescendant(canonical, denied, permitted)) {
		const error = new Error(`Refusing to approve a path that is or contains a protected root: ${canonical}`) as Error & { code?: string };
		error.code = "forbidden";
		throw error;
	}
	const identityInfo = grantIdentityFor(canonical, input.createIfMissing ?? false);
	if (input.kind !== undefined && input.kind !== identityInfo.kind) {
		throw new Error(`Grant kind mismatch for ${canonical}: expected ${identityInfo.kind}, got ${input.kind}.`);
	}
	const grant: SandboxGrant = { path: canonical, kind: identityInfo.kind, identity: identityInfo.identity };

	const projectGrants = input.projectGrants ?? input.existingGrants ?? [];
	const sessionGrants = input.sessionGrants ?? [];
	const scope = input.scope ?? "project";
	if (scope === "project" && projectGrants.length >= MAX_PROJECT_GRANTS) {
		const error = new Error(`Project sandbox grants are capped at ${MAX_PROJECT_GRANTS}.`) as Error & { code?: string };
		error.code = "limit";
		throw error;
	}
	if (scope === "session" && sessionGrants.length >= MAX_SESSION_GRANTS) {
		const error = new Error(`Session sandbox grants are capped at ${MAX_SESSION_GRANTS}.`) as Error & { code?: string };
		error.code = "limit";
		throw error;
	}

	if (input.expandedPolicy) {
		const simulated = input.expandedPolicy([...projectGrants, grant]);
		if (countSandboxPolicyPaths(simulated) > MAX_SANDBOX_POLICY_PATHS) {
			const error = new Error(
				`Approval would exceed the ${MAX_SANDBOX_POLICY_PATHS}-path sandbox policy budget; revoke an existing grant or approve a shallower path.`,
			) as Error & { code?: string };
			error.code = "limit";
			throw error;
		}
	}
	return grant;
}

/** Verifies a stored grant still matches the live filesystem identity. */
export function grantStillValid(grant: SandboxGrant): boolean {
	try {
		if (grant.kind === "directory") {
			const current = canonicalDirectoryIdentity(grant.path);
			return current !== undefined && sameDirectory(grant.identity, current);
		}
		const parentIdentity = canonicalDirectoryIdentity(path.dirname(grant.path));
		if (!parentIdentity || !sameDirectory(grant.identity, parentIdentity)) return false;
		const entry = fs.lstatSync(grant.path, { bigint: true });
		if (!entry.isFile() || Number(entry.nlink) !== 1) return false;
		return fs.realpathSync.native(grant.path) === grant.path;
	} catch {
		return false;
	}
}

export function filterValidGrants(grants: readonly SandboxGrant[]): SandboxGrant[] {
	return grants.filter((grant) => grantStillValid(grant));
}
