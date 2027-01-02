import { recordEventSaved } from "../../../system/lib/calendar/activity";
import { and, eq, gte, inArray, lt, ne, or } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEventOverrides, calendarEvents, calendarOccurrenceResponses } from "@mailflare/plugin-sdk/host/db/schema";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { newId } from "@mailflare/plugin-sdk/host/lib/ids";
import { assertInviteesAllowed } from "@mailflare/plugin-sdk/host/lib/deliverability/suppression";
import { SuppressedRecipientError, suppressedRecipientBody } from "@mailflare/plugin-sdk/host/lib/deliverability/suppression-utils";
import { planScheduling, deliverScheduling } from "../../../system/lib/calendar/scheduling";
import { inviteStatusesForEvents } from "../../../system/lib/calendar/outbox";
import { buildParticipantsJson, calendarEventColumns, calendarMultipleReady, calendarSchemaReady, defaultCalendarUid } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { CalendarNotFoundError, storedCalendarIdForWrite } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { insertCalendarEvent, runCalendarBatch } from "@mailflare/plugin-sdk/host/lib/calendar/write-service";
import { normalizeCalendarRecipients } from "@mailflare/plugin-sdk/host/lib/calendar/invite-rules";
import { normalizeReminderMinutes } from "@mailflare/plugin-sdk/host/lib/calendar/reminder-utils";
import { DEFAULT_REPEAT_DAYS, normalizeCalendarRepeat, normalizeCalendarRepeatDays, normalizeRepeatInterval, normalizeRepeatWeek, normalizeRepeatWeekday } from "@mailflare/plugin-sdk/host/lib/calendar/recurrence";
import { parseRepeatUntil } from "../../../system/lib/calendar/repeat-fields";
import type { CalendarEventInput } from "./types";
import { parseEventRange, storedEventColor } from "./utils";
import { getRequestTimeZone, normalizeTimeZone } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { chunkIds } from "../../../system/lib/calendar/chunks";
import { authorizeCalendarRequest, calendarKeyCanSendInvitations } from "@mailflare/plugin-sdk/host/lib/calendar/api-auth";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { ensureMeetingLink, findMeetingByRequest, holdMeetingInvites, type MeetingLink } from "@mailflare/plugin-sdk/host/lib/meetings/service";
import { MeetingError, withJoinLine } from "@mailflare/plugin-sdk/host/lib/meetings/utils";

async function getHandler(request: Request) {
	const env = getEnv();
	const { user, error } = await authorizeCalendarRequest(env, request, "calendar:read");
	if (error) return error;
	const range = parseEventRange(new URL(request.url).searchParams);
	if (!range) return NextResponse.json({ error: "Enter a valid calendar range with the end after the start" }, { status: 400 });
	const { start, end } = range;
	const db = getDb(env);
	const ready = await calendarSchemaReady(env);
	const multipleReady = ready && await calendarMultipleReady(env);
	const events = await db.select(calendarEventColumns(ready, multipleReady)).from(calendarEvents)
		.where(and(
			eq(calendarEvents.userId, user.id),
			lt(calendarEvents.startsAt, end),
			or(gte(calendarEvents.endsAt, start), ne(calendarEvents.repeat, "none")),
		))
		.orderBy(calendarEvents.startsAt);
	// Additive occurrence data for the expanders: moved/extra occurrences and per-occurrence guest replies.
	const overrides: Record<string, Array<{ occurrenceMs: number; startsAt: Date; endsAt: Date; title: string | null; description: string | null; location: string | null }>> = {};
	const occurrenceResponses: Record<string, Array<{ occurrenceMs: number; guest: string; status: string }>> = {};
	if (events.length) {
		const ids = events.map((event) => event.id);
		const overrideRows: Array<{ eventId: string; occurrenceMs: number; startsAt: Date; endsAt: Date; title: string | null; description: string | null; location: string | null }> = [];
		const responseRows: Array<{ eventId: string; occurrenceMs: number; guest: string; status: string }> = [];
		for (const chunk of chunkIds(ids)) {
			const [chunkOverrides, chunkResponses] = await Promise.all([
				db.select().from(calendarEventOverrides).where(inArray(calendarEventOverrides.eventId, chunk)),
				db.select().from(calendarOccurrenceResponses).where(inArray(calendarOccurrenceResponses.eventId, chunk)),
			]);
			overrideRows.push(...chunkOverrides);
			responseRows.push(...chunkResponses);
		}
		for (const row of overrideRows) (overrides[row.eventId] ??= []).push({ occurrenceMs: row.occurrenceMs, startsAt: row.startsAt, endsAt: row.endsAt, title: row.title, description: row.description, location: row.location });
		for (const row of responseRows) {
			// occurrence_ms 0 is the private per-guest ordering row for whole-series answers, not an occurrence.
			if (row.occurrenceMs > 0) (occurrenceResponses[row.eventId] ??= []).push({ occurrenceMs: row.occurrenceMs, guest: row.guest, status: row.status });
		}
	}
	const inviteStatuses = await inviteStatusesForEvents(db, events as Array<{ id: string; extra?: string | null }>);
	return NextResponse.json({
		events: events.map((event) => ({ ...event, inviteStatuses: inviteStatuses[event.id] ?? {} })),
		overrides,
		occurrenceResponses,
		inviteStatuses,
	});
}

