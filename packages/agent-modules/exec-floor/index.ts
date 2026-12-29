import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { createAgentHostContext, type AgentHostContext, type ChildSessionHook } from "../host-context.ts";
import { compileLaunchPolicy, type CompiledLaunchPolicy, type ExecFloor, type LaunchLayout } from "../shared/sandbox/launch-policy.ts";
import { checkProposeOnlyShellCommand } from "../shared/exec-floor-policy.ts";
import { canonicalDirectoryIdentity, sameDirectory } from "../shared/sandbox/dir-identity.ts";

/**
 * Core `kind: "agent"` execution floor (RFC-013 §7, RFC-014 §§6–7).
 * Always loaded at root AND child (even when `bash` is absent): publishes
 * `host.proposeOnly` (fail-closed auto-land guard), enforces tool middleware
 * for `read-only` (excludeTools + zero-write policy) and `propose-only`
 * (kernel read-only main checkout, verified leased-worktree slots, allocated
 * scratch parity, interactive grant exclusion, `unbash` push/merge/sudo
 * guard, sandboxed checks), and passes `full` through untouched.
 * The `unbash` guard lives in `shared/exec-floor-policy.ts` (shared/ is the
 * permitted cross-module surface), keeping headless isolation intact.
 */
export type { CompiledLaunchPolicy, ExecFloor, LaunchLayout };
export { compileLaunchPolicy };

const CHILD_HOOK_NAME = "exec-floor";

const READ_ONLY_BLOCKED_TOOLS = new Set(["write", "edit", "bash", "process_start", "process_restart", "process_stop", "agent_desktop", "agent_browser"]);

export interface ExecFloorOptions {
	/** Explicit floor override (defaults to `host.config.sandbox.execFloor`). */
	floor?: ExecFloor;
	/** Verified allocation from the daemon (`node_allocations`), when present. */
	verifiedAllocation?: {
		allocationId: string;
		kind: "agent_scratch" | "worktree";
		canonicalDest: string;
		dirIdentity: string;
		sessionTmpDir?: string;
		sessionTmpIdentity?: string;
	};
	deniedRoots?: readonly string[];
	sessionTmpDir?: string;
	extraAllowedWriteRoots?: readonly string[];
}

/** Tools excluded at registration under `read-only` (zero-write policy). */
export function execFloorExcludeTools(floor: ExecFloor | undefined): string[] {
	if (floor === "read-only") return [...READ_ONLY_BLOCKED_TOOLS];
	return [];
}

function canonical(p: string): string {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return path.resolve(p);
	}
}

function scratchDirOf(cwd: string): string {
	return path.join(canonical(cwd), ".pi", "scratch");
}

function containsPath(parent: string, candidate: string): boolean {
	if (candidate === parent) return true;
	const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
	return candidate.startsWith(prefix);
}

function resolveCanonicalPath(target: string, cwd: string): string {
	const absolute = path.isAbsolute(target) ? target : path.resolve(cwd, target);
	try {
		return fs.realpathSync.native(absolute);
	} catch {
		// Walk to deepest existing ancestor, then re-append the remainder.
		let current = absolute;
		const rest: string[] = [];
		for (;;) {
			try {
				const real = fs.realpathSync.native(current);
				return rest.length ? path.join(real, ...rest.reverse()) : real;
			} catch {
				const parent = path.dirname(current);
				if (parent === current) return absolute;
				rest.push(path.basename(current));
				current = parent;
			}
		}
	}
}

function isInside(parent: string, candidate: string): boolean {
	return containsPath(parent, candidate);
}

/** Shell guard for propose-only: delegates to the shared unbash AST checker (git push/merge, sudo/doas/su). */
export function guardProposeOnlyShell(command: string): string | undefined {
	return checkProposeOnlyShellCommand(command);
}

interface FloorContext {
	floor: ExecFloor;
	deniedRoots: readonly string[];
	sessionTmpDir?: string;
	verifiedAllocation?: ExecFloorOptions["verifiedAllocation"];
	extraAllowedWriteRoots: readonly string[];
}

function writeAllowedByFloor(ctx: FloorContext, cwd: string, target: string): boolean {
	const canonicalTarget = canonical(target);
	const canonicalCwd = canonical(cwd);
	if (isInside(scratchDirOf(canonicalCwd), canonicalTarget)) return true;
	if (ctx.sessionTmpDir && isInside(canonical(ctx.sessionTmpDir), canonicalTarget)) return true;
	const alloc = ctx.verifiedAllocation as { canonicalDest?: string; dirIdentity?: string } | undefined;
	if (alloc?.canonicalDest && alloc.dirIdentity) {
		const current = canonicalDirectoryIdentity(canonical(alloc.canonicalDest));
		if (current && sameDirectory(alloc.dirIdentity, current) && isInside(canonical(alloc.canonicalDest), canonicalTarget)) return true;
	}
	for (const root of ctx.extraAllowedWriteRoots) {
		if (isInside(canonical(root), canonicalTarget)) return true;
	}
	return false;
}

