import { n, PT, resolveColor, svg, type SvgNode, type TextStyle, type Theme, textNodes } from "@pika/docs-canvas";
import type { ChartElement } from "../model/types.ts";
import { type Axis, axisFor, formatNumber, labelFormat, type NumberFormat, shareFormat } from "./numbers.ts";
import { label } from "./text.ts";

const PALETTE = ["accent", "accent2", "accent3", "accent4", "accent5", "muted"];
export const seriesColor = (el: ChartElement, index: number): string => el.series[index]?.color ?? PALETTE[index % PALETTE.length]!;
export const pieColor = (index: number): string => PALETTE[index % PALETTE.length]!;

export const chartValue = (el: ChartElement, series: number, cat: number): number | null =>
	el.vals[`${el.series[series]!.id}:${el.cats[cat]!.id}`] ?? null;

/** Values as they are stacked: the height each one reaches. Bars stack upwards and downwards on their own, areas do not. */
function heights(el: ChartElement): number[] {
	const out: number[] = [];
	const stacked = el.stacked && (el.chart === "bar" || el.chart === "area");
	el.cats.forEach((_, c) => {
		let up = 0;
		let down = 0;
		el.series.forEach((_, s) => {
			const value = chartValue(el, s, c);
			if (value === null) return;
			if (!stacked) out.push(value);
			else if (value >= 0 || el.chart === "area") out.push((up += value));
			else out.push((down += value));
		});
	});
	return out;
}

export interface ChartNumbers {
	/** The axis of the values. */
	value: Axis;
	/** The horizontal axis of a scatter chart. */
	x: Axis | null;
	labels: NumberFormat;
}

/** Axes and number formats of a chart, for the picture and for the export. */
export function chartNumbers(el: ChartElement): ChartNumbers {
	const em = el.fontSize * PT;
	const across = Math.max(2, Math.floor(el.w / (em * 6)));
	const range = (values: number[]): [number, number] => (values.length === 0 ? [0, 0] : [Math.min(...values), Math.max(...values)]);
	const values = el.series.flatMap((_, s) => el.cats.map((_, c) => chartValue(el, s, c))).filter((value) => value !== null);
	const xs = el.cats.map((cat) => (cat.label.trim() === "" ? Number.NaN : Number(cat.label))).filter(Number.isFinite);
	const shares = el.chart === "pie" ? pieShares(el) : [];
	return {
		value: axisFor(...range(heights(el)), el.chart === "bar" && el.horizontal ? across : Math.max(2, Math.floor(el.h / (em * 3.2))), {
			scatter: el.chart === "scatter",
			zero: el.chart === "bar" || el.chart === "area",
		}),
		x: el.chart === "scatter" ? axisFor(...range(xs), across, { scatter: true, years: true }) : null,
		labels: el.chart === "pie" ? shareFormat(shares) : labelFormat(values),
	};
}

/** Share of each category in the first series, from 0 to 1. */
function pieShares(el: ChartElement): number[] {
	const values = el.series.length === 0 ? [] : el.cats.map((_, c) => Math.max(0, chartValue(el, 0, c) ?? 0));
	const total = values.reduce((sum, value) => sum + value, 0);
	return values.map((value) => (total === 0 ? 0 : value / total));
}

/** Problems that make a chart wrong or unreadable, for the check. */
export function chartProblems(el: ChartElement): string[] {
	const out: string[] = [];
	const values = el.series.map((_, s) => el.cats.map((_, c) => chartValue(el, s, c)));
	if (values.flat().every((value) => value === null)) out.push("the chart has no values");
	else if (el.chart === "pie" && !values[0]!.some((value) => (value ?? 0) > 0)) out.push("a pie chart needs a value above 0");
	if (el.chart === "pie") {
		if (el.series.length > 1) out.push("a pie chart shows only its first series");
		if (values[0]?.some((value) => (value ?? 0) < 0)) out.push("a pie chart cannot show negative values");
	}
	if (el.chart === "scatter" && el.cats.some((cat) => cat.label.trim() === "" || !Number.isFinite(Number(cat.label))))
		out.push("a scatter chart needs a number as every category (its x value)");
	return out;
}