async function postHandler(request: Request) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:write");
	if (error) return error;
	const input = await readJsonObject<CalendarEventInput>(request);
	if (!input) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
	const startsAt = new Date(input.startsAt);
	const endsAt = new Date(input.endsAt);
	if (!input.title?.trim() || Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt) return NextResponse.json({ error: "Enter a title and valid event times" }, { status: 400 });
	const repeat = normalizeCalendarRepeat(input.repeat);
	const repeatDays = repeat === "weekdays" ? normalizeCalendarRepeatDays(input.repeatDays ?? DEFAULT_REPEAT_DAYS) : [];
	if (repeat === "weekdays" && repeatDays.length === 0) return NextResponse.json({ error: "Choose at least one weekday" }, { status: 400 });
	const repeatInterval = repeat === "weekdays" ? 1 : normalizeRepeatInterval(input.repeatInterval);
	const repeatWeekday = normalizeRepeatWeekday(input.repeatWeekday);
	const repeatWeek = normalizeRepeatWeek(input.repeatWeek);
	const parsedUntil = parseRepeatUntil(input.repeatUntil);
	if (parsedUntil === "invalid" || (parsedUntil && parsedUntil <= startsAt)) return NextResponse.json({ error: "Choose an end date after the event starts" }, { status: 400 });
	const repeatUntil = repeat === "none" ? null : parsedUntil ?? null;
	if (repeat !== "monthly" && (repeatWeekday != null || repeatWeek != null)) return NextResponse.json({ error: "Weekday repeats are only valid for monthly events" }, { status: 400 });
	if (repeat === "monthly" && (repeatWeekday == null) !== (repeatWeek == null)) return NextResponse.json({ error: "Set both a weekday and a week for this repeat" }, { status: 400 });
	// A listed-days repeat steps day by day, so its interval is always 1. One shared normaliser with the planner.
	const attendees = normalizeCalendarRecipients(input.attendees ?? []);
	if (attendees.length && input.mailboxId && !calendarKeyCanSendInvitations(key, input.mailboxId)) return NextResponse.json({ error: "Sending invitations requires mail send permission for this mailbox" }, { status: 403 });
	if (attendees.length && input.mailboxId) {
		// Before the event is stored: a refused invitation leaves nothing behind, so a retry cannot duplicate it.
		try {
			await assertInviteesAllowed(env, { userId: user.id, mailboxId: input.mailboxId, from: input.from ?? "", attendees });
		} catch (error) {
			if (error instanceof SuppressedRecipientError) return NextResponse.json(suppressedRecipientBody(error), { status: 422 });
			throw error;
		}
	}
	const db = getDb(env);
	const schemaReady = await calendarSchemaReady(env);
	const multipleReady = schemaReady && await calendarMultipleReady(env);
	if (input.calendarId !== undefined && input.calendarId !== null && typeof input.calendarId !== "string") return NextResponse.json({ error: "Invalid calendar", code: "invalidInput" }, { status: 400 });
	if (input.useCalendarColor !== undefined && typeof input.useCalendarColor !== "boolean") return NextResponse.json({ error: "Invalid calendar colour choice", code: "invalidInput" }, { status: 400 });
	let targetCalendarId: string | null | undefined;
	if (multipleReady && input.calendarId !== undefined) {
		try {
			targetCalendarId = await storedCalendarIdForWrite(db, user.id, input.calendarId);
		} catch (caught) {
			if (caught instanceof CalendarNotFoundError) return NextResponse.json({ error: "Calendar not found", code: "notFound" }, { status: 404 });
			throw caught;
		}
	}
	// The flag records that the caller chose a colour; it is never guessed from the stored value.
	const useCalendarColor = multipleReady
		? typeof input.useCalendarColor === "boolean" ? input.useCalendarColor : input.color === undefined
		: undefined;
	// A room for the event (Video Calls). Done before the event is stored, under a request id that survives retries.
	let eventId = newId("evt");
	let meeting: MeetingLink | null = null;
	let meetingFailure: string | null = null;
	if (input.videoCall === true) {
		if (!input.requestId) return NextResponse.json({ error: "requestId is required with videoCall" }, { status: 400 });
		const earlier = await findMeetingByRequest(env, user.id, input.requestId);
		if (earlier) {
			// A retry after a time-out: the event may already exist, and then it is the answer.
			const retryReady = await calendarSchemaReady(env);
			const retryMultipleReady = retryReady && await calendarMultipleReady(env);
			const [existing] = await getDb(env).select(calendarEventColumns(retryReady, retryMultipleReady)).from(calendarEvents).where(and(eq(calendarEvents.id, earlier.eventId), eq(calendarEvents.userId, user.id))).limit(1);
			if (existing) return NextResponse.json({ event: existing, meeting: { status: earlier.status, joinUrl: earlier.joinUrl } });
			eventId = earlier.eventId;
		}
		try {
			meeting = await ensureMeetingLink(env, { userId: user.id, eventRef: eventId, requestId: input.requestId, title: input.title.trim(), startsAt, endsAt });
			eventId = meeting.eventId;
		} catch (error) {
			if (!(error instanceof MeetingError)) throw error;
			// Nothing stored yet: an app that is off or a provider that is not chosen is the caller's to fix first.
			if (error.code !== "provider_failed") return NextResponse.json({ error: error.message, code: error.code }, { status: error.code === "bad_request" ? 400 : 409 });
			meetingFailure = error.message;
		}
	}
	const description = meeting ? withJoinLine(input.description?.trim() ?? "", meeting.joinUrl) : input.description?.trim() ?? "";
	const organizer = input.from?.trim() || null;
	const event = { id: eventId, userId: user.id, mailboxId: input.mailboxId ?? null, title: input.title.trim(), description, location: input.location?.trim() ?? "", attendees: JSON.stringify(attendees), color: storedEventColor(input.color), repeat, repeatDays: JSON.stringify(repeatDays), repeatAnchorDay: repeat === "monthly" && Number.isInteger(input.repeatAnchorDay) && input.repeatAnchorDay! >= 1 && input.repeatAnchorDay! <= 31 ? input.repeatAnchorDay : null, repeatInterval, repeatWeekday, repeatWeek, repeatUntil, allDay: input.allDay === true, eventSequence: 0, reminderMinutes: normalizeReminderMinutes(input.reminderMinutes), startsAt, endsAt, ...(multipleReady ? { calendarId: targetCalendarId, useCalendarColor } : {}) };
	const savedEvent = {
		...event,
		timeZone: input.timeZone ? normalizeTimeZone(input.timeZone) : getRequestTimeZone(request, user.timeZone),
		uid: defaultCalendarUid(eventId),
		organizer,
		participants: buildParticipantsJson({ organizer, attendees, attendeeResponses: null }),
	};
	const holdInvites = meetingFailure !== null && input.sendWithoutVideo !== true;
	const planned = attendees.length && input.mailboxId && !holdInvites
		? await planScheduling({
			userId: user.id,
			env,
			sendSchedulingMessages: true,
			changes: [{
				action: "create",
				eventId: event.id,
				before: null,
				after: { ...savedEvent, fromAddress: input.from ?? null, excludedOccurrences: "[]", overrides: [], eventSequence: 0 },
			}],
			mailboxId: input.mailboxId,
			from: input.from ?? null,
			allowedMailboxIds: key?.mailboxIds ?? null,
		})
		: null;
	if (planned && !planned.ok) {
		return NextResponse.json({ error: planned.setError.description ?? "The invitation could not be scheduled" }, { status: planned.setError.type === "forbidden" ? 403 : 422 });
	}
	const statements: unknown[] = [];
	const inserted = await insertCalendarEvent(db, user.id, savedEvent, { schemaReady, multipleReady, batch: statements });
	if (planned?.ok) statements.push(...planned.statements);
	// The event row and its outbox rows commit or roll back together.
	await runCalendarBatch(db, statements);
	await recordEventSaved(env, user.id, event.id, null, savedEvent.attendees, request);
	let inviteErrors: string[] = [];
	// Invitations go out once the link is saved. After a failed room they wait for a retry, unless the caller said to go without.
	if (holdInvites && attendees.length && input.mailboxId && input.requestId) await holdMeetingInvites(env, user.id, input.requestId, true);
	if (planned?.ok) {
		const delivered = await deliverScheduling(env, planned.planId, { allowedMailboxIds: key?.mailboxIds ?? null });
		inviteErrors = delivered.failed.map((entry) => entry.recipient);
	}
	const responseEvent = multipleReady ? { ...savedEvent, calendarId: inserted.calendarId ?? null, useCalendarColor: inserted.useCalendarColor ?? true } : savedEvent;
	return NextResponse.json({
		event: responseEvent,
		...(inviteErrors.length ? { inviteErrors } : {}),
		...(input.videoCall === true ? { meeting: meeting ? { status: "ready", joinUrl: meeting.joinUrl } : { status: "failed", error: meetingFailure, invitationsHeld: holdInvites } } : {}),
	});
}

export const GET = appGate("app-calendar", getHandler);
export const POST = appGate("app-calendar", postHandler);
