import { type RefObject, useLayoutEffect } from "react";
import { agentInboxKey } from "./workspace/inbox";

/**
 * What is on screen: a chat whose thread itself is visible in the window that is in front. Alerts and read positions
 * both ask here. It is looked up when it is needed and is no React state, so a change of it renders nothing.
 */
export interface ShownThread {
	node: string;
	agentId: string;
}

/** A change of place takes several renders, between which a thread is gone or shows for a moment. */
export const SETTLE_MS = 250;

const threads = new Map<Element, ShownThread>();
const listeners = new Set<() => void>();
let covers = 0;
let settling: ReturnType<typeof setTimeout> | undefined;

const notify = () => {
	for (const listener of [...listeners]) listener();
};
const changed = () => {
	clearTimeout(settling);
	settling = setTimeout(notify, SETTLE_MS);
};

/** An unfocused window counts as behind others: the browser does not tell whether it can be seen. */
export const windowInFront = (): boolean => document.visibilityState === "visible" && document.hasFocus();

/** Whether the owner can see `el`, the transcript of a thread. */
export function isOnScreen(el: Element): boolean {
	return windowInFront() && covers === 0 && el.getClientRects().length > 0 && el.checkVisibility?.({ visibilityProperty: true }) !== false;
}

/** The threads on screen by their inbox key: several side by side, or the docked one. */
export function threadsOnScreen(): ReadonlyMap<string, ShownThread> {
	return new Map([...threads].filter(([el]) => isOnScreen(el)).map(([, thread]) => [agentInboxKey(thread.node, thread.agentId), thread]));
}

/** Calls `listener` when a thread may have come on screen: at once with the window, else when the place has settled. */
export function onScreenChange(listener: () => void): () => void {
	listeners.add(listener);
	window.addEventListener("focus", listener);
	document.addEventListener("visibilitychange", listener);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("focus", listener);
		document.removeEventListener("visibilitychange", listener);
	};
}

/** Every transcript of an agent registers itself, wherever it is mounted. A layout effect, to be in time for the alerts of the same render. */
export function useShownThread(transcript: RefObject<Element | null>, node: string, agentId: string) {
	useLayoutEffect(() => {
		const el = transcript.current;
		if (!el) return;
		threads.set(el, { node, agentId });
		changed();
		// A pane that was only hidden comes back without a render of its thread.
		const observer = typeof IntersectionObserver !== "undefined" ? new IntersectionObserver(changed) : undefined;
		observer?.observe(el);
		return () => {
			observer?.disconnect();
			threads.delete(el);
			changed();
		};
	}, [transcript, node, agentId]);
}

/** For what fills the window while the thread behind it stays mounted: Settings, a slide show. */
export function useCoversThreads() {
	useLayoutEffect(() => {
		covers++;
		changed();
		return () => {
			covers--;
			changed();
		};
	}, []);
}
