/**
 * A run that still waited for its worker when the daemon ended runs after the restart, exactly once; one that had begun
 * does not run again. The agents are real, with the mock worker; without free memory a run waits for its slot. A kill is
 * a copy of the disk as it is at that moment, on which the next daemon starts.
 */
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { botNeedFailure, isBotRunSummaryCut } from "@pika/protocol/protocol";
import type { BotAutomation, BotRecord, BotWebhookDeliveryRecord } from "@pika/protocol/protocol";
import type { BotChatroomReply } from "../src/bot.ts";
import { Daemon } from "../src/daemon.ts";
import { openNodeDb } from "../src/node-db.ts";
import { ensureDirs, paths } from "../src/paths.ts";
import { MOCK_AGENT_WORKER, until } from "./support.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

const at = (time: string): number => Date.parse(`2026-06-15T${time}Z`);
const GIB = 1024 ** 3;
const pause = () => new Promise((resolve) => setTimeout(resolve, 150));

type Extra = Record<string, unknown>;
const makeBot = (over: Partial<BotRecord> = {}): BotRecord & Extra => ({
	id: "bot_a", slug: "ops-bot", name: "Ops Bot", hostNodeId: "node-1", hostGeneration: 1, soulMd: "", memoryMd: "", hasUndo: false,
	permissionMode: "full-access", chatrooms: ["ops"], lookAround: { enabled: false }, memoryUpkeep: { enabled: false }, enabled: true, revision: 1,
	createdAt: at("00:00:00"), updatedAt: at("00:00:00"), ...over,
});
const makeTask = (over: Partial<BotAutomation> = {}): BotAutomation & Extra => ({
	id: "auto_1", botId: "bot_a", name: "Hourly check", prompt: "PROMPT hourly", triggerKind: "cron", scheduleSpec: "0 * * * *", timezone: "UTC",
	enabled: true, missedRunGraceMin: 30, maxTurns: 10, lastRunAt: at("12:00:00"), createdAt: at("00:00:00"), updatedAt: at("00:00:00"), ...over,
});
const makeDelivery = (over: Partial<BotWebhookDeliveryRecord> = {}): BotWebhookDeliveryRecord => ({
	id: "del_1", webhookId: "wh_1", botId: "bot_a", targetNodeId: "node-1", provider: "generic", eventName: "push", deliveryId: "guid-1",
	payload: { text: "PROMPT hook" }, status: "buffered", receivedAt: at("12:00:00"), expiresAt: Date.parse("2099-01-01T00:00:00Z"), ...over,
});
const call = (messageId = "m1") => ({ room: "ops", messageId, text: "@ops-bot PROMPT room", fromSessionId: "s-owner", fromName: "owner" });

function world() {
	const newHome = () => {
		const home = mkdtempSync(join(realpathSync(process.platform === "darwin" ? "/tmp" : tmpdir()), "pn-"));
		cleanups.push(() => rmSync(home, { recursive: true, force: true }));
		return home;
	};
	const w = {
		clock: at("12:10:00"),
		bots: [makeBot()],
		automations: [] as (BotAutomation & Extra)[],
		deliveries: [] as BotWebhookDeliveryRecord[],
		/** What the server still has of deliveries that were acknowledged. */
		kept: [] as BotWebhookDeliveryRecord[],
		posts: [] as BotChatroomReply[],
		acks: [] as string[],
		home: newHome(),
		/** A daemon on `w.home`. With `slot: false` its runs wait until `free`. */
		async start({ slot = true, sync = true } = {}) {
			const p = paths(w.home);
			ensureDirs(p);
			let free = slot ? 32 * GIB : 0;
			let alive = true;
			const daemon = new Daemon({
				paths: p,
				nodeId: () => "node-1",
				agentOptions: { workerPath: MOCK_AGENT_WORKER, memoryProvider: () => ({ free, total: 64 * GIB }) },
				botOptions: {
					now: () => w.clock,
					getServer: () => ({ url: "https://pika.example", credential: "test" }),
					fetchFn: (async (input: string | URL | Request) => {
						const ack = /deliveries\/([^/]+)\/ack$/.exec(String(input));
						if (ack && alive) w.acks.push(ack[1]!);
						const delivery = ack && w.kept.find((item) => item.id === ack[1]);
						return new Response(JSON.stringify(delivery ? { ok: true, delivery: { ...delivery, status: "acked" } } : {}));
					}) as typeof fetch,
				},
			});
			daemon.bots!.setChatroomReplySender((reply) => alive && w.posts.push(reply) > 0);
			cleanups.push(() => daemon.shutdown());
			const d = {
				daemon,
				sync: () => daemon.bots!.applyServerSyncSnapshot({ bots: w.bots, automations: w.automations, deliveries: w.deliveries }),
				runs: () => daemon.bots!.listRuns({ botId: "bot_a" }).runs,
				free: () => {
					free = 32 * GIB;
					daemon.agents.notifyMemoryReclaimed();
				},
				async end(how: "stop" | "kill") {
					if (how === "stop") await daemon.shutdown();
					const next = newHome();
					cpSync(w.home, next, { recursive: true, filter: (from) => !from.endsWith(".sock") });
					alive = false;
					w.home = next;
				},
			};
			if (sync) await d.sync();
			return d;
		},
		/** How often a prompt with `text` was handed to an agent, by the session files. */
		handed(text: string): number {
			const files = readdirSync(paths(w.home).agentSessions, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".jsonl"));
			return files.flatMap((name) => readFileSync(join(paths(w.home).agentSessions, name), "utf8").split("\n")).filter((line) => line.includes('"role":"user"') && line.includes(text)).length;
		},
		onDisk(): { status: string; prompt: boolean }[] {
			const db = openNodeDb(paths(w.home).db);
			try {
				const rows = db.prepare("SELECT record_json FROM bot_runs ORDER BY started_at DESC").all() as { record_json: string }[];
				return rows.map(({ record_json }) => ({ status: (JSON.parse(record_json) as { status: string }).status, prompt: record_json.includes('"prompt"') }));
			} finally {
				db.close();
			}
		},
	};
	return w;
}

