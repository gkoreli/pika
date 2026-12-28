/**
 * Phone viewport (`< 640 px`) helpers: one thing on screen at a time, separate from desktop choices, and closed by the
 * browser's Back button.
 */
import { useEffect, useRef, useState } from "react";
import { useMediaQuery } from "./hooks";

export const PHONE_MAX_PX = 639;
export const PHONE_MEDIA_QUERY = `(max-width: ${PHONE_MAX_PX}px)`;

export function isPhoneViewport(): boolean {
	return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(PHONE_MEDIA_QUERY).matches;
}

export function usePhoneViewport(): boolean {
	return useMediaQuery(PHONE_MEDIA_QUERY);
}

let sheetSeq = 0;

/**
 * While `open` is true, pushes a history entry so the browser's Back button closes the overlay instead of leaving the
 * page. Closing by a button pops only our own entry; unmounting (e.g. after navigating away) leaves history alone.
 */
export function usePhoneBack(open: boolean, onClose: () => void): void {
	const closeRef = useRef(onClose);
	closeRef.current = onClose;
	const tokenRef = useRef<string | null>(null);
	const poppedRef = useRef(false);

	useEffect(() => {
		if (!open) {
			const token = tokenRef.current;
			tokenRef.current = null;
			if (token && !poppedRef.current && window.history.state?.pikaPhoneSheet === token) {
				window.history.back();
			}
			poppedRef.current = false;
			return;
		}
		const token = `sheet-${++sheetSeq}`;
		tokenRef.current = token;
		poppedRef.current = false;
		const baseState =
			window.history.state && typeof window.history.state === "object" ? (window.history.state as Record<string, unknown>) : {};
		try {
			window.history.pushState({ ...baseState, pikaPhoneSheet: token }, "");
		} catch {
			// Sandboxed or restricted history: Back close simply does not apply.
		}
		const onPop = (event: PopStateEvent) => {
			if (tokenRef.current !== token) return;
			const nextState = event.state && typeof event.state === "object" ? (event.state as Record<string, unknown>) : null;
			if (nextState?.pikaPhoneSheet === token) return;
			poppedRef.current = true;
			tokenRef.current = null;
			closeRef.current();
		};
		window.addEventListener("popstate", onPop);
		return () => {
			window.removeEventListener("popstate", onPop);
		};
	}, [open]);
}

/** Tracks `window.visualViewport` so bottom sheets stay above an on-screen phone keyboard. */
export function useVisualViewportInset(active: boolean): { bottom: number; maxHeight: number } {
	const read = () => {
		if (typeof window === "undefined") return { bottom: 0, maxHeight: 600 };
		const vv = window.visualViewport;
		if (!vv) return { bottom: 0, maxHeight: Math.max(180, Math.round(window.innerHeight - 48)) };
		const bottom = Math.max(0, Math.round(window.innerHeight - (vv.offsetTop + vv.height)));
		const maxHeight = Math.max(180, Math.round(vv.height - 48));
		return { bottom, maxHeight };
	};
	const [inset, setInset] = useState(read);
	useEffect(() => {
		if (!active || typeof window === "undefined") return;
		const update = () => setInset(read());
		update();
		const vv = window.visualViewport;
		vv?.addEventListener("resize", update);
		vv?.addEventListener("scroll", update);
		window.addEventListener("resize", update);
		return () => {
			vv?.removeEventListener("resize", update);
			vv?.removeEventListener("scroll", update);
			window.removeEventListener("resize", update);
		};
	}, [active]);
	return inset;
}
