import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEvents } from "@mailflare/plugin-sdk/host/db/schema";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { getCurrentUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import { hasValidSessionMutationOrigin } from "@mailflare/plugin-sdk/host/lib/auth/origin";
import { calendarAccessError } from "@mailflare/plugin-sdk/host/lib/calendar/api-auth";
import { listCalendars, type Calendar } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { calendarEventColumns, calendarMultipleReady, calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { readCalendarConfirmation } from "../../../system/lib/calendar/confirmation";
import { runCalendarTool } from "../../../tools/calendar-tools";
import { recordActivity } from "@mailflare/plugin-sdk/host/lib/activity/record";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";

type PreviewEvent = { id: string; title: string; repeats: boolean; startsAt: string; calendar?: string };

function calendarLookup(calendars: Calendar[]) {
	const base = calendars.find((calendar) => calendar.isBase) ?? calendars[0];
	const fallback = calendars.find((calendar) => calendar.isDefault) ?? base;
	const nameForStored = (storedId: string | null | undefined) => (storedId ? calendars.find((calendar) => calendar.id === storedId)?.name : base?.name) ?? fallback?.name;
	const resolve = (value: unknown): Calendar | undefined => {
		if (value === null) return base;
		if (typeof value !== "string" || !value.trim()) throw new Error("Calendar not found");
		const found = calendars.find((calendar) => calendar.id === value || calendar.jmapId === value || calendar.slug === value);
		if (!found) throw new Error("Calendar not found");
		return found;
	};
	return { base, fallback, nameForStored, resolve };
}

async function describe(env: CloudflareEnv, userId: string, name: string, input: unknown) {
	const db = getDb(env);
	const calendars = await listCalendars(db, userId);
	const lookups = calendarLookup(calendars);
	if (name === "create_event") {
		// Shown in full: attendees, repeat and text all come from the assistant.
		const event = input as { title: string; startsAt: string; repeat?: string; calendarId?: unknown };
		const target = typeof event.calendarId === "string" ? lookups.resolve(event.calendarId) : lookups.fallback;
		const changes: Record<string, unknown> = { ...(input as Record<string, unknown>), calendar: target?.name };
		delete changes.calendarId;
		return {
			action: "create",
			events: [{ id: "new", title: event.title, repeats: !!event.repeat && event.repeat !== "none", startsAt: event.startsAt, calendar: target?.name } satisfies PreviewEvent],
			changes: [changes],
		};
	}
	const body = input as { updates?: Array<Record<string, unknown> & { eventId: string; calendarId?: unknown }>; eventIds?: string[] };
	const updates = body.updates ?? [];
	const ids = updates.length ? updates.map((item) => item.eventId) : body.eventIds ?? [];
	const ready = await calendarSchemaReady(env);
	const multipleReady = ready && await calendarMultipleReady(env);
	const rows = ids.length
		? await db.select(calendarEventColumns(ready, multipleReady)).from(calendarEvents).where(and(eq(calendarEvents.userId, userId), inArray(calendarEvents.id, ids))) as unknown as Array<{ id: string; title: string; repeat: string; startsAt: Date; calendarId?: string | null }>
		: [];
	const updateByEvent = new Map(updates.map((item) => [item.eventId, item]));
	const previewUpdates = body.updates ? updates.map((item) => {
		const changes: Record<string, unknown> = { ...item };
		if (item.calendarId !== undefined) {
			const target = lookups.resolve(item.calendarId);
			changes.calendar = target?.name;
		}
		delete changes.calendarId;
		return changes;
	}) : null;
	const events: PreviewEvent[] = rows.map((row) => {
		const update = updateByEvent.get(row.id);
		const target = update?.calendarId !== undefined ? lookups.resolve(update.calendarId) : undefined;
		const calendar = target?.name ?? lookups.nameForStored(row.calendarId);
		return { id: row.id, title: row.title, repeats: row.repeat !== "none", startsAt: row.startsAt.toISOString(), calendar };
	});
	return { action: name === "delete_events" ? "delete" : "update", events, changes: previewUpdates };
}

/** Preview what an assistant asked to do to the calendar. */
async function getHandler(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const denied = calendarAccessError(user);
	if (denied) return denied;
	const confirmation = await readCalendarConfirmation(env, new URL(request.url).searchParams.get("token") ?? "", user.id);
	if (!confirmation) return Response.json({ error: "This request has expired or is not valid" }, { status: 404 });
	try {
		return Response.json(await describe(env, user.id, confirmation.name, confirmation.input));
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : "The change cannot be applied" }, { status: 409 });
	}
}

/** The signed-in user approves it; only now does the change run. */
async function postHandler(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const denied = calendarAccessError(user);
	if (denied) return denied;
	if (!hasValidSessionMutationOrigin(request)) return Response.json({ error: "Invalid origin" }, { status: 403 });
	const { token } = (await request.json().catch(() => ({}))) as { token?: string };
	const confirmation = await readCalendarConfirmation(env, token ?? "", user.id);
	if (!confirmation) return Response.json({ error: "This request has expired or is not valid" }, { status: 404 });
	try {
		const result = await runCalendarTool({ env, user, confirmed: true }, confirmation.name, confirmation.input);
		await recordActivity(env, { type: "ai.permission_granted", actorUserId: user.id, metadata: { tool: confirmation.name }, request });
		return Response.json(result);
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : "The change could not be applied" }, { status: 409 });
	}
}

export const GET = appGate("app-calendar", getHandler);
export const POST = appGate("app-calendar", postHandler);
