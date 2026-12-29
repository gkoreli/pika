import * as fs from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { AgentHostContext, SandboxHostStatus } from "../host-context.ts";
import {
	SANDBOX_ENTRY,
	SANDBOX_EVENT,
	SANDBOX_PARENT_REFRESH_EVENT,
	type SandboxAuthority,
	type SandboxOperation,
	type SandboxPermit,
	type SandboxRequest,
	type SandboxSwitchSource,
} from "../sandbox-contract.ts";
import { resolveCanonicalPath, scratchDir } from "./policy.ts";
import { readSandboxGrants, writeSandboxGrants, buildSandboxGrant, type SandboxGrant } from "./sandbox-grants.ts";
import { compileBaseSandboxPolicy } from "./sandbox-policy.ts";
import { resolveSandboxSwitch } from "./sandbox-config.ts";
import { canonicalDirectoryIdentity, commitScratchLaunch, scratchOwnerHash } from "./holds.ts";
import { withRegistryLock, readRegistry } from "./registry.ts";
import { processStartSync } from "../shared/process-start.ts";

/**
 * Per-session sandbox authority (RFC-013 §4, §6). Installed via
 * `host.childSessionHooks` so child sessions inherit the parent switch and
 * grants through the session-link chain; a missing/stale/cyclic parent link
 * fails closed. Answers `SANDBOX_EVENT` requests strictly for its exact
 * session object (`request.session === session`).
 */
export interface SandboxSessionState {
	enabled: boolean;
	source: SandboxSwitchSource;
	blocked?: boolean;
	reason?: string;
	owner: string;
	sessionGrants: SandboxGrant[];
	committedPendingOverride?: boolean;
}

export interface SandboxSessionHandle {
	authority(): SandboxAuthority;
	status(): SandboxHostStatus;
	setEnabled(enabled: boolean, source?: SandboxSwitchSource): Promise<void>;
	allowPath(input: { path: string; scope: "project" | "session"; kind?: "file" | "directory"; createIfMissing?: boolean }): Promise<{ path: string; kind: "file" | "directory" }>;
	denyPath(rawPath: string): Promise<{ removed: boolean }>;
	listGrants(): Promise<{ projectGrants: SandboxGrant[]; sessionGrants: SandboxGrant[]; legacyPaths: string[] }>;
	ownedScratchNames(): Promise<string[]>;
}

interface SandboxSessionDeps {
	host: AgentHostContext;
	cwd: string;
	pi: ExtensionAPI;
	sessionObject: object;
	sessionId: string;
	agentDir?: string;
	/** Fired once the session switch is committed from a pending hibernated override. */
	onPendingCommitted?: () => void;
	/** Latest persisted JSONL switch, read at session_start. */
	persistedSwitch?: { enabled: boolean; source: SandboxSwitchSource } | "corrupt";
	/** Called when the switch errored (blocked): authority still required(). */
	onBlocked?: (reason: string) => void;
	/** Appends the JSONL entry through Pi (may throw). */
	appendEntry?: (enabled: boolean) => void;
}

export function computeSessionOwner(input: {
	sessionKey: string;
	sessionHeaderKey?: string;
	canonicalRoot: string;
	parentOwner?: string;
}): string {
	let devIno: readonly [string, string] = ["0", "0"];
	try {
		const entry = fs.lstatSync(input.canonicalRoot, { bigint: true });
		devIno = [String(entry.dev), String(entry.ino)];
	} catch {
		// Unknown root identity still hashes deterministically.
	}
	return scratchOwnerHash({ sessionKey: input.sessionKey, sessionHeaderKey: input.sessionHeaderKey, canonicalRoot: input.canonicalRoot, devIno, parentOwner: input.parentOwner });
}

