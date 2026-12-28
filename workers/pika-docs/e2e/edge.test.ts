/** Documents through the public address of the edge: `pnpm --filter @pika/docs-worker run test:e2e` (see `stack.ts`). */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { slidesModule } from "@pika/docs-slides";
import { typstModule, webModule } from "@pika/docs-source";
import { textModule } from "@pika/docs-text";
import type { AgentChange, AssetRef, DocAnchor, DocumentSession, DocumentSummary, DocumentTypeModule } from "@pika/documents";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ask, type Caller, clientOf, connectNode, handshake, joinNode, type Node, ownerToken, send, signIn, until } from "./people.ts";
import { FRAME_HTML, Stack } from "./stack.ts";

const DOCUMENTS = "/api/v1/documents";
const AGENT = "/api/node/agent/documents";
const ada = { sessionId: "session-ada", name: "Ada" };
const bob = { sessionId: "session-bob", name: "Bob" };

const stack = new Stack();
const tenant = (uid: string) => `${stack.origin}/u/${uid}`;
let owner: Caller;
let token: Caller;
let other: Caller;
let node: Node;
let readerNode: Node;
let otherNode: Node;

/** The port changes with every start, credentials do not. */
function rebase(): void {
	for (const who of [owner, token, other, node, readerNode, otherNode]) {
		who.base = tenant(new URL(who.base).pathname.split("/")[2]!);
		if (who.headers.origin) who.headers.origin = stack.origin;
	}
}

const sessions: DocumentSession[] = [];
async function open(who: Caller, id: string): Promise<DocumentSession> {
	const session = clientOf(who).open(id);
	sessions.push(session);
	await until(() => session.connection.get().state === "live", "a live document");
	return session;
}
const create = (who: Caller, type: string, source?: string, title = "Plan") =>
	clientOf(who).create({ type, title, idempotencyKey: randomUUID(), ...(source !== undefined && { source }) });
const agent = <T = Record<string, unknown>>(who: Caller, as: typeof ada, path: string, body: object) => ask<T>(who, "POST", AGENT + path, { agent: as, ...body });
const edit = (id: string, as: typeof ada, ...ops: object[]) =>
	agent<{ change: AgentChange; output: string }>(node, as, `/${id}/edit`, { turnId: "turn", requestId: randomUUID(), ops });
const read = async (id: string) => (await agent<{ content: string }>(node, ada, `/${id}/read`, {})).body.content;
/** Address and content of the text block that holds `needle`. */
async function block(id: string, needle: string): Promise<{ address: string; expected: string }> {
	for (const [, address, expected] of (await read(id)).matchAll(/^@(\S+) ~\S+\n([\s\S]*?)\n\n/gm)) if (expected!.includes(needle)) return { address: address!, expected: expected! };
	throw new Error(`no block with ${needle}`);
}
const exported = async (id: string, format: string) => (await send(owner, "GET", `${DOCUMENTS}/${id}/export?format=${format}`)).text();

beforeAll(async () => {
	await stack.start();
	owner = await signIn(tenant("alice"), stack.password);
	other = await signIn(tenant("bob"), stack.password);
	token = await ownerToken(owner);
	node = await joinNode(owner, "writer", { documentAccess: true });
	readerNode = await joinNode(owner, "reader", { readAccess: true });
	otherNode = await joinNode(other, "elsewhere", { documentAccess: true });
});
afterEach(({ task }) => {
	for (const session of sessions.splice(0)) session.close();
	if (task.result?.state === "fail") console.error(stack.output());
});
afterAll(() => stack.remove());

