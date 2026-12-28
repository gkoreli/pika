/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, Versions 1–10, ECC Level M with Level L fallback).
 * Shared by `apps/web` (SVG QR for Settings → Nodes → Add browser) and `packages/pika-node` (`pika-node pair --qr`).
 */

export interface QrMatrix {
	version: number;
	size: number;
	/** Row-major `size * size` bytes: `1` = dark module, `0` = light module. */
	modules: Uint8Array;
}

type EccLevel = "M" | "L";

interface VersionSpec {
	version: number;
	totalCodewords: number;
	ecPerBlock: Record<EccLevel, number>;
	blocks: Record<EccLevel, number>;
	/** Alignment pattern center coordinates (empty for version 1). */
	alignment: readonly number[];
}

// ISO/IEC 18004 Table 7 & Table 9 for Versions 1–10 (Byte mode max ~271 bytes at L, ~213 bytes at M).
const VERSIONS: readonly VersionSpec[] = [
	{ version: 1, totalCodewords: 26, ecPerBlock: { L: 7, M: 10 }, blocks: { L: 1, M: 1 }, alignment: [] },
	{ version: 2, totalCodewords: 44, ecPerBlock: { L: 10, M: 16 }, blocks: { L: 1, M: 1 }, alignment: [6, 18] },
	{ version: 3, totalCodewords: 70, ecPerBlock: { L: 15, M: 26 }, blocks: { L: 1, M: 1 }, alignment: [6, 22] },
	{ version: 4, totalCodewords: 100, ecPerBlock: { L: 20, M: 18 }, blocks: { L: 1, M: 2 }, alignment: [6, 26] },
	{ version: 5, totalCodewords: 134, ecPerBlock: { L: 26, M: 24 }, blocks: { L: 1, M: 2 }, alignment: [6, 30] },
	{ version: 6, totalCodewords: 172, ecPerBlock: { L: 18, M: 16 }, blocks: { L: 2, M: 4 }, alignment: [6, 34] },
	{ version: 7, totalCodewords: 196, ecPerBlock: { L: 20, M: 18 }, blocks: { L: 2, M: 4 }, alignment: [6, 22, 38] },
	{ version: 8, totalCodewords: 242, ecPerBlock: { L: 24, M: 22 }, blocks: { L: 2, M: 4 }, alignment: [6, 24, 42] },
	{ version: 9, totalCodewords: 292, ecPerBlock: { L: 30, M: 22 }, blocks: { L: 2, M: 5 }, alignment: [6, 26, 46] },
	{ version: 10, totalCodewords: 346, ecPerBlock: { L: 18, M: 26 }, blocks: { L: 4, M: 5 }, alignment: [6, 28, 50] },
];

const ECC_FORMAT_BITS: Record<EccLevel, number> = { L: 0b01, M: 0b00 };

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
	let x = 1;
	for (let i = 0; i < 255; i++) {
		GF_EXP[i] = x;
		GF_LOG[x] = i;
		x <<= 1;
		if (x & 0x100) x ^= 0x11d;
	}
	for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
}

const gfMul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!);

function rsGenerator(degree: number): Uint8Array {
	let poly = new Uint8Array([1]);
	for (let i = 0; i < degree; i++) {
		const next = new Uint8Array(poly.length + 1);
		const factor = GF_EXP[i]!;
		for (let j = 0; j < poly.length; j++) {
			next[j] = (next[j]! ^ poly[j]!) & 0xff;
			next[j + 1] = (next[j + 1]! ^ gfMul(poly[j]!, factor)) & 0xff;
		}
		poly = next;
	}
	return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
	const gen = rsGenerator(ecCount);
	const rem = new Uint8Array(ecCount);
	for (let i = 0; i < data.length; i++) {
		const factor = data[i]! ^ rem[0]!;
		rem.copyWithin(0, 1);
		rem[ecCount - 1] = 0;
		if (factor !== 0) {
			for (let j = 0; j < ecCount; j++) {
				rem[j] = (rem[j]! ^ gfMul(gen[j + 1]!, factor)) & 0xff;
			}
		}
	}
	return rem;
}

