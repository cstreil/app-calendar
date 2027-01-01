import { dateFromZonedFields, normalizeTimeZone, zonedDateFields } from "@mailflare/plugin-sdk/host/lib/time/utils";
import type { IcalWeekday, JscalendarNDay, JscalendarRecurrenceRule } from "./jscalendar-types";

/** Same cap as the shared RRULE parser: a longer rule is refused instead of searched. */
export const MAX_RRULE_LENGTH = 1000;
const MAX_PARTS = 32;
const MAX_LIST = 366;
const MAX_ORDINAL = 366;

const RRULE_DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const JS_DAYS: IcalWeekday[] = ["su", "mo", "tu", "we", "th", "fr", "sa"];
const JS_DAY_INDEX: Record<string, number> = Object.fromEntries(JS_DAYS.map((day, index) => [day, index]));
const FREQ_TO_ICAL: Record<string, string> = {
	secondly: "SECONDLY", minutely: "MINUTELY", hourly: "HOURLY", daily: "DAILY", weekly: "WEEKLY", monthly: "MONTHLY", yearly: "YEARLY",
};
const FREQ_FROM_ICAL: Record<string, JscalendarRecurrenceRule["frequency"]> = {
	SECONDLY: "secondly", MINUTELY: "minutely", HOURLY: "hourly", DAILY: "daily", WEEKLY: "weekly", MONTHLY: "monthly", YEARLY: "yearly",
};

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function integerInRange(text: string, min: number, max: number, allowZero = false): number | null {
	if (!/^[+-]?\d{1,10}$/.test(text)) return null;
	const value = Number(text);
	if (!Number.isSafeInteger(value) || value < min || value > max) return null;
	if (!allowZero && value === 0) return null;
	return value;
}

function intList(value: string, min: number, max: number, nonZero = true): number[] | null {
	if (!value) return null;
	const parts = value.split(",");
	if (!parts.length || parts.length > MAX_LIST) return null;
	const out: number[] = [];
	for (const part of parts) {
		const parsed = integerInRange(part.trim(), min, max, !nonZero);
		if (parsed === null) return null;
		out.push(parsed);
	}
	return out;
}

function parseByDay(value: string): JscalendarNDay[] | null {
	if (!value) return null;
	const parts = value.split(",");
	if (!parts.length || parts.length > MAX_LIST) return null;
	const out: JscalendarNDay[] = [];
	for (const raw of parts) {
		const match = /^([+-]?\d{1,3})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(raw.trim().toUpperCase());
		if (!match) return null;
		const day = match[2].toLowerCase() as IcalWeekday;
		if (match[1]) {
			const nth = integerInRange(match[1], -MAX_ORDINAL, MAX_ORDINAL);
			if (nth === null) return null;
			out.push({ "@type": "NDay", day, nthOfPeriod: nth });
		} else out.push({ "@type": "NDay", day });
	}
	return out;
}

