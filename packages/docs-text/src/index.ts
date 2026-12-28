export { addressOf, type Place, placeAt, placeOfRange } from "./address.ts";
export { diffText, type TextChange } from "./diff.ts";
export { editPair, type Range } from "./edits.ts";
export { normalizeSource, textModule } from "./module.ts";
export {
	createTextAnchor,
	KIND_LABELS,
	labelAt,
	MAX_SOURCE_CHARS,
	outerChange,
	parsedOf,
	resolveAnchorRange,
	SOURCE_ROOT,
	sourceOf,
	writeSource,
} from "./source.ts";
export { localImageLinks } from "./local-images.ts";
