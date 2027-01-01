import { formatIcsUtc } from "@mailflare/plugin-sdk/host/lib/calendar/ics";
import { isIcsAddress } from "@mailflare/plugin-sdk/host/lib/calendar/ics";
import { addZonedDays } from "@mailflare/plugin-sdk/host/lib/calendar/invite";
import { dateFromZonedFields, isValidTimeZone, normalizeTimeZone, zonedDateFields } from "@mailflare/plugin-sdk/host/lib/time/utils";

/** Shared constants and small pure helpers of the JSCalendar converter and validator. */
export const MAX_UID = 255;
export const MAX_PARTICIPANTS = 100;
export const MAX_ALERTS = 100;
export const MAX_LOCATIONS = 100;
export const MAX_LINKS = 100;
export const MAX_OVERRIDES = 1000;
export const MAX_PATCH_KEYS = 1000;
export const MAX_PATCH_PATH = 4096;
export const MAX_PATCH_SEGMENTS = 32;
export const MAX_OVERRIDE_KEYS = 64;
export const MAX_RULE_KEYS = 64;
export const DAY_MS = 86_400_000;
export const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const isPlainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

export function safeJson<T>(value: string | null | undefined, fallback: T): T {
	if (!value) return fallback;
	try {
		const parsed: unknown = JSON.parse(value);
		return (parsed === undefined || parsed === null ? fallback : parsed) as T;
	} catch {
		return fallback;
	}
}

export function cloneJson<T>(value: T): T {
	if (value === undefined) return value;
	return JSON.parse(JSON.stringify(value)) as T;
}

export function toDate(value: unknown): Date | null {
	if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
	if (typeof value === "number" && Number.isFinite(value)) return new Date(value);
	if (typeof value === "string") {
		const parsed = new Date(value);
		return Number.isFinite(parsed.getTime()) ? parsed : null;
	}
	return null;
}

/** UTCDateTime at whole seconds, the precision JMAP CalendarEvent/updated and the database keep. */
export function formatUtcDateTime(value: Date): string {
	return formatIcsUtc(new Date(Math.floor(value.getTime() / 1000) * 1000)).replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z");
}

export function parseUtcDateTime(value: unknown): Date | null {
	if (typeof value !== "string") return null;
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
	if (!match) return null;
	const [year, month, day, hour, minute, second] = [Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])];
	const fields = new Date(Date.UTC(year, month, day, hour, minute, second));
	if (!Number.isFinite(fields.getTime())) return null;
	if (fields.getUTCFullYear() !== year || fields.getUTCMonth() !== month || fields.getUTCDate() !== day || fields.getUTCHours() !== hour || fields.getUTCMinutes() !== minute || fields.getUTCSeconds() !== second) return null;
	const ms = match[7] ? Number(`0.${match[7]}`) * 1000 : 0;
	return new Date(fields.getTime() + Math.floor(ms));
}

export type DurationParts = { negative: boolean; days: number; ms: number };

const DURATION_RE = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

/** Parses a JSCalendar/iCalendar Duration; over-long durations are refused rather than overflowing. */
export function parseDurationParts(value: unknown): DurationParts | null {
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (!text || text.length > 64 || text.endsWith("T") || text.endsWith("P")) return null;
	const match = DURATION_RE.exec(text);
	if (!match) return null;
	const negative = match[1] === "-";
	const weeks = Number(match[2] ?? 0);
	const days = Number(match[3] ?? 0) + weeks * 7;
	const hours = Number(match[4] ?? 0);
	const minutes = Number(match[5] ?? 0);
	const seconds = Number(match[6] ?? 0);
	if (![weeks, days, hours, minutes, seconds].every(Number.isFinite)) return null;
	if (weeks > 100_000 || days > 100_000 || hours > 100_000 || minutes > 100_000 || seconds > 100_000) return null;
	const totalDays = days;
	const ms = (hours * 3600 + minutes * 60 + seconds) * 1000;
	if (!Number.isFinite(totalDays * DAY_MS + ms)) return null;
	return { negative, days: totalDays, ms };
}

/** Formats a duration component with an explicit nominal day part followed by absolute time. */
export function formatNominalDuration(days: number, ms: number): string {
	const wholeSeconds = Math.max(0, Math.floor(ms / 1000));
	const safeDays = Math.max(0, Math.floor(days));
	if (safeDays === 0 && wholeSeconds === 0) return "PT0S";
	let out = "P";
	if (safeDays > 0) out += `${safeDays}D`;
	if (wholeSeconds > 0) {
		const hours = Math.floor(wholeSeconds / 3600);
		const minutes = Math.floor((wholeSeconds % 3600) / 60);
		const seconds = wholeSeconds % 60;
		out += "T";
		if (hours) out += `${hours}H`;
		if (minutes) out += `${minutes}M`;
		if (seconds) out += `${seconds}S`;
	}
	return out;
}

/** Formats an absolute duration without turning 24 hours into a nominal day. */
export function formatDuration(value: number, allDay = false): string {
	if (allDay) return formatDurationDays(Math.round(value / DAY_MS));
	return formatNominalDuration(0, value);
}