describe.each([["a cookie", () => owner], ["a pko_ token", () => token]])("an owner with %s", (_name, who) => {
	it("creates, lists, renames, exports, and deletes", async () => {
		const input = { type: "text", title: "First", idempotencyKey: randomUUID(), source: "# Hello\n" };
		const created = await ask<DocumentSummary>(who(), "POST", DOCUMENTS, input);
		expect(created).toMatchObject({ status: 201, body: { type: "text", title: "First" } });
		const { id } = created.body;
		const path = `${DOCUMENTS}/${id}`;
		const listed = await ask<{ items: DocumentSummary[] }>(who(), "GET", `${DOCUMENTS}?query=First&limit=5`);
		expect(listed.body.items.map((item) => item.id)).toContain(id);
		const renamed = await ask(who(), "PATCH", path, { title: "Ü & 1" });
		expect((await ask(who(), "GET", path)).body).toMatchObject({ title: "Ü & 1" });
		const versions = await ask<{ items: unknown[] }>(who(), "GET", `${path}/versions`);
		expect(versions.body.items).toBeInstanceOf(Array);
		const file = await ask(who(), "GET", `${path}/export?format=md`);
		expect(file.body).toBe("# Hello\n");
		const removed = await ask(who(), "DELETE", path);
		expect(removed).toMatchObject({ status: 204, body: "" });
		const gone = await ask(who(), "GET", path);
		expect(gone.status).toBe(404);
		for (const answer of [created, listed, renamed, versions, file, removed, gone]) {
			expect(answer.headers.get("cache-control")).toBe("no-store");
			expect(answer.headers.get("x-pika-req-id")).toBeTruthy();
		}
	});

	it("stores a file and gets it back as a harmless download", async () => {
		const { id } = await create(who(), "text");
		const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
		const hash = createHash("sha256").update(svg).digest("hex");
		const path = `${DOCUMENTS}/${id}/assets/${hash}`;
		const put = await ask(who(), "PUT", path, svg, { "content-type": "image/svg+xml" });
		expect(put).toMatchObject({ status: 200, body: { id: hash, size: svg.byteLength } });
		expect(put.headers.get("cache-control")).toBe("no-store");
		const got = await send(who(), "GET", path);
		expect(new Uint8Array(await got.arrayBuffer())).toEqual(svg);
		expect(Object.fromEntries(got.headers)).toMatchObject({
			"content-type": "image/svg+xml",
			"cache-control": "private, max-age=31536000, immutable",
			"content-disposition": "attachment",
			"content-security-policy": "default-src 'none'; sandbox",
			"x-content-type-options": "nosniff",
		});
	});

	it("serves a file of any type from a table as a download that no cache keeps, and refuses it elsewhere", async () => {
		const { id } = await create(owner, "table");
		const text = await create(owner, "text");
		const page = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
		const hash = createHash("sha256").update(page).digest("hex");
		const type = { "content-type": "application/octet-stream" };
		expect(await ask(owner, "PUT", `${DOCUMENTS}/${id}/assets/${hash}`, page, type)).toMatchObject({ status: 200, body: { id: hash, mimeType: type["content-type"] } });
		expect(await ask(owner, "PUT", `${DOCUMENTS}/${text.id}/assets/${hash}`, page, type)).toMatchObject({ status: 400 });
		const got = await send(owner, "GET", `${DOCUMENTS}/${id}/assets/${hash}`);
		expect(new Uint8Array(await got.arrayBuffer())).toEqual(page);
		expect(Object.fromEntries(got.headers)).toMatchObject({
			...type,
			"cache-control": "no-store",
			"content-disposition": "attachment",
			"content-security-policy": "default-src 'none'; sandbox",
			"x-content-type-options": "nosniff",
		});
	});
});

describe("editing together", () => {
	it("merges two live clients and an agent, and refuses an edit of text that changed", async () => {
		const { id } = await create(owner, "text", "one two three\n");
		const [a, b] = [await open(owner, id), await open(token, id)];
		const text = (s: DocumentSession) => s.doc.getText("source");
		const place = await block(id, "one two three");
		a.doc.transact(() => text(a).insert(0, "A "), a.localOrigin);
		b.doc.transact(() => text(b).insert(13, " B"), b.localOrigin);
		const edited = await edit(id, ada, { op: "replace_text", address: place.address, expected: "two", content: "TWO" });
		expect(edited).toMatchObject({ status: 200, body: { change: { status: "pending" } } });
		await Promise.all([a.flush(), b.flush()]);
		const merged = "A one TWO three B\n";
		await until(() => text(a).toString() === merged && text(b).toString() === merged, "both clients to agree");
		expect(await exported(id, "md")).toBe(merged);
		expect(a.changes.get()).toMatchObject([{ author: { agent: { name: "Ada", nodeId: node.id } } }]);

		const late = await edit(id, bob, { op: "replace", address: place.address, expected: place.expected, content: "mine" });
		expect(late).toMatchObject({ status: 409, body: { error: "conflict", details: { conflicts: [{ current: expect.stringContaining("one TWO three") }] } } });
		expect(await exported(id, "md")).toBe(merged);
	});
});