export function createSandboxSession(deps: SandboxSessionDeps): SandboxSessionHandle {
	const { host, cwd } = deps;
	const canonicalCwd = resolveCanonicalPath(cwd);
	const config = host.config.sandbox;
	const resolution = resolveSandboxSwitch({
		config,
		agentDir: deps.agentDir ?? host.config.agentDir,
		sessionEnabled: deps.persistedSwitch && deps.persistedSwitch !== "corrupt" ? deps.persistedSwitch.enabled : undefined,
		sessionSource: deps.persistedSwitch && deps.persistedSwitch !== "corrupt" ? deps.persistedSwitch.source : undefined,
	});
	const blocked = deps.persistedSwitch === "corrupt" || resolution.blocked === true;
	const state: SandboxSessionState = {
		enabled: blocked ? true : resolution.enabled,
		source: resolution.source,
		...(blocked ? { blocked: true, reason: resolution.reason ?? "Sandbox switch is unreadable; launches are blocked until the session is reset." } : {}),
		owner: "",
		sessionGrants: [],
		...(resolution.committedPendingOverride ? { committedPendingOverride: true } : {}),
	};
	if (resolution.committedPendingOverride && deps.appendEntry) {
		try {
			deps.appendEntry(state.enabled);
		} catch {
			state.enabled = true;
			state.blocked = true;
			state.reason = "Sandbox switch could not be persisted; launches are blocked.";
		}
		state.committedPendingOverride = state.blocked !== true;
		if (state.committedPendingOverride) deps.onPendingCommitted?.();
	}
	// execFloor locks protection ON regardless of toggle attempts.
	const locked = config?.execFloor === "read-only" || config?.execFloor === "propose-only";

	const ownerFor = (): string => {
		if (state.owner) return state.owner;
		state.owner = computeSessionOwner({ sessionKey: deps.sessionId, canonicalRoot: scratchDir(canonicalCwd) });
		return state.owner;
	};

	const ownedScratchNames = async (): Promise<string[]> => {
		const entries = await readRegistry(canonicalCwd);
		return entries.filter((entry) => entry.sessionId === deps.sessionId && !entry.releasedAt && !entry.pinned).map((entry) => entry.name);
	};

	const authority: SandboxAuthority = {
		owner: ownerFor(),
		required: () => state.enabled || state.blocked === true,
		authorize: async (operation: SandboxOperation): Promise<SandboxPermit> => {
			if (state.blocked) throw new Error(state.reason ?? "Sandbox is blocked for this session.");
			if (!state.enabled) throw new Error("Sandbox is off for this session.");
			const owned = await ownedScratchNames();
			const projectGrants = config?.execFloor && config.execFloor !== "full" ? [] : readSandboxGrants(canonicalCwd);
			const policy = compileBaseSandboxPolicy({
				cwd: canonicalCwd,
				ownedScratchDirs: owned,
				grants: [...projectGrants, ...state.sessionGrants],
				deniedRoots: config?.deniedRoots,
				execFloor: config?.execFloor,
				tempRoots: config?.execFloor === "propose-only" && config.verifiedAllocation?.sessionTmpDir ? [config.verifiedAllocation.sessionTmpDir] : undefined,
			});
			// Allocate scratch for verified allocations under execFloor.
			if (config?.verifiedAllocation?.kind === "agent_scratch" && config.execFloor === "propose-only") {
				policy.writableDirectories = [...new Set([...policy.writableDirectories, config.verifiedAllocation.canonicalDest])];
			}
			return {
				policy,
				commit: async <T>(spawnFn: (hold?: { started(pid: number): Promise<void> | void; finish(outcome: "not-started" | "gone" | "unknown"): Promise<void> | void }) => T): Promise<T> => {
					// Scratch launches inside an owned scratch dir take a durable hold
					// under the registry lock before spawn; other launches commit directly.
					const scratch = scratchDir(canonicalCwd);
					const rel = path.relative(scratch, path.resolve(canonicalCwd, operation.cwd));
					const firstSegment = rel.split(path.sep)[0];
					const writableHit = policy.writableDirectories.find((dir) => dir === path.join(scratch, firstSegment ?? ""));
					if (firstSegment && !firstSegment.startsWith(".") && writableHit) {
						return commitScratchLaunch(
							{ cwd: canonicalCwd, name: firstSegment, owner: authority.owner },
							(hold) => spawnFn(hold),
						);
					}
					return withRegistryLock(canonicalCwd, () => spawnFn(undefined));
				},
			};
		},
	};

	const handle: SandboxSessionHandle = {
		authority: () => authority,
		status: (): SandboxHostStatus => ({
			enabled: state.enabled,
			source: state.source,
			backend: process.platform === "darwin" ? "seatbelt" : process.platform === "linux" ? "bubblewrap" : "unsupported",
			...(locked && config?.execFloor ? { lockedByExecFloor: config.execFloor as "read-only" | "propose-only" } : {}),
			...(state.blocked ? { blocked: true, reason: state.reason } : {}),
			...(state.committedPendingOverride ? { committedPendingOverride: true } : {}),
		}),
		setEnabled: async (enabled, source = "user") => {
			if (locked) throw new Error("Sandbox is locked ON by the execution floor for this session.");
			if (deps.appendEntry) {
				try {
					deps.appendEntry(enabled);
				} catch {
					state.enabled = true;
					state.blocked = true;
					state.reason = "Sandbox switch could not be persisted; launches are blocked.";
					throw new Error(state.reason);
				}
			}
			state.enabled = enabled;
			state.source = source;
			state.blocked = false;
			state.reason = undefined;
		},
		allowPath: async (input) => {
			const grant = buildSandboxGrant({
				cwd: canonicalCwd,
				path: input.path,
				kind: input.kind,
				createIfMissing: input.createIfMissing,
				deniedRoots: config?.deniedRoots,
				scope: input.scope,
				projectGrants: readSandboxGrants(canonicalCwd),
				sessionGrants: state.sessionGrants,
				expandedPolicy: (grants) =>
					compileBaseSandboxPolicy({ cwd: canonicalCwd, ownedScratchDirs: [], grants: [...grants], deniedRoots: config?.deniedRoots, execFloor: config?.execFloor }),
			});
			if (input.scope === "project") {
				await withRegistryLock(canonicalCwd, () => {
					const existing = readSandboxGrants(canonicalCwd).filter((g) => g.path !== grant.path);
					writeSandboxGrants(canonicalCwd, [...existing, grant]);
				});
			} else {
				state.sessionGrants = [...state.sessionGrants.filter((g) => g.path !== grant.path), grant];
			}
			return { path: grant.path, kind: grant.kind };
		},
		denyPath: async (rawPath) => {
			const canonical = resolveCanonicalPath(rawPath, canonicalCwd);
			const before = state.sessionGrants.length;
			state.sessionGrants = state.sessionGrants.filter((g) => g.path !== canonical);
			let removed = state.sessionGrants.length !== before;
			await withRegistryLock(canonicalCwd, () => {
				const existing = readSandboxGrants(canonicalCwd);
				const next = existing.filter((g) => g.path !== canonical);
				if (next.length !== existing.length) {
					writeSandboxGrants(canonicalCwd, next);
					removed = true;
				}
			});
			return { removed };
		},
		listGrants: async () => ({
			projectGrants: readSandboxGrants(canonicalCwd),
			sessionGrants: [...state.sessionGrants],
			legacyPaths: [],
		}),
		ownedScratchNames,
	};

	// Event pairing: only our exact session object is answered.
	const onRequest = (request: SandboxRequest) => {
		if (request.session !== deps.sessionObject) return;
		if (request.target === "workspace") request.reply(authority);
	};
	deps.pi.events.on(SANDBOX_EVENT, (data: unknown) => onRequest(data as SandboxRequest));
	deps.pi.events.on(SANDBOX_PARENT_REFRESH_EVENT, (request: unknown) => {
		if (request === deps.sessionObject) {
			// Parent link refresh: owner recomputed from the refreshed chain.
			state.owner = "";
			authority.owner = ownerFor();
		}
	});
	if (state.blocked && deps.onBlocked) deps.onBlocked(state.reason ?? "Sandbox blocked.");
	void createHash;
	void canonicalDirectoryIdentity;
	void processStartSync;
	return handle;
}

