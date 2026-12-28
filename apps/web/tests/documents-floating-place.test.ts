import { describe, expect, it } from "vitest";
import { placeClear, placeFloating } from "../src/documents/floating";

const rect = (left: number, top: number, width: number, height: number) => new DOMRect(left, top, width, height);
const area = rect(0, 0, 800, 600);
const box = { width: 240, height: 36 };
const overlaps = (at: { left: number; top: number }, other: DOMRect, size = box) =>
	at.left < other.right && at.left + size.width > other.left && at.top < other.bottom && at.top + size.height > other.top;

describe("The place of what floats at a selection", () => {
	it("is below, level with the left edge", () => {
		expect(placeFloating({ at: rect(100, 200, 300, 40), box, area, avoid: [] })).toEqual({ left: 100, top: 246 });
	});
	it("is above where there is no room below", () => {
		expect(placeFloating({ at: rect(100, 540, 300, 40), box, area, avoid: [] })).toEqual({ left: 100, top: 498 });
	});
	it("stays inside the area", () => {
		expect(placeFloating({ at: rect(700, 200, 90, 40), box, area, avoid: [] })).toEqual({ left: 552, top: 246 });
	});
	it("is beside what leaves no room above and below", () => {
		// At the left first: slides have the handle that turns an element at the right.
		expect(placeFloating({ at: rect(300, 20, 200, 560), box, area, avoid: [] })).toEqual({ left: 54, top: 20 });
		expect(placeFloating({ at: rect(10, 20, 290, 560), box, area, avoid: [] })).toEqual({ left: 306, top: 20 });
	});
	it("does not lie on the other bars of the canvas", () => {
		const bar = rect(100, 246, 400, 44);
		const at = rect(100, 200, 300, 40);
		const place = placeFloating({ at, box, area, avoid: [bar] });
		expect(place).toEqual({ left: 100, top: 158 });
		expect(overlaps(place, bar)).toBe(false);
	});
	it("rather lies on another bar than on the selection", () => {
		const at = rect(20, 60, 760, 500);
		const top = rect(20, 8, 760, 44);
		const place = placeFloating({ at, box, area, avoid: [top] });
		expect(overlaps(place, at)).toBe(false);
	});
	it("counts only the part of the selection that can be seen", () => {
		const place = placeFloating({ at: rect(100, -900, 300, 1000), box, area, avoid: [] });
		expect(place).toEqual({ left: 100, top: 106 });
	});
	it("keeps to the lower edge when the selection fills the area, where it covers least of it", () => {
		expect(placeFloating({ at: rect(-10, -900, 900, 3000), box, area, avoid: [] })).toEqual({ left: 8, top: 556 });
	});
	it("never covers the selection while any free place is left", () => {
		for (let left = 0; left <= 700; left += 50)
			for (let top = 0; top <= 560; top += 40)
				for (const [w, h] of [
					[60, 20],
					[300, 200],
					[500, 500],
					[780, 400],
				] as const) {
					const at = rect(left, top, Math.min(w, 800 - left), Math.min(h, 600 - top));
					const free = at.top >= 50 || at.bottom <= 550 || at.left >= 254 || at.right <= 546;
					if (free) expect(overlaps(placeFloating({ at, box, area, avoid: [] }), at), `${left} ${top} ${w} ${h}`).toBe(false);
				}
	});
});

