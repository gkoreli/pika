import type { CellValue, ColumnTarget, SelectOption, TextConventions } from "@pika/documents/table";
import { COLUMN_TYPES, SUMMARY_KINDS } from "@pika/documents/table";
import { describe, expect, it } from "vitest";
import {
	cellToText, type ColumnLike, columnType, compareCells, compareCodePoints, compareSortKeys, convertCell, foldText, formatCell, groupKeyOf,
	groupOf, optionKey, parseCell, sortKeyOf, validateCell,
} from "../src/index.ts";

const option = (id: string, name: string): SelectOption => ({ id, name, color: "gray" });
const options = [option("opt_todo", "To do"), option("opt_done", "Done"), option("opt_odd", 'Say "x", y; z'), option("opt_zh", "完成")];
const text = { type: "text", options: {} } as const;
const number = { type: "number", options: {} } as const;
const percent = { type: "number", options: { format: "percent" } } as const;
const select = { type: "select", options: { options } } as const;
const multi = { type: "multi_select", options: { options } } as const;
const date = { type: "date", options: {} } as const;
const checkbox = { type: "checkbox", options: {} } as const;
const link = { type: "link", options: {} } as const;
const file = { type: "file", options: {} } as const;
const createdTime = { type: "created_time", options: {} } as const;
const createdBy = { type: "created_by", options: {} } as const;
const formula = { type: "formula", options: { source: "1+1" } } as const;
const FILE = { id: "a".repeat(64), mimeType: "image/png", size: 3, name: "a, b.png" };
const AGENT = { kind: "agent", agent: { sessionId: "s1", name: "Pi" } };
const MOMENT = Date.UTC(2026, 2, 4, 23, 30, 5);

const parsed = (column: ColumnLike, input: string, conventions?: TextConventions) => {
	const result = parseCell(column, input, conventions);
	return result.ok ? result.value : result.refusal.reason;
};
const validated = (column: ColumnLike, value: CellValue) => {
	const result = validateCell(column, value);
	return result.ok ? result.value : result.refusal.reason;
};
const sorted = (column: ColumnLike, values: CellValue[], direction?: "asc" | "desc") => [...values].sort((a, b) => compareCells(column, a, b, direction));

describe("round trips", () => {
	const values: [string, ColumnLike, CellValue[]][] = [
		["text", text, ["a", " a\nb ", "007", "null", "中文😀", "=1+1", '"q"']],
		["number", number, [0, 1, -1.5, 0.1, 0.07, 1e21, 1.5e300, 5e-324, 1e-7, 123456789.125, 0.1 + 0.2, Number.MAX_SAFE_INTEGER, -Number.MAX_VALUE]],
		["percent", percent, [0, 0.12, 0.07, 0.0005, -1.234, 12, 1e-30]],
		["select", select, options.map((o) => o.id)],
		["multi select", multi, [["opt_done"], ["opt_odd", "opt_todo", "opt_zh"]]],
		["date", date, [
			{ start: "2026-03-04" }, { start: "0001-01-01" }, { start: "2026-03-04T14:30" }, { start: "2026-03-04T00:00:00.050" },
			{ start: "2026-03-04", end: "2026-03-09" }, { start: "2026-03-04T14:30:15", end: "2026-03-04T15:00" },
		]],
		["checkbox", checkbox, [true]],
		["link", link, [{ url: "https://a.org/x?y=(1)" }, { url: "mailto:a@b.org", title: "Mail [me](x) now" }, { url: "https://a.org/a%5D(b", title: "t" }]],
	];
	it.each(values)("%s: toText -> parse is exact, and canonical values stay as they are", (_name, column, list) => {
		for (const value of [null, ...list]) {
			expect(validated(column, value)).toEqual(value);
			expect(parsed(column, cellToText(column, value))).toEqual(value);
		}
	});
	it.each(values.filter(([name]) => !["link", "multi select"].includes(name)))("%s: format -> parse is exact without decimals", (_name, column, list) => {
		for (const value of [null, ...list]) expect(parsed(column, formatCell(column, value))).toEqual(value);
	});
	it("random numbers, in every format and convention", () => {
		let seed = 11;
		const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
		for (let i = 0; i < 3_000; i++) {
			const value = (random() - 0.5) * 10 ** Math.floor(random() * 40 - 20);
			for (const format of ["plain", "thousands"] as const) {
				for (const decimal of [".", ","] as const) {
					const column = { type: "number", options: { format, unit: "kg" } } as const;
					expect(parsed(column, formatCell(column, value, { decimal }), { decimal })).toBe(value);
				}
			}
			expect(parsed(number, cellToText(number, value))).toBe(value);
		}
	});
	it("a link and several options lose something in `format`, not in `toText`", () => {
		expect(formatCell(link, { url: "https://a.org", title: "A" })).toBe("A");
		expect(cellToText(link, { url: "https://a.org", title: "A" })).toBe("[A](https://a.org)");
		expect(cellToText(multi, ["opt_done", "opt_odd"])).toBe('Done, "Say ""x"", y; z"');
	});
});

