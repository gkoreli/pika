import type { Awareness } from "y-protocols/awareness";
import type { DocAnchor, PresenceEntry } from "./types.ts";

/** The other windows and devices of the owner in an awareness. */
export function peersOf(awareness: Awareness): PresenceEntry[] {
	return [...awareness.getStates()].flatMap(([clientId, state]): PresenceEntry[] => {
		if (clientId === awareness.clientID) return [];
		const { user, anchor } = state as { user?: { label?: unknown }; anchor?: DocAnchor };
		const label = typeof user?.label === "string" ? user.label : "Another window";
		return [{ clientId: String(clientId), author: { kind: "owner" }, label, ...(anchor && { anchor }) }];
	});
}
