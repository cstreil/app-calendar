import { and, eq, inArray, isNull, lt, or, gt, ne, notInArray, sql } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEventOverrides, calendarEvents, calendarOptions, davCollections, users } from "@mailflare/plugin-sdk/host/db/schema";
import { concatText } from "@mailflare/plugin-sdk/host/db/sql";
import { calendarAvailabilityForUsers, defaultCalendarIdsForUsers, eventIsInUnavailableCalendar } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { newId } from "@mailflare/plugin-sdk/host/lib/ids";
import { buildParticipantsJson, calendarEventColumns, calendarMultipleReady, calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { dateFromZonedFields, zonedDateFields } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { chunkIds } from "./chunks";
import { parseCalendarRepeatDays, parseExcludedOccurrences } from "@mailflare/plugin-sdk/host/lib/calendar/recurrence";
import { expandEvent, expandEventOccurrences } from "@mailflare/plugin-sdk/host/lib/calendar/rrule";
import { OFF_CALENDAR_RESPONSES } from "@mailflare/plugin-sdk/host/lib/calendar/response-status";

/*
 * What Calendar offers other apps as `calendar.v1` (registered by extensions/plugin-app-calendar): which times a set of
 * people is busy, and booking an event for each of them in one atomic step. Booking uses it when Calendar is there.
 */

type ExistingCalendarEvent = typeof calendarEvents.$inferSelect;

function validBookingInterval(value: unknown): number {
	return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 999 ? (value as number) : 1;
}

function daysInMonthUtc(year: number, month: number): number {
	return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/** Day of the month of the nth `weekday` (0-6): week 1-5 from the first, -1 is the last; a missing week falls back to the last one. */
function nthWeekdayOfMonth(year: number, month: number, weekday: number, week: number): number {
	const dim = daysInMonthUtc(year, month);
	if (week === -1) {
		const lastDow = new Date(Date.UTC(year, month, dim)).getUTCDay();
		return dim - ((lastDow - weekday + 7) % 7);
	}
	const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
	let date = 1 + ((weekday - firstDow + 7) % 7) + (week - 1) * 7;
	while (date > dim) date -= 7;
	return date;
}

type BookingOverride = { occurrenceMs: number; startsAt: Date; endsAt: Date };

/** Whether the rule of `event` has an occurrence on the wall-clock day `day` (UTC-midnight wall fields of its zone). */
function ruleOccursOnDay(event: ExistingCalendarEvent, day: Date, firstWall: Date, interval: number): boolean {
	const days = Math.round((Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) - Date.UTC(firstWall.getUTCFullYear(), firstWall.getUTCMonth(), firstWall.getUTCDate())) / 86_400_000);
	if (days < 0) return false;
	const months = (day.getUTCFullYear() - firstWall.getUTCFullYear()) * 12 + day.getUTCMonth() - firstWall.getUTCMonth();
	if (event.repeat === "daily") return days % interval === 0;
	if (event.repeat === "weekly") return days % (7 * interval) === 0;
	// A listed-days repeat steps day by day, so its interval is always 1.
	if (event.repeat === "weekdays") return parseCalendarRepeatDays(event.repeatDays).includes(day.getUTCDay());
	if (event.repeat === "yearly") {
		const years = day.getUTCFullYear() - firstWall.getUTCFullYear();
		if (years < 0 || years % interval !== 0 || day.getUTCMonth() !== firstWall.getUTCMonth()) return false;
		// February 29 clamps to February 28 outside leap years, like the calendar.
		return day.getUTCDate() === Math.min(firstWall.getUTCDate(), daysInMonthUtc(day.getUTCFullYear(), day.getUTCMonth()));
	}
	if (event.repeat === "monthly") {
		if (months < 0 || months % interval !== 0) return false;
		const dim = daysInMonthUtc(day.getUTCFullYear(), day.getUTCMonth());
		if (Number.isInteger(event.repeatWeekday) && (event.repeatWeekday as number) >= 0 && (event.repeatWeekday as number) <= 6
			&& Number.isInteger(event.repeatWeek) && (((event.repeatWeek as number) >= 1 && (event.repeatWeek as number) <= 5) || event.repeatWeek === -1)) {
			return day.getUTCDate() === nthWeekdayOfMonth(day.getUTCFullYear(), day.getUTCMonth(), event.repeatWeekday as number, event.repeatWeek as number);
		}
		return day.getUTCDate() === Math.min(event.repeatAnchorDay ?? firstWall.getUTCDate(), dim);
	}
	return false;
}

export function repeatsDuring(event: ExistingCalendarEvent, start: Date, end: Date, overrides?: BookingOverride[]): boolean {
	if (event.repeat === "custom") return expandEventOccurrences(event, start, end, 1).length > 0;
	const first = event.startsAt;
	const duration = event.endsAt.getTime() - first.getTime();
	if (event.repeat === "none") return first < end && event.endsAt > start;
	const zone = event.timeZone || "UTC";
	const interval = event.repeat === "weekdays" ? 1 : validBookingInterval(event.repeatInterval);
	const firstWall = zonedDateFields(first, zone);
	const candidate = zonedDateFields(new Date(start.getTime() - duration), zone);
	const excluded = new Set(parseExcludedOccurrences(event.excludedOccurrences));
	const byMs = new Map((overrides ?? []).map((override) => [override.occurrenceMs, override]));
	// Occurrences already decided below; an exclusion wins even over a moved override, like the calendar.
	const decided = new Set<number>();
	for (let offset = 0; offset < Math.ceil(duration / 86_400_000) + 2; offset++) {
		const day = new Date(candidate);
		day.setUTCDate(day.getUTCDate() + offset);
		day.setUTCHours(firstWall.getUTCHours(), firstWall.getUTCMinutes(), firstWall.getUTCSeconds(), firstWall.getUTCMilliseconds());
		if (!ruleOccursOnDay(event, day, firstWall, interval)) continue;
		const occurrence = dateFromZonedFields(day, zone);
		const override = byMs.get(occurrence.getTime());
		// A moved occurrence stands in even if the master also lists its instant as excluded.
		if (occurrence < first || (event.repeatUntil && occurrence >= event.repeatUntil) || (excluded.has(occurrence.getTime()) && !override)) {
			decided.add(occurrence.getTime());
			continue;
		}
		decided.add(occurrence.getTime());
		// A moved occurrence blocks at its override time, not its original time.
		const blockedStart = override?.startsAt ?? occurrence;
		const blockedEnd = override ? override.endsAt : new Date(occurrence.getTime() + duration);
		if (blockedStart < end && blockedEnd > start) return true;
	}
	// Extra occurrences (RDATEs) block at their own times; an override stands in even if its date is excluded.
	for (const override of byMs.values()) {
		if (decided.has(override.occurrenceMs)) continue;
		if (override.startsAt < end && override.endsAt > start) return true;
	}
	return false;
}

/**
 * `(start, end) => busy` for a request that tests many slots against the same events: a custom rule is expanded once for
 * [from, to), so each slot only compares numbers instead of walking the rule again.
 */
export function busyCheck(events: ExistingCalendarEvent[], from: Date, to: Date, overridesById?: Map<string, BookingOverride[]>): (start: Date, end: Date) => boolean {
	// A rule whose walk hit the work budget may have occurrences we did not see: it counts as busy for the whole window (null).
	const custom = new Map<ExistingCalendarEvent, Date[] | null>();
	for (const event of events) if (event.repeat === "custom") { const { starts, exhausted } = expandEvent(event, new Date(from.getTime() - (event.endsAt.getTime() - event.startsAt.getTime())), to, 2000); custom.set(event, exhausted ? null : starts); }
	return (start, end) => events.some((event) => {
		const starts = custom.get(event);
		if (starts === null) return true;
		if (!starts) return repeatsDuring(event, start, end, overridesById?.get(event.id));
		const duration = event.endsAt.getTime() - event.startsAt.getTime();
		return starts.some((at) => at < end && at.getTime() + duration > start.getTime());
	});
}


/** `(start, end) => busy` for the given people over [from, to). Declined, cancelled and not-yet-answered events do not count. */
export async function hostBusyChecker(env: CloudflareEnv, hostIds: string[], from: Date, to: Date): Promise<(start: Date, end: Date) => boolean> {
	const ready = await calendarSchemaReady(env);
	const multipleReady = ready && await calendarMultipleReady(env);
	const db = getDb(env);
	let existing = await db.select(calendarEventColumns(ready, multipleReady)).from(calendarEvents).where(and(inArray(calendarEvents.userId, hostIds), lt(calendarEvents.startsAt, to), or(gt(calendarEvents.endsAt, from), ne(calendarEvents.repeat, "none")), or(isNull(calendarEvents.responseStatus), notInArray(calendarEvents.responseStatus, [...OFF_CALENDAR_RESPONSES])))) as unknown as (typeof calendarEvents.$inferSelect)[];
	// Calendars with in_availability false do not make their owner busy.
	if (multipleReady && existing.length) {
		const availability = await calendarAvailabilityForUsers(db, hostIds);
		existing = existing.filter((event) => !eventIsInUnavailableCalendar(event.userId, event.calendarId ?? null, availability));
	}
	// Moved/extra occurrences block at their override time: one map for the whole host set, in D1-safe chunks.
	const overridesById = new Map<string, BookingOverride[]>();
	if (existing.length) {
		for (const chunk of chunkIds(existing.map((row) => row.id))) {
			const rows = await db.select().from(calendarEventOverrides).where(inArray(calendarEventOverrides.eventId, chunk));
			for (const row of rows) {
				const list = overridesById.get(row.eventId) ?? [];
				list.push({ occurrenceMs: row.occurrenceMs, startsAt: row.startsAt, endsAt: row.endsAt });
				overridesById.set(row.eventId, list);
			}
		}
	}
	return busyCheck(existing, from, to, overridesById);
}

const COLUMNS = [
	"id", "user_id", "mailbox_id", "title", "description", "location", "attendees", "color", "repeat", "repeat_days",
	"excluded_occurrences", "time_zone", "starts_at", "ends_at", "created_at", "updated_at",
];

export type BookedEventInput = { hostIds: string[]; name: string; location: string; color: string; timeZone: string };

/**
 * Inserts one calendar event per host, but only when none of the hosts is busy, in a single statement so two
 * guests cannot take the same slot. Unanswered invitations (response_status needs-action) do not block, matching
 * hostBusyChecker, so every offered slot can be booked. Returns whether every host was booked.
 */
export async function createBookedCalendarEvents(env: CloudflareEnv, event: BookedEventInput, guestName: string, guestEmail: string, startsAt: string, endsAt: string, guestEmails: string[] = [], notes = ""): Promise<boolean> {
	return (await createBookedCalendarEventsWithUid(env, event, guestName, guestEmail, startsAt, endsAt, guestEmails, notes)) !== null;
}

/** The same booking insert; returns the shared event uid (also used by the confirmation PUBLISH ICS) or null when a host was busy. */
export async function createBookedCalendarEventsWithUid(env: CloudflareEnv, event: BookedEventInput, guestName: string, guestEmail: string, startsAt: string, endsAt: string, guestEmails: string[] = [], notes = ""): Promise<string | null> {
	const hostIds = [...new Set(event.hostIds)];
	const startSeconds = Math.floor(new Date(startsAt).getTime() / 1000);
	const endSeconds = Math.floor(new Date(endsAt).getTime() / 1000);
	const nowSeconds = Math.floor(Date.now() / 1000);
	const ready = await calendarSchemaReady(env);
	const multipleReady = ready && await calendarMultipleReady(env);
	const db = getDb(env);
	const uid = `${newId("bkg")}@mailflare`;
	const defaultCalendars = multipleReady ? await defaultCalendarIdsForUsers(db, hostIds) : new Map<string, string | null>();
	const hostRows = hostIds.map((id) => ({ hostId: id, eventId: newId("evt"), calendarId: defaultCalendars.get(id) ?? null }));
	const guestList = [guestEmail, ...guestEmails];
	// Fixed per-booking values are bound once; only the host id, its new event id and default calendar vary per host,
	// keeping the statement under D1's 100 bound parameters for 20 hosts.
	const participants = buildParticipantsJson({ organizer: null, attendees: guestList, attendeeResponses: null }) ?? "{}";
	const requested = sql.join(hostRows.map((row) => multipleReady
		? sql`select ${row.hostId} as host_id, ${row.eventId} as event_id, ${row.calendarId} as calendar_id`
		: sql`select ${row.hostId} as host_id, ${row.eventId} as event_id`), sql` union all `);
	const hostList = sql.join(hostIds.map((id) => sql`${id}`), sql`, `);
	// The same events availableBookingSlots ignores: declined, cancelled and not-yet-answered ones are not on the calendar.
	const offCalendar = sql.join(OFF_CALENDAR_RESPONSES.map((status) => sql`${status}`), sql`, `);
	const columns = sql.join([
		...COLUMNS,
		...(ready ? ["uid", "organizer", "free_busy_status", "participants"] : []),
		...(multipleReady ? ["calendar_id", "use_calendar_color"] : []),
	].map((name) => sql.identifier(name)), sql`, `);
	const description = [`Booked by ${guestName} (${guestEmail})`, notes].filter(Boolean).join("\n\n");
	const selectedBase = ready
		? sql`requested_hosts.event_id, requested_hosts.host_id, null, ${`${event.name} with ${guestName}`}, ${description}, ${event.location},
			${JSON.stringify(guestList)}, ${event.color}, 'none', '[]', '[]', ${event.timeZone}, ${startSeconds}, ${endSeconds}, ${nowSeconds}, ${nowSeconds},
			${uid}, (select ${users.email} from ${users} where ${users.id} = requested_hosts.host_id), 'busy', ${participants}`
		: sql`requested_hosts.event_id, requested_hosts.host_id, null, ${`${event.name} with ${guestName}`}, ${description}, ${event.location},
			${JSON.stringify(guestList)}, ${event.color}, 'none', '[]', '[]', ${event.timeZone}, ${startSeconds}, ${endSeconds}, ${nowSeconds}, ${nowSeconds}`;
	// A booking type's colour counts as chosen, so the event keeps that colour instead of its calendar's.
	const selectedColumns = multipleReady ? sql`${selectedBase}, requested_hosts.calendar_id, ${false}` : selectedBase;
	// Busy times come only from calendars with in_availability true (the base calendar when no row says otherwise).
	const effectiveCalendar = sql`case when busy.${sql.identifier("calendar_id")} is not null and exists (
			select 1 from ${davCollections} dc where dc.${sql.identifier("user_id")} = busy.${sql.identifier("user_id")}
				and dc.${sql.identifier("kind")} = 'calendar' and dc.${sql.identifier("id")} = busy.${sql.identifier("calendar_id")}
		) then busy.${sql.identifier("calendar_id")} else ${concatText("cal:", sql`busy.${sql.identifier("user_id")}`)} end`;
	const availabilityGuard = multipleReady
		? sql` and not exists (
			select 1 from ${calendarOptions} opt where opt.${sql.identifier("user_id")} = busy.${sql.identifier("user_id")}
				and opt.${sql.identifier("collection_id")} = (${effectiveCalendar}) and not opt.${sql.identifier("in_availability")}
		)`
		: sql``;
	const result = await db.run(sql`insert into ${calendarEvents} (${columns})
		select ${selectedColumns}
		from (${requested}) requested_hosts
		where (select count(*) from ${calendarEvents} busy where busy.${sql.identifier("user_id")} in (${hostList}) and busy.${sql.identifier("repeat")} = 'none'
			and (busy.${sql.identifier("response_status")} is null or busy.${sql.identifier("response_status")} not in (${offCalendar}))
			and busy.${sql.identifier("starts_at")} < ${endSeconds} and busy.${sql.identifier("ends_at")} > ${startSeconds}${availabilityGuard}) = 0`);
	// The insert creates every host event or none. D1 also counts writes from the CalDAV change-log trigger.
	return (result as unknown as { meta: { changes: number } }).meta.changes >= hostIds.length ? uid : null;
}

/** Deletes the events `createBookedCalendarEvents` made for one booking (same hosts, title and times, no mailbox, no repeat). */
export async function cancelBookedCalendarEvents(env: CloudflareEnv, event: { hostIds: string[]; name: string }, guestName: string, startsAt: string, endsAt: string): Promise<void> {
	await getDb(env).delete(calendarEvents).where(and(
		inArray(calendarEvents.userId, event.hostIds),
		eq(calendarEvents.title, `${event.name} with ${guestName}`),
		eq(calendarEvents.repeat, "none"),
		isNull(calendarEvents.mailboxId),
		eq(calendarEvents.startsAt, new Date(startsAt)),
		eq(calendarEvents.endsAt, new Date(endsAt)),
	));
}
