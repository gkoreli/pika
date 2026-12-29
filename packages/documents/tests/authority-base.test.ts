/** The shared parts of an authority under content that is no Yjs document, as tables have it. */
import { expect, it } from "vitest";
import { type NewVersion, newMeta, SharedAuthority, type SharedEvent, type StoredChange, type StoredVersion } from "../src/authority-base.ts";
import { type AnchorResolution, type DocAnchor, DOCUMENT_LIMITS as LIMITS, DocumentError, type DocumentVersion, type JsonValue } from "../src/index.ts";
import { createMemoryStorage, type DocumentStorage } from "../src/storage.ts";

type NumberEvent = { type: "number"; value: number };
type Event = SharedEvent | NumberEvent;
const ada = { sessionId: "session-ada", name: "Ada" };
const anchor: DocAnchor = { kind: "number", data: null, quote: "0", label: "Number" };

/** Its whole content is one number, and its history the numbers it had. */
class NumberAuthority extends SharedAuthority<NumberEvent> {
	value: number;
	readonly kept: string[] = [];
	constructor(storage: DocumentStorage, now: () => number, emit: (event: Event) => void) {
		super({ storage, schemaVersion: 1, now, emit });
		this.value = this.#read();
	}
	#read = () => (this.storage.getRecord("number", "present") ?? 0) as number;
	#write(value: number): void {
		this.meta.seq++;
		this.value = value;
		this.storage.putRecord("number", "present", value);
		this.storage.putRecord("number", `at:${this.meta.seq}`, value);
		this.queue.push({ type: "number", value });
	}
	set(value: number): void {
		this.step(() => {
			this.versionBefore("owner");
			this.#write(value);
			this.edited({ kind: "owner" }, this.now());
		});
	}
	agentSet(changeId: string, value: number, fail = false) {
		return (
			this.answered(changeId) ??
			this.step(() => {
				this.versionBefore("agent");
				this.meta.lastAgent = ada;
				this.#write(value);
				this.edited({ kind: "agent", agent: ada }, this.now());
				const change = this.recordChange({ changeId, agent: ada, turnId: "turn" }, { summary: `Set ${value}`, anchors: [anchor], output: "done" });
				if (fail) throw new DocumentError("invalid_operation", "Failed at the end");
				return change;
			})
		);
	}
	script(changeId: string, value: number, replies: { threadId: string; text: string }[]) {
		return this.step(() => {
			this.#write(value);
			this.scriptReplies({ agent: ada, changeId, replies });
		});
	}
	#at = (seq: number) => (this.storage.getRecord("number", `at:${seq}`) ?? 0) as number;

	protected override reloadContent(): void {
		this.value = this.#read();
	}
	protected override resolve(): AnchorResolution {
		return { state: "attached", order: 0, address: "number", label: "Number", excerpt: String(this.value) };
	}
	protected override changeSettled({ id, status }: StoredChange): void {
		if (status === "kept") this.kept.push(id);
	}
	protected override prepareRevert(change: StoredChange): () => void {
		if (this.value !== this.#at(change.seq)) throw DocumentError.conflict("Changed since", [{ address: "number", current: this.value }]);
		return () => this.#write(this.#at(change.seq - 1));
	}
	protected override prepareRestore(versionId: string): () => void {
		const version = this.versions().find((v) => v.id === versionId);
		if (!version) throw new DocumentError("not_found", "No such version");
		return () => this.#write(this.#at(version.seq));
	}
	protected override versions(): (DocumentVersion & { seq: number })[] {
		return this.storage.listRecords("version") as never;
	}
	protected override recordVersion(version: NewVersion): StoredVersion {
		const next = { ...version, bytes: 8, seq: this.meta.seq };
		this.storage.putRecord("version", version.id, next as unknown as JsonValue);
		return next;
	}
	protected override renameVersion({ name: _name, ...version }: StoredVersion, name: string | null): StoredVersion {
		const next = name === null ? version : { ...version, name };
		this.storage.putRecord("version", version.id, next as unknown as JsonValue);
		return next;
	}
	protected override dropVersions(ids: string[]): void {
		for (const id of ids) this.storage.deleteRecord("version", id);
	}
}

