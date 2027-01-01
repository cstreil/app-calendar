import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEvents, meetingLinks } from "@mailflare/plugin-sdk/host/db/schema";
import { calendarEventColumns, calendarEventUid, calendarMultipleReady, calendarSchemaReady, calendarStoredSentUid, previousCalendarOutboxUid } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { calendarSequenceGuardStatements, runCalendarBatch, updateCalendarEvent } from "@mailflare/plugin-sdk/host/lib/calendar/write-service";
import { normalizeCalendarRecipients } from "@mailflare/plugin-sdk/host/lib/calendar/invite-rules";
import { isUniqueConstraintError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { isEmailAppOn } from "@mailflare/plugin-sdk/host/lib/apps/mail-app";
import { readStoredAttendees } from "../../../../../system/lib/calendar/stored-attendees";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { authorizeCalendarRequest, calendarKeyCanSendInvitations } from "@mailflare/plugin-sdk/host/lib/calendar/api-auth";
import { createCalendarInvitation } from "@mailflare/plugin-sdk/host/lib/calendar/utils";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { ensureMeetingLink, holdMeetingInvites } from "@mailflare/plugin-sdk/host/lib/meetings/service";
import { planScheduling, deliverScheduling } from "../../../../../system/lib/calendar/scheduling";
import type { SchedulingPlan, SchedulingRefusal } from "../../../../../system/lib/calendar/scheduling-types";
import { MeetingError, withJoinLine } from "@mailflare/plugin-sdk/host/lib/meetings/utils";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import type { CalendarEventRouteParams } from "../types";

/**
 * Retries the room of an event whose first attempt failed, then sends the invitations that were held back. The same
 * request id is reused, so a room that the provider already made after a time-out is the one returned.
 */
async function postHandler(request: Request, { params }: CalendarEventRouteParams) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:write");
	if (error) return error;
	const { eventId } = await params;
	const input = (await readJsonObject<{ from?: string; mailboxId?: string | null }>(request)) ?? {};
	const db = getDb(env);
	const ready = await calendarSchemaReady(env);
	const multipleReady = ready && await calendarMultipleReady(env);
	const [event] = await db.select(calendarEventColumns(ready, multipleReady)).from(calendarEvents).where(and(eq(calendarEvents.id, eventId), eq(calendarEvents.userId, user.id))).limit(1) as unknown as (typeof calendarEvents.$inferSelect)[];
	if (!event) return NextResponse.json({ error: "Event not found" }, { status: 404 });
	const [meeting] = await db.select().from(meetingLinks).where(and(eq(meetingLinks.userId, user.id), eq(meetingLinks.eventId, event.id))).limit(1);
	if (!meeting) return NextResponse.json({ error: "This event did not ask for a video call" }, { status: 409 });
	if (meeting.status === "ready" || meeting.status === "cancelled") return NextResponse.json({ error: "This event already has its video call" }, { status: 409 });
	let link;
	try {
		link = await ensureMeetingLink(env, { userId: user.id, eventRef: event.id, requestId: meeting.requestId, title: event.title, startsAt: event.startsAt, endsAt: event.endsAt });
	} catch (cause) {
		if (!(cause instanceof MeetingError)) throw cause;
		return NextResponse.json({ error: cause.message, code: cause.code }, { status: cause.code === "provider_failed" ? 502 : 409 });
	}
	const description = withJoinLine(event.description, link.joinUrl);
	const attendees = normalizeCalendarRecipients(readStoredAttendees(event.attendees));
	const baseUid = (await calendarStoredSentUid(db, user.id, event.id)) ?? (await previousCalendarOutboxUid(db, user.id, event.id)) ?? calendarEventUid(event);
	const mailboxId = input.mailboxId ?? event.mailboxId;
	const allowedMailboxIds = key?.mailboxIds ?? null;
	const expectedSequence = event.eventSequence ?? 0;
	let inviteErrors: string[] = [];
	// Only invitations that were held back are sent here; ones already out are never sent twice.
	let plan: SchedulingPlan | SchedulingRefusal | null = null;
	if (meeting.invitesHeld && attendees.length && mailboxId && input.from) {
		if (!calendarKeyCanSendInvitations(key, mailboxId)) return NextResponse.json({ error: "Sending invitations requires mail send permission for this mailbox" }, { status: 403 });
		const file = createCalendarInvitation({ title: event.title, description, location: event.location, startsAt: event.startsAt, endsAt: event.endsAt, uid: baseUid, exactUid: true, allDay: event.allDay, timeZone: event.timeZone, organizer: input.from, attendees, sequence: expectedSequence, reminderMinutes: event.reminderMinutes, repeat: "none", repeatDays: [], repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null, excludedOccurrences: [], overrides: [] });
		plan = await planScheduling({
			userId: user.id,
			env,
			sendSchedulingMessages: true,
			allowedMailboxIds,
			changes: [{
				action: "create",
				eventId: event.id,
				before: null,
				after: null,
				messages: [{
					eventId: event.id, uid: baseUid, method: "REQUEST", sequence: expectedSequence, recipients: attendees,
					subject: `Invitation: ${event.title}`, text: description || `You are invited to ${event.title}.`,
					ics: new TextDecoder().decode(file), mailboxId, fromAddress: input.from,
				}],
			}],
			mailboxId,
			from: input.from,
		});
		if (plan && !plan.ok) {
			return NextResponse.json({ error: plan.setError.description ?? "The invitation could not be scheduled" }, { status: plan.setError.type === "forbidden" ? 403 : 422 });
		}
	}
	const statements: unknown[] = [];
	if (typeof (db as unknown as { batch?: unknown }).batch === "function") statements.push(...calendarSequenceGuardStatements(db, user.id, event.id, expectedSequence));
	await updateCalendarEvent(db, { id: event.id, userId: user.id }, { description }, { schemaReady: ready, existing: event, expectedSequence, batch: statements });
	if (plan?.ok) statements.push(...plan.statements);
	try {
		await runCalendarBatch(db, statements);
	} catch (error) {
		if (isUniqueConstraintError(error)) return NextResponse.json({ error: "This event changed. Reload and try again." }, { status: 409 });
		throw error;
	}
	if (plan?.ok) {
		const delivered = await deliverScheduling(env, plan.planId, { allowedMailboxIds });
		inviteErrors = delivered.failed.map((entry) => entry.recipient);
	}
	if (meeting.invitesHeld && !inviteErrors.length && (attendees.length === 0 || await isEmailAppOn(env))) await holdMeetingInvites(env, user.id, meeting.requestId, false);
	return NextResponse.json({ meeting: { status: "ready", joinUrl: link.joinUrl }, ...(inviteErrors.length ? { inviteErrors } : {}) });
}

export const POST = appGate("app-calendar", postHandler);
