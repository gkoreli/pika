/** Pixel size of a PNG, JPEG, GIF or WebP file, from its header. */
export function imageSize(bytes: Uint8Array): [number, number] | null {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const tag = (at: number, length: number): string => String.fromCharCode(...bytes.subarray(at, at + length));
	if (bytes.length >= 24 && tag(1, 3) === "PNG") return [view.getUint32(16), view.getUint32(20)];
	if (bytes.length >= 10 && tag(0, 3) === "GIF") return [view.getUint16(6, true), view.getUint16(8, true)];
	if (bytes.length >= 30 && tag(0, 4) === "RIFF" && tag(8, 4) === "WEBP") {
		const kind = tag(12, 4);
		if (kind === "VP8X") return [1 + (view.getUint32(24, true) & 0xffffff), 1 + (view.getUint32(26, true) >>> 8)];
		if (kind === "VP8 ") return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
		if (kind === "VP8L") {
			const bits = view.getUint32(21, true);
			return [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
		}
	}
	if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
		for (let at = 2; at + 9 < bytes.length; ) {
			if (bytes[at] !== 0xff) return null;
			const marker = bytes[at + 1]!;
			if (marker === 0xff) at += 1;
			else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
				return [view.getUint16(at + 7), view.getUint16(at + 5)];
			else at += 2 + view.getUint16(at + 2);
		}
	}
	return null;
}
