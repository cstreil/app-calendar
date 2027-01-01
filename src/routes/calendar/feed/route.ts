import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEventOverrides, calendarEvents, davCalendarObjects } from "@mailflare/plugin-sdk/host/db/schema";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { calendarEventColumns, calendarEventUid, calendarMultipleReady, calendarSchemaReady, ensureCalendarUidsForUser } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { authenticateApiKeyValue } from "@mailflare/plugin-sdk/host/lib/api/key-auth";
import { calendarAccessError } from "@mailflare/plugin-sdk/host/lib/calendar/api-auth";
import { buildCalendarFeed, type FeedOccurrenceOverride } from "../../../system/lib/calendar/feed";
import { chunkIds } from "../../../system/lib/calendar/chunks";
import { isOffCalendarResponse } from "@mailflare/plugin-sdk/host/lib/calendar/response-status";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";

/**
 * Read-only iCalendar subscription. Google Calendar, Outlook and Apple Calendar fetch a URL without
 * custom headers, so the API key (scope calendar:read) travels in the query string. Create a key that
 * has only that scope and revoke it from Settings to cut off the subscription.
 */
async function getHandler(request: Request) {
	const env = getEnv();
	const url = new URL(request.url);
	const key = await authenticateApiKeyValue(env, url.searchParams.get("key") ?? "");
	// A URL ends up in browser history, proxy logs and the subscribing service, so only a key that can do
	// nothing but read the calendar is accepted here (exact match: hasScope would also let a "*" key through). A mail, JMAP or write key in this position is refused.
	if (!key || key.scopes.length !== 1 || key.scopes[0] !== "calendar:read") return new Response("Unauthorized", { status: 401, headers: { "Cache-Control": "no-store" } });
	const denied = calendarAccessError(key.user);
	if (denied) return denied;
	await ensureCalendarUidsForUser(env, key.user.id, { token: request });
	const db = getDb(env);
	const ready = await calendarSchemaReady(env);
	const multipleReady = ready && await calendarMultipleReady(env);
	const rows = await db
		.select({ event: calendarEventColumns(ready, multipleReady), objectUid: davCalendarObjects.uid })
		.from(calendarEvents)
		.leftJoin(davCalendarObjects, eq(davCalendarObjects.id, calendarEvents.id))
		.where(and(eq(calendarEvents.userId, key.user.id), or(isNull(calendarEvents.davObjectId), eq(calendarEvents.davObjectId, calendarEvents.id))))
		.orderBy(calendarEvents.startsAt);
	// Invitations still waiting for an answer, and declined or cancelled events, are not on the calendar, so other apps do not see them.
	const visible = rows
		.filter(({ event }) => !isOffCalendarResponse((event as { responseStatus?: string | null }).responseStatus))
		.map(({ event, objectUid }) => {
			const row = event as typeof calendarEvents.$inferSelect;
			return { ...row, repeat: row.repeat, uid: calendarEventUid(row, objectUid) };
		});
	const overrides = new Map<string, FeedOccurrenceOverride[]>();
	const visibleIds = new Set(visible.map((event) => event.id));
	if (visible.length) {
		for (const chunk of chunkIds(visible.map((event) => event.id))) {
			const rows = await db.select().from(calendarEventOverrides).where(inArray(calendarEventOverrides.eventId, chunk));
			for (const row of rows) {
				const list = overrides.get(row.eventId) ?? [];
				list.push({ occurrenceMs: row.occurrenceMs, startsAt: row.startsAt, endsAt: row.endsAt, title: row.title, description: row.description, location: row.location });
				overrides.set(row.eventId, list);
			}
		}
		// CalDAV override rows (dav_object_id pointing at the series master) are part of the master's
		// resource body, not standalone events: fold them into RECURRENCE-ID VEVENTs of the master.
		const davRows = await db
			.select({ event: calendarEventColumns(ready, multipleReady) })
			.from(calendarEvents)
			.where(and(eq(calendarEvents.userId, key.user.id), isNotNull(calendarEvents.davObjectId)))
			.orderBy(calendarEvents.startsAt);
		for (const { event } of davRows) {
			const row = event as typeof calendarEvents.$inferSelect;
			if (!row.davObjectId || row.davObjectId === row.id || !row.recurrenceId || !visibleIds.has(row.davObjectId)) continue;
			if (isOffCalendarResponse(row.responseStatus)) continue;
			const list = overrides.get(row.davObjectId) ?? [];
			list.push({ occurrenceMs: row.recurrenceId.getTime(), startsAt: row.startsAt, endsAt: row.endsAt, title: row.title, description: row.description, location: row.location, ignoreExcluded: true });
			overrides.set(row.davObjectId, list);
		}
	}
	const body = buildCalendarFeed(visible, { name: "Mailflare" }, overrides);
	return new Response(body, { headers: { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'inline; filename="mailflare.ics"', "Cache-Control": "private, max-age=300", "X-Robots-Tag": "noindex" } });
}

export const GET = appGate("app-calendar", getHandler);