describe("The place beside a selection among other things that can be edited", () => {
	// A slide of 700 x 394 in the middle of the canvas, with the format bar above and the speaker notes below.
	const canvas = rect(240, 44, 800, 700);
	const slide = rect(290, 150, 700, 394);
	const format = rect(400, 52, 480, 38);
	const notes = rect(240, 644, 800, 100);
	const title = rect(344, 300, 590, 60);
	const subtitle = rect(344, 366, 590, 50);
	const clear = (at: DOMRect, keep: DOMRect[], more: { last?: string; hold?: boolean } = {}) =>
		placeClear({ at, box, area: canvas, avoid: [format], keep: [...keep, notes], ...more });
	const free = (at: DOMRect, keep: DOMRect[]) => {
		const place = clear(at, keep);
		for (const other of [at, format, notes, ...keep]) expect(overlaps(place, other), JSON.stringify(place)).toBe(false);
		return place;
	};

	it("is above a title that has its subtitle below, and below the subtitle", () => {
		expect(free(title, [subtitle])).toEqual({ side: "above", left: 344, top: 258 });
		expect(free(subtitle, [title])).toEqual({ side: "below", left: 344, top: 422 });
	});
	it("is free at the top and at the bottom of the slide", () => {
		free(rect(290, 150, 700, 60), [rect(290, 216, 700, 328)]);
		free(rect(290, 484, 700, 60), [rect(290, 150, 700, 328)]);
	});
	it("is outside of the slide for what fills it, and for a thing in the middle of a full slide", () => {
		expect(free(slide, [title, subtitle]).top).toBeGreaterThanOrEqual(slide.bottom);
		const middle = rect(500, 330, 100, 40);
		expect(free(middle, [slide]).top).toBe(slide.bottom + 6);
	});
	it("stays next to a column of diagram shapes when the line label fills the gap", () => {
		const at = rect(462, 477, 139, 42);
		const shapes = [rect(456, 326, 150, 45), rect(476, 425, 112, 45), rect(442, 525, 180, 50), rect(442, 628, 180, 48)];
		const lines = [rect(526, 371, 10, 54), rect(526, 575, 10, 53)];
		const room = { at, box, area: rect(222, 88, 570, 776), avoid: [rect(415, 96, 183, 38)], keep: [...shapes, ...lines] };
		const below = placeClear(room);
		expect(below.top).toBe(682);
		expect(below.blocked).toBeUndefined();
		const above = placeClear({ ...room, card: rect(400, 680, 288, 150) });
		expect(above.top).toBe(284);
		expect(above.blocked).toBeUndefined();
	});

	it("covers least where nothing is free", () => {
		const left = rect(240, 44, 795, 600);
		const place = placeClear({ at: rect(300, 200, 100, 100), box, area: canvas, avoid: [], keep: [left, rect(240, 644, 800, 80)] });
		expect(place.top).toBe(700);
	});
	it("keeps its side while that is free, and while the pointer is down", () => {
		expect(clear(title, [], { last: "above" }).side).toBe("above");
		expect(clear(title, [subtitle], { last: "below" }).side).toBe("above");
		expect(clear(title, [subtitle], { last: "below", hold: true }).side).toBe("below");
	});
});

describe("A selection, its open card and the objects behind the bar", () => {
	const narrow = rect(0, 0, 256, 140); // only one bar wide
	const at = rect(0, 50, 256, 40);

	it("leaves the selection clear even if it must cover most of a card", () => {
		const picked = rect(0, 43, 256, 9);
		const card = rect(0, 52, 256, 48);
		const place = placeClear({ area: rect(0, 0, 256, 98), box, at: picked, card, avoid: [] });
		expect(overlaps(place, picked)).toBe(false);
		expect(place.blocked).toEqual([card]);
	});

	it("leaves a thin edge of the card clear before avoiding a larger slide or format bar", () => {
		const card = rect(0, 125, 256, 15);
		const above = rect(0, 0, 256, 50);
		for (const options of [{ avoid: [above] }, { avoid: [], keep: [above] }]) {
			const place = placeClear({ area: narrow, box, at, card, ...options });
			expect(overlaps(place, at)).toBe(false);
			expect(overlaps(place, card)).toBe(false);
			expect(place.blocked).toEqual([above]);
		}
	});

	it("minimises the remaining overlap and gives hit testing only the obstructed rectangles", () => {
		const above = rect(0, 0, 256, 50);
		const below = rect(0, 94, 24, 46);
		const place = placeClear({ area: narrow, box, at, avoid: [above], keep: [below] });
		expect(place.top).toBe(at.bottom);
		expect(place.blocked).toEqual([below]);
	});

	it("gives up the usual gap before covering a card that just fits beside the selection", () => {
		const picked = rect(0, 8, 256, 42);
		const card = rect(0, 86, 256, 46);
		const place = placeClear({ area: narrow, box, at: picked, card, avoid: [] });
		expect(place.top).toBe(50);
		expect(place.blocked).toBeUndefined();
	});

	it("gives up a remembered position for a card, even during a press", () => {
		const card = rect(0, 94, 256, 46);
		const place = placeClear({ area: narrow, box, at, card, avoid: [], last: "below", hold: true });
		expect(place.side).toBe("above");
		expect(place.blocked).toBeUndefined();
	});
});