describe("text", () => {
	it("keeps what was typed, with one kind of line break and whole characters", () => {
		expect(parsed(text, "a\r\nb\rc")).toBe("a\nb\nc");
		expect(parsed(text, "a\ud800")).toBe("a\ufffd");
		expect(parsed(text, "x".repeat(40_000))).toBe("too_large");
		expect(validated(text, "中".repeat(20_000))).toBe("too_large");
		expect(validated(text, 5)).toBe("invalid");
	});
	it("folds case, accents, and width, but no other marks", () => {
		expect(["É", "Ａ", "ΟΔΟΣ", "İ"].map(foldText)).toEqual(["e", "a", "οδοσ", "i"]);
		expect(foldText("한").includes(foldText("하"))).toBe(false);
		expect(foldText("が")).not.toBe(foldText("か"));
		expect(foldText("कि")).not.toBe(foldText("क"));
		for (const sample of ["ÀÉ한が", "ẞﬁ", "Ⅷ"]) expect(foldText(foldText(sample))).toBe(foldText(sample));
	});
	it("sorts without case, Chinese after Latin, and empty cells last in both directions", () => {
		expect(sorted(text, [null, "中", "b", "B", "一", "Äa", "ab"])).toEqual(["Äa", "ab", "b", "B", "一", "中", null]);
		// By pinyin: Bei, Chen, Li, Liu, Shang, Wang, Zhang. The order of Unicode would begin with 上.
		const names = ["张三", "王五", "上海", "Zoe", "李四", "刘六", "北京", "陈一", "李二"];
		expect(sorted(text, names)).toEqual(["Zoe", "北京", "陈一", "李二", "李四", "刘六", "上海", "王五", "张三"]);
		expect(sorted(text, [null, "a", "b"], "desc")).toEqual(["b", "a", null]);
		expect(compareCells(text, "a", "A")).toBe(0);
	});
	it("orders text as the bytes of UTF-8, which is SQLite's BINARY", () => {
		const bytes = (s: string) => new TextEncoder().encode(s);
		const byBytes = (a: string, b: string) => {
			const [x, y] = [bytes(a), bytes(b)];
			for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return Math.sign(x[i]! - y[i]!);
			return Math.sign(x.length - y.length);
		};
		const all = ["", "a", "ab", "中", "\ue000", "\uffee", "😀", "😀a", "😁", "\u{10ffff}", "\ud7ff", "a😀", "a\uffee"];
		for (const a of all) for (const b of all) expect(compareCodePoints(a, b)).toBe(byBytes(a, b));
	});
});