export function chartNodes(el: ChartElement, theme: Theme): SvgNode[] {
	const color = (token: string) => resolveColor(token, theme);
	const style: TextStyle = {
		font: "body",
		size: el.fontSize,
		color: "muted",
		bold: false,
		italic: false,
		align: "left",
		vAlign: "top",
		lineHeight: 1.2,
		gap: 0,
		list: null,
		inset: 0,
	};
	const em = el.fontSize * PT;
	const out: SvgNode[] = [];
	const write = (text: string, x: number, y: number, anchor: "start" | "middle" | "end" = "start", ink = "muted"): number => {
		const made = label(text, { ...style, color: ink }, theme);
		out.push(...textNodes(made.layout, x - (anchor === "start" ? 0 : anchor === "middle" ? made.w / 2 : made.w), y - made.h / 2));
		return made.w;
	};
	const widthOf = (text: string): number => label(text, style, theme).w;
	const numbers = chartNumbers(el);
	const written = (value: number): string => formatNumber(value, numbers.labels);
	let top = 0;

	const names = el.chart === "pie" ? el.cats.map((cat) => cat.label) : el.series.map((series) => series.name);
	const fills = names.map((_, i) => color(el.chart === "pie" ? pieColor(i) : seriesColor(el, i)));
	if (el.legend && names.length > 0 && (el.chart === "pie" || names.length > 1)) {
		let x = 0;
		let y = em * 0.7;
		names.forEach((name, i) => {
			const w = em * 1.1 + widthOf(name);
			if (x > 0 && x + w > el.w) {
				x = 0;
				y += em * 1.5;
			}
			out.push(svg("rect", { x: n(x), y: n(y - em * 0.36), width: n(em * 0.72), height: n(em * 0.72), rx: 2, fill: fills[i] }));
			write(name, x + em * 1.05, y, "start", "text");
			x += w + em * 1.4;
		});
		top = y + em * 1.2;
	}

	if (el.chart === "pie") {
		const r = Math.max(1, Math.min(el.w, el.h - top) / 2 - (el.labels ? em * 1.6 : 2));
		const cx = el.w / 2;
		const cy = top + (el.h - top) / 2;
		let a = -Math.PI / 2;
		pieShares(el).forEach((share, i) => {
			if (share === 0) return;
			const b = a + share * Math.PI * 2;
			const at = (angle: number, radius: number): string => `${n(cx + radius * Math.cos(angle))} ${n(cy + radius * Math.sin(angle))}`;
			const d =
				share > 0.9999
					? `M${n(cx - r)} ${n(cy)}A${n(r)} ${n(r)} 0 1 1 ${n(cx + r)} ${n(cy)}A${n(r)} ${n(r)} 0 1 1 ${n(cx - r)} ${n(cy)}Z`
					: `M${n(cx)} ${n(cy)}L${at(a, r)}A${n(r)} ${n(r)} 0 ${share > 0.5 ? 1 : 0} 1 ${at(b, r)}Z`;
			out.push(svg("path", { d, fill: fills[i], stroke: color("bg"), "stroke-width": 2 }));
			if (el.labels) {
				const mid = (a + b) / 2;
				write(written(share), cx + (r + em) * Math.cos(mid), cy + (r + em * 0.9) * Math.sin(mid), "middle", "text");
			}
			a = b;
		});
		return out;
	}

	const all = el.series.map((_, s) => el.cats.map((_, c) => chartValue(el, s, c)));
	const stacked = el.stacked && (el.chart === "bar" || el.chart === "area");
	const flip = el.chart === "bar" && el.horizontal;
	const { ticks, min, max, format } = numbers.value;
	/** The stronger grid line: zero, or the end nearest to it on the axis of a line chart that does not reach it. */
	const ground = Math.min(max, Math.max(min, 0));
	const tickWidth = Math.max(...ticks.map((value) => widthOf(formatNumber(value, format))));
	const catWidth = Math.max(0, ...el.cats.map((cat) => widthOf(cat.label)));
	if (el.yTitle) {
		write(el.yTitle, 0, top + em * 0.6);
		top += em * 1.6;
	}
	const left = (flip ? Math.min(catWidth, el.w * 0.4) : tickWidth) + em * 0.7;
	// The last number below the plot is centred on its right edge, and half of it goes past.
	const below = flip ? numbers.value : numbers.x;
	const right = el.w - Math.max(em * 0.5, below ? widthOf(formatNumber(below.max, below.format)) / 2 : 0);
	const bottom = el.h - em * 1.6;
	const plotTop = top + em * 0.6;
	const place = (value: number): number =>
		flip ? left + ((value - min) / (max - min)) * (right - left) : bottom - ((value - min) / (max - min)) * (bottom - plotTop);

	for (const value of ticks) {
		const at = n(place(value));
		out.push(
			svg("path", {
				d: flip ? `M${at} ${n(plotTop)}V${n(bottom)}` : `M${n(left)} ${at}H${n(right)}`,
				stroke: color(value === ground ? "muted" : "line"),
				"stroke-width": 1,
				fill: "none",
			}),
		);
		if (flip) write(formatNumber(value, format), at, bottom + em * 0.9, "middle");
		else write(formatNumber(value, format), left - em * 0.5, at, "end");
	}

	// The numbers go on top at the end, or the next series would cover them.
	const labels: (() => void)[] = [];
	if (numbers.x) {
		const axis = numbers.x;
		const px = (value: number): number => left + ((value - axis.min) / (axis.max - axis.min)) * (right - left);
		for (const value of axis.ticks) write(formatNumber(value, axis.format), px(value), bottom + em * 0.9, "middle");
		all.forEach((row, s) => {
			row.forEach((value, c) => {
				const x = Number(el.cats[c]!.label);
				if (value === null || !Number.isFinite(x)) return;
				out.push(svg("circle", { cx: n(px(x)), cy: n(place(value)), r: n(em * 0.32), fill: fills[s], "fill-opacity": 0.85 }));
				if (el.labels) labels.push(() => write(written(value), px(x), place(value) - em * 0.9, "middle", "text"));
			});
		});
		for (const label of labels) label();
		return out;
	}

	const span = flip ? bottom - plotTop : right - left;
	const band = span / Math.max(1, el.cats.length);
	const middle = (c: number): number => (flip ? plotTop : left) + band * (c + 0.5);
	// Labels that would run into each other are thinned out evenly.
	const every = flip ? Math.max(1, Math.ceil((em * 1.3) / band)) : Math.max(1, Math.ceil((catWidth + em * 0.6) / band));
	el.cats.forEach((cat, c) => {
		if (c % every !== 0) return;
		if (flip) write(cat.label, left - em * 0.5, middle(c), "end");
		else write(cat.label, middle(c), bottom + em * 0.9, "middle");
	});

	if (el.chart === "bar") {
		const slots = stacked ? 1 : Math.max(1, el.series.length);
		const thick = Math.min((band * 0.72) / slots, em * 5);
		el.cats.forEach((_, c) => {
			let up = 0;
			let down = 0;
			all.forEach((row, s) => {
				const value = row[c];
				if (value === null || value === undefined) return;
				const base = stacked ? (value >= 0 ? up : down) : 0;
				if (stacked) {
					if (value >= 0) up += value;
					else down += value;
				}
				const a = place(base);
				const b = place(base + value);
				const at = middle(c) - (thick * slots) / 2 + (stacked ? 0 : s * thick);
				const size = Math.max(0, thick - (slots > 1 ? 2 : 0));
				out.push(
					svg("rect", {
						x: n(flip ? Math.min(a, b) : at),
						y: n(flip ? at : Math.min(a, b)),
						width: n(flip ? Math.abs(b - a) : size),
						height: n(flip ? size : Math.abs(b - a)),
						fill: fills[s],
					}),
				);
				if (!el.labels) return;
				const text = written(value);
				if (stacked)
					labels.push(() => write(text, flip ? (a + b) / 2 : at + size / 2, flip ? at + size / 2 : (a + b) / 2, "middle", "onAccent"));
				else if (flip) labels.push(() => write(text, b + em * 0.3, at + size / 2, value >= 0 ? "start" : "end", "text"));
				else labels.push(() => write(text, at + size / 2, b + (value >= 0 ? -1 : 1) * em * 0.7, "middle", "text"));
			});
		});
		for (const label of labels) label();
		return out;
	}

	const floor = el.cats.map(() => 0);
	all.forEach((row, s) => {
		// A missing value breaks the line. It is not zero.
		const parts: { x: number; y: number; base: number; value: number }[][] = [[]];
		row.forEach((value, c) => {
			if (value === null) {
				if (parts.at(-1)!.length > 0) parts.push([]);
				return;
			}
			const base = stacked ? floor[c]! : 0;
			parts.at(-1)!.push({ x: middle(c), y: place(base + value), base: place(base), value });
			if (stacked) floor[c] = base + value;
		});
		for (const part of parts) {
			if (part.length === 0) continue;
			const line = part.map((point) => `${n(point.x)} ${n(point.y)}`).join("L");
			if (el.chart === "area") {
				const back = [...part]
					.reverse()
					.map((point) => `${n(point.x)} ${n(point.base)}`)
					.join("L");
				out.push(svg("path", { d: `M${line}L${back}Z`, fill: fills[s], "fill-opacity": stacked ? 0.75 : 0.22 }));
			}
			out.push(
				svg("path", {
					d: `M${line}`,
					stroke: fills[s],
					"stroke-width": 2.5,
					"stroke-linejoin": "round",
					"stroke-linecap": "round",
					fill: "none",
				}),
			);
			if (el.chart === "line" && part.length <= 40)
				for (const point of part) out.push(svg("circle", { cx: n(point.x), cy: n(point.y), r: 3.5, fill: fills[s] }));
			if (el.labels)
				for (const point of part) labels.push(() => write(written(point.value), point.x, point.y - em * 0.8, "middle", "text"));
		}
	});
	for (const label of labels) label();
	return out;
}
