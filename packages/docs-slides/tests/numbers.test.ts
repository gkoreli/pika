import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
	addSlide,
	axisFor,
	CHART_KINDS,
	type ChartElement,
	chartInit,
	chartNodes,
	chartNumbers,
	contentOf,
	exportPptx,
	formatCode,
	formatNumber,
	insertElement,
	labelFormat,
	officeEnds,
	readDeck,
	shareFormat,
	slideMarkup,
	type SvgNode,
} from "../src/index.ts";
import { deck } from "./helpers.ts";

/** Reads a format code as Office documents it, without a look at how ours are made: sections, 0 # , . "text" % E+00. */
function office(value: number, code: string): string {
	const sections = code.split(";");
	const section = value === 0 ? (sections[2] ?? sections[0]!) : value < 0 ? (sections[1] ?? `-${sections[0]}`) : sections[0]!;
	const text = [...section.matchAll(/"([^"]*)"/g)].map((match) => match[1]).join("");
	const bare = section.replace(/"[^"]*"/g, "");
	const [, minus, digits, commas, tail] = bare.match(/^(-?)([#0,]*0(?:\.0+)?)(,*)(%|E\+00)?$/)!;
	const decimals = digits!.split(".")[1]?.length ?? 0;
	// Fifteen digits, written out as a decimal, then rounded by hand.
	const plain = (shift: number): string => {
		const [mantissa, exponent] = Math.abs(value).toExponential(14).split("e") as [string, string];
		const all = mantissa.replace(".", "");
		const point = 1 + Number(exponent) + shift;
		return point <= 0 ? `0.${"0".repeat(-point)}${all}` : `${all.slice(0, point).padEnd(point, "0")}.${all.slice(point)}0`;
	};
	const rounded = (source: string): string => {
		const [front, back] = source.split(".") as [string, string];
		const kept = (front + back.slice(0, decimals).padEnd(decimals, "0")).split("").map(Number);
		if (Number(back[decimals] ?? "0") >= 5) {
			let i = kept.length - 1;
			while (i >= 0 && kept[i] === 9) kept[i--] = 0;
			if (i < 0) kept.unshift(1);
			else kept[i]! += 1;
		}
		const joined = kept.join("");
		const cut = joined.length - decimals;
		const whole = joined.slice(0, cut).replace(/^0+(?=\d)/, "");
		return decimals > 0 ? `${whole}.${joined.slice(cut)}` : whole;
	};
	const grouped = (number: string): string => {
		if (!digits!.includes(",")) return number;
		const [front, back] = number.split(".") as [string, string | undefined];
		let out = "";
		[...front].reverse().forEach((digit, i) => (out = digit + (i > 0 && i % 3 === 0 ? "," : "") + out));
		return back === undefined ? out : `${out}.${back}`;
	};
	if (tail !== "E+00") return `${minus}${grouped(rounded(plain(-3 * commas!.length + (tail ? 2 : 0))))}${text}${tail ?? ""}`;
	let exponent = Number(value.toExponential(14).split("e")[1]);
	let number = rounded(plain(-exponent));
	if (number.startsWith("10")) number = rounded(plain(-(exponent += 1)));
	return `${minus}${number}E${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
}

/** The same numbers in every run. */
function dice(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
		return state / 2_147_483_648;
	};
}
const random = dice(7);
const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
function value(): number {
	const size = 10 ** (random() * 24 - 9);
	return pick([
		() => 0,
		() => Math.round(random() * 100),
		() => Math.round(random() * 1e6) / 100,
		() => random() * size,
		() => -random() * size,
		// Halves, where rounding is decided.
		() => (Math.round(random() * 2000) + 0.5) * 10 ** Math.floor(random() * 8 - 3),
	])();
}
const chartOf = (init: object): ChartElement => {
	const doc = deck();
	const slide = addSlide(contentOf(doc), { layout: "blank" });
	insertElement(contentOf(doc), slide, { type: "chart", pos: [40, 40], size: [900, 400], ...init });
	return readDeck(doc).slides[1]!.elements[0] as ChartElement;
};

describe("numbers of a chart", () => {
	it("read the same in the picture and in the format code of the export", () => {
		for (let round = 0; round < 4000; round += 1) {
			const values = Array.from({ length: 1 + Math.floor(random() * 6) }, value);
			const format = labelFormat(values);
			for (const entry of values) {
				const text = formatNumber(entry, format);
				expect(text, `${entry} ${formatCode(format)}`).toBe(office(entry, formatCode(format)));
				if (entry !== 0) expect(text, `${entry} of ${values}`).toMatch(/[1-9]/);
			}
			const axis = axisFor(Math.min(...values), Math.max(...values), 2 + Math.floor(random() * 8));
			for (const tick of axis.ticks) expect(formatNumber(tick, axis.format)).toBe(office(tick, formatCode(axis.format)));
			const total = values.reduce((sum, entry) => sum + Math.abs(entry), 0);
			const shares = values.map((entry) => (total === 0 ? 0 : Math.abs(entry) / total));
			for (const share of shares) expect(formatNumber(share, shareFormat(shares))).toBe(office(share, formatCode(shareFormat(shares))));
		}
	});
	it("have codes that Office knows, without a dangling point", () => {
		const code = (...values: number[]) => formatCode(labelFormat(values));
		expect(code(186_748, 6071)).toBe('#,##0.0,"k";-#,##0.0,"k";0');
		expect(code(3, 5)).toBe("#,##0");
		expect(code(2.5, 1)).toBe("#,##0.0;-#,##0.0;0");
		expect(code(4e6, 2.5e6)).toBe('#,##0.0,,"M";-#,##0.0,,"M";0');
		expect(code(7e9)).toBe('#,##0,,,"B";-#,##0,,,"B";0');
		expect(code(1e-7)).toBe("0.0E+00;-0.0E+00;0");
		expect(formatCode(shareFormat([0.5, 0.5]))).toBe("0%");
		expect(formatCode(shareFormat([0.996, 0.004]))).toBe("0.0%");
	});
	it("are short and never zero for a value that is not", () => {
		const text = (...values: number[]) => values.map((entry) => formatNumber(entry, labelFormat(values)));
		expect(text(186_748, 149_734, 75_202, 6071)).toEqual(["186.7k", "149.7k", "75.2k", "6.1k"]);
		expect(text(20_000, -15_000, 0)).toEqual(["20k", "-15k", "0"]);
		expect(text(5e6, 12)).toEqual(["5,000,000", "12"]);
		expect(text(186_748, 150)).toEqual(["186.75k", "0.15k"]);
		expect(text(1.005, 0.001)).toEqual(["1.005", "0.001"]);
		expect(text(6.02e23, 1)).toEqual(["6.0E+23", "1.0E+00"]);
		expect(text(2.345, 1.111_11)).toEqual(["2.35", "1.11"]);
	});
	it("write years on the axis of a scatter chart without a comma", () => {
		const { x } = chartNumbers(
			chartOf({ chart: "scatter", ...chartInit({ categories: ["1990", "2026"], series: [{ name: "s", values: [1, 2] }] }) }),
		);
		expect(x!.ticks.map((tick) => formatNumber(tick, x!.format)).join()).toMatch(/^\d{4}(,\d{4})+$/);
	});
});

describe("ends of an axis", () => {
	it("follow the rule of Office", () => {
		// Measured by J. Peltier in Excel 2010: values from 1 to 3 at several steps, and scatter charts near 3.
		expect([1, 0.5, 0.25, 0.1].map((step) => officeEnds(1, 3, step))).toEqual([
			{ min: 0, max: 4 },
			{ min: 0, max: 3.5 },
			{ min: 0, max: 3.25 },
			{ min: 0, max: 3.2 },
		]);
		expect(officeEnds(2.499_999, 3, 0.1).min).toBe(0);
		expect(officeEnds(2.5, 3, 0.1, { scatter: true })).toEqual({ min: 2.4, max: 3.1 });
		// Seen in PowerPoint 16 for Mac: a line chart, areas, a scatter chart, columns, and values around zero.
		expect(officeEnds(952, 1003, 10)).toEqual({ min: 920, max: 1010 });
		expect(officeEnds(800_000, 4_800_000, 1e6)).toEqual({ min: 0, max: 6e6 });
		expect(officeEnds(1990, 2026, 10, { scatter: true })).toEqual({ min: 1980, max: 2030 });
		expect(officeEnds(6071, 201_300, 25_000)).toEqual({ min: 0, max: 225_000 });
		expect(officeEnds(-3, 6, 2)).toEqual({ min: -4, max: 8 });
		expect(officeEnds(6071, 186_748, 20_000)).toEqual({ min: 0, max: 200_000 });
		// The same upside down, and values that are all equal.
		expect(officeEnds(-3, -1, 0.5)).toEqual({ min: -3.5, max: 0 });
		expect(officeEnds(5, 5, 1)).toEqual({ min: 0, max: 6 });
	});
	it("take in every value with a sensible number of round steps", () => {
		for (let round = 0; round < 4000; round += 1) {
			const [a, b] = [value(), value()];
			const [low, high] = [Math.min(a, b), Math.max(a, b)];
			const count = 2 + Math.floor(random() * 9);
			const [scatter, zero] = [round % 2 === 0, round % 3 === 0];
			const { min, max, step, ticks } = axisFor(low, high, count, { scatter, zero });
			expect(min).toBeLessThanOrEqual(low + step * 1e-9);
			expect(max).toBeGreaterThanOrEqual(high - step * 1e-9);
			expect([ticks[0], ticks.at(-1)]).toEqual([min, max]);
			expect(ticks.length - 1).toBeLessThanOrEqual(count + 1);
			expect(Number(step.toExponential().split("e")[0])).toSatisfy((digit: number) => [1, 2, 2.5, 5].includes(digit));
			if (!(low === 0 && high === 0)) expect(officeEnds(low, high, step, { scatter, zero })).toEqual({ min, max });
		}
	});
});

describe("numbers in the export", () => {
	it("have the format, the step and the ends of the picture", async () => {
		const doc = deck();
		const series = [
			{ name: "s", values: [186_748, -6071] },
			{ name: "t", values: [75_202, 12_087] },
		];
		for (const chart of CHART_KINDS)
			for (const stacked of [false, true]) {
				const slide = addSlide(contentOf(doc), { layout: "blank" });
				const init = { chart, stacked, horizontal: stacked, labels: true, ...chartInit({ categories: ["1", "2"], series }) };
				insertElement(contentOf(doc), slide, { type: "chart", pos: [40, 40], size: [900, 400], ...init });
			}
		const all = readDeck(doc);
		const files = unzipSync(await exportPptx(all, async () => ({ bytes: new Uint8Array(), mimeType: "" })));
		all.slides.slice(1).forEach((slide, i) => {
			const el = slide.elements[0] as ChartElement;
			const plan = chartNumbers(el);
			const xml = strFromU8(files[`ppt/charts/chart${i + 1}.xml`]!).replaceAll("&quot;", '"');
			const codes = [...xml.matchAll(/<c:numFmt formatCode="(.*?)" sourceLinked="0"\/>/g)].map((match) => match[1]);
			const steps = [...xml.matchAll(/<c:majorUnit val="([^"]+)"/g)].map((match) => Number(match[1]));
			const axes = plan.x ? [plan.x, plan.value] : el.chart === "pie" ? [] : [plan.value];
			const general = ["bar", "line", "area"].includes(el.chart) ? ["General"] : [];
			expect(codes, el.chart).toEqual([formatCode(plan.labels), ...general, ...axes.map((axis) => formatCode(axis.format))]);
			expect(steps, el.chart).toEqual(axes.map((axis) => axis.step));
			const ends = [...xml.matchAll(/<c:max val="([^"]+)"\/><c:min val="([^"]+)"/g)].map((match) => [Number(match[2]), Number(match[1])]);
			expect(ends, el.chart).toEqual(axes.map((axis) => [axis.min, axis.max]));
			const markup = slideMarkup(all, slide, { asset: () => null });
			for (const axis of axes) for (const tick of axis.ticks) expect(markup, el.chart).toContain(`>${formatNumber(tick, axis.format)}<`);
		});
	});
	it("stand above the points of a scatter chart when they are asked for, in the picture and in the export", async () => {
		for (const labels of [true, false]) {
			const el = chartOf({
				chart: "scatter",
				labels,
				...chartInit({ categories: ["1", "2"], series: [{ name: "s", values: [0.23, 0.71] }] }),
			});
			const doc = readDeck(deck());
			const all = { ...doc, slides: [{ ...doc.slides[0]!, elements: [el] }] };
			const markup = slideMarkup(all, all.slides[0]!, { asset: () => null });
			for (const text of ["0.23", "0.71"]) expect(markup.includes(`>${text}<`)).toBe(labels);
			const files = unzipSync(await exportPptx(all, async () => ({ bytes: new Uint8Array(), mimeType: "" })));
			expect(strFromU8(files["ppt/charts/chart1.xml"]!)).toContain(`<c:showVal val="${labels ? 1 : 0}"/>`);
			if (!labels) continue;
			const [x, y] = markup
				.match(/<circle cx="([\d.]+)" cy="([\d.]+)"/)!
				.slice(1)
				.map(Number) as [number, number];
			const at = markup
				.match(/<text x="([\d.]+)" y="([\d.]+)"[^>]*>0\.23</)!
				.slice(1)
				.map(Number) as [number, number];
			expect(at[1]).toBeLessThan(y);
			expect(Math.abs(at[0] - x)).toBeLessThan(40);
		}
	});
	it("lie on top of every bar and area", () => {
		const series = ["s", "t", "u"].map((name, i) => ({ name, values: [i + 1, 40] }));
		for (const chart of ["bar", "area"]) {
			const el = chartOf({ chart, stacked: true, labels: true, ...chartInit({ categories: ["a", "b"], series }) });
			const deckOf = readDeck(deck());
			const markup = slideMarkup(deckOf, { ...deckOf.slides[0]!, elements: [el] }, { asset: () => null });
			const colour = deckOf.theme.colors.accent3;
			expect(markup.lastIndexOf(`fill="${colour}"`), chart).toBeLessThan(markup.indexOf(">40<", markup.indexOf(">b<")));
		}
	});
});

/** The ends and the step in the XML of a value axis. */
const exported = (xml: string) => {
	const axis = xml.match(/<c:valAx>.*?<\/c:valAx>/)![0];
	const of = (tag: string) => Number(axis.match(new RegExp(`<c:${tag} val="([^"]+)"`))![1]);
	return { min: of("min"), max: of("max"), step: of("majorUnit") };
};
const chartFile = async (els: ChartElement[]): Promise<string[]> => {
	const all = readDeck(deck());
	const slides = els.map((el) => ({ ...all.slides[0]!, elements: [el] }));
	const files = unzipSync(await exportPptx({ ...all, slides }, async () => ({ bytes: new Uint8Array(), mimeType: "" })));
	return els.map((_, i) => strFromU8(files[`ppt/charts/chart${i + 1}.xml`]!));
};
const theme = readDeck(deck()).theme;
const num = (node: SvgNode, key: string): number => Number(node.attrs[key]);
/** Where zero is drawn, and how many units of the slide a value of one takes. */
function scaleOf(el: ChartElement, nodes: SvgNode[]) {
	const { value } = chartNumbers(el);
	const flip = el.chart === "bar" && el.horizontal;
	const lines = nodes.filter((node) => node.tag === "path" && node.attrs["stroke-width"] === 1);
	expect(lines).toHaveLength(value.ticks.length);
	const at = lines.map((node) => Number(String(node.attrs.d).match(flip ? /^M([-\d.]+)/ : /^M\S+ ([-\d.]+)/)![1]));
	return { flip, zero: at[value.ticks.indexOf(0)]!, unit: Math.abs(at.at(-1)! - at[0]!) / (value.max - value.min) };
}

describe("bars and areas", () => {
	/** Series of one sign or both, close together or far apart, with empty cells. */
	const rows = (): (number | null)[][] => {
		const sign = pick([() => 1, () => -1, () => pick([1, -1])]);
		const size = 10 ** Math.floor(random() * 30 - 12);
		const from = pick([0, 0.8, 0.99]);
		const cats = 1 + Math.floor(random() * 5);
		return Array.from({ length: 1 + Math.floor(random() * 4) }, () =>
			Array.from({ length: cats }, () => (random() < 0.15 ? null : random() < 0.05 ? 0 : sign() * size * (from + random() * (1 - from)))),
		);
	};
	const make = (chart: string, values: (number | null)[][], extra: object = {}): ChartElement =>
		chartOf({
			chart,
			legend: false,
			...extra,
			...chartInit({ categories: values[0]!.map((_, i) => `c${i}`), series: values.map((row, i) => ({ name: `s${i}`, values: row })) }),
		});

	it("start at zero, and are as long as their values", () => {
		for (let round = 0; round < 600; round += 1) {
			const values = rows();
			const chart = pick(["bar", "area"]);
			const stacked = random() < 0.5;
			const el = make(chart, values, { stacked, horizontal: random() < 0.5 });
			const about = `${chart} ${stacked} ${el.horizontal} ${JSON.stringify(values)}`;
			const { value } = chartNumbers(el);
			expect(value.ticks, about).toContain(0);
			const given = values.flat().filter((entry) => entry !== null);
			if (given.every((entry) => entry >= 0)) expect(value.min, about).toBe(0);
			else if (given.every((entry) => entry <= 0)) expect(value.max, about).toBe(0);
			const nodes = chartNodes(el, theme);
			const { flip, zero, unit } = scaleOf(el, nodes);
			const near = (a: number, b: number) => expect(Math.abs(a - b), `${about}: ${a} and ${b}`).toBeLessThan(0.05);
			if (chart === "bar") {
				const bars = nodes.filter((node) => node.tag === "rect");
				expect(bars, about).toHaveLength(given.length);
				let i = 0;
				for (const c of values[0]!.keys()) {
					let [up, down] = [0, 0];
					for (const row of values) {
						const entry = row[c]!;
						if (entry === null) continue;
						const bar = bars[i++]!;
						const [start, length] = flip ? [num(bar, "x"), num(bar, "width")] : [num(bar, "y"), num(bar, "height")];
						near(length, Math.abs(entry) * unit);
						const base = stacked ? (entry >= 0 ? up : down) : 0;
						if (entry >= 0) up += entry;
						else down += entry;
						const from = zero + (flip ? base : -base) * unit;
						near(entry >= 0 === flip ? start : start + length, from);
					}
				}
			} else {
				const floor = values[0]!.map(() => 0);
				const areas = nodes.filter((node) => String(node.attrs.d).endsWith("Z"));
				let i = 0;
				for (const row of values) {
					const parts: { top: number; base: number }[][] = [[]];
					row.forEach((entry, c) => {
						if (entry === null) return void parts.push([]);
						const base = stacked ? floor[c]! : 0;
						parts.at(-1)!.push({ base, top: (floor[c] = base + entry) });
					});
					for (const part of parts.filter((entry) => entry.length > 0)) {
						const ys = [...String(areas[i++]!.attrs.d).matchAll(/ ([-\d.]+)/g)].map((match) => Number(match[1]));
						const wanted = [...part.map((point) => point.top), ...part.map((point) => point.base).reverse()];
						expect(ys, about).toHaveLength(wanted.length);
						ys.forEach((y, k) => near(y, zero - wanted[k]! * unit));
					}
				}
				expect(areas, about).toHaveLength(i);
			}
		}
	});
	it("show 80 and 96 with bars of 80 to 96", async () => {
		const el = make("bar", [[80, 96]]);
		const bars = chartNodes(el, theme).filter((node) => node.tag === "rect");
		expect(num(bars[1]!, "height") / num(bars[0]!, "height")).toBeCloseTo(1.2, 3);
		expect(chartNumbers(el).value).toMatchObject({ min: 0, max: 100, step: 20 });
		expect(exported((await chartFile([el]))[0]!)).toEqual({ min: 0, max: 100, step: 20 });
	});
	it("leave a line chart its own start", () => {
		expect(chartNumbers(make("line", [[80, 96]])).value.min).toBeGreaterThan(0);
	});
	it("draw one value, zeros only, and no value at all", () => {
		for (const chart of ["bar", "area"])
			for (const values of [[[7]], [[-7]], [[0, 0]], [[null, null]], [[1e-300, 9e-301]], [[1e300, 9e299]]]) {
				const el = make(chart, values);
				expect(chartNumbers(el).value.ticks, JSON.stringify(values)).toContain(0);
				expect(JSON.stringify(chartNodes(el, theme))).not.toMatch(/NaN|null|Infinity/);
			}
	});
	it("have the same axis in the export, which crosses at zero with the names at the low end", async () => {
		const els = Array.from({ length: 80 }, () =>
			make(pick(["bar", "area", "line", "scatter"]), rows(), { stacked: random() < 0.5, horizontal: random() < 0.5 }),
		).map((el) => (el.chart === "scatter" ? { ...el, cats: el.cats.map((cat, i) => ({ ...cat, label: String(i + 1) })) } : el));
		(await chartFile(els)).forEach((xml, i) => {
			const el = els[i]!;
			const { value, x } = chartNumbers(el);
			const about = `${el.chart} ${JSON.stringify(el.vals)}`;
			const all = [...xml.matchAll(/<c:valAx>.*?<\/c:valAx>/g)].map((match) => exported(match[0]));
			expect(all, about).toEqual([...(x ? [x] : []), value].map(({ min, max, step }) => ({ min, max, step })));
			if (el.chart === "scatter") return;
			const names = xml.match(/<c:catAx>.*?<\/c:catAx>/)![0];
			expect(names).toContain('<c:tickLblPos val="low"/>');
			expect(names).toContain('<c:crosses val="autoZero"/>');
		});
	});
});
