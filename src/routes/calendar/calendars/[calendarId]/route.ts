import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { authorizeCalendarRequest } from "@mailflare/plugin-sdk/host/lib/calendar/api-auth";
import {
	deleteCalendar,
	setDefaultCalendar,
	updateCalendar,
	type CalendarDeleteMode,
	type CalendarError,
} from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { calendarSchemaState } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { cancelMeetingsForEvents } from "@mailflare/plugin-sdk/host/lib/meetings/service";
import { recordEventsDeleted } from "../../../../system/lib/calendar/activity";
import { calendarErrorResponse, calendarForbiddenResponse, calendarKeyCanManageCalendars } from "../utils";

type CalendarRouteParams = { params: Promise<{ calendarId: string }> };

/**
 * Events per delete request. One page runs a fixed number of statements and meeting queries, so a request stays
 * inside D1's query budget; the client calls again with the same body until `done` is true.
 */
const DELETE_PAGE = 50;

async function patchHandler(request: Request, { params }: CalendarRouteParams) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:write");
	if (error) return error;
	if (!calendarKeyCanManageCalendars(key)) return calendarForbiddenResponse();
	const { calendarId } = await params;
	const state = await calendarSchemaState(env);
	if (!state.multipleReady) return calendarErrorResponse("unavailable");
	const body = await readJsonObject<Record<string, unknown>>(request);
	if (!body) return NextResponse.json({ error: "Invalid JSON body", code: "invalidInput" }, { status: 400 });
	const db = getDb(env);
	if (body.isDefault !== undefined) {
		if (body.isDefault !== true || Object.keys(body).some((name) => name !== "isDefault")) {
			return calendarErrorResponse("invalidInput");
		}
		const result = await setDefaultCalendar(db, user.id, calendarId);
		if (!result.ok) return calendarErrorResponse(result.error);
		return NextResponse.json({ calendar: result.calendar });
	}
	const patch = {
		...(body.name !== undefined ? { name: body.name as string } : {}),
		...(body.description !== undefined ? { description: body.description as string | null } : {}),
		...(body.color !== undefined ? { color: body.color as string | null } : {}),
		...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder as number | null } : {}),
		...(body.isVisible !== undefined ? { isVisible: body.isVisible as boolean } : {}),
		...(body.inAvailability !== undefined ? { inAvailability: body.inAvailability as boolean } : {}),
	};
	if (!Object.keys(patch).length) return calendarErrorResponse("invalidInput");
	const result = await updateCalendar(db, user.id, calendarId, patch);
	if (!result.ok) return calendarErrorResponse(result.error);
	return NextResponse.json({ calendar: result.calendar });
}

async function deleteHandler(request: Request, { params }: CalendarRouteParams) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:write");
	if (error) return error;
	if (!calendarKeyCanManageCalendars(key)) return calendarForbiddenResponse();
	const { calendarId } = await params;
	const state = await calendarSchemaState(env);
	if (!state.multipleReady) return calendarErrorResponse("unavailable");
	let raw: unknown;
	try {
		raw = await request.json();
	} catch {
		raw = null;
	}
	const body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
	if (!body) return calendarErrorResponse("invalidInput");
	let mode: CalendarDeleteMode;
	if (body.mode === "delete" || body.mode === "delete-events") {
		mode = { mode: "delete-events" };
	} else if (body.mode === "move") {
		if (typeof body.targetId !== "string" || !body.targetId.trim()) return calendarErrorResponse("invalidInput");
		mode = { mode: "move", toCalendarId: body.targetId };
	} else {
		return calendarErrorResponse("invalidInput");
	}
	const db = getDb(env);
	const result = await deleteCalendar(db, user.id, calendarId, mode, {
		maxEvents: DELETE_PAGE,
		// Runs before the page's rows are removed: a request that dies after this keeps the rows, so the retry logs and
		// closes the same rooms again instead of losing them. The provider calls and IDs are bounded to one page.
		beforeDelete: async (events) => {
			await recordEventsDeleted(env, user.id, events, request);
			await cancelMeetingsForEvents(env, user.id, events.map((event) => event.id));
		},
	});
	if (!result.ok) return calendarErrorResponse(result.error);
	if (result.done) return NextResponse.json({ ok: true, done: true, deleted: result.deleted, moved: result.moved });
	if (result.deleted === 0 && result.moved === 0) {
		const race: CalendarError = "cannotDeleteDefault";
		return NextResponse.json({ error: "The calendar could not be deleted. It may now be the default calendar.", code: race }, { status: 409 });
	}
	return NextResponse.json({ ok: true, done: false, deleted: result.deleted, moved: result.moved });
}

export const PATCH = appGate("app-calendar", patchHandler);
export const DELETE = appGate("app-calendar", deleteHandler);
