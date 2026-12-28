import { elementsIn, parseXml, textIn, type XmlNode } from "./xml.ts";

/** Pages of a draw.io file, plain or compressed. The format: https://www.drawio.com/docs/reference/file-format/ */

/** Far above any figure, and far below what a small file can blow up to. */
const LARGEST = 64 * 1024 * 1024;

async function pipe(bytes: Uint8Array, through: CompressionStream | DecompressionStream): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = new Blob([bytes as Uint8Array<ArrayBuffer>])
		.stream()
		.pipeThrough(through as ReadableWritablePair<Uint8Array, Uint8Array<ArrayBuffer>>)
		.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > LARGEST) {
			await reader.cancel();
			throw new Error("A page of the file is larger than 64 MB");
		}
		chunks.push(value);
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
}

export function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}
export const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text.replace(/\s+/g, "")), (c) => c.charCodeAt(0));

export const packPage = async (xml: string): Promise<string> =>
	toBase64(await pipe(new TextEncoder().encode(encodeURIComponent(xml)), new CompressionStream("deflate-raw")));
export async function unpackPage(text: string): Promise<string> {
	try {
		return decodeURIComponent(new TextDecoder().decode(await pipe(fromBase64(text), new DecompressionStream("deflate-raw"))));
	} catch (error) {
		throw new Error(`A compressed page of the file cannot be read: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export interface RawPage {
	name: string;
	model: XmlNode;
}

export async function readPages(source: string): Promise<RawPage[]> {
	let [root] = elementsIn(parseXml(source.replace(/^\ufeff/, "")));
	// An editable SVG carries the file in an attribute.
	if (root?.name === "svg" && root.attrs.content) [root] = elementsIn(parseXml(root.attrs.content));
	if (root?.name === "mxGraphModel") return [{ name: "Page 1", model: root }];
	if (root?.name !== "mxfile") throw new Error("This is not a draw.io file: it has no <mxfile>");
	const pages = await Promise.all(
		elementsIn(root, "diagram").map(async (page, i): Promise<RawPage> => {
			let [model] = elementsIn(page, "mxGraphModel");
			const packed = textIn(page).trim();
			if (!model && packed) [model] = elementsIn(parseXml(packed.startsWith("<") ? packed : await unpackPage(packed)), "mxGraphModel");
			if (!model) throw new Error(`Page ${i + 1} of the file has no content`);
			return { name: page.attrs.name || `Page ${i + 1}`, model };
		}),
	);
	if (pages.length === 0) throw new Error("The draw.io file has no pages");
	return pages;
}
