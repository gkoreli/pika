/**
 * A menu gives the focus back only when it has faded out, about 150 ms after a choice. What the owner has focused by
 * then keeps it: letters typed there would go elsewhere.
 */

/** Whether something has the focus that is neither in a closing menu nor a helper of one. */
function focusTaken(): boolean {
	const at = document.activeElement;
	return at !== null && at !== document.body && !at.closest("[data-closed], [data-base-ui-focus-guard]");
}

/** For the choice of an item: the item takes the focus in its own handler, after this one, and keeps it while the menu fades out. */
export const focusAfterChoice = (focus: () => void): void => queueMicrotask(focus);

/**
 * For `finalFocus` of a menu, popover, or field: runs `focus` unless the focus is somewhere already. Looked at only when
 * the menu is out of the page, because one that goes away with its control is never marked as closed.
 */
export const returnFocusTo = (focus: () => void) => (): false => {
	queueMicrotask(() => {
		if (!focusTaken()) focus();
	});
	return false;
};
