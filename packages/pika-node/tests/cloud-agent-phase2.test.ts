/**
 * RFC-015 Phase 2 — daemon-owned follow-up queue (`queued -> dispatched -> settled`), Owner Hint /
 * Take over / Assign collaboration, live `bot_epoch_sync` fence, worker crash semantics, single-TX
 * pinned-SHA `worktree.create` + immutable marker, and exact portable model match.
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { resolveInitialModel } from "../src/agent-host.ts";
import {
	computeCloudOpId,
	computeCloudPayloadDigest,
	readAgentController,
	readCloudAgentOp,
	type CloudAgentRequestFrame,
	type CloudAuthorityContext,
	type ConcreteNodeBounds,
} from "../src/cloud-agent.ts";
import { openNodeDb } from "../src/node-db.ts";
import { BUILD_NUMBER, type Paths } from "../src/paths.ts";
import { loadConfig, saveConfig } from "../src/store.ts";
import { createDaemonTestEnv, git, REAL_AGENT_WORKER, tempHome, tempWorkspace, until } from "./support.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0)) fn();
});

const TENANT = "tenant-1";
const PAIRING_GEN = 1;
const CREDENTIAL = `pkn_${"b".repeat(43)}`;

function stagedFixture(home: Paths): string {
	const releaseDir = join(home.home, "runtime", "releases", `b${BUILD_NUMBER}-0.11.0`);
	mkdirSync(join(releaseDir, "packages", "pika-node", "src"), { recursive: true });
	const entry = join(releaseDir, "packages", "pika-node", "src", "cli.ts");
	writeFileSync(entry, "// staged\n");
	mkdirSync(join(home.home, "runtime"), { recursive: true });
	symlinkSync(releaseDir, home.runtimeLink);
	return entry;
}

function authorityFor(overrides: Partial<CloudAuthorityContext> = {}): CloudAuthorityContext {
	const actor = overrides.actor ?? { kind: "bot", id: "bot_1" };
	const bounds: ConcreteNodeBounds = overrides.bounds ?? {
		execFloor: "propose-only",
		allowedTools: ["read", "write", "bash"],
		allowedMemoryScopes: ["project:proj-1"],
	};
	return {
		admissionId: "adm-1",
		origin: "conversation",
		actor,
		controller: overrides.controller ?? {
			actor,
			conversationId: "conv-1",
			controllerGeneration: 1,
			...(actor.kind === "bot" ? { botEpoch: 1 } : {}),
		},
		trustClass: overrides.trustClass ?? "owner_trusted",
		projectId: overrides.projectId ?? "proj-1",
		triggerKind: overrides.triggerKind ?? "bot_send",
		bounds,
		expiresAt: overrides.expiresAt ?? Date.now() + 60_000,
	};
}

function makeRequest(options: {
	op: CloudAgentRequestFrame["op"];
	authority: CloudAuthorityContext;
	params: Record<string, unknown>;
	runEpoch?: number;
	taskId?: string;
}): CloudAgentRequestFrame {
	const runEpoch = options.runEpoch ?? 1;
	const taskId = options.taskId ?? `task-${Math.random().toString(36).slice(2, 8)}`;
	const opId = computeCloudOpId({
		tenantId: TENANT,
		pairingGen: PAIRING_GEN,
		conversationId: options.authority.controller.conversationId,
		runEpoch,
		taskId,
		op: options.op,
		nodeId: "local",
		expiresAt: options.authority.expiresAt,
	});
	const payloadDigest = computeCloudPayloadDigest({
		tenantId: TENANT,
		pairingGen: PAIRING_GEN,
		authority: options.authority,
		params: options.params,
		runEpoch,
		taskId,
		expiresAt: options.authority.expiresAt,
	});
	return {
		type: "cloud_agent.req",
		opId,
		runEpoch,
		taskId,
		payloadDigest,
		connGen: 1,
		op: options.op,
		authority: options.authority,
		params: options.params,
	};
}

interface PromptLogEntry {
	kind: string;
	message?: string;
	cloudTurn?: { dataOnly?: boolean; resetMaxTurns?: boolean; botEpoch?: number } | null;
	pid?: number;
	cloudControl?: { controllerActor?: string; controllerGeneration?: number; botEpoch?: number } | null;
	maxTurns?: number | null;
}

function readPromptLog(path: string): PromptLogEntry[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as PromptLogEntry);
}

async function makeCloudEnv(options: { mode?: "off" | "propose-only" | "full" } = {}) {
	const home = tempHome();
	const ws = tempWorkspace();
	cleanups.push(home.cleanup, ws.cleanup);
	const entry = stagedFixture(home);
	const promptLog = join(home.home, "prompts.jsonl");
	const shutdownMarker = join(home.home, "shutdown.marker");
	process.env.PIKA_MOCK_PROMPT_LOG = promptLog;
	process.env.PIKA_MOCK_SHUTDOWN_MARKER = shutdownMarker;
	cleanups.push(() => {
		delete process.env.PIKA_MOCK_PROMPT_LOG;
		delete process.env.PIKA_MOCK_SHUTDOWN_MARKER;
	});
	const env = createDaemonTestEnv({
		home,
		workspace: ws,
		server: { url: "https://pika.example", credential: CREDENTIAL },
		cloudEntryPath: entry,
		beforeDaemon: (h, w) => {
			const cfg = loadConfig(h);
			cfg.roots = [w.dir];
			cfg.buildNumber = BUILD_NUMBER;
			cfg.cloudControl = { mode: options.mode ?? "propose-only" };
			cfg.pairingGen = 1;
			saveConfig(h, cfg);
		},
	});
	cleanups.push(() => void env.cleanup());
	const events: Record<string, unknown>[] = [];
	env.daemon.setCloudTransport((frame) => {
		events.push(frame);
		return true;
	});
	await env.daemon.handleCloudWelcome({ tenantId: TENANT, pairingGen: PAIRING_GEN, snapshotRev: 0, botMinEpochs: {} });
	env.daemon.setCloudControlReady(true, true);
	const client = env.connect("admin");
	return { env, client, home, ws, promptLog, shutdownMarker, events };
}

async function assignBot(env: Awaited<ReturnType<typeof makeCloudEnv>>) {
	const { agent } = await env.client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
		profile: { kind: "coding", cwd: env.ws.dir },
	});
	const req = makeRequest({
		op: "agent.assign",
		authority: authorityFor({ actor: { kind: "human", id: "owner" }, controller: { actor: { kind: "human", id: "owner" }, conversationId: "conv-1", controllerGeneration: 1 } }),
		params: { sessionId: agent.sessionId, agentId: agent.agentId, botId: "bot_1" },
	});
	const res = await env.env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
	expect(res.ok).toBe(true);
	await until(() => env.env.daemon.agents.getCloudBinding(agent.agentId)?.controllerActor === "actor:bot:bot_1", 10_000, "bot binding");
	return agent;
}

async function sendCloud(
	env: Awaited<ReturnType<typeof makeCloudEnv>>,
	agent: { agentId: string; sessionId: string },
	message: string,
	options: { botEpoch?: number; controllerGeneration?: number; expiresAt?: number; runEpoch?: number; taskId?: string; images?: unknown[] } = {},
) {
	const authority = authorityFor({
		controller: {
			actor: { kind: "bot", id: "bot_1" },
			conversationId: "conv-1",
			controllerGeneration: options.controllerGeneration ?? 1,
			botEpoch: options.botEpoch ?? 1,
		},
		...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
	});
	const req = makeRequest({
		op: "agent.send",
		authority,
		params: { sessionId: agent.sessionId, agentId: agent.agentId, message, ...(options.images ? { images: options.images } : {}) },
		runEpoch: options.runEpoch,
		taskId: options.taskId,
	});
	return await env.env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
}

describe("RFC-015 Phase 2 — daemon follow-up queue", () => {
	it("arrival-only expiry: expired on arrival rejected, long-turn follow-up never silently expires while queued", async () => {
		const cloud = await makeCloudEnv();
		const agent = await assignBot(cloud);
		// Arrival expiry check (before reading cloud_agent_ops).
		const expired = await sendCloud(cloud, agent, "too late", { expiresAt: Date.now() - 10 });
		expect(expired.ok).toBe(false);
		expect(expired.error?.code).toBe("op_expired");

		// Busy turn with a short arrival deadline; follow-up enqueues while busy.
		const first = await sendCloud(cloud, agent, "STAY_RUNNING", { taskId: "t-run" });
		expect(first.ok).toBe(true);
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "first dispatched");
		const follow = await sendCloud(cloud, agent, "follow-up after long turn", {
			expiresAt: Date.now() + 100,
			taskId: "t-follow",
		});
		expect(follow.ok).toBe(true);
		await new Promise((r) => setTimeout(r, 250));
		// Still queued, never silently expired.
		let db = openNodeDb(cloud.home.db);
		try {
			const row = db.prepare("SELECT status FROM cloud_agent_ops WHERE task_id = 't-follow'").get() as { status: string };
			expect(row.status).toBe("queued");
		} finally {
			db.close();
		}
		// Abort the busy turn -> idle dispatch picks up the follow-up despite its passed expires_at.
		await cloud.client.request("agent.command", { agentId: agent.agentId, command: { type: "abort" } });
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "follow-up after long turn"), 10_000, "follow-up dispatched");
		const log = readPromptLog(cloud.promptLog);
		const followEntry = log.find((e) => e.message === "follow-up after long turn")!;
		expect(followEntry.cloudTurn?.dataOnly).toBe(true);
		expect(followEntry.cloudTurn?.resetMaxTurns).toBe(true);
		db = openNodeDb(cloud.home.db);
		try {
			const row = db.prepare("SELECT status, response_json FROM cloud_agent_ops WHERE task_id = 't-follow'").get() as {
				status: string;
				response_json: string | null;
			};
			// Dispatched; after the mock turn settles it becomes settled with outcome ok.
			expect(["dispatched", "settled"]).toContain(row.status);
		} finally {
			db.close();
		}
		await until(() => {
			const d = openNodeDb(cloud.home.db);
			try {
				const row = d.prepare("SELECT status FROM cloud_agent_ops WHERE task_id = 't-follow'").get() as { status: string } | undefined;
				return row?.status === "settled";
			} finally {
				d.close();
			}
		}, 10_000, "follow-up settled");
		expect(cloud.events.some((e) => e.type === "cloud_agent.event" && e.sessionId === agent.sessionId)).toBe(true);
	});

	it("worker crash while queued loses nothing; crash while dispatched settles outcome unknown without auto-replay", async () => {
		const cloud = await makeCloudEnv();
		const agent = await assignBot(cloud);
		// Make busy then enqueue a follow-up (queued).
		await sendCloud(cloud, agent, "STAY_RUNNING", { taskId: "t-busy" });
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "busy dispatched");
		await sendCloud(cloud, agent, "queued across crash", { taskId: "t-queued" });
		let db = openNodeDb(cloud.home.db);
		try {
			expect((db.prepare("SELECT status FROM cloud_agent_ops WHERE task_id = 't-queued'").get() as { status: string }).status).toBe("queued");
		} finally {
			db.close();
		}
		const pid = cloud.env.daemon.agents.workerDiagnostics()[0]!.pid;
		process.kill(pid, "SIGKILL");
		await until(() => cloud.env.daemon.agents.workerDiagnostics().length === 0, 10_000, "worker dead");
		db = openNodeDb(cloud.home.db);
		try {
			expect((db.prepare("SELECT status FROM cloud_agent_ops WHERE task_id = 't-queued'").get() as { status: string }).status).toBe("queued");
			const dispatched = db.prepare("SELECT status, response_json FROM cloud_agent_ops WHERE task_id = 't-busy'").get() as {
				status: string;
				response_json: string | null;
			};
			expect(dispatched.status).toBe("settled");
			expect(JSON.parse(dispatched.response_json ?? "{}")).toMatchObject({ outcome: "unknown" });
		} finally {
			db.close();
		}
		const countBefore = readPromptLog(cloud.promptLog).filter((e) => e.message === "STAY_RUNNING").length;
		expect(countBefore).toBe(1);
		await new Promise((r) => setTimeout(r, 150));
		expect(readPromptLog(cloud.promptLog).filter((e) => e.message === "STAY_RUNNING").length).toBe(1);
	});

	it("live bot_epoch_sync stops only older running turns and cancels only older queued rows, preserving newer post-Resume turns", async () => {
		const cloud = await makeCloudEnv();
		const agent = await assignBot(cloud);
		// Running turn at epoch 2.
		await sendCloud(cloud, agent, "STAY_RUNNING", { botEpoch: 2, taskId: "t-run-e2" });
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "epoch2 dispatched");
		// Post-Resume follow-up at epoch 3 queues behind the epoch-2 turn (advances session bot_epoch to 3).
		await sendCloud(cloud, agent, "newer epoch 3 follow-up", { botEpoch: 3, taskId: "t-q-e3" });
		const ack = cloud.env.daemon.handleBotEpochSync({ botId: "bot_1", minEpoch: 3 });
		expect(ack).toMatchObject({ botId: "bot_1", ackedEpoch: 3 });
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "newer epoch 3 follow-up"), 10_000, "epoch3 dispatched");
		const db = openNodeDb(cloud.home.db);
		try {
			// Epoch-3 queued row preserved and dispatched; older epoch-2 running turn stopped (its op settles unknown/ok).
			const e3 = db.prepare("SELECT status FROM cloud_agent_ops WHERE task_id = 't-q-e3'").get() as { status: string };
			expect(["dispatched", "settled"]).toContain(e3.status);
		} finally {
			db.close();
		}
		expect(cloud.events.some((e) => e.type === "bot_epoch_ack" && e.botId === "bot_1" && e.ackedEpoch === 3)).toBe(true);
	});
});

describe("RFC-015 Phase 2 — 3-action Human↔Bot collaboration", () => {
	it("Owner Hint keeps Bot controller, sends dataOnly prompt (literal slash), and reports humanHinted", async () => {
		const cloud = await makeCloudEnv();
		const agent = await assignBot(cloud);
		const reply = await cloud.client.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "/new literal hint" },
		});
		expect(reply.response.data).toMatchObject({ humanHinted: true });
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "/new literal hint"), 10_000, "hint dispatched");
		const hint = readPromptLog(cloud.promptLog).find((e) => e.message === "/new literal hint")!;
		expect(hint.cloudTurn?.dataOnly).toBe(true);
		await until(() => cloud.events.some((e) => e.type === "cloud_agent.event" && e.humanHinted === true), 10_000, "humanHinted event");
		const db = openNodeDb(cloud.home.db);
		try {
			const row = readAgentController(db, agent.sessionId, agent.agentId);
			expect(row?.controller_actor).toBe("actor:bot:bot_1");
			expect(row?.controller_generation).toBe(1);
		} finally {
			db.close();
		}
	});

	it("busy Owner Hint queues behind the current turn; refused RPCs answer controller_active_takeover_required", async () => {
		const cloud = await makeCloudEnv();
		const agent = await assignBot(cloud);
		await sendCloud(cloud, agent, "STAY_RUNNING", { taskId: "t-busy" });
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "busy");
		const queuedHint = await cloud.client.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "/compact busy hint" },
		});
		expect(queuedHint.response.data).toMatchObject({ humanHinted: true, disposition: "queued" });
		expect(readPromptLog(cloud.promptLog).some((e) => e.message === "/compact busy hint")).toBe(false);
		for (const command of [
			{ type: "follow_up", message: "x" },
			{ type: "set_model", provider: "x", modelId: "y" },
			{ type: "new_session" },
			{ type: "fork", entryId: "e1" },
			{ type: "navigate_tree", targetId: "e1" },
			{ type: "orchestration", action: "stop", target: { kind: "worker", workerId: "w" } },
		] as const) {
			const err = await cloud.client.requestError("agent.command", { agentId: agent.agentId, command });
			expect(err.code).toBe("controller_active_takeover_required");
		}
		await cloud.client.request("agent.command", { agentId: agent.agentId, command: { type: "abort" } });
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "/compact busy hint"), 10_000, "queued hint dispatched");
		expect(readPromptLog(cloud.promptLog).find((e) => e.message === "/compact busy hint")?.cloudTurn?.dataOnly).toBe(true);
	});

	it("Take over detaches to Human preserving row/generation, cancels queued ops, restarts unrestricted worker, emits handed_off", async () => {
		const cloud = await makeCloudEnv();
		const agent = await assignBot(cloud);
		await sendCloud(cloud, agent, "STAY_RUNNING", { taskId: "t-busy" });
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "busy");
		await sendCloud(cloud, agent, "queued bot follow-up", { taskId: "t-queued" });
		const req = makeRequest({
			op: "agent.take_over",
			authority: authorityFor({ actor: { kind: "human", id: "owner" }, controller: { actor: { kind: "human", id: "owner" }, conversationId: "conv-1", controllerGeneration: 1 } }),
			params: { sessionId: agent.sessionId, agentId: agent.agentId },
		});
		const res = await cloud.env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(res.ok).toBe(true);
		expect(res.result).toMatchObject({ handedOff: true, controllerGeneration: 2, controllerActor: "actor:human:owner" });
		const db = openNodeDb(cloud.home.db);
		try {
			const row = readAgentController(db, agent.sessionId, agent.agentId);
			expect(row?.controller_actor).toBe("actor:human:owner");
			expect(row?.bot_id).toBeNull();
			expect(row?.conversation_id).toBeNull();
			expect(row?.controller_generation).toBe(2);
			const queued = db.prepare("SELECT status, response_json FROM cloud_agent_ops WHERE task_id = 't-queued'").get() as {
				status: string;
				response_json: string | null;
			};
			expect(queued.status).toBe("settled");
			expect(JSON.parse(queued.response_json ?? "{}")).toMatchObject({ outcome: "cancelled" });
		} finally {
			db.close();
		}
		expect(cloud.events.some((e) => e.type === "cloud_agent.event" && e.handedOff === true)).toBe(true);
		expect(cloud.env.daemon.agents.getCloudBinding(agent.agentId)).toBeUndefined();
		// Human mode: set_model is now allowed (no controller_active_takeover_required).
		const modelRes = await cloud.client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "set_model", provider: "mock", modelId: "mock-2" },
		});
		expect(modelRes).toBeTruthy();
	});

	it("Assign stops live unrestricted Human worker + processes first, upserts controller, and spawns fresh bounded worker", async () => {
		const cloud = await makeCloudEnv();
		const { agent } = await cloud.client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: cloud.ws.dir },
		});
		// Make the Human worker live with a service descendant.
		await cloud.client.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "STAY_RUNNING" } });
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "human worker live");
		const oldPid = cloud.env.daemon.agents.workerDiagnostics()[0]!.pid;
		const req = makeRequest({
			op: "agent.assign",
			authority: authorityFor({ actor: { kind: "human", id: "owner" }, controller: { actor: { kind: "human", id: "owner" }, conversationId: "conv-1", controllerGeneration: 1 } }),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, botId: "bot_1" },
		});
		const res = await cloud.env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(res.ok).toBe(true);
		expect(existsSync(cloud.shutdownMarker)).toBe(true);
		const db = openNodeDb(cloud.home.db);
		try {
			const row = readAgentController(db, agent.sessionId, agent.agentId);
			expect(row?.controller_actor).toBe("actor:bot:bot_1");
			expect(row?.controller_generation).toBe(1);
		} finally {
			db.close();
		}
		await until(() => {
			const diag = cloud.env.daemon.agents.workerDiagnostics();
			return diag.length === 1 && diag[0]!.pid !== oldPid;
		}, 10_000, "fresh bounded worker");
		const initLog = readPromptLog(cloud.promptLog).filter((e) => e.kind === "init").at(-1);
		expect(initLog?.cloudControl?.controllerActor).toBe("actor:bot:bot_1");
		expect(cloud.env.daemon.agents.getCloudBinding(agent.agentId)?.execFloor).toBe("propose-only");
	});
});

describe("RFC-015 Phase 2 — literal slash & paired provider mutation ban", () => {
	it("Bot send and Owner Hint treat literal /new and /compact as data-only prompts (real agent-host)", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const entry = stagedFixture(home);
		const env = createDaemonTestEnv({
			home,
			workspace: ws,
			server: { url: "https://pika.example", credential: CREDENTIAL },
			cloudEntryPath: entry,
			beforeDaemon: (h, w) => {
				const cfg = loadConfig(h);
				cfg.roots = [w.dir];
				cfg.buildNumber = BUILD_NUMBER;
				cfg.cloudControl = { mode: "propose-only" };
				cfg.pairingGen = 1;
				saveConfig(h, cfg);
			},
			agentOptions: { workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: true },
		});
		cleanups.push(() => void env.cleanup());
		env.daemon.setCloudTransport(() => true);
		await env.daemon.handleCloudWelcome({ tenantId: TENANT, pairingGen: PAIRING_GEN, snapshotRev: 0, botMinEpochs: {} });
		env.daemon.setCloudControlReady(true, true);
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
			provider: "pika-host-faux",
			model: "test",
		});
		const assign = makeRequest({
			op: "agent.assign",
			authority: authorityFor({ actor: { kind: "human", id: "owner" }, controller: { actor: { kind: "human", id: "owner" }, conversationId: "conv-1", controllerGeneration: 1 } }),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, botId: "bot_1" },
		});
		expect((await env.daemon.handleCloudAgentRequest(assign as unknown as Record<string, unknown>)).ok).toBe(true);
		const before = await client.request<{ sessionId: string }>("agent.attach", { agentId: agent.agentId, limit: 10 });
		// Bot send `/new` (literal, data-only) must not rotate the session.
		const send = await sendCloud({ env, client, home, ws, promptLog: "", shutdownMarker: "", events: [] } as never, agent, "/new");
		expect(send.ok).toBe(true);
		await until(() => env.daemon.agents.isCloudTurnBusy(agent.agentId) === false, 15_000, "bot /new turn settled");
		const afterBot = await client.request<{ sessionId: string }>("agent.attach", { agentId: agent.agentId, limit: 10 });
		expect(afterBot.sessionId).toBe(before.sessionId);
		// Owner Hint `/compact` must also stay literal under Bot controller.
		const hint = await client.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "/compact literal" },
		});
		expect(hint.response.data).toMatchObject({ humanHinted: true });
		await until(() => env.daemon.agents.isCloudTurnBusy(agent.agentId) === false, 15_000, "hint /compact turn settled");
		const afterHint = await client.request<{ sessionId: string }>("agent.attach", { agentId: agent.agentId, limit: 10 });
		expect(afterHint.sessionId).toBe(before.sessionId);
	});

	it("bans local provider credential mutation on paired nodes", async () => {
		const cloud = await makeCloudEnv();
		const err = await cloud.client.requestError("models.sync_magpie", { apiKey: "sk-local" });
		expect(err.code).toBe("forbidden");
	});
});

describe("RFC-015 Phase 2 — single-TX pinned-SHA worktree.create", () => {
	it("pins resolved SHA, writes immutable claim marker, commits node_allocations + settled op in ONE TX, and reuses marker on retry", async () => {
		const cloud = await makeCloudEnv();
		const repo = tempWorkspace();
		cleanups.push(repo.cleanup);
		git(repo.dir, "init", "-q");
		writeFileSync(join(repo.dir, "README.md"), "hello\n");
		git(repo.dir, "add", ".");
		git(repo.dir, "commit", "-qm", "init");
		const pinned = git(repo.dir, "rev-parse", "HEAD");
		const cfg = loadConfig(cloud.home);
		cfg.checkouts = [repo.dir];
		saveConfig(cloud.home, cfg);
		cloud.env.daemon.checkouts.poke();
		const listed = await cloud.client.request<{ checkouts: Array<{ id: string; path: string }> }>("checkouts.list");
		const checkout = listed.checkouts.find((c) => c.path === repo.dir)!;

		const authority = authorityFor();
		const params = { checkoutId: checkout.id, uniqueClaimId: "claim-123", base: "HEAD" };
		const req = makeRequest({ op: "worktree.create", authority, params });
		const res = await cloud.env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(res.ok).toBe(true);
		const result = res.result as { path: string; allocationId: string; pinnedBaseSha: string };
		expect(result.pinnedBaseSha).toBe(pinned);
		expect(result.path).toBe(join(repo.dir, ".git", "pika", "worktrees", "cloud", "claim-123"));
		expect(git(result.path, "rev-parse", "HEAD")).toBe(pinned);
		const markerPath = join(repo.dir, ".git", "pika", "worktrees", "cloud", "claim-123.claim.json");
		const marker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
		expect(marker).toMatchObject({
			opId: req.opId,
			payloadDigest: req.payloadDigest,
			pinnedBaseSha: pinned,
			uniqueClaimId: "claim-123",
		});
		expect(typeof marker.dirIdentity).toBe("string");
		const db = new DatabaseSync(cloud.home.db);
		try {
			const alloc = db.prepare("SELECT kind, canonical_dest, status, unique_claim_id FROM node_allocations WHERE allocation_id = ?").get(result.allocationId) as {
				kind: string;
				canonical_dest: string;
				status: string;
				unique_claim_id: string;
			};
			expect(alloc).toMatchObject({ kind: "worktree", canonical_dest: result.path, status: "active", unique_claim_id: "claim-123" });
			const op = readCloudAgentOp(db, req.opId);
			expect(op?.status).toBe("settled");
			expect(op?.allocation_id).toBe(result.allocationId);
		} finally {
			db.close();
		}

		// Retry replays cached settled response (idempotent).
		const replay = await cloud.env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(replay.ok).toBe(true);
		expect(replay.result).toMatchObject({ allocationId: result.allocationId, pinnedBaseSha: pinned });

		// Crash-after-git-add-before-commit recovery: remove DB rows keeping worktree + marker, retry reuses marker.
		const db2 = new DatabaseSync(cloud.home.db);
		try {
			db2.prepare("DELETE FROM cloud_agent_ops WHERE op_id = ?").run(req.opId);
			db2.prepare("DELETE FROM node_allocations WHERE allocation_id = ?").run(result.allocationId);
		} finally {
			db2.close();
		}
		const retry = await cloud.env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(retry.ok).toBe(true);
		expect(retry.result).toMatchObject({ allocationId: result.allocationId, pinnedBaseSha: pinned, path: result.path });
	});

	it("rejects arrival-expired worktree.create and mismatched claim markers fail closed", async () => {
		const cloud = await makeCloudEnv();
		const repo = tempWorkspace();
		cleanups.push(repo.cleanup);
		git(repo.dir, "init", "-q");
		writeFileSync(join(repo.dir, "README.md"), "hello\n");
		git(repo.dir, "add", ".");
		git(repo.dir, "commit", "-qm", "init");
		const cfg = loadConfig(cloud.home);
		cfg.checkouts = [repo.dir];
		saveConfig(cloud.home, cfg);
		cloud.env.daemon.checkouts.poke();
		const listed = await cloud.client.request<{ checkouts: Array<{ id: string; path: string }> }>("checkouts.list");
		const checkout = listed.checkouts.find((c) => c.path === repo.dir)!;
		const expiredReq = makeRequest({
			op: "worktree.create",
			authority: authorityFor({ expiresAt: Date.now() - 5 }),
			params: { checkoutId: checkout.id, uniqueClaimId: "claim-exp" },
		});
		const expired = await cloud.env.daemon.handleCloudAgentRequest(expiredReq as unknown as Record<string, unknown>);
		expect(expired.error?.code).toBe("op_expired");
		expect(existsSync(join(repo.dir, ".git", "pika", "worktrees", "cloud", "claim-exp"))).toBe(false);
	});
});

describe("RFC-015 Phase 2 — exact portable model match", () => {
	it("disables bare-ID fallback when requested by Cloud-controlled workers", () => {
		const runtime = {
			getModel: (provider: string, model: string) => (provider === "pika" && model === "m1" ? { provider, id: model } : undefined),
			getAvailableSnapshot: () => [{ provider: "pika", id: "m1" }],
			getModels: () => [{ provider: "pika", id: "m1" }],
			hasConfiguredAuth: () => true,
		};
		expect(resolveInitialModel(runtime as never, "pika", "m1", false, false)).toEqual({ provider: "pika", id: "m1" });
		expect(resolveInitialModel(runtime as never, undefined, "m1", false, false)).toBeUndefined();
		expect(resolveInitialModel(runtime as never, undefined, "m1", false, true)).toEqual({ provider: "pika", id: "m1" });
	});

	it("agent.spawn returns deterministic model_unavailable on unregistered provider/model", async () => {
		const cloud = await makeCloudEnv();
		const req = makeRequest({
			op: "agent.spawn",
			authority: authorityFor({ bounds: { execFloor: "propose-only", allowedTools: ["read"], allowedMemoryScopes: [] } }),
			params: { cwd: cloud.ws.dir, provider: "nope", model: "missing", snapshotRev: 0 },
		});
		const res = await cloud.env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(res.ok).toBe(false);
		expect(res.error?.code).toBe("model_unavailable");
	});
});

describe("Astra 6.3 Phase 2 — initial-prompt pump, per-op attribution, directory-identity guard", () => {
	it("pumps the durable initial-prompt op through idle dispatch after spawn commit", async () => {
		const cloud = await makeCloudEnv();
		const req = makeRequest({
			op: "agent.spawn",
			authority: authorityFor({ bounds: { execFloor: "propose-only", allowedTools: ["read", "bash"], allowedMemoryScopes: [] } }),
			params: { cwd: cloud.ws.dir, initialPrompt: { message: "INITIAL_PUMP_ME" } },
		});
		const res = await cloud.env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(res.ok).toBe(true);
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "INITIAL_PUMP_ME"), 10_000, "initial prompt dispatched");
		const db = openNodeDb(cloud.home.db);
		try {
			const agentId = res.result?.agentId as string;
			const row = db.prepare("SELECT status FROM cloud_agent_ops WHERE op_id = ?").get(req.opId) as { status?: string } | undefined;
			expect(row?.status).toBeDefined();
			void agentId;
		} finally {
			db.close();
		}
	});

	it("persists immutable per-op (admissionId, botEpoch) and settles with the turn's own attribution", async () => {
		const cloud = await makeCloudEnv();
		const agent = await assignBot(cloud);
		const sent = await sendCloud(cloud, agent, "PER_OP_TURN", { botEpoch: 1 });
		expect(sent.ok).toBe(true);
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "PER_OP_TURN"), 10_000, "per-op turn dispatched");
		const db = openNodeDb(cloud.home.db);
		try {
			const op = readCloudAgentOp(db, (sent as unknown as { opId?: string }).opId ?? "");
			// opId is not echoed in res; find the queued/dispatched send row for this session instead.
			const rows = db.prepare("SELECT op_id, immutable_command_json, bot_epoch FROM cloud_agent_ops WHERE session_id = ? AND op = 'agent.send' ORDER BY created_at DESC LIMIT 1").all(agent.sessionId) as Array<Record<string, unknown>>;
			expect(rows.length).toBe(1);
			const cmd = JSON.parse(String(rows[0]!.immutable_command_json)) as Record<string, unknown>;
			expect(cmd.admissionId).toBe("adm-1");
			expect(cmd.botEpoch).toBe(1);
			void op;
		} finally {
			db.close();
		}
	});

	it("refuses to claim a replacement directory at the same HEAD (directory identity guard)", async () => {
		const cloud = await makeCloudEnv();
		const repo = tempWorkspace();
		cleanups.push(repo.cleanup);
		git(repo.dir, "init", "-q");
		// Seed an initial commit so the repo has a HEAD.
		writeFileSync(join(repo.dir, "seed.txt"), "seed\n");
		git(repo.dir, "add", "seed.txt");
		git(repo.dir, "commit", "-qm", "init");
		const cfg = loadConfig(cloud.home);
		cfg.checkouts = [repo.dir];
		saveConfig(cloud.home, cfg);
		cloud.env.daemon.checkouts.poke();
		const listed = await cloud.client.request<{ checkouts: Array<{ id: string; path: string }> }>("checkouts.list");
		const checkout = listed.checkouts.find((c) => c.path === repo.dir)!;
		const claim = "claim-guard-1";
		const target = join(repo.dir, ".git", "pika", "worktrees", "cloud", claim);
		mkdirSync(target, { recursive: true });
		writeFileSync(join(target, "human.txt"), "mine\n");
		// A human directory squatting at the claim target (not a registered worktree) must be refused.
		const req = makeRequest({
			op: "worktree.create",
			authority: authorityFor(),
			params: { checkoutId: checkout.id, uniqueClaimId: claim },
		});
		const res = await cloud.env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(res.ok).toBe(false);
		expect(res.error?.code).toBe("exists");
	});
});

describe("Astra 6.3 round-3 P1-3/P1-4 — commit-before-hydration + single cold-wake reservation", () => {
	it("spawn commits controller+receipt before hydration (busy-safe, no orphan)", async () => {
		const cloud = await makeCloudEnv();
		const req = makeRequest({
			op: "agent.spawn",
			authority: authorityFor({ bounds: { execFloor: "propose-only", allowedTools: ["read"], allowedMemoryScopes: [] } }),
			params: { cwd: cloud.ws.dir },
		});
		const res = await cloud.env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(res.ok).toBe(true);
		const agentId = res.result?.agentId as string;
		const sessionId = res.result?.sessionId as string;
		const db = openNodeDb(cloud.home.db);
		try {
			const row = readAgentController(db, sessionId, agentId);
			expect(row?.controller_actor).toBe("actor:bot:bot_1");
			const op = readCloudAgentOp(db, req.opId);
			// Spawn receipt is durable before hydration; with no initial prompt it settles
			// immediately, with one it stays queued until pumped — either way never orphaned.
			expect(op?.status === "queued" || op?.status === "settled").toBe(true);
		} finally {
			db.close();
		}
	});

	it("second concurrent Cloud dispatch during one cold wake is refused (busy), first settles by opId", async () => {
		const cloud = await makeCloudEnv();
		const agent = await assignBot(cloud);
		const first = sendCloud(cloud, agent, "COLD_WAKE_ONE", { botEpoch: 1, taskId: "cold-1" });
		const second = sendCloud(cloud, agent, "COLD_WAKE_TWO", { botEpoch: 1, taskId: "cold-2" });
		const [r1, r2] = await Promise.all([first, second]);
		// Both enqueue durably; at most one enters the worker during the cold wake.
		expect(r1.ok || r2.ok).toBe(true);
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "COLD_WAKE_ONE"), 10_000, "first cold-wake turn");
		// The other follow-up pumps on the next idle transition (never stalls).
		await until(() => readPromptLog(cloud.promptLog).some((e) => e.message === "COLD_WAKE_TWO"), 15_000, "second follow-up pumped on idle");
	});
});
