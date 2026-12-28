/** `useComposition` for a field that is not drawn by React: input methods, and undo that stays in the field (`FieldHistory`). */
import { IS_MAC } from "../nodes/keys";
import { type Field, historyOf } from "./fieldHistory";

function undoOf({ key, metaKey, ctrlKey, altKey, shiftKey }: KeyboardEvent): -1 | 1 | undefined {
	if (altKey || (IS_MAC ? !metaKey || ctrlKey : !ctrlKey || metaKey)) return undefined;
	if (key.toLowerCase() === "z") return shiftKey ? 1 : -1;
	return !IS_MAC && !shiftKey && key.toLowerCase() === "y" ? 1 : undefined;
}

/** Call it when the field has its first text, and before it gets listeners of its own: they hear of a text that is put back as of any typing. */
export function followField(field: Field): void {
	const history = historyOf(field);
	field.addEventListener("compositionstart", () => history.compositionStart());
	field.addEventListener("compositionend", (event) => void history.compositionEnd((event as CompositionEvent).data ?? ""));
	field.addEventListener("input", () => void history.lateInput());
	field.addEventListener(
		"keydown",
		(given) => {
			const event = given as KeyboardEvent;
			const by = history.isComposing ? undefined : undoOf(event);
			if (by) {
				event.preventDefault();
				event.stopPropagation();
				history.go(by);
			} else if (!event.isComposing && event.keyCode !== 229) {
				// What this key removes is no longer the composition's.
				history.settle();
				history.noticeCaret();
			}
		},
		true,
	);
	field.addEventListener(
		"blur",
		() => {
			history.settle();
			history.close();
		},
		true,
	);
}
