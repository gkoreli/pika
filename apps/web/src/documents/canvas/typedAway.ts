import { isComposing } from "../hooks";

/**
 * Somebody types where nothing can be written, such as on a picture or a slide in the strip. The browser gives the keys as
 * they are, without an input method, and the Backspace that is to correct the word would delete the whole thing. After
 * letters it therefore deletes nothing until another key, a click, or another selection.
 */
export class TypedAway {
	#on: string | null = null;

	/** Whether the key does nothing. To be asked for every key, also those of an input method. */
	swallows(event: React.KeyboardEvent, selected: readonly string[]): boolean {
		const { key } = event;
		const on = selected.join();
		if (isComposing(event)) {
			this.#on = on;
			return true;
		}
		if (key === "Backspace" || key === "Delete") return this.#on === on && on !== "";
		// Space can move the canvas, and is part of typing only among letters.
		if (key === " " || key === "Shift" || key === "CapsLock") return false;
		const letter = key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey;
		this.#on = letter ? on : null;
		return false;
	}
	clear(): void {
		this.#on = null;
	}
}
