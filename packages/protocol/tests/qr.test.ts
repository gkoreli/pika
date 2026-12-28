import { describe, expect, it } from "vitest";
import { encodeQrMatrix, renderQrTerminal } from "../src/qr.ts";

describe("QR matrix encoder", () => {
	it("encodes pair links with valid finder, separator, timing, and dark module patterns", () => {
		const url = "https://pika.example.com/pair/648fead9#k7m2p9q1.vR9xQ3mN8wL2cT5pZ1bF4h.8a4f2c91e0b73d568a4f2c91e0b73d568a4f2c91e0b.1766772500.c";
		const qr = encodeQrMatrix(url);
		expect(qr.version).toBeGreaterThanOrEqual(5);
		expect(qr.version).toBeLessThanOrEqual(10);
		expect(qr.size).toBe(qr.version * 4 + 17);
		expect(qr.modules.length).toBe(qr.size * qr.size);

		const at = (r: number, c: number) => qr.modules[r * qr.size + c];
		// Top-left finder 7x7 outer ring and 3x3 inner core
		for (let i = 0; i < 7; i++) {
			expect(at(0, i)).toBe(1);
			expect(at(6, i)).toBe(1);
			expect(at(i, 0)).toBe(1);
			expect(at(i, 6)).toBe(1);
		}
		for (let r = 2; r <= 4; r++) {
			for (let c = 2; c <= 4; c++) expect(at(r, c)).toBe(1);
		}
		// Dark module at (size - 8, 8)
		expect(at(qr.size - 8, 8)).toBe(1);
		// Timing pattern alternating on row 6
		for (let c = 8; c < qr.size - 8; c++) expect(at(6, c)).toBe(c % 2 === 0 ? 1 : 0);

		const ascii = renderQrTerminal(qr);
		expect(ascii.split("\n").length).toBe(Math.ceil((qr.size + 4) / 2));
	});

	it("encodes short payloads into Version 1", () => {
		const qr = encodeQrMatrix("hello");
		expect(qr.version).toBe(1);
		expect(qr.size).toBe(21);
	});
});
