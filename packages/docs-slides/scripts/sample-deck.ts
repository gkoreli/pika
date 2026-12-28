/** Builds the sample deck through the agent interface and writes it as SVG and PPTX: `node scripts/sample-deck.ts <dir>`. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createMemoryDocuments } from "@pika/documents/memory";
import { readDeck, slideMarkup, slidesModule } from "../src/index.ts";
import { pikaDeck } from "../src/sample.ts";

const dir = process.argv[2];
if (!dir) throw new Error("Usage: node scripts/sample-deck.ts <output directory>");
mkdirSync(dir, { recursive: true });
const icon = readFileSync(new URL("../../../assets/pika-icon.png", import.meta.url));

const documents = createMemoryDocuments({ modules: [slidesModule] });
const { id } = await documents.client.create({ type: "slides", title: "Pika", idempotencyKey: "sample" });
const session = documents.client.open(id);
await new Promise<void>((resolve) => {
	if (session.connection.get().state === "live") resolve();
	else session.connection.subscribe(() => session.connection.get().state === "live" && resolve());
});
const asset = await session.assets.upload(new Uint8Array(icon), "image/png");
const agent = documents.agent({ sessionId: "sample", name: "Sample" });
const first = readDeck(session.doc).slides[0]!.id;
console.log(agent.edit(id, pikaDeck(asset.id)).output);
const base = agent.read(id, { address: first }).content.match(new RegExp(`slide ${first} .* rev=(\\S+)`))![1]!;
console.log(agent.edit(id, [{ op: "delete_slide", slide: first, base }]).change.summary);
await session.flush();

const image = `data:image/png;base64,${icon.toString("base64")}`;
const deck = readDeck(session.doc);
deck.slides.forEach((slide, i) =>
	writeFileSync(`${dir}/slide-${String(i + 1).padStart(2, "0")}.svg`, slideMarkup(deck, slide, { asset: () => image, width: 1280 })),
);
const { bytes } = await slidesModule.export(session.doc, "pptx", session.assets);
writeFileSync(`${dir}/pika.pptx`, bytes);
writeFileSync(`${dir}/deck.txt`, agent.read(id).content);
console.log(`${deck.slides.length} slides, pptx ${bytes.length} bytes`);
session.close();