function pushBits(out: number[], value: number, count: number): void {
	for (let i = count - 1; i >= 0; i--) out.push((value >>> i) & 1);
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec, ecc: EccLevel): Uint8Array {
	const dataCapacity = spec.totalCodewords - spec.ecPerBlock[ecc] * spec.blocks[ecc];
	const countBits = spec.version <= 9 ? 8 : 16;
	const bits: number[] = [];
	pushBits(bits, 0b0100, 4); // Byte mode indicator
	pushBits(bits, bytes.length, countBits);
	for (let i = 0; i < bytes.length; i++) pushBits(bits, bytes[i]!, 8);

	const totalBits = dataCapacity * 8;
	const term = Math.min(4, totalBits - bits.length);
	for (let i = 0; i < term; i++) bits.push(0);
	while (bits.length % 8 !== 0) bits.push(0);

	const codewords = new Uint8Array(dataCapacity);
	const byteLen = bits.length / 8;
	for (let i = 0; i < byteLen; i++) {
		let b = 0;
		for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j]!;
		codewords[i] = b;
	}
	const pads = [0xec, 0x11];
	for (let i = byteLen; i < dataCapacity; i++) codewords[i] = pads[(i - byteLen) % 2]!;
	return codewords;
}

function interleaveBlocks(data: Uint8Array, spec: VersionSpec, ecc: EccLevel): Uint8Array {
	const numBlocks = spec.blocks[ecc];
	const ecLen = spec.ecPerBlock[ecc];
	const shortBlockDataLen = Math.floor(data.length / numBlocks);
	const longBlocks = data.length % numBlocks;
	const shortBlocks = numBlocks - longBlocks;

	const dataBlocks: Uint8Array[] = [];
	const ecBlocks: Uint8Array[] = [];
	let offset = 0;
	for (let b = 0; b < numBlocks; b++) {
		const len = shortBlockDataLen + (b >= shortBlocks ? 1 : 0);
		const slice = data.subarray(offset, offset + len);
		offset += len;
		dataBlocks.push(slice);
		ecBlocks.push(rsRemainder(slice, ecLen));
	}

	const out = new Uint8Array(spec.totalCodewords);
	let pos = 0;
	const maxDataLen = shortBlockDataLen + (longBlocks > 0 ? 1 : 0);
	for (let i = 0; i < maxDataLen; i++) {
		for (let b = 0; b < numBlocks; b++) {
			if (i < dataBlocks[b]!.length) out[pos++] = dataBlocks[b]![i]!;
		}
	}
	for (let i = 0; i < ecLen; i++) {
		for (let b = 0; b < numBlocks; b++) out[pos++] = ecBlocks[b]![i]!;
	}
	return out;
}

function bchFormat(ecc: EccLevel, mask: number): number {
	const data = (ECC_FORMAT_BITS[ecc] << 3) | mask;
	let rem = data << 10;
	for (let i = 14; i >= 10; i--) {
		if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
	}
	return ((data << 10) | rem) ^ 0x5412;
}

function bchVersion(version: number): number {
	let rem = version << 12;
	for (let i = 17; i >= 12; i--) {
		if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
	}
	return (version << 12) | rem;
}

function applyMask(mask: number, r: number, c: number): boolean {
	switch (mask) {
		case 0: return (r + c) % 2 === 0;
		case 1: return r % 2 === 0;
		case 2: return c % 3 === 0;
		case 3: return (r + c) % 3 === 0;
		case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
		case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
		case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
		default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
	}
}

