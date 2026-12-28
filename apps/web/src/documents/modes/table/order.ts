/** When the rows on screen may change their order. The grid and the board ask the same question. */

export interface OrderState {
	editing: boolean;
	composing: boolean;
	dragging: boolean;
	selectedCells: number;
}

/** `hold` while a row that moves away would take something out of the owner's hands. */
export function orderDecision(state: OrderState): "apply" | "hold" {
	return state.editing || state.composing || state.dragging || state.selectedCells > 1 ? "hold" : "apply";
}

export const waitingText = ({ count, atLeast }: { count: number; atLeast: boolean }): string =>
	`${count}${atLeast ? "+" : ""} ${count === 1 && !atLeast ? "change" : "changes"} waiting`;
