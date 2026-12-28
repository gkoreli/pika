import type { DateText, DateValue, TextConventions } from "@pika/documents/table";
import { accept, type ColumnTypeModule, COUNTS, type Parsed, refuse } from "../column-type.ts";
import { halfWidth } from "../strings.ts";
import { LAST_MOMENT, shortTime, wallClock } from "../zone.ts";

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const two = (n: number) => String(n).padStart(2, "0");
const daysIn = (year: number, month: number) =>
	month === 2 ? (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;

function day(year: number, month: number, date: number): string | undefined {
	if (year < 1 || month < 1 || month > 12 || date < 1 || date > daysIn(year, month)) return undefined;
	return `${String(year).padStart(4, "0")}-${two(month)}-${two(date)}`;
}
function monthNamed(name: string): number {
	const wanted = name.toLowerCase();
	return MONTHS.findIndex((month) => month === wanted || month.slice(0, 3) === wanted || (wanted === "sept" && month === "september")) + 1;
}

/** The day at the start of `text`, and what follows it. */
function readDay(text: string, order: TextConventions["dateOrder"]): { day: string; rest: string } | "ambiguous" | undefined {
	const result = (found: string | undefined, all: string) => found && { day: found, rest: text.slice(all.length) };
	const ymd = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?!\d)/.exec(text) ?? /^(\d{4})()\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/.exec(text);
	if (ymd) return result(day(Number(ymd[1]), Number(ymd[3]), Number(ymd[4])), ymd[0]) || undefined;
	const numeric = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})(?!\d)/.exec(text);
	if (numeric) {
		const [first, second, year] = [Number(numeric[1]), Number(numeric[3]), Number(numeric[4])];
		const dmy = day(year, second, first);
		const mdy = day(year, first, second);
		if (order) return result(order === "dmy" ? dmy : mdy, numeric[0]) || undefined;
		if (dmy && mdy && dmy !== mdy) return "ambiguous";
		return result(dmy ?? mdy, numeric[0]) || undefined;
	}
	const dayFirst = /^(\d{1,2})(?:st|nd|rd|th)?[ -]([a-z]+)\.?,?[ -](\d{4})(?!\d)/i.exec(text);
	if (dayFirst) return result(day(Number(dayFirst[3]), monthNamed(dayFirst[2]!), Number(dayFirst[1])), dayFirst[0]) || undefined;
	const monthFirst = /^([a-z]+)\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})(?!\d)/i.exec(text);
	if (monthFirst) return result(day(Number(monthFirst[3]), monthNamed(monthFirst[1]!), Number(monthFirst[2])), monthFirst[0]) || undefined;
	return undefined;
}

const TIME = /^(?:T|,?\s+)(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:\s*([ap])\.?m\.?)?\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})?$/i;

function parsePoint(input: string, conventions: TextConventions): Parsed<DateText> {
	const invalid = refuse("invalid", `${JSON.stringify(input)} is not a date; write it as 2026-03-04 or 2026-03-04 14:30`);
	const text = input.trim();
	const found = readDay(text, conventions.dateOrder);
	if (found === "ambiguous") return refuse("ambiguous", `Say whether the day or the month comes first in ${JSON.stringify(input)}`);
	if (!found) return invalid;
	if (found.rest === "") return accept(found.day);
	const time = TIME.exec(found.rest);
	if (!time) return invalid;
	const [, h, minute, second = "00", fraction = "", half, zone] = time;
	let hour = Number(h);
	if (half) {
		if (hour < 1 || hour > 12) return invalid;
		hour = (hour % 12) + (half.toLowerCase() === "p" ? 12 : 0);
	}
	if (hour > 23 || Number(minute) > 59 || Number(second) > 59) return invalid;
	if (/[1-9]/.test(fraction.slice(3))) return refuse("precision", "A time is kept to the millisecond");
	const wall = `${found.day}T${two(hour)}:${minute}:${second}.${fraction.slice(0, 3).padEnd(3, "0")}`;
	if (!zone) return accept(shortTime(wall));
	if (!conventions.timeZone) return refuse("time_zone", `${JSON.stringify(input)} names a time zone; say in which one to write it`);
	const [, sign, hours, minutes] = /^([+-])(\d{2}):?(\d{2})$/.exec(zone) ?? [];
	if (Number(hours ?? 0) > 23 || Number(minutes ?? 0) > 59) return invalid;
	const offset = (sign === "-" ? -1 : 1) * (Number(hours ?? 0) * 60 + Number(minutes ?? 0)) * 60_000;
	const moment = Date.parse(`${wall}Z`) - offset;
	// A day away from the first and last year, whatever the zone.
	if (moment < Date.parse("0001-01-02T00:00:00.000Z") || moment > LAST_MOMENT - 86_400_000) return invalid;
	return accept(wallClock(moment, conventions.timeZone));
}

