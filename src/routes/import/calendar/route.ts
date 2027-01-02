import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { hasValidSessionMutationOrigin } from "@mailflare/plugin-sdk/host/lib/auth/origin";
import { authorizeCalendarRequest } from "@mailflare/plugin-sdk/host/lib/calendar/api-auth";
import { CalendarNotFoundError, createCalendar, deleteCalendar, listCalendars, storedCalendarIdForWrite } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { normalizeCalendarColor } from "@mailflare/plugin-sdk/host/lib/calendar/colors";
import { calendarSchemaState } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { importCalendarGroups, listOwnAddresses } from "../../../system/lib/calendar/import-store";
import { readCalendarImportBody } from "@mailflare/plugin-sdk/host/lib/calendar/import-store-utils";
import { recipientInviteTimeZone } from "@mailflare/plugin-sdk/host/lib/calendar/invite-store";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { RequestBodyTooLargeError } from "@mailflare/plugin-sdk/host/lib/http/errors";
import { readJsonBody } from "@mailflare/plugin-sdk/host/lib/http/request";
import { getRequestTimeZone } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { calendarErrorResponse, calendarForbiddenResponse, calendarKeyCanManageCalendars } from "../../calendar/calendars/utils";

/** The Takeout importer batches by 256 Ki characters (not bytes) per request; the hard limit is 1 MiB of bytes. */
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_NAME_BYTES = 255;

/** Calendar names are limited in UTF-8 bytes, so a long CJK file name is cut at a character boundary. */
function calendarNameFromFile(value: string): string {
	const encoder = new TextEncoder();
	let result = "";
	let bytes = 0;
	for (const character of value.trim()) {
		const size = encoder.encode(character).length;
		if (bytes + size > MAX_NAME_BYTES) break;
		result += character;
		bytes += size;
	}
	return result.trim() || "Calendar";
}

/** Imports the events of one Google Calendar .ics file, a few UIDs at a time. Safe to repeat: see importCalendarGroups. */
async function postHandler(request: Request) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:write");
	if (error) return error;
	if (!key && !hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	let body: unknown;
	try {
		body = await readJsonBody<unknown>(request, MAX_BODY_BYTES);
	} catch (caught) {
		return caught instanceof RequestBodyTooLargeError
			? NextResponse.json({ error: "Request body is too large" }, { status: 413 })
			: NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	const input = readCalendarImportBody(body);
	if (!input.value) return NextResponse.json({ error: input.error }, { status: 400 });
	const db = getDb(env);
	try {
		const state = await calendarSchemaState(env);
		let calendarId: string | null | undefined = input.value.calendarId;
		let useCalendarColor = false;
		let createdCalendar = false;
		if (input.value.newCalendar) {
			if (!calendarKeyCanManageCalendars(key)) return calendarForbiddenResponse();
			if (!state.multipleReady) return calendarErrorResponse("unavailable");
			// A repeated import into the same file finds the calendar it made before.
			const name = calendarNameFromFile(input.value.name);
			const existing = (await listCalendars(db, user.id)).find((calendar) => !calendar.isBase && calendar.name === name);
			if (existing) {
				calendarId = existing.id;
			} else {
				const created = await createCalendar(db, user.id, { name, color: normalizeCalendarColor(input.value.color) });
				if (!created.ok) return calendarErrorResponse(created.error);
				calendarId = created.calendar.id;
				createdCalendar = true;
			}
			useCalendarColor = true;
		} else if (calendarId !== undefined) {
			if (state.multipleReady) {
				try {
					calendarId = await storedCalendarIdForWrite(db, user.id, calendarId);
				} catch (caught) {
					if (caught instanceof CalendarNotFoundError) return calendarErrorResponse("notFound");
					throw caught;
				}
				// An existing target keeps its own colour instead of turning the chosen import swatch into every event's own colour.
				useCalendarColor = true;
			}
		}
		const summary = await importCalendarGroups(db, {
			userId: user.id,
			// The account's zone, else the zone of the user's own events, else the browser's.
			userZone: (await recipientInviteTimeZone(db, user.id)) ?? getRequestTimeZone(request),
			ownAddresses: await listOwnAddresses(db, user.id, user.email, input.value.googleAddress),
			color: normalizeCalendarColor(input.value.color),
			reminders: input.value.reminders,
			skipDeclined: input.value.skipDeclined,
			...(calendarId !== undefined ? { calendarId } : {}),
			useCalendarColor,
			groups: input.value.groups,
		});
		// A new calendar that received nothing (all UIDs existed, e.g. after a rename or a repeat import) must not stay empty.
		if (createdCalendar && calendarId && summary.imported === 0) {
			await deleteCalendar(db, user.id, calendarId, { mode: "delete-events" }, { maxEvents: 1 }).catch(() => undefined);
		}
		return NextResponse.json(summary);
	} catch (caught) {
		if (caught instanceof RequestBodyTooLargeError) return NextResponse.json({ error: caught.message }, { status: 413 });
		throw caught;
	}
}

export const POST = appGate("app-calendar", postHandler);