describe("number", () => {
	it.each<[string, CellValue]>([
		["1,234", 1234], ["1,234,567.5", 1234567.5], ["1 234", 1234], ["1'234", 1234], ["１２３", 123], ["−5", -5], ["+5", 5], [".5", 0.5], ["5.", 5],
		["12%", 0.12], ["7 %", 0.07], ["1e5", 100000], ["-0", 0], ["1.10", 1.1], ["0,5", "ambiguous"], ["1.234,5", "ambiguous"], ["12,34", "ambiguous"],
		["1,234,5", "invalid"], ["1,234.5.6", "invalid"], ["$5", "invalid"], ["5 kg", "invalid"], ["abc", "invalid"], ["-", "invalid"], ["--5", "invalid"],
		["NaN", "invalid"], ["Infinity", "invalid"], ["10⁵", "invalid"], ["12345678901234567890", "precision"], ["1e999", "precision"], ["0.12345678901234567891", "precision"],
	])("reads %s", (input, value) => expect(parsed(number, input)).toEqual(value));
	it("reads the other decimal sign when told", () => {
		expect(["0,5", "1.234,5", "1 234,5", "1.5"].map((input) => parsed(number, input, { decimal: "," }))).toEqual([0.5, 1234.5, 1234.5, "invalid"]);
	});
	it("takes 12 in a percent column as 12%, and the unit of the column only", () => {
		expect([parsed(percent, "12"), parsed(percent, "12%")]).toEqual([0.12, 0.12]);
		const dollars = { type: "number", options: { unit: "$", unitPosition: "before", format: "thousands", decimals: 2 } } as const;
		expect(["$1,234.50", "-$5", "$-5", "5", "€5", "-$-5"].map((input) => parsed(dollars, input))).toEqual([1234.5, -5, -5, 5, "invalid", "invalid"]);
		expect([1234.5, -0.001, 1.005, 999.999].map((value) => formatCell(dollars, value))).toEqual(["$1,234.50", "$0.00", "$1.01", "$1,000.00"]);
		expect(formatCell({ type: "number", options: { unit: "kg", decimals: 0 } }, 2.5)).toBe("3 kg");
	});
	it("shows a percentage without the noise of binary fractions", () => {
		expect(formatCell(percent, 0.07)).toBe("7%");
		expect(formatCell({ type: "number", options: { format: "percent", decimals: 1 } }, 0.12345)).toBe("12.3%");
	});
	it("sorts by size and accepts finite numbers only", () => {
		expect(sorted(number, [10, null, 9, -1])).toEqual([-1, 9, 10, null]);
		expect(sorted(number, [10, null, 9, -1], "desc")).toEqual([10, 9, -1, null]);
		expect([validated(number, Number.NaN), validated(number, "5"), Object.is(validated(number, -0), 0)]).toEqual(["invalid", "invalid", true]);
	});
});

describe("select and multi select", () => {
	it("matches names without case and extra spaces, and names what is missing", () => {
		expect(["done", " TO  DO ", "完成"].map((name) => parsed(select, name))).toEqual(["opt_done", "opt_todo", "opt_zh"]);
		expect(parsed(multi, "done; To do\nDone")).toEqual(["opt_done", "opt_todo"]);
		expect(parsed(multi, 'Say "x", y; z')).toEqual(["opt_odd"]);
		expect(parseCell(multi, "Done, New, other")).toMatchObject({ ok: false, refusal: { reason: "unknown_option", missing: ["New", "other"] } });
		expect(parsed(select, "opt_done")).toBe("unknown_option");
		expect(parsed(select, "x".repeat(300))).toBe("too_large");
		expect(optionKey(" A  b ")).toBe("a b");
	});
	it("validates ids", () => {
		expect([validated(select, "opt_none"), validated(multi, []), validated(multi, "opt_done")]).toEqual(["unknown_option", null, "invalid"]);
		expect(validated(multi, ["opt_done", "opt_done"])).toEqual(["opt_done"]);
	});
	it("sorts by the order of the options", () => {
		expect(sorted(select, ["opt_done", null, "opt_gone", "opt_todo"])).toEqual(["opt_todo", "opt_done", "opt_gone", null]);
		expect(sorted(multi, [["opt_done"], ["opt_todo", "opt_zh"], null, ["opt_todo"]])).toEqual([["opt_todo"], ["opt_todo", "opt_zh"], ["opt_done"], null]);
	});
});

