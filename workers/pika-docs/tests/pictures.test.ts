import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { fromBase64 } from "@pika/documents";
import { HEADER_AUTH, HEADER_SCOPE, sign } from "../src/auth.ts";
import type { Env } from "../src/env.ts";
import { PICTURE_PNG_BYTES, type Picture, takePicture } from "../src/pictures.ts";

const bindings = env as unknown as Env;
const worker = (exports as unknown as { default: Fetcher }).default;
const SECRET = "test-secret-of-this-suite";
const NODE = "node:node_1";

let tenants = 0;
const newTenant = () => `pictures-${++tenants}`;
async function call(uid: string, scope: string, path: string, method = "GET", body?: object): Promise<{ status: number; body: any }> {
	const url = new URL(`https://pika-docs.internal/u/${uid}${path}`);
	const auth = await sign(SECRET, { uid, scope, method, target: url.pathname + url.search, timestampMs: Date.now() });
	const response = await worker.fetch(new Request(url, { method, headers: { [HEADER_SCOPE]: scope, [HEADER_AUTH]: auth }, ...(body && { body: JSON.stringify(body) }) }));
	return { status: response.status, body: await response.json() };
}
async function create(uid: string, type: string, ops?: object[]): Promise<string> {
	const input = { type, title: "Deck", idempotencyKey: crypto.randomUUID(), ...(ops && { source: JSON.stringify({ ops }) }) };
	const { status, body } = await call(uid, "owner", "/documents", "POST", input);
	expect(status, JSON.stringify(body)).toBe(201);
	return body.id;
}
const agent = { sessionId: "s", name: "Ada" };
async function upload(uid: string, id: string, bytes: Uint8Array): Promise<string> {
	const added = await call(uid, NODE, `/documents/${id}/assets`, "POST", { agent, mimeType: "image/png", base64: Buffer.from(bytes).toString("base64") });
	expect(added.status).toBe(200);
	return added.body.id;
}
const asked = ({ label }: Picture) => JSON.parse(label) as { type: string; state: boolean; address?: string; images: [string, string, number][] };

it("gives an agent a picture of a diagram with its images, narrower until it fits", async () => {
	const uid = newTenant();
	const id = await create(uid, "diagram");
	const asset = await upload(uid, id, new Uint8Array(1234));
	const gone = "0".repeat(64);
	const ops = [{ op: "add", nodes: [asset, gone].map((entry) => ({ shape: "image", asset: entry, w: 100, h: 100 })) }];
	const edited = await call(uid, NODE, `/documents/${id}/edit`, "POST", { agent, turnId: "t", requestId: "r", ops });
	expect(edited.status, JSON.stringify(edited.body)).toBe(200);

	const { status, body } = await call(uid, NODE, `/documents/${id}/picture?width=2048`);
	expect(status).toBe(200);
	const picture = body.picture as Picture;
	expect(asked(picture)).toEqual({ type: "diagram", state: true, images: [[asset, "image/png", 1234]] });
	expect(picture).toMatchObject({ mimeType: "image/png", notes: [] });
	expect(picture.width).toBeGreaterThan(800);
	expect(fromBase64(picture.data)).toHaveLength(picture.width ** 2);
	expect(picture.width ** 2).toBeLessThanOrEqual(PICTURE_PNG_BYTES);

	const small = await takePicture(bindings, { uid, documentId: id, maxBytes: 100_000 });
	expect(small.width ** 2).toBeLessThanOrEqual(100_000);
	await expect(takePicture(bindings, { uid, documentId: id, maxBytes: 1_000 })).rejects.toMatchObject({ code: "too_large" });
});

it("takes the slide of an address, and refuses one that does not exist", async () => {
	const uid = newTenant();
	const id = await create(uid, "slides", [{ op: "add_slide", as: "$s", layout: "content", content: { title: "Two", body: "x" } }]);
	const read = await call(uid, NODE, `/documents/${id}/read`, "POST", { agent });
	const address = /\bs_[\w-]+/.exec(read.body.content)?.[0];
	expect(address, read.body.content).toBeDefined();
	expect(asked((await call(uid, NODE, `/documents/${id}/picture?address=${address}`)).body.picture)).toMatchObject({ type: "slides", address });
	expect(await call(uid, NODE, `/documents/${id}/picture?address=s_none`)).toMatchObject({ status: 422, body: { error: "address_not_found" } });
	expect(await call(uid, NODE, `/documents/${id}/picture?width=abc`)).toMatchObject({ status: 400, body: { error: "invalid_request" } });
});