function isDateText(value: unknown): value is DateText {
	const [, year, month, date, hour = "0", minute = "0", second = "0"] =
		(typeof value === "string" && /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d)(?::(\d\d)(?:\.\d{3})?)?)?$/.exec(value)) || [];
	return day(Number(year ?? 0), Number(month), Number(date)) !== undefined && Number(hour) < 24 && Number(minute) < 60 && Number(second) < 60;
}
function range(start: DateText, end: DateText | undefined): Parsed<DateValue> {
	if (end === undefined) return accept({ start });
	if (start.includes("T") !== end.includes("T")) return refuse("invalid", "Start and end both have a time, or none");
	return end < start ? refuse("invalid", "The end is before the start") : accept({ start, end });
}

/** The day a filter or a group compares: of the start, as written. */
export const dayOf = (value: DateValue): DateText => value.start.slice(0, 10);

/**
 * A calendar date or a wall-clock time as `DateText`; nothing is ever shifted between time zones.
 * - Read: 2026-03-04, 2026/3/4, 2026年3月4日, 4 Mar 2026, March 4, 2026, each with a time as 14:30, 14:30:15, or 2:30 pm.
 * - 03/04/2026 is refused as ambiguous unless `conventions.dateOrder` is given; 25/03/2026 can be read in one way only.
 * - A time with a zone (Z, +02:00) needs `conventions.timeZone` and becomes the wall clock there. Years need four digits.
 * - A range is start/end in ISO form, or two dates with " – ", " - ", or " to " between.
 * Sort key: string, `start`, then a space and `end`. A date comes before the times of its day.
 */
export const dateType: ColumnTypeModule<"date"> = {
	type: "date",
	editable: true,
	groupable: true,
	sortKeyKind: "string",
	operators: ["is", "is_not", "before", "after", "on_or_before", "on_or_after", "is_empty", "is_not_empty"],
	summaries: [...COUNTS, "min", "max"],
	validate(value) {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return refuse("invalid", 'A date is { "start": "2026-03-04" }');
		const { start, end } = value;
		if (!isDateText(start) || !(end === undefined || isDateText(end))) return refuse("invalid", "A date is written as 2026-03-04 or 2026-03-04T14:30");
		return range(shortTime(start), end === undefined ? undefined : shortTime(end));
	},
	parse(input, _options, conventions) {
		const text = halfWidth(input).trim();
		if (text.length > 100) return refuse("invalid", "This text is too long for a date");
		const [, first, second] =
			/^(\d{4}-\d\d-\d\d[^/]*)\/(\d{4}-\d\d-\d\d[^/]*)$/.exec(text) ?? /^(.+?)\s+(?:-|–|—|~|→|to)\s+(.+)$/i.exec(text) ?? [undefined, text];
		const start = parsePoint(first!, conventions);
		if (!start.ok || second === undefined) return start.ok ? range(start.value!, undefined) : start;
		const end = parsePoint(second, conventions);
		return end.ok ? range(start.value!, end.value!) : end;
	},
	format: ({ start, end }) => [start, ...(end ? [end] : [])].map((point) => point.replace("T", " ")).join(" – "),
	toText: ({ start, end }) => (end ? `${start}/${end}` : start),
	sortKey: (value) => value && (value.end ? `${value.start} ${value.end}` : value.start),
};
