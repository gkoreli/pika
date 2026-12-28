/**
 * Rule 3 state machine: the single function that validates every entry transition.
 * Every disallowed step throws `OutboxTransitionError` naming the entry's id.
 */
import type { Entry, HolderRemove, RemovalReason } from "./types.ts";

export class OutboxTransitionError extends Error {
	readonly entryId: string;

	constructor(entryId: string, message: string) {
		super(message);
		this.name = "OutboxTransitionError";
		this.entryId = entryId;
	}
}

export interface TransitionContext {
	readonly holderId: string;
	readonly mayHaveBeenSent?: boolean;
	readonly putIds?: ReadonlySet<string>;
}

const isHolderRemove = (next: Entry | HolderRemove): next is HolderRemove => !("state" in next);

function assertRemovalAllowed(current: Entry | undefined, remove: HolderRemove, ctx: TransitionContext): "removed" {
	if (!current) {
		throw new OutboxTransitionError(remove.id, `Cannot remove entry ${remove.id}: it does not exist`);
	}
	if ("into" in remove) {
		if (!remove.into || remove.into === remove.id || !ctx.putIds?.has(remove.into)) {
			throw new OutboxTransitionError(
				remove.id,
				`Cannot move entry ${remove.id} into ${remove.into}: target entry must be put in the same write`,
			);
		}
		return "removed";
	}
	const because: RemovalReason = remove.because;
	switch (current.state) {
		case "open":
			if (because === "cancelled") return "removed";
			throw new OutboxTransitionError(remove.id, `Cannot remove open entry ${remove.id} because "${because}" (only "cancelled" is allowed)`);
		case "pending":
			if (because === "kept by the server" || because === "discarded" || because === "refused without words") return "removed";
			if (because === "undone") {
				if (ctx.mayHaveBeenSent) {
					throw new OutboxTransitionError(remove.id, `Cannot undo pending entry ${remove.id}: it may already have been sent`);
				}
				return "removed";
			}
			throw new OutboxTransitionError(
				remove.id,
				`Cannot remove pending entry ${remove.id} because "${because}" (only "kept by the server", "discarded", "refused without words", or un-sent "undone" is allowed)`,
			);
		case "confirmed":
			if (because === "contained in the snapshot") return "removed";
			throw new OutboxTransitionError(
				remove.id,
				`Cannot remove confirmed entry ${remove.id} because "${because}" (only "contained in the snapshot" is allowed)`,
			);
		case "returned":
			if (because === "discarded") return "removed";
			throw new OutboxTransitionError(
				remove.id,
				`Cannot remove returned entry ${remove.id} because "${because}" (only "discarded" is allowed)`,
			);
	}
}

/**
 * Validates one Rule 3 step and returns the resulting entry (or `"removed"`).
 * Throws `OutboxTransitionError` with the entry's id on any step not permitted by Rule 3.
 */
export function transition(current: Entry | undefined, next: Entry | HolderRemove, ctx: TransitionContext): Entry | "removed" {
	if (isHolderRemove(next)) {
		return assertRemovalAllowed(current, next, ctx);
	}

	// Rule 2 holder invariant on target state.
	if (next.state === "returned") {
		if (next.holder !== undefined) {
			throw new OutboxTransitionError(next.id, `Returned entry ${next.id} must not name a holder`);
		}
	} else if (next.holder !== ctx.holderId) {
		throw new OutboxTransitionError(next.id, `Entry ${next.id} in state "${next.state}" must name holder ${ctx.holderId}`);
	}

	if (!current) {
		if (next.state === "open" || next.state === "pending" || next.state === "returned") return next;
		if (next.state === "confirmed" && next.theirs === true) return next;
		throw new OutboxTransitionError(next.id, `Cannot create new entry ${next.id} directly in state "confirmed" unless theirs=true`);
	}

	switch (current.state) {
		case "open":
			if (next.state === "open" || next.state === "pending" || next.state === "returned") return next;
			throw new OutboxTransitionError(next.id, `Cannot transition entry ${next.id} from "open" to "${next.state}"`);
		case "pending":
			if (next.state === "confirmed" || next.state === "returned") return next;
			throw new OutboxTransitionError(next.id, `Cannot transition entry ${next.id} from "pending" to "${next.state}"`);
		case "confirmed":
			throw new OutboxTransitionError(next.id, `Cannot transition confirmed entry ${next.id} to "${next.state}"`);
		case "returned":
			if (next.state === "open") return next;
			throw new OutboxTransitionError(next.id, `Cannot transition returned entry ${next.id} to "${next.state}" (only "open" is allowed)`);
	}
}