describe("a run that waits for a worker", () => {
	it("is queued on the disk until its worker is there, and running before the prompt goes out", async () => {
		const w = world();
		const d = await w.start({ slot: false });
		const answered = d.daemon.bots!.handleChatroomMessage(call());
		await pause();
		expect(w.onDisk()).toEqual([{ status: "queued", prompt: true }]);
		expect(w.handed("PROMPT room")).toBe(0);
		d.free();
		await answered;
		expect(d.runs().map((run) => run.status)).toEqual(["succeeded"]);
		expect(w.posts).toHaveLength(1);
		expect(w.posts[0]!.text).toContain("reply:");
		// The prompt is on the disk only as long as it may be needed.
		expect(w.onDisk()).toEqual([{ status: "succeeded", prompt: false }]);
	});

	const ends = [["stop", true], ["stop", false], ["kill", true], ["kill", false]] as const;
	it.each(ends)("called in a room: runs once and answers after a %s, message sent again: %s", async (how, again) => {
		const w = world();
		const first = await w.start({ slot: false });
		void first.daemon.bots!.handleChatroomMessage(call());
		await pause();
		await first.end(how);
		// The message may come again before the first sync, and after it.
		const d = await w.start({ sync: false });
		if (again) await d.daemon.bots!.handleChatroomMessage(call());
		expect(w.handed("PROMPT room")).toBe(0);
		await d.sync();
		if (again) await d.daemon.bots!.handleChatroomMessage(call());
		await until(() => w.posts.length > 0);
		await d.sync();
		await pause();
		expect(w.posts).toHaveLength(1);
		expect(w.posts[0]).toMatchObject({ room: "ops", replyTo: "m1" });
		expect(w.posts[0]!.text).toMatch(/^reply:/);
		expect(w.handed("PROMPT room")).toBe(1);
		expect(d.runs().map((run) => run.status)).toEqual(["succeeded"]);
	});

	it.each(["stop", "kill"] as const)("of a schedule: runs once after a %s, also when it is due again, with today's settings", async (how) => {
		const w = world();
		w.automations = [makeTask()];
		w.clock = at("13:00:10");
		const first = await w.start({ slot: false });
		await pause();
		expect(first.runs().map((run) => run.status)).toEqual(["queued"]);
		await first.end(how);
		w.clock = at("14:00:10");
		w.automations = [makeTask({ prompt: "PROMPT changed", permissionMode: "read-only", updatedAt: at("13:30:00") })];
		const d = await w.start();
		await until(() => d.runs()[0]!.status === "succeeded");
		await d.sync();
		await pause();
		expect(d.runs()).toHaveLength(1);
		expect([w.handed("PROMPT hourly"), w.handed("PROMPT changed")]).toEqual([0, 1]);
		expect(d.daemon.agents.catalogRecords().some((record) => record.botPermissionMode === "read-only")).toBe(true);
		expect(d.daemon.bots!.listNeeds({ botId: "bot_a" }).needs).toHaveLength(0);
	});

	it("of Run again: runs once, and cannot be started a second time meanwhile", async () => {
		const w = world();
		w.automations = [makeTask()];
		const first = await w.start({ slot: false });
		first.daemon.bots!.triggerRun({ botId: "bot_a", automationId: "auto_1", prompt: "PROMPT mine" });
		await pause();
		await first.end("kill");
		const d = await w.start({ sync: false });
		expect(() => d.daemon.bots!.triggerRun({ botId: "bot_a", automationId: "auto_1" })).toThrow(/already has an active run/);
		await d.sync();
		await until(() => d.runs()[0]!.status === "succeeded");
		expect(d.runs()).toHaveLength(1);
		expect(w.handed("PROMPT mine")).toBe(1);
	});

	const off: [string, (w: ReturnType<typeof world>) => void][] = [
		["the task is off", (w) => { w.automations = [makeTask({ enabled: false })]; }],
		["the task is deleted", (w) => { w.automations = []; }],
		["the bot is off", (w) => { w.bots = [makeBot({ enabled: false })]; }],
	];
	it.each(off)("does not run when %s after the restart", async (_name, change) => {
		const w = world();
		w.automations = [makeTask()];
		w.clock = at("13:00:10");
		const first = await w.start({ slot: false });
		await pause();
		await first.end("kill");
		change(w);
		const d = await w.start();
		await pause();
		expect(d.runs().map((run) => run.status)).toEqual(["stopped"]);
		expect(w.handed("PROMPT")).toBe(0);
		expect(d.daemon.bots!.listNeeds({ botId: "bot_a" }).needs).toHaveLength(0);
	});

	it("does not run, and posts nothing, when the bot left the room or the owner stopped it before or after the restart", async () => {
		for (const how of ["left", "stopped before", "stopped after"]) {
			const w = world();
			const first = await w.start({ slot: false });
			void first.daemon.bots!.handleChatroomMessage(call());
			await pause();
			// The kill comes in the same moment as the stop, before anything else could be written.
			if (how === "stopped before") first.daemon.bots!.stopRun({ botId: "bot_a", runId: first.runs()[0]!.id });
			await first.end("kill");
			if (how === "left") w.bots = [makeBot({ chatrooms: [] })];
			const d = await w.start({ sync: false });
			if (how === "stopped after") d.daemon.bots!.stopRun({ botId: "bot_a", runId: d.runs()[0]!.id });
			await d.sync();
			await pause();
			expect([how, d.runs().map((run) => run.status), w.posts, w.handed("PROMPT")]).toEqual([how, ["stopped"], [], 0]);
		}
	});

	it("stops waiting when the owner stops it or turns its task off while the daemon runs", async () => {
		const w = world();
		w.automations = [makeTask()];
		const d = await w.start({ slot: false });
		const { run } = d.daemon.bots!.triggerRun({ botId: "bot_a", automationId: "auto_1" });
		await pause();
		d.daemon.bots!.stopRun({ botId: "bot_a", runId: run.id });
		expect((await d.daemon.bots!.awaitRun(run.id))!.status).toBe("stopped");
		const { run: third } = d.daemon.bots!.triggerRun({ botId: "bot_a", automationId: "auto_1" });
		await pause();
		const waiting = d.daemon.agents.catalogRecords().find((record) => record.runState === "queued")!;
		d.daemon.agents.stop(waiting.agentId);
		expect((await d.daemon.bots!.awaitRun(third.id))!.status).toBe("stopped");
		const { run: second } = d.daemon.bots!.triggerRun({ botId: "bot_a", automationId: "auto_1" });
		await pause();
		w.automations = [makeTask({ enabled: false })];
		await d.sync();
		d.free();
		await until(() => d.runs().find((item) => item.id === second.id)!.status === "stopped");
		expect(w.handed("PROMPT")).toBe(0);
	});

	it("of a webhook: runs once when the server delivers it again, and is not acknowledged by a clean stop", async () => {
		for (const how of ["stop", "kill"] as const) {
			const w = world();
			w.deliveries = [makeDelivery()];
			const first = await w.start({ slot: false });
			await pause();
			await first.end(how);
			expect(w.acks).toEqual([]);
			const d = await w.start();
			await until(() => w.acks.length > 0);
			await d.sync();
			await pause();
			expect(w.acks).toEqual(["del_1"]);
			expect(d.runs().map((run) => run.status)).toEqual(["succeeded"]);
			expect(w.handed("PROMPT hook")).toBe(1);
		}
	});
});