describe("date", () => {
	it.each<[string, CellValue]>([
		["2026-03-04", { start: "2026-03-04" }], ["2026/3/4", { start: "2026-03-04" }], ["2026年3月4日", { start: "2026-03-04" }],
		["4 Mar 2026", { start: "2026-03-04" }], ["March 4th, 2026", { start: "2026-03-04" }], ["25/03/2026", { start: "2026-03-25" }],
		["03/25/2026", { start: "2026-03-25" }], ["03/03/2026", { start: "2026-03-03" }], ["2026-03-04 2:30 pm", { start: "2026-03-04T14:30" }],
		["2026-03-04 12:05 AM", { start: "2026-03-04T00:05" }], ["2026-03-04T14:30:00.000", { start: "2026-03-04T14:30" }],
		["2026-03-04 – 2026-03-05", { start: "2026-03-04", end: "2026-03-05" }], ["4 Mar 2026 to 5 Mar 2026", { start: "2026-03-04", end: "2026-03-05" }],
		["03/04/2026", "ambiguous"], ["03.04.2026", "ambiguous"], ["2026-03-04T14:30Z", "time_zone"], ["2026-03-04 14:30 +02:00", "time_zone"],
		["2026-02-29", "invalid"], ["31/04/2026", "invalid"], ["4 Mar 26", "invalid"], ["03/04/26", "invalid"], ["2026-03-04 25:00", "invalid"], ["2026-03-04 13:00 pm", "invalid"],
		["2026-03-05/2026-03-04", "invalid"], ["2026-03-04/2026-03-05T10:00", "invalid"], ["tomorrow", "invalid"], ["5", "invalid"], ["2026-03-04T10:00:00.1234", "precision"],
	])("reads %s", (input, value) => expect(parsed(date, input)).toEqual(value));
	it("reads an ambiguous date in the order given, and refuses one that does not fit it", () => {
		expect(parsed(date, "03/04/2026", { dateOrder: "dmy" })).toEqual({ start: "2026-04-03" });
		expect(parsed(date, "03/04/2026", { dateOrder: "mdy" })).toEqual({ start: "2026-03-04" });
		expect(parsed(date, "25/03/2026", { dateOrder: "mdy" })).toBe("invalid");
	});
	it("shifts only a time that names a zone, and never a date", () => {
		const timeZone = "Asia/Shanghai";
		expect(parsed(date, "2026-03-04", { timeZone })).toEqual({ start: "2026-03-04" });
		expect(parsed(date, "2026-03-04 14:30", { timeZone })).toEqual({ start: "2026-03-04T14:30" });
		expect(parsed(date, "2026-03-04T23:30Z", { timeZone })).toEqual({ start: "2026-03-05T07:30" });
		expect(parsed(date, "2026-07-01T12:00-04:00", { timeZone: "Europe/Zurich" })).toEqual({ start: "2026-07-01T18:00" });
	});
	it("sorts a date before the times of its day, and one without an end first", () => {
		const list: CellValue[] = [
			{ start: "2026-03-04" }, { start: "2026-03-04", end: "2026-03-05" }, { start: "2026-03-04T09:00" }, { start: "2026-03-04T14:30:15" },
			{ start: "2026-03-04T14:30:15", end: "2026-03-04T15:00" }, { start: "2026-03-04T14:30:15.250" }, { start: "2026-03-05" }, null,
		];
		expect(sorted(date, [...list].reverse())).toEqual(list);
	});
	it("validates", () => {
		const invalid: CellValue[] = ["2026-03-04", { start: "2026-3-4" }, { start: "2026-03-04T24:00" }, { start: "2026-03-04T10:00Z" }, { start: "2026-03-05", end: "2026-03-04" }, {}];
		for (const value of invalid) expect(validated(date, value)).toBe("invalid");
		expect(validated(date, { end: "2026-03-05", start: "2026-03-04T10:00:00" })).toBe("invalid");
		expect(validated(date, { start: "2026-03-04T10:00:00", extra: 1 })).toEqual({ start: "2026-03-04T10:00" });
	});
});

