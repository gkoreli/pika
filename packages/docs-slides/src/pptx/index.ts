import { isEmptyRich, type TextStyle, type Theme } from "@pika/docs-canvas";
import { DocumentError } from "@pika/documents";
import { strToU8, type Zippable, zipSync } from "fflate";
import type {
	ChartElement,
	Deck,
	GroupElement,
	ImageElement,
	Layout,
	LineElement,
	Placeholder,
	ShapeKind,
	Side,
	Slide,
	SlideElement,
	TableElement,
	TextElement,
} from "../model/types.ts";
import { linePoints } from "../render/shape.ts";
import { cellFill, cellStyle, layoutTable } from "../render/table.ts";
import { chartXml } from "./chart.ts";
import { imageSize } from "./image.ts";
import { bodyProps, fillXml, paragraphs } from "./text.ts";
import { themeXml } from "./theme.ts";
import { chartWorkbook } from "./workbook.ts";
import { type Attrs, emu, HEAD, NS, Rels, text, x } from "./xml.ts";

export { imageSize } from "./image.ts";

export type LoadAsset = (id: string) => Promise<{ bytes: Uint8Array; mimeType: string }>;

const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpeg", "image/gif": "gif" };
/** Image types PowerPoint reads. The browser turns the others into PNG before the export. */
export const PPTX_IMAGE_TYPES = Object.keys(EXTENSIONS);

const TYPES = "application/vnd.openxmlformats-officedocument";

class Package {
	readonly files: Zippable = {};
	readonly #overrides: string[] = [];
	add(path: string, xml: string, type?: string): void {
		this.files[path] = strToU8(xml);
		if (type) this.#overrides.push(x("Override", { PartName: `/${path}`, ContentType: type }));
	}
	binary(path: string, bytes: Uint8Array): void {
		this.files[path] = [bytes, { level: 0 }];
	}
	zip(): Uint8Array {
		const known: Record<string, string> = {
			rels: "application/vnd.openxmlformats-package.relationships+xml",
			xml: "application/xml",
			png: "image/png",
			jpeg: "image/jpeg",
			gif: "image/gif",
			xlsx: `${TYPES}.spreadsheetml.sheet`,
		};
		const used = new Set(Object.keys(this.files).map((path) => path.split(".").at(-1)!));
		const types =
			HEAD +
			x(
				"Types",
				{ xmlns: "http://schemas.openxmlformats.org/package/2006/content-types" },
				...Object.entries(known)
					.filter(([extension]) => used.has(extension))
					.map(([Extension, ContentType]) => x("Default", { Extension, ContentType })),
				...this.#overrides,
			);
		return zipSync({ "[Content_Types].xml": strToU8(types), ...this.files }, { level: 6 });
	}
}

interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}
const xfrm = (tag: string, box: Box, attrs: Attrs = {}): string =>
	x(tag, attrs, x("a:off", { x: emu(box.x), y: emu(box.y) }), x("a:ext", { cx: emu(box.w), cy: emu(box.h) }));
const turn = (rot: number): Attrs => ({ rot: rot === 0 ? undefined : Math.round(rot * 60_000) });

const EMPTY_TREE =
	x("p:nvGrpSpPr", {}, x("p:cNvPr", { id: 1, name: "" }), x("p:cNvGrpSpPr"), x("p:nvPr")) +
	x(
		"p:grpSpPr",
		{},
		x("a:xfrm", {}, x("a:off", { x: 0, y: 0 }), x("a:ext", { cx: 0, cy: 0 }), x("a:chOff", { x: 0, y: 0 }), x("a:chExt", { cx: 0, cy: 0 })),
	);

const DASHES = { solid: "solid", dash: "dash", dot: "sysDot" } as const;

function outline(
	el: { stroke: string | null; strokeWidth: number; dash: keyof typeof DASHES; opacity: number },
	theme: Theme,
	...ends: (string | false)[]
): string {
	if (el.stroke === null || el.strokeWidth === 0) return x("a:ln", {}, x("a:noFill"));
	return x(
		"a:ln",
		{ w: emu(el.strokeWidth) },
		fillXml(el.stroke, theme, el.opacity),
		x("a:prstDash", { val: DASHES[el.dash] }),
		x("a:round"),
		...ends,
	);
}