function penaltyScore(modules: Uint8Array, size: number): number {
	let score = 0;
	const at = (r: number, c: number) => modules[r * size + c]!;

	// Rule 1: runs of 5+ same color in rows and columns
	for (let r = 0; r < size; r++) {
		let runColor = at(r, 0);
		let runLen = 1;
		for (let c = 1; c < size; c++) {
			const v = at(r, c);
			if (v === runColor) runLen++;
			else {
				if (runLen >= 5) score += 3 + (runLen - 5);
				runColor = v;
				runLen = 1;
			}
		}
		if (runLen >= 5) score += 3 + (runLen - 5);
	}
	for (let c = 0; c < size; c++) {
		let runColor = at(0, c);
		let runLen = 1;
		for (let r = 1; r < size; r++) {
			const v = at(r, c);
			if (v === runColor) runLen++;
			else {
				if (runLen >= 5) score += 3 + (runLen - 5);
				runColor = v;
				runLen = 1;
			}
		}
		if (runLen >= 5) score += 3 + (runLen - 5);
	}

	// Rule 2: 2x2 blocks of same color
	for (let r = 0; r < size - 1; r++) {
		for (let c = 0; c < size - 1; c++) {
			const v = at(r, c);
			if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) score += 3;
		}
	}

	// Rule 3: finder-like 1:1:3:1:1 patterns
	const patA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
	const patB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
	for (let r = 0; r < size; r++) {
		for (let c = 0; c <= size - 11; c++) {
			let a = true;
			let b = true;
			for (let k = 0; k < 11; k++) {
				const v = at(r, c + k);
				if (v !== patA[k]) a = false;
				if (v !== patB[k]) b = false;
			}
			if (a || b) score += 40;
		}
	}
	for (let c = 0; c < size; c++) {
		for (let r = 0; r <= size - 11; r++) {
			let a = true;
			let b = true;
			for (let k = 0; k < 11; k++) {
				const v = at(r + k, c);
				if (v !== patA[k]) a = false;
				if (v !== patB[k]) b = false;
			}
			if (a || b) score += 40;
		}
	}

	// Rule 4: balance of dark modules
	let dark = 0;
	for (let i = 0; i < modules.length; i++) dark += modules[i]!;
	const pct = (dark * 100) / modules.length;
	score += Math.floor(Math.abs(pct - 50) / 5) * 10;
	return score;
}

function buildMatrix(spec: VersionSpec, ecc: EccLevel, codewords: Uint8Array): QrMatrix {
	const size = spec.version * 4 + 17;
	const base = new Uint8Array(size * size);
	const func = new Uint8Array(size * size);

	const setFunc = (r: number, c: number, dark: boolean) => {
		if (r < 0 || r >= size || c < 0 || c >= size) return;
		base[r * size + c] = dark ? 1 : 0;
		func[r * size + c] = 1;
	};

	const drawFinder = (top: number, left: number) => {
		for (let dr = -1; dr <= 7; dr++) {
			for (let dc = -1; dc <= 7; dc++) {
				const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
				const border = dr === 0 || dr === 6 || dc === 0 || dc === 6;
				const center = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
				setFunc(top + dr, left + dc, inOuter && (border || center));
			}
		}
	};
	drawFinder(0, 0);
	drawFinder(0, size - 7);
	drawFinder(size - 7, 0);

	// Timing patterns
	for (let i = 8; i < size - 8; i++) {
		setFunc(6, i, i % 2 === 0);
		setFunc(i, 6, i % 2 === 0);
	}

	// Alignment patterns (skip only the 3 finder-pattern corners; overlapping the timing lines at row/col 6 is valid)
	const inFinder = (r: number, c: number) =>
		(r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8);
	for (const r of spec.alignment) {
		for (const c of spec.alignment) {
			if (inFinder(r, c)) continue;
			for (let dr = -2; dr <= 2; dr++) {
				for (let dc = -2; dc <= 2; dc++) {
					const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
					setFunc(r + dr, c + dc, dark);
				}
			}
		}
	}

	// Reserve format information areas (skip row/col 6 timing modules!) + dark module
	for (let i = 0; i < 9; i++) {
		if (i !== 6) {
			setFunc(8, i, false);
			setFunc(i, 8, false);
		}
	}
	for (let i = size - 8; i < size; i++) {
		setFunc(8, i, false);
		setFunc(i, 8, false);
	}
	setFunc(size - 8, 8, true);

	// Version info for versions >= 7
	if (spec.version >= 7) {
		const vBits = bchVersion(spec.version);
		for (let i = 0; i < 18; i++) {
			const bit = ((vBits >>> i) & 1) === 1;
			const a = Math.floor(i / 3);
			const b = size - 11 + (i % 3);
			setFunc(a, b, bit);
			setFunc(b, a, bit);
		}
	}

	// Place data bits in upward/downward two-column zigzag
	let bitIdx = 0;
	const totalBits = codewords.length * 8;
	for (let right = size - 1; right >= 1; right -= 2) {
		if (right === 6) right = 5;
		const upward = ((size - 1 - right) >> 1) % 2 === 0;
		for (let step = 0; step < size; step++) {
			const r = upward ? size - 1 - step : step;
			for (let j = 0; j < 2; j++) {
				const c = right - j;
				if (func[r * size + c]) continue;
				const bit = bitIdx < totalBits ? (codewords[bitIdx >> 3]! >>> (7 - (bitIdx & 7))) & 1 : 0;
				base[r * size + c] = bit;
				bitIdx++;
			}
		}
	}

	const writeFormat = (buf: Uint8Array, mask: number) => {
		const bits = bchFormat(ecc, mask);
		for (let i = 0; i <= 5; i++) buf[8 * size + i] = (bits >>> (14 - i)) & 1;
		buf[8 * size + 7] = (bits >>> 8) & 1;
		buf[8 * size + 8] = (bits >>> 7) & 1;
		buf[7 * size + 8] = (bits >>> 6) & 1;
		for (let i = 0; i <= 5; i++) buf[(5 - i) * size + 8] = (bits >>> (5 - i)) & 1;

		for (let i = 0; i < 8; i++) buf[8 * size + (size - 1 - i)] = (bits >>> i) & 1;
		for (let i = 0; i < 7; i++) buf[(size - 7 + i) * size + 8] = (bits >>> (14 - i)) & 1;
	};

	let bestMask = 0;
	let bestScore = Number.POSITIVE_INFINITY;
	let bestModules = new Uint8Array(size * size);
	for (let mask = 0; mask < 8; mask++) {
		const candidate = base.slice();
		for (let r = 0; r < size; r++) {
			for (let c = 0; c < size; c++) {
				const idx = r * size + c;
				if (!func[idx] && applyMask(mask, r, c)) candidate[idx] = candidate[idx]! ^ 1;
			}
		}
		writeFormat(candidate, mask);
		const score = penaltyScore(candidate, size);
		if (score < bestScore) {
			bestScore = score;
			bestMask = mask;
			bestModules = candidate;
		}
	}
	void bestMask;
	return { version: spec.version, size, modules: bestModules };
}