describe("checkbox, link, file", () => {
	it("reads yes and no, and sorts unchecked first", () => {
		expect(["TRUE", "x", "是", "no", "", "maybe"].map((input) => parsed(checkbox, input))).toEqual([true, true, true, null, null, "invalid"]);
		expect([validated(checkbox, false), validated(checkbox, 1)]).toEqual([null, "invalid"]);
		expect([sorted(checkbox, [true, null]), sorted(checkbox, [null, true], "desc")]).toEqual([[null, true], [true, null]]);
	});
	it("accepts only addresses that are safe to open", () => {
		expect(["example.com/x", "a@b.org", "HTTPS://A.org", "tel:+41 44"].map((input) => parsed(link, input))).toEqual([
			{ url: "https://example.com/x" }, { url: "mailto:a@b.org" }, { url: "https://A.org" }, "invalid",
		]);
		for (const bad of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "word", "https://", "https://a b", "[x](javascript:1)"]) expect(parsed(link, bad)).toBe("invalid");
		expect(validated(link, { url: "javascript:alert(1)" })).toBe("invalid");
	});
	it("shows files but does not read them from text", () => {
		expect([formatCell(file, [FILE]), cellToText(file, [FILE]), parsed(file, "a.png")]).toEqual(["a, b.png", '"a, b.png"', "not_text"]);
		expect([validated(file, [FILE]), validated(file, []), validated(file, [{ ...FILE, id: "x" }]), validated(file, Array(21).fill(FILE))]).toEqual([[FILE], null, "invalid", "too_large"]);
	});
});

describe("automatic and unknown types", () => {
	it("shows them and refuses edits", () => {
		for (const column of [createdTime, createdBy, formula]) {
			expect(columnType(column.type).editable).toBe(false);
			expect(parsed(column, "x")).toBe("not_editable");
		}
		expect([formatCell(createdTime, MOMENT), formatCell(createdTime, MOMENT, { timeZone: "Asia/Tokyo" })]).toEqual(["2026-03-04 23:30", "2026-03-05 08:30"]);
		expect(cellToText(createdTime, MOMENT)).toBe("2026-03-04T23:30:05.000Z");
		expect(sorted(createdBy, [AGENT, null, { kind: "owner" }])).toEqual([{ kind: "owner" }, AGENT, null]);
	});
	it("keeps the value of an unknown type", () => {
		const value = { b: 1, a: [2] };
		expect(validated(formula, value)).toEqual(value);
		expect([formatCell(formula, value), formatCell(formula, "x"), sortKeyOf(formula, value), columnType("formula").operators]).toEqual(['{"b":1,"a":[2]}', "x", null, []]);
	});
});

it("says for each type what it can do, and gives the kind of sort key it promises", () => {
	const samples: Record<string, [ColumnLike, CellValue]> = {
		text: [text, "a"], number: [number, 1], select: [select, "opt_done"], multi_select: [multi, ["opt_done"]], date: [date, { start: "2026-03-04" }],
		checkbox: [checkbox, true], link: [link, { url: "https://a.org" }], file: [file, [FILE]], created_time: [createdTime, MOMENT],
		edited_time: [{ ...createdTime, type: "edited_time" }, MOMENT], created_by: [createdBy, AGENT], edited_by: [{ ...createdBy, type: "edited_by" }, AGENT],
	};
	for (const type of COLUMN_TYPES) {
		const [column, value] = samples[type]!;
		const module = columnType(type);
		expect(module.type).toBe(type);
		expect(typeof sortKeyOf(column, value)).toBe(module.sortKeyKind);
		expect(module.operators.length).toBeGreaterThan(0);
		expect(module.summaries.every((kind) => SUMMARY_KINDS.includes(kind))).toBe(true);
		expect(groupKeyOf(column, value) !== undefined).toBe(module.groupable);
	}
	expect([compareSortKeys(null, 1, "desc"), compareSortKeys(null, null), compareSortKeys(2, 1, "desc")]).toEqual([1, 0, -1]);
});

it("groups by day, option, and folded text, with a group for empty cells", () => {
	expect(groupOf(date, { start: "2026-03-04T10:00", end: "2026-03-05T10:00" })).toEqual({ key: "=2026-03-04", value: { start: "2026-03-04" } });
	expect(groupKeyOf(createdTime, MOMENT, "Asia/Tokyo")).toBe("=2026-03-05");
	expect(groupKeyOf(text, "ÀB")).toBe(groupKeyOf(text, "ab"));
	expect([groupKeyOf(select, "opt_done"), groupKeyOf(select, null), groupKeyOf(checkbox, null), groupKeyOf(createdBy, AGENT)]).toEqual(["=opt_done", "", "", "=agent:s1"]);
});

