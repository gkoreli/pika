/** What everything that is dragged with pointer events has in common. */

/** How far the pointer goes, in pixels, before a press is a drag and no longer a click. */
export const DRAG_THRESHOLD = 4;
const EDGE = 48;

/** How far to scroll in one frame while the pointer rests at `value`, near or past an edge of what scrolls. */
export const edgeScroll = (value: number, low: number, high: number): number =>
	Math.max(-EDGE, Math.min(EDGE, Math.min(0, value - low - EDGE) + Math.max(0, value - high + EDGE))) / 3;
