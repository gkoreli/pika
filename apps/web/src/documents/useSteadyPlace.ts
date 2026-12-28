import { useCallback, useEffect, useRef } from "react";
import { placeClear, type Room } from "./floating";

/** Remember the side for the same slide selection. Other modes always prefer the nearest free place. */
export function useSteadyPlace(keep: (() => DOMRect[]) | undefined, of: string | undefined) {
	const side = useRef<{ of: string | undefined; name: string }>(undefined);
	const held = useRef(false);
	useEffect(() => {
		const press = (event: PointerEvent) => {
			held.current = event.type === "pointerdown";
		};
		const types = ["pointerdown", "pointerup", "pointercancel"] as const;
		for (const type of types) window.addEventListener(type, press, true);
		return () => {
			for (const type of types) window.removeEventListener(type, press, true);
		};
	}, []);
	return useCallback(
		(room: Room) => {
			if (!keep) return placeClear(room);
			const last = side.current?.of === of ? side.current?.name : undefined;
			const place = placeClear({ ...room, keep: keep(), last, hold: held.current });
			side.current = { of, name: place.side };
			return place;
		},
		[keep, of],
	);
}
