/** The shortcuts of the rich view as they are shown. What they do is in `KEYS` and in the keymaps of the view. */
import { IS_MAC } from "../../../nodes/keys";

const shown = (mac: string, other: string) => (IS_MAC ? mac : other);

export const SHORTCUTS = {
	undo: shown("⌘Z", "Ctrl+Z"),
	redo: shown("⇧⌘Z", "Ctrl+Shift+Z"),
	strong: shown("⌘B", "Ctrl+B"),
	em: shown("⌘I", "Ctrl+I"),
	strike: shown("⇧⌘X", "Ctrl+Shift+X"),
	code: shown("⌘E", "Ctrl+E"),
	link: shown("⌘K", "Ctrl+K"),
} as const;

/** Opens the controls for where the caret is: the bar at a selection, the menu of a table, or the menu of a line. */
export const MENU_KEYS = shown("⌥F10", "Alt+F10");
