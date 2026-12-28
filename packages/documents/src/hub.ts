/** Connects live clients to the authority of a Yjs document. */
import type { AuthorityEvent, DocumentAuthority } from "./authority.ts";
import { type HubConnection, proposalFrame, SharedHub } from "./hub-base.ts";
import { encodeFrame, FRAME_UPDATE } from "./wire.ts";

export * from "./hub-base.ts";

export class DocumentHub extends SharedHub<DocumentAuthority> {
	/** Give this to the authority as `emit`. */
	publish(event: AuthorityEvent): void {
		if (event.type === "proposal") {
			const frame = proposalFrame(event.id, event.entry);
			for (const c of this.others(undefined)) c.send(frame);
			return;
		}
		if (event.type !== "update") return this.publishShared(event);
		const frame = encodeFrame({ kind: FRAME_UPDATE, n: 0, payload: event.bytes, ...(event.changeId && { changeId: event.changeId }) });
		for (const c of this.others(event.source)) c.send(frame);
	}
	protected override content(vector: Uint8Array): { vector: Uint8Array; missing: Uint8Array } {
		const authority = this.authority();
		return { missing: authority.encodeState(vector), vector: authority.stateVector() };
	}
	protected override applyUpdate(connection: HubConnection, bytes: Uint8Array): void {
		this.authority().applyOwnerUpdate(bytes, connection);
	}
}
