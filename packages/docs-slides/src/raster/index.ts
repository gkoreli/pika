/** A slide as PNG, without a browser. A separate entry, because the engine behind it is large. */
import { RasterEngine, type RasterFont, type RasterOptions, type RasterResult } from "@pika/docs-canvas/raster";
import type { Deck, Slide } from "../model/types.ts";
import { renderSlide } from "../render/slide.ts";

export type { RasterFont, RasterOptions, RasterResult } from "@pika/docs-canvas/raster";

export class Rasterizer {
	readonly #engine: RasterEngine;

	private constructor(engine: RasterEngine) {
		this.#engine = engine;
	}

	static async create(module: WebAssembly.Module, fonts: readonly RasterFont[]): Promise<Rasterizer> {
		return new Rasterizer(await RasterEngine.create(module, fonts));
	}

	render(deck: Deck, slide: Slide, options: RasterOptions): Promise<RasterResult> {
		const images = slide.elements.flatMap((el) => (el.type === "image" && el.asset !== null ? [el.asset] : []));
		return this.#engine.render({ size: deck.size, images, node: (asset) => renderSlide(deck, slide, { asset }) }, options);
	}
}
