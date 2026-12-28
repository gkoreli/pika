import { Minus, Plus } from "lucide-react";
import { useStore as useZustand } from "zustand";
import { ZOOM_STEPS } from "./Canvas";
import { KEYS, Tool } from "./controls";
import type { SlidesView } from "./view";

export function ZoomControl({ view, zoomTo }: { view: SlidesView; zoomTo: (scale: number) => void }) {
	const { zoom, scale } = useZustand(view.store);
	return (
		<div className="absolute bottom-2 left-2 z-10 flex items-center surface-popover rounded-sm p-0.5 shadow-float" data-slide-zoom="">
			<Tool
				label="Zoom out"
				icon={Minus}
				keys={KEYS.zoomOut}
				onClick={() => zoomTo(ZOOM_STEPS.findLast((step) => step < scale - 0.001) ?? scale)}
			/>
			<Tool label="Fit the slide" active={zoom === "fit"} keys={KEYS.fit} onClick={() => view.set({ zoom: "fit" })}>
				<span className="w-9 text-center text-meta tnum">{Math.round(scale * 100)}%</span>
			</Tool>
			<Tool
				label="Zoom in"
				icon={Plus}
				keys={KEYS.zoomIn}
				onClick={() => zoomTo(ZOOM_STEPS.find((step) => step > scale + 0.001) ?? scale)}
			/>
		</div>
	);
}
