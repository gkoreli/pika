/** Worker keeps fallen words (decision 6): Y.Text strings inserted into deleted containers stay in History and on the deleting agent's change card. */
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createMemoryLocalStore } from "../src/browser.ts";
import type { DocumentSession, DocumentTypeModule } from "../src/index.ts";
import { createMemoryDocuments } from "../src/memory.ts";

const ada = { sessionId: "s-ada", name: "Ada" };
const bob = { sessionId: "s-bob", name: "Bob" };

/** Minimal container module mimicking slides/charts/diagram pages (`items` map of `Y.Map` containers with `text`, `name`, `yTitle`, `series`, `cats`, `vals`). */
const containerModule: DocumentTypeModule = {
	type: "text",
	schemaVersion: 1,
	roots: { items: "map", body: "text" },
	help: "test",
	exportFormats: [],
	initialize(doc, { source }) {
		const items = doc.getMap("items");
		const card = new Y.Map();
		const text = new Y.Text();
		text.insert(0, source ?? "There");
		card.set("text", text);
		card.set("name", "Page 1");
		card.set("yTitle", "Units");
		card.set("z", 1);
		card.set("fill", "#ffffff");
		card.set("color", "blue");
		card.set("rotation", 0);
		const series = new Y.Map();
		series.set("d_1", { order: "a0", name: "Series 1", color: null });
		const cats = new Y.Map();
		cats.set("k_1", { order: "a0", label: "Q1" });
		const vals = new Y.Map();
		vals.set("d_1:k_1", 10);
		card.set("series", series);
		card.set("cats", cats);
		card.set("vals", vals);
		items.set("c1", card);
		doc.getText("body").insert(0, "Root");
	},
	read: () => ({ content: "" }),
	apply(doc, ops) {
		const items = doc.getMap("items");
		for (const op of ops) {
			if (op.op === "delete_item") {
				items.delete(op.id as string);
				return {
					summary: `Deleted ${op.label as string}`,
					anchors: [],
					edits: [{ kind: "deleted", label: op.label as string, before: { text: "There" } }],
					output: "deleted",
				};
			}
			if (op.op === "append_text") {
				const text = (items.get(op.id as string) as Y.Map<unknown>).get("text") as Y.Text;
				text.insert(text.length, op.content as string);
				return { summary: "Appended text", anchors: [], output: "ok" };
			}
		}
		throw new Error("unknown op");
	},
	resolveAnchor: () => ({ state: "detached", quote: "", label: "" }),
	validate: () => [],
	export: () => {
		throw new Error("no export");
	},
};

const until = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 5_000, interval: 5 });

function setup() {
	const backend = createMemoryDocuments({ modules: [containerModule], seed: [{ id: "doc", type: "text", title: "Deck" }] });
	const local = createMemoryLocalStore();
	const device = backend.addClient({ local });
	return { backend, local, device };
}

async function openLive(client: ReturnType<ReturnType<typeof createMemoryDocuments>["addClient"]>["client"]): Promise<DocumentSession> {
	const session = client.open("doc");
	await until(() => expect(session.connection.get().state).toBe("live"));
	return session;
}

const cardOf = (doc: Y.Doc) => doc.getMap("items").get("c1") as Y.Map<unknown>;
const textOf = (doc: Y.Doc) => cardOf(doc).get("text") as Y.Text;

