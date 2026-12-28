import { type Color, FONT_NAMES, lineOf, PT, type RichText, type RunAttrs, type TextStyle, type Theme } from "@pika/docs-canvas";
import { emu, type Rels, text, x } from "./xml.ts";

const SCHEME: Record<string, string> = {
	bg: "bg1",
	text: "tx1",
	muted: "tx2",
	surface: "bg2",
	accent: "accent1",
	accent2: "accent2",
	accent3: "accent3",
	accent4: "accent4",
	accent5: "accent5",
	line: "accent6",
};

/** Theme colours stay theme colours, so that changing the theme in PowerPoint changes the slides. */
export function colorXml(color: Color, theme: Theme, opacity = 1): string {
	const alpha = opacity < 1 && x("a:alpha", { val: Math.round(opacity * 100_000) });
	if (color === "onAccent" && theme.colors.onAccent === theme.colors.bg) return x("a:schemeClr", { val: "bg1" }, alpha);
	const slot = SCHEME[color];
	if (slot) return x("a:schemeClr", { val: slot }, alpha);
	const hex = color.startsWith("#") ? color : theme.colors[color as keyof Theme["colors"]];
	return x("a:srgbClr", { val: hex.slice(1).toUpperCase() }, alpha);
}
export const fillXml = (color: Color | null, theme: Theme, opacity = 1): string =>
	color === null ? x("a:noFill") : x("a:solidFill", {}, colorXml(color, theme, opacity));

/** A link as PowerPoint accepts it: escaped, or null when it is no address. Then the words stay and the link goes. */
function address(link: string): string | null {
	if (!/^(https?:|mailto:)/i.test(link) || !URL.canParse(link)) return null;
	return new URL(link).href.replace(/[\s<>"{}|\\^`]/g, encodeURIComponent);
}

const FONT_SLOT = { heading: "+mj-lt", body: "+mn-lt" } as const;

function runProps(tag: string, attrs: RunAttrs, base: TextStyle, theme: Theme, rels: Rels, opacity: number): string {
	const font = attrs.font ?? base.font;
	const link = attrs.link ? address(attrs.link) : null;
	return x(
		tag,
		{
			lang: "en-US",
			altLang: "zh-CN",
			sz: Math.round((attrs.size ?? base.size) * 100),
			b: attrs.bold ?? base.bold,
			i: attrs.italic ?? base.italic,
			u: attrs.underline ? "sng" : undefined,
			strike: attrs.strike ? "sngStrike" : undefined,
			dirty: false,
		},
		fillXml(attrs.color ?? (link ? "accent" : base.color), theme, opacity),
		x("a:latin", { typeface: font === "mono" ? FONT_NAMES[theme.fonts.mono] : FONT_SLOT[font] }),
		link && x("a:hlinkClick", { "r:id": rels.add("hyperlink", link, true) }),
	);
}

const ALIGN = { left: "l", center: "ctr", right: "r" } as const;

export function paragraphs(rich: RichText, base: TextStyle, theme: Theme, rels: Rels, opacity = 1): string {
	return rich
		.map((para, index) => {
			const lead = para.runs[0]?.attrs ?? {};
			const size = lead.size ?? base.size;
			const list = para.attrs.list ?? base.list;
			const level = para.attrs.indent ?? 0;
			const step = size * PT * 1.35;
			const lineHeight = lineOf(theme.fonts[lead.font ?? base.font]);
			const last = index === rich.length - 1;
			const props = x(
				"a:pPr",
				{
					marL: emu(step * (level + (list ? 1 : 0))),
					indent: list ? -emu(step) : 0,
					lvl: level > 0 ? level : undefined,
					algn: ALIGN[para.attrs.align ?? base.align],
				},
				// 100% is the height of the font itself, not its size.
				x("a:lnSpc", {}, x("a:spcPct", { val: Math.round((base.lineHeight * 100_000) / lineHeight) })),
				x("a:spcBef", {}, x("a:spcPts", { val: 0 })),
				x("a:spcAft", {}, x("a:spcPts", { val: last ? 0 : Math.round(size * base.gap * 100) })),
				list && x("a:buFont", { typeface: "Arial" }),
				list === "bullet"
					? x("a:buChar", { char: level % 2 === 0 ? "•" : "–" })
					: list === "number"
						? x("a:buAutoNum", { type: "arabicPeriod" })
						: x("a:buNone"),
			);
			const runs = para.runs.map((run) =>
				x("a:r", {}, runProps("a:rPr", run.attrs, base, theme, rels, opacity), x("a:t", {}, text(run.text))),
			);
			return x(
				"a:p",
				{},
				props,
				...runs,
				runProps("a:endParaRPr", { ...(para.runs.at(-1)?.attrs ?? {}), link: undefined }, base, theme, rels, opacity),
			);
		})
		.join("");
}

const ANCHOR = { top: "t", middle: "ctr", bottom: "b" } as const;

/** The size of a text is the one that was chosen: our own slide does not shrink text either, and `check` reports what is too long. */
export function bodyProps(style: TextStyle): string {
	const inset = emu(style.inset);
	return x(
		"a:bodyPr",
		{ wrap: "square", lIns: inset, tIns: inset, rIns: inset, bIns: inset, rtlCol: false, anchor: ANCHOR[style.vAlign] },
		x("a:noAutofit"),
	);
}
