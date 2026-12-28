import { Minus, Plus } from "lucide-react";
import { useStore as useZustand } from "zustand";
import { Tool } from "../../canvas/controls";
import { zoomStep } from "./Canvas";
import type { DiagramView } from "./view";

export function ZoomControl({ view }: { view: DiagramView }) {
	const k = useZustand(view.store, (state) => state.port.k);
	return (
		<div className="absolute bottom-2 left-2 z-10 flex items-center surface-popover p-0.5" data-diagram-zoom="">
			<Tool label="Zoom out" icon={Minus} onClick={() => zoomStep(view, -1)} />
			<Tool label="Show the whole figure" onClick={() => view.showAll()}>
				<span className="w-9 text-center text-[12px] tnum">{Math.round(k * 100)}%</span>
			</Tool>
			<Tool label="Zoom in" icon={Plus} onClick={() => zoomStep(view, 1)} />
		</div>
	);
}
