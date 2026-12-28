import { type Deck, renderSlide, type Slide } from "@pika/docs-slides";
import { memo } from "react";
import { toReact } from "../../canvas/toReact";

interface SceneProps {
	deck: Deck;
	slide: Slide;
	assets: Readonly<Record<string, string | null>>;
	/** Tells the slides of one page apart. */
	scope: string;
	prompts?: boolean;
	editing?: string | null;
	label?: string;
}

/** One slide as SVG. It is drawn again only when the slide itself, the theme, or an image changes. */
export const Scene = memo(
	function Scene({ deck, slide, assets, scope, prompts, editing, label }: SceneProps) {
		const node = renderSlide(deck, slide, { asset: (id) => assets[id] ?? null, scope, prompts, editing });
		Object.assign(node.attrs, { role: "img", "aria-label": label ?? "Slide", class: undefined });
		return toReact(node);
	},
	(a, b) =>
		a.slide === b.slide &&
		a.deck.theme === b.deck.theme &&
		a.deck.layouts === b.deck.layouts &&
		a.deck.size === b.deck.size &&
		a.assets === b.assets &&
		a.scope === b.scope &&
		a.prompts === b.prompts &&
		a.editing === b.editing &&
		a.label === b.label,
);
