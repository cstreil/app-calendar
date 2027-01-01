import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEventOverrides, calendarEvents } from "@mailflare/plugin-sdk/host/db/schema";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { createCalendarInvitation } from "@mailflare/plugin-sdk/host/lib/calendar/utils";
import { calendarEventColumns, calendarEventUid, calendarMultipleReady, calendarSchemaReady, calendarStoredSentUid, previousCalendarOutboxUid } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { normalizeCalendarRecipient, normalizeCalendarRecipients } from "@mailflare/plugin-sdk/host/lib/calendar/invite-rules";
import { calendarEventIsOrigin } from "@mailflare/plugin-sdk/host/lib/calendar/origin";
import { listOwnAddresses } from "@mailflare/plugin-sdk/host/lib/calendar/invite-store";
import { parseCalendarRepeatDays, parseExcludedOccurrences, parseCalendarOccurrenceId } from "@mailflare/plugin-sdk/host/lib/calendar/recurrence";
import { normalizeRepeatInterval } from "@mailflare/plugin-sdk/host/lib/calendar/recurrence";
import { runCalendarBatch } from "@mailflare/plugin-sdk/host/lib/calendar/write-service";
import { authorizeCalendarRequest, calendarKeyCanSendInvitations } from "@mailflare/plugin-sdk/host/lib/calendar/api-auth";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { isMissingColumnError, isMissingTableError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { readStoredAttendees } from "../../../../../system/lib/calendar/stored-attendees";
import { planScheduling, deliverScheduling } from "../../../../../system/lib/calendar/scheduling";
import { inviteStatusesForEvents, nextOutboxRevision, parseInviteStatuses } from "../../../../../system/lib/calendar/outbox";
import type { SchedulingPlan, SchedulingRefusal } from "../../../../../system/lib/calendar/scheduling-types";
import type { CalendarEventRouteParams } from "../types";

type ResendInput = { recipient?: string; from?: string; mailboxId?: string | null; confirmUnknown?: boolean };

/**
 * Sends one guest's current invitation again after a refused/expired/unknown delivery. Unknown needs an explicit
 * confirmUnknown flag; the retry gets a fresh outbox revision so it never reuses the failed row.
 */
async function postHandler(request: Request, { params }: CalendarEventRouteParams) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:write");
	if (error) return error;
	const { eventId } = await params;
	const occurrence = parseCalendarOccurrenceId(eventId);
	const input = (await readJsonObject<ResendInput>(request)) ?? {};
	const recipient = normalizeCalendarRecipient(input.recipient);
	if (!recipient) return NextResponse.json({ error: "Choose a guest to send the invitation to again" }, { status: 400 });
	const db = getDb(env);
	const ready = await calendarSchemaReady(env);
	const multipleReady = ready && await calendarMultipleReady(env);
	const [event] = await db.select(calendarEventColumns(ready, multipleReady)).from(calendarEvents)
		.where(and(eq(calendarEvents.id, occurrence?.seriesId ?? eventId), eq(calendarEvents.userId, user.id))).limit(1) as unknown as (typeof calendarEvents.$inferSelect)[];
	if (!event) return NextResponse.json({ error: "Event not found" }, { status: 404 });
	if (!ready) return NextResponse.json({ error: "Retrying invitations requires the calendar update" }, { status: 409 });
	let ownAddresses: Set<string>;
	try { ownAddresses = await listOwnAddresses(db, user.id); } catch (cause) {
		if (cause instanceof TypeError || isMissingTableError(cause) || isMissingColumnError(cause)) ownAddresses = new Set();
		else throw cause;
	}
	if (!calendarEventIsOrigin(event, ownAddresses)) return NextResponse.json({ error: "Only invitations you sent can be sent again" }, { status: 409 });
	const attendees = normalizeCalendarRecipients(readStoredAttendees(event.attendees));
	const recipientLower = recipient.toLowerCase();
	if (!attendees.some((entry) => entry.toLowerCase() === recipientLower)) return NextResponse.json({ error: "This guest is not on the event" }, { status: 400 });
	const statuses = (await inviteStatusesForEvents(db, [event]))[event.id] ?? {};
	const status = statuses[recipientLower];
	if (!status || status.state === "sent" || status.state === "pending") {
		return NextResponse.json({ error: "This invitation does not need to be sent again" }, { status: 409 });
	}
	if (status.state === "unknown" && input.confirmUnknown !== true) {
		return NextResponse.json({ error: "Delivery could not be confirmed. Confirm sending the invitation again.", code: "confirmUnknown" }, { status: 409 });
	}
	const mailboxId = input.mailboxId ?? event.mailboxId ?? null;
	if (!mailboxId) return NextResponse.json({ error: "Choose a mailbox to send from" }, { status: 409 });
	if (!calendarKeyCanSendInvitations(key, mailboxId)) return NextResponse.json({ error: "Sending invitations requires mail send permission for this mailbox" }, { status: 403 });
	const fromAddress = normalizeCalendarRecipient(input.from ?? event.organizer ?? user.email ?? "") ?? event.organizer ?? user.email ?? "";
	if (!fromAddress) return NextResponse.json({ error: "Choose an address to send from" }, { status: 400 });
	const baseUid = (await calendarStoredSentUid(db, user.id, event.id)) ?? (await previousCalendarOutboxUid(db, user.id, event.id)) ?? calendarEventUid(event);
	const sequence = event.eventSequence ?? 0;
	const revision = await nextOutboxRevision(db, { userId: user.id, eventId: event.id, uid: baseUid, method: "REQUEST", recipient, recurrenceId: "", sequence });
	const storedOverrides = await db.select().from(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, event.id));
	const icsAttendees = attendees.filter((entry) => entry.toLowerCase() !== fromAddress.toLowerCase());
	const file = createCalendarInvitation({
		title: event.title, description: event.description, location: event.location,
		startsAt: event.startsAt, endsAt: event.endsAt, uid: baseUid, exactUid: true,
		allDay: event.allDay, timeZone: event.timeZone, organizer: fromAddress, attendees: icsAttendees,
		method: "REQUEST", sequence, reminderMinutes: event.reminderMinutes,
		repeat: event.repeat, rrule: event.rrule, repeatDays: parseCalendarRepeatDays(event.repeatDays),
		repeatAnchorDay: event.repeatAnchorDay, repeatUntil: event.repeatUntil,
		repeatInterval: event.repeat === "weekdays" ? 1 : normalizeRepeatInterval(event.repeatInterval),
		repeatWeekday: event.repeatWeekday, repeatWeek: event.repeatWeek,
		excludedOccurrences: parseExcludedOccurrences(event.excludedOccurrences),
		overrides: storedOverrides.map((row) => ({ recurrenceId: new Date(row.occurrenceMs), startsAt: row.startsAt, endsAt: row.endsAt, title: row.title, description: row.description, location: row.location })),
	});
	const subject = sequence > 0 ? `Updated invitation: ${event.title}` : `Invitation: ${event.title}`;
	const text = event.description || (sequence > 0 ? `This event has been updated: ${event.title}.` : `You are invited to ${event.title}.`);
	const allowedMailboxIds = key?.mailboxIds ?? null;
	const plan = await planScheduling({
		userId: user.id,
		env,
		sendSchedulingMessages: true,
		allowedMailboxIds,
		changes: [{
			action: "update",
			eventId: event.id,
			before: null,
			after: null,
			messages: [{
				eventId: event.id, uid: baseUid, method: "REQUEST", sequence, revision, recipients: [recipient],
				subject, text, ics: new TextDecoder().decode(file), mailboxId, fromAddress,
			}],
		}],
		mailboxId,
		from: fromAddress,
	}) as SchedulingPlan | SchedulingRefusal;
	if (!plan.ok) return NextResponse.json({ error: plan.setError.description ?? "The invitation could not be scheduled" }, { status: plan.setError.type === "forbidden" ? 403 : 422 });
	let extra: Record<string, unknown> = {};
	if (event.extra) {
		try {
			const parsed = JSON.parse(event.extra) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) extra = parsed as Record<string, unknown>;
		} catch { extra = {}; }
	}
	const pendingStatuses = parseInviteStatuses(event.extra);
	pendingStatuses[recipientLower] = { state: "pending", sequence, revision, updatedAt: Date.now() };
	extra.inviteStatus = pendingStatuses;
	const statements: unknown[] = [
		db.update(calendarEvents).set({ extra: JSON.stringify(extra) }).where(and(eq(calendarEvents.id, event.id), eq(calendarEvents.userId, user.id))),
		...plan.statements,
	];
	await runCalendarBatch(db, statements);
	const delivered = await deliverScheduling(env, plan.planId, { allowedMailboxIds });
	const inviteErrors = delivered.failed.map((entry) => entry.recipient);
	return NextResponse.json({
		ok: delivered.delivered.length > 0,
		delivered: delivered.delivered,
		...(inviteErrors.length ? { inviteErrors: [...new Set(inviteErrors)] } : {}),
		...(delivered.unconfirmed?.length ? { unconfirmed: delivered.unconfirmed } : {}),
	});
}

export const POST = appGate("app-calendar", postHandler);