describe("the live handshake", () => {
	it("needs credentials, and with a cookie also the page's own origin", async () => {
		const { id } = await create(owner, "text");
		const live = `${DOCUMENTS}/${id}/live`;
		const { cookie } = owner.headers as { cookie: string };
		const anybody = { base: owner.base, headers: {} };
		expect(await handshake(owner, live)).toBe(101);
		expect(await handshake(token, live)).toBe(101);
		expect(await handshake({ ...anybody, headers: { cookie } }, live)).toBe(403);
		expect(await handshake(owner, live, { origin: "https://evil.example" })).toBe(403);
		expect(await handshake(anybody, live, { origin: stack.origin })).toBe(401);
		expect(await handshake({ ...other, base: owner.base }, live)).toBe(401);
		expect(await handshake(node, live)).toBe(403);
	});
});

describe("access", () => {
	it("refuses everybody without the right credentials", async () => {
		const { id } = await create(owner, "text", "secret\n");
		const nobody = { base: owner.base, headers: { origin: stack.origin } };
		const forged = { "x-pika-docs-scope": "owner", "x-pika-docs-auth": `v1.${Date.now()}.${"0".repeat(64)}` };
		for (const path of [DOCUMENTS, `${DOCUMENTS}/${id}`, `${DOCUMENTS}/${id}/export?format=md`]) {
			expect((await ask(nobody, "GET", path)).status, path).toBe(401);
			expect((await ask(nobody, "GET", path, undefined, forged)).status, path).toBe(401);
			// The credentials of the other tenant: at this address, and for this document at their own.
			expect((await ask({ ...other, base: owner.base }, "GET", path)).status, path).toBe(401);
			expect((await ask(node, "GET", path)).status, path).toBe(403);
		}
		expect((await ask(other, "GET", `${DOCUMENTS}/${id}`)).status).toBe(404);
		expect((await ask<{ items: unknown[] }>(other, "GET", DOCUMENTS)).body.items).toEqual([]);
		expect((await agent(otherNode, ada, `/${id}/read`, {})).status).toBe(404);
		expect((await agent({ ...otherNode, base: owner.base }, ada, `/${id}/read`, {})).status).toBe(401);
		expect((await agent(nobody, ada, `/${id}/read`, {})).status).toBe(401);
		expect((await agent(token, ada, `/${id}/read`, {})).status).toBe(401);
		expect((await agent(owner, ada, `/${id}/read`, {})).status).toBe(401);
		expect(await agent(readerNode, ada, `/${id}/read`, {})).toMatchObject({ status: 403, body: { error: "document_access_denied" } });
		expect((await ask(readerNode, "GET", AGENT)).status).toBe(403);
	});

	it("keeps the permission for documents apart from the one for sessions", async () => {
		const { id } = await create(owner, "text", "secret\n");
		const node = await joinNode(owner, "fresh", {});
		const tries = async () => {
			const list = await ask(node, "GET", AGENT);
			const reading = await agent(node, ada, `/${id}/read`, {});
			return [list.status, reading.status, (await ask(node, "GET", "/api/node/agent/sessions")).status];
		};
		const set = (access: object) => ask(owner, "PATCH", `/api/v1/nodes/${node.id}`, access);
		expect(await tries()).toEqual([403, 403, 403]);
		expect((await set({ readAccess: true })).body).toMatchObject({ readAccess: true, documentAccess: false });
		expect(await tries()).toEqual([403, 403, 200]);
		expect((await agent(node, ada, "", { type: "text", title: "No", idempotencyKey: "no" })).body).toMatchObject({ error: "document_access_denied" });
		await set({ documentAccess: true });
		expect(await tries()).toEqual([200, 200, 200]);
		await set({ readAccess: false });
		expect(await tries()).toEqual([200, 200, 403]);
		await set({ documentAccess: false });
		expect(await tries()).toEqual([403, 403, 403]);
	});

	it("ends live documents at once for whoever is signed out or revoked, and only for them", async () => {
		const { id } = await create(owner, "text", "open\n");
		const leaving = await signIn(tenant("alice"), stack.password);
		const revoked = await ownerToken(owner);
		const [stays, leaves, loses] = [await open(owner, id), await open(leaving, id), await open(revoked, id)];
		const out = (session: DocumentSession) => session.connection.get().state === "rejected";
		expect((await ask(leaving, "POST", "/api/v1/logout", {})).status).toBe(200);
		await until(() => out(leaves), "the signed-out window to end");
		expect(leaves.connection.get().error?.code).toBe("unauthorized");
		await until(() => stays.connection.get().state === "live" && loses.connection.get().state === "live", "the others to go on");
		expect((await ask(revoked, "DELETE", "/api/v1/auth/clients/self")).status).toBe(204);
		await until(() => out(loses), "the revoked client to end");
		await until(() => stays.connection.get().state === "live", "the owner to go on");
		stays.doc.transact(() => stays.doc.getText("source").insert(0, "still "), stays.localOrigin);
		await stays.flush();
		expect(await exported(id, "md")).toBe("still open\n");
	});

	it("disconnects one browser, all browsers and an owner client as each is revoked", async () => {
		const second = await signIn(tenant("bob"), stack.password);
		const clients = "/api/v1/auth/clients";
		const issued = await ask<{ id: string; token: string }>(other, "POST", clients, { name: "desktop" });
		expect(issued.status).toBe(201);
		const desktop = { base: other.base, headers: { authorization: `Bearer ${issued.body.token}` } };
		const { id } = await create(other, "text", "shared\n");
		const firstDoc = await open(other, id);
		const secondDoc = await open(second, id);
		const desktopDoc = await open(desktop, id);
		const path = "/api/v1/auth/sessions";
		const list = await ask<{ items: { current: boolean; id: string }[] }>(second, "GET", path);
		const current = list.body.items.find((item) => item.current)!;
		expect((await ask(other, "DELETE", `${path}/${current.id}`)).status).toBe(204);
		await until(() => secondDoc.connection.get().state === "rejected", "the deleted session to end");
		await until(
			() => firstDoc.connection.get().state === "live" && desktopDoc.connection.get().state === "live",
			"the other clients to reconnect",
		);
		expect((await ask(other, "POST", `${path}/revoke-all`, {})).status).toBe(200);
		await until(() => firstDoc.connection.get().state === "rejected", "all browser sessions to end");
		await until(() => desktopDoc.connection.get().state === "live", "the desktop client to reconnect");
		expect((await ask(desktop, "GET", DOCUMENTS)).status).toBe(200);
		other = await signIn(tenant("bob"), stack.password);
		expect((await ask(other, "DELETE", `${clients}/${issued.body.id}`)).status).toBe(204);
		await until(() => desktopDoc.connection.get().state === "rejected", "the revoked client to end");
	});

	it("does not let a client choose its scope", async () => {
		const { id } = await create(owner, "text", "x\n");
		const forged = { "x-pika-docs-scope": "owner", "x-pika-docs-auth": `v1.${Date.now()}.${"0".repeat(64)}` };
		// A node stays a node: an owner's action under its route does not exist, and its edits carry its own id.
		expect((await ask(node, "POST", `${AGENT}/${id}/commands`, { agent: ada, type: "rename", title: "Taken" }, forged)).status).toBe(404);
		const place = await block(id, "x");
		const body = { agent: { ...ada, nodeId: "claimed" }, turnId: "t", requestId: "r", ops: [{ op: "replace", ...place, content: "y" }] };
		const edited = await ask<{ change: AgentChange }>(node, "POST", `${AGENT}/${id}/edit`, body, { ...forged, "x-pika-docs-scope": "node:claimed" });
		expect(edited).toMatchObject({ status: 200, body: { change: { author: { agent: { nodeId: node.id } } } } });
		expect((await ask(owner, "GET", `${DOCUMENTS}/${id}`, undefined, { ...forged, "x-pika-docs-scope": "node:claimed" })).body).toMatchObject({ id, title: "Plan" });
	});

	it("has no public documents", async () => {
		const { id } = await create(owner, "text");
		for (const path of ["/api/public/documents", `/api/public/documents/${id}`]) expect((await ask(owner, "GET", path)).status).toBe(404);
	});

	it("refuses to write for another site", async () => {
		const input = { type: "text", title: "Evil", idempotencyKey: randomUUID() };
		expect((await ask(owner, "POST", DOCUMENTS, input, { origin: "https://evil.example" })).status).toBe(403);
		expect((await ask(owner, "POST", DOCUMENTS, input, { "sec-fetch-site": "cross-site" })).status).toBe(403);
		expect((await ask<{ items: unknown[] }>(owner, "GET", `${DOCUMENTS}?query=Evil`)).body.items).toEqual([]);
	});
});

