import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { initDeck, readDeck, runOps as slideOps } from "@pika/docs-slides";
import { initDiagram, runOps } from "@pika/docs-diagram";
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { documentsArchitecture } from "../../../packages/docs-diagram/src/sample.ts";
import type { PictureAnswer, PictureRequest } from "../src/client.ts";
import { Drawer } from "../src/draw.ts";

const file = (path: string): Uint8Array => new Uint8Array(readFileSync(new URL(`../${path}`, import.meta.url)));
const loaded: string[] = [];
let drawer: Drawer;
beforeAll(() => {
	const wasm = file("src/engine.wasm") as BufferSource;
	drawer = new Drawer(new WebAssembly.Module(wasm), async (name) => {
		loaded.push(name);
		return file(`fonts/${name}`);
	});
});

const state = (make: (doc: Y.Doc) => void): Uint8Array => {
	const doc = new Y.Doc();
	make(doc);
	return Y.encodeStateAsUpdate(doc);
};
const deck = (ops: Parameters<typeof slideOps>[1]): Uint8Array => state((doc) => (initDeck(doc), slideOps(doc, ops)));
const figure = (ops: Parameters<typeof runOps>[1]): Uint8Array => state((doc) => (initDiagram(doc), runOps(doc, ops)));
const good = async (request: Omit<PictureRequest, "images"> & Partial<PictureRequest>) => {
	const answer = await drawer.draw({ images: [], ...request });
	if (!answer.ok) throw new Error(answer.message);
	// For looking at: PICTURES=/tmp/x npm test
	if (process.env.PICTURES) {
		mkdirSync(process.env.PICTURES, { recursive: true });
		writeFileSync(`${process.env.PICTURES}/${answer.label.replace(/[^\p{L}\p{N}]+/gu, "-")}.png`, answer.png);
	}
	return answer as Extract<PictureAnswer, { ok: true }>;
};
/** A white PNG of any size, which is a small file however many pixels it has. */
function png(w: number, h: number): Uint8Array {
	const crcTable = Array.from({ length: 256 }, (_, i) => {
		let c = i;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		return c >>> 0;
	});
	const crc = (bytes: Uint8Array): number => {
		let c = 0xffffffff;
		for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (name: string, data: Uint8Array): Buffer => {
		const body = Buffer.concat([Buffer.from(name, "latin1"), data]);
		const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
		size.writeUInt32BE(data.length);
		sum.writeUInt32BE(crc(body));
		return Buffer.concat([size, body, sum]);
	};
	const head = Buffer.alloc(13);
	head.writeUInt32BE(w, 0);
	head.writeUInt32BE(h, 4);
	head.set([8, 0, 0, 0, 0], 8);
	const rows = Buffer.alloc((w + 1) * h, 255);
	for (let y = 0; y < h; y += 1) rows[y * (w + 1)] = 0;
	return new Uint8Array(
		Buffer.concat([
			Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
			chunk("IHDR", head),
			chunk("IDAT", deflateSync(rows)),
			chunk("IEND", new Uint8Array()),
		]),
	);
}

describe("pictures", () => {
	it("draw Chinese with the few parts of the font that it needs", async () => {
		loaded.length = 0;
		const answer = await good({
			type: "slides",
			state: deck([
				{
					op: "add_slide",
					as: "$s",
					layout: "content",
					content: { title: "中文同样是一等公民", body: "- 直接在幻灯片上输入\n- 标点不会出现在行首，**粗体**与 `pika-node`" },
				},
			]),
			address: undefined,
			width: 1280,
		});
		expect(answer).toMatchObject({ width: 1280, height: 720, missing: [], missingFamilies: [] });
	});
	it("draw a slide by the address of something on it", async () => {
		const doc = new Y.Doc();
		initDeck(doc);
		const { created } = slideOps(doc, [
			{ op: "add_slide", as: "$s", layout: "content", content: { title: "第二页：架构", body: "云端文档，离线可编辑" } },
		]);
		loaded.length = 0;
		const on = readDeck(doc).slides.find((slide) => slide.id === created.$s)!.elements[0]!.id;
		const answer = await good({ type: "slides", state: Y.encodeStateAsUpdate(doc), address: on });
		expect(answer).toMatchObject({ label: "Slide 2 · 第二页：架构", missing: [] });
		const chinese = loaded.filter((name) => name.startsWith("noto"));
		expect(chinese.length).toBeGreaterThan(0);
		expect(chinese.reduce((sum, name) => sum + file(`fonts/${name}`).length, 0)).toBeLessThan(1_500_000);
	});
	it("draw a figure that an agent described", async () => {
		const answer = await good({ type: "diagram", state: figure(documentsArchitecture), width: 1600 });
		expect(answer).toMatchObject({ label: "Page 1", missing: [], missingFamilies: [], unreadableImages: [] });
		expect(Math.max(answer.width, answer.height)).toBeLessThanOrEqual(2048);
	});
	it("name the characters that no font has", async () => {
		expect((await good({ type: "diagram", state: figure([{ op: "add", nodes: [{ text: "ok 𓀀" }] }]) })).missing).toEqual(["𓀀"]);
	});
	it("refuse what they cannot draw, in words", async () => {
		const one = figure([{ op: "add", nodes: [{ text: "x" }] }]);
		expect(await drawer.draw({ type: "diagram", state: one, address: "e_none", images: [] })).toMatchObject({
			ok: false,
			code: "address_not_found",
		});
		expect(await drawer.draw({ type: "diagram", state: one, width: 9000, images: [] })).toMatchObject({
			ok: false,
			code: "invalid_request",
		});
		expect(await drawer.draw({ type: "text" as never, state: one, images: [] })).toMatchObject({ ok: false, code: "invalid_request" });
		expect(
			await drawer.draw({
				type: "diagram",
				state: one,
				images: [{ id: "a", mimeType: "image/png", bytes: new Uint8Array(17 * 1024 * 1024) }],
			}),
		).toMatchObject({ ok: false, code: "too_large" });
		await good({ type: "diagram", state: one });
	});
	it("leave out an image with too many pixels, and say so", async () => {
		const [small, huge] = [png(2800, 2800), png(9000, 9000)];
		expect(huge.length).toBeLessThan(200_000);
		const withImages = figure([
			{
				op: "add",
				nodes: [
					{ shape: "image", asset: "small", w: 200, h: 200 },
					{ shape: "image", asset: "huge", w: 200, h: 200 },
				],
			},
		]);
		const answer = await good({
			type: "diagram",
			state: withImages,
			images: [
				{ id: "small", mimeType: "image/png", bytes: small },
				{ id: "huge", mimeType: "image/png", bytes: huge },
			],
		});
		expect(answer.unreadableImages).toEqual(["huge"]);
	});
	it("come out one after the other, and stay within memory", async () => {
		const image = png(2900, 2900);
		const states = Array.from({ length: 12 }, (_, i) =>
			figure([{ op: "add", nodes: [{ shape: "image", asset: "a", w: 300, h: 300 }, { text: `图 ${i}` }] }]),
		);
		const answers = await Promise.all(
			states.map((entry) =>
				good({ type: "diagram", state: entry, width: 2048, images: [{ id: "a", mimeType: "image/png", bytes: image }] }),
			),
		);
		expect(answers.every((answer) => answer.unreadableImages.length === 0 && answer.missingFamilies.length === 0)).toBe(true);
		console.log(`largest memory of the engine: ${Math.round(drawer.peak / 1024 / 1024)} MiB`);
		expect(drawer.peak).toBeLessThan(80 * 1024 * 1024);
	});

	it("draws maths, with signs that no text font has", async () => {
		const maths = "$\\forall x \\in \\mathbb{R}: \\sum_{i} \\frac{x_i^2}{2} \\le \\alpha \\Rightarrow \\nabla f \\to \\infty$";
		const answer = await good({ type: "diagram", state: figure([{ op: "add", nodes: [{ as: "$a", text: maths }] }]) });
		expect(answer.missing).toEqual([]);
		expect(loaded.some((name) => name.startsWith("noto-sans-math"))).toBe(true);
	});

	it("never passes the longest side, whatever the shape of the figure", async () => {
		for (let h = 500; h < 1100; h += 37) {
			const state = figure([{ op: "add", nodes: [{ shape: "rect", x: 0, y: 0, w: 251, h }] }]);
			const { width, height } = await good({ type: "diagram", state });
			expect(Math.max(width, height), `${width} x ${height}`).toBeLessThanOrEqual(2048);
			expect(height).toBeGreaterThan(2040);
		}
	});
});
