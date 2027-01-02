import { and, eq, isNull, or, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb, type AppDatabase } from "@mailflare/plugin-sdk/host/db";
import { calendarEvents } from "@mailflare/plugin-sdk/host/db/schema";
import { authorizeCalendarRequest } from "@mailflare/plugin-sdk/host/lib/calendar/api-auth";
import { hasScope } from "@mailflare/plugin-sdk/host/lib/api/key-auth";
import { createCalendar, listCalendars, type Calendar } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { calendarSchemaState } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { calendarErrorResponse, calendarForbiddenResponse, calendarKeyCanManageCalendars } from "./utils";

const MASTER_EVENTS = and(
	or(isNull(calendarEvents.davObjectId), eq(calendarEvents.davObjectId, calendarEvents.id)),
	isNull(calendarEvents.recurrenceId),
);

async function eventCounts(db: AppDatabase, userId: string, calendars: Calendar[], multipleReady: boolean): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	const base = calendars.find((calendar) => calendar.isBase);
	if (!base) return counts;
	if (!multipleReady) {
		const [row] = await db
			.select({ count: sql<number>`count(*)` })
			.from(calendarEvents)
			.where(and(eq(calendarEvents.userId, userId), MASTER_EVENTS));
		counts.set(base.id, Number(row?.count ?? 0));
		return counts;
	}
	const rows = await db
		.select({ calendarId: calendarEvents.calendarId, count: sql<number>`count(*)` })
		.from(calendarEvents)
		.where(and(eq(calendarEvents.userId, userId), MASTER_EVENTS))
		.groupBy(calendarEvents.calendarId);
	const further = new Set(calendars.filter((calendar) => !calendar.isBase).map((calendar) => calendar.id));
	let baseCount = 0;
	for (const row of rows) {
		const count = Number(row.count ?? 0);
		if (row.calendarId && further.has(row.calendarId)) counts.set(row.calendarId, (counts.get(row.calendarId) ?? 0) + count);
		else baseCount += count;
	}
	counts.set(base.id, baseCount);
	return counts;
}

async function getHandler(request: Request) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:read");
	if (error) return error;
	const db = getDb(env);
	const state = await calendarSchemaState(env);
	const calendars = await listCalendars(db, user.id);
	const counts = await eventCounts(db, user.id, calendars, state.multipleReady);
	return NextResponse.json({
		calendars: calendars.map((calendar) => ({ ...calendar, eventCount: counts.get(calendar.id) ?? 0 })),
		canManage: state.multipleReady && calendarKeyCanManageCalendars(key) && (!key || hasScope(key.scopes, "calendar:write")),
	});
}

async function postHandler(request: Request) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:write");
	if (error) return error;
	if (!calendarKeyCanManageCalendars(key)) return calendarForbiddenResponse();
	const body = await readJsonObject<Record<string, unknown>>(request);
	if (!body) return NextResponse.json({ error: "Invalid JSON body", code: "invalidInput" }, { status: 400 });
	const result = await createCalendar(getDb(env), user.id, {
		name: body.name as string,
		...(body.slug !== undefined ? { slug: body.slug as string | null } : {}),
		...(body.color !== undefined ? { color: body.color as string | null } : {}),
		...(body.description !== undefined ? { description: body.description as string | null } : {}),
		...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder as number | null } : {}),
		...(body.isVisible !== undefined ? { isVisible: body.isVisible as boolean } : {}),
		...(body.inAvailability !== undefined ? { inAvailability: body.inAvailability as boolean } : {}),
	});
	if (!result.ok) return calendarErrorResponse(result.error);
	return NextResponse.json({ calendar: { ...result.calendar, eventCount: 0 } }, { status: 201 });
}

export const GET = appGate("app-calendar", getHandler);
export const POST = appGate("app-calendar", postHandler);
