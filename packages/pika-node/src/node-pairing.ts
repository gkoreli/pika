/**
 * Local pairing generation tracking & safe account-switch reset (RFC-015 §6.2).
 * Kept free of daemon/agent imports so `@pika/node/setup` (`join.ts`) stays zero-native-dependency.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openNodeDb } from "./node-db.ts";
import type { Paths } from "./paths.ts";
import { loadConfig, saveConfig, type Config } from "./store.ts";

export function currentPairingGen(config: Config): number {
	return typeof config.pairingGen === "number" && Number.isSafeInteger(config.pairingGen) && config.pairingGen >= 1
		? config.pairingGen
		: 1;
}

/** Allocates a durable inactive `pairingGen + 1` and clears `tenantId` before publishing a new server config. */
export function allocateInactivePairing(config: Config): number {
	const next = config.pairingGen === undefined ? 1 : currentPairingGen(config) + 1;
	config.pairingGen = next;
	delete config.tenantId;
	return next;
}

/**
 * Account/server switch preparation: allocates durable inactive `pairingGen + 1`, clears `tenantId`,
 * wipes cached tenant provider credentials/catalog, and invalidates prior-pairing rows while keeping
 * `cloud_agent_ops` dedup rows until each `expires_at`.
 */
export function beginAccountSwitch(paths: Paths, config: Config): number {
	const nextGen = allocateInactivePairing(config);
	try {
		rmSync(paths.agentAuth, { force: true });
	} catch {
		// Best effort.
	}
	try {
		rmSync(join(paths.agentDir, "models.json"), { force: true });
	} catch {
		// Best effort.
	}
	if (existsSync(paths.db)) {
		const db = openNodeDb(paths.db);
		try {
			db.prepare("DELETE FROM agent_controllers WHERE pairing_gen < ?").run(nextGen);
			db.prepare("DELETE FROM node_bot_min_epoch WHERE pairing_gen < ?").run(nextGen);
			db.prepare("DELETE FROM source_transitions WHERE pairing_gen < ?").run(nextGen);
			db.prepare(
				"UPDATE cloud_agent_ops SET status = 'settled', response_json = ? WHERE status = 'queued' AND pairing_gen < ?",
			).run(JSON.stringify({ outcome: "quarantined" }), nextGen);
		} finally {
			db.close();
		}
	}
	return nextGen;
}

/**
 * Same-account credential rotation check (Astra 6.3 P1-6): a credential-only change on the
 * same server URL is a rotation, not an account switch — hot-refresh without wiping state.
 * A URL change (or a tenant change, verified against the daemon's welcome-confirmed tenant)
 * is a real switch requiring the staged hard reset through daemon quiescence.
 */
export function isSameAccountRotation(
	config: Config,
	nextUrl: string,
	nextCredential: string,
	options: { daemonTenantId?: string } = {},
): boolean {
	const current = config.server;
	if (!current) return false;
	if (current.url.replace(/\/+$/, "") !== nextUrl.replace(/\/+$/, "")) return false;
	if (current.credential === nextCredential) return false;
	// Same URL + new credential: rotation. If the daemon positively confirms a different
	// tenant for this node, it is an account switch, not a rotation.
	if (options.daemonTenantId && config.tenantId && options.daemonTenantId !== config.tenantId) return false;
	return true;
}

/** Records the server-confirmed pairing generation and tenant id from a control-capable `welcome`. */
export function recordWelcomePairing(
	paths: Paths,
	welcome: { tenantId?: unknown; pairingGen?: unknown },
): {
	ok: boolean;
	legacyServer: boolean;
	mismatch: boolean;
	tenantId?: string;
	pairingGen?: number;
} {
	const tenantId = typeof welcome.tenantId === "string" && welcome.tenantId.length > 0 ? welcome.tenantId : undefined;
	const pairingGen =
		typeof welcome.pairingGen === "number" && Number.isSafeInteger(welcome.pairingGen) && welcome.pairingGen >= 1
			? welcome.pairingGen
			: undefined;
	if (!tenantId || pairingGen === undefined) {
		// 0.10.0 legacy server omitting tenantId/pairingGen: keep E2E relay, zero cloud-agent sync, ZERO hard reset.
		return { ok: false, legacyServer: true, mismatch: false };
	}
	const cfg = loadConfig(paths);
	if (cfg.tenantId && cfg.tenantId !== tenantId) {
		return { ok: false, legacyServer: false, mismatch: true, tenantId, pairingGen };
	}
	let changed = false;
	if (cfg.tenantId !== tenantId) {
		cfg.tenantId = tenantId;
		changed = true;
	}
	// P1-7: never overwrite a locally allocated (inactive) pairingGen with a lower welcome
	// value — pairingGen only advances. A welcome below the local gen is stale/replayed.
	const localGen = currentPairingGen(cfg);
	if (pairingGen > localGen) {
		cfg.pairingGen = pairingGen;
		changed = true;
	}
	if (changed) saveConfig(paths, cfg);
	return { ok: true, legacyServer: false, mismatch: false, tenantId, pairingGen };
}