describe("Worker fallen words (decision 6)", () => {
	it("keeps fallen Y.Text words in History and on the deleting agent's change card with place, author, and time", async () => {
		const { backend, device } = setup();
		const session = await openLive(device.client);
		try {
			device.setOnline(false);
			session.doc.transact(() => textOf(session.doc).insert(0, "My offline notes "), session.localOrigin);
			const { change } = backend.agent(ada).edit("doc", [{ op: "delete_item", id: "c1", label: "Slide 2" }]);
			device.setOnline(true);
			await until(() => expect(session.connection.get().state).toBe("live"));
			await session.flush();

			// Not kept on one device; kept by the Worker for every reader.
			expect(session.lostTexts?.get()).toEqual([]);
			const { fallen } = await session.listVersions();
			expect(fallen).toHaveLength(1);
			expect(fallen![0]).toMatchObject({
				text: "My offline notes ",
				place: "Slide 2",
				deletedBy: { kind: "agent", agent: ada },
				changeId: change.id,
			});
			expect(typeof fallen![0]!.at).toBe("number");

			// Also attached live to the deleting agent's change card.
			await until(() => expect(session.changes.get().find((c) => c.id === change.id)?.fallen).toHaveLength(1));
			expect(session.changes.get().find((c) => c.id === change.id)?.fallen?.[0]).toMatchObject({
				text: "My offline notes ",
				place: "Slide 2",
				deletedBy: { kind: "agent", agent: ada },
			});
		} finally {
			session.close();
		}
	});

	it("ignores map values (names, numbers, colours, rotation) inserted into a deleted container", async () => {
		const { backend, device } = setup();
		const session = await openLive(device.client);
		try {
			device.setOnline(false);
			session.doc.transact(() => {
				const card = cardOf(session.doc);
				card.set("name", "Architecture Overview");
				card.set("z", 99);
				card.set("fill", "#00ff00");
				card.set("color", "crimson");
				card.set("rotation", 180);
				(card.get("vals") as Y.Map<unknown>).set("d_1:k_1", 9876);
			}, session.localOrigin);
			backend.agent(ada).edit("doc", [{ op: "delete_item", id: "c1", label: "Chart 1" }]);
			device.setOnline(true);
			await until(() => expect(session.connection.get().state).toBe("live"));
			await session.flush();
			expect((await session.listVersions()).fallen).toBeUndefined();
		} finally {
			session.close();
		}
	});

	it("never lists an agent's text stored alongside an own edit (decision 7)", async () => {
		const { backend, device } = setup();
		const session = await openLive(device.client);
		try {
			backend.agent(ada).edit("doc", [{ op: "append_text", id: "c1", content: " AGENT_WORDS" }]);
			await until(() => expect(textOf(session.doc).toString()).toContain("AGENT_WORDS"));
			device.setOnline(false);
			session.doc.transact(() => textOf(session.doc).insert(0, "OWNER_WORDS "), session.localOrigin);
			backend.agent(bob).edit("doc", [{ op: "delete_item", id: "c1", label: "Slide 1" }]);
			device.setOnline(true);
			await until(() => expect(session.connection.get().state).toBe("live"));
			await session.flush();

			const { fallen } = await session.listVersions();
			expect(fallen).toHaveLength(1);
			expect(fallen![0]!.text).toBe("OWNER_WORDS ");
			expect(fallen![0]!.text).not.toContain("AGENT_WORDS");
		} finally {
			session.close();
		}
	});

	it("ignores structural-only edits and text the owner deleted or undid, and never duplicates after a lost answer", async () => {
		const { backend, device } = setup();
		const session = await openLive(device.client);
		try {
			device.setOnline(false);
			session.doc.transact(() => {
				const card = cardOf(session.doc);
				const blank = new Y.Map();
				blank.set("type", "shape");
				blank.set("pos", [10, 20]);
				blank.set("size", [100, 50]);
				blank.set("order", "a0");
				blank.set("text", new Y.Text());
				card.set("el_blank", blank);
				const t = textOf(session.doc);
				t.insert(0, "temp");
				t.delete(0, 4);
			}, session.localOrigin);
			backend.agent(ada).edit("doc", [{ op: "delete_item", id: "c1", label: "Slide 1" }]);
			device.setOnline(true);
			await until(() => expect(session.connection.get().state).toBe("live"));
			await session.flush();
			expect((await session.listVersions()).fallen).toBeUndefined();
		} finally {
			session.close();
		}

		// Lost answer / resend records fallen words once.
		const second = setup();
		const s2 = await openLive(second.device.client);
		try {
			const before = Y.encodeStateVector(s2.doc);
			second.device.setOnline(false);
			s2.doc.transact(() => textOf(s2.doc).insert(0, "Once only "), s2.localOrigin);
			const update = Y.encodeStateAsUpdate(s2.doc, before);
			second.backend.agent(ada).edit("doc", [{ op: "delete_item", id: "c1", label: "Slide 1" }]);
			const auth = second.backend.authority("doc");
			auth.applyOwnerUpdate(update);
			auth.applyOwnerUpdate(update);
			expect(auth.listVersions().fallen).toHaveLength(1);
			expect(auth.listVersions().fallen![0]!.text).toBe("Once only ");
		} finally {
			s2.close();
		}
	});

	it("keeps fallen words in History when another owner window deleted the container", async () => {
		const { backend, device } = setup();
		const other = await openLive(backend.client);
		const session = await openLive(device.client);
		try {
			device.setOnline(false);
			session.doc.transact(() => textOf(session.doc).insert(0, "From window 1 "), session.localOrigin);
			other.doc.transact(() => other.doc.getMap("items").delete("c1"), other.localOrigin);
			await other.flush();
			device.setOnline(true);
			await until(() => expect(session.connection.get().state).toBe("live"));
			await session.flush();

			const { fallen } = await session.listVersions();
			expect(fallen).toHaveLength(1);
			expect(fallen![0]).toMatchObject({
				text: "From window 1 ",
				deletedBy: { kind: "owner" },
			});
			expect(fallen![0]!.changeId).toBeUndefined();
		} finally {
			other.close();
			session.close();
		}
	});

	it("joins consecutive letters into one text with only the author's own line breaks, also without an agent change", async () => {
		// Case A: agent deleted the container; owner sends one letter per update, including a real newline.
		const a = setup();
		const s1 = await openLive(a.device.client);
		try {
			const updates: Uint8Array[] = [];
			const localDoc = new Y.Doc();
			Y.applyUpdate(localDoc, Y.encodeStateAsUpdate(s1.doc));
			for (const ch of ["H", "i", "\n", "O", "K"]) {
				const sv = Y.encodeStateVector(localDoc);
				localDoc.transact(() => {
					const t = textOf(localDoc);
					t.insert(t.length, ch);
				});
				updates.push(Y.encodeStateAsUpdate(localDoc, sv));
			}
			const { change } = a.backend.agent(ada).edit("doc", [{ op: "delete_item", id: "c1", label: "Slide 3" }]);
			const auth = a.backend.authority("doc");
			for (const u of updates) auth.applyOwnerUpdate(u);
			const { fallen } = auth.listVersions();
			expect(fallen).toHaveLength(1);
			expect(fallen![0]).toMatchObject({
				text: "Hi\nOK",
				place: "Slide 3",
				deletedBy: { kind: "agent", agent: ada },
				changeId: change.id,
			});
			localDoc.destroy();
		} finally {
			s1.close();
		}

		// Case B: another owner window deleted the container (no agent changeId).
		const b = setup();
		const s2 = await openLive(b.device.client);
		try {
			const updates: Uint8Array[] = [];
			const localDoc = new Y.Doc();
			Y.applyUpdate(localDoc, Y.encodeStateAsUpdate(s2.doc));
			for (const ch of ["w", "o", "r", "d", "\n", "2"]) {
				const sv = Y.encodeStateVector(localDoc);
				localDoc.transact(() => {
					const t = textOf(localDoc);
					t.insert(t.length, ch);
				});
				updates.push(Y.encodeStateAsUpdate(localDoc, sv));
			}
			const delDoc = new Y.Doc();
			Y.applyUpdate(delDoc, Y.encodeStateAsUpdate(s2.doc));
			const delSv = Y.encodeStateVector(delDoc);
			delDoc.transact(() => delDoc.getMap("items").delete("c1"));
			const auth = b.backend.authority("doc");
			auth.applyOwnerUpdate(Y.encodeStateAsUpdate(delDoc, delSv));
			for (const u of updates) auth.applyOwnerUpdate(u);
			const { fallen } = auth.listVersions();
			expect(fallen).toHaveLength(1);
			expect(fallen![0]!.text).toBe("word\n2");
			expect(fallen![0]!.deletedBy).toEqual({ kind: "owner" });
			localDoc.destroy();
			delDoc.destroy();
		} finally {
			s2.close();
		}
	});

	it("names nobody as deletedBy when the log no longer has the deletion", async () => {
		const { backend, device } = setup();
		const session = await openLive(device.client);
		try {
			const localDoc = new Y.Doc();
			Y.applyUpdate(localDoc, Y.encodeStateAsUpdate(session.doc));
			const sv = Y.encodeStateVector(localDoc);
			localDoc.transact(() => textOf(localDoc).insert(0, "Orphaned "));
			const lateUpdate = Y.encodeStateAsUpdate(localDoc, sv);

			// Delete via owner, then force enough updates & compaction so the deletion is trimmed from the log.
			const delDoc = new Y.Doc();
			Y.applyUpdate(delDoc, Y.encodeStateAsUpdate(session.doc));
			const delSv = Y.encodeStateVector(delDoc);
			delDoc.transact(() => delDoc.getMap("items").delete("c1"));
			const auth = backend.authority("doc");
			auth.applyOwnerUpdate(Y.encodeStateAsUpdate(delDoc, delSv));
			// Advance past compaction (COMPACT_ENTRIES = 200) using real incremental updates so the log trims past the deletion.
			const bodyDoc = new Y.Doc();
			Y.applyUpdate(bodyDoc, Y.encodeStateAsUpdate(auth.doc));
			const incremental: Uint8Array[] = [];
			bodyDoc.on("update", (u: Uint8Array) => incremental.push(u));
			for (let i = 0; i < 205; i++) {
				bodyDoc.transact(() => bodyDoc.getText("body").insert(bodyDoc.getText("body").length, "x"));
				auth.applyOwnerUpdate(incremental.pop()!);
			}

			auth.applyOwnerUpdate(lateUpdate);
			const { fallen } = auth.listVersions();
			expect(fallen).toHaveLength(1);
			expect(fallen![0]!.text).toBe("Orphaned ");
			expect(fallen![0]!.deletedBy).toBeUndefined();
			localDoc.destroy();
			delDoc.destroy();
			bodyDoc.destroy();
		} finally {
			session.close();
		}
	});

	it("marks text above 64K characters as cut", async () => {
		const { backend, device } = setup();
		const session = await openLive(device.client);
		try {
			const localDoc = new Y.Doc();
			Y.applyUpdate(localDoc, Y.encodeStateAsUpdate(session.doc));
			const sv1 = Y.encodeStateVector(localDoc);
			localDoc.transact(() => textOf(localDoc).insert(0, "A".repeat(70_000)));
			const u1 = Y.encodeStateAsUpdate(localDoc, sv1);
			const sv2 = Y.encodeStateVector(localDoc);
			localDoc.transact(() => textOf(localDoc).insert(70_000, "MORE"));
			const u2 = Y.encodeStateAsUpdate(localDoc, sv2);

			backend.agent(ada).edit("doc", [{ op: "delete_item", id: "c1", label: "Slide 1" }]);
			const auth = backend.authority("doc");
			auth.applyOwnerUpdate(u1);
			auth.applyOwnerUpdate(u2);
			const { fallen } = auth.listVersions();
			expect(fallen).toHaveLength(1);
			expect(fallen![0]!.text.length).toBeLessThanOrEqual(64 * 1024);
			expect(fallen![0]!.text).toContain("cut");
			expect(fallen![0]!.text).not.toContain("MORE");
			localDoc.destroy();
		} finally {
			session.close();
		}
	});

	it("does not decode the log once per letter", async () => {
		const { backend, device } = setup();
		const session = await openLive(device.client);
		try {
			const auth = backend.authority("doc");
			const bodyDoc = new Y.Doc();
			Y.applyUpdate(bodyDoc, Y.encodeStateAsUpdate(auth.doc));
			for (let i = 0; i < 30; i++) {
				const sv = Y.encodeStateVector(bodyDoc);
				bodyDoc.transact(() => bodyDoc.getText("body").insert(bodyDoc.getText("body").length, "z"));
				auth.applyOwnerUpdate(Y.encodeStateAsUpdate(bodyDoc, sv));
			}

			const localDoc = new Y.Doc();
			Y.applyUpdate(localDoc, Y.encodeStateAsUpdate(auth.doc));
			const letters: Uint8Array[] = [];
			for (const ch of "twenty letters typed") {
				const sv = Y.encodeStateVector(localDoc);
				localDoc.transact(() => {
					const t = textOf(localDoc);
					t.insert(t.length, ch);
				});
				letters.push(Y.encodeStateAsUpdate(localDoc, sv));
			}

			backend.agent(ada).edit("doc", [{ op: "delete_item", id: "c1", label: "Slide 1" }]);
			const readLog = vi.spyOn((auth as unknown as { storage: { readLog: (n: number) => unknown } }).storage, "readLog");
			for (const u of letters) auth.applyOwnerUpdate(u);
			// Log is read ONCE (only for the first letter in that deleted place), NOT once per letter!
			expect(readLog).toHaveBeenCalledTimes(1);
			expect(auth.listVersions().fallen?.[0]?.text).toBe("twenty letters typed");
			localDoc.destroy();
			bodyDoc.destroy();
		} finally {
			session.close();
		}
	});

	it("starts a new line when origin is not the last kept letter (e.g. after a backspace)", async () => {
		const { backend, device } = setup();
		const session = await openLive(device.client);
		try {
			const localDoc = new Y.Doc();
			Y.applyUpdate(localDoc, Y.encodeStateAsUpdate(session.doc));
			const updates: Uint8Array[] = [];
			const capture = (fn: () => void) => {
				const sv = Y.encodeStateVector(localDoc);
				localDoc.transact(fn);
				updates.push(Y.encodeStateAsUpdate(localDoc, sv));
			};
			capture(() => textOf(localDoc).insert(textOf(localDoc).length, "a"));
			capture(() => textOf(localDoc).insert(textOf(localDoc).length, "b"));
			capture(() => textOf(localDoc).insert(textOf(localDoc).length, "c"));
			// Backspace deletes "c" in its own update, then typing "d" starts a new line.
			capture(() => textOf(localDoc).delete(textOf(localDoc).length - 1, 1));
			capture(() => textOf(localDoc).insert(textOf(localDoc).length, "d"));
			// And typing "e" right after "d" continues on the same line.
			capture(() => textOf(localDoc).insert(textOf(localDoc).length, "e"));

			backend.agent(ada).edit("doc", [{ op: "delete_item", id: "c1", label: "Slide 1" }]);
			const auth = backend.authority("doc");
			for (const u of updates) auth.applyOwnerUpdate(u);
			const { fallen } = auth.listVersions();
			expect(fallen).toHaveLength(1);
			expect(fallen![0]!.text).toBe("abc\nde");
			localDoc.destroy();
		} finally {
			session.close();
		}
	});

	it("records fallen words when an owner update arrives before its causal dependency from another client", async () => {
		const { backend, device } = setup();
		const session = await openLive(device.client);
		try {
			const clientA = new Y.Doc();
			const clientB = new Y.Doc();
			Y.applyUpdate(clientA, Y.encodeStateAsUpdate(session.doc));
			Y.applyUpdate(clientB, Y.encodeStateAsUpdate(session.doc));

			// Client A writes "FIRST", then Client B applies A's update and writes " SECOND" right after it.
			const svA = Y.encodeStateVector(clientA);
			clientA.transact(() => textOf(clientA).insert(textOf(clientA).length, "FIRST"));
			const updateA = Y.encodeStateAsUpdate(clientA, svA);

			Y.applyUpdate(clientB, updateA);
			const svB = Y.encodeStateVector(clientB);
			clientB.transact(() => textOf(clientB).insert(textOf(clientB).length, " SECOND"));
			const updateB = Y.encodeStateAsUpdate(clientB, svB);

			// Agent deletes slide c1; then updateB arrives at the server BEFORE updateA.
			backend.agent(ada).edit("doc", [{ op: "delete_item", id: "c1", label: "Slide 1" }]);
			const auth = backend.authority("doc");
			auth.applyOwnerUpdate(updateB);
			auth.applyOwnerUpdate(updateA);

			const text = (auth.listVersions().fallen ?? []).map((f) => f.text).join(" ");
			expect(text).toContain("FIRST");
			expect(text).toContain("SECOND");
			clientA.destroy();
			clientB.destroy();
		} finally {
			session.close();
		}
	});
});
