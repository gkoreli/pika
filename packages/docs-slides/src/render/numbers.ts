/**
 * How a chart writes its numbers, and where its axes end. The picture and the PowerPoint export both come from here:
 * `formatNumber` gives the text of a value, and `formatCode` the format code with which Office gives the same text.
 */

export interface NumberFormat {
	/** Letters behind the number, which is divided by 1000 for each step. "%" multiplies by 100, "e" is 1.5E+06. */
	unit: "" | "k" | "M" | "B" | "%" | "e";
	/** Digits after the point, always this many. */
	decimals: 0 | 1 | 2 | 3;
	/** 12,345 instead of 12345. */
	grouping: boolean;
}

const THOUSANDS = { "": 0, k: 1, M: 2, B: 3 } as const;
type Scaled = keyof typeof THOUSANDS;
const isScaled = (unit: NumberFormat["unit"]): unit is Scaled => unit in THOUSANDS;
const DECIMALS = [0, 1, 2, 3] as const;

/**
 * |value| x 10^shift, rounded to a whole number, a half away from zero. Office counts with 15 digits, so 1.005 is a
 * half here although the binary number is a little below.
 */
function whole(value: number, shift: number): bigint {
	const [digits, exponent] = Math.abs(value).toExponential(14).split("e") as [string, string];
	const mantissa = BigInt(digits.replace(".", ""));
	const power = Number(exponent) - 14 + shift;
	if (power >= 0) return mantissa * 10n ** BigInt(power);
	if (power < -20) return 0n;
	const divisor = 10n ** BigInt(-power);
	return (mantissa * 2n + divisor) / (divisor * 2n);
}

/** Digits with a point before the last `decimals` of them. */
function pointed(digits: bigint, decimals: number, grouping: boolean): string {
	const text = digits.toString().padStart(decimals + 1, "0");
	const front = text.slice(0, text.length - decimals);
	const back = text.slice(text.length - decimals);
	return (grouping ? front.replace(/\B(?=(\d{3})+$)/g, ",") : front) + (decimals > 0 ? `.${back}` : "");
}

