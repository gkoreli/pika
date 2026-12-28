import type { SvgNode } from "./render/node.ts";

/** One page as something to draw, whatever draws it. */
export interface Picture {
	/** Size of the page in units. */
	size: { w: number; h: number };
	/** Ids of the images the page uses. */
	images: Iterable<string>;
	/** Draws the page. `asset` answers with the address of an image, and null for one that is not there. */
	node(asset: (id: string) => string | null): SvgNode;
}
/** A picture of a place in a document, and the name of that place in words. */
export interface NamedPicture extends Picture {
	images: string[];
	label: string;
}
