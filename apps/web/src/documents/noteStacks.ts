/** A stack starts where its first card would stand. Use the closed
 * heights, never the changing height of a reply or an expanded excerpt. */
export interface NotePosition {
	id: string;
	top: number;
	height: number;
}
export interface NoteStack {
	ids: string[];
	top: number;
	height: number;
}
export function stackNotes(places: readonly NotePosition[]): NoteStack[] {
	const result: NoteStack[] = [];
	for (const { id, top, height } of places) {
		const last = result.at(-1);
		if (last && top < last.top + last.height + 16) {
			last.ids.push(id);
			last.height = Math.max(last.height, height);
		} else result.push({ ids: [id], top, height });
	}
	return result;
}
