import type { Theme } from "@pika/docs-canvas";
import type { ChartElement } from "../model/types.ts";
import { chartNumbers, pieColor, seriesColor } from "../render/chart.ts";
import { type Axis, formatCode } from "../render/numbers.ts";
import { fillXml } from "./text.ts";
import { chartSheet, column } from "./workbook.ts";
import { HEAD, NS, text, x } from "./xml.ts";

export function chartXml(el: ChartElement, theme: Theme, workbookRel: string): string {
	// Without categories the ranges are one empty cell: a range cannot be empty.
	const last = Math.max(2, el.cats.length + 1);
	const sheet = chartSheet(el);
	const plan = chartNumbers(el);
	const val = (value: string | number | boolean) => ({ val: value });
	const paint = (color: string, opacity = 1): string => fillXml(color, theme, opacity * el.opacity);
	const strings = (ref: string, values: (string | null)[]): string =>
		x(
			"c:strRef",
			{},
			x("c:f", {}, ref),
			x(
				"c:strCache",
				{},
				x("c:ptCount", val(values.length)),
				...values.map((value, i) => value !== null && x("c:pt", { idx: i }, x("c:v", {}, text(value)))),
			),
		);
	const numbers = (ref: string, values: (number | null)[]): string =>
		x(
			"c:numRef",
			{},
			x("c:f", {}, ref),
			x(
				"c:numCache",
				{},
				x("c:formatCode", {}, "General"),
				x("c:ptCount", val(values.length)),
				...values.map((value, i) => value !== null && x("c:pt", { idx: i }, x("c:v", {}, String(value)))),
			),
		);
	const size = Math.round(el.fontSize * 100);
	const textProps = (color: string): string =>
		x(
			"c:txPr",
			{},
			x("a:bodyPr"),
			x("a:lstStyle"),
			x("a:p", {}, x("a:pPr", {}, x("a:defRPr", { sz: size, b: false }, paint(color))), x("a:endParaRPr", { lang: "en-US" })),
		);
	const labels = (position: string | null, percent = false): string =>
		x(
			"c:dLbls",
			{},
			el.labels && x("c:numFmt", { formatCode: formatCode(plan.labels), sourceLinked: false }),
			el.labels && x("c:spPr", {}, x("a:noFill"), x("a:ln", {}, x("a:noFill"))),
			el.labels && textProps(position === "ctr" ? "onAccent" : "text"),
			el.labels && position && x("c:dLblPos", val(position)),
			x("c:showLegendKey", val(false)),
			x("c:showVal", val(el.labels && !percent)),
			x("c:showCatName", val(false)),
			x("c:showSerName", val(false)),
			x("c:showPercent", val(el.labels && percent)),
			x("c:showBubbleSize", val(false)),
		);
	const line = (color: string, width: number): string => x("a:ln", { w: Math.round(width * 9525), cap: "rnd" }, paint(color), x("a:round"));
	const { chart } = el;
	const series = (chart === "pie" ? el.series.slice(0, 1) : el.series).map((_, s) => {
		const color = seriesColor(el, s);
		const letter = column(s + 1);
		const values = numbers(`Sheet1!$${letter}$2:$${letter}$${last}`, sheet.values[s]!);
		const look =
			chart === "line"
				? x("c:spPr", {}, line(color, 2.5))
				: chart === "scatter"
					? x("c:spPr", {}, x("a:ln", { w: 19050 }, x("a:noFill")))
					: chart === "area" && !el.stacked
						? x("c:spPr", {}, paint(color, 0.35), line(color, 2.5))
						: x("c:spPr", {}, paint(color));
		const marker =
			chart === "line" || chart === "scatter"
				? x("c:marker", {}, x("c:symbol", val("circle")), x("c:size", val(7)), x("c:spPr", {}, paint(color), x("a:ln", {}, x("a:noFill"))))
				: "";
		const cats = `Sheet1!$A$2:$A$${last}`;
		return x(
			"c:ser",
			{},
			x("c:idx", val(s)),
			x("c:order", val(s)),
			x("c:tx", {}, strings(`Sheet1!$${letter}$1`, [sheet.names[s]!])),
			chart !== "pie" && look,
			chart === "bar" && x("c:invertIfNegative", val(false)),
			marker,
			...(chart === "pie"
				? el.cats.map((_, i) =>
						x(
							"c:dPt",
							{},
							x("c:idx", val(i)),
							x("c:bubble3D", val(false)),
							x("c:spPr", {}, paint(pieColor(i)), x("a:ln", { w: 19050 }, paint("bg"))),
						),
					)
				: []),
			chart === "scatter"
				? x("c:xVal", {}, numbers(cats, sheet.labels as (number | null)[]))
				: x("c:cat", {}, strings(cats, sheet.labels as (string | null)[])),
			x(chart === "scatter" ? "c:yVal" : "c:val", {}, values),
			(chart === "line" || chart === "scatter") && x("c:smooth", val(false)),
		);
	});
	const axes = chart === "pie" ? "" : x("c:axId", val(111111)) + x("c:axId", val(222222));
	const grouping = x("c:grouping", val(el.stacked ? "stacked" : chart === "bar" ? "clustered" : "standard"));
	const plot = {
		bar: () =>
			x(
				"c:barChart",
				{},
				x("c:barDir", val(el.horizontal ? "bar" : "col")),
				grouping,
				x("c:varyColors", val(false)),
				...series,
				labels(el.stacked ? "ctr" : "outEnd"),
				x("c:gapWidth", val(40)),
				el.stacked && x("c:overlap", val(100)),
				axes,
			),
		line: () =>
			x(
				"c:lineChart",
				{},
				x("c:grouping", val("standard")),
				x("c:varyColors", val(false)),
				...series,
				labels("t"),
				x("c:marker", val(true)),
				axes,
			),
		area: () => x("c:areaChart", {}, grouping, x("c:varyColors", val(false)), ...series, labels(null), axes),
		pie: () => x("c:pieChart", {}, x("c:varyColors", val(true)), ...series, labels("outEnd", true), x("c:firstSliceAng", val(0))),
		scatter: () =>
			x("c:scatterChart", {}, x("c:scatterStyle", val("lineMarker")), x("c:varyColors", val(false)), ...series, labels("t"), axes),
	}[chart]();
	const flip = chart === "bar" && el.horizontal;
	const title =
		el.yTitle !== "" &&
		x(
			"c:title",
			{},
			x(
				"c:tx",
				{},
				x(
					"c:rich",
					{},
					x("a:bodyPr", flip ? {} : { rot: -5400000, vert: "horz" }),
					x("a:lstStyle"),
					x(
						"a:p",
						{},
						x("a:pPr", {}, x("a:defRPr", { sz: size, b: false })),
						x("a:r", {}, x("a:rPr", { lang: "en-US", sz: size, b: false }, paint("muted")), x("a:t", {}, text(el.yTitle))),
					),
				),
			),
			x("c:overlay", val(false)),
		);
	const axis = (
		kind: "c:catAx" | "c:valAx",
		id: number,
		cross: number,
		position: string,
		vertical: boolean,
		reverse: boolean,
		scale: Axis | null,
	): string =>
		x(
			kind,
			{},
			x("c:axId", val(id)),
			x(
				"c:scaling",
				{},
				x("c:orientation", val(reverse ? "maxMin" : "minMax")),
				// The ends of the picture. On its own PowerPoint starts bars of 80 and 96 above zero.
				scale && x("c:max", val(scale.max)) + x("c:min", val(scale.min)),
			),
			x("c:delete", val(false)),
			x("c:axPos", val(position)),
			vertical && x("c:majorGridlines", {}, x("c:spPr", {}, x("a:ln", { w: 9525 }, paint("line")))),
			vertical && title,
			x("c:numFmt", { formatCode: scale ? formatCode(scale.format) : "General", sourceLinked: false }),
			x("c:majorTickMark", val("none")),
			x("c:minorTickMark", val("none")),
			x("c:tickLblPos", val(vertical ? "nextTo" : "low")),
			x("c:spPr", {}, x("a:ln", { w: 9525 }, vertical ? x("a:noFill") : paint("muted"))),
			textProps("muted"),
			x("c:crossAx", val(cross)),
			x("c:crosses", val(reverse ? "autoZero" : flip && vertical ? "max" : "autoZero")),
			kind === "c:catAx"
				? x("c:auto", val(true)) + x("c:lblAlgn", val("ctr")) + x("c:lblOffset", val(100)) + x("c:noMultiLvlLbl", val(false))
				: x("c:crossBetween", val(chart === "bar" || chart === "line" || chart === "area" ? "between" : "midCat")) +
						x("c:majorUnit", val(scale!.step)),
		);
	const axesXml =
		chart === "pie"
			? ""
			: axis(chart === "scatter" ? "c:valAx" : "c:catAx", 111111, 222222, flip ? "l" : "b", false, flip, plan.x) +
				axis("c:valAx", 222222, 111111, flip ? "b" : "l", true, false, plan.value);
	const legend = el.legend && (chart === "pie" || el.series.length > 1);
	return (
		HEAD +
		x(
			"c:chartSpace",
			{ "xmlns:c": "http://schemas.openxmlformats.org/drawingml/2006/chart", "xmlns:a": NS["xmlns:a"], "xmlns:r": NS["xmlns:r"] },
			x("c:date1904", val(false)),
			x("c:roundedCorners", val(false)),
			x(
				"c:chart",
				{},
				x("c:autoTitleDeleted", val(true)),
				x("c:plotArea", {}, x("c:layout"), plot, axesXml, x("c:spPr", {}, x("a:noFill"))),
				legend && x("c:legend", {}, x("c:legendPos", val("t")), x("c:overlay", val(false)), textProps("text")),
				x("c:plotVisOnly", val(true)),
				x("c:dispBlanksAs", val("gap")),
			),
			x("c:spPr", {}, x("a:noFill"), x("a:ln", {}, x("a:noFill"))),
			x(
				"c:txPr",
				{},
				x("a:bodyPr"),
				x("a:lstStyle"),
				x("a:p", {}, x("a:pPr", {}, x("a:defRPr", { sz: size })), x("a:endParaRPr", { lang: "en-US" })),
			),
			x("c:externalData", { "r:id": workbookRel }, x("c:autoUpdate", val(false))),
		)
	);
}
