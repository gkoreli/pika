import type { Theme } from "@pika/docs-canvas";
import { strToU8, zipSync } from "fflate";
import type { ChartElement } from "../model/types.ts";
import { chartValue } from "../render/chart.ts";
import { themeXml } from "./theme.ts";
import { HEAD, NS, Rels, text, x } from "./xml.ts";

export const column = (index: number): string =>
	(index < 26 ? "" : column(Math.floor(index / 26) - 1)) + String.fromCharCode(65 + (index % 26));

/** What the sheet behind a chart holds. The chart refers to these cells and repeats their values. Null: no cell. */
export interface ChartSheet {
	corner: string;
	names: (string | null)[];
	/** Column A: labels as text, or the x values of a scatter chart as numbers. */
	labels: (string | null)[] | (number | null)[];
	/** By series, then by category. */
	values: (number | null)[][];
}

/** A cell has one line and no outer spaces. The legend and the axis show the same either way. */
const words = (value: string): string | null =>
	value
		.replace(/\p{Cc}|\p{Cs}|[\ufffe\uffff]/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 32_767) || null;

const sameKey = (name: string): string => name.normalize("NFKC").toLowerCase();

export function chartSheet(el: ChartElement): ChartSheet {
	const scatter = el.chart === "scatter";
	const names = el.series.map((series) => words(series.name));
	const taken = new Set(names.map((name) => name && sameKey(name)));
	const wanted = scatter ? "x" : "Category";
	let corner = wanted;
	for (let i = 2; taken.has(sameKey(corner)); i += 1) corner = `${wanted} ${i}`;
	return {
		corner,
		names,
		labels: scatter
			? el.cats.map(({ label }) => (label.trim() !== "" && Number.isFinite(Number(label)) ? Number(label) : null))
			: el.cats.map(({ label }) => words(label)),
		values: el.series.map((_, s) => el.cats.map((_, c) => chartValue(el, s, c))),
	};
}

/**
 * Names of the table columns, or null when there can be no table. Office wants every name to be the text of its header
 * cell, at most 255 characters long ([MS-OI29500] 2.1.681), and different from all others. A series that breaks this
 * keeps its name, since that is what the legend shows, and the sheet goes without a table.
 */
function tableColumns({ corner, names, labels }: ChartSheet): string[] | null {
	const all = [corner, ...names];
	const good = all.filter((name): name is string => name !== null && name.length <= 255);
	return labels.length > 0 && names.length > 0 && good.length === all.length && new Set(good.map(sameKey)).size === all.length
		? good
		: null;
}

/** "_x0041_" in a text of a sheet means "A", so words that look like that need their first "_" written this way. */
const sheetText = (value: string): string => text(value.replace(/_(?=x[0-9a-f]{4}_)/gi, "_x005F_"));

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const KIND = "application/vnd.openxmlformats-officedocument";

const STYLES = x(
	"styleSheet",
	{ xmlns: MAIN },
	x(
		"fonts",
		{ count: 1 },
		x(
			"font",
			{},
			x("sz", { val: 12 }),
			x("color", { theme: 1 }),
			x("name", { val: "Arial" }),
			x("family", { val: 2 }),
			x("scheme", { val: "minor" }),
		),
	),
	// Office takes the first two fills for its own.
	x(
		"fills",
		{ count: 2 },
		x("fill", {}, x("patternFill", { patternType: "none" })),
		x("fill", {}, x("patternFill", { patternType: "gray125" })),
	),
	x("borders", { count: 1 }, x("border", {}, x("left"), x("right"), x("top"), x("bottom"), x("diagonal"))),
	x("cellStyleXfs", { count: 1 }, x("xf", { numFmtId: 0, fontId: 0, fillId: 0, borderId: 0 })),
	x("cellXfs", { count: 1 }, x("xf", { numFmtId: 0, fontId: 0, fillId: 0, borderId: 0, xfId: 0 })),
	x("cellStyles", { count: 1 }, x("cellStyle", { name: "Normal", xfId: 0, builtinId: 0 })),
	x("dxfs", { count: 0 }),
	x("tableStyles", { count: 0, defaultTableStyle: "TableStyleMedium2", defaultPivotStyle: "PivotStyleLight16" }),
);