/** Reads the latest persisted switch from session entries (objects with customType SANDBOX_ENTRY). */
export function readPersistedSandboxSwitch(entries: readonly { type?: string; customType?: string; data?: unknown }[]): { enabled: boolean; source: SandboxSwitchSource } | "corrupt" | undefined {
	let latest: { enabled: boolean; source: SandboxSwitchSource } | undefined;
	let corrupt = false;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== SANDBOX_ENTRY) continue;
		const data = entry.data as { enabled?: unknown; source?: unknown } | undefined;
		if (!data || typeof data.enabled !== "boolean") {
			corrupt = true;
			continue;
		}
		latest = { enabled: data.enabled, source: (typeof data.source === "string" ? data.source : "user") as SandboxSwitchSource };
	}
	if (corrupt && latest === undefined) return "corrupt";
	return latest;
}

export function sandboxSessionExtensionFactory(host: AgentHostContext): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		pi.on("session_start", (_event, ctx) => {
			const sessionId = ctx.sessionManager?.getSessionId?.() ?? "__default__";
			const persisted = readPersistedSandboxSwitch(ctx.sessionManager?.getEntries?.() ?? []);
			const handle = createSandboxSession({
				host,
				cwd: ctx.cwd,
				pi,
				sessionObject: ctx.sessionManager ?? ctx,
				sessionId,
				agentDir: host.config.agentDir,
				persistedSwitch: persisted,
				appendEntry: (enabled) => {
					pi.appendEntry(SANDBOX_ENTRY, { enabled, source: "user", platform: process.platform });
				},
			});
			// Hidden mode-change notice (prompt-cache safe: custom message, not a section).
			const status = handle.status();
			if (status.committedPendingOverride || ctx.sessionManager?.getEntries?.().some((e) => (e as { customType?: string }).customType === SANDBOX_ENTRY)) {
				pi.sendMessage(
					{
						customType: SANDBOX_ENTRY,
						content: `Command sandbox is ${status.enabled ? "on" : "off"} (${status.backend}).`,
						display: false,
					},
					{ triggerTurn: false },
				);
			}
		});
	};
}
