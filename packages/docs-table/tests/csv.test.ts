/** Reading CSV text: the parser, what it finds out by itself, and the preview of a file that is cut. */
import type { DocumentError } from "@pika/documents";
import type { CsvFormat, SelectOption } from "@pika/documents/table";
import { describe, expect, it } from "vitest";
import { CSV_PREVIEW_BYTES, CsvDecoder, CsvParser, cellToText, parseCell, previewCsv, readCsv } from "../src/index.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const rows = (text: string, format: Partial<CsvFormat> = {}) => readCsv(text, { delimiter: ",", header: false, ...format }).rows;
const types = (text: string, format?: Partial<CsvFormat>) => readCsv(text, { delimiter: ",", ...format }).columns.map(({ suggested, ambiguous }) => (ambiguous ? `${suggested.type}?${ambiguous}` : suggested.type));
/** One column with these cells below a name. */
const typeOf = (...cells: string[]) => types(`Name of it\n${cells.map((cell) => `"${cell.replaceAll('"', '""')}"`).join("\n")}\n`)[0];
const codeOf = (run: () => unknown) => {
	try {
		run();
	} catch (error) {
		return (error as DocumentError).code ?? String(error);
	}
	return "no error";
};
const SEED = Number(process.env.PIKA_TEST_SEED ?? Date.now() % 1e9);
function randomFrom(seed: number): (n: number) => number {
	let state = seed || 1;
	return (n) => (state = (state * 48271) % 2147483647) % n;
}

describe("the parser", () => {
	it("reads quotes, line breaks in cells, and every kind of line end", () => {
		expect(rows('a,"b ""c"", d","e\r\nf"\r\n1,2,3\n4,5,6\r7,8,9')).toEqual([["a", 'b "c", d', "e\r\nf"], ["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"]]);
		expect(rows("a,b\n")).toEqual(rows("a,b"));
		expect(rows("a,\n,b\n,")).toEqual([["a", ""], ["", "b"], ["", ""]]);
	});
	it("takes the byte order mark away, but only at the start", () => {
		expect(rows('\uFEFF"a",b\n\uFEFFc,d')).toEqual([["a", "b"], ["\uFEFFc", "d"]]);
	});
	it("fills short rows, and leaves out lines without anything", () => {
		expect(rows("a,b,c\n\n1\r\n\r\n1,2,3,4\n\n")).toEqual([["a", "b", "c", ""], ["1", "", "", ""], ["1", "2", "3", "4"]]);
		expect(rows('a\n""\n\nb')).toEqual([["a"], [""], ["b"]]);
		expect(rows("")).toEqual([]);
	});
	it("takes misplaced quotes as they are, and refuses one that is never closed", () => {
		expect(rows('a "b" c,"d"e, "f"')).toEqual([['a "b" c', "de", ' "f"']]);
		expect(() => rows('a,b\n"c,d\ne,f\n')).toThrow(/Row 2 .* never closed/);
		expect(codeOf(() => new CsvParser(",", () => {}).push(`"${"x".repeat(5_000_000)}`))).toBe("too_large");
	});
	it("counts the lines a spreadsheet shows", () => {
		const lines: number[] = [];
		const parser = new CsvParser(",", (_cells, line) => void lines.push(line));
		parser.push('a\n\n"b\nc"\r\n\r\nd');
		parser.end();
		expect(lines).toEqual([1, 3, 5]);
	});
	it(`gives the same rows for every way to cut the text (seed ${SEED})`, () => {
		const pick = randomFrom(SEED);
		const parts = ["a", "é", "😀", '"', '""', ",", ",", "\n", "\r", "\r\n", " ", "\uFEFF", "text"];
		for (let round = 0; round < 3_000; round++) {
			const text = Array.from({ length: pick(30) }, () => parts[pick(parts.length)]).join("");
			const read = (pieces: string[]) => {
				const found: unknown[] = [];
				const parser = new CsvParser(",", (cells, line) => void found.push([line, ...cells]));
				for (const piece of pieces) parser.push(piece);
				return [found, parser.end({ cut: true })] as const;
			};
			const whole = read([text]);
			expect(read([...text].flatMap((c) => c.split(""))), JSON.stringify(text)).toEqual(whole);
			const at = pick(text.length + 1);
			expect(read([text.slice(0, at), "", text.slice(at)]), JSON.stringify(text)).toEqual(whole);
		}
	});
	it(`reads back what was quoted (seed ${SEED})`, () => {
		const pick = randomFrom(SEED);
		const parts = ["a", "ß", '"', ",", ";", "\n", "\r", "\t", " ", "1"];
		for (let round = 0; round < 1_000; round++) {
			const width = 1 + pick(4);
			const cells = Array.from({ length: 1 + pick(5) }, () => Array.from({ length: width }, () => Array.from({ length: pick(6) }, () => parts[pick(parts.length)]).join("")));
			const delimiter = [",", ";", "\t", "|"][pick(4)]!;
			const text = cells.map((row) => row.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(delimiter)).join(["\n", "\r\n", "\r"][pick(3)]);
			expect(readCsv(text, { delimiter, header: false }).rows).toEqual(cells);
		}
	});
});

describe("the format", () => {
	it("finds the delimiter", () => {
		const found = (text: string) => readCsv(text).format.delimiter;
		expect(["a,b\n1,2", "a;b\n1;2", "a\tb\n1\t2", "a|b\n1|2"].map(found)).toEqual([",", ";", "\t", "|"]);
		expect(found("Name;Price;Note\nA;1,50;x, y\nB;2,50;z\n")).toBe(";");
		expect(found('Name,Note\nA,"x; y"\nB,"z; w"\n')).toBe(",");
		expect(found("Name\nAnna\nBerta")).toBe(",");
	});
	it("finds out whether there is a header", () => {
		const header = (text: string) => readCsv(text, { delimiter: "," }).format.header;
		expect(header("Name,Count\nAnna,3\nBerta,4")).toBe(true);
		expect(header("City,2023,2024\nBern,3,k\nKiel,4,m")).toBe(false);
		expect(header("City,Date,2024\nBern,2024-01-02,3")).toBe(true);
		expect(header("Anna,3\nBerta,4")).toBe(false);
		expect(header("Name,City\nAnna,Bern\nBerta,Kiel")).toBe(true);
		expect(header("Anna,Bern\nBerta,Bern")).toBe(false);
		expect(header("Name,Age")).toBe(true);
		expect(header("")).toBe(false);
	});
	it("names columns, also those without a name", () => {
		expect(readCsv("  First   name ,,c\na,b,c,d", { header: true }).columns.map((column) => column.name)).toEqual(["First name", "Column 2", "c", "Column 4"]);
	});
	it("obeys the wishes, and refuses senseless ones", () => {
		expect(readCsv("a,b;c", { delimiter: ";", header: false })).toMatchObject({ format: { delimiter: ";", header: false }, rows: [["a,b", "c"]] });
		for (const delimiter of ["", '"', "\n", ",,"]) expect(codeOf(() => readCsv("a", { delimiter }))).toBe("invalid_request");
		expect(codeOf(() => readCsv("a", { conventions: { decimal: "x" as "." } }))).toBe("invalid_request");
		expect(codeOf(() => readCsv("a", { conventions: null as never }))).toBe("invalid_request");
	});
});

describe("the types", () => {
	it("suggests what every cell is", () => {
		expect(typeOf("1", "2.5", "-3", "", "1000")).toBe("number");
		expect(typeOf("2026-03-04", "4 Mar 2026")).toBe("date");
		expect(typeOf("yes", "no", "")).toBe("checkbox");
		expect(typeOf("https://a.example", "[A](https://a.example/x)")).toBe("link");
		expect(typeOf("1", "2", "three")).toBe("text");
		expect(typeOf("", "")).toBe("text");
	});
	it("keeps as text what would lose something", () => {
		for (const cells of [
			["00123", "4567"], ["0171 2345678"], ["+491712345678"], ["+4417012"], ["612 345 678"], ["4111111111111111"], ["12345678901234567890"], ["1234567890"], ["12e4", "13e5"],
			["12%", "12"], ["a@b.example"], ["file.txt"], ["2026-03-04T10:00:00Z"], ["(1,234)"],
		]) expect([cells, typeOf(...cells)]).toEqual([cells, "text"]);
		expect(typeOf("0", "1", "1")).toBe("number");
		expect(typeOf("0.5", "-0.25")).toBe("number");
	});
	it("finds percentages, times, and ends", () => {
		const options = (text: string) => readCsv(text, { delimiter: ",", header: true }).columns[0]!.suggested.options;
		expect(options("a\n12%\n3.5 %")).toEqual({ format: "percent" });
		expect(options("a\n2026-01-02 10:30\n2026-01-03")).toEqual({ time: true });
		expect(options("a\n2026-01-02/2026-01-03")).toEqual({ end: true });
	});
	it("is certain of an order or a decimal sign only when some column leaves no other", () => {
		const found = (text: string) => {
			const { format, columns } = readCsv(text, { delimiter: ";", header: false });
			return [format.conventions, ...columns.map(({ suggested, ambiguous }) => (ambiguous ? `${suggested.type}?${ambiguous}` : suggested.type))];
		};
		expect(found("03/04/2026\n05/06/2026")).toEqual([{}, "date?dateOrder"]);
		expect(found("03/04/2026\n25/06/2026")).toEqual([{ dateOrder: "dmy" }, "date"]);
		expect(found("03/04/2026\n05/26/2026")).toEqual([{ dateOrder: "mdy" }, "date"]);
		expect(found("03/04/2026;25/06/2026")).toEqual([{ dateOrder: "dmy" }, "date", "date"]);
		expect(found("03/26/2026;25/06/2026;03/04/2026")).toEqual([{}, "date", "date", "date?dateOrder"]);
		expect(found("25/06/2026\n06/25/2026")).toEqual([{}, "date"]);
		expect(found("03/03/2026")).toEqual([{}, "date"]);
		expect(found("1,234\n5,678")).toEqual([{}, "number?decimal"]);
		expect(found("1.234\n5.678")).toEqual([{}, "number?decimal"]);
		expect(found("1.234\n0.678")).toEqual([{ decimal: "." }, "number"]);
		expect(found("1,234\n5,6")).toEqual([{ decimal: "," }, "number"]);
		expect(found("1.234,5;1.234")).toEqual([{ decimal: "," }, "number", "number"]);
		expect(found("12;13")).toEqual([{}, "number", "number"]);
		expect(readCsv("1,234\n5,678", { delimiter: ";", header: false, conventions: { decimal: "," } }).columns[0]!.ambiguous).toBeUndefined();
	});
	it("makes options of texts that come again, and only of exactly these texts", () => {
		const column = (cells: string[]) => readCsv(`State\n${cells.map((cell) => `"${cell}"`).join("\n")}`, { header: true, delimiter: "," }).columns[0]!.suggested;
		const names = (cells: string[]) => ((column(cells).options as { options?: SelectOption[] }).options ?? []).map((option) => option.name);
		const open = ["Open", "Done", "Open", "Done", "Open"];
		expect([column(open).type, names(open)]).toEqual(["select", ["Open", "Done"]]);
		expect(column(["Open", "open", "Open", "open"]).type).toBe("text");
		expect(column(["Anna", "Berta", "Clara", "Dora"]).type).toBe("text");
		expect(column(["030-1", "030-1", "030-1", "030-1"]).type).toBe("text");
		const tags = ["red, blue", "red", "blue", "blue, red"];
		expect([column(tags).type, names(tags)]).toEqual(["multi_select", ["red", "blue"]]);
	});
	it(`agrees with the column types: whatever is suggested reads every cell (seed ${SEED})`, () => {
		const pick = randomFrom(SEED);
		const kinds = [
			["1", "2.5", "1,234", "1.234,5", "12%", "0", "007", "1e5", "-3"], ["03/04/2026", "13/04/2026", "04/13/2026", "2026-01-02", "1.2.2026 10:30"],
			["yes", "no", "1", "x"], ["Open", "Done", "open", "Open, Done", '"A, B", C'], ["https://a.example", "a.example", "mailto:a@b.example"],
		];
		for (let round = 0; round < 3_000; round++) {
			const kind = kinds[pick(kinds.length)]!;
			const size = 1 + pick(kind.length);
			const cells = Array.from({ length: 1 + pick(8) }, () => (pick(8) === 0 ? "" : kind[pick(size)]!));
			const { columns, format, rows: read } = readCsv(cells.map((cell) => `"${cell.replaceAll('"', '""')}"`).join("\n"), { delimiter: ",", header: false });
			const { suggested, ambiguous } = columns[0]!;
			const readings = ambiguous === "dateOrder" ? (["dmy", "mdy"] as const).map((dateOrder) => ({ dateOrder })) : ambiguous === "decimal" ? ([".", ","] as const).map((decimal) => ({ decimal })) : [{}];
			for (const reading of readings) {
				for (const [cell] of read) {
					const result = parseCell(suggested, cell!, { ...format.conventions, ...reading });
					expect(result.ok, `${JSON.stringify(cells)} as ${suggested.type}`).toBe(true);
					if (result.ok && (suggested.type === "select" || suggested.type === "multi_select")) expect(cellToText(suggested, result.value)).toBe(cell);
				}
			}
		}
	});
});

describe("the limits", () => {
	const failure = (run: () => unknown) => {
		try {
			run();
		} catch (error) {
			return { code: (error as DocumentError).code, ...(error as DocumentError).details };
		}
		return "no error";
	};
	const timed = (run: () => unknown) => {
		const started = performance.now();
		run();
		return performance.now() - started;
	};
	/** Padded, 100,000 x 100,000 cells: ten thousand million. */
	const wide = `${",".repeat(99_999)}\n`;
	const short = "1\n".repeat(100_000);
	it("stops at one long row among many short ones, wherever it is, before it fills them", () => {
		for (const text of [wide + short, short + wide]) {
			expect(text.length).toBeLessThan(400_000);
			for (const format of [{}, { delimiter: ",", header: true }]) {
				expect(timed(() => expect(failure(() => readCsv(text, format))).toEqual({ code: "too_large", limit: 60, kind: "columns" }))).toBeLessThan(2_000);
			}
			const limits = { maxColumns: 100_000, maxCells: 1_000_000 };
			expect(timed(() => expect(failure(() => readCsv(text, { delimiter: "," }, limits))).toEqual({ code: "too_large", limit: 1_000_000, kind: "cells" }))).toBeLessThan(2_000);
		}
	});
	it("counts rows without the header, and cells as wide as the longest row", () => {
		const read = (text: string, header: boolean | undefined, limits: object) => failure(() => readCsv(text, { delimiter: ",", ...(header !== undefined && { header }) }, limits));
		const rows = (limit: number) => ({ code: "too_large", limit, kind: "rows" });
		const cells = (limit: number) => ({ code: "too_large", limit, kind: "cells" });
		expect(read("a\n1\n2", true, { maxRows: 2 })).toBe("no error");
		expect(read("a\n1\n2", true, { maxRows: 1 })).toEqual(rows(1));
		expect(read("a\n1\n2", false, { maxRows: 2 })).toEqual(rows(2));
		// It finds out by itself whether there is a header.
		expect(read("a\n1\n2", undefined, { maxRows: 2 })).toBe("no error");
		expect(read("1\n2\n3", undefined, { maxRows: 2 })).toEqual(rows(2));
		expect(read("a,b,c\n1\n2", true, { maxCells: 6 })).toBe("no error");
		expect(read("a,b,c\n1\n2", true, { maxCells: 5 })).toEqual(cells(5));
		expect(read("a\n1\n1,2,3", true, { maxCells: 5 })).toEqual(cells(5));
		expect(read("1\n2\n3", undefined, { maxCells: 2 })).toEqual(cells(2));
		expect(read("a,b", true, { maxColumns: 2 })).toBe("no error");
		expect(read("a,b,", true, { maxColumns: 2 })).toEqual({ code: "too_large", limit: 2, kind: "columns" });
		expect(read("1\n".repeat(100_001), false, {})).toEqual(rows(100_000));
	});
	it("holds for a preview too, which fills only the rows it shows", () => {
		expect(failure(() => previewCsv(bytes(wide + short)))).toEqual({ code: "too_large", limit: 1_000, kind: "columns" });
		// 1,000 columns, and 200,000 rows with one cell: padded, 200 million cells.
		const text = `${",".repeat(999)}\n${"1\n".repeat(200_000)}`;
		let preview: ReturnType<typeof previewCsv> | undefined;
		expect(timed(() => void (preview = previewCsv(bytes(text), { delimiter: "," })))).toBeLessThan(5_000);
		expect([preview!.columns.length, preview!.rows.length, preview!.rows[49]!.length]).toEqual([1_000, 50, 1_000]);
	});
	it("holds for the parser by itself, as an import uses it", () => {
		expect(failure(() => new CsvParser(",", () => {}).push(wide))).toEqual({ code: "too_large", limit: 1_000, kind: "columns" });
	});
});

describe("the preview", () => {
	it("has the first rows with the header", () => {
		const preview = previewCsv(bytes(`Name;Count\n${"abc;1\n".repeat(500)}`));
		expect(preview.format).toEqual({ delimiter: ";", header: true, conventions: {} });
		expect(preview.rows.slice(0, 2)).toEqual([["Name", "Count"], ["abc", "1"]]);
		expect(preview.rows).toHaveLength(50);
		expect(preview.columns.map((column) => column.suggested.type)).toEqual(["select", "number"]);
	});
	it("is not misled by a file that is cut anywhere", () => {
		const file = bytes(`Größe,Tag,Satz\n1.5,2026-03-04,"a\nb"\n2.5,2026-03-05,"c, ü"\n3.5,2026-03-06,d\n`);
		const first = file.indexOf(10, file.indexOf(10) + 1 + 20) + 1;
		for (let end = first; end <= file.byteLength; end++) {
			const { columns, format } = previewCsv(file.subarray(0, end));
			expect([end, format.header, columns.map((column) => column.suggested.type)]).toEqual([end, true, ["number", "date", "text"]]);
		}
	});
	// Half a million cells, each looked at for its type: some seconds, more under load.
	it("reads no more than its limit", () => {
		const { columns, rows: shown } = previewCsv(bytes(`Name\n${"1\n".repeat(CSV_PREVIEW_BYTES / 2)}x\n`));
		expect([columns[0]!.suggested.type, shown.length]).toEqual(["number", 50]);
	}, 30_000);
	it("refuses other encodings than UTF-8", () => {
		expect(() => previewCsv(new Uint8Array([0x47, 0xf6, 0xdf, 0x65, 0x0a]))).toThrow(/not UTF-8/);
		expect(() => previewCsv(new Uint8Array([0xff, 0xfe, 0x41, 0x00]))).toThrow(/not UTF-8/);
		const decoder = new CsvDecoder();
		decoder.decode(bytes("ü").subarray(0, 1));
		expect(() => decoder.decode()).toThrow(/not UTF-8/);
	});
});
