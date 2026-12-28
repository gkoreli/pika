/** Counts what one client asked for and has no answer to, for the pretended networks of the tests. */
import type { ClientMessage, ServerMessage } from "../src/wire.ts";

export class Unanswered {
	/** The most subscriptions one query had without an answer at a time. */
	most = 0;
	#open = new Map<string, { n: number; first: boolean }[]>();

	sent(data: string | Uint8Array): void {
		if (typeof data !== "string") return;
		const message = JSON.parse(data) as ClientMessage;
		if (message.t === "hello") this.#open.clear();
		if (message.t !== "table.subscribe" && message.t !== "table.version_subscribe") return;
		const open = [...(this.#open.get(message.q) ?? []), { n: message.n, first: message.from === undefined }];
		this.#open.set(message.q, open);
		this.most = Math.max(this.most, open.length);
	}
	got(data: string | Uint8Array): void {
		if (typeof data !== "string") return;
		const message = JSON.parse(data) as ServerMessage;
		if (message.t === "nack")
			for (const [q, open] of this.#open)
				this.#open.set(
					q,
					open.filter(({ n }) => n !== message.n),
				);
		if (message.t !== "table.revision") return;
		const open = this.#open.get(message.q) ?? [];
		if (open[0]?.first === !message.change) this.#open.set(message.q, open.slice(1));
	}
}
