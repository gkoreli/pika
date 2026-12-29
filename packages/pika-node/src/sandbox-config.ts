/**
 * Node sandbox configuration + daemon preflight (RFC-013 §8).
 * `config.sandbox` in `$PIKA_NODE_HOME/config.json` (preserved raw, `enabled`
 * validated), `<agentDir>/sandbox.json` operator override, and a single-flight
 * cached real OS probe (`probeSandboxBackend`) shared by `node.diagnostics`,
 * `node.sandbox_status`, and `pika-node status`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { probeSandboxBackend, currentBackendKind } from "@pika/agent-modules/sandbox-backend";
import type { NodeSandboxDiagnostic } from "@pika/protocol/protocol";
import { redactSecrets } from "./diagnostics.ts";
import { SANDBOX_PLATFORM_SUPPORTED } from "./paths.ts";
import type { Config, NodeSandboxConfig } from "./store.ts";
export type { NodeSandboxConfig };
import type { Paths as NodePaths } from "./paths.ts";

export interface EffectiveSandboxConfig {
	enabled: boolean;
	source: "platform" | "config.json" | "sandbox.json" | "invalid";
	overrideFilePath: string;
	overrideFilePresent: boolean;
	error?: string;
}

/** Resolves node default: sandbox.json > config.json > platform default; invalid shapes fail closed. */
export function effectiveSandboxConfig(config: Config, agentDir: string): EffectiveSandboxConfig {
	const overrideFilePath = join(agentDir, "sandbox.json");
	const overrideFilePresent = existsSync(overrideFilePath);
	if (overrideFilePresent) {
		try {
			const parsed = JSON.parse(readFileSync(overrideFilePath, "utf8")) as Record<string, unknown> | null;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.enabled !== "boolean") {
				return { enabled: true, source: "invalid", overrideFilePath, overrideFilePresent, error: "Sandbox override file is invalid; launches are blocked until it is fixed or removed." };
			}
			return { enabled: parsed.enabled, source: "sandbox.json", overrideFilePath, overrideFilePresent };
		} catch {
			return { enabled: true, source: "invalid", overrideFilePath, overrideFilePresent, error: "Sandbox override file is unreadable; launches are blocked until it is fixed or removed." };
		}
	}
	const raw = (config as Config & { sandbox?: unknown }).sandbox;
	if (raw !== undefined) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return { enabled: true, source: "invalid", overrideFilePath, overrideFilePresent, error: "config.sandbox must be an object" };
		}
		const enabled = (raw as Record<string, unknown>).enabled;
		if (enabled !== undefined && typeof enabled !== "boolean") {
			return { enabled: true, source: "invalid", overrideFilePath, overrideFilePresent, error: "config.sandbox.enabled must be a boolean" };
		}
		if (typeof enabled === "boolean") {
			return { enabled, source: "config.json", overrideFilePath, overrideFilePresent };
		}
	}
	return { enabled: SANDBOX_PLATFORM_SUPPORTED, source: "platform", overrideFilePath, overrideFilePresent };
}

const OK_TTL_MS = 60_000;
const FAILED_TTL_MS = 15_000;
const PROBE_TIMEOUT_MS = 5_000;

interface CachedProbe { at: number; ok: boolean; error?: string; binaryVersion?: string }

let cached: CachedProbe | undefined;
let inFlight: Promise<CachedProbe> | undefined;

/** Drops the cached probe so the next `getSandboxDiagnostic` re-runs the real kernel probe. */
export function invalidateSandboxPreflight(): void {
	cached = undefined;
}

function readOsRelease(): Record<string, string> {
	try {
		const text = readFileSync("/etc/os-release", "utf8");
		const out: Record<string, string> = {};
		for (const line of text.split(/\r?\n/)) {
			const m = /^([A-Z_]+)=\"?([^\"\n]*)\"?$/.exec(line.trim());
			if (m) out[m[1]!] = m[2]!;
		}
		return out;
	} catch {
		return {};
	}
}

function bwrapExists(): boolean {
	try {
		const out = execFileSync("/usr/bin/bwrap", ["--version"], { encoding: "utf8", timeout: 2_000 });
		return typeof out === "string" && out.trim().length > 0;
	} catch {
		return false;
	}
}

function bwrapVersion(): string | undefined {
	try {
		const out = execFileSync("/usr/bin/bwrap", ["--version"], { encoding: "utf8", timeout: 2_000 }).trim();
		return out ? out.slice(0, 128) : undefined;
	} catch {
		return undefined;
	}
}

