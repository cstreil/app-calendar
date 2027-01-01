import { and, eq, gt, inArray, isNotNull, lte, or, ne, isNull, sql } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEventOverrides, calendarEvents, users } from "@mailflare/plugin-sdk/host/db/schema";
import { isMissingColumnError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { sendPushContent } from "@mailflare/plugin-sdk/host/lib/push/server";
import { normalizeTimeZone } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { chunkIds } from "./chunks";
import { MAX_REMINDER_MINUTES, REMINDER_GRACE_MS, dueReminderOccurrences, formatReminderBody } from "@mailflare/plugin-sdk/host/lib/calendar/reminder-utils";
import { calendarEventColumns, calendarMultipleReady, calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";

/** Events read per query; the run pages through all of them by id. */
const REMINDER_BATCH = 500;
/** Pages read per run, so one run stays bounded (10,000 events); hitting it is logged. */
const MAX_REMINDER_PAGES = 20;
/** Occurrences reminded per event per run, so a long lead time on a daily event cannot flood a device. */
const MAX_OCCURRENCES_PER_EVENT = 3;

/**
 * Five-minute cron: sends a push for each occurrence whose start minus the event's reminder offset has passed
 * and which has not started yet. The occurrence start is claimed on the row before sending, so overlapping runs
 * and retries never notify twice.
 */
export async function runCalendarReminders(env: CloudflareEnv, now: Date): Promise<void> {
	try {
		const db = getDb(env);
		const ready = await calendarSchemaReady(env);
		const multipleReady = ready && await calendarMultipleReady(env);
		const horizon = new Date(now.getTime() + MAX_REMINDER_MINUTES * 60_000);
		const page = (after: string) => db
			.select({ event: calendarEventColumns(ready, multipleReady) })
			.from(calendarEvents)
			// Accounts with Calendar hidden get no reminders: they cannot open the event anyway.
			.innerJoin(users, and(eq(users.id, calendarEvents.userId), eq(users.calendarEnabled, true)))
			.where(and(
				gt(calendarEvents.id, after),
				isNotNull(calendarEvents.reminderMinutes),
				// Override rows are not separate events; their parent series expands them below.
				isNull(calendarEvents.recurrenceId),
				or(isNull(calendarEvents.davObjectId), eq(calendarEvents.davObjectId, calendarEvents.id)),
				lte(calendarEvents.startsAt, horizon),
				or(ne(calendarEvents.repeat, "none"), gt(calendarEvents.startsAt, new Date(now.getTime() - REMINDER_GRACE_MS))),
				or(isNull(calendarEvents.repeatUntil), gt(calendarEvents.repeatUntil, new Date(now.getTime() - REMINDER_GRACE_MS))),
			))
			.orderBy(calendarEvents.id)
			.limit(REMINDER_BATCH);

		let cursor = "";
		for (let pageNumber = 1; ; pageNumber++) {
			const rows = await page(cursor);
			// Moved/extra occurrences remind at their override time: both the occurrence override table and DAV
			// override rows are folded into the parent series, in D1-safe chunks.
			const overridesById = new Map<string, Array<{ occurrenceMs: number; startsAt: Date; endsAt: Date; title?: string | null; description?: string | null; location?: string | null }>>();
			const seenOverrides = new Set<string>();
			const addOverride = (eventId: string, occurrenceMs: number, startsAt: Date, endsAt: Date, title: string | null, description: string | null, location: string | null) => {
				const key = `${eventId}:${occurrenceMs}`;
				if (seenOverrides.has(key)) return;
				seenOverrides.add(key);
				const list = overridesById.get(eventId) ?? [];
				list.push({ occurrenceMs, startsAt, endsAt, title, description, location });
				overridesById.set(eventId, list);
			};
			for (const chunk of chunkIds(rows.map(({ event }) => event.id))) {
				const overrideRows = await db.select().from(calendarEventOverrides).where(inArray(calendarEventOverrides.eventId, chunk));
				for (const row of overrideRows) addOverride(row.eventId, row.occurrenceMs, row.startsAt, row.endsAt, row.title, row.description, row.location);
				const davRows = await db
					.select({ id: calendarEvents.id, davObjectId: calendarEvents.davObjectId, recurrenceId: calendarEvents.recurrenceId, startsAt: calendarEvents.startsAt, endsAt: calendarEvents.endsAt, title: calendarEvents.title, description: calendarEvents.description, location: calendarEvents.location })
					.from(calendarEvents)
					.where(and(isNotNull(calendarEvents.davObjectId), ne(calendarEvents.davObjectId, calendarEvents.id), isNotNull(calendarEvents.recurrenceId), inArray(calendarEvents.davObjectId, chunk)));
				for (const row of davRows) {
					if (!row.davObjectId || !row.recurrenceId) continue;
					addOverride(row.davObjectId, row.recurrenceId.getTime(), row.startsAt, row.endsAt, row.title, row.description, row.location);
				}
			}
			for (const row of rows) {
				const event = row.event as unknown as typeof calendarEvents.$inferSelect;
				const due = dueReminderOccurrences(event, now, event.lastRemindedStart?.getTime() ?? 0, MAX_OCCURRENCES_PER_EVENT, overridesById.get(event.id));
				if (!due.length) continue;

				const newest = due[due.length - 1].start;
				const claimed = await db
					.update(calendarEvents)
					.set({ lastRemindedStart: newest })
					.where(and(
						eq(calendarEvents.id, event.id),
						or(isNull(calendarEvents.lastRemindedStart), sql`${calendarEvents.lastRemindedStart} < ${newest}`),
					))
					.returning({ id: calendarEvents.id });
				if (!claimed.length) continue;

				const zone = normalizeTimeZone(event.timeZone);
				for (const occurrence of due) {
					await sendPushContent(env, [event.userId], {
						title: (occurrence.title ?? event.title).slice(0, 180),
						body: formatReminderBody(occurrence.start, zone, occurrence.location ?? event.location),
						tag: `calendar:${event.id}:${occurrence.start.getTime()}`,
						url: "/calendar",
					});
				}
			}
			if (rows.length < REMINDER_BATCH) break;
			if (pageNumber >= MAX_REMINDER_PAGES) {
				console.warn(`Calendar reminders: stopped after ${MAX_REMINDER_PAGES * REMINDER_BATCH} events; later events were not checked this run`);
				break;
			}
			cursor = rows[rows.length - 1].event.id;
		}
	} catch (error) {
		// Before migrations 0078/0081 the reminder and calendar_enabled columns do not exist; nothing to remind about yet.
		if (!isMissingColumnError(error)) throw error;
	}
}