describe("pages", () => {
	/** The headers `serve_document_frame` sets, read from its source so that they are written down only once. */
	function frameHeaders(): Record<string, string> {
		const source = readFileSync(join(import.meta.dirname, "../../../crates/pika-backend/src/ui.rs"), "utf8");
		const policy = /DOCUMENT_FRAME_POLICY: &str = "([^"]+)"/.exec(source)![1]!;
		const list = /fn serve_document_frame[\s\S]*?for \(name, value\) in \[([\s\S]*?)\n {4}\]/.exec(source)![1]!;
		const headers = [...list.matchAll(/\("([^"]+)", (?:"([^"]*)"|DOCUMENT_FRAME_POLICY)\)/g)].map(([, name, value]) => [name!, value ?? policy]);
		return { ...Object.fromEntries(headers), "content-type": "text/html; charset=utf-8" };
	}
	const TRANSPORT = ["connection", "content-encoding", "content-length", "date", "keep-alive", "transfer-encoding", "vary"];

	it("serves the frame of web documents with exactly its own headers", async () => {
		for (const base of [stack.origin, owner.base]) {
			const response = await fetch(`${base}/doc-frame.html`);
			expect(await response.text()).toBe(FRAME_HTML);
			const headers = Object.fromEntries([...response.headers].filter(([name]) => !TRANSPORT.includes(name)));
			expect(headers).toEqual(frameHeaders());
			expect(headers["connection-allowlist"]).toBe("()");
		}
	});

	it("keeps the policy of the app everywhere else", async () => {
		const response = await fetch(`${stack.origin}/`);
		expect(await response.text()).toContain("index of the test");
		expect(response.headers.get("content-security-policy")).toMatch(/^default-src 'self';.*frame-ancestors 'none'/);
		expect(response.headers.get("connection-allowlist")).toBeNull();
	});
});