function setup() {
	const storage = createMemoryStorage();
	let clock = 1;
	const now = () => clock++;
	const events: Event[] = [];
	storage.putRecord("meta", "meta", newMeta({ storage, schemaVersion: 1, now }, { id: "doc", type: "number", title: "Number" }) as unknown as JsonValue);
	const load = () => new NumberAuthority(storage, now, (event) => events.push(event));
	return { storage, events, load, authority: load() };
}
const codeOf = (run: () => unknown) => {
	try {
		run();
	} catch (error) {
		return error instanceof DocumentError ? error.code : String(error);
	}
	return "no error";
};

it("tells the content first, then the change, and stores both or neither", () => {
	const { authority, events, load } = setup();
	const first = authority.agentSet("chg_1", 5);
	expect(events.map((event) => event.type)).toEqual(["number", "summary", "change"]);
	expect(authority.agentSet("chg_1", 9)).toEqual(first);
	events.length = 0;
	expect(codeOf(() => authority.agentSet("chg_2", 7, true))).toBe("invalid_operation");
	expect([authority.value, events, authority.changes().length]).toEqual([5, [], 1]);
	expect(load().changes()).toEqual(authority.changes());
	expect(first.change).not.toHaveProperty("seq");
});

it("keeps and reverts changes through the content", () => {
	const { authority } = setup();
	authority.set(1);
	authority.agentSet("chg_1", 5);
	authority.agentSet("chg_2", 6);
	expect(codeOf(() => authority.execute({ type: "change.revert", changeId: "chg_1" }))).toBe("conflict");
	const answer = authority.execute({ type: "change.revert", changeId: "chg_2" });
	expect(answer).toMatchObject({ status: "reverted", revertible: false });
	// Only tables say what they left.
	expect(answer).not.toHaveProperty("kept");
	authority.execute({ type: "change.keep", changeId: "chg_1" });
	expect([authority.value, authority.kept]).toEqual([5, ["chg_1"]]);
	for (let i = 0; i <= LIMITS.pendingChanges; i++) authority.agentSet(`chg_n${i}`, i);
	expect(authority.kept).toEqual(["chg_1", "chg_n0"]);
});

it("records versions when the actor changes, and restores one", () => {
	const { authority } = setup();
	authority.set(1);
	authority.set(2);
	authority.agentSet("chg_1", 5);
	const [version] = authority.listVersions().items;
	expect(version).toMatchObject({ kind: "auto", authors: [{ kind: "owner" }] });
	expect(version).not.toHaveProperty("seq");
	authority.execute({ type: "version.restore", versionId: version!.id, newVersionId: "ver_back" });
	expect(authority.value).toBe(2);
	expect(authority.listVersions().items.map((v) => v.kind)).toEqual(["restore", "auto", "auto"]);
});

it("keeps comments, and tells agents where they are now", () => {
	const { authority } = setup();
	authority.execute({ type: "thread.create", threadId: "thr_1", messageId: "msg_1", anchor, text: "Why?" });
	authority.execute({ type: "batch.create", batchId: "bat_1", threadIds: ["thr_1"], to: ada });
	authority.set(3);
	expect(authority.agentComments({ agent: ada, batchId: "bat_1" }).threads).toMatchObject([{ id: "thr_1", address: "number", current: "3" }]);
	authority.agentReply({ agent: ada, threadId: "thr_1", messageId: "msg_2", text: "So" });
	expect(authority.summary()).toMatchObject({ openThreads: 1, lastAgent: ada });
});