describe("conversion", () => {
	const LOST = "lost";
	const targets = [text, number, select, multi, date, checkbox, link, file] as unknown as ColumnTarget[];
	const chosen = [option("opt_1", "1"), option("opt_d", "2026-03-04"), option("opt_t", "true"), option("opt_done", "Done"), option("opt_todo", "To do"), option("opt_pi", "Pi")];
	const withOptions = targets.map((to) => (to.type === "select" || to.type === "multi_select" ? { ...to, options: { options: chosen } } : to));
	// Columns: text, number, select, multi select, date, checkbox, link, file. An array [value] is a part: the cell counts as lost.
	const table: [string, ColumnLike, CellValue, unknown[]][] = [
		["text", text, "1", ["1", 1, "opt_1", ["opt_1"], LOST, true, LOST, LOST]],
		["text", text, "2026-03-04", ["2026-03-04", LOST, "opt_d", ["opt_d"], { start: "2026-03-04" }, LOST, LOST, LOST]],
		["text", text, "Done, To do", ["Done, To do", LOST, LOST, ["opt_done", "opt_todo"], LOST, LOST, LOST, LOST]],
		["number", number, 1, ["1", 1, "opt_1", ["opt_1"], LOST, true, LOST, LOST]],
		["percent", percent, 0.5, ["50%", 0.5, LOST, LOST, LOST, LOST, LOST, LOST]],
		["select", select, "opt_done", ["Done", LOST, "opt_done", ["opt_done"], LOST, LOST, LOST, LOST]],
		["multi select", multi, ["opt_done", "opt_todo"], ["Done, To do", LOST, { part: "opt_done" }, ["opt_done", "opt_todo"], LOST, LOST, LOST, LOST]],
		["date", date, { start: "2026-03-04" }, ["2026-03-04", LOST, "opt_d", ["opt_d"], { start: "2026-03-04" }, LOST, LOST, LOST]],
		["checkbox", checkbox, true, ["true", 1, "opt_t", ["opt_t"], LOST, true, LOST, LOST]],
		["link", link, { url: "https://a.org" }, ["https://a.org", LOST, LOST, LOST, LOST, LOST, { url: "https://a.org" }, LOST]],
		["file", file, [FILE], [{ part: "a, b.png" }, LOST, LOST, LOST, LOST, LOST, LOST, [FILE]]],
		["created time", createdTime, MOMENT, ["2026-03-04T23:30:05.000Z", LOST, LOST, LOST, { start: "2026-03-04T23:30:05" }, LOST, LOST, LOST]],
		["created by", createdBy, AGENT, ["Pi", LOST, "opt_pi", ["opt_pi"], LOST, LOST, LOST, LOST]],
		["unknown", formula, { a: 1 }, ['{"a":1}', LOST, LOST, LOST, LOST, LOST, LOST, LOST]],
	];
	it.each(table)("from %s", (_name, from, value, expected) => {
		const results = withOptions.map((to) => {
			const { value: next, lost } = convertCell(from, value, to);
			if (!lost) return next;
			return next === null ? LOST : { part: next };
		});
		expect(results).toEqual(expected);
		for (const to of withOptions) expect(convertCell(from, null, to)).toEqual({ value: null });
	});
	it("names the options a conversion needs", () => {
		const empty: ColumnTarget = { type: "multi_select", options: { options: [] } };
		expect(convertCell(text, "a, b", empty)).toMatchObject({ value: null, lost: { reason: "unknown_option", missing: ["a", "b"] } });
		expect(convertCell(text, "a, b", { type: "select", options: { options: [] } })).toMatchObject({ lost: { missing: ["a, b"] } });
	});
	it("uses the time zone for a moment and the order of days for a text", () => {
		expect(convertCell(createdTime, MOMENT, date, { timeZone: "Asia/Tokyo" })).toEqual({ value: { start: "2026-03-05T08:30:05" } });
		expect(convertCell(text, "03/04/2026", date)).toMatchObject({ value: null, lost: { reason: "ambiguous" } });
		expect(convertCell(text, "03/04/2026", date, { dateOrder: "dmy" })).toEqual({ value: { start: "2026-04-03" } });
	});
	it("does not read a number with the conventions of a text", () => {
		expect(convertCell({ type: "select", options: { options: [option("opt_n", "1.5")] } }, "opt_n", number)).toEqual({ value: 1.5 });
		expect(convertCell(number, 1.5, text, { decimal: "," })).toEqual({ value: "1.5" });
	});
});