it("notes what the picture lacks", async () => {
	const uid = newTenant();
	const id = await create(uid, "diagram");
	const { notes } = await takePicture(bindings, { uid, documentId: id, width: 700 });
	expect(notes).toHaveLength(3);
	expect(notes[0]).toContain("𓀀 𓀁");
	expect(notes[1]).toContain("georgia");
	expect(notes[2]).toContain("broken");
});

it("leaves out images beyond 16 MiB, and names them", async () => {
	const uid = newTenant();
	const id = await create(uid, "diagram");
	const assets: string[] = [];
	for (const fill of [1, 2, 3]) assets.push(await upload(uid, id, new Uint8Array(6 * 1024 * 1024).fill(fill)));
	const ops = [{ op: "add", nodes: assets.map((asset) => ({ shape: "image", asset, w: 100, h: 100 })) }];
	expect((await call(uid, NODE, `/documents/${id}/edit`, "POST", { agent, turnId: "t", requestId: "r", ops })).status).toBe(200);
	const picture = await takePicture(bindings, { uid, documentId: id });
	expect(asked(picture).images.map(([image]) => image)).toEqual(assets.slice(0, 2));
	expect(picture.notes).toEqual([expect.stringContaining(assets[2]!)]);
});

it("says why there is no picture", async () => {
	const uid = newTenant();
	const [text, diagram] = [await create(uid, "text"), await create(uid, "diagram")];
	expect(await call(uid, NODE, `/documents/${text}/picture`)).toMatchObject({ status: 422, body: { error: "unsupported_type", message: expect.stringContaining("type text") } });
	expect(await call(uid, NODE, `/documents/${diagram}/picture?width=666`)).toMatchObject({ status: 503, body: { error: "unavailable", message: "The picture could not be drawn" } });
	await expect(takePicture({ ...bindings, PIKA_RASTER: undefined }, { uid, documentId: diagram })).rejects.toMatchObject({ code: "unavailable", message: expect.stringContaining("no service") });
});

it("is for whoever may read the document", async () => {
	const [uid, other] = [newTenant(), newTenant()];
	const id = await create(uid, "diagram");
	expect((await call(uid, "conversation:c_1", `/documents/${id}/picture`)).status).toBe(200);
	expect((await call(other, NODE, `/documents/${id}/picture`)).status).toBe(404);
	expect((await call(uid, NODE, `/documents/${id}/picture/x`)).status).toBe(404);
	const target = `/u/${uid}/documents/${id}/picture`;
	const response = await worker.fetch(`https://pika-docs.internal${target}`, { headers: { [HEADER_SCOPE]: NODE } });
	expect(response.status).toBe(401);
	await response.text();
});

it.each([NODE, "conversation:c_1"])("runs one script and draws only committed slides from %s", async (scope) => {
	const uid = newTenant();
	const create = await call(uid, scope, "/documents", "POST", { agent, type: "slides", title: "Pilot", scripts: true, idempotencyKey: crypto.randomUUID() });
	expect(create.status, JSON.stringify(create.body)).toBe(201);
	expect(create.body.help).toContain("document_script");
	const base = "/documents/" + create.body.summary.id;
	const post = (script: string, args = {}) => call(uid, scope, base + "/script", "POST", {
		agent, turnId: "turn_1", requestId: crypto.randomUUID(), script, seen: create.body.seen, data: "Progress", ...args,
	});
	const script = 'const s = doc.addSlide({ layout:"heading", title:data }); show(s); return s.id';
	const preview = await post(script, { dryRun: true });
	expect(preview.body).toMatchObject({ status: "preview", pictures: [] });
	const applied = await post(script);
	expect(applied.status, JSON.stringify(applied.body).slice(0, 300)).toBe(200);
	expect(applied.body.status).toBe("applied");
	expect(applied.body.pictures).toHaveLength(1);
	expect(asked(applied.body.pictures[0])).toMatchObject({ type: "slides", address: applied.body.result.value });
	expect((await post(script)).body).toMatchObject({ status: "replayed", changeId: applied.body.changeId });
	expect((await post('doc.addSlide({layout:"blank"}); while(true){}')).status).toBe(413);
	expect((await post("return doc.slides.length")).body.result.value).toBe(2);
	const typed = await call(uid, scope, base + "/read", "POST", { agent, scripts: true, options: { help: "grid" } });
	expect(typed.body.help).toContain("interface Slide");
	expect(typed.body.seen).toBeUndefined();
});