function linuxInstallHint(): string {
	const os = readOsRelease();
	const id = (os.ID ?? "").toLowerCase();
	const like = (os.ID_LIKE ?? "").toLowerCase();
	const managers: Array<[string, string]> = [
		["/usr/bin/apt-get", "sudo apt update && sudo apt install -y bubblewrap"],
		["/usr/bin/dnf", "sudo dnf install -y bubblewrap"],
		["/usr/bin/pacman", "sudo pacman -S --noconfirm bubblewrap"],
		["/sbin/apk", "sudo apk add bubblewrap"],
		["/usr/bin/zypper", "sudo zypper install -y bubblewrap"],
	];
	if (id === "debian" || id === "ubuntu" || like.includes("debian") || like.includes("ubuntu")) return "sudo apt update && sudo apt install -y bubblewrap";
	if (id === "fedora" || id === "rhel" || id === "centos" || id === "rocky" || like.includes("fedora")) return "sudo dnf install -y bubblewrap";
	if (id === "arch" || like.includes("arch")) return "sudo pacman -S --noconfirm bubblewrap";
	if (id === "alpine") return "sudo apk add bubblewrap";
	if (id === "opensuse" || id === "opensuse-leap" || id === "sles" || like.includes("suse")) return "sudo zypper install -y bubblewrap";
	for (const [bin, hint] of managers) {
		try { if (existsSync(bin)) return hint; } catch { /* ignore */ }
	}
	return "Install your distribution's bubblewrap package so /usr/bin/bwrap is executable (without setuid/setgid).";
}

function runProbe(): CachedProbe {
	try {
		probeSandboxBackend();
		return { at: Date.now(), ok: true, binaryVersion: process.platform === "linux" ? bwrapVersion() : undefined };
	} catch (error) {
		const message = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 512);
		return { at: Date.now(), ok: false, error: message };
	}
}

/**
 * Single-flight cached diagnostic. Never throws; `refresh: true` forces a re-probe.
 * Cache: ok 60s, failed 15s. Unsupported platforms report `unsupported` without probing.
 */
export async function getSandboxDiagnostic(paths: NodePaths, opts: { refresh?: boolean; config: Config } = { config: { version: 1 } }): Promise<NodeSandboxDiagnostic & { overrideFilePath: string; overrideFilePresent: boolean }> {
	const effective = effectiveSandboxConfig(opts.config, paths.agentDir);
	const base = {
		platformSupported: SANDBOX_PLATFORM_SUPPORTED,
		backend: currentBackendKind(),
		defaultEnabled: effective.enabled,
		defaultSource: effective.source,
		overrideFilePath: effective.overrideFilePath,
		overrideFilePresent: effective.overrideFilePresent,
	} as const;
	if (!SANDBOX_PLATFORM_SUPPORTED) {
		return { ...base, probeStatus: "unsupported" };
	}
	const now = Date.now();
	if (!opts.refresh && cached && now - cached.at < (cached.ok ? OK_TTL_MS : FAILED_TTL_MS)) {
		if (!cached.ok) {
			return { ...base, probeStatus: "failed", probeCheckedAt: cached.at, ...(cached.error ? { error: cached.error } : {}), ...(cached.binaryVersion ? { binaryVersion: cached.binaryVersion } : {}), ...(process.platform === "linux" ? { installHint: (bwrapExists() ? "Bubblewrap exists but the sandbox probe failed (unprivileged user namespaces / AppArmor may be restricted). See `pika-node status`. To opt out: `pika-node config set sandbox off`." : linuxInstallHint()) } : {}) };
		}
		return { ...base, probeStatus: "ok", probeCheckedAt: cached.at, ...(cached.binaryVersion ? { binaryVersion: cached.binaryVersion } : {}) };
	}
	inFlight ??= (async () => {
		const result = await Promise.race([
			Promise.resolve().then(runProbe),
			new Promise<CachedProbe>((resolve) => { const t = setTimeout(() => resolve({ at: Date.now(), ok: false, error: "Sandbox probe timed out." }), PROBE_TIMEOUT_MS); t.unref?.(); }),
		]);
		cached = result;
		return result;
	})().finally(() => { inFlight = undefined; });
	const result = await inFlight;
	if (!result.ok) {
		return { ...base, probeStatus: "failed", probeCheckedAt: result.at, ...(result.error ? { error: result.error } : {}), ...(result.binaryVersion ? { binaryVersion: result.binaryVersion } : {}), ...(process.platform === "linux" ? { installHint: (bwrapExists() ? "Bubblewrap exists but the sandbox probe failed (unprivileged user namespaces / AppArmor may be restricted). See `pika-node status`. To opt out: `pika-node config set sandbox off`." : linuxInstallHint()) } : {}) };
	}
	return { ...base, probeStatus: "ok", probeCheckedAt: result.at, ...(result.binaryVersion ? { binaryVersion: result.binaryVersion } : {}) };
}