export function formatNumber(value: number, { unit, decimals, grouping }: NumberFormat): string {
	if (value === 0) return unit === "%" ? `${pointed(0n, decimals, false)}%` : "0";
	const sign = value < 0 ? "-" : "";
	if (isScaled(unit)) return `${sign}${pointed(whole(value, decimals - 3 * THOUSANDS[unit]), decimals, grouping)}${unit}`;
	if (unit === "%") return `${sign}${pointed(whole(value, decimals + 2), decimals, grouping)}%`;
	let exponent = Number(value.toExponential(14).split("e")[1]);
	let digits = whole(value, decimals - exponent);
	if (digits === 10n ** BigInt(decimals + 1)) {
		digits /= 10n;
		exponent += 1;
	}
	return `${sign}${pointed(digits, decimals, false)}E${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
}

/** The format code of Office: a part for numbers above zero, one for those below, and a plain 0 for zero itself. */
export function formatCode({ unit, decimals, grouping }: NumberFormat): string {
	const point = decimals > 0 ? `.${"0".repeat(decimals)}` : "";
	if (unit === "e") return `0${point}E+00;-0${point}E+00;0`;
	const digits = (grouping ? "#,##0" : "0") + point;
	if (!isScaled(unit)) return `${digits}%`;
	// A comma behind the last digit divides by 1000.
	const part = `${digits}${",".repeat(THOUSANDS[unit])}${unit && `"${unit}"`}`;
	return part === "0" || part === "#,##0" ? part : `${part};-${part};0`;
}

const shows = (value: number, format: NumberFormat): boolean => value === 0 || /[1-9]/.test(formatNumber(value, format));
/** Whether the text is off by at most this part of the value. Without `part` it must be the value itself. */
function exact(value: number, { unit, decimals }: NumberFormat, part = 1e-12): boolean {
	const back = Number(whole(value, decimals - 3 * THOUSANDS[unit as Scaled])) / 10 ** (decimals - 3 * THOUSANDS[unit as Scaled]);
	return Math.abs(back - Math.abs(value)) <= Math.abs(value) * part;
}
const largest = (values: readonly number[]): number => values.reduce((most, value) => Math.max(most, Math.abs(value)), 0);

/** The unit that suits the largest value, and then smaller ones, for the case that small values vanish in it. */
function unitsFor(most: number): Scaled[] {
	const units: Scaled[] = ["B", "M", "k", ""];
	return units.slice(most >= 1e9 ? 0 : most >= 1e6 ? 1 : most >= 1e4 ? 2 : 3);
}

/**
 * For the numbers at bars and points: exact where a few digits are enough, else about three digits of the largest one.
 * The smallest one is off by 5 % at most, in a smaller unit if it must be, and nothing becomes 0.
 */
export function labelFormat(values: readonly number[]): NumberFormat {
	const most = largest(values);
	const formats = (unit: Scaled): NumberFormat[] => DECIMALS.map((decimals) => ({ unit, decimals, grouping: true }));
	if (most < 1e15)
		for (const unit of unitsFor(most)) {
			const scaled = most / 1000 ** THOUSANDS[unit];
			if (scaled >= 1e9) break;
			const enough = scaled >= 1000 ? 0 : scaled >= 10 ? 1 : 2;
			const front = Math.max(1, Math.floor(Math.log10(Math.max(1, scaled))) + 1);
			const format = formats(unit).find(
				(entry) =>
					(unit === "" || front + entry.decimals <= 6) &&
					values.every((value) => exact(value, entry, entry.decimals >= enough ? 0.05 : undefined)),
			);
			if (format) return format;
		}
	const plain = formats("")[3]!;
	return most < 1e9 && values.every((value) => shows(value, plain)) ? plain : { unit: "e", decimals: 1, grouping: false };
}

/** For the numbers of an axis, which are all exact. */
function axisFormat(axis: Pick<Axis, "ticks" | "step">, years: boolean): NumberFormat {
	const most = largest(axis.ticks);
	const values = [...axis.ticks, axis.step];
	const grouping = !(years && most < 10_000 && Number.isInteger(axis.step));
	if (most < 1e15)
		for (const unit of unitsFor(most)) {
			if (most / 1000 ** THOUSANDS[unit] >= 1e9) break;
			for (const decimals of DECIMALS)
				if (values.every((value) => exact(value, { unit, decimals, grouping }))) return { unit, decimals, grouping };
		}
	const digits = (value: number): number =>
		value
			.toPrecision(12)
			.replace(/e.*|[.-]/g, "")
			.replace(/^0+|0+$/g, "").length;
	return { unit: "e", decimals: Math.min(3, Math.max(1, ...axis.ticks.map(digits)) - 1) as NumberFormat["decimals"], grouping: false };
}

/** For the slices of a pie: whole per cents, unless a slice would then show as 0%. */
export function shareFormat(shares: readonly number[]): NumberFormat {
	const formats = DECIMALS.map((decimals): NumberFormat => ({ unit: "%", decimals, grouping: false }));
	return formats.find((format) => shares.every((share) => shows(share, format))) ?? formats[3]!;
}

export interface Axis {
	min: number;
	max: number;
	step: number;
	/** From `min` to `max`. */
	ticks: number[];
	format: NumberFormat;
}

/** Without errors in the last digits, such as 0.30000000000000004. */
const clean = (value: number): number => Number(value.toPrecision(12));

/**
 * Where Office ends an axis on its own, for a given step. The export states the ends that the picture has; they follow the
 * rule of Office so that a chart looks as usual there.
 *
 * Microsoft, "XL2000: How Chart Axis Limits Are Determined" (KB 214075): the first step beyond the largest value and
 * 5 % of the distance between the smallest and the largest. The other end is zero, unless the values are all within
 * their last sixth: then it is the step below the smallest value less half the distance. Two things are not in there,
 * and were seen in Excel 2010 (J. Peltier, "How Excel Calculates Automatic Chart Axis Limits") and in PowerPoint 16 for
 * Mac: a step that is just reached is not enough, and a scatter chart leaves 5 % below too, not half.
 *
 * With `zero` the exception for the last sixth is left out, other than in Office: the length of a bar shows its value only
 * if it starts at zero.
 */
export function officeEnds(
	low: number,
	high: number,
	step: number,
	{ scatter = false, zero = false }: AxisOptions = {},
): { min: number; max: number } {
	if (high <= 0 && low < 0) {
		const { min, max } = officeEnds(-high, -low, step, { scatter, zero });
		return { min: 0 - max, max: 0 - min };
	}
	const beyond = (value: number): number => clean((Math.floor(clean(value / step)) + 1) * step);
	const room = (high - low) / 20;
	if (low < 0) return { min: 0 - beyond(room - low), max: beyond(high + room) };
	const near = !zero && high > low && low >= clean((high * 5) / 6);
	return { min: near ? clean(Math.floor(clean((low - (scatter ? room : room * 10)) / step)) * step) : 0, max: beyond(high + room) };
}

export interface AxisOptions {
	/** The rule for the lower end differs in a scatter chart. */
	scatter?: boolean;
	/** Leaves 2026 without a comma. */
	years?: boolean;
	/** Zero is on the axis, for bars and areas. */
	zero?: boolean;
}

/** An axis for values from `low` to `high` with round steps, about `count` of them. */
export function axisFor(
	low: number,
	high: number,
	count: number,
	{ scatter = false, years = false, zero = false }: AxisOptions = {},
): Axis {
	if (!(high > low) && high === 0) high = 1;
	const span = high > 0 && low < 0 ? high - low : Math.max(Math.abs(high), Math.abs(low));
	const near = !zero && low * high > 0 && Math.min(Math.abs(low), Math.abs(high)) >= clean((span * 5) / 6) && high > low;
	const wide = near ? high - low : span;
	let power = 10 ** Math.floor(Math.log10(wide / Math.max(1, count)));
	for (;;) {
		for (const factor of [1, 2, 2.5, 5]) {
			const step = clean(factor * power);
			const { min, max } = officeEnds(low, high, step, { scatter, zero });
			const steps = Math.round((max - min) / step);
			// The room above the largest value may take one step more.
			if (steps > Math.max(1, count) + 1) continue;
			const ticks = Array.from({ length: steps + 1 }, (_, i) => clean((Math.round(min / step) + i) * step) + 0);
			return { min, max, step, ticks, format: axisFormat({ ticks, step }, years) };
		}
		power *= 10;
	}
}
