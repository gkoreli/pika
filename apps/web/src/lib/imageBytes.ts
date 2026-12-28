/** What the first bytes of a picture say about it. Reads only the parts it needs: a picture has many megabytes. */

const WINDOW = 3_072;

/** Random access to the bytes of a base64 string. Past the end it throws. */
class Base64Reader {
	readonly #data: string;
	#start = 0;
	#window = "";

	constructor(data: string) {
		this.#data = data;
	}
	byte(at: number): number {
		if (at < this.#start || at >= this.#start + this.#window.length) {
			this.#start = at - (at % 3);
			const from = (this.#start / 3) * 4;
			this.#window = atob(this.#data.slice(from, from + (WINDOW / 3) * 4));
		}
		const code = this.#window.charCodeAt(at - this.#start);
		if (Number.isNaN(code)) throw new RangeError("Past the end of the picture");
		return code;
	}
	text(at: number, length: number): string {
		return Array.from({ length }, (_, i) => String.fromCharCode(this.byte(at + i))).join("");
	}
	uint32(at: number): number {
		return this.byte(at) * 2 ** 24 + (this.byte(at + 1) << 16) + (this.byte(at + 2) << 8) + this.byte(at + 3);
	}
	uint32LittleEndian(at: number): number {
		return this.byte(at + 3) * 2 ** 24 + (this.byte(at + 2) << 16) + (this.byte(at + 1) << 8) + this.byte(at);
	}
}

function pngMoves(bytes: Base64Reader): boolean {
	for (let at = 8; ; at += 12 + bytes.uint32(at)) {
		const type = bytes.text(at + 4, 4);
		if (type === "acTL") return bytes.uint32(at + 8) > 1;
		// The number of frames stands before the first one.
		if (type === "IDAT" || type === "IEND") return false;
	}
}

function gifMoves(bytes: Base64Reader): boolean {
	const colours = (packed: number) => (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0);
	const afterBlocks = (start: number) => {
		let at = start;
		for (let size = bytes.byte(at); size > 0; size = bytes.byte(at)) at += 1 + size;
		return at + 1;
	};
	let frames = 0;
	let at = 13 + colours(bytes.byte(10));
	for (;;) {
		const kind = bytes.byte(at);
		if (kind === 0x21) at = afterBlocks(at + 2);
		else if (kind === 0x2c) {
			if (++frames > 1) return true;
			at = afterBlocks(at + 11 + colours(bytes.byte(at + 9)));
		} else return false;
	}
}

function webpMoves(bytes: Base64Reader): boolean {
	const end = 8 + bytes.uint32LittleEndian(4);
	let frames = 0;
	for (let at = 12; at < end; ) {
		if (bytes.text(at, 4) === "ANMF" && ++frames > 1) return true;
		const size = bytes.uint32LittleEndian(at + 4);
		at += 8 + size + (size % 2);
	}
	return false;
}

/** The EXIF between `tiff` and `end` says that the picture is stored turned or mirrored. */
function exifTurns(bytes: Base64Reader, tiff: number, end: number): boolean {
	const order = bytes.text(tiff, 2);
	if (order !== "II" && order !== "MM") return false;
	const uint16 = (at: number) => (order === "II" ? bytes.byte(at) + (bytes.byte(at + 1) << 8) : (bytes.byte(at) << 8) + bytes.byte(at + 1));
	const directory = tiff + (order === "II" ? bytes.uint32LittleEndian(tiff + 4) : bytes.uint32(tiff + 4));
	if (uint16(tiff + 2) !== 42 || directory + 2 > end) return false;
	const count = uint16(directory);
	for (let i = 0, at = directory + 2; i < count && at + 12 <= end; i++, at += 12) {
		if (uint16(at) !== 0x0112) continue;
		const orientation = uint16(at + 8);
		// Others do not exist: browsers take them for upright.
		return orientation >= 2 && orientation <= 8;
	}
	return false;
}

function jpegTurns(bytes: Base64Reader): boolean {
	for (let at = 2; bytes.byte(at) === 0xff; ) {
		const marker = bytes.byte(at + 1);
		if (marker === 0xff) {
			at++;
			continue;
		}
		// The picture itself begins, or the file ends.
		if (marker === 0xda || marker === 0xd9) return false;
		const next = at + 2 + (bytes.byte(at + 2) << 8) + bytes.byte(at + 3);
		// XMP has the same marker.
		if (marker === 0xe1 && bytes.text(at + 4, 6) === "Exif\0\0") return exifTurns(bytes, at + 10, next);
		at = next;
	}
	return false;
}

function pngTurns(bytes: Base64Reader): boolean {
	for (let at = 8; ; ) {
		const type = bytes.text(at + 4, 4);
		const end = at + 8 + bytes.uint32(at);
		if (type === "eXIf") return exifTurns(bytes, at + 8, end);
		if (type === "IEND") return false;
		at = end + 4;
	}
}

const never = () => false;
const KINDS = [
	{ mimeType: "image/png", at: 0, sign: "\x89PNG\r\n\x1a\n", moves: pngMoves, turns: pngTurns },
	{ mimeType: "image/jpeg", at: 0, sign: "\xff\xd8\xff", moves: never, turns: jpegTurns },
	{ mimeType: "image/gif", at: 0, sign: "GIF8", moves: gifMoves, turns: never },
	// Chromium ignores the EXIF of a WebP: encoded again it would lie on its side as before, and without the EXIF that says so.
	{ mimeType: "image/webp", at: 8, sign: "WEBP", moves: webpMoves, turns: never },
	// A file can have the wrong name.
	{ mimeType: "image/avif", at: 4, sign: "ftypavif", moves: never, turns: never },
	{ mimeType: "image/heic", at: 4, sign: "ftypheic", moves: never, turns: never },
	{ mimeType: "image/bmp", at: 0, sign: "BM", moves: never, turns: never },
] as const;

const attempt = <T>(read: () => T): T | undefined => {
	try {
		return read();
	} catch {
		// Too short, or not base64.
		return undefined;
	}
};

export interface ImageLook {
	/** Undefined for another kind of file. */
	mimeType: string | undefined;
	/** It has more than one frame. */
	moves: boolean;
	/** Only its EXIF says how it stands, and not every reader looks there. */
	turned: boolean;
}

export function lookAtImage(data: string): ImageLook {
	const bytes = new Base64Reader(data);
	const kind = KINDS.find(({ at, sign }) => attempt(() => bytes.text(at, sign.length)) === sign);
	const is = (read: "moves" | "turns") => (kind && attempt(() => kind[read](bytes))) ?? false;
	return { mimeType: kind?.mimeType, moves: is("moves"), turned: is("turns") };
}