function geometry(el: TextElement): string {
	const guides: string[] = [];
	const guide = (name: string, value: number) => guides.push(x("a:gd", { name, fmla: `val ${Math.round(value)}` }));
	const shape = el.type === "text" ? "rect" : el.shape;
	if (shape === "roundRect") guide("adj", Math.min(50_000, (el.radius / Math.min(el.w, el.h)) * 100_000));
	return x("a:prstGeom", { prst: shape }, x("a:avLst", {}, ...guides));
}

/** Index of each side among the connection sites of a preset. Others have sites elsewhere, so lines stay unattached. */
function site(el: SlideElement, side: Side): number | null {
	const four = { top: 0, left: 1, bottom: 2, right: 3 }[side];
	if (el.type === "text" || el.type === "image") return four;
	if (el.type !== "shape") return null;
	if ((["rect", "roundRect", "diamond"] as ShapeKind[]).includes(el.shape)) return four;
	return el.shape === "ellipse" ? { top: 0, left: 2, bottom: 4, right: 6 }[side] : null;
}

const placeholderType = (ph: Placeholder): string => (ph.id === "title" ? "title" : ph.kind === "image" ? "pic" : "body");
const placeholderXml = (layout: Layout, id: string): string => {
	const index = layout.placeholders.findIndex((ph) => ph.id === id);
	const type = placeholderType(layout.placeholders[index]!);
	return x("p:ph", { type, idx: type === "title" ? undefined : 10 + index });
};

class SlideWriter {
	readonly rels = new Rels();
	readonly ids = new Map<string, number>();
	/** The element that fills each placeholder. Two people can fill one at once, and PowerPoint has room for one. */
	readonly #fills = new Map<string, string>();
	readonly #parents: ReadonlyMap<string, string | null>;
	readonly deck: Deck;
	readonly slide: Slide;
	readonly media: Map<string, { path: string; size: [number, number] | null }>;
	readonly addChart: (el: ChartElement) => string;