describe("comments for an agent", () => {
	it("reach a connected node, and stay stored when nobody is there", async () => {
		const { id } = await create(owner, "text", "one two three\n");
		const session = await open(owner, id);
		const { change } = (await edit(id, ada, { op: "replace_text", address: (await block(id, "two")).address, expected: "two", content: "TWO" })).body;
		await until(() => session.changes.get().length === 1, "the change");
		const anchor = change.anchors[0] as DocAnchor;
		const comment = async (sessionId: string) => session.sendThreads({ threadIds: [session.createThread(anchor, "Why?").id], to: { sessionId, name: "Ada", nodeId: node.id } });

		expect((await comment(`unknown-${randomUUID()}`)).delivery).toBe("stored");

		const connection = await connectNode(node, ada.sessionId);
		const batch = await comment(ada.sessionId);
		expect(batch.delivery).toBe("announced");
		await until(() => connection.messages.length === 1, "the message on the node");
		expect(connection.messages[0]!.text).toContain(JSON.stringify(batch.id));
		const relayed = await ask(owner, "POST", "/api/v1/relay/messages", { to: ada.sessionId, text: "hello" });
		expect(relayed).toMatchObject({ status: 200, body: { status: "delivered" } });
		const seen = await agent<{ threads: { id: string }[] }>(node, ada, `/${id}/comments`, { batchId: batch.id });
		expect(seen).toMatchObject({ status: 200, body: { batch: { alreadyRead: false }, threads: [{ messages: [{ text: "Why?" }] }] } });

		await connection.close();
		await until(async () => (await ask<{ items: unknown[] }>(owner, "GET", "/api/v1/relay/sessions")).body.items.length === 0, "the node to be offline");
		const later = await comment(ada.sessionId);
		expect(later.delivery).toBe("stored");
		expect((await agent(node, ada, `/${id}/comments`, { batchId: later.id })).status).toBe(200);
	});
});