describe("a webhook's run that a restart cut off", () => {
	const hook = (over: Partial<BotAutomation> = {}) => makeTask({ id: "auto_h", name: "PR triage", triggerKind: "webhook", scheduleSpec: "", prompt: "x", ...over });
	const delivery = (id: string, text: string, over: Partial<BotWebhookDeliveryRecord> = {}) => makeDelivery({ id, automationId: "auto_h", payload: text, ...over });
	const open = (d: { daemon: Daemon }) => d.daemon.bots!.listNeeds({ botId: "bot_a", status: "open" }).needs;
	/** Puts the runs on the disk where a kill in the middle of the work leaves them. */
	const cutOff = async (w: ReturnType<typeof world>) => {
		const first = await w.start({ slot: false });
		await pause();
		await first.end("kill");
		const db = openNodeDb(paths(w.home).db);
		db.exec(`UPDATE bot_runs SET record_json = json_set(record_json, '$.status', 'running') WHERE json_extract(record_json, '$.status') = 'queued'`);
		db.close();
		w.clock += 60_000;
	};

	it("makes one entry with a count for its task, never runs again, and stays when another event succeeds", async () => {
		const w = world();
		w.automations = [hook()];
		w.deliveries = [delivery("del_1", "PROMPT one"), delivery("del_2", "PROMPT two")];
		await cutOff(w);
		let d = await w.start();
		await until(() => w.acks.length === 2);
		expect(open(d).map((need) => [need.title, need.body])).toEqual([["PR triage failed 2 times", "The machine or Pika stopped while the bot was working."]]);
		expect(botNeedFailure(open(d)[0]!)).toMatchObject({ kind: "failed", task: "webhook:auto_h", triggerKind: "webhook", automationId: "auto_h", count: 2 });
		expect(w.handed("PROMPT")).toBe(0);
		// Another restart counts nothing twice.
		await d.end("stop");
		w.deliveries = [];
		d = await w.start();
		expect(open(d).map((need) => need.title)).toEqual(["PR triage failed 2 times"]);
		// The same task by a schedule is another task, and another webhook is, too.
		w.deliveries = [delivery("del_3", "PROMPT other", { automationId: undefined, webhookId: "wh_2" })];
		w.automations = [hook({ enabled: false })];
		await d.sync();
		await until(() => w.acks.includes("del_3"));
		expect(open(d)).toHaveLength(1);
		w.automations = [hook()];
		w.deliveries = [delivery("del_4", "PROMPT four")];
		await d.sync();
		await until(() => w.acks.includes("del_4"));
		expect(open(d).map((need) => need.title)).toEqual(["PR triage failed 2 times"]);
	});

	it("is told also when another event succeeded before the restart was over", async () => {
		const w = world();
		w.automations = [hook()];
		w.deliveries = [delivery("del_1", "PROMPT one")];
		await cutOff(w);
		// A later run of the task that is already on the disk as a success.
		const db = openNodeDb(paths(w.home).db);
		db.exec(`INSERT INTO bot_runs (id, bot_id, record_json, started_at) SELECT 'run_later', bot_id, json_set(record_json, '$.id', 'run_later', '$.status', 'succeeded', '$.deliveryId', 'del_2', '$.startedAt', started_at + 1000), started_at + 1000 FROM bot_runs`);
		db.close();
		const d = await w.start();
		await until(() => w.acks.length === 1);
		expect(open(d).map((need) => need.title)).toEqual(["PR triage failed"]);
	});

	it("names a webhook without a task by its provider", async () => {
		const w = world();
		w.deliveries = [
			makeDelivery({ id: "del_1", webhookId: "wh_1", provider: "github" }),
			makeDelivery({ id: "del_2", webhookId: "wh_1", provider: "github" }),
			makeDelivery({ id: "del_3", webhookId: "wh_2" }),
		];
		await cutOff(w);
		const d = await w.start();
		await until(() => w.acks.length === 3);
		expect(open(d).map((need) => need.title).sort()).toEqual(["GitHub webhook failed 2 times", "Webhook failed"]);
	});

	it.each(["stop", "kill"] as const)("runs once when Run again waited for a worker during a %s", async (how) => {
		const w = world();
		w.automations = [hook()];
		w.deliveries = w.kept = [delivery("del_1", "PROMPT one")];
		await cutOff(w);
		w.deliveries = [];
		const waiting = await w.start({ slot: false });
		const [need] = open(waiting);
		await waiting.daemon.bots!.runWebhookAgain({ botId: "bot_a", needId: need!.id, deliveryId: "del_1" });
		await pause();
		await waiting.end(how);
		// The server sends it once more, too: its acknowledgement was lost.
		w.deliveries = w.kept;
		const d = await w.start({ sync: false });
		await expect(d.daemon.bots!.runWebhookAgain({ botId: "bot_a", needId: need!.id, deliveryId: "del_1" })).rejects.toThrow(/already runs again/);
		await d.sync();
		await until(() => d.runs()[0]!.status === "succeeded");
		await d.sync();
		await pause();
		expect(d.runs().map((run) => run.status)).toEqual(["succeeded", "failed"]);
		expect(w.handed("PROMPT one")).toBe(1);
		expect(w.handed("UNTRUSTED EXTERNAL WEBHOOK DATA")).toBe(1);
		expect(w.onDisk().map((run) => run.prompt)).toEqual([false, false]);
		expect(open(d)).toHaveLength(0);
	});

	it("makes no entry for a task that is gone", async () => {
		const w = world();
		w.automations = [hook()];
		w.deliveries = [delivery("del_1", "PROMPT")];
		await cutOff(w);
		w.automations = [];
		const d = await w.start();
		await until(() => w.acks.length === 1);
		expect(d.runs()[0]!.status).toBe("failed");
		expect(open(d)).toHaveLength(0);
	});
});

