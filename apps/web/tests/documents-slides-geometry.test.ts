import { describe, expect, it } from "vitest";
import { centreOf, fromLocal, HANDLES, type Handle, handlePoint, resizeBox, rotate, toLocal } from "../src/documents/modes/slides/geometry";

const OPPOSITE: Record<Handle, Handle> = { nw: "se", n: "s", ne: "sw", e: "w", se: "nw", s: "n", sw: "ne", w: "e" };
const box = { x: 100, y: 50, w: 200, h: 80, rot: 0 };
const onSlide = (handle: Handle, at: typeof box) => rotate(handlePoint(handle, at), centreOf(at), at.rot);

describe("geometry of slides", () => {
	it("maps between the slide and a turned element", () => {
		const el = { ...box, rot: 90 };
		// The top left corner of a box turned by 90 degrees is its top right one on the slide.
		expect(fromLocal({ x: 0, y: 0 }, el).x).toBeCloseTo(240);
		expect(fromLocal({ x: 0, y: 0 }, el).y).toBeCloseTo(-10);
		const there = fromLocal({ x: 17, y: 5 }, { ...box, rot: 33 });
		expect(toLocal(there, { ...box, rot: 33 }).x).toBeCloseTo(17);
		expect(toLocal(there, { ...box, rot: 33 }).y).toBeCloseTo(5);
	});

	it.each([0, 30, 90, 215])("keeps the opposite handle in its place at %i degrees", (rot) => {
		const from = { ...box, rot };
		for (const handle of HANDLES) {
			const next = { ...resizeBox(from, handle, { x: 31, y: -17 }, { ratio: false, centred: false }), rot };
			const before = onSlide(OPPOSITE[handle], from);
			const after = onSlide(OPPOSITE[handle], next);
			expect(after.x, handle).toBeCloseTo(before.x);
			expect(after.y, handle).toBeCloseTo(before.y);
		}
	});

	it("moves the dragged corner with the pointer", () => {
		const from = { ...box, rot: 30 };
		const before = onSlide("se", from);
		const after = onSlide("se", { ...resizeBox(from, "se", { x: 40, y: 25 }, { ratio: false, centred: false }), rot: 30 });
		expect(after.x - before.x).toBeCloseTo(40);
		expect(after.y - before.y).toBeCloseTo(25);
	});

	it("keeps the ratio, the centre, and a smallest size", () => {
		const ratio = resizeBox(box, "se", { x: 100, y: 0 }, { ratio: true, centred: false });
		expect(ratio).toEqual({ x: 100, y: 50, w: 300, h: 120 });
		const centred = resizeBox(box, "e", { x: 10, y: 0 }, { ratio: false, centred: true });
		expect(centred).toEqual({ x: 90, y: 50, w: 220, h: 80 });
		expect(resizeBox(box, "e", { x: -900, y: 0 }, { ratio: false, centred: false })).toEqual({ x: 100, y: 50, w: 8, h: 80 });
	});
});
