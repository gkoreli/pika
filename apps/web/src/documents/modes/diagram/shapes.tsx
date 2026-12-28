import { type Head, outline, type RouteKind, type ShapeKind } from "@pika/docs-diagram";

export const SHAPE_NAMES: Partial<Record<ShapeKind, string>> = {
	rect: "Rectangle",
	roundRect: "Rounded rectangle",
	ellipse: "Ellipse",
	diamond: "Diamond",
	parallelogram: "Parallelogram",
	hexagon: "Hexagon",
	cylinder: "Cylinder",
	cloud: "Cloud",
	document: "Document",
	note: "Note",
	actor: "Actor",
	bracket: "Bracket",
};
/** Shapes that are drawn from their name alone. */
export const DRAWN = Object.keys(SHAPE_NAMES) as ShapeKind[];
export const HEAD_NAMES: Record<Head, string> = {
	none: "None",
	arrow: "Arrow",
	open: "Open arrow",
	triangle: "Triangle",
	diamond: "Diamond",
	diamondOpen: "Open diamond",
	dot: "Dot",
};
export const ROUTE_NAMES: Record<RouteKind, string> = { straight: "Straight", elbow: "Right angles", curve: "Curved" };

/** A shape as a small picture, from the outline that the figure uses. */
export function ShapeIcon({ shape }: { shape: ShapeKind }) {
	const [w, h] = shape === "actor" ? [44, 72] : [72, 48];
	const { path, detail } = outline(shape, w, h);
	return (
		<svg
			width="24"
			height="16"
			viewBox={`${(w - 78) / 2} ${(h - 52) / 2 - (shape === "actor" ? 12 : 0)} 78 ${shape === "actor" ? 76 : 52}`}
			aria-hidden="true"
		>
			<path d={path} className="fill-none stroke-current" strokeWidth="4" strokeLinejoin="round" />
			{detail && <path d={detail} className="fill-none stroke-current" strokeWidth="4" strokeLinejoin="round" />}
		</svg>
	);
}
