import type { NumberOptions } from "@pika/documents/table";
import { accept, type ColumnTypeModule, COUNTS, type Parsed, refuse } from "../column-type.ts";
import { halfWidth } from "../strings.ts";

/** `digits` × 10^`exponent`, without leading or trailing zeros. Percentages and rounding are done here, where 0.07 × 100 is 7. */
interface Decimal {
	negative: boolean;
	digits: string;
	exponent: number;
}
const ZERO: Decimal = { negative: false, digits: "0", exponent: 0 };

function normalized({ negative, digits, exponent }: Decimal): Decimal {
	const short = digits.replace(/^0+/, "");
	const kept = short.replace(/0+$/, "");
	return kept === "" ? ZERO : { negative, digits: kept, exponent: exponent + short.length - kept.length };
}
function decimalOf(value: number): Decimal {
	const [, sign, first, rest = "", exponent] = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(value.toExponential())!;
	return normalized({ negative: sign === "-", digits: first! + rest, exponent: Number(exponent) - rest.length });
}
const numberOf = ({ negative, digits, exponent }: Decimal) => Number(`${negative ? "-" : ""}${digits}e${exponent}`);
const shifted = (decimal: Decimal, places: number): Decimal => ({ ...decimal, exponent: decimal.digits === "0" ? 0 : decimal.exponent + places });

/** Half away from zero, on the decimal digits a person sees. */
function rounded(decimal: Decimal, decimals: number): Decimal {
	const keep = decimal.digits.length + decimal.exponent + decimals;
	if (keep >= decimal.digits.length) return decimal;
	if (keep < 0) return ZERO;
	const up = decimal.digits.charAt(keep) >= "5" ? 1n : 0n;
	return normalized({ ...decimal, digits: String(BigInt(decimal.digits.slice(0, keep) || "0") + up), exponent: -decimals });
}
/** The absolute value. Very large and very small ones are written as 1.5e300. */
function render({ digits, exponent }: Decimal, style: { decimals?: number; point: string; separator: string }): string {
	const point = digits.length + exponent;
	if (point > 21 || point < -20) return `${digits[0]}${digits.length > 1 ? style.point + digits.slice(1) : ""}e${point - 1}`;
	const whole = point > 0 ? digits.slice(0, point).padEnd(point, "0") : "0";
	const fraction = (point > 0 ? digits.slice(point) : "0".repeat(-point) + digits).padEnd(style.decimals ?? 0, "0");
	const shown = digits === "0" ? "0".repeat(style.decimals ?? 0) : fraction;
	return whole.replace(/\B(?=(\d{3})+$)/g, style.separator) + (shown && style.point + shown);
}

const GROUPED = { ".": /^(\d{1,3}(?:([,'’ ])\d{3})(?:\2\d{3})*)(?:\.(\d*))?$/, ",": /^(\d{1,3}(?:([.'’ ])\d{3})(?:\2\d{3})*)(?:,(\d*))?$/ };
const PLAIN = { ".": /^(\d*)()(?:\.(\d*))?(?:e([+-]?\d{1,3}))?$/i, ",": /^(\d*)()(?:,(\d*))?(?:e([+-]?\d{1,3}))?$/i };
function readDigits(text: string, point: "." | ","): Omit<Decimal, "negative"> | undefined {
	const [, whole = "", , fraction = "", exponent = "0"] = PLAIN[point].exec(text) ?? GROUPED[point].exec(text) ?? [];
	const digits = whole.replace(/\D/g, "") + fraction;
	return digits === "" ? undefined : { digits, exponent: Number(exponent) - fraction.length };
}

function withoutUnit(text: string, unit: string): string {
	// A unit such as "5" could be a part of the number.
	if (unit === "") return text;
	if (/^[^\d.,+-]/.test(unit) && text.endsWith(unit)) return text.slice(0, -unit.length).trim();
	if (/[^\d.,+-]$/.test(unit) && text.startsWith(unit)) return text.slice(unit.length).trim();
	return text;
}