function evaluateToolCall(floorCtx: FloorContext, toolName: string, input: unknown, cwd: string): ToolCallEventResult | undefined {
	if (floorCtx.floor === "full") return undefined;
	const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;

	if (floorCtx.floor === "read-only") {
		if (READ_ONLY_BLOCKED_TOOLS.has(toolName)) {
			return { block: true, reason: `Blocked by the read-only execution floor: tool "${toolName}" cannot write. Report findings instead of editing.` };
		}
		return undefined;
	}

	// propose-only
	if (toolName === "write" || toolName === "edit") {
		const raw = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
		if (!raw) return { block: true, reason: `Blocked by propose-only: ${toolName} requires a target inside an isolated worktree, allocated scratch, or .pi/scratch/.` };
		const target = resolveCanonicalPath(raw, cwd);
		if (!writeAllowedByFloor(floorCtx, cwd, target)) {
			return {
				block: true,
				reason: `Blocked by propose-only: direct ${toolName} to ${target} is outside isolated worktrees, allocated scratch, and .pi/scratch/.`,
			};
		}
		return undefined;
	}
	if (toolName === "bash" || toolName === "process_start" || toolName === "process_restart") {
		const command = typeof args.command === "string" ? args.command : undefined;
		if (command) {
			const reason = guardProposeOnlyShell(command);
			if (reason) return { block: true, reason: `Blocked by propose-only: ${reason}` };
		}
		return undefined;
	}
	return undefined;
}

/** Compiles the launch policy for a `check` operation under the current floor. */
export function compileCheckLaunchPolicy(floorCtx: { floor: ExecFloor; cwd: string; deniedRoots: readonly string[]; sessionTmpDir?: string; verifiedAllocation?: ExecFloorOptions["verifiedAllocation"] }): CompiledLaunchPolicy {
	const cwd = canonical(floorCtx.cwd);
	const tempRoots = floorCtx.floor === "propose-only" ? (floorCtx.sessionTmpDir ? [floorCtx.sessionTmpDir] : []) : floorCtx.floor === "full" ? [] : [];
	const alloc = floorCtx.verifiedAllocation as { canonicalDest?: string; dirIdentity?: string; allocationId?: string; kind?: string } | undefined;
	if (alloc?.canonicalDest && alloc.dirIdentity && alloc.allocationId) {
		return compileLaunchPolicy(
			{
				kind: "allocated_scratch",
				execFloor: floorCtx.floor,
				allocationId: alloc.allocationId,
				canonicalDest: alloc.canonicalDest,
				dirIdentity: alloc.dirIdentity,
				tempRoots,
			},
			floorCtx.deniedRoots,
		);
	}
	return compileLaunchPolicy(
		{
			kind: "ordinary_checkout",
			execFloor: floorCtx.floor,
			cwd,
			ownedScratchDirs: [],
			approvedGrants: [],
			tempRoots: floorCtx.floor === "full" ? [] : tempRoots,
		},
		floorCtx.deniedRoots,
	);
}

export function createModule(host: AgentHostContext = createAgentHostContext(), options: ExecFloorOptions = {}): ExtensionFactory {
	const config = host.config.sandbox;
	const floor: ExecFloor = options.floor ?? config?.execFloor ?? "full";
	const floorCtx: FloorContext = {
		floor,
		deniedRoots: options.deniedRoots ?? config?.deniedRoots ?? [],
		sessionTmpDir: options.sessionTmpDir ?? (config?.verifiedAllocation?.sessionTmpDir as string | undefined),
		verifiedAllocation: options.verifiedAllocation ?? config?.verifiedAllocation,
		extraAllowedWriteRoots: options.extraAllowedWriteRoots ?? [],
	};

	return function execFloorExtension(pi: ExtensionAPI): void {
		let activeSessionId: string | undefined;
		let published = false;

		const publish = (ctx: ExtensionContext) => {
			const sessionId = ctx.sessionManager?.getSessionId?.() ?? "exec-floor";
			activeSessionId = sessionId;
			if (floor === "propose-only") {
				host.proposeOnly.set({
					id: `exec-floor:${sessionId}`,
					text: "execFloor propose-only policy",
					since: new Date().toISOString(),
					checkCommand: (command) => guardProposeOnlyShell(command),
				});
				published = true;
			}
		};
		const unpublish = () => {
			if (!published || !activeSessionId) return;
			host.proposeOnly.clear(`exec-floor:${activeSessionId}`);
			published = false;
		};

		// Child hook: installed at child even when "bash" is absent from the role.
		const childHook: ChildSessionHook = {
			name: CHILD_HOOK_NAME,
			extensionFactory: (childPi: ExtensionAPI) => {
				childPi.on("session_start", (_event, childCtx) => {
					if (floor === "propose-only") {
						const sid = childCtx.sessionManager?.getSessionId?.() ?? "exec-floor-child";
						host.proposeOnly.set({
							id: `exec-floor:${sid}`,
							text: "execFloor propose-only policy (child)",
							since: new Date().toISOString(),
							checkCommand: (command) => guardProposeOnlyShell(command),
						});
					}
				});
				childPi.on("tool_call", (event, childCtx) => evaluateToolCall(floorCtx, event.toolName, event.input, childCtx.cwd));
			},
		};

		pi.on("session_start", (_event, ctx) => {
			publish(ctx);
			host.childSessionHooks.sync(CHILD_HOOK_NAME, childHook, true);
		});
		pi.on("session_shutdown", () => {
			unpublish();
			host.childSessionHooks.sync(CHILD_HOOK_NAME, childHook, false);
		});
		pi.on("tool_call", (event, ctx) => evaluateToolCall(floorCtx, event.toolName, event.input, ctx.cwd));
	};
}

export default function execFloor(pi: ExtensionAPI): void {
	createModule()(pi);
}