/** Encodes a UTF-8 string into an ISO/IEC 18004 QR matrix (ECC Level M preferred, Level L fallback). */
export function encodeQrMatrix(text: string): QrMatrix {
	const bytes = new TextEncoder().encode(text);
	for (const ecc of ["M", "L"] as const) {
		for (const spec of VERSIONS) {
			const dataCapacity = spec.totalCodewords - spec.ecPerBlock[ecc] * spec.blocks[ecc];
			const overheadBits = 4 + (spec.version <= 9 ? 8 : 16);
			const maxBytes = Math.floor((dataCapacity * 8 - overheadBits) / 8);
			if (bytes.length <= maxBytes) {
				const data = encodeDataCodewords(bytes, spec, ecc);
				const interleaved = interleaveBlocks(data, spec, ecc);
				return buildMatrix(spec, ecc, interleaved);
			}
		}
	}
	throw new Error(`QR payload too large (${bytes.length} bytes)`);
}

/** Renders a QR matrix into compact UTF-8 half-block lines (`▀`, `▄`, `█`, ` `) with a 2-module quiet zone for terminals. */
export function renderQrTerminal(matrix: QrMatrix, quiet = 2): string {
	const total = matrix.size + quiet * 2;
	const isDark = (r: number, c: number): boolean => {
		const mr = r - quiet;
		const mc = c - quiet;
		if (mr < 0 || mr >= matrix.size || mc < 0 || mc >= matrix.size) return false;
		return matrix.modules[mr * matrix.size + mc] === 1;
	};
	// Inverted polarity (light quiet zone = white background blocks in dark terminals? Standard terminal QR uses dark/light contrast).
	// Using light=█ and dark=' ' (or standard dark=█ when light terminal) — standard UTF-8 half-blocks with quiet zone of spaces:
	// Wait: phone scanners scan dark-on-light reliably on dark terminals when we invert (white=█, black=' '), OR standard dark=█ on light terminals.
	// Using light-module = full block (white on dark terminal) with 2-module white quiet zone works reliably on both dark and light terminals when ANSI reverse or plain blocks are used; plain half-blocks with dark=█ on light quiet zone match standard terminal QR tools when rendered with ANSI black-on-white!
	const lines: string[] = [];
	for (let r = 0; r < total; r += 2) {
		let line = "";
		for (let c = 0; c < total; c++) {
			const top = isDark(r, c);
			const bottom = r + 1 < total ? isDark(r + 1, c) : false;
			if (top && bottom) line += "█";
			else if (top) line += "▀";
			else if (bottom) line += "▄";
			else line += " ";
		}
		lines.push(line);
	}
	return lines.join("\n");
}
