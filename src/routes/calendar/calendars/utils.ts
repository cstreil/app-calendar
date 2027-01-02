import { NextResponse } from "next/server";
import type { ApiAuthResult } from "@mailflare/plugin-sdk/host/lib/api/key-auth-types";
import type { CalendarError } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";

/** Sessions and keys without a mailbox restriction may change calendars; mailbox-limited keys may only list. */
export function calendarKeyCanManageCalendars(key: ApiAuthResult | null): boolean {
	return !key || key.mailboxIds === null;
}

const ERROR_STATUS: Record<CalendarError, number> = {
	unavailable: 503,
	notFound: 404,
	destinationNotFound: 404,
	invalidInput: 400,
	invalidName: 400,
	invalidSlug: 400,
	slugTaken: 409,
	limitReached: 409,
	invalidColor: 400,
	invalidSortOrder: 400,
	cannotDeleteBase: 400,
	cannotDeleteDefault: 400,
	sameCalendar: 400,
};

const ERROR_TEXT: Record<CalendarError, string> = {
	unavailable: "Calendar changes are not available yet. Update the database first.",
	notFound: "Calendar not found.",
	destinationNotFound: "The destination calendar was not found.",
	invalidInput: "Invalid calendar data.",
	invalidName: "Enter a calendar name of at most 255 bytes.",
	invalidSlug: "Invalid calendar address.",
	slugTaken: "A calendar with this address already exists.",
	limitReached: "You can have at most 50 calendars.",
	invalidColor: "Choose a valid color.",
	invalidSortOrder: "Invalid calendar order.",
	cannotDeleteBase: "This calendar cannot be deleted.",
	cannotDeleteDefault: "The default calendar cannot be deleted.",
	sameCalendar: "Choose a different calendar.",
};

export function calendarErrorResponse(error: CalendarError): NextResponse {
	return NextResponse.json({ error: ERROR_TEXT[error], code: error }, { status: ERROR_STATUS[error] });
}

export function calendarForbiddenResponse(): NextResponse {
	return NextResponse.json(
		{ error: "Calendar changes need a signed-in session or an API key that is not limited to mailboxes.", code: "forbidden" },
		{ status: 403 },
	);
}
