import { describe, expect, it } from "vitest";
import { snapEdges, snapMove } from "../src/documents/modes/slides/snap";

const slide = { w: 1280, h: 720 };
const box = (x: number, y: number, w = 100, h = 60) => ({ x, y, w, h });

describe("snapping on slides", () => {
	it("aligns to edges of others and shows where", () => {
		const { dx, dy, guides } = snapMove(box(203, 400), [box(200, 100)], slide, 6);
		expect([dx, dy]).toEqual([-3, 0]);
		expect(guides).toContainEqual({ axis: "x", at: 200, from: 100, to: 460 });
	});

	it("takes the nearest of two, and nothing beyond its reach", () => {
		expect(snapMove(box(204, 400), [box(200, 100), box(205, 200)], slide, 6).dx).toBe(1);
		expect(snapMove(box(207.5, 400), [box(200, 100, 104)], slide, 1)).toEqual({ dx: 0, dy: 0, guides: [] });
	});

	it("aligns to the middle of the slide", () => {
		expect(snapMove(box(587, 327), [], slide, 6)).toMatchObject({ dx: 3, dy: 3 });
	});

	it("makes equal gaps in a row", () => {
		// The gap between the two is 40, so the third belongs at 380.
		const { dx, guides } = snapMove(box(377, 103, 90), [box(100, 100), box(240, 100)], { w: 5000, h: 5000 }, 6);
		expect(dx).toBe(3);
		expect(guides.filter((guide) => guide.gap)).toHaveLength(2);
	});

	it("snaps only the edge that is dragged", () => {
		const { dx, dy } = snapEdges(box(100, 100, 197, 60), { x: "end" }, [box(300, 300)], slide, 6);
		expect([dx, dy]).toEqual([3, 0]);
		expect(snapEdges(box(303, 100), { x: "end" }, [box(300, 300)], slide, 2).dx).toBe(0);
	});

	it("does nothing with a reach of 0 when nothing is aligned", () => {
		expect(snapMove(box(203, 401), [box(200, 100)], slide, 0)).toEqual({ dx: 0, dy: 0, guides: [] });
	});
});
