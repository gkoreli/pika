/** Whether an input method is writing: the browser drops what it commits when its field has gone from the page. */
import { useSyncExternalStore } from "react";

/** The editors write what was committed up to 60 ms after the end. */
const WRITTEN_MS = 100;

let field: Node | undefined;
let ending: ReturnType<typeof setTimeout> | undefined;
/** One for all: who begins to ask during a composition hears of it too. */
const listeners = new Set<() => void>();
const tell = () => {
	for (const listener of [...listeners]) listener();
};
const begin = ({ target }: Event) => {
	clearTimeout(ending);
	field = target as Node;
	tell();
};
const end = () => {
	clearTimeout(ending);
	ending = setTimeout(() => {
		field = undefined;
		tell();
	}, WRITTEN_MS);
};
export function subscribeComposing(changed: () => void): () => void {
	if (typeof window === "undefined") return () => {};
	// The table or source controller is there before anybody can compose in it, and asks from then on.
	if (listeners.size === 0) {
		window.addEventListener("compositionstart", begin, true);
		window.addEventListener("compositionend", end, true);
	}
	listeners.add(changed);
	return () => {
		listeners.delete(changed);
		if (listeners.size > 0) return;
		clearTimeout(ending);
		field = undefined;
		window.removeEventListener("compositionstart", begin, true);
		window.removeEventListener("compositionend", end, true);
	};
}
/** The same without rendering, as long as something is mounted that calls `useComposing` or `subscribeComposing`. */
export const composingNow = (): boolean => field?.isConnected === true;
/** True while `asked` and an input method writes, or has just ended. Renders only when that changes. */
export function useComposing(asked: boolean): boolean {
	return useSyncExternalStore(subscribeComposing, () => asked && composingNow());
}