/** Per type: content with the word "Before", an edit of an agent that makes it "Now", and the export after that, unless it is not text. */
const TYPES: { module: DocumentTypeModule; format: string; source: string; ops: (id: string) => Promise<object[]>; after?: string }[] = [
	{
		module: textModule,
		format: "md",
		source: "# Title\n\nBefore &amp; after\n",
		ops: async (id) => [{ op: "replace_text", address: (await block(id, "Before")).address, expected: "Before", content: "Now" }],
		after: "# Title\n\nNow &amp; after\n",
	},
	{
		module: typstModule,
		format: "typ",
		source: "= Title\n\nBefore\n",
		ops: async () => [{ op: "replace", address: "main.typ", expected: "Before", content: "Now" }],
		after: "= Title\n\nNow\n",
	},
	{
		module: slidesModule,
		format: "pptx",
		source: JSON.stringify({ ops: [{ op: "add_slide", layout: "content", content: { title: "Before", body: "- One" } }] }),
		ops: async (id) => [{ op: "replace_text", id: /^(e_\S+) .*ph=title/m.exec(await read(id))![1], find: "Before", replace: "Now" }],
	},
	{
		module: webModule,
		format: "html",
		source: "<!doctype html><title>T</title><p>Before</p>\n",
		ops: async () => [{ op: "replace", expected: "<p>Before</p>", content: "<p>Now</p>" }],
		after: "<!doctype html><title>T</title><p>Now</p>\n",
	},
];

describe.each(TYPES)("a document of the type $module.type", ({ module, format, source, ops, after }) => {
	it("is created, read, edited by an agent, reverted, and exported", async () => {
		expect(module.exportFormats).toContain(format);
		const made = await agent<{ summary: DocumentSummary; help: string }>(node, ada, "", { type: module.type, title: "Made", source, idempotencyKey: randomUUID() });
		expect(made).toMatchObject({ status: 201, body: { summary: { type: module.type, lastAgent: { name: "Ada" } }, help: module.help } });
		const { id } = made.body.summary;
		expect(await read(id)).toContain("Before");
		const session = await open(owner, id);
		const edited = await edit(id, ada, ...(await ops(id)));
		expect(edited.status, JSON.stringify(edited.body)).toBe(200);
		const check = async (word: string, gone: string, text?: string) => {
			const content = await read(id);
			expect(content).toContain(word);
			expect(content).not.toContain(gone);
			const file = await send(owner, "GET", `${DOCUMENTS}/${id}/export?format=${format}`);
			expect(file.status).toBe(200);
			const bytes = Buffer.from(await file.arrayBuffer());
			// A PowerPoint file is a ZIP archive.
			if (text === undefined) expect(bytes.subarray(0, 2).toString()).toBe("PK");
			else expect(bytes.toString()).toBe(text);
		};
		await check("Now", "Before", after);
		const { change } = edited.body;
		await until(() => session.changes.get().some((item) => item.id === change.id), "the change at the owner");
		expect(await session.revertChange(change.id)).toEqual({ ok: true });
		await check("Before", "Now", after === undefined ? undefined : source);
		await until(() => session.changes.get()[0]?.status === "reverted", "the reverted state");
		expect((await ask(owner, "GET", `${DOCUMENTS}/${id}/export?format=nonsense`)).status).toBe(400);
	});

	if (module === typstModule || module === webModule) {
		it("takes an image that the agent uploaded", async () => {
			const { id } = await create(owner, module.type, module === webModule ? '<!doctype html><img src="assets/dot.png">' : source);
			const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
			const uploaded = await agent<AssetRef>(node, ada, `/${id}/assets`, { mimeType: "image/png", base64: png.toString("base64") });
			expect(uploaded).toMatchObject({ status: 200, body: { mimeType: "image/png", size: png.byteLength } });
			const { id: asset, mimeType, size } = uploaded.body;
			const added = await edit(id, ada, { op: "add_image", ...(module === webModule ? { name: "dot.png" } : { address: "dot.png" }), asset, mimeType, size });
			expect(added.status, JSON.stringify(added.body)).toBe(200);
			expect(await read(id)).toContain("dot.png");
			if (module === webModule) expect(await exported(id, "html")).toContain(`src="data:image/png;base64,${png.toString("base64")}"`);
			const got = await send(owner, "GET", `${DOCUMENTS}/${id}/assets/${asset}`);
			expect(Buffer.from(await got.arrayBuffer()).equals(png)).toBe(true);
		});
	}
});