/** The workbook behind the chart, which PowerPoint opens for "Edit Data". */
export function chartWorkbook(el: ChartElement, theme: Theme): Uint8Array {
	const sheet = chartSheet(el);
	const strings = new Map<string, number>();
	let uses = 0;
	const cell = (ref: string, value: string | number | null): string => {
		if (value === null) return "";
		if (typeof value === "number") return x("c", { r: ref }, x("v", {}, String(value)));
		uses += 1;
		if (!strings.has(value)) strings.set(value, strings.size);
		return x("c", { r: ref, t: "s" }, x("v", {}, String(strings.get(value)!)));
	};
	const width = sheet.names.length + 1;
	const spans = `1:${width}`;
	const rows = [
		x("row", { r: 1, spans }, cell("A1", sheet.corner), ...sheet.names.map((name, s) => cell(`${column(s + 1)}1`, name))),
		...sheet.labels.map((label, c) =>
			x("row", { r: c + 2, spans }, cell(`A${c + 2}`, label), ...sheet.values.map((row, s) => cell(`${column(s + 1)}${c + 2}`, row[c]!))),
		),
	];
	const height = sheet.labels.length + 1;
	const range = width === 1 && height === 1 ? "A1" : `A1:${column(width - 1)}${height}`;
	const columns = tableColumns(sheet);

	const files: Record<string, string> = {};
	const types: string[] = [];
	const add = (path: string, type: string, xml: string) => {
		files[path] = HEAD + xml;
		types.push(x("Override", { PartName: `/${path}`, ContentType: type }));
	};
	const root = new Rels();
	root.add("officeDocument", "xl/workbook.xml");
	root.add("http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml");
	root.add("extended-properties", "docProps/app.xml");
	const book = new Rels();
	const sheetRel = book.add("worksheet", "worksheets/sheet1.xml");
	book.add("theme", "theme/theme1.xml");
	book.add("styles", "styles.xml");
	book.add("sharedStrings", "sharedStrings.xml");
	const own = new Rels();
	const tableRel = columns && own.add("table", "../tables/table1.xml");

	add(
		"xl/workbook.xml",
		`${KIND}.spreadsheetml.sheet.main+xml`,
		x(
			"workbook",
			{ xmlns: MAIN, "xmlns:r": NS["xmlns:r"] },
			x("workbookPr"),
			x("bookViews", {}, x("workbookView", { xWindow: 0, yWindow: 0, windowWidth: 16_000, windowHeight: 9000 })),
			x("sheets", {}, x("sheet", { name: "Sheet1", sheetId: 1, "r:id": sheetRel })),
		),
	);
	add(
		"xl/worksheets/sheet1.xml",
		`${KIND}.spreadsheetml.worksheet+xml`,
		x(
			"worksheet",
			{ xmlns: MAIN, "xmlns:r": NS["xmlns:r"] },
			x("dimension", { ref: range }),
			x("sheetViews", {}, x("sheetView", { tabSelected: true, workbookViewId: 0 })),
			x("sheetFormatPr", { defaultRowHeight: 16 }),
			x("cols", {}, x("col", { min: 1, max: 1, width: 20, customWidth: true })),
			x("sheetData", {}, ...rows),
			x("pageMargins", { left: 0.7, right: 0.7, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3 }),
			tableRel && x("tableParts", { count: 1 }, x("tablePart", { "r:id": tableRel })),
		),
	);
	if (columns) {
		files["xl/worksheets/_rels/sheet1.xml.rels"] = own.xml();
		add(
			"xl/tables/table1.xml",
			`${KIND}.spreadsheetml.table+xml`,
			x(
				"table",
				{ xmlns: MAIN, id: 1, name: "Table1", displayName: "Table1", ref: range, totalsRowShown: false },
				x("tableColumns", { count: width }, ...columns.map((name, i) => `<tableColumn id="${i + 1}" name="${sheetText(name)}"/>`)),
				x("tableStyleInfo", { showFirstColumn: false, showLastColumn: false, showRowStripes: true, showColumnStripes: false }),
			),
		);
	}
	add("xl/theme/theme1.xml", `${KIND}.theme+xml`, themeXml(theme).slice(HEAD.length));
	add("xl/styles.xml", `${KIND}.spreadsheetml.styles+xml`, STYLES);
	add(
		"xl/sharedStrings.xml",
		`${KIND}.spreadsheetml.sharedStrings+xml`,
		x(
			"sst",
			{ xmlns: MAIN, count: uses, uniqueCount: strings.size },
			...[...strings.keys()].map((value) => x("si", {}, x("t", {}, sheetText(value)))),
		),
	);
	add(
		"docProps/core.xml",
		"application/vnd.openxmlformats-package.core-properties+xml",
		x(
			"cp:coreProperties",
			{
				"xmlns:cp": "http://schemas.openxmlformats.org/package/2006/metadata/core-properties",
				"xmlns:dc": "http://purl.org/dc/elements/1.1/",
			},
			x("dc:creator", {}, "Pika"),
		),
	);
	add(
		"docProps/app.xml",
		`${KIND}.extended-properties+xml`,
		x("Properties", { xmlns: "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" }, x("Application", {}, "Pika")),
	);
	files["_rels/.rels"] = root.xml();
	files["xl/_rels/workbook.xml.rels"] = book.xml();
	const contentTypes =
		HEAD +
		x(
			"Types",
			{ xmlns: "http://schemas.openxmlformats.org/package/2006/content-types" },
			x("Default", { Extension: "rels", ContentType: "application/vnd.openxmlformats-package.relationships+xml" }),
			x("Default", { Extension: "xml", ContentType: "application/xml" }),
			...types,
		);
	return zipSync(
		Object.fromEntries([
			["[Content_Types].xml", strToU8(contentTypes)],
			...Object.entries(files).map(([path, xml]) => [path, strToU8(xml)]),
		]),
	);
}
