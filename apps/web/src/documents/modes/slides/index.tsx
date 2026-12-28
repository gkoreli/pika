import { slidesModule } from "@pika/docs-slides";
import { nearestPage } from "../../canvas/nearestPage";
import type { DocumentMode } from "../../mode";
import { Canvas } from "./Canvas";
import { pptxFile } from "./export";
import { MenuItems } from "./MenuItems";
import { pdfFile } from "./pdf";
import "../../canvas/ground.css";
import "./slides.css";
import { Strip } from "./Strip";
import { Toolbar } from "./Toolbar";
import { viewOf } from "./view";

const slidesMode: DocumentMode = {
	module: slidesModule,
	followReview(from, to) {
		const { deck, slideId } = viewOf(from).get();
		const view = viewOf(to);
		const slides = view.get().deck?.slides;
		if (!deck || !slideId || !slides) return;
		const id = nearestPage(deck.slides, slideId, slides);
		if (id && id !== view.get().slideId) view.open(id);
	},
	Strip,
	Canvas,
	Toolbar,
	MenuItems,
	exports: [
		{ id: "pptx", label: "PowerPoint (.pptx)", run: ({ session }) => pptxFile(session) },
		{ id: "pdf", label: "PDF (.pdf)", run: ({ session }) => pdfFile(session) },
	],
};

export default slidesMode;
