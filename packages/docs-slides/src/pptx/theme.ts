import { FONT_NAMES, type Theme } from "@pika/docs-canvas";
import { HEAD, NS, x } from "./xml.ts";

export function themeXml(theme: Theme): string {
	const rgb = (hex: string) => x("a:srgbClr", { val: hex.slice(1).toUpperCase() });
	const c = theme.colors;
	const slots: [string, string][] = [
		["dk1", c.text],
		["lt1", c.bg],
		["dk2", c.muted],
		["lt2", c.surface],
		["accent1", c.accent],
		["accent2", c.accent2],
		["accent3", c.accent3],
		["accent4", c.accent4],
		["accent5", c.accent5],
		["accent6", c.line],
		["hlink", c.accent],
		["folHlink", c.muted],
	];
	const font = (tag: string, name: string) =>
		x(
			tag,
			{},
			x("a:latin", { typeface: name }),
			x("a:ea", { typeface: "" }),
			x("a:cs", { typeface: "" }),
			x("a:font", { script: "Hans", typeface: "Microsoft YaHei" }),
		);
	const fill = x("a:solidFill", {}, x("a:schemeClr", { val: "phClr" }));
	const line = (w: number) => x("a:ln", { w }, fill, x("a:prstDash", { val: "solid" }));
	const effect = x("a:effectStyle", {}, x("a:effectLst"));
	return (
		HEAD +
		x(
			"a:theme",
			{ "xmlns:a": NS["xmlns:a"], name: theme.name },
			x(
				"a:themeElements",
				{},
				x("a:clrScheme", { name: theme.name }, ...slots.map(([slot, hex]) => x(`a:${slot}`, {}, rgb(hex)))),
				x(
					"a:fontScheme",
					{ name: theme.name },
					font("a:majorFont", FONT_NAMES[theme.fonts.heading]),
					font("a:minorFont", FONT_NAMES[theme.fonts.body]),
				),
				x(
					"a:fmtScheme",
					{ name: theme.name },
					x("a:fillStyleLst", {}, fill, fill, fill),
					x("a:lnStyleLst", {}, line(6350), line(12700), line(19050)),
					x("a:effectStyleLst", {}, effect, effect, effect),
					x("a:bgFillStyleLst", {}, fill, fill, fill),
				),
			),
			// Both may be left out. Every theme of Microsoft has them.
			x("a:objectDefaults"),
			x("a:extraClrSchemeLst"),
		)
	);
}