function parseNumber(input: string, options: NumberOptions, decimal: "." | "," | undefined): Parsed<number> {
	const sign = /^[+\-−]\s*/;
	const text = halfWidth(input).trim();
	let rest = withoutUnit(text.replace(sign, ""), halfWidth(options.unit ?? "").trim());
	const signs = [sign.exec(text), sign.exec(rest)].filter((found) => found !== null);
	if (signs.length > 1) return refuse("invalid", `${JSON.stringify(input)} is not a number`);
	rest = rest.replace(sign, "");
	const percent = rest.endsWith("%");
	if (percent) rest = rest.slice(0, -1).trim();
	const read = readDigits(rest, decimal ?? ".");
	if (!read) {
		if (decimal === undefined && readDigits(rest, ",")) return refuse("ambiguous", `Say whether the comma in ${JSON.stringify(input)} is the decimal sign`);
		return refuse("invalid", `${JSON.stringify(input)} is not a number`);
	}
	const negative = signs.length === 1 && !signs[0]![0].startsWith("+");
	const exact = shifted(normalized({ ...read, negative }), percent || options.format === "percent" ? -2 : 0);
	const value = numberOf(exact);
	const stored = Number.isFinite(value) ? decimalOf(value) : undefined;
	if (stored?.digits !== exact.digits || stored.exponent !== exact.exponent) {
		return refuse("precision", `${JSON.stringify(input)} has more digits than a number can keep; use a text column`);
	}
	return accept(value);
}

function unitText(number: string, { unit = "", unitPosition = "after" }: NumberOptions): string {
	if (unit.trim() === "") return number;
	const name = unit.trim();
	if (unitPosition === "before") return `${name}${/\p{L}$/u.test(name) ? " " : ""}${number}`;
	return `${number}${/^[%‰°′″]/.test(name) ? "" : " "}${name}`;
}

/**
 * A finite double. Text is read exactly or refused:
 * - "." is the decimal sign unless `conventions.decimal` says ",". The other one, a space, or an apostrophe may separate thousands, but
 *   only in groups of three: 1,234 is 1234, while 1,5 is refused as ambiguous.
 * - 12% is 0.12 in every column. In a percent column 12 is 12% as well.
 * - The unit of the column may be there; another one is refused.
 * Sort key: the number.
 */
export const numberType: ColumnTypeModule<"number"> = {
	type: "number",
	editable: true,
	groupable: true,
	sortKeyKind: "number",
	operators: ["eq", "ne", "lt", "lte", "gt", "gte", "is_empty", "is_not_empty"],
	summaries: [...COUNTS, "sum", "average", "min", "max"],
	validate(value) {
		if (typeof value !== "number" || !Number.isFinite(value)) return refuse("invalid", "A number is a finite JSON number");
		// No negative zero.
		return accept(value === 0 ? 0 : value);
	},
	parse: (text, options, conventions) => parseNumber(text, options, conventions.decimal),
	format(value, options, { decimal: point = "." }) {
		const percent = options.format === "percent";
		const exact = shifted(decimalOf(value), percent ? 2 : 0);
		const shown = options.decimals === undefined ? exact : rounded(exact, options.decimals);
		const separator = options.format === "thousands" ? (point === "." ? "," : ".") : "";
		const digits = render(shown, { point, separator, ...(options.decimals !== undefined && { decimals: options.decimals }) });
		return (shown.negative ? "-" : "") + unitText(digits + (percent ? "%" : ""), options);
	},
	toText(value, { format }) {
		const exact = shifted(decimalOf(value), format === "percent" ? 2 : 0);
		return `${exact.negative ? "-" : ""}${render(exact, { point: ".", separator: "" })}${format === "percent" ? "%" : ""}`;
	},
	sortKey: (value) => value,
};