describe("pictures for an agent", () => {
	it("come from the raster Worker, for a node with the permission only", async () => {
		const { id } = await create(owner, "slides", JSON.stringify({ ops: [{ op: "add_slide", layout: "content", content: { title: "Launch", body: "- One" } }] }));
		const address = /^(e_\S+) .*ph=title/m.exec(await read(id))![1];
		const path = `${AGENT}/${id}/picture?address=${address}&width=800`;
		const { status, body } = await ask<{ picture: { data: string; width: number; height: number; label: string; notes: string[] } }>(node, "GET", path);
		expect(status, JSON.stringify(body).slice(0, 500)).toBe(200);
		expect(body.picture).toMatchObject({ width: 800, height: 450, label: expect.stringMatching(/^Slide \d/), notes: [] });
		const png = Buffer.from(body.picture.data, "base64");
		expect(png.subarray(1, 4).toString()).toBe("PNG");
		expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([800, 450]);
		expect((await ask(readerNode, "GET", path)).status).toBe(403);
	});
});

/** These restart the Workers, so they come last. */
describe("other runs on the same state", () => {
	it("keep documents, files, comments, and credentials", async () => {
		const { id } = await create(owner, "text", "kept\n", "Kept");
		const session = await open(owner, id);
		const asset = await session.assets.upload(new TextEncoder().encode("png"), "image/png");
		const { change } = (await edit(id, ada, { op: "replace", ...(await block(id, "kept")), content: "still here" })).body;
		await until(() => session.changes.get().length === 1, "the change");
		const thread = session.createThread(change.anchors[0]!, "Remember this");
		await session.flush();
		session.close();
		await stack.stop();
		await stack.start();
		rebase();
		const again = await open(owner, id);
		expect(again.doc.getText("source").toString()).toBe("still here\n");
		expect(again.threads.get()).toMatchObject([{ id: thread.id, messages: [{ text: "Remember this" }] }]);
		expect(Buffer.from((await again.assets.get(asset.id)).bytes).toString()).toBe("png");
		expect(await again.revertChange(change.id)).toEqual({ ok: true });
		expect(await exported(id, "md")).toBe("kept\n");
		expect((await clientOf(token).list({ query: "Kept" })).items.map((item) => item.id)).toEqual([id]);
	});

	it("say so when documents are off, the binding is missing, or the page of the frame is", async () => {
		const features = async () => (await ask<{ features: string[] }>(owner, "GET", "/api/health")).body.features;
		expect(await features()).toContain("documents");

		await stack.stop();
		stack.removeFramePage();
		await stack.start({ enabled: true, bound: false });
		rebase();
		expect(await ask(owner, "GET", DOCUMENTS)).toMatchObject({ status: 503, body: { error: "unavailable" } });
		const missing = await ask(owner, "GET", "/doc-frame.html");
		expect(missing.status).toBe(404);
		expect(missing.body).toEqual({ error: "not_found" });

		await stack.stop();
		await stack.start({ enabled: false, bound: true });
		rebase();
		expect(await features()).not.toContain("documents");
		for (const who of [owner, { base: owner.base, headers: {} }]) {
			expect(await ask(who, "GET", DOCUMENTS)).toMatchObject({ status: 404, body: { error: "documents_disabled" } });
		}
	});
});
