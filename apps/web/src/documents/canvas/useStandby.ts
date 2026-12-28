import { useState } from "react";
import { useMediaQuery } from "../../lib/hooks";

/**
 * Whether a selected element gets a field that waits for the first letter. Not on a touch screen, where every tap on an
 * element would open the keyboard. `round` is part of the key of the field: the one that was edited goes when editing ends,
 * and a composition with it, while the one that waited stays when editing begins.
 */
export function useStandby(editing: boolean): { waitsForText: boolean; round: number } {
	const touch = useMediaQuery("(pointer: coarse)");
	const [seen, setSeen] = useState({ editing, round: 0 });
	if (seen.editing !== editing) setSeen({ editing, round: seen.round + (seen.editing ? 1 : 0) });
	return { waitsForText: !touch, round: seen.round };
}
