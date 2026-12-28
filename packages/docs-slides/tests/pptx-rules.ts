import { strFromU8, unzipSync } from "fflate";

/**
 * Rules of a PowerPoint package that the ISO 29500 schemas cannot express: what refers to what, across parts. Every
 * line of the answer is one broken rule.
 */

interface Xml {
	tag: string;
	attrs: Record<string, string>;
	children: Xml[];
	text: string;
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"' };
const decode = (text: string): string => text.replace(/&(?:amp|lt|gt|quot);/g, (entity) => ENTITIES[entity]!);

function parse(source: string): Xml {
	const root: Xml = { tag: "", attrs: {}, children: [], text: "" };
	const open = [root];
	for (const [, close, tag, attrs, empty, text] of source.replace(/<\?.*?\?>/, "").matchAll(/<(\/?)([\w:.]+)([^>]*?)(\/?)>|([^<]+)/g)) {
		const top = open.at(-1)!;
		if (text !== undefined) top.text += decode(text);
		else if (close) {
			if (top.tag !== tag) throw new Error(`</${tag}> closes <${top.tag}>`);
			open.pop();
		} else {
			const node: Xml = { tag: tag!, attrs: {}, children: [], text: "" };
			for (const [, name, value] of attrs!.matchAll(/([\w:]+)="([^"]*)"/g)) node.attrs[name!] = decode(value!);
			top.children.push(node);
			if (!empty) open.push(node);
		}
	}
	if (open.length !== 1) throw new Error(`<${open.at(-1)!.tag}> is not closed`);
	return root.children[0]!;
}

function* walk(node: Xml): Generator<Xml> {
	yield node;
	for (const child of node.children) yield* walk(child);
}
const all = (node: Xml, ...tags: string[]): Xml[] => [...walk(node)].filter((entry) => tags.includes(entry.tag));
const child = (node: Xml, tag: string): Xml | undefined => node.children.find((entry) => entry.tag === tag);

interface Relation {
	id: string;
	type: string;
	target: string;
	external: boolean;
}

/** Names, flags and methods of a ZIP, from its central directory. */
function entries(bytes: Uint8Array): { name: string; flags: number; method: number }[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let end = bytes.length - 22;
	while (view.getUint32(end, true) !== 0x06054b50) end -= 1;
	const out = [];
	let at = view.getUint32(end + 16, true);
	for (let i = 0; i < view.getUint16(end + 10, true); i += 1) {
		const length = view.getUint16(at + 28, true);
		out.push({
			name: strFromU8(bytes.subarray(at + 46, at + 46 + length)),
			flags: view.getUint16(at + 8, true),
			method: view.getUint16(at + 10, true),
		});
		at += 46 + length + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
	}
	return out;
}

/** Relationship type an attribute of an element must lead to. */
const LEADS_TO: Record<string, string> = {
	"p:sldMasterId r:id": "slideMaster",
	"p:notesMasterId r:id": "notesMaster",
	"p:sldId r:id": "slide",
	"p:sldLayoutId r:id": "slideLayout",
	"a:blip r:embed": "image",
	"a:hlinkClick r:id": "hyperlink",
	"c:chart r:id": "chart",
	"c:externalData r:id": "package",
	"sheet r:id": "worksheet",
	"tablePart r:id": "table",
};
/** Relations that the content does not name, and how many of each a part of this kind has. */
const IMPLICIT: [RegExp, Record<string, number>][] = [
	[/^ppt\/slides\/[^/]+$/, { slideLayout: 1 }],
	[/^ppt\/slideLayouts\/[^/]+$/, { slideMaster: 1 }],
	[/^ppt\/slideMasters\/[^/]+$/, { theme: 1 }],
	[/^ppt\/notesMasters\/[^/]+$/, { theme: 1 }],
	[/^ppt\/notesSlides\/[^/]+$/, { notesMaster: 1, slide: 1 }],
	[/^xl\/workbook\.xml$/, { theme: 1, styles: 1, sharedStrings: 1 }],
];
/** Where labels may stand. PowerPoint calls a chart with any other place damaged. */
const LABEL_PLACES: Record<string, string[]> = {
	clustered: ["ctr", "inEnd", "inBase", "outEnd"],
	stacked: ["ctr", "inEnd", "inBase"],
	"c:lineChart": ["t", "b", "l", "r", "ctr"],
	"c:scatterChart": ["t", "b", "l", "r", "ctr"],
	"c:pieChart": ["bestFit", "ctr", "inEnd", "outEnd"],
	"c:areaChart": [],
};
const SITES: Record<string, number> = { rect: 4, roundRect: 4, diamond: 4, ellipse: 8 };

export function packageProblems(bytes: Uint8Array, kind: "pptx" | "xlsx" = "pptx"): string[] {
	const out: string[] = [];
	const zip = entries(bytes);
	const names = zip.map((entry) => entry.name);
	if (names[0] !== "[Content_Types].xml") out.push(`ZIP: the first entry is ${names[0]}`);
	if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) out.push("ZIP: two entries have one name");
	for (const entry of zip) {
		if (entry.flags !== 0 || ![0, 8].includes(entry.method))
			out.push(`ZIP: ${entry.name} has flags ${entry.flags}, method ${entry.method}`);
		if (!/^[\w[\]./]+$/.test(entry.name) || /^\/|\/$|\/\//.test(entry.name)) out.push(`ZIP: bad name ${entry.name}`);
	}
	const files = unzipSync(bytes);
	const parts = new Map(names.filter((name) => /\.(xml|rels)$/.test(name)).map((name) => [name, parse(strFromU8(files[name]!))]));

	const types = parts.get("[Content_Types].xml")!;
	const defaults = new Set(all(types, "Default").map((node) => node.attrs.Extension));
	const overrides = all(types, "Override").map((node) => node.attrs.PartName!.slice(1));
	if (new Set(overrides).size !== overrides.length) out.push("Content types: a part has two");
	for (const name of overrides) if (!names.includes(name)) out.push(`Content types: ${name} does not exist`);
	for (const name of names.slice(1)) {
		const extension = name.split(".").at(-1)!;
		if (!overrides.includes(name) && (!defaults.has(extension) || extension === "xml")) out.push(`Content types: none for ${name}`);
	}
	for (const extension of defaults)
		if (extension !== "xml" && !names.some((name) => name.endsWith(`.${extension}`))) out.push(`Content types: no part is .${extension}`);

	const relations = new Map<string, Relation[]>();
	const used = new Set<string>();
	for (const [name, xml] of parts) {
		if (!name.endsWith(".rels")) continue;
		const base = name.replace("_rels/", "").replace(/\.rels$/, "");
		if (base !== "" && !names.includes(base)) out.push(`${name}: its part does not exist`);
		const list = all(xml, "Relationship").map((node): Relation => {
			const external = node.attrs.TargetMode === "External";
			const target = external ? node.attrs.Target! : decodeURI(new URL(node.attrs.Target!, `http://x/${base}`).pathname.slice(1));
			if (external && (!URL.canParse(target) || /[\s<>"{}|\\^`]/.test(target))) out.push(`${name}: "${target}" is not an address`);
			if (!external && !names.includes(target)) out.push(`${name}: ${target} does not exist`);
			used.add(target);
			return { id: node.attrs.Id!, type: node.attrs.Type!.split("/").at(-1)!, target, external };
		});
		if (new Set(list.map((entry) => entry.id)).size !== list.length) out.push(`${name}: two relations have one id`);
		relations.set(base, list);
	}
	for (const name of names) if (!/\.rels$|^\[/.test(name) && !used.has(name)) out.push(`${name}: nothing leads to it`);
	const related = (name: string, type: string): string[] =>
		(relations.get(name) ?? []).filter((entry) => entry.type === type).map((entry) => entry.target);

	for (const [name, xml] of parts) {
		if (/\.rels$|^\[/.test(name)) continue;
		const say = (message: string) => out.push(`${name}: ${message}`);
		const mine = relations.get(name) ?? [];
		const named = new Set<string>();
		for (const node of walk(xml))
			for (const [key, value] of Object.entries(node.attrs)) {
				if (!key.startsWith("r:")) continue;
				const type = LEADS_TO[`${node.tag} ${key}`];
				const found = mine.find((entry) => entry.id === value);
				named.add(value);
				if (!type) say(`unexpected ${key} on ${node.tag}`);
				else if (found?.type !== type) say(`${node.tag} ${value} leads to ${found?.type ?? "nothing"}, not to a ${type}`);
			}
		for (const [pattern, wanted] of IMPLICIT)
			if (pattern.test(name))
				for (const [type, count] of Object.entries(wanted))
					if (related(name, type).length !== count) say(`has ${related(name, type).length} relations to a ${type}`);
		for (const entry of mine)
			if (
				["image", "chart", "hyperlink", "package", "slide", "slideLayout", "worksheet", "table"].includes(entry.type) &&
				!named.has(entry.id)
			)
				if (!IMPLICIT.some(([pattern, wanted]) => pattern.test(name) && wanted[entry.type])) say(`does not use its relation ${entry.id}`);

		const ids = all(xml, "p:cNvPr").map((node) => Number(node.attrs.id));
		if (new Set(ids).size !== ids.length) say("two shapes have one id");
		if (ids.some((id) => !Number.isInteger(id) || id < 1)) say("a shape id is not a positive number");
		checkValues(xml, say);
		checkConnections(xml, say);
		for (const table of all(xml, "a:tbl")) checkTable(table, say);
		for (const body of all(xml, "p:txBody", "a:txBody", "c:txPr", "c:rich"))
			if (body.children[0]?.tag !== "a:bodyPr" || !child(body, "a:p")) say(`a ${body.tag} has no paragraph`);
		if (all(xml, "c:chartSpace").length > 0) checkChart(xml, files[related(name, "package")[0]!], say);
	}
	if (kind === "xlsx") {
		checkSheet(parts, (message) => out.push(message));
		return out;
	}

	// Masters, layouts and slides.
	const deck = parts.get("ppt/presentation.xml")!;
	const slides = related("ppt/presentation.xml", "slide");
	const masters = related("ppt/presentation.xml", "slideMaster");
	const high = [...all(deck, "p:sldMasterId"), ...masters.flatMap((name) => all(parts.get(name)!, "p:sldLayoutId"))].map((node) =>
		Number(node.attrs.id),
	);
	if (new Set(high).size !== high.length) out.push("Masters and layouts share an id");
	if (high.some((id) => !(id >= 2 ** 31 && id < 2 ** 32))) out.push("The id of a master or layout is out of range");
	const low = all(deck, "p:sldId").map((node) => Number(node.attrs.id));
	if (new Set(low).size !== low.length || low.some((id) => !(id >= 256 && id < 2 ** 31))) out.push("The id of a slide is not usable");
	if (low.length !== slides.length || slides.length !== names.filter((name) => /^ppt\/slides\/[^/]+$/.test(name)).length)
		out.push("The list of slides and the slides differ");

	const holders = (name: string) =>
		all(parts.get(name)!, "p:ph").map(({ attrs }) => ({ type: attrs.type ?? "obj", idx: attrs.idx ?? "0" }));
	const layouts = masters.flatMap((name) => related(name, "slideLayout"));
	for (const name of [...slides, ...layouts, ...masters]) {
		const keys = holders(name).map((ph) => `${ph.type} ${ph.idx}`);
		if (new Set(keys).size !== keys.length) out.push(`${name}: two shapes fill one placeholder`);
		if (keys.filter((key) => /title/i.test(key)).length > 1) out.push(`${name}: two titles`);
	}
	for (const name of slides) {
		const layout = related(name, "slideLayout")[0]!;
		if (!layouts.includes(layout)) out.push(`${name}: its layout belongs to no master`);
		for (const ph of holders(name))
			if (!holders(layout).some((entry) => entry.type === ph.type && entry.idx === ph.idx))
				out.push(`${name}: placeholder ${ph.type} ${ph.idx} is not in ${layout}`);
	}

	// Notes.
	const [notesMaster] = related("ppt/presentation.xml", "notesMaster");
	if (notesMaster && masters.some((name) => related(name, "theme")[0] === related(notesMaster, "theme")[0]))
		out.push("The notes master has no theme of its own");
	for (const name of slides)
		for (const notes of related(name, "notesSlide")) {
			if (related(notes, "slide")[0] !== name) out.push(`${notes}: does not lead back to ${name}`);
			if (related(notes, "notesMaster")[0] !== notesMaster) out.push(`${notes}: not the notes master of the deck`);
			for (const ph of holders(notes))
				if (!holders(notesMaster!).some((entry) => entry.type === ph.type)) out.push(`${notes}: ${ph.type} is not in the notes master`);
		}
	return out;
}

const RANGES: [string, string, number, number][] = [
	["a:rPr", "sz", 100, 400_000],
	["a:endParaRPr", "sz", 100, 400_000],
	["a:defRPr", "sz", 100, 400_000],
	["a:pPr", "marL", 0, 51_206_400],
	["a:pPr", "indent", -51_206_400, 51_206_400],
	["a:pPr", "lvl", 0, 8],
	["a:spcPts", "val", 0, 158_400],
	["a:spcPct", "val", 0, 13_200_000],
	["a:ln", "w", 0, 20_116_800],
	["a:alpha", "val", 0, 100_000],
	["a:alphaModFix", "amt", 0, 100_000],
	["a:normAutofit", "fontScale", 1000, 100_000],
	["a:ext", "cx", 0, 2 ** 31 - 1],
	["a:ext", "cy", 0, 2 ** 31 - 1],
	["a:off", "x", -(2 ** 31), 2 ** 31 - 1],
	["a:off", "y", -(2 ** 31), 2 ** 31 - 1],
	["a:xfrm", "rot", 0, 21_599_999],
	["a:gridCol", "w", 1, 2 ** 31 - 1],
	["a:tr", "h", 1, 2 ** 31 - 1],
];
function checkValues(xml: Xml, say: (message: string) => void): void {
	for (const node of walk(xml)) {
		for (const [tag, key, low, high] of RANGES) {
			const value = node.attrs[key];
			if (node.tag !== tag || value === undefined) continue;
			if (!/^-?\d+$/.test(value) || Number(value) < low || Number(value) > high) say(`${tag} ${key}="${value}" is out of range`);
		}
		for (const [key, value] of Object.entries(node.attrs))
			if (/NaN|undefined|Infinity/.test(value) && key !== "descr") say(`${key}="${value}"`);
	}
}

function checkConnections(xml: Xml, say: (message: string) => void): void {
	const shapes = new Map(all(xml, "p:sp", "p:pic").map((node) => [all(node, "p:cNvPr")[0]!.attrs.id, node]));
	for (const end of all(xml, "a:stCxn", "a:endCxn")) {
		const target = shapes.get(end.attrs.id);
		if (!target) say(`${end.tag} leads to shape ${end.attrs.id}, which is not there`);
		else if (!(Number(end.attrs.idx) < (SITES[all(target, "a:prstGeom")[0]!.attrs.prst!] ?? 0)))
			say(`${end.tag} uses site ${end.attrs.idx} of shape ${end.attrs.id}`);
	}
}

function checkTable(table: Xml, say: (message: string) => void): void {
	const columns = all(table, "a:gridCol").length;
	const rows = all(table, "a:tr");
	if (columns === 0 || rows.length === 0) say("a table has no rows or no columns");
	for (const row of rows) if (all(row, "a:tc").length !== columns) say(`a row has ${all(row, "a:tc").length} cells for ${columns} columns`);
}

/** "_x005F_" stands for "_" in the texts of a sheet, and so on for every character. */
const fromSheet = (value: string): string =>
	value.replace(/_x([0-9a-fA-F]{4})_/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

const place = (ref: string): [number, number] => {
	const [, letters, row] = ref.match(/^([A-Z]+)([1-9]\d*)$/)!;
	return [[...letters!].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0), Number(row)];
};

/** The cells of Sheet1, a text as a string and a number as a number. */
function cellsOf(parts: ReadonlyMap<string, Xml>): Map<string, string | number> {
	const texts = all(parts.get("xl/sharedStrings.xml")!, "si").map((si) => fromSheet(child(si, "t")!.text));
	return new Map<string, string | number>(
		all(parts.get("xl/worksheets/sheet1.xml")!, "c").map((cell): [string, string | number] => {
			const value = child(cell, "v")!.text;
			if (cell.attrs.t === undefined) return [cell.attrs.r!, Number(value)];
			if (cell.attrs.t !== "s" || texts[Number(value)] === undefined) throw new Error(`cell ${cell.attrs.r} has no shared text`);
			return [cell.attrs.r!, texts[Number(value)]!];
		}),
	);
}

function checkSheet(parts: ReadonlyMap<string, Xml>, say: (message: string) => void): void {
	const sheet = parts.get("xl/worksheets/sheet1.xml")!;
	const strings = parts.get("xl/sharedStrings.xml")!;
	const cells = cellsOf(parts);
	const texts = all(strings, "si").map((si) => child(si, "t")!.text);
	if (Number(strings.attrs.uniqueCount) !== texts.length || new Set(texts).size !== texts.length)
		say("shared strings: uniqueCount is wrong");
	if (Number(strings.attrs.count) !== [...cells.values()].filter((value) => typeof value === "string").length)
		say("shared strings: count is wrong");
	for (const text of texts) if (text.trim() !== text || text === "") say(`shared strings: ${JSON.stringify(text)} loses its spaces`);
	let last = [0, 0];
	for (const row of all(sheet, "row"))
		for (const cell of all(row, "c")) {
			const [x, y] = place(cell.attrs.r!);
			if (String(y) !== row.attrs.r || !(y > last[1]! || (y === last[1] && x > last[0]!))) say(`cell ${cell.attrs.r} is out of order`);
			last = [x, y];
		}
	for (const value of cells.values()) if (typeof value === "number" && !Number.isFinite(value)) say("a cell is not a number");
	const range = all(sheet, "dimension")[0]!.attrs.ref!;
	const [right, bottom] = place(range.split(":").at(-1)!);
	for (const ref of cells.keys()) if (place(ref)[0] > right || place(ref)[1] > bottom) say(`cell ${ref} is outside of ${range}`);
	const table = parts.get("xl/tables/table1.xml");
	if (!table) return;
	const names = all(table, "tableColumn").map((entry) => fromSheet(entry.attrs.name!));
	if (table.attrs.ref !== range || bottom < 2) say(`the table is ${table.attrs.ref} and the data ${range}`);
	if (names.length !== right || Number(child(table, "tableColumns")!.attrs.count) !== right)
		say(`the table has ${names.length} columns for ${right}`);
	if (all(table, "tableColumn").some((entry, i) => entry.attrs.id !== String(i + 1))) say("the ids of the table columns are wrong");
	if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) say("two table columns have one name");
	const heads = [...cells].filter(([ref]) => place(ref)[1] === 1);
	if (heads.length !== right) say("a header cell is empty");
	for (const [ref, value] of heads) {
		const name = names[place(ref)[0] - 1];
		if (typeof value !== "string" || value !== name || value.length > 255) say(`header ${ref} is ${value}, and its table column ${name}`);
	}
}

function checkChart(xml: Xml, workbook: Uint8Array | undefined, say: (message: string) => void): void {
	const plot = all(xml, "c:plotArea")[0]!;
	const axes = plot.children.filter((node) => /Ax$/.test(node.tag));
	const axisId = (node: Xml): string => child(node, "c:axId")!.attrs.val!;
	for (const chart of plot.children.filter((node) => /Chart$/.test(node.tag))) {
		const wanted = chart.children.filter((node) => node.tag === "c:axId").map((node) => node.attrs.val);
		if (wanted.join() !== axes.map(axisId).join()) say(`the chart uses the axes ${wanted}, and there are ${axes.map(axisId)}`);
		if (wanted.length !== (chart.tag === "c:pieChart" ? 0 : 2)) say(`${chart.tag} has ${wanted.length} axes`);
		const allowed = LABEL_PLACES[chart.tag === "c:barChart" ? child(chart, "c:grouping")!.attrs.val! : chart.tag]!;
		for (const place of all(chart, "c:dLblPos"))
			if (!allowed.includes(place.attrs.val!)) say(`labels at ${place.attrs.val} in ${chart.tag}`);
	}
	for (const axis of axes) {
		const cross = child(axis, "c:crossAx")!.attrs.val;
		if (cross === axisId(axis) || !axes.some((other) => axisId(other) === cross)) say(`axis ${axisId(axis)} crosses ${cross}`);
	}
	if (!workbook) return say("the chart has no workbook");
	for (const problem of packageProblems(workbook, "xlsx")) say(`workbook: ${problem}`);
	const files = unzipSync(workbook);
	const cells = cellsOf(
		new Map(["xl/sharedStrings.xml", "xl/worksheets/sheet1.xml"].map((name) => [name, parse(strFromU8(files[name]!))])),
	);
	const lines = all(xml, "c:ser").length;
	const wanted = all(xml, "c:scatterChart").length > 0 ? ["c:tx", "c:xVal", "c:yVal"] : ["c:tx", "c:cat", "c:val"];
	for (const line of all(xml, "c:ser"))
		for (const tag of wanted) if (all(child(line, tag) ?? line, "c:f").length !== 1) say(`a series of ${lines} has no ${tag}`);
	for (const ref of all(xml, "c:strRef", "c:numRef")) {
		const range = child(ref, "c:f")!.text;
		const match = range.match(/^Sheet1!\$([A-Z]+)\$(\d+)(?::\$([A-Z]+)\$(\d+))?$/);
		if (!match || (match[3] ?? match[1]) !== match[1] || Number(match[4] ?? match[2]) < Number(match[2])) {
			say(`${range} is not a range`);
			continue;
		}
		const size = Number(match[4] ?? match[2]) - Number(match[2]) + 1;
		const count = Number(all(ref, "c:ptCount")[0]!.attrs.val);
		if (count > size) say(`${range} has ${count} values`);
		const points = new Map(all(ref, "c:pt").map((point) => [Number(point.attrs.idx), all(point, "c:v")[0]!.text]));
		for (const index of points.keys()) if (index >= count) say(`${range} has a value ${index} of ${count}`);
		for (let i = 0; i < size; i += 1) {
			const at = `${match[1]}${Number(match[2]) + i}`;
			const cached = points.get(i);
			const expected = cached === undefined ? undefined : ref.tag === "c:numRef" ? Number(cached) : cached;
			if (cells.get(at) !== expected) say(`${at} is ${JSON.stringify(cells.get(at))}, and the chart says ${JSON.stringify(expected)}`);
		}
	}
}
