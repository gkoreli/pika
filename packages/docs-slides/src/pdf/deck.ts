import type { Deck } from "../model/types.ts";
import { renderSlide } from "../render/slide.ts";
import type { Picture } from "@pika/docs-canvas/pdf";

/** The slides of a deck as pages. Without the prompts of empty placeholders, which are for the editor only. */
export const slidePictures = (deck: Deck): Picture[] =>
	deck.slides.map((slide, i) => ({ size: deck.size, node: (asset) => renderSlide(deck, slide, { asset, scope: `p${i}` }) }));
