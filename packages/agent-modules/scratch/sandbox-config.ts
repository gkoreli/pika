import * as fs from "node:fs";
import type { RuntimeHostSandboxConfig } from "../host-context.ts";
import type { SandboxSwitchSource } from "../sandbox-contract.ts";

/**
 * Sandbox switch resolution (RFC-013 §6.1 precedence ladder):
 * 1. execFloor structural floor (read-only/propose-only always ON, locked)
 * 2. persisted per-session switch (JSONL `pika.sandbox`, latest entry wins)
 * 3. pending hibernated override (committed to JSONL on wake)
 * 4. `<agentDir>/sandbox.json` operator override (invalid -> fail closed)
 * 5. node config default (`host.config.sandbox.nodeDefaultEnabled`)
 * 6. platform default (off until the Step 5 release flip; darwin/linux supported)
 */
export interface SandboxSwitchResolution {
	enabled: boolean;
	source: SandboxSwitchSource;
	lockedByExecFloor?: "read-only" | "propose-only";
	blocked?: boolean;
	reason?: string;
	/** True when a pending hibernated override was committed during resolution. */
	committedPendingOverride?: boolean;
}

export interface SandboxJsonFile {
	enabled?: unknown;
}

export function sandboxJsonPath(agentDir: string): string {
	return `${agentDir}/sandbox.json`;
}

/** Reads `<agentDir>/sandbox.json` without ever echoing malformed contents. */
export function readSandboxJson(agentDir: string | undefined): { present: boolean; enabled?: boolean; invalid?: boolean } {
	if (!agentDir) return { present: false };
	const file = sandboxJsonPath(agentDir);
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		return { present: false };
	}
	try {
		const parsed = JSON.parse(raw) as SandboxJsonFile | null;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.enabled !== "boolean") {
			return { present: true, invalid: true };
		}
		return { present: true, enabled: parsed.enabled };
	} catch {
		return { present: true, invalid: true };
	}
}

export interface ResolveSandboxSwitchInput {
	config?: RuntimeHostSandboxConfig;
	agentDir?: string;
	/** Latest persisted per-session switch from JSONL (`undefined` = none saved). */
	sessionEnabled?: boolean;
	/** Latest persisted source (defaults to "user" when a switch exists). */
	sessionSource?: SandboxSwitchSource;
	platform?: string;
	/** Platform default applied at the bottom of the ladder (Step 5 flips this on). */
	platformDefault?: boolean;
}

export function resolveSandboxSwitch(input: ResolveSandboxSwitchInput): SandboxSwitchResolution {
	const { config } = input;
	const platform = input.platform ?? process.platform;
	const execFloor = config?.execFloor;
	if (execFloor === "read-only" || execFloor === "propose-only") {
		return { enabled: true, source: "exec_floor", lockedByExecFloor: execFloor };
	}
	if (config?.configError) {
		return { enabled: true, source: "config", blocked: true, reason: "Node sandbox configuration is invalid; launches are blocked until it is fixed." };
	}
	if (input.sessionEnabled !== undefined) {
		return { enabled: input.sessionEnabled, source: input.sessionSource ?? "user" };
	}
	if (config?.pendingSessionOverride !== undefined) {
		// Caller commits this to JSONL once and clears the pending flag in SQLite.
		return { enabled: config.pendingSessionOverride, source: "user", committedPendingOverride: true };
	}
	const sandboxJson = readSandboxJson(input.agentDir);
	if (sandboxJson.present) {
		if (sandboxJson.invalid) {
			return { enabled: true, source: "sandbox_json", blocked: true, reason: "The sandbox override file is invalid; launches are blocked until it is fixed or removed." };
		}
		return { enabled: sandboxJson.enabled === true, source: "sandbox_json" };
	}
	if (config?.nodeDefaultEnabled !== undefined) {
		return { enabled: config.nodeDefaultEnabled, source: "config" };
	}
	const supported = platform === "darwin" || platform === "linux";
	return { enabled: supported ? (input.platformDefault ?? false) : false, source: "default" };
}

/** Denied roots always inserted into readOnly+fixed on every launch. */
export function defaultDeniedRoots(config?: RuntimeHostSandboxConfig): string[] {
	return config?.deniedRoots ? [...config.deniedRoots] : [];
}
