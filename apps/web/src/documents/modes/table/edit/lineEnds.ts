/** Home and End in an open field. On a Mac the browser scrolls the page with them, here the rows, and leaves the caret where it is. */
import type { KeyboardEvent } from "react";

const isMac = (): boolean => /Mac|iP(?:hone|ad)/.test(navigator.platform);

/** Moves the caret to an end of its line, with Shift the selection. True when the key was taken; elsewhere the browser does it. */
export function toLineEnd({ key, shiftKey, altKey, metaKey, ctrlKey, currentTarget: field }: KeyboardEvent<HTMLTextAreaElement>): boolean {
	if ((key !== "Home" && key !== "End") || altKey || metaKey || ctrlKey || !isMac()) return false;
	const { value, selectionStart, selectionEnd, selectionDirection } = field;
	const [anchor, caret] = selectionDirection === "backward" ? [selectionEnd, selectionStart] : [selectionStart, selectionEnd];
	const next = value.indexOf("\n", caret);
	const end = key === "Home" ? value.slice(0, caret).lastIndexOf("\n") + 1 : next < 0 ? value.length : next;
	const from = shiftKey ? anchor : end;
	field.setSelectionRange(Math.min(from, end), Math.max(from, end), end < from ? "backward" : "forward");
	// A long text scrolls inside of its field.
	if (end === 0) field.scrollTop = 0;
	else if (end === value.length) field.scrollTop = field.scrollHeight;
	return true;
}
