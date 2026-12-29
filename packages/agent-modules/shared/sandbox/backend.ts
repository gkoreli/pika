import type { SandboxBackendKind, SandboxPolicy, ShellLaunch } from "../../sandbox-contract.ts";
import { linuxBinaryOk, probeBwrap, wrapWithBwrap } from "./linux.ts";
import { macosBinaryOk, probeSeatbelt, wrapWithSeatbelt } from "./macos.ts";
import { systemTemporaryRoots } from "./temp-roots.ts";

export { linuxBinaryOk, macosBinaryOk, probeBwrap, probeSeatbelt, systemTemporaryRoots, wrapWithBwrap, wrapWithSeatbelt };
export { buildBwrapArgs, bwrapProbeScript, planLinuxMaterialization, type LinuxMaterializationKind, type LinuxMaterializationPlan, type LinuxMountPlan } from "./linux.ts";
export { buildSeatbeltProfile, seatbeltProbeScript } from "./macos.ts";
export { canonicalTmpRoot, clangModuleCachePath, darwinUserTempDir } from "./temp-roots.ts";

/** Platform backend kind for this process (informational; never trusted for authorization). */
export function currentBackendKind(): SandboxBackendKind {
	if (process.platform === "darwin") return "seatbelt";
	if (process.platform === "linux") return "bubblewrap";
	return "unsupported";
}

export function backendSupported(): boolean {
	return currentBackendKind() !== "unsupported";
}

/** Real kernel probe for the current platform. Throws when protection is unavailable. */
export function probeSandboxBackend(): void {
	if (process.platform === "darwin") {
		probeSeatbelt();
		return;
	}
	if (process.platform === "linux") {
		probeBwrap();
		return;
	}
	throw new Error(`No OS sandbox backend on platform ${process.platform}.`);
}

/**
 * Wraps `launch` in the platform backend. The returned `revalidate` (Linux)
 * must run synchronously inside `commit()` immediately before `spawn()`.
 * Every failure throws fail-closed; there is no unsandboxed fallback.
 */
export function wrapSandboxLaunch(
	policy: SandboxPolicy,
	launch: ShellLaunch,
): ShellLaunch & { revalidate?: () => void } {
	if (process.platform === "darwin") {
		if (!macosBinaryOk()) throw new Error("Seatbelt binary is unavailable; sandbox launch blocked.");
		return wrapWithSeatbelt(policy, launch);
	}
	if (process.platform === "linux") {
		if (!linuxBinaryOk()) throw new Error("Bubblewrap binary is unavailable; sandbox launch blocked.");
		return wrapWithBwrap(policy, launch);
	}
	throw new Error(`No OS sandbox backend on platform ${process.platform}; sandbox launch blocked.`);
}