it("never settles cloud batches on reads or client ACKs", () => {
	const { authority } = setup();
	const cloud = { ...ada, conversationId: "cc_bot1234", botId: "bot_1" };
	authority.execute({ type: "thread.create", threadId: "thr_1", messageId: "msg_1", anchor, text: "Why?" });
	authority.execute({ type: "batch.create", batchId: "bat_cloud", threadIds: ["thr_1"], to: cloud });
	expect(authority.batches()).toMatchObject([{ id: "bat_cloud", delivery: "stored", frozenAnnouncement: expect.stringContaining("bat_cloud") }]);
	authority.agentComments({ agent: cloud, batchId: "bat_cloud" });
	expect(authority.batches()).toMatchObject([{ id: "bat_cloud", delivery: "stored", readAt: expect.any(Number) }]);
	authority.execute({ type: "batch.announced", batchId: "bat_cloud" });
	expect(authority.batches()).toMatchObject([{ id: "bat_cloud", delivery: "stored" }]);
	// Node batches keep client/read settlement.
	authority.execute({ type: "thread.create", threadId: "thr_node", messageId: "msg_node", anchor, text: "Node?" });
	authority.execute({ type: "batch.send", batchId: "bat_node", threadIds: ["thr_node"], to: ada });
	authority.execute({ type: "batch.announced", batchId: "bat_node" });
	expect(authority.batches().find((batch) => batch.id === "bat_node")).toMatchObject({ delivery: "announced" });
});

it("shows a script the open threads sent to its agent, and leaves no trace of reading", () => {
	const { authority, events } = setup();
	const bob = { sessionId: "session-bob", name: "Bob" };
	for (const id of ["thr_ada", "thr_bob", "thr_draft", "thr_done"]) authority.execute({ type: "thread.create", threadId: id, messageId: `msg_${id}`, anchor, text: id });
	authority.execute({ type: "batch.create", batchId: "bat_1", threadIds: ["thr_ada", "thr_done"], to: ada });
	authority.execute({ type: "batch.create", batchId: "bat_2", threadIds: ["thr_bob"], to: bob });
	authority.execute({ type: "thread.reply", threadId: "thr_ada", messageId: "msg_draft", text: "not sent" });
	authority.execute({ type: "thread.resolve", threadId: "thr_done" });
	events.length = 0;
	expect(authority.scriptComments(ada)).toMatchObject([{ id: "thr_ada", messages: [{ author: "owner", text: "thr_ada" }] }]);
	expect(authority.scriptComments(ada)[0]!.messages).toHaveLength(1);
	expect(events).toEqual([]);
	expect(authority.batches().every((batch) => batch.readAt === undefined)).toBe(true);
});

it("adds the replies of a script with its edit, or neither", () => {
	const { authority } = setup();
	for (const id of ["thr_1", "thr_2"]) authority.execute({ type: "thread.create", threadId: id, messageId: `msg_${id}`, anchor, text: id });
	authority.execute({ type: "batch.create", batchId: "bat_1", threadIds: ["thr_1", "thr_2"], to: ada });
	const texts = () => authority.scriptComments(ada).map((thread) => thread.messages.slice(1).map((m) => m.text));
	expect(codeOf(() => authority.script("chg_1", 5, [{ threadId: "thr_1", text: "a" }, { threadId: "thr_none", text: "b" }]))).toBe("not_found");
	expect(codeOf(() => authority.script("chg_1", 5, [{ threadId: "thr_1", text: "a" }, { threadId: "thr_1", text: "b" }]))).toBe("invalid_request");
	expect([authority.value, texts()]).toEqual([0, [[], []]]);
	const replies = [{ threadId: "thr_1", text: "a" }, { threadId: "thr_2", text: "b" }];
	authority.script("chg_1", 5, replies);
	authority.script("chg_1", 5, replies);
	expect([authority.value, texts()]).toEqual([5, [["a"], ["b"]]]);
	expect(authority.threads()[0]!.messages.at(-1)).toMatchObject({ id: "chg_1:0", author: { kind: "agent", agent: ada } });
});

it("refuses a rename with a stale expectedTitle, and accepts it when matching or omitted", () => {
	const { authority } = setup();
	expect(authority.summary().title).toBe("Number");
	expect(codeOf(() => authority.execute({ type: "rename", title: "Mine", expectedTitle: "Old" }))).toBe("conflict");
	expect(authority.summary().title).toBe("Number");
	authority.execute({ type: "rename", title: "Mine", expectedTitle: "Number" });
	expect(authority.summary().title).toBe("Mine");
	// Older callers omit expectedTitle and continue working.
	authority.execute({ type: "rename", title: "Direct" });
	expect(authority.summary().title).toBe("Direct");
});