describe("the answer of a run", () => {
	it("is the last one, also when its line in the session is longer than 256 KiB", async () => {
		const w = world();
		const d = await w.start();
		const { run } = d.daemon.bots!.triggerRun({ botId: "bot_a", prompt: "WRITE_OVERSIZED_2MIB" });
		const end = (await d.daemon.bots!.awaitRun(run.id))!;
		expect(end.status).toBe("succeeded");
		expect(end.summary).toMatch(/^X{16000,}\n…$/);
		expect(isBotRunSummaryCut(end)).toBe(true);
	});
});

describe("a run that had begun", () => {
	it.each(["stop", "kill"] as const)("of a schedule fails after a %s and does not run again for the same time", async (how) => {
		const w = world();
		w.automations = [makeTask({ prompt: "STAY_RUNNING" })];
		w.clock = at("13:00:10");
		const first = await w.start();
		await until(() => first.runs()[0]?.status === "running");
		await pause();
		await first.end(how);
		w.clock = at("13:02:00");
		const d = await w.start();
		await pause();
		expect(d.runs().map((run) => run.status)).toEqual(["failed"]);
		expect(d.daemon.bots!.listNeeds({ botId: "bot_a" }).needs.map((need) => need.title)).toEqual(["Hourly check failed"]);
	});

	it("of a webhook does not run again when the server delivers it again, but a new delivery of the same event does", async () => {
		const w = world();
		w.automations = [makeTask({ id: "auto_h", name: "Hook", triggerKind: "webhook", scheduleSpec: "", prompt: "x" })];
		w.deliveries = [makeDelivery({ automationId: "auto_h" })];
		const first = await w.start({ slot: false });
		await pause();
		// The disk says "begun": the moment between that record and the prompt.
		await first.end("kill");
		const db = openNodeDb(paths(w.home).db);
		db.exec(`UPDATE bot_runs SET record_json = json_set(record_json, '$.status', 'running')`);
		db.close();
		const d = await w.start();
		await until(() => w.acks.length > 0);
		expect(d.runs().map((run) => run.status)).toEqual(["failed"]);
		expect(w.handed("PROMPT hook")).toBe(0);
		w.deliveries = [makeDelivery({ id: "del_2", automationId: "auto_h" })];
		await d.sync();
		await until(() => w.acks.includes("del_2"));
		expect(w.handed("PROMPT hook")).toBe(1);
	});

	it("is what a queued run counts as when the disk does not say what it was to do", async () => {
		const w = world();
		const first = await w.start({ slot: false });
		void first.daemon.bots!.handleChatroomMessage(call());
		await pause();
		await first.end("kill");
		const db = openNodeDb(paths(w.home).db);
		db.exec(`UPDATE bot_runs SET record_json = json_remove(record_json, '$.start')`);
		db.close();
		await w.start();
		await until(() => w.posts.length > 0);
		expect(w.posts[0]!.text).toMatch(/^This did not work\. The machine or Pika stopped/);
		expect(w.handed("PROMPT")).toBe(0);
	});
});
