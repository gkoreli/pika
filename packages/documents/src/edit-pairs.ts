/** The old and new text of an agent's change: checked, cut, and counted. */
import { type AgentChange, DOCUMENT_LIMITS as LIMITS, DocumentError, type EditPair, type EditText } from "./types.ts";

export const sizeOfEdits = ({ edits }: AgentChange) => (edits ? JSON.stringify(edits).length : 0);
export const pendingEditChars = (changes: readonly AgentChange[]) => changes.reduce((sum, c) => sum + (c.status === "pending" ? sizeOfEdits(c) : 0), 0);
function cutText({ text, cut }: EditText, max: number): EditText {
	if (text.length <= max) return { text, ...(cut && { cut }) };
	const code = text.charCodeAt(max - 1);
	return { text: text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max), cut: true };
}
/** The pairs of a type module, checked and cut to what one change may hold. `anchors` is the number of anchors that are stored. */
export function requireEdits(edits: readonly EditPair[], anchors: number): EditPair[] {
	const isText = (value: unknown) => typeof (value as EditText | null | undefined)?.text === "string";
	const malformed = () => new DocumentError("invalid_request", "Malformed edit pair");
	if (!Array.isArray(edits)) throw malformed();
	let room: number = LIMITS.editChars;
	return edits.slice(0, LIMITS.opsPerEdit).map((pair: EditPair | null) => {
		if (!pair || !["replaced", "inserted", "deleted"].includes(pair.kind) || typeof pair.label !== "string") throw malformed();
		const { kind, label, anchor } = pair;
		if (kind === "inserted" ? pair.before !== undefined : !isText(pair.before)) throw malformed();
		if (kind === "deleted" ? pair.after !== undefined || anchor !== undefined : !isText(pair.after)) throw malformed();
		if (anchor !== undefined && (!Number.isInteger(anchor) || anchor < 0)) throw malformed();
		let before = pair.before && cutText(pair.before, LIMITS.editTextChars);
		let after = pair.after && cutText(pair.after, LIMITS.editTextChars);
		const size = (before?.text.length ?? 0) + (after?.text.length ?? 0);
		if (size <= room) room -= size;
		else {
			// Half a pair would compare nothing, and a later one that happens to fit would look like the more important one.
			room = 0;
			before &&= { text: "", cut: true };
			after &&= { text: "", cut: true };
		}
		return {
			kind,
			label: cutText({ text: label }, LIMITS.editLabelChars).text,
			...(anchor !== undefined && anchor < anchors && { anchor }),
			...(before && { before }),
			...(after && { after }),
		};
	});
}