function formatLocal(fields: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${String(fields.getUTCFullYear()).padStart(4, "0")}-${pad(fields.getUTCMonth() + 1)}-${pad(fields.getUTCDate())}T${pad(fields.getUTCHours())}:${pad(fields.getUTCMinutes())}:${pad(fields.getUTCSeconds())}`;
}

/** Parses `YYYY-MM-DDTHH:MM:SS` (or a date) as a wall-clock LocalDateTime; null when impossible. */
export function parseLocalDateTime(value: string): Date | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2}))?$/.exec(value);
	if (!match) return null;
	const fields = [Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4] ?? 0), Number(match[5] ?? 0), Number(match[6] ?? 0)] as const;
	const date = new Date(Date.UTC(...fields));
	if (!Number.isFinite(date.getTime())) return null;
	const same = date.getUTCFullYear() === fields[0] && date.getUTCMonth() === fields[1] && date.getUTCDate() === fields[2]
		&& date.getUTCHours() === fields[3] && date.getUTCMinutes() === fields[4] && date.getUTCSeconds() === fields[5];
	return same ? date : null;
}

export function formatLocalDateTime(date: Date): string {
	return formatLocal(date);
}

/** The instant of a LocalDateTime in `zone` (UTC when the zone is null), or null when unreadable. */
export function localDateTimeToInstant(value: string, zone: string | null | undefined): Date | null {
	const fields = parseLocalDateTime(value);
	if (!fields) return null;
	const timeZone = normalizeTimeZone(zone);
	return dateFromZonedFields(fields, timeZone);
}

/** The LocalDateTime of an instant in `zone` (UTC when null). */
export function instantToLocalDateTime(value: Date, zone: string | null | undefined): string {
	return formatLocal(zonedDateFields(value, normalizeTimeZone(zone)));
}

function convertUntil(raw: string, eventZone: string | null | undefined, options: { allDay?: boolean }): string | null {
	const value = raw.trim().toUpperCase();
	const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
	if (dateOnly) {
		const [, y, mo, d] = dateOnly;
		const local = parseLocalDateTime(`${y}-${mo}-${d}T00:00:00`);
		return local ? formatLocal(local) : null;
	}
	const dateTime = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
	if (!dateTime) return null;
	const [, y, mo, d, h, mi, s, z] = dateTime;
	const wall = parseLocalDateTime(`${y}-${mo}-${d}T${h}:${mi}:${s}`);
	if (!wall) return null;
	if (options.allDay) return formatLocal(wall);
	if (!z) return formatLocal(wall);
	const zone = normalizeTimeZone(eventZone);
	const local = zonedDateFields(wall, zone);
	return formatLocal(local);
}

/**
 * Converts an RFC 5545 RRULE value (with or without `RRULE:`) to a JSCalendar RecurrenceRule object.
 * All standard fields convert 1:1; over-long rules, unknown parts or impossible lists return null.
 * `eventZone` is used to turn a UTC UNTIL into the event's LocalDateTime (all-day UNTIL stays a date).
 */
export function rruleToJscalendar(value: string, options: { eventZone?: string | null; allDay?: boolean } = {}): JscalendarRecurrenceRule | null {
	if (typeof value !== "string") return null;
	const rule = value.trim().replace(/^RRULE:/i, "");
	if (!rule || rule.length > MAX_RRULE_LENGTH) return null;
	const parts = rule.split(";");
	if (parts.length > MAX_PARTS) return null;
	const seen = new Map<string, string>();
	for (const part of parts) {
		const eq = part.indexOf("=");
		if (eq < 1) return null;
		const key = part.slice(0, eq).trim().toUpperCase();
		if (!key || seen.has(key)) return null;
		seen.set(key, part.slice(eq + 1).trim());
	}
	const freqKey = seen.get("FREQ")?.toUpperCase();
	const frequency = freqKey ? FREQ_FROM_ICAL[freqKey] : undefined;
	if (!frequency) return null;
	const result: JscalendarRecurrenceRule = { "@type": "RecurrenceRule", frequency };
	if (seen.has("INTERVAL")) {
		const interval = integerInRange(seen.get("INTERVAL")!, 1, 999);
		if (interval === null) return null;
		result.interval = interval;
	}
	if (seen.has("COUNT")) {
		const count = integerInRange(seen.get("COUNT")!, 1, 2_147_483_647);
		if (count === null) return null;
		result.count = count;
	}
	if (seen.has("UNTIL")) {
		const until = convertUntil(seen.get("UNTIL")!, options.eventZone, { allDay: options.allDay });
		if (!until) return null;
		result.until = until;
	}
	if (seen.has("BYDAY")) {
		const byDay = parseByDay(seen.get("BYDAY")!);
		if (!byDay) return null;
		result.byDay = byDay;
	}
	if (seen.has("BYMONTHDAY")) {
		const byMonthDay = intList(seen.get("BYMONTHDAY")!, -31, 31);
		if (!byMonthDay) return null;
		result.byMonthDay = byMonthDay;
	}
	if (seen.has("BYYEARDAY")) {
		const byYearDay = intList(seen.get("BYYEARDAY")!, -366, 366);
		if (!byYearDay) return null;
		result.byYearDay = byYearDay;
	}
	if (seen.has("BYWEEKNO")) {
		const byWeekNo = intList(seen.get("BYWEEKNO")!, -53, 53);
		if (!byWeekNo) return null;
		result.byWeekNo = byWeekNo;
	}
	if (seen.has("BYMONTH")) {
		const rawMonths = seen.get("BYMONTH")!.split(",");
		if (!rawMonths.length || rawMonths.length > MAX_LIST) return null;
		const months: string[] = [];
		for (const rawMonth of rawMonths) {
			const monthMatch = /^(\d{1,2})(L)?$/.exec(rawMonth.trim().toUpperCase());
			if (!monthMatch) return null;
			const month = Number(monthMatch[1]);
			if (!Number.isInteger(month) || month < 1 || month > 13) return null;
			months.push(`${month}${monthMatch[2] ?? ""}`);
		}
		result.byMonth = months;
	}
	if (seen.has("BYSETPOS")) {
		const positions = intList(seen.get("BYSETPOS")!, -366, 366);
		if (!positions) return null;
		result.bySetPosition = positions;
	}
	for (const [key, prop, max] of [["BYHOUR", "byHour", 23], ["BYMINUTE", "byMinute", 59], ["BYSECOND", "bySecond", 60]] as const) {
		if (!seen.has(key)) continue;
		const list = intList(seen.get(key)!, 0, max, false);
		if (!list) return null;
		result[prop] = list;
	}
	if (seen.has("WKST")) {
		const day = seen.get("WKST")!.toUpperCase();
		const index = RRULE_DAYS.indexOf(day as (typeof RRULE_DAYS)[number]);
		if (index < 0) return null;
		result.firstDayOfWeek = JS_DAYS[index];
	}
	if (seen.has("RSCALE")) {
		const rscale = seen.get("RSCALE")!;
		if (!/^[A-Za-z0-9-]{1,64}$/.test(rscale)) return null;
		result.rscale = rscale.toLowerCase();
	}
	if (seen.has("SKIP")) {
		const skip = seen.get("SKIP")!.toLowerCase();
		if (skip !== "omit" && skip !== "backward" && skip !== "forward") return null;
		result.skip = skip;
	}
	const known = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY", "BYYEARDAY", "BYWEEKNO", "BYMONTH", "BYSETPOS", "BYHOUR", "BYMINUTE", "BYSECOND", "WKST", "RSCALE", "SKIP"]);
	for (const key of seen.keys()) if (!known.has(key)) return null;
	return result;
}

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

function formatIcsLocal(fields: Date): string {
	return `${String(fields.getUTCFullYear()).padStart(4, "0")}${pad2(fields.getUTCMonth() + 1)}${pad2(fields.getUTCDate())}T${pad2(fields.getUTCHours())}${pad2(fields.getUTCMinutes())}${pad2(fields.getUTCSeconds())}`;
}

function formatIcsDate(fields: Date): string {
	return `${String(fields.getUTCFullYear()).padStart(4, "0")}${pad2(fields.getUTCMonth() + 1)}${pad2(fields.getUTCDate())}`;
}

function dayCode(day: unknown): string | null {
	if (typeof day !== "string") return null;
	const lower = day.toLowerCase();
	const index = JS_DAY_INDEX[lower];
	return index === undefined ? null : RRULE_DAYS[index];
}

/**
 * Serializes a JSCalendar RecurrenceRule to an RFC 5545 RRULE value (without `RRULE:`), using the event's time zone
 * for UNTIL (dates for all-day, UTC when zoned, floating when the event is floating). Returns null for invalid input.
 */
export function jscalendarToRrule(rule: unknown, options: { eventZone?: string | null; allDay?: boolean } = {}): string | null {
	if (!isObject(rule) || Object.keys(rule).length > 64) return null;
	const freq = typeof rule.frequency === "string" ? FREQ_TO_ICAL[rule.frequency] : undefined;
	if (!freq) return null;
	const parts = [`FREQ=${freq}`];
	const interval = rule.interval;
	if (interval !== undefined) {
		if (typeof interval !== "number" || !Number.isInteger(interval) || interval < 1 || interval > 999) return null;
		if (interval !== 1) parts.push(`INTERVAL=${interval}`);
	}
	if (rule.count !== undefined) {
		if (typeof rule.count !== "number" || !Number.isInteger(rule.count) || rule.count < 1 || rule.count > 2_147_483_647) return null;
		parts.push(`COUNT=${rule.count}`);
	}
	if (rule.until !== undefined) {
		if (typeof rule.until !== "string") return null;
		const fields = parseLocalDateTime(rule.until);
		if (!fields) return null;
		if (options.allDay) parts.push(`UNTIL=${formatIcsDate(fields)}`);
		else {
			const zone = options.eventZone;
			const isUtc = !zone || zone === "UTC" || zone === "Etc/UTC";
			if (isUtc) {
				if (zone) parts.push(`UNTIL=${formatIcsLocal(fields)}Z`);
				else parts.push(`UNTIL=${formatIcsLocal(fields)}`);
			} else {
				const instant = dateFromZonedFields(fields, normalizeTimeZone(zone));
				parts.push(`UNTIL=${formatIcsLocal(zonedDateFields(instant, "UTC"))}Z`);
			}
		}
	}
	const listNumber = (value: unknown, min: number, max: number, nonZero = true): number[] | null => {
		if (!Array.isArray(value) || !value.length || value.length > MAX_LIST) return null;
		const out: number[] = [];
		for (const item of value) {
			const parsed = typeof item === "string" && /^[+-]?\d+$/.test(item) ? Number(item) : item;
			if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < min || parsed > max || (nonZero && parsed === 0)) return null;
			out.push(parsed);
		}
		return out;
	};
	if (rule.byDay !== undefined) {
		if (!Array.isArray(rule.byDay) || !rule.byDay.length || rule.byDay.length > MAX_LIST) return null;
		const days: string[] = [];
		for (const item of rule.byDay) {
			if (!isObject(item)) return null;
			const code = dayCode(item.day);
			if (!code) return null;
			if (item.nthOfPeriod !== undefined) {
				const nth = item.nthOfPeriod;
				if (typeof nth !== "number" || !Number.isInteger(nth) || nth === 0 || Math.abs(nth) > MAX_ORDINAL) return null;
				days.push(`${nth}${code}`);
			} else days.push(code);
		}
		parts.push(`BYDAY=${days.join(",")}`);
	}
	const addList = (key: string, value: unknown, min: number, max: number, nonZero = true) => {
		if (value === undefined) return true;
		const list = listNumber(value, min, max, nonZero);
		if (!list) return false;
		parts.push(`${key}=${list.join(",")}`);
		return true;
	};
	if (!addList("BYMONTHDAY", rule.byMonthDay, -31, 31)) return null;
	if (!addList("BYYEARDAY", rule.byYearDay, -366, 366)) return null;
	if (!addList("BYWEEKNO", rule.byWeekNo, -53, 53)) return null;
	if (rule.byMonth !== undefined) {
		if (!Array.isArray(rule.byMonth) || !rule.byMonth.length || rule.byMonth.length > MAX_LIST) return null;
		const months: string[] = [];
		for (const item of rule.byMonth) {
			if (typeof item !== "string" || !/^\d{1,2}L?$/.test(item)) return null;
			const month = Number(item.replace(/L$/, ""));
			if (!Number.isInteger(month) || month < 1 || month > 13) return null;
			months.push(item);
		}
		parts.push(`BYMONTH=${months.join(",")}`);
	}
	const setPos = rule.bySetPosition ?? rule.bySetPos;
	if (!addList("BYSETPOS", setPos, -366, 366)) return null;
	if (!addList("BYHOUR", rule.byHour, 0, 23, false)) return null;
	if (!addList("BYMINUTE", rule.byMinute, 0, 59, false)) return null;
	if (!addList("BYSECOND", rule.bySecond, 0, 60, false)) return null;
	const first = rule.firstDayOfWeek ?? rule.wkst;
	if (first !== undefined) {
		const code = dayCode(first);
		if (!code) return null;
		parts.push(`WKST=${code}`);
	}
	if (rule.rscale !== undefined) {
		if (typeof rule.rscale !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(rule.rscale)) return null;
		parts.push(`RSCALE=${rule.rscale.toUpperCase()}`);
	}
	if (rule.skip !== undefined) {
		if (rule.skip !== "omit" && rule.skip !== "backward" && rule.skip !== "forward") return null;
		parts.push(`SKIP=${rule.skip.toUpperCase()}`);
	}
	return parts.join(";");
}

/** True when a value is a readable JSCalendar RecurrenceRule (used by the validator). */
export function isValidRecurrenceRule(rule: unknown): boolean {
	if (!isObject(rule)) return false;
	try {
		return jscalendarToRrule(rule) !== null;
	} catch {
		return false;
	}
}
