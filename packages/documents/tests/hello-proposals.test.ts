/** `hello` says whether proposals wait. The field is optional: servers without it, and clients that do not know it, work as before. */
import { expect, it } from "vitest";
import { DocumentAuthority } from "../src/authority.ts";
import { createMemoryLocalStore } from "../src/browser.ts";
import { createDocumentsClient } from "../src/documents-client.ts";
import { DocumentHub, type HubConnection } from "../src/hub.ts";
import type { ProposalRef } from "../src/index.ts";
import type { DocumentsRemote } from "../src/remote.ts";
import { createMemoryStorage } from "../src/storage.ts";
import { createTestModule } from "../src/testing.ts";

type Data = string | Uint8Array;
const until = (check: () => unknown) => expect.poll(check).toBeTruthy();

/** `sent`: what the server sends arrives as this makes it. */
function serve(sent: (data: Data) => Data = (data) => data) {
	const connections = new Set<HubConnection>();
	const hellos: Record<string, unknown>[] = [];
	const hub: DocumentHub = new DocumentHub({ authority: () => authority, connections: () => connections, now: Date.now });
	const authority: DocumentAuthority = DocumentAuthority.create(
		{ storage: createMemoryStorage(), module: createTestModule(), now: Date.now, emit: (event) => hub.publish(event) },
		{ id: "doc", title: "Plan", source: "one two three" },
	);
	const remote = {
		connect(_id, handlers) {
			const connection: HubConnection = {
				clientId: undefined,
				send: (data) => {
					const arrived = sent(data);
					if (typeof arrived === "string" && JSON.parse(arrived).t === "hello") hellos.push(JSON.parse(arrived));
					queueMicrotask(() => handlers.onMessage(arrived));
				},
				close: () => {},
			};
			connections.add(connection);
			queueMicrotask(() => handlers.onOpen());
			return { send: (data) => queueMicrotask(() => hub.receive(connection, data)), close: () => void connections.delete(connection) };
		},
	} as Partial<DocumentsRemote> as DocumentsRemote;
	const propose = () => {
		authority.execute({ type: "agent.writes", mode: "review" });
		authority.applyAgentEdit({
			agent: { sessionId: "ada", name: "Ada" },
			turnId: "turn",
			changeId: "call",
			ops: [{ op: "replace", expected: "two", content: "second" }],
		});
	};
	return { authority, remote, hellos, propose };
}
const withoutField = (data: Data): Data => {
	if (typeof data !== "string") return data;
	const { hasOpenProposals: _, ...message } = JSON.parse(data);
	return JSON.stringify(message);
};

it("is left out when no proposal waits, and is all that a waiting one adds to hello", async () => {
	const { remote, hellos, propose } = serve();
	const open = async () => {
		const session = createDocumentsClient({ remote, local: createMemoryLocalStore() }).open("doc");
		await until(() => session.connection.get().state === "live");
		return session;
	};
	const before = await open();
	propose();
	const after = await open();
	expect([before.openedWithCards, after.openedWithCards]).toEqual([false, true]);
	const [first, second] = hellos;
	expect(first).not.toHaveProperty("hasOpenProposals");
	expect(second).toHaveProperty("hasOpenProposals", true);
	expect(Object.keys(second!).filter((key) => key !== "hasOpenProposals").sort()).toEqual(Object.keys(first!).sort());
	before.close();
	after.close();
});

it.each([
	["a server that sends it", undefined, true],
	["an older server that does not", withoutField, false],
])("shows and decides a proposal with %s", async (_name, sent, openedWithCards) => {
	const { authority, remote, propose } = serve(sent);
	propose();
	const session = createDocumentsClient({ remote, local: createMemoryLocalStore() }).open("doc");
	await until(() => session.review!.entries.get().length === 1);
	expect(session.openedWithCards).toBe(openedWithCards);
	const { id, revision, status } = session.review!.entries.get()[0]!.edit;
	expect(status).toBe("open");
	const decision = await session.review!.decide("accept", [{ id, revision } satisfies ProposalRef]);
	expect(decision.left).toEqual([]);
	await until(() => session.doc.getText("body").toString() === "one second three");
	expect(authority.doc.getText("body").toString()).toBe("one second three");
	session.close();
});