it.each([NODE, "conversation:c_1"])("routes a scripted diagram edit and reads the committed page from %s", async (scope) => {
	const uid = newTenant();
	const created = await call(uid, scope, "/documents", "POST", { agent, type: "diagram", title: "Pipeline", scripts: true, idempotencyKey: crypto.randomUUID() });
	expect(created.status, JSON.stringify(created.body)).toBe(201);
	expect(created.body.help).toContain("p.graph");
	const path = `/documents/${created.body.summary.id}/script`;
	const post = (script: string, seen = created.body.seen) => call(uid, scope, path, "POST", {
		agent, turnId: "turn_1", requestId: crypto.randomUUID(), script, seen,
	});
	const add = 'const a=doc.addNode({text:"Agent"});const b=doc.addNode({text:"Store"});doc.connect(a,b);show(a);return a.id';
	const first = await post(add);
	expect(first.status, JSON.stringify(first.body).slice(0, 300)).toBe(200);
	expect(first.body.status).toBe("applied");
	expect(asked(first.body.pictures[0])).toMatchObject({ type: "diagram", address: first.body.result.places[0].id });
	expect((await post(add)).body).toMatchObject({ status: "replayed", changeId: first.body.changeId });
	const split = await post('doc.edge("Agent","Store").split(doc.addNode({text:"Cache"}));return [doc.nodes.length,doc.edges.length]', first.body.seen);
	expect(split.body).toMatchObject({ status: "applied", result: { value: [3, 2] } });
	const read = await post('show(doc.page());return doc.nodes.length', split.body.seen);
	expect(read.body).toMatchObject({ status: "read", result: { value: 3 } });
	expect(asked(read.body.pictures[0]).type).toBe("diagram");
});

it.each([NODE, "conversation:c_1"])("runs a single reversible table transaction from %s", async (scope) => {
	const uid = newTenant();
	const created = await call(uid, scope, "/documents", "POST", { agent, type: "table", title: "Order log", scripts: true, idempotencyKey: crypto.randomUUID() });
	expect(created.status, JSON.stringify(created.body)).toBe(201);
	expect(created.body.help).toContain("doc.rows");
	expect(created.body.seen).toEqual(expect.any(Number));
	const base = "/documents/" + created.body.summary.id;
	const data = "Item,SKU,Qty,Price\nTea,0001,2,5\nSugar,0002,3,4";
	const post = (script: string, args = {}) => call(uid, scope, base + "/script", "POST", {
		agent, turnId: "turn_1", requestId: crypto.randomUUID(), script, seen: created.body.seen, data, ...args,
	});
	const add = `
		doc.importCsv(data,{types:{Item:"text",SKU:"text",Qty:"number",Price:"number"}});
		doc.addColumn({name:"Amount",type:"number"});
		doc.rows.update(row=>({Amount:row.get("Qty")*row.get("Price")}));
		return doc.rows.summarize({count:true,sum:"Amount"})`;
	const inspected = await post(add, { dryRun: true });
	expect(inspected.body).toMatchObject({ status: "preview", result: { value: { count: 2, sum: 22 } } });
	const failed = await post(add, { data: data + "\nCoffee,0003,four,1" });
	expect(failed.status).toBeGreaterThanOrEqual(400);
	expect((await post("return doc.rows.summarize({count:true})")).body.result.value).toMatchObject({ count: 0 });
	const applied = await post(add, { summary: "Calculate the two order totals." });
	expect(applied.status, JSON.stringify(applied.body).slice(0, 400)).toBe(200);
	expect(applied.body).toMatchObject({ status: "applied", result: { inserted: 2, value: { count: 2, sum: 22 } } });
	expect((await post(add)).body).toMatchObject({ status: "replayed", changeId: applied.body.changeId });
	const read = await post('return doc.rows.take(10).map(r=>[r.get("SKU"),r.get("Amount")])', { seen: applied.body.seen });
	expect(read.body).toMatchObject({ status: "read", result: { value: [["0001", 10], ["0002", 12]] } });
});
