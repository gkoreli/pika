import type { Segment, TextLayout } from "../text/layout.ts";
import { FONT_STACKS } from "../text/measure.ts";
import { n, type SvgNode, svg } from "./node.ts";

const SAFE_LINK = /^(https?:|mailto:)/i;

function segmentNodes(segment: Segment, dx: number, baseline: number): SvgNode[] {
	const { style } = segment;
	const x = segment.x + dx;
	if (segment.maths) return mathNodes(segment, x, baseline);
	const text = svg(
		"text",
		{
			x: segment.xs ? segment.xs.map((value) => n(value + dx)).join(" ") : n(x),
			y: n(baseline),
			"font-family": FONT_STACKS[style.family],
			"font-size": n(style.size),
			"font-weight": style.bold ? 700 : undefined,
			"font-style": style.italic ? "italic" : undefined,
			fill: style.color,
			// Browsers drop outer spaces, and `<text>` does not inherit this from the slide.
			style: /^\s|\s$|\s\s/.test(segment.text) ? "white-space:pre" : undefined,
			"xml:space": /^\s|\s$|\s\s/.test(segment.text) ? "preserve" : undefined,
		},
		segment.text,
	);
	const out = [text];
	const rule = (y: number) =>
		svg("rect", { x: n(x), y: n(y), width: n(segment.w), height: n(Math.max(1, style.size / 16)), fill: style.color });
	if (style.underline) out.push(rule(baseline + style.size * 0.1));
	if (style.strike) out.push(rule(baseline - style.size * 0.3));
	if (style.link && SAFE_LINK.test(style.link)) return [svg("a", { href: style.link, target: "_blank", rel: "noreferrer" }, ...out)];
	return out;
}

function mathNodes({ maths, style }: Segment, dx: number, baseline: number): SvgNode[] {
	return maths!.pieces.map((piece) => {
		if (piece.kind === "rule")
			return svg("rect", { x: n(piece.x + dx), y: n(piece.y + baseline), width: n(piece.w), height: n(piece.h), fill: style.color });
		if (piece.kind === "stroke") {
			const d = piece.d.replace(/(-?[\d.]+) (-?[\d.]+)/g, (_, x: string, y: string) => `${n(Number(x) + dx)} ${n(Number(y) + baseline)}`);
			return svg("path", { d, fill: "none", stroke: style.color, "stroke-width": n(piece.width), "stroke-linejoin": "round" });
		}
		return svg(
			"text",
			{
				x: n(piece.x + dx),
				y: n(piece.y + baseline),
				"font-family": FONT_STACKS[style.family],
				"font-size": n(piece.size),
				"font-weight": piece.bold ? 700 : undefined,
				"font-style": piece.italic ? "italic" : undefined,
				"text-anchor": piece.middle ? "middle" : undefined,
				fill: style.color,
			},
			piece.text,
		);
	});
}

/** The lines of a text at `dx`,`dy`. */
export function textNodes(layout: TextLayout, dx = 0, dy = 0): SvgNode[] {
	return layout.lines.flatMap((line) => [
		...(line.marker ? segmentNodes(line.marker, dx, line.baseline + dy) : []),
		...line.segments.flatMap((segment) => segmentNodes(segment, dx, line.baseline + dy)),
	]);
}
