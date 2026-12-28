import type { ModeShell } from "../../mode";

/** Comparison keeps a crossed-out thumbnail for each deleted slide. The
 * other numbers must match the proposed deck used by Present and export. */
export function slideNumbers(slides: readonly { id: string }[], shell: ModeShell) {
	const removed = new Set<string>();
	if (shell.readOnly) {
		for (const { part } of shell.changes) {
			if (part?.kind === "deleted" && part.anchor?.kind === "slide") removed.add((part.anchor.data as { slide: string }).slide);
		}
	}
	const numbers = new Map<string, number>();
	for (const slide of slides) if (!removed.has(slide.id)) numbers.set(slide.id, numbers.size + 1);
	return numbers;
}
