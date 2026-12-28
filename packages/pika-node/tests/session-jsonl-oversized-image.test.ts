import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { LIMITS } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
	invalidateSessionFileIndex,
	readSessionBranchSliceAsync,
	readSessionEntriesFromFile,
	readSessionEntryChunkAsync,
	toWireSessionEntry,
} from "../src/session-jsonl.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

const BIG_IMAGE_BYTES = 300 * 1024; // 300 KiB binary -> ~400 KiB base64 (> 256 KiB threshold)
const BIG_BASE64 = Buffer.alloc(BIG_IMAGE_BYTES, 0x42).toString("base64");
const SMALL_BASE64 = Buffer.from("small-png-bytes").toString("base64");

describe("oversized user picture entries (> 256 KiB)", () => {
	it("compacts oversized user image blocks in toWireSessionEntry while keeping all words and staying <= 256 KiB", () => {
		const entry = {
			type: "message",
			id: "u_big_1",
			parentId: null,
			timestamp: "2026-12-27T04:00:00.000Z",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Please inspect this screenshot." },
					{ type: "image", data: BIG_BASE64, mimeType: "image/png", name: "screen.png" },
					{ type: "text", text: "Notice the footer spacing." },
				],
				timestamp: 1766808000000,
			},
		};

		const wire = toWireSessionEntry(entry);
		expect("oversized" in wire).toBe(false);
		expect(Buffer.byteLength(JSON.stringify(wire), "utf8")).toBeLessThanOrEqual(LIMITS.oversizedEntryThreshold);

		const msg = (wire as { message?: { role?: string; content?: Array<Record<string, unknown>> } }).message;
		expect(msg?.role).toBe("user");
		expect(msg?.content).toEqual([
			{ type: "text", text: "Please inspect this screenshot." },
			{ type: "image", mimeType: "image/png", name: "screen.png", omitted: true, byteLength: BIG_IMAGE_BYTES },
			{ type: "text", text: "Notice the footer spacing." },
		]);
	});

	it("keeps small inline images when only the large image pushes a user message over 256 KiB", () => {
		const entry = {
			type: "message",
			id: "u_mixed",
			parentId: null,
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Compare these two" },
					{ type: "image", data: SMALL_BASE64, mimeType: "image/png" },
					{ type: "image", data: BIG_BASE64, mimeType: "image/jpeg" },
				],
			},
		};
		const wire = toWireSessionEntry(entry);
		expect("oversized" in wire).toBe(false);
		const content = (wire as { message?: { content?: Array<Record<string, unknown>> } }).message?.content;
		expect(content?.[1]).toEqual({ type: "image", data: SMALL_BASE64, mimeType: "image/png" });
		expect(content?.[2]).toEqual({ type: "image", mimeType: "image/jpeg", omitted: true, byteLength: BIG_IMAGE_BYTES });
	});

	it("still stubs a user message whose text alone exceeds 256 KiB", () => {
		const entry = {
			type: "message",
			id: "u_huge_text",
			parentId: null,
			message: {
				role: "user",
				content: [
					{ type: "text", text: "A".repeat(LIMITS.oversizedEntryThreshold + 1024) },
					{ type: "image", data: BIG_BASE64, mimeType: "image/png" },
				],
			},
		};
		const wire = toWireSessionEntry(entry);
		expect("oversized" in wire && wire.oversized === true).toBe(true);
	});

	it("reads old JSONL conversations containing > 256 KiB user picture lines as compacted messages while preserving full disk entry for entry_read", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pika-oversized-img-"));
		tempDirs.push(dir);
		const filePath = join(dir, "session.jsonl");
		const header = { type: "session", id: "sess-old", version: 3, timestamp: "2026-12-26T10:00:00.000Z" };
		const userEntry = {
			type: "message",
			id: "u_old_1",
			parentId: null,
			timestamp: "2026-12-26T10:00:01.000Z",
			message: {
				role: "user",
				content: [
					{ type: "image", data: BIG_BASE64, mimeType: "image/png" },
					{ type: "text", text: "Words placed after a large picture" },
				],
				timestamp: 1766743201000,
			},
		};
		const assistantEntry = {
			type: "message",
			id: "a_old_1",
			parentId: "u_old_1",
			timestamp: "2026-12-26T10:00:05.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "I see the screenshot clearly." }],
			},
		};
		writeFileSync(filePath, `${[header, userEntry, assistantEntry].map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
		invalidateSessionFileIndex(filePath);

		// Async branch reader (used by agent.attach / agent.entries)
		const paged = await readSessionBranchSliceAsync(filePath, null, { limit: 50, maxEntriesBytes: 512 * 1024 });
		expect(paged.entries).toHaveLength(2);
		const first = paged.entries[0]!;
		expect("oversized" in first).toBe(false);
		expect(Buffer.byteLength(JSON.stringify(first), "utf8")).toBeLessThanOrEqual(LIMITS.oversizedEntryThreshold);
		expect((first as { message?: { content?: unknown[] } }).message?.content).toEqual([
			{ type: "image", mimeType: "image/png", omitted: true, byteLength: BIG_IMAGE_BYTES },
			{ type: "text", text: "Words placed after a large picture" },
		]);

		// Sync reader also compacts cleanly
		const sync = readSessionEntriesFromFile(filePath);
		const syncEntry = sync.byId.get("u_old_1");
		expect(syncEntry?.stub).toBeUndefined();
		expect((syncEntry?.parsed as { message?: { content?: unknown[] } } | undefined)?.message?.content).toEqual([
			{ type: "image", mimeType: "image/png", omitted: true, byteLength: BIG_IMAGE_BYTES },
			{ type: "text", text: "Words placed after a large picture" },
		]);

		// Full disk line with full base64 image is still readable via agent.entry_read chunking
		const chunk = await readSessionEntryChunkAsync(filePath, "u_old_1", 0, 512 * 1024);
		expect(chunk).toBeDefined();
		expect(chunk!.byteLength).toBeGreaterThan(LIMITS.oversizedEntryThreshold);
		expect(chunk!.data).toContain(BIG_BASE64.slice(0, 64));
	});

	it("keeps the whole picture on the disk, in the model's context and in a fork, whatever the app was sent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pika-oversized-img-"));
		tempDirs.push(dir);
		const session = SessionManager.create(dir, dir);
		const picture = { type: "image" as const, data: BIG_BASE64, mimeType: "image/png" };
		const userId = session.appendMessage({ role: "user", content: [{ type: "text", text: "Look at this" }, picture], timestamp: 1 });
		session.appendMessage({ role: "assistant", content: [{ type: "text", text: "Seen." }], timestamp: 2 } as Parameters<typeof session.appendMessage>[0]);
		const file = session.getSessionFile()!;
		const before = readFileSync(file, "utf8");
		const pictures = (from: SessionManager) =>
			from.buildSessionContext().messages.flatMap((message) =>
				message.role === "user" && Array.isArray(message.content) ? message.content.filter((block) => block.type === "image") : [],
			);

		// Everything that makes the short form, on the live entry and on the file.
		expect(JSON.stringify(toWireSessionEntry(session.getEntry(userId)!))).toContain('"omitted":true');
		expect(JSON.stringify(readSessionEntriesFromFile(file).byId.get(userId)?.parsed)).toContain('"omitted":true');
		expect(JSON.stringify((await readSessionBranchSliceAsync(file, null, { limit: 50 })).entries)).toContain('"omitted":true');

		expect(pictures(session)).toEqual([picture]);
		expect(readSessionEntriesFromFile(file).byId.get(userId)?.rawLine).toContain(BIG_BASE64);

		const resumed = SessionManager.open(file, dir);
		expect(pictures(resumed)).toEqual([picture]);
		const forkFile = resumed.createBranchedSession(resumed.getLeafId()!)!;
		expect(forkFile).not.toBe(file);
		expect(pictures(SessionManager.open(forkFile, dir))).toEqual([picture]);
		expect(readFileSync(forkFile, "utf8")).not.toContain('"omitted":true');
		expect(readFileSync(file, "utf8")).toBe(before);
	});
});
