import type { AgentRef, DocumentSession } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { afterEach, expect, it } from "vitest";
import { createTextAnchor, sourceOf, textModule, writeSource } from "../src/index.ts";

const ada: AgentRef = { sessionId: "session-ada", name: "Ada" };
const SOURCE = "# Title\n\nFirst paragraph here.\n\n- one\n- two\n\nLast paragraph.\n";
const open: DocumentSession[] = [];
afterEach(() => {
	for (const session of open.splice(0)) session.close();
});

async function until(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`timed out waiting for ${what}`);
}

async function setup() {
	const docs = createMemoryDocuments({ modules: [textModule], seed: [{ id: "doc", type: "text", title: "Test", source: SOURCE }] });
	const session = docs.client.open("doc");
	open.push(session);
	await until(() => session.connection.get().state === "live", "live");
	const text = () => sourceOf(session.doc).toString();
	const address = (needle: string) => {
		const { content } = textModule.read(session.doc, { maxBytes: 100_000 });
		const block = [...content.matchAll(/^@(\S+) ~\S+\n([\s\S]*?)\n\n(?=@b|$)/gm)].find((match) => match[2].includes(needle));
		if (!block) throw new Error(`no block with ${needle}`);
		return block[1];
	};
	const type = (before: string, insert: string) =>
		session.doc.transact(() => writeSource(session.doc, text().indexOf(before), text().indexOf(before), insert), session.localOrigin);
	return { docs, session, text, address, type };
}

it("reverts one agent edit and keeps what the owner wrote since", async () => {
	const { docs, session, text, address, type } = await setup();
	docs.agent(ada).edit("doc", [{ op: "replace_text", address: address("First"), expected: "First", content: "Opening" }]);
	docs.agent(ada).edit("doc", [{ op: "insert", at: "end", content: "Added." }]);
	await until(() => text().includes("Added.") && session.changes.get().length === 2, "both changes");
	type("Last", "Very ");
	await session.flush();
	const first = session.changes.get().find((change) => /edited/i.test(change.summary));
	if (!first) throw new Error(`no such change: ${session.changes.get().map((change) => change.summary)}`);
	expect(await session.revertChange(first.id)).toEqual({ ok: true });
	const expected = `${SOURCE.replace("Last", "Very Last").trimEnd()}\n\nAdded.\n`;
	await until(() => text() === expected, `the revert, have ${JSON.stringify(text())}`);
});

it("restores a version and keeps a comment on text that did not change", async () => {
	const { session, text, type } = await setup();
	const at = text().indexOf("Last");
	const thread = session.createThread(createTextAnchor(session.doc, at, at + 4), "Really last?");
	await session.flush();
	const version = await session.createVersion("before");
	type("First", "Changed. ");
	await session.flush();
	await session.restoreVersion(version.id);
	await until(() => text() === SOURCE, "the old content");
	const now = session.threads.get().find((item) => item.id === thread.id);
	if (!now) throw new Error("the thread is gone");
	expect(textModule.resolveAnchor(session.doc, now.anchor)).toMatchObject({ state: "attached", excerpt: "Last" });
});

it("splits a multi-op Direct edit into independently revertible grouped places and supports Undo of a Revert", async () => {
	const { docs, session, text, address } = await setup();
	const ops = [
		{ op: "replace_text", address: address("First"), expected: "First", content: "Opening" },
		{ op: "replace_text", address: address("Last"), expected: "Last", content: "Final" },
	];
	const firstAnswer = docs.agent(ada).edit("doc", ops, { changeId: "call_pair", turnId: "turn_1" });
	// Replaying the same changeId stays idempotent.
	const replay = docs.agent(ada).edit("doc", ops, { changeId: "call_pair", turnId: "turn_1" });
	expect(replay.change.id).toBe(firstAnswer.change.id);

	await until(() => text().includes("Opening") && text().includes("Final") && session.changes.get().length === 2, "two grouped changes");
	const pending = session.changes.get().filter((c) => c.status === "pending");
	expect(pending).toHaveLength(2);
	expect(pending[0]!.groupId).toBe("call_pair");
	expect(pending[1]!.groupId).toBe("call_pair");

	// Revert ONLY the first place: "First" comes back, "Final" stays.
	expect(await session.revertChange(pending[0]!.id)).toEqual({ ok: true });
	await until(() => text().includes("First paragraph") && text().includes("Final paragraph"), "only first place reverted");
	expect(session.changes.get().find((c) => c.id === pending[0]!.id)?.status).toBe("reverted");
	expect(session.changes.get().find((c) => c.id === pending[1]!.id)?.status).toBe("pending");

	// Undo of that Revert puts "Opening" back and restores the change to pending.
	expect(await session.undoRevertChange!(pending[0]!.id)).toEqual({ ok: true });
	await until(() => text().includes("Opening paragraph") && text().includes("Final paragraph"), "revert undone");
	expect(session.changes.get().find((c) => c.id === pending[0]!.id)?.status).toBe("pending");
});