	constructor(deck: Deck, slide: Slide, media: SlideWriter["media"], addChart: (el: ChartElement) => string) {
		this.deck = deck;
		this.slide = slide;
		this.media = media;
		this.addChart = addChart;
		slide.elements.forEach((el, i) => this.ids.set(el.id, i + 2));
		for (const el of slide.elements)
			if (el.type === "text" && el.ph !== null && !isEmptyRich(el.text) && !this.#fills.has(el.ph)) this.#fills.set(el.ph, el.id);
		this.#parents = this.parents();
	}

	layout(): Layout | undefined {
		return this.deck.layouts[this.slide.layout];
	}

	/** Whether the element is left out: PowerPoint shows its own prompt for what is empty, and refuses a table without cells. */
	absent(el: SlideElement): boolean {
		if (el.type === "text") return isEmptyRich(el.text) && this.layout()?.placeholders.some((ph) => ph.id === el.ph) === true;
		if (el.type === "table") return el.rows.length === 0 || el.cols.length === 0;
		return el.type === "image" && el.asset === null;
	}

	named(el: SlideElement, name: string): string {
		return x("p:cNvPr", { id: this.ids.get(el.id)!, name: `${name} ${this.ids.get(el.id)}`, descr: el.alt || undefined });
	}

	/**
	 * The group each element goes into. PowerPoint keeps the members of a group next to each other in the stack. Where
	 * something else lies between them, the group is left out: its members keep their places, and the slide its looks.
	 */
	parents(): Map<string, string | null> {
		const { elements } = this.slide;
		const stack = elements.filter((el) => el.type !== "group" && !this.absent(el));
		const places = new Map<string, number[]>();
		const byId = new Map(elements.map((el) => [el.id, el]));
		stack.forEach((el, i) => {
			for (let up = el.parent; up !== null; up = byId.get(up)!.parent) places.set(up, [...(places.get(up) ?? []), i]);
		});
		const holds = (id: string): boolean => {
			const own = places.get(id) ?? [];
			return own.length > 0 && own.at(-1)! - own[0]! === own.length - 1;
		};
		return new Map(
			elements
				.filter((el) => el.type !== "group" || holds(el.id))
				.map((el) => {
					let up = el.parent;
					while (up !== null && !holds(up)) up = byId.get(up)!.parent;
					return [el.id, up];
				}),
		);
	}

	children(parent: string | null): string {
		return this.slide.elements
			.filter((el) => this.#parents.get(el.id) === parent)
			.map((el) => ({ el, at: this.lowest(el) }))
			.sort((a, b) => a.at - b.at)
			.map(({ el }) => this.element(el))
			.join("");
	}
	/** Position of an element in the stack. A group is as low as its lowest member. */
	lowest(el: SlideElement): number {
		if (el.type !== "group") return this.slide.elements.indexOf(el);
		return Math.min(
			this.slide.elements.length,
			...this.slide.elements.filter((entry) => this.#parents.get(entry.id) === el.id).map((entry) => this.lowest(entry)),
		);
	}

	element(el: SlideElement): string {
		if (this.absent(el)) return "";
		switch (el.type) {
			case "text":
			case "shape":
				return this.text(el);
			case "line":
				return this.line(el);
			case "image":
				return this.image(el);
			case "table":
				return this.table(el);
			case "chart":
				return this.frame(
					el,
					"Chart",
					x(
						"a:graphicData",
						{ uri: "http://schemas.openxmlformats.org/drawingml/2006/chart" },
						x("c:chart", {
							"xmlns:c": "http://schemas.openxmlformats.org/drawingml/2006/chart",
							"r:id": this.rels.add("chart", this.addChart(el)),
						}),
					),
				);
			case "group":
				return this.group(el);
		}
	}

	text(el: TextElement): string {
		const { theme } = this.deck;
		const layout = this.layout();
		const fills = el.ph !== null && this.#fills.get(el.ph) === el.id;
		const ph = fills && layout?.placeholders.some((entry) => entry.id === el.ph) ? placeholderXml(layout, el.ph!) : "";
		return x(
			"p:sp",
			{},
			x(
				"p:nvSpPr",
				{},
				this.named(el, el.type === "text" ? "Text" : "Shape"),
				x("p:cNvSpPr", { txBox: el.type === "text" && ph === "" ? true : undefined }),
				x("p:nvPr", {}, ph),
			),
			x("p:spPr", {}, xfrm("a:xfrm", el, turn(el.rot)), geometry(el), fillXml(el.fill, theme, el.opacity), outline(el, theme)),
			x("p:txBody", {}, bodyProps(el.style), x("a:lstStyle"), paragraphs(el.text, el.style, theme, this.rels, el.opacity)),
		);
	}

	line(el: LineElement): string {
		const points = linePoints(el);
		const [p1, p2] = [el.p1, el.p2];
		const [dx, dy] = [p2[0] - p1[0], p2[1] - p1[1]];
		let box: Box = { x: Math.min(p1[0], p2[0]), y: Math.min(p1[1], p2[1]), w: Math.abs(dx), h: Math.abs(dy) };
		let attrs: Attrs = { flipH: dx < 0 || undefined, flipV: dy < 0 || undefined };
		let preset = "line";
		if (points.length > 2) {
			preset = points.length === 3 ? "bentConnector2" : "bentConnector3";
			if (points[1]![0] === p1[0]) {
				// The preset starts sideways. To start up or down it is turned by 90 degrees about its centre.
				box = { x: box.x + (box.w - box.h) / 2, y: box.y + (box.h - box.w) / 2, w: box.h, h: box.w };
				attrs = { rot: 5_400_000, flipH: dy < 0 || undefined, flipV: dx >= 0 || undefined };
			}
		}
		const end = (tag: string, at: LineElement["from"]): string | false => {
			const target = at && this.slide.elements.find((entry) => entry.id === at.el);
			if (!at || target?.rot !== 0 || this.absent(target)) return false;
			// The sites are on the picture, and a contained picture can end before its element does.
			if (target.type === "image" && this.picture(target).box !== target) return false;
			const index = site(target, at.side);
			return index !== null ? x(tag, { id: this.ids.get(target.id)!, idx: index }) : false;
		};
		const arrow = (tag: string) => x(tag, { type: "triangle", w: "med", len: "med" });
		return x(
			"p:cxnSp",
			{},
			x("p:nvCxnSpPr", {}, this.named(el, "Line"), x("p:cNvCxnSpPr", {}, end("a:stCxn", el.from), end("a:endCxn", el.to)), x("p:nvPr")),
			x(
				"p:spPr",
				{},
				xfrm("a:xfrm", box, attrs),
				x("a:prstGeom", { prst: preset }, x("a:avLst")),
				outline(el, this.deck.theme, el.startArrow && arrow("a:headEnd"), el.endArrow && arrow("a:tailEnd")),
			),
		);
	}

	/** Where the picture goes, and what is cut off its sides. The box is the element itself when the picture fills it. */
	picture(el: ImageElement): { box: Box; crop: Attrs } {
		const size = this.media.get(el.asset!)!.size ?? el.natural;
		const wanted = el.w / el.h;
		const own = size ? size[0] / size[1] : wanted;
		if (Math.abs(own - wanted) < 1e-6) return { box: el, crop: {} };
		if (el.fit === "cover") {
			const cut = Math.round((1 - (own > wanted ? wanted / own : own / wanted)) * 50_000);
			return { box: el, crop: cut === 0 ? {} : own > wanted ? { l: cut, r: cut } : { t: cut, b: cut } };
		}
		const w = own > wanted ? el.w : el.h * own;
		const h = own > wanted ? el.w / own : el.h;
		return { box: { x: el.x + (el.w - w) / 2, y: el.y + (el.h - h) / 2, w, h }, crop: {} };
	}

	image(el: ImageElement): string {
		const file = this.media.get(el.asset!)!;
		const { box, crop } = this.picture(el);
		const round =
			el.radius > 0
				? x("a:gd", { name: "adj", fmla: `val ${Math.round(Math.min(50_000, (el.radius / Math.min(box.w, box.h)) * 100_000))}` })
				: "";
		return x(
			"p:pic",
			{},
			x("p:nvPicPr", {}, this.named(el, "Image"), x("p:cNvPicPr", {}, x("a:picLocks", { noChangeAspect: true })), x("p:nvPr")),
			x(
				"p:blipFill",
				{},
				x(
					"a:blip",
					{ "r:embed": this.rels.add("image", `../${file.path}`) },
					el.opacity < 1 && x("a:alphaModFix", { amt: Math.round(el.opacity * 100_000) }),
				),
				x("a:srcRect", crop),
				x("a:stretch", {}, x("a:fillRect")),
			),
			x("p:spPr", {}, xfrm("a:xfrm", box, turn(el.rot)), x("a:prstGeom", { prst: round ? "roundRect" : "rect" }, x("a:avLst", {}, round))),
		);
	}

	frame(el: TableElement | ChartElement, name: string, data: string, height = el.h): string {
		return x(
			"p:graphicFrame",
			{},
			x(
				"p:nvGraphicFramePr",
				{},
				this.named(el, name),
				x("p:cNvGraphicFramePr", {}, x("a:graphicFrameLocks", { noGrp: true })),
				x("p:nvPr"),
			),
			xfrm("p:xfrm", { x: el.x, y: el.y, w: el.w, h: height }, turn(el.rot)),
			x("a:graphic", {}, data),
		);
	}

	table(el: TableElement): string {
		const { theme } = this.deck;
		const { xs, ys } = layoutTable(el, theme);
		const none = (tag: string) => x(tag, { w: 12_700 }, x("a:noFill"));
		const rule = (tag: string, strong: boolean) =>
			x(tag, { w: emu(strong ? 1.5 : 1) }, fillXml(strong ? "muted" : "line", theme, el.opacity));
		const inset = emu(el.style.inset);
		const rows = el.rows.map((row, r) => {
			const header = el.headerRow && r === 0;
			const cells = el.cols.map((col) => {
				const key = `${row.id}:${col.id}`;
				const style = cellStyle(el, r, key);
				const rich = el.cells[key] ?? [{ runs: [], attrs: {} }];
				return x(
					"a:tc",
					{},
					x("a:txBody", {}, x("a:bodyPr"), x("a:lstStyle"), paragraphs(rich, style, theme, this.rels, el.opacity)),
					x(
						"a:tcPr",
						{ marL: inset, marR: inset, marT: inset, marB: inset, anchor: { top: "t", middle: "ctr", bottom: "b" }[style.vAlign] },
						none("a:lnL"),
						none("a:lnR"),
						rule("a:lnT", el.headerRow && r === 1),
						rule("a:lnB", header),
						fillXml(cellFill(el, r, key), theme, el.opacity),
					),
				);
			});
			return x("a:tr", { h: emu(ys[r + 1]! - ys[r]!) }, ...cells);
		});
		const grid = x("a:tblGrid", {}, ...el.cols.map((_, c) => x("a:gridCol", { w: emu(xs[c + 1]! - xs[c]!) })));
		return this.frame(
			el,
			"Table",
			x(
				"a:graphicData",
				{ uri: "http://schemas.openxmlformats.org/drawingml/2006/table" },
				x("a:tbl", {}, x("a:tblPr", { firstRow: el.headerRow || undefined, bandRow: el.banded || undefined }), grid, ...rows),
			),
			ys.at(-1)!,
		);
	}

	group(el: GroupElement): string {
		const inner = this.children(el.id);
		if (inner === "") return "";
		const at = { x: emu(el.x), y: emu(el.y) };
		const size = { cx: emu(el.w), cy: emu(el.h) };
		return x(
			"p:grpSp",
			{},
			x("p:nvGrpSpPr", {}, this.named(el, "Group"), x("p:cNvGrpSpPr"), x("p:nvPr")),
			x("p:grpSpPr", {}, x("a:xfrm", {}, x("a:off", at), x("a:ext", size), x("a:chOff", at), x("a:chExt", size))),
			inner,
		);
	}

	xml(): string {
		const own = this.slide.bg !== null && this.slide.bg !== this.layout()?.bg;
		return (
			HEAD +
			x(
				"p:sld",
				NS,
				x("p:cSld", {}, own && background(this.slide.bg!, this.deck.theme), x("p:spTree", {}, EMPTY_TREE, this.children(null))),
				x("p:clrMapOvr", {}, x("a:masterClrMapping")),
			)
		);
	}
}

const background = (color: string, theme: Theme): string => x("p:bg", {}, x("p:bgPr", {}, fillXml(color, theme), x("a:effectLst")));

const CLR_MAP = {
	bg1: "lt1",
	tx1: "dk1",
	bg2: "lt2",
	tx2: "dk2",
	accent1: "accent1",
	accent2: "accent2",
	accent3: "accent3",
	accent4: "accent4",
	accent5: "accent5",
	accent6: "accent6",
	hlink: "hlink",
	folHlink: "folHlink",
};

function placeholderShape(ph: Placeholder, id: number, layout: Layout, theme: Theme, rels: Rels): string {
	const size = ph.style?.size;
	const style: TextStyle = {
		font: "body",
		color: "text",
		bold: false,
		italic: false,
		align: "left",
		vAlign: "top",
		lineHeight: 1.3,
		gap: 0.3,
		list: null,
		inset: 8,
		...ph.style,
		size: typeof size === "number" ? size : theme.sizes[size ?? "body"],
	};
	const prompt = [{ runs: [{ text: ph.prompt, attrs: {} }], attrs: {} }];
	return x(
		"p:sp",
		{},
		x(
			"p:nvSpPr",
			{},
			x("p:cNvPr", { id, name: ph.prompt }),
			x("p:cNvSpPr", {}, x("a:spLocks", { noGrp: true })),
			x("p:nvPr", {}, placeholderXml(layout, ph.id)),
		),
		x("p:spPr", {}, xfrm("a:xfrm", ph), x("a:prstGeom", { prst: "rect" }, x("a:avLst"))),
		x("p:txBody", {}, bodyProps(style), x("a:lstStyle"), paragraphs(prompt, style, theme, rels)),
	);
}

/**
 * No `kern` anywhere: Office then sets letters by their plain widths ([MS-OE376] 2.1.1319), as our layout does. And no
 * hanging punctuation: a comma past the edge would keep a word on a line where our layout breaks before it.
 */
const levels = (size: number, font: string): string =>
	Array.from({ length: 9 }, (_, i) =>
		x(
			`a:lvl${i + 1}pPr`,
			{ marL: 0, indent: 0, algn: "l", defTabSz: 914400, rtl: false, eaLnBrk: true, latinLnBrk: false, hangingPunct: false },
			x("a:buNone"),
			x(
				"a:defRPr",
				{ sz: size * 100 },
				x("a:solidFill", {}, x("a:schemeClr", { val: "tx1" })),
				x("a:latin", { typeface: `+${font}-lt` }),
				x("a:ea", { typeface: `+${font}-ea` }),
				x("a:cs", { typeface: `+${font}-cs` }),
			),
		),
	).join("");

export async function exportPptx(deck: Deck, load: LoadAsset, title = "Slides"): Promise<Uint8Array> {
	const { theme, size } = deck;
	const pack = new Package();
	const root = new Rels();
	root.add("officeDocument", "ppt/presentation.xml");
	root.add("http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml");
	root.add("extended-properties", "docProps/app.xml");
	pack.add("_rels/.rels", root.xml());
	pack.add(
		"docProps/core.xml",
		HEAD +
			x(
				"cp:coreProperties",
				{
					"xmlns:cp": "http://schemas.openxmlformats.org/package/2006/metadata/core-properties",
					"xmlns:dc": "http://purl.org/dc/elements/1.1/",
				},
				x("dc:title", {}, text(title)),
			),
		"application/vnd.openxmlformats-package.core-properties+xml",
	);
	pack.add(
		"docProps/app.xml",
		HEAD +
			x("Properties", { xmlns: "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" }, x("Application", {}, "Pika")),
		`${TYPES}.extended-properties+xml`,
	);

	const media: SlideWriter["media"] = new Map();
	const problems: string[] = [];
	for (const [index, slide] of deck.slides.entries()) {
		for (const el of slide.elements) {
			if (el.type !== "image" || el.asset === null || media.has(el.asset)) continue;
			const { bytes, mimeType } = await load(el.asset);
			const extension = EXTENSIONS[mimeType];
			if (!extension) {
				problems.push(`slide ${index + 1}, image ${el.id} (${mimeType})`);
				continue;
			}
			const path = `media/image${media.size + 1}.${extension}`;
			pack.binary(`ppt/${path}`, bytes);
			media.set(el.asset, { path, size: imageSize(bytes) });
		}
	}
	if (problems.length > 0)
		throw new DocumentError("invalid_request", `PowerPoint cannot show these images; use PNG, JPEG or GIF: ${problems.join("; ")}`);

	const main = new Rels();
	const master = new Rels();
	const layouts = Object.values(deck.layouts);
	const masterRel = main.add("slideMaster", "slideMasters/slideMaster1.xml");
	pack.add("ppt/theme/theme1.xml", themeXml(theme), `${TYPES}.theme+xml`);

	const layoutRels = layouts.map((layout, i) => {
		const rels = new Rels();
		rels.add("slideMaster", "../slideMasters/slideMaster1.xml");
		const path = `slideLayouts/slideLayout${i + 1}.xml`;
		const shapes = layout.placeholders.map((ph, j) => placeholderShape(ph, j + 2, layout, theme, rels));
		pack.add(
			`ppt/${path}`,
			HEAD +
				x(
					"p:sldLayout",
					{ ...NS, preserve: true, userDrawn: true },
					x("p:cSld", { name: layout.name }, layout.bg && background(layout.bg, theme), x("p:spTree", {}, EMPTY_TREE, ...shapes)),
					x("p:clrMapOvr", {}, x("a:masterClrMapping")),
				),
			`${TYPES}.presentationml.slideLayout+xml`,
		);
		pack.add(`ppt/slideLayouts/_rels/slideLayout${i + 1}.xml.rels`, rels.xml());
		return master.add("slideLayout", `../${path}`);
	});
	master.add("theme", "../theme/theme1.xml");
	const base: Layout = {
		id: "master",
		name: "Master",
		placeholders: [
			{
				id: "title",
				kind: "text",
				prompt: "Title",
				x: 80,
				y: 52,
				w: size.w - 160,
				h: 72,
				style: { font: "heading", size: "title", bold: true, vAlign: "middle" },
			},
			{ id: "body", kind: "text", prompt: "Text", x: 80, y: 156, w: size.w - 160, h: 484 },
		],
	};
	pack.add(
		"ppt/slideMasters/slideMaster1.xml",
		HEAD +
			x(
				"p:sldMaster",
				NS,
				x(
					"p:cSld",
					{},
					background("bg", theme),
					x(
						"p:spTree",
						{},
						EMPTY_TREE,
						...base.placeholders.map((ph, i) => placeholderShape(ph, i + 2, base, theme, master).replace(' idx="11"', ' idx="1"')),
					),
				),
				x("p:clrMap", CLR_MAP),
				x("p:sldLayoutIdLst", {}, ...layoutRels.map((rel, i) => x("p:sldLayoutId", { id: 2147483649 + i, "r:id": rel }))),
				x(
					"p:txStyles",
					{},
					x("p:titleStyle", {}, levels(theme.sizes.title, "mj")),
					x("p:bodyStyle", {}, levels(theme.sizes.body, "mn")),
					x("p:otherStyle", {}, levels(18, "mn")),
				),
			),
		`${TYPES}.presentationml.slideMaster+xml`,
	);
	pack.add("ppt/slideMasters/_rels/slideMaster1.xml.rels", master.xml());

	const noted = deck.slides.some((slide) => slide.notes !== "");
	let charts = 0;
	const addChart = (el: ChartElement): string => {
		charts += 1;
		const rels = new Rels();
		const book = rels.add("package", `../embeddings/data${charts}.xlsx`);
		pack.add(`ppt/charts/chart${charts}.xml`, chartXml(el, theme, book), `${TYPES}.drawingml.chart+xml`);
		pack.add(`ppt/charts/_rels/chart${charts}.xml.rels`, rels.xml());
		pack.binary(`ppt/embeddings/data${charts}.xlsx`, chartWorkbook(el, theme));
		return `../charts/chart${charts}.xml`;
	};
	const slideRels = deck.slides.map((slide, i) => {
		const writer = new SlideWriter(deck, slide, media, addChart);
		const layout = Math.max(
			0,
			layouts.findIndex((entry) => entry.id === slide.layout),
		);
		writer.rels.add("slideLayout", `../slideLayouts/slideLayout${layout + 1}.xml`);
		const name = `slide${i + 1}.xml`;
		pack.add(`ppt/slides/${name}`, writer.xml(), `${TYPES}.presentationml.slide+xml`);
		if (slide.notes !== "") {
			writer.rels.add("notesSlide", `../notesSlides/notesSlide${i + 1}.xml`);
			const rels = new Rels();
			rels.add("notesMaster", "../notesMasters/notesMaster1.xml");
			rels.add("slide", `../slides/${name}`);
			pack.add(`ppt/notesSlides/notesSlide${i + 1}.xml`, notesXml(slide.notes), `${TYPES}.presentationml.notesSlide+xml`);
			pack.add(`ppt/notesSlides/_rels/notesSlide${i + 1}.xml.rels`, rels.xml());
		}
		pack.add(`ppt/slides/_rels/${name}.rels`, writer.rels.xml());
		return main.add("slide", `slides/${name}`);
	});
	let notesRel = "";
	if (noted) {
		notesRel = main.add("notesMaster", "notesMasters/notesMaster1.xml");
		const rels = new Rels();
		rels.add("theme", "../theme/theme2.xml");
		pack.add("ppt/theme/theme2.xml", themeXml({ ...theme, name: "Notes" }), `${TYPES}.theme+xml`);
		pack.add(
			"ppt/notesMasters/notesMaster1.xml",
			HEAD +
				x(
					"p:notesMaster",
					NS,
					x("p:cSld", {}, background("bg", theme), x("p:spTree", {}, EMPTY_TREE, NOTES_PICTURE, notesBody(""))),
					x("p:clrMap", CLR_MAP),
					x("p:notesStyle", {}, levels(12, "mn")),
				),
			`${TYPES}.presentationml.notesMaster+xml`,
		);
		pack.add("ppt/notesMasters/_rels/notesMaster1.xml.rels", rels.xml());
	}
	main.add("theme", "theme/theme1.xml");
	main.add("presProps", "presProps.xml");
	main.add("viewProps", "viewProps.xml");
	main.add("tableStyles", "tableStyles.xml");
	pack.add("ppt/presProps.xml", HEAD + x("p:presentationPr", NS), `${TYPES}.presentationml.presProps+xml`);
	const scale = x("p:scale", {}, x("a:sx", { n: 100, d: 100 }), x("a:sy", { n: 100, d: 100 }));
	const view = x("p:cViewPr", {}, scale, x("p:origin", { x: 0, y: 0 }));
	pack.add(
		"ppt/viewProps.xml",
		HEAD +
			x(
				"p:viewPr",
				NS,
				x("p:slideViewPr", {}, x("p:cSldViewPr", {}, view, x("p:guideLst"))),
				x("p:notesTextViewPr", {}, view),
				x("p:gridSpacing", { cx: 76_200, cy: 76_200 }),
			),
		`${TYPES}.presentationml.viewProps+xml`,
	);
	pack.add(
		"ppt/tableStyles.xml",
		HEAD + x("a:tblStyleLst", { "xmlns:a": NS["xmlns:a"], def: "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}" }),
		`${TYPES}.presentationml.tableStyles+xml`,
	);
	pack.add(
		"ppt/presentation.xml",
		HEAD +
			x(
				"p:presentation",
				{ ...NS, saveSubsetFonts: true },
				x("p:sldMasterIdLst", {}, x("p:sldMasterId", { id: 2147483648, "r:id": masterRel })),
				noted && x("p:notesMasterIdLst", {}, x("p:notesMasterId", { "r:id": notesRel })),
				slideRels.length > 0 && x("p:sldIdLst", {}, ...slideRels.map((rel, i) => x("p:sldId", { id: 256 + i, "r:id": rel }))),
				x("p:sldSz", { cx: emu(size.w), cy: emu(size.h) }),
				x("p:notesSz", { cx: 6858000, cy: 9144000 }),
				x("p:defaultTextStyle", {}, levels(18, "mn")),
			),
		`${TYPES}.presentationml.presentation.main+xml`,
	);
	pack.add("ppt/_rels/presentation.xml.rels", main.xml());
	return pack.zip();
}

const NOTES_PICTURE = x(
	"p:sp",
	{},
	x(
		"p:nvSpPr",
		{},
		x("p:cNvPr", { id: 2, name: "Slide" }),
		x("p:cNvSpPr", {}, x("a:spLocks", { noGrp: true, noRot: true, noChangeAspect: true })),
		x("p:nvPr", {}, x("p:ph", { type: "sldImg" })),
	),
	x(
		"p:spPr",
		{},
		x("a:xfrm", {}, x("a:off", { x: 685800, y: 1143000 }), x("a:ext", { cx: 5486400, cy: 3086100 })),
		x("a:prstGeom", { prst: "rect" }, x("a:avLst")),
	),
);
const notesBody = (notes: string): string =>
	x(
		"p:sp",
		{},
		x(
			"p:nvSpPr",
			{},
			x("p:cNvPr", { id: 3, name: "Notes" }),
			x("p:cNvSpPr", {}, x("a:spLocks", { noGrp: true })),
			x("p:nvPr", {}, x("p:ph", { type: "body", idx: 1 })),
		),
		x(
			"p:spPr",
			{},
			x("a:xfrm", {}, x("a:off", { x: 685800, y: 4400550 }), x("a:ext", { cx: 5486400, cy: 3600450 })),
			x("a:prstGeom", { prst: "rect" }, x("a:avLst")),
		),
		x(
			"p:txBody",
			{},
			x("a:bodyPr"),
			x("a:lstStyle"),
			...notes
				.split("\n")
				.map((line) => x("a:p", {}, line !== "" && x("a:r", {}, x("a:rPr", { lang: "en-US" }), x("a:t", {}, text(line))))),
		),
	);
const notesXml = (notes: string): string =>
	HEAD +
	x(
		"p:notes",
		NS,
		x("p:cSld", {}, x("p:spTree", {}, EMPTY_TREE, NOTES_PICTURE.replace(/<p:spPr>.*<\/p:spPr>/, "<p:spPr/>"), notesBody(notes))),
		x("p:clrMapOvr", {}, x("a:masterClrMapping")),
	);
