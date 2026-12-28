import type { DateText } from "@pika/documents/table";

const formatters = new Map<string, Intl.DateTimeFormat>();
/** 9999-12-31T23:59:59.999Z */
export const LAST_MOMENT = 253_402_300_799_999;

/** Leaves out seconds and milliseconds that are zero. */
export function shortTime(text: string): DateText {
	return text.replace(/\.000$/, "").replace(/(T\d\d:\d\d):00$/, "$1");
}

/** The wall clock at a moment. An unknown zone throws a `RangeError`. */
export function wallClock(moment: number, timeZone = "UTC"): DateText {
	if (timeZone === "UTC") return shortTime(new Date(moment).toISOString().slice(0, -1));
	let formatter = formatters.get(timeZone);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-US", {
			timeZone,
			calendar: "gregory",
			numberingSystem: "latn",
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			fractionalSecondDigits: 3,
		});
		formatters.set(timeZone, formatter);
	}
	const parts = Object.fromEntries(formatter.formatToParts(moment).map(({ type, value }) => [type, value]));
	const { year = "", month, day, hour, minute, second, fractionalSecond } = parts;
	return shortTime(`${year.padStart(4, "0")}-${month}-${day}T${hour}:${minute}:${second}.${fractionalSecond}`);
}