/** The nominal day part and remaining absolute time between two instants in `zone` (JSCalendar duration semantics). */
export function nominalDurationBetween(start: Date, end: Date, zone: string): { days: number; ms: number } {
	const timeZone = normalizeTimeZone(zone);
	const startFields = zonedDateFields(start, timeZone);
	const endFields = zonedDateFields(end, timeZone);
	const startDay = Date.UTC(startFields.getUTCFullYear(), startFields.getUTCMonth(), startFields.getUTCDate());
	const endDay = Date.UTC(endFields.getUTCFullYear(), endFields.getUTCMonth(), endFields.getUTCDate());
	let days = Math.max(0, Math.round((endDay - startDay) / DAY_MS));
	const startWall = new Date(Date.UTC(startFields.getUTCFullYear(), startFields.getUTCMonth(), startFields.getUTCDate() + days, startFields.getUTCHours(), startFields.getUTCMinutes(), startFields.getUTCSeconds()));
	let after = dateFromZonedFields(startWall, timeZone);
	let remaining = end.getTime() - after.getTime();
	if (remaining < 0 && days > 0) {
		days -= 1;
		const previousWall = new Date(Date.UTC(startFields.getUTCFullYear(), startFields.getUTCMonth(), startFields.getUTCDate() + days, startFields.getUTCHours(), startFields.getUTCMinutes(), startFields.getUTCSeconds()));
		after = dateFromZonedFields(previousWall, timeZone);
		remaining = end.getTime() - after.getTime();
	}
	if (remaining < 0) remaining = 0;
	return { days, ms: remaining };
}

/** The JSCalendar Duration between two instants, counting calendar days on the wall clock first. */
export function durationBetween(start: Date, end: Date, zone: string, allDay = false): string {
	if (allDay) return formatDurationDays(Math.max(1, localDaySpan(start, end, zone)));
	const parts = nominalDurationBetween(start, end, zone);
	return formatNominalDuration(parts.days, parts.ms);
}

export function formatDurationDays(days: number): string {
	return `P${Math.max(0, Math.round(days))}D`;
}

export function isUtcZoneName(value: string | null | undefined): boolean {
	if (!value) return false;
	try {
		return normalizeTimeZone(value) === "UTC";
	} catch {
		return false;
	}
}

/** True when a string is a syntactically valid IANA time zone. */
export function validZone(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 100 || !isValidTimeZone(trimmed)) return null;
	return normalizeTimeZone(trimmed) === "UTC" ? "Etc/UTC" : normalizeTimeZone(trimmed);
}

/** Adds a parsed duration to an instant, stepping whole days on the wall clock of `zone`. */
export function addDurationToInstant(start: Date, parts: DurationParts, zone: string, allDay = false): Date {
	const sign = parts.negative ? -1 : 1;
	const days = parts.days * sign;
	const ms = parts.ms * sign;
	let result = days ? addZonedDays(start, days, normalizeTimeZone(zone)) : start;
	if (ms) result = new Date(result.getTime() + ms);
	if (allDay && !days && !ms) return addZonedDays(start, 1, normalizeTimeZone(zone));
	return result;
}

/** The number of whole local days between two instants in `zone`, at least one for all-day events. */
export function localDaySpan(start: Date, end: Date, zone: string): number {
	const timeZone = normalizeTimeZone(zone);
	const startDay = Math.floor(zonedDateFields(start, timeZone).getTime() / DAY_MS);
	const endDay = Math.floor(zonedDateFields(end, timeZone).getTime() / DAY_MS);
	return Math.max(1, endDay - startDay);
}

export function stripMailto(value: string): string {
	return value.trim().replace(/^mailto:/i, "");
}

export function ensureUri(value: string): string {
	const trimmed = value.trim();
	return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) ? trimmed : `mailto:${trimmed}`;
}

export function lowerAddress(value: string): string {
	return stripMailto(value).trim().toLowerCase();
}

export function validMailAddress(value: string): boolean {
	const address = stripMailto(value);
	return !!address && address.length <= 320 && isIcsAddress(address);
}

export function localDateString(value: Date, zone: string): string {
	const fields = zonedDateFields(value, normalizeTimeZone(zone));
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${String(fields.getUTCFullYear()).padStart(4, "0")}-${pad(fields.getUTCMonth() + 1)}-${pad(fields.getUTCDate())}`;
}

export function localDateTimeString(value: Date, zone: string): string {
	const fields = zonedDateFields(value, normalizeTimeZone(zone));
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${String(fields.getUTCFullYear()).padStart(4, "0")}-${pad(fields.getUTCMonth() + 1)}-${pad(fields.getUTCDate())}T${pad(fields.getUTCHours())}:${pad(fields.getUTCMinutes())}:${pad(fields.getUTCSeconds())}`;
}

/** The date only part of a LocalDateTime, for all-day values. */
export function dateOnlyDateTime(value: string): string {
	return value.length >= 10 ? `${value.slice(0, 10)}T00:00:00` : value;
}

/** The LocalDateTime of midnight for a DATE value in `zone`. */
export function wallMidnight(date: Date, zone: string): Date {
	const fields = zonedDateFields(date, normalizeTimeZone(zone));
	const midnight = new Date(Date.UTC(fields.getUTCFullYear(), fields.getUTCMonth(), fields.getUTCDate()));
	return dateFromZonedFields(midnight, normalizeTimeZone(zone));
}
