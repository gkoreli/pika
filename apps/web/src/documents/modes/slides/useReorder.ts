import { type PointerEvent, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { DRAG_THRESHOLD, edgeScroll } from "../../dragging";
import type { SlidesView } from "./view";

/** Between which slides something goes, by their IDs: others can change the deck during a drag. Null is an end of the deck. */
interface Place {
	above: string | null;
	below: string | null;
	/** Moved slides that stay between the two are above the line. */
	behindMoved: boolean;
}
interface Drag {
	/** The slide that was pressed. */
	slide: string;
	ids: string[];
	place: Place;
}

/** Over another slide, what is dragged takes its place, on whichever half: a drop there must not end where it began. */
function placeAt(list: HTMLElement, ids: string[], y: number): Place | null {
	const box = list.getBoundingClientRect();
	// Past the list is its edge: the head is above the first slide and the foot below the last one, once it has scrolled there.
	const inside = Math.max(box.top, Math.min(box.bottom, y));
	const thumbs = [...list.querySelectorAll<HTMLElement>("[data-slide-thumb]")];
	const order = thumbs.map((node) => node.dataset.slideThumb!);
	const rects = thumbs.map((node) => node.getBoundingClientRect());
	const moved = order.flatMap((id, i) => (ids.includes(id) ? [i] : []));
	if (moved.length === 0) return null;
	const at = rects.findIndex((rect) => inside < rect.bottom);
	let line = at;
	if (at === -1) line = order.length;
	else if (at > moved.at(-1)! || (at >= moved[0]! && inside >= rects[at]!.top + rects[at]!.height / 2)) line = at + 1;
	const stays = (id: string) => !ids.includes(id);
	return {
		above: order.slice(0, line).findLast(stays) ?? null,
		below: order.slice(line).find(stays) ?? null,
		behindMoved: line > 0 && !stays(order[line - 1]!),
	};
}

/** Where the line is now: behind the slide above it, or before the one below when that is gone. Null when both are gone. */
function lineOf(order: string[], { ids, place }: Drag): number | null {
	const { above, below, behindMoved } = place;
	let line = above === null ? 0 : order.indexOf(above) + 1;
	if (above !== null && line === 0) {
		line = below === null ? order.length : order.indexOf(below);
		return line === -1 ? null : line;
	}
	while (behindMoved && line < order.length && ids.includes(order[line]!)) line += 1;
	return line;
}

/** Moves the chosen slides with a mouse or a pen. A finger scrolls. `beforeMove` is called right before the deck changes. */
export function useReorder(view: SlidesView, list: RefObject<HTMLElement | null>, readOnly: boolean, beforeMove: () => void) {
	const [drag, setDrag] = useState<Drag | null>(null);
	const ghost = useRef<HTMLDivElement>(null);
	const pointer = useRef({ x: 0, y: 0 });
	const press = useRef<{ cancel(): void; forget(): void } | null>(null);
	const carry = () => {
		const { x, y } = pointer.current;
		if (ghost.current) ghost.current.style.transform = `translate(${x + 8}px, ${y + 8}px)`;
	};
	const dragging = drag !== null;
	useLayoutEffect(() => {
		if (dragging) carry();
	}, [dragging]);
	// Also when the document stops being editable.
	useEffect(() => {
		void readOnly;
		return () => press.current?.cancel();
	}, [readOnly]);

	const drop = (dropped: Drag) => {
		const { deck, slideId } = view.get();
		const order = deck!.slides.map((slide) => slide.id);
		const line = lineOf(order, dropped);
		const ids = order.filter((id) => dropped.ids.includes(id));
		if (line === null || ids.length === 0) return;
		const stays = (id: string) => !ids.includes(id);
		const above = order.slice(0, line).filter(stays);
		if ([...above, ...ids, ...order.slice(line).filter(stays)].join() === order.join()) return;
		// Somebody may have deleted the open one of them, and another slide is open since.
		view.pickSlides(ids, ids.find((id) => id === slideId) ?? ids.find((id) => id === dropped.slide) ?? ids[0]!);
		beforeMove();
		view.moveSlides(above.at(-1) ?? null);
	};

	const onPointerDown = (event: PointerEvent) => {
		const slide = (event.target as Element).closest<HTMLElement>("[data-slide-thumb]")?.dataset.slideThumb;
		if (readOnly || !slide || event.button !== 0 || event.pointerType === "touch") return;
		press.current?.forget();
		const { pointerId, clientX, clientY } = event;
		const element = list.current!;
		let now: Drag | null = null;
		/** It was a drag, also after it was cancelled: the click at the end of it means nothing. */
		let began = false;
		const show = (next: Drag | null) => {
			now = next;
			setDrag(next);
		};
		const follow = () => {
			if (!now) return;
			const place = placeAt(element, now.ids, pointer.current.y);
			if (!place) return show(null);
			const { above, below, behindMoved } = now.place;
			if (place.above !== above || place.below !== below || place.behindMoved !== behindMoved) show({ ...now, place });
		};
		const tick = () => {
			if (!now) return;
			requestAnimationFrame(tick);
			const { top, bottom } = element.getBoundingClientRect();
			const before = element.scrollTop;
			element.scrollTop += edgeScroll(pointer.current.y, top, bottom);
			// Only then: at the end of the list the line stays with its slides while others change the deck.
			if (element.scrollTop !== before) follow();
		};
		const begin = () => {
			began = true;
			const { deck, slides, slideId } = view.get();
			if (!deck!.slides.some(({ id }) => id === slide)) return;
			// First, so that a text that is being written ends and is kept.
			element.querySelector<HTMLElement>(`[data-slide-thumb="${slide}"]`)?.focus({ preventScroll: true });
			const ids = slides.includes(slide) ? slides : [slide];
			view.pickSlides(ids, slides.includes(slide) ? slideId! : slide);
			element.setPointerCapture(pointerId);
			const place = placeAt(element, ids, pointer.current.y);
			if (!place) return;
			show({ slide, ids, place });
			requestAnimationFrame(tick);
		};

		const listening = new AbortController();
		const forget = () => {
			show(null);
			listening.abort();
		};
		const on = <K extends keyof WindowEventMap>(type: K, listener: (event: WindowEventMap[K]) => void) =>
			window.addEventListener(type, listener, { capture: true, signal: listening.signal });
		const mine = (listener: () => void) => (moved: globalThis.PointerEvent) => moved.pointerId === pointerId && listener();
		// On the window: the first move of a quick hand can be outside of the strip already.
		on("pointermove", (moved) => {
			if (moved.pointerId !== pointerId) return;
			pointer.current = { x: moved.clientX, y: moved.clientY };
			if (!began && Math.hypot(moved.clientX - clientX, moved.clientY - clientY) > DRAG_THRESHOLD) begin();
			carry();
			follow();
		});
		on(
			"pointerup",
			mine(() => {
				const dropped = now;
				forget();
				if (began) {
					const swallow = (click: MouseEvent) => click.stopPropagation();
					window.addEventListener("click", swallow, { capture: true, once: true });
					setTimeout(() => window.removeEventListener("click", swallow, true));
				}
				if (dropped) drop(dropped);
			}),
		);
		on("pointercancel", mine(forget));
		// The release may not be heard behind a menu or another window. `buttons` does not tell: some tools leave it 0 in every move.
		// A drag that began goes on listening without its slides, for the click at its end.
		const lose = () => (began ? show(null) : forget());
		on("contextmenu", lose);
		// The focus that goes from one element to another comes by here too.
		on("blur", (event) => event.target === event.currentTarget && lose());
		// Wherever it is: the click that follows belongs to that press.
		on("pointerdown", mine(forget));
		on(
			"lostpointercapture",
			mine(() => show(null)),
		);
		on("keydown", (key) => {
			if (key.key !== "Escape" || !now) return;
			key.preventDefault();
			key.stopPropagation();
			show(null);
		});
		press.current = { cancel: () => show(null), forget };
	};
	return { drag, ghost, onPointerDown, lineIn: (order: string[]) => drag && lineOf(order, drag) };
}
