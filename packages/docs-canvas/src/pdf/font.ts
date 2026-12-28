/** As much of TrueType as it takes to embed a font in a PDF: glyphs of characters, widths, and the numbers of the descriptor. */
export interface FontFile {
	bytes: Uint8Array;
	/** Its PostScript name, or null when the file does not say. */
	name: string | null;
	unitsPerEm: number;
	ascent: number;
	descent: number;
	capHeight: number;
	box: [number, number, number, number];
	italicAngle: number;
	bold: boolean;
	glyph(code: number): number;
	/** Width of a glyph in thousandths of the font size. */
	width(glyph: number): number;
}

export async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
	return pipe(bytes, new CompressionStream("deflate"));
}
async function pipe(bytes: Uint8Array, through: CompressionStream | DecompressionStream): Promise<Uint8Array> {
	const stream = new Blob([bytes as Uint8Array<ArrayBuffer>])
		.stream()
		.pipeThrough(through as ReadableWritablePair<Uint8Array, Uint8Array<ArrayBuffer>>);
	return new Uint8Array(await new Response(stream as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer());
}

/** The TrueType file inside of a WOFF file, whose tables are compressed one by one. */
async function unwrap(bytes: Uint8Array): Promise<Uint8Array> {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
	const count = view.getUint16(12);
	const tables = await Promise.all(
		Array.from({ length: count }, async (_, i) => {
			const at = 44 + i * 20;
			const [offset, packed, size] = [view.getUint32(at + 4), view.getUint32(at + 8), view.getUint32(at + 12)];
			const data = bytes.subarray(offset, offset + packed);
			const plain = packed < size ? await pipe(data, new DecompressionStream("deflate")) : data;
			if (plain.length !== size) throw new Error("A font file is damaged");
			return { tag: view.getUint32(at), sum: view.getUint32(at + 16), plain };
		}),
	);
	const padded = (size: number): number => (size + 3) & ~3;
	const out = new Uint8Array(12 + count * 16 + tables.reduce((sum, { plain }) => sum + padded(plain.length), 0));
	const head = new DataView(out.buffer);
	const power = Math.floor(Math.log2(count));
	head.setUint32(0, view.getUint32(4));
	head.setUint16(4, count);
	head.setUint16(6, 2 ** power * 16);
	head.setUint16(8, power);
	head.setUint16(10, count * 16 - 2 ** power * 16);
	let at = 12 + count * 16;
	tables.forEach(({ tag, sum, plain }, i) => {
		const entry = 12 + i * 16;
		head.setUint32(entry, tag);
		head.setUint32(entry + 4, sum);
		head.setUint32(entry + 8, at);
		head.setUint32(entry + 12, plain.length);
		out.set(plain, at);
		at += padded(plain.length);
	});
	return out;
}

/** Reads a TrueType or WOFF file. */
export async function readFont(source: Uint8Array): Promise<FontFile> {
	const isWoff = source[0] === 0x77 && source[1] === 0x4f && source[2] === 0x46 && source[3] === 0x46;
	const bytes = isWoff ? await unwrap(source) : source;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
	if (view.getUint32(0) !== 0x00010000 && view.getUint32(0) !== 0x74727565) throw new Error("Only TrueType fonts can be embedded");
	const tables = new Map<string, number>();
	for (let i = 0; i < view.getUint16(4); i += 1) {
		const at = 12 + i * 16;
		tables.set(String.fromCharCode(...bytes.subarray(at, at + 4)), view.getUint32(at + 8));
	}
	const table = (tag: string): number => {
		const at = tables.get(tag);
		if (at === undefined) throw new Error(`A font file has no "${tag}" table`);
		return at;
	};
	const [head, hhea, hmtx, cmap] = [table("head"), table("hhea"), table("hmtx"), table("cmap")];
	const unitsPerEm = view.getUint16(head + 18);
	const k = 1000 / unitsPerEm;
	const metrics = view.getUint16(hhea + 34);

	const glyphs = new Map<number, number>();
	for (let i = 0; i < view.getUint16(cmap + 2); i += 1) {
		const platform = view.getUint16(cmap + 4 + i * 8);
		const at = cmap + view.getUint32(cmap + 8 + i * 8);
		const format = view.getUint16(at);
		if (platform !== 0 && platform !== 3) continue;
		if (format === 4) {
			const segments = view.getUint16(at + 6) / 2;
			const [ends, starts] = [at + 14, at + 16 + segments * 2];
			for (let s = 0; s < segments; s += 1) {
				const [end, start] = [view.getUint16(ends + s * 2), view.getUint16(starts + s * 2)];
				const delta = view.getUint16(starts + (segments + s) * 2);
				const slot = starts + (2 * segments + s) * 2;
				const offset = view.getUint16(slot);
				for (let code = start; code <= end && code < 0xffff; code += 1) {
					const found = offset === 0 ? code : view.getUint16(slot + offset + (code - start) * 2);
					if (found !== 0) glyphs.set(code, (found + delta) & 0xffff);
				}
			}
		} else if (format === 12)
			for (let g = 0; g < view.getUint32(at + 12); g += 1) {
				const [start, end, first] = [0, 4, 8].map((step) => view.getUint32(at + 16 + g * 12 + step)) as [number, number, number];
				for (let code = start; code <= end; code += 1) glyphs.set(code, first + code - start);
			}
	}
	let name: string | null = null;
	const names = tables.get("name");
	if (names !== undefined)
		for (let i = 0; i < view.getUint16(names + 2) && !name; i += 1) {
			const at = names + 6 + i * 12;
			if (view.getUint16(at) !== 3 || view.getUint16(at + 6) !== 6) continue;
			const start = names + view.getUint16(names + 4) + view.getUint16(at + 10);
			const text = new TextDecoder("utf-16be").decode(bytes.subarray(start, start + view.getUint16(at + 8)));
			// Only these letters may stand in a PDF name without being written in another way.
			if (/^[\w-]+$/.test(text)) name = text;
		}
	const os2 = tables.get("OS/2");
	const post = tables.get("post");
	const ascent = view.getInt16(hhea + 4) * k;
	return {
		bytes,
		name,
		unitsPerEm,
		ascent,
		descent: view.getInt16(hhea + 6) * k,
		capHeight: os2 !== undefined && view.getUint16(os2) >= 2 ? view.getInt16(os2 + 88) * k : ascent * 0.8,
		box: [36, 38, 40, 42].map((step) => Math.round(view.getInt16(head + step) * k)) as FontFile["box"],
		italicAngle: post === undefined ? 0 : view.getInt32(post + 4) / 65536,
		bold: os2 !== undefined && view.getUint16(os2 + 4) >= 600,
		glyph: (code) => glyphs.get(code) ?? 0,
		width: (glyph) => view.getUint16(hmtx + Math.min(glyph, metrics - 1) * 4) * k,
	};
}

/** What a PDF reader needs of a TrueType font whose glyphs are addressed by their numbers. */
const EMBEDDED = ["cvt ", "fpgm", "glyf", "head", "hhea", "hmtx", "loca", "maxp", "prep"];

/**
 * The font with the outlines of `used` only. Every glyph keeps its number, so the text needs no other numbers; the ones
 * that are left out are empty. The parts of a composite glyph stay, and so does glyph 0, which every font must have.
 */
export function subsetFont({ bytes }: FontFile, used: Iterable<number>): Uint8Array {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
	const tables = new Map<string, Uint8Array>();
	for (let i = 0; i < view.getUint16(4); i += 1) {
		const at = 12 + i * 16;
		const start = view.getUint32(at + 8);
		tables.set(String.fromCharCode(...bytes.subarray(at, at + 4)), bytes.slice(start, start + view.getUint32(at + 12)));
	}
	const table = (tag: string): DataView => {
		const found = tables.get(tag);
		if (!found) throw new Error(`A font file has no "${tag}" table`);
		return new DataView(found.buffer);
	};
	const [head, loca, glyf] = [table("head"), table("loca"), table("glyf")];
	const count = table("maxp").getUint16(4);
	const long = head.getUint16(50) === 1;
	const offset = (glyph: number): number => (long ? loca.getUint32(glyph * 4) : loca.getUint16(glyph * 2) * 2);

	const keep = new Set([0, ...used]);
	// A set that grows while it is walked also gives what was added.
	for (const glyph of keep) {
		if (glyph >= count) throw new Error(`A font file has no glyph ${glyph}`);
		let at = offset(glyph);
		if (at === offset(glyph + 1) || glyf.getInt16(at) >= 0) continue;
		at += 10;
		for (let flags = 0x20; flags & 0x20; ) {
			flags = glyf.getUint16(at);
			keep.add(glyf.getUint16(at + 2));
			at += 4 + (flags & 1 ? 4 : 2) + (flags & 8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
		}
	}
	const padded = (size: number): number => (size + 3) & ~3;
	const outlines = [...keep]
		.sort((a, b) => a - b)
		.map((glyph) => ({ glyph, data: new Uint8Array(glyf.buffer, offset(glyph), offset(glyph + 1) - offset(glyph)) }));
	const newGlyf = new Uint8Array(outlines.reduce((sum, { data }) => sum + padded(data.length), 0));
	const newLoca = new DataView(new ArrayBuffer((count + 1) * 4));
	let [end, next] = [0, 0];
	for (let glyph = 0; glyph <= count; glyph += 1) {
		newLoca.setUint32(glyph * 4, end);
		if (outlines[next]?.glyph !== glyph) continue;
		newGlyf.set(outlines[next]!.data, end);
		end += padded(outlines[next]!.data.length);
		next += 1;
	}
	tables.set("glyf", newGlyf);
	tables.set("loca", new Uint8Array(newLoca.buffer));
	head.setUint16(50, 1);
	head.setUint32(8, 0);

	const out = pack(
		view.getUint32(0),
		EMBEDDED.flatMap((tag) => (tables.has(tag) ? [{ tag, data: tables.get(tag)! }] : [])),
	);
	// The sum over the whole file, with this field as zero.
	const made = new DataView(out.buffer);
	for (let at = 12; ; at += 16)
		if (String.fromCharCode(...out.subarray(at, at + 4)) === "head") {
			made.setUint32(made.getUint32(at + 8) + 8, 0xb1b0afba - checksum(out));
			return out;
		}
}

function checksum(bytes: Uint8Array): number {
	let sum = 0;
	for (let i = 0; i < bytes.length; i += 1) sum = (sum + (bytes[i]! << (24 - (i % 4) * 8))) >>> 0;
	return sum;
}

function pack(version: number, tables: { tag: string; data: Uint8Array }[]): Uint8Array {
	const padded = (size: number): number => (size + 3) & ~3;
	const power = Math.floor(Math.log2(tables.length));
	const out = new Uint8Array(12 + tables.length * 16 + tables.reduce((sum, { data }) => sum + padded(data.length), 0));
	const head = new DataView(out.buffer);
	head.setUint32(0, version);
	head.setUint16(4, tables.length);
	head.setUint16(6, 2 ** power * 16);
	head.setUint16(8, power);
	head.setUint16(10, tables.length * 16 - 2 ** power * 16);
	let at = 12 + tables.length * 16;
	tables.forEach(({ tag, data }, i) => {
		const entry = 12 + i * 16;
		for (let c = 0; c < 4; c += 1) out[entry + c] = tag.charCodeAt(c);
		head.setUint32(entry + 4, checksum(data));
		head.setUint32(entry + 8, at);
		head.setUint32(entry + 12, data.length);
		out.set(data, at);
		at += padded(data.length);
	});
	return out;
}
