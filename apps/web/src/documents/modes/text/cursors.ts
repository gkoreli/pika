/** The carets of other windows in the rich view. Each side writes its own as positions in the source. */
import { sourceOf } from "@pika/docs-text";
import type { DocumentSession } from "@pika/documents";
import { Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import * as Y from "yjs";

export interface RemoteCursor {
	id: number;
	label: string;
	start: number;
	end: number;
}

export function writeCursor(session: DocumentSession, start: number, end: number): void {
	const text = sourceOf(session.doc);
	const at = (offset: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, offset, -1));
	session.awareness.setLocalStateField("cursor", { start: at(start), end: at(end) });
}

/** What other windows wrote comes over the network: anything malformed is no cursor. */
export function readCursors(session: DocumentSession): RemoteCursor[] {
	const found: RemoteCursor[] = [];
	for (const [id, state] of session.awareness.getStates()) {
		const cursor = state.cursor as { start?: unknown; end?: unknown } | undefined;
		if (id === session.awareness.clientID || !cursor?.start || !cursor.end) continue;
		const at = (value: unknown) => {
			const position = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(value), session.doc);
			return position?.type === sourceOf(session.doc) ? position.index : undefined;
		};
		const [start, end] = [at(cursor.start), at(cursor.end)];
		if (start === undefined || end === undefined) continue;
		const label = session.presence.get().find((entry) => entry.clientId === String(id))?.label ?? "Another window";
		found.push({ id, label, start, end });
	}
	return found;
}

export const cursorsKey = new PluginKey<DecorationSet>("pika-cursors");

export function cursorsPlugin(): Plugin {
	return new Plugin<DecorationSet>({
		key: cursorsKey,
		state: {
			init: () => DecorationSet.empty,
			apply(tr, old) {
				const cursors = tr.getMeta(cursorsKey) as RemoteCursor[] | undefined;
				if (!cursors) return old.map(tr.mapping, tr.doc);
				return DecorationSet.create(
					tr.doc,
					cursors.flatMap(({ id, label, start, end }) => {
						const caret = () => {
							const node = document.createElement("span");
							node.className = "doc-cursor";
							node.title = label;
							return node;
						};
						const widget = Decoration.widget(end, caret, { key: `cursor-${id}`, side: 10 });
						const [from, to] = [Math.min(start, end), Math.max(start, end)];
						return from === to ? [widget] : [Decoration.inline(from, to, { class: "doc-cursor-range" }), widget];
					}),
				);
			},
		},
		props: { decorations: (state) => cursorsKey.getState(state) },
	});
}
