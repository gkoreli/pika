/**
 * A bot that is called in a room and fails says so there: one line, never twice, and never one that wakes anybody. The
 * room here follows `crates/pika-backend/src/ws_hub/{relay,delivery}.rs`: it drops fields of a post it does not know and
 * pushes a post only to the members that its text names.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { BotRecord } from "@pika/protocol/protocol";
import type { BotRunExecutionResult } from "../src/bot.ts";
import { Daemon } from "../src/daemon.ts";
import { ensureDirs } from "../src/paths.ts";
import { RelayV2Client } from "../src/relay.ts";
import { MOCK_AGENT_WORKER, tempHome, until } from "./support.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

type Frame = Record<string, unknown>;
interface Post {
	from: string;
	text: string;
	replyTo?: string;
}

/** `extract_mentions` of the server. */
const mentions = (text: string): string[] => [...text.matchAll(/(?<![A-Za-z0-9._\-+/@=`])@([A-Za-z0-9._-]{1,128})/g)].map((m) => m[1]!.replace(/[._-]+$/, ""));

class Room {
	posts: Post[] = [];
	members = new Map<string, { slug: string; receive: (frame: Frame) => Promise<void> }>();
	/** Un-acked pushes, sent again to a member that connects again. */
	mailbox = new Map<string, { to: string; frame: Frame }>();
	pushes: Promise<void>[] = [];
	#next = 0;

	post(from: string, text: string, replyTo?: string): void {
		this.posts.push({ from, text, ...(replyTo ? { replyTo } : {}) });
		const named = mentions(text).map((name) => name.toLowerCase());
		for (const [sessionId, member] of this.members) {
			if (sessionId === from || !named.some((name) => name === member.slug || name === "all")) continue;
			const messageId = `mail-${++this.#next}`;
			const frame = { type: "message", toSessionId: sessionId, messageId, room: "ops", from: { kind: "session", sessionId: from, name: this.members.get(from)?.slug ?? "owner" }, text };
			this.mailbox.set(messageId, { to: sessionId, frame });
			this.pushes.push(member.receive(frame));
		}
	}
	async quiet(): Promise<void> {
		while (this.pushes.length > 0) await Promise.all(this.pushes.splice(0));
	}
}

const makeBot = (id: string, slug: string): BotRecord & Record<string, unknown> => ({
	id,
	slug,
	name: slug,
	hostNodeId: `node-${slug}`,
	hostGeneration: 1,
	soulMd: "",
	memoryMd: "",
	hasUndo: false,
	permissionMode: "propose-only",
	chatrooms: ["ops"],
	lookAround: { enabled: false },
	memoryUpkeep: { enabled: false },
	enabled: true,
	revision: 1,
	createdAt: 1,
	updatedAt: 1,
});

/** A node with one bot in the room. `start` again on the same home is the daemon after a restart. */
function node(room: Room, slug: string, serverUrl = "https://pika.example/base/u/7/") {
	const home = tempHome();
	ensureDirs(home);
	cleanups.push(() => home.cleanup());
	const bot = makeBot(`id_${slug}`, slug);
	const sessionId = `bot_${bot.id}`;
	const n = {
		bot,
		sessionId,
		ran: 0,
		online: true,
		clock: Date.now(),
		/** Whether the session has reached the server; it may take its time. */
		uploaded: async (_sessionId: string, _ms: number): Promise<boolean> => true,
		log: [] as string[],
		run: async (_signal: AbortSignal): Promise<BotRunExecutionResult> => ({ ok: true, summary: "done" }),
		async start() {
			const daemon = new Daemon({
				paths: home,
				nodeId: () => bot.hostNodeId!,
				agentOptions: { workerPath: MOCK_AGENT_WORKER },
				botOptions: {
					now: () => n.clock,
					getServer: () => ({ url: serverUrl, credential: "pkn_test" }),
					fetchFn: (async () => new Response("{}")) as typeof fetch,
					log: (line) => n.log.push(line),
					runExecutor: async (req) => {
						n.ran++;
						return await n.run(req.signal);
					},
				},
			});
			const relay = new RelayV2Client({
				paths: home,
				getServer: () => undefined,
				getCatalog: () => [],
				getBotCatalog: () => daemon.bots!.relayCatalogEntries(),
				deliverMessage: async () => {},
				handleBotRoomMessage: (message) => daemon.bots!.handleChatroomMessage(message),
				log: (line) => n.log.push(line),
				sendRaw: (frame) => {
					if (!n.online) return false;
					if (frame.type === "send") room.post(frame.fromSessionId as string, frame.text as string, frame.replyTo as string | undefined);
					if (frame.type === "ack") room.mailbox.delete(frame.messageId as string);
					return true;
				},
			});
			cleanups.push(() => {
				relay.stop();
				return daemon.shutdown();
			});
			daemon.bots!.setSessionUploadWait((id, ms) => n.uploaded(id, ms));
			daemon.bots!.setChatroomReplySender((reply) => relay.sendRoomMessage(reply));
			const sync = () => daemon.bots!.applyServerSyncSnapshot({ bots: [bot], automations: [], deliveries: [] });
			await sync();
			room.members.set(sessionId, { slug, receive: (frame) => relay.handleIncomingFrame(frame) });
			for (const mail of [...room.mailbox.values()]) if (mail.to === sessionId) room.pushes.push(relay.handleIncomingFrame(mail.frame));
			return { daemon, relay, sync };
		},
	};
	return n;
}

const LINK = "[Open the run](https://pika.example/base/u/7/workspace?bot=id_ops-bot)";
const stops = (signal: AbortSignal) =>
	new Promise<BotRunExecutionResult>((resolve) => signal.addEventListener("abort", () => resolve({ ok: false, aborted: true, error: "aborted" })));

describe("a bot that is called in a room and fails", () => {
	it("posts one line with the reason and the link, also for a run without a text, and none for one the owner stopped", async () => {
		const room = new Room();
		const ops = node(room, "ops-bot");
		const { daemon } = await ops.start();
		ops.run = async () => ({ ok: false, error: "401 invalid x-api-key sk-ant-SECRET @all\n    at x (/Users/me/p.js:1:1)" });
		room.post("owner", "@ops-bot check staging");
		await room.quiet();
		expect(room.posts.slice(1)).toEqual([
			{ from: ops.sessionId, text: `This did not work. The model provider refused the request: the key is not valid. ${LINK}`, replyTo: "mail-1" },
		]);

		ops.run = async () => ({ ok: true });
		room.post("owner", "@ops-bot again");
		await room.quiet();
		expect(room.posts.at(-1)!.text).toBe(`There is no answer: the run ended without a text. ${LINK}`);

		const before = room.posts.length;
		ops.run = stops;
		room.post("owner", "@ops-bot wait");
		await until(() => ops.ran === 3);
		daemon.bots!.stopRun({ botId: ops.bot.id, runId: daemon.bots!.listRuns({ botId: ops.bot.id }).runs[0]!.id });
		await room.quiet();
		expect(room.posts).toHaveLength(before + 1);
		expect(ops.ran).toBe(3);
	});

	it("does not wake the other bot: two that call each other and both fail come to an end", async () => {
		const room = new Room();
		// An address with an `@` in it is the one part of the line that is not fixed.
		const ops = node(room, "ops-bot", "https://me:pw@pika.example/@dev-bot");
		const dev = node(room, "dev-bot");
		await ops.start();
		const { relay } = await dev.start();
		ops.run = async () => ({ ok: false, error: "@dev-bot please help @all" });
		dev.run = async () => ({ ok: false, error: "cannot answer @ops-bot" });
		room.post("owner", "@ops-bot and @dev-bot, ask each other");
		await room.quiet();
		expect([ops.ran, dev.ran]).toEqual([1, 1]);
		expect(room.posts).toHaveLength(3);
		for (const { text } of room.posts.slice(1)) expect(text).not.toMatch(/@|me:pw/);

		// One answers with a call of the other, which fails: that is the end too.
		ops.run = async () => ({ ok: true, summary: "@dev-bot, can you?" });
		room.post("owner", "@ops-bot once more");
		await room.quiet();
		expect([ops.ran, dev.ran]).toEqual([2, 2]);

		// A node of any version that gets the line pushed all the same finds no name in it.
		await relay.handleIncomingFrame({ type: "message", toSessionId: dev.sessionId, messageId: "m-x", room: "ops", from: { sessionId: ops.sessionId }, text: room.posts[1]!.text });
		expect(dev.ran).toBe(2);
	});

	it.each(["stop", "crash"])("posts one line after a %s of the daemon in the middle of a run, and does not run the message again", async (how) => {
		const room = new Room();
		const ops = node(room, "ops-bot");
		const first = await ops.start();
		ops.run = stops;
		room.post("owner", "@ops-bot long work");
		await until(() => ops.ran === 1);
		if (how === "stop") {
			ops.online = false;
			first.relay.stop();
			await first.daemon.shutdown();
			ops.online = true;
		}
		// After a crash the first daemon is still there in this process, but nothing of it speaks any more.
		else first.daemon.bots!.setChatroomReplySender(() => { throw new Error("a dead daemon posted"); });
		for (let start = 0; start < 2; start++) {
			const { sync } = await ops.start();
			await sync();
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		expect(room.posts.slice(1)).toEqual([
			{ from: ops.sessionId, text: `This did not work. The machine or Pika stopped while the bot was working. ${LINK}`, replyTo: "mail-1" },
		]);
		expect(ops.ran).toBe(1);
	});

	it("keeps a line that could not be posted, logs it, and posts it once with the next connection", async () => {
		const room = new Room();
		const ops = node(room, "ops-bot");
		const { relay, sync } = await ops.start();
		ops.run = async () => {
			ops.online = false;
			return { ok: false, error: "fetch failed" };
		};
		room.post("owner", "@ops-bot check");
		await room.quiet();
		expect(room.posts).toHaveLength(1);
		expect(ops.log.join("\n")).toMatch(/could not post to #ops.*next connection/);
		ops.online = true;
		await sync();
		await sync();
		expect(room.posts.slice(1).map((p) => p.text)).toEqual([`This did not work. The model provider could not be reached. ${LINK}`]);
		// A refusal by the server comes later and in its own frame.
		await relay.handleIncomingFrame({ type: "sent", clientId: "bot-room-1", status: "rejected", reason: "not_member" });
		expect(ops.log.at(-1)).toMatch(/refused a post of a bot.*not_member/);
	});
});

describe("an answer that is posted late", () => {
	// `new Date(...)` of parts is the time of this machine, as the sentence says it.
	const evening = new Date(2026, 11, 25, 14, 5).getTime();
	/** The bot answers without a connection; `minutes` later there is one again. */
	const late = async (minutes: number, written = evening, answer = "All green.", restart = false) => {
		const room = new Room();
		const ops = node(room, "ops-bot");
		const dev = node(room, "dev-bot");
		await dev.start();
		let { daemon, relay, sync } = await ops.start();
		ops.clock = written - 60_000;
		ops.run = async () => {
			ops.online = false;
			ops.clock = written;
			return { ok: true, summary: answer, sessionId: "sess_1" };
		};
		room.post("owner", "@ops-bot check");
		await room.quiet();
		expect(room.posts).toHaveLength(1);
		ops.clock = written + minutes * 60_000;
		if (restart) {
			relay.stop();
			await daemon.shutdown();
			ops.online = true;
			({ daemon, relay, sync } = await ops.start());
		}
		ops.online = true;
		await sync();
		await sync();
		await room.quiet();
		return { posts: room.posts.slice(1).filter((post) => post.from === ops.sessionId).map((post) => post.text), dev, ops };
	};
	const NOTE = "Written at 14:05, posted late because the connection was lost.";

	it("says so after more than ten minutes, and not at nine or ten", async () => {
		expect((await late(9)).posts).toEqual(["All green."]);
		expect((await late(10)).posts).toEqual(["All green."]);
		expect((await late(11)).posts).toEqual([`${NOTE}\n\nAll green.`]);
	});

	it("names the day when it was another one", async () => {
		const night = new Date(2026, 11, 25, 23, 55).getTime();
		expect((await late(20, night)).posts).toEqual(["Written on 25 December at 23:55, posted late because the connection was lost.\n\nAll green."]);
	});

	it("keeps the whole answer through a restart, posts it once, and its own call still works", async () => {
		// Longer than the summary in the run's record.
		const answer = `@dev-bot please look. ${"ä".repeat(10_000)} end`;
		const { posts, dev, ops } = await late(30, evening, answer, true);
		expect(posts).toEqual([`${NOTE}\n\n${answer}`]);
		expect([ops.ran, dev.ran]).toEqual([1, 1]);
		expect(NOTE).not.toContain("@");
	});

	it("says that a too long answer is cut, once and also after a restart, and does not try it for ever", async () => {
		const answer = "\u0001 a line\n".repeat(30_000);
		const cut = "\n\nCut here, the answer is longer. [Open session](https://pika.example/base/u/7/s/sess_1)";
		for (const [minutes, restart] of [[0, false], [11, false], [11, true]] as const) {
			const { posts, ops } = await late(minutes, evening, answer, restart);
			expect(posts).toHaveLength(1);
			const [text] = posts;
			expect(text!.startsWith(minutes ? `${NOTE}\n\n\u0001 a line\n` : "\u0001 a line\n")).toBe(true);
			expect(text!.endsWith(`a line${cut}`)).toBe(true);
			expect(Buffer.byteLength(text!)).toBeLessThanOrEqual(32 * 1024);
			expect(ops.log.join("\n")).not.toMatch(/oversized/);
		}
	});

	it("waits a bounded time for the session to reach the server, posts once, and has no link when it does not", async () => {
		const answer = "a line\n".repeat(30_000);
		const run = async (sessionId: string | undefined, uploaded: (id: string, ms: number) => Promise<boolean>) => {
			const room = new Room();
			const ops = node(room, "ops-bot");
			const { sync } = await ops.start();
			ops.uploaded = uploaded;
			ops.run = async () => ({ ok: true, summary: answer, ...(sessionId ? { sessionId } : {}) });
			room.post("owner", "@ops-bot go");
			await until(() => ops.ran === 1);
			// A sync while the first waits must not post it, too.
			await sync();
			await room.quiet();
			await sync();
			await new Promise((resolve) => setTimeout(resolve, 80));
			expect(room.posts).toHaveLength(2);
			return { last: room.posts[1]!.text.split("\n").at(-1), log: ops.log.join("\n") };
		};
		const waits: number[] = [];
		const later = (result: boolean) => async (_id: string, ms: number) => {
			waits.push(ms);
			await new Promise((resolve) => setTimeout(resolve, 40));
			return result;
		};
		expect((await run("sess_1", later(true))).last).toBe("Cut here, the answer is longer. [Open session](https://pika.example/base/u/7/s/sess_1)");
		expect((await run("sess_1", later(false))).last).toBe("Cut here, the answer is longer.");
		expect(waits.every((ms) => ms > 0 && ms <= 10_000)).toBe(true);
		expect((await run(undefined, async () => { throw new Error("not asked"); })).last).toBe("Cut here, the answer is longer.");
		const broken = await run("sess_1", async () => { throw new Error("disk full"); });
		expect(broken.last).toBe("Cut here, the answer is longer.");
		expect(broken.log).toMatch(/sess_1.*disk full/);
	});

	it("does not wait for an answer that fits, and leads from a failure to the run as before", async () => {
		const room = new Room();
		const ops = node(room, "ops-bot");
		await ops.start();
		ops.uploaded = async () => { throw new Error("asked"); };
		ops.run = async () => ({ ok: true, summary: "short", sessionId: "sess_1" });
		room.post("owner", "@ops-bot go");
		await room.quiet();
		ops.run = async () => ({ ok: false, error: "fetch failed", sessionId: "sess_1" });
		room.post("owner", "@ops-bot go");
		await room.quiet();
		expect(room.posts.filter((post) => post.from === ops.sessionId).map((post) => post.text)).toEqual(["short", `This did not work. The model provider could not be reached. ${LINK}`]);
		expect(ops.log.join("\n")).not.toContain("asked");
	});

	it("posts an answer that fits to the byte, also with spaces around it", async () => {
		expect((await late(0, evening, "    code first\n\n")).posts).toEqual(["    code first\n\n"]);
	});
});
