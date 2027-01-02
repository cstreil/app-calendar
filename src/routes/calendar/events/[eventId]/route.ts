import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEventOverrides, calendarEvents } from "@mailflare/plugin-sdk/host/db/schema";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { createCalendarInvitation } from "@mailflare/plugin-sdk/host/lib/calendar/utils";
import { buildParticipantsJson, calendarEventColumns, calendarEventUid, calendarMultipleReady, calendarSchemaReady, calendarStoredSentUid, defaultCalendarUid, previousCalendarOutboxUid } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { CalendarNotFoundError, effectiveCalendarId, storedCalendarIdForWrite } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { calendarSequenceGuardStatements, insertCalendarEvent, runCalendarBatch, updateCalendarEvent } from "@mailflare/plugin-sdk/host/lib/calendar/write-service";
import { normalizeCalendarRecipients } from "@mailflare/plugin-sdk/host/lib/calendar/invite-rules";
import { calendarEventIsOrigin } from "@mailflare/plugin-sdk/host/lib/calendar/origin";
import { deleteEventOverridesFrom, deleteEventOverride, listOwnAddresses } from "@mailflare/plugin-sdk/host/lib/calendar/invite-store";
import { isMissingColumnError, isMissingTableError, isUniqueConstraintError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { readStoredAttendees } from "../../../../system/lib/calendar/stored-attendees";
import type { CalendarEventInput } from "../types";
import type { CalendarEventRouteParams } from "./types";
import { normalizeReminderMinutes } from "@mailflare/plugin-sdk/host/lib/calendar/reminder-utils";
import { normalizeRepeatInterval, normalizeRepeatWeek, normalizeRepeatWeekday, parseCalendarOccurrenceId, parseCalendarRepeatDays, parseExcludedOccurrences } from "@mailflare/plugin-sdk/host/lib/calendar/recurrence";
import { CUSTOM_DAY_LOCKED, editedTimeZone, endLegacySeries, parseRepeatUntil, resolveRepeat, shiftCustomSeries, shiftRruleUntil, shiftSeriesTimes, shiftTimeOfDay } from "../../../../system/lib/calendar/repeat-fields";
import { eventColorChanged, storedEventColor } from "../utils";
import { limitRrule, rruleEndedBefore } from "@mailflare/plugin-sdk/host/lib/calendar/rrule";
import { deleteOccurrenceResponsesFrom, deleteOverridesFrom, deleteSeriesRows, shiftOverrides, splitSeriesRows } from "../../../../system/lib/calendar/series-rows";
import { newId } from "@mailflare/plugin-sdk/host/lib/ids";
import { getRequestTimeZone } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { authorizeCalendarRequest, calendarKeyCanSendInvitations } from "@mailflare/plugin-sdk/host/lib/calendar/api-auth";
import { buildSplitAnnouncement } from "../../../../system/lib/calendar/split-announcement";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { cancelMeetingForEvent } from "@mailflare/plugin-sdk/host/lib/meetings/service";
import { recordEventSaved, recordEventsDeleted } from "../../../../system/lib/calendar/activity";
import { planScheduling, deliverScheduling } from "../../../../system/lib/calendar/scheduling";
import type { SchedulingManualMessage, SchedulingPlan, SchedulingRefusal } from "../../../../system/lib/calendar/scheduling-types";

const decodeIcs = (buffer: ArrayBuffer | string) => (typeof buffer === "string" ? buffer : new TextDecoder().decode(buffer));
const overridesFromRows = (rows: Array<typeof calendarEventOverrides.$inferSelect>) => rows.map((row) => ({
	recurrenceId: new Date(row.occurrenceMs), startsAt: row.startsAt, endsAt: row.endsAt,
	title: row.title, description: row.description, location: row.location,
}));

type Db = ReturnType<typeof getDb>;

async function ownAddressesFor(db: Db, userId: string): Promise<Set<string>> {
	try {
		return await listOwnAddresses(db, userId);
	} catch (error) {
		if (error instanceof TypeError || isMissingTableError(error) || isMissingColumnError(error)) return new Set();
		throw error;
	}
}

function refusalResponse(refusal: SchedulingRefusal): NextResponse {
	return NextResponse.json(
		{ error: refusal.setError.description ?? "The invitation could not be scheduled" },
		{ status: refusal.setError.type === "forbidden" ? 403 : 422 },
	);
}

function hasBatch(db: Db): boolean {
	return typeof (db as unknown as { batch?: unknown }).batch === "function";
}

async function runWriteBatch(db: Db, statements: unknown[]): Promise<NextResponse | null> {
	try {
		await runCalendarBatch(db, statements);
		return null;
	} catch (error) {
		if (isUniqueConstraintError(error)) return NextResponse.json({ error: "This event changed. Reload and try again." }, { status: 409 });
		throw error;
	}
}

async function planManual(env: CloudflareEnv, userId: string, from: string | null, mailboxId: string | null, messages: SchedulingManualMessage[], allowedMailboxIds: string[] | null): Promise<SchedulingPlan | SchedulingRefusal | null> {
	if (!messages.length) return null;
	return planScheduling({
		userId,
		env,
		sendSchedulingMessages: true,
		allowedMailboxIds,
		changes: [{ action: "update", eventId: messages[0].eventId, before: null, after: null, messages }],
		mailboxId,
		from,
	});
}

async function patchHandler(request: Request, { params }: CalendarEventRouteParams) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:write");
	if (error) return error;
	const { eventId } = await params;
	const occurrence = parseCalendarOccurrenceId(eventId);
	const input = await readJsonObject<CalendarEventInput>(request);
	if (!input) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
	const startsAt = new Date(input.startsAt);
	const endsAt = new Date(input.endsAt);
	const effectiveFrom = input.effectiveFrom ? new Date(input.effectiveFrom) : occurrence?.startsAt;
	if (!input.title?.trim() || Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt) return NextResponse.json({ error: "Enter a title and valid event times" }, { status: 400 });
	if (effectiveFrom && Number.isNaN(effectiveFrom.getTime())) return NextResponse.json({ error: "Invalid repeat start" }, { status: 400 });
	const db = getDb(env);
	const schemaReady = await calendarSchemaReady(env);
	const multipleReady = schemaReady && await calendarMultipleReady(env);
	const [existing] = await db.select(calendarEventColumns(schemaReady, multipleReady)).from(calendarEvents).where(and(eq(calendarEvents.id, occurrence?.seriesId ?? eventId), eq(calendarEvents.userId, user.id))).limit(1) as unknown as (typeof calendarEvents.$inferSelect)[];
	if (!existing) return NextResponse.json({ error: "Event not found" }, { status: 404 });
	if (input.calendarId !== undefined && input.calendarId !== null && typeof input.calendarId !== "string") return NextResponse.json({ error: "Invalid calendar", code: "invalidInput" }, { status: 400 });
	if (input.useCalendarColor !== undefined && typeof input.useCalendarColor !== "boolean") return NextResponse.json({ error: "Invalid calendar colour choice", code: "invalidInput" }, { status: 400 });
	const colorChanged = input.color !== undefined && eventColorChanged(input.color, existing.color);
	const nextColor = colorChanged ? storedEventColor(input.color) : existing.color;
	let calendarIdPatch: string | null | undefined;
	let useCalendarColorPatch: boolean | undefined;
	if (multipleReady) {
		if (input.calendarId !== undefined) {
			try {
				calendarIdPatch = await storedCalendarIdForWrite(db, user.id, input.calendarId);
			} catch (caught) {
				if (caught instanceof CalendarNotFoundError) return NextResponse.json({ error: "Calendar not found", code: "notFound" }, { status: 404 });
				throw caught;
			}
		}
		// The flag records that the caller chose a colour; it is never guessed from the stored value. Echoing the
		// stored colour (what GET returned) without useCalendarColor keeps the existing choice instead of pinning it.
		if (typeof input.useCalendarColor === "boolean") useCalendarColorPatch = input.useCalendarColor;
		else if (colorChanged) useCalendarColorPatch = false;
	}
	const ownAddresses = await ownAddressesFor(db, user.id);
	// One shared origin decision (web, JMAP, delete and transfer): a received invitation keeps silent; an own
	// imported or shared-mailbox event keeps mailing as on main.
	const isOrigin = calendarEventIsOrigin(existing, ownAddresses);
	const isInboundInvite = !isOrigin;
	const baseUid = (await calendarStoredSentUid(db, user.id, existing.id)) ?? (await previousCalendarOutboxUid(db, user.id, existing.id)) ?? calendarEventUid(existing);
	const timeZone = editedTimeZone(existing, input.repeat, input.timeZone ?? existing.timeZone ?? getRequestTimeZone(request, user.timeZone));
	if (occurrence && (existing.repeat === "none" || occurrence.startsAt < existing.startsAt || (existing.repeatUntil && occurrence.startsAt >= existing.repeatUntil))) return NextResponse.json({ error: "Occurrence not found" }, { status: 404 });
	if (existing.repeat !== "none" && effectiveFrom && existing.repeatUntil && effectiveFrom >= existing.repeatUntil) return NextResponse.json({ error: "No future occurrences remain" }, { status: 404 });
	// A custom series has no repeat_until: its end lives in the rule, so ask the rule.
	if (existing.rrule && effectiveFrom && rruleEndedBefore(existing.rrule, existing.startsAt, existing.timeZone, effectiveFrom)) return NextResponse.json({ error: "No future occurrences remain" }, { status: 404 });
	// One shared normaliser with the scheduling planner: any address the route accepts, the planner accepts.
	const attendees = normalizeCalendarRecipients(input.attendees ?? []);
	const oldAttendees = normalizeCalendarRecipients(readStoredAttendees(existing.attendees));
	const hasGuests = attendees.length > 0 || oldAttendees.length > 0;
	if (!isInboundInvite && hasGuests && existing.mailboxId && input.from && !calendarKeyCanSendInvitations(key, existing.mailboxId)) return NextResponse.json({ error: "Sending invitations requires mail send permission for this mailbox" }, { status: 403 });
	const allowedMailboxIds = key?.mailboxIds ?? null;
	const expectedSequence = existing.eventSequence ?? 0;
	const now = new Date();
	let inviteErrors: string[] = [];
	if (input.moveOccurrenceToPast) {
		if (!occurrence || existing.repeat === "none" || startsAt >= new Date()) return NextResponse.json({ error: "Choose a past time for this occurrence" }, { status: 400 });
		const excluded = parseExcludedOccurrences(existing.excludedOccurrences);
		if (excluded.includes(occurrence.startsAt.getTime())) return NextResponse.json({ error: "Occurrence already moved" }, { status: 409 });
		const movedId = newId("evt");
		const isDavOverride = existing.davObjectId === existing.id;
		const masterCalendarId = multipleReady ? await effectiveCalendarId(db, user.id, existing.calendarId) : null;
		const inheritedCalendarId = multipleReady ? (calendarIdPatch !== undefined ? calendarIdPatch : masterCalendarId) : null;
		if (multipleReady && isDavOverride && calendarIdPatch !== undefined && calendarIdPatch !== masterCalendarId) {
			return NextResponse.json({ error: "A single occurrence of a CalDAV series stays in its calendar. Change the whole series instead." }, { status: 409 });
		}
		const inheritedUseCalendarColor = multipleReady ? (useCalendarColorPatch !== undefined ? useCalendarColorPatch : existing.useCalendarColor ?? true) : undefined;
		const moved = { ...existing, ...(multipleReady ? { calendarId: inheritedCalendarId, useCalendarColor: inheritedUseCalendarColor } : {}), id: movedId, eventSequence: 0, title: input.title.trim(), description: input.description?.trim() ?? "", location: input.location?.trim() ?? "", attendees: JSON.stringify(attendees), color: nextColor, repeat: "none" as const, repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null, excludedOccurrences: "[]", rrule: null,
			// A moved occurrence of a DAV series stays part of that resource as an override row; otherwise it is a plain one-off.
			davObjectId: isDavOverride ? existing.id : null, recurrenceId: isDavOverride ? occurrence.startsAt : null, startsAt, endsAt, createdAt: now, updatedAt: now, uid: isDavOverride ? null : defaultCalendarUid(movedId) };
		const newExcluded = [...excluded, occurrence.startsAt.getTime()];
		// Guests track revisions per UID, so the series row moves to the sequence this update carries.
		const seriesSequence = expectedSequence + 1;
		let plan: SchedulingPlan | SchedulingRefusal | null = null;
		if (attendees.length && existing.mailboxId && input.from && !isInboundInvite) {
			const movedFile = createCalendarInvitation({ title: moved.title, description: moved.description, location: moved.location, startsAt, endsAt, uid: calendarEventUid(moved), exactUid: true, allDay: moved.allDay, timeZone: moved.timeZone, organizer: input.from, attendees, sequence: 0, reminderMinutes: moved.reminderMinutes, repeat: "none", repeatDays: [], repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null, excludedOccurrences: [], overrides: [] });
			// The series keeps its stored UID: tell guests it dropped this occurrence, with the same repeat/override context a PATCH resend carries.
			const seriesOverrides = (await db.select().from(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, existing.id))).map((override) => ({ recurrenceId: new Date(override.occurrenceMs), startsAt: override.startsAt, endsAt: override.endsAt, title: override.title, description: override.description, location: override.location }));
			const seriesFile = createCalendarInvitation({ title: existing.title, description: existing.description, location: existing.location, startsAt: existing.startsAt, endsAt: existing.endsAt, uid: baseUid, exactUid: true, allDay: existing.allDay, timeZone: existing.timeZone, organizer: input.from, attendees, sequence: seriesSequence, reminderMinutes: existing.reminderMinutes, repeat: existing.repeat, rrule: existing.rrule, repeatDays: parseCalendarRepeatDays(existing.repeatDays), repeatAnchorDay: existing.repeatAnchorDay, repeatUntil: existing.repeatUntil, repeatInterval: existing.repeat === "weekdays" ? 1 : normalizeRepeatInterval(existing.repeatInterval), repeatWeekday: existing.repeatWeekday, repeatWeek: existing.repeatWeek, excludedOccurrences: newExcluded, overrides: seriesOverrides });
			const messages: SchedulingManualMessage[] = [
				{ eventId: movedId, uid: calendarEventUid(moved), method: "REQUEST", sequence: 0, recipients: attendees, subject: `Updated invitation: ${moved.title}`, text: moved.description || `This event has been updated: ${moved.title}.`, ics: decodeIcs(movedFile), mailboxId: existing.mailboxId!, fromAddress: input.from! },
				{ eventId: existing.id, uid: baseUid, method: "REQUEST", sequence: seriesSequence, recipients: attendees, subject: `Updated invitation: ${existing.title}`, text: existing.description || `This event has been updated: ${existing.title}.`, ics: decodeIcs(seriesFile), mailboxId: existing.mailboxId!, fromAddress: input.from! },
			];
			plan = await planManual(env, user.id, input.from ?? null, existing.mailboxId, messages, allowedMailboxIds);
			if (plan && !plan.ok) return refusalResponse(plan);
		}
		const statements: unknown[] = [];
		if (hasBatch(db)) statements.push(...calendarSequenceGuardStatements(db, user.id, existing.id, expectedSequence));
		await insertCalendarEvent(db, user.id, moved, { schemaReady, checkUid: !isDavOverride, now, batch: statements });
		await updateCalendarEvent(db, { id: existing.id, userId: user.id }, { excludedOccurrences: JSON.stringify(newExcluded), eventSequence: seriesSequence, updatedAt: now }, { schemaReady, existing, now, expectedSequence, batch: statements });
		await deleteEventOverride(db, existing.id, occurrence.startsAt.getTime(), { batch: statements, skipParentUpdate: true });
		if (plan?.ok) statements.push(...plan.statements);
		const conflict = await runWriteBatch(db, statements);
		if (conflict) return conflict;
		await recordEventSaved(env, user.id, existing.id, existing, moved.attendees, request);
		if (plan?.ok) {
			const delivered = await deliverScheduling(env, plan.planId, { allowedMailboxIds });
			inviteErrors = delivered.failed.map((entry) => entry.recipient);
		}
		return NextResponse.json(inviteErrors.length ? { ok: true, inviteErrors: [...new Set(inviteErrors)] } : { ok: true });
	}
	const repeatUntil = parseRepeatUntil(input.repeatUntil);
	if (repeatUntil === "invalid" || (repeatUntil && repeatUntil <= startsAt)) return NextResponse.json({ error: "Choose an end date after the event starts" }, { status: 400 });
	const repeatFields = resolveRepeat(existing, { ...input, repeatUntil });
	if (!repeatFields) return NextResponse.json({ error: "Choose at least one weekday" }, { status: 400 });
	const repeat = repeatFields.repeat;
	const repeatDays = parseCalendarRepeatDays(repeatFields.repeatDays);
	const repeatInterval = repeat === "weekdays" || repeat === "custom" ? 1 : (input.repeatInterval !== undefined ? normalizeRepeatInterval(input.repeatInterval) : normalizeRepeatInterval(existing.repeatInterval));
	// A listed-days repeat steps day by day, so its interval is always 1.
	let repeatWeekday = input.repeatWeekday !== undefined ? normalizeRepeatWeekday(input.repeatWeekday) : normalizeRepeatWeekday(existing.repeatWeekday);
	let repeatWeek = input.repeatWeek !== undefined ? normalizeRepeatWeek(input.repeatWeek) : normalizeRepeatWeek(existing.repeatWeek);
	if (repeat !== "monthly") {
		if ((input.repeatWeekday !== undefined && normalizeRepeatWeekday(input.repeatWeekday) != null) || (input.repeatWeek !== undefined && normalizeRepeatWeek(input.repeatWeek) != null)) return NextResponse.json({ error: "Weekday repeats are only valid for monthly events" }, { status: 400 });
		repeatWeekday = null;
		repeatWeek = null;
	} else if ((repeatWeekday == null) !== (repeatWeek == null)) return NextResponse.json({ error: "Set both a weekday and a week for this repeat" }, { status: 400 });
	const nextSequence = expectedSequence + 1;
	const calendarUpdate = multipleReady ? {
		...(calendarIdPatch !== undefined ? { calendarId: calendarIdPatch } : {}),
		...(useCalendarColorPatch !== undefined ? { useCalendarColor: useCalendarColorPatch } : {}),
	} : {};
	const event = { ...existing, timeZone, eventSequence: nextSequence, title: input.title.trim(), description: input.description?.trim() ?? "", location: input.location?.trim() ?? "", attendees: JSON.stringify(attendees), color: nextColor, ...calendarUpdate, ...repeatFields, allDay: typeof input.allDay === "boolean" ? input.allDay : existing.allDay, repeatInterval, repeatWeekday, repeatWeek, reminderMinutes: input.reminderMinutes === undefined ? existing.reminderMinutes : normalizeReminderMinutes(input.reminderMinutes), lastRemindedStart: null, startsAt, endsAt };
	// A kept custom rule is not editable here, so the series may change time of day only: its exclusions and moved occurrences move with it.
	// For ordinary repeats a time change moves the same occurrences too, so no day appears twice in web, feed or CalDAV.
	const customShift = event.repeat === "custom" ? shiftCustomSeries(existing, startsAt, timeZone) : null;
	if (event.repeat === "custom" && !customShift) return NextResponse.json({ error: CUSTOM_DAY_LOCKED }, { status: 409 });
	const ordinaryShift = existing.repeat !== "none" && existing.repeat !== "custom" && event.repeat !== "none" && event.repeat !== "custom"
		? shiftSeriesTimes(existing, startsAt, timeZone)
		: null;
	const shifted = event.repeat === "custom" ? customShift : ordinaryShift;
	// A custom rule that is kept is edited as a whole series: "this and following" cannot split a rule Mailflare cannot express.
	const splitAt = existing.repeat !== "none" && event.repeat !== "custom" ? effectiveFrom : null;
	if (splitAt && splitAt > existing.startsAt) {
		// The fork continues the series at and after the split; an older start would overlap the truncated original.
		if (startsAt < splitAt) return NextResponse.json({ error: "The new series must start at or after the split point" }, { status: 400 });
		const forkId = newId("evt");
		const targetCalendarId = multipleReady ? (calendarIdPatch !== undefined ? calendarIdPatch : await effectiveCalendarId(db, user.id, existing.calendarId)) : null;
		const targetUseCalendarColor = multipleReady ? (useCalendarColorPatch !== undefined ? useCalendarColorPatch : existing.useCalendarColor ?? true) : true;
		const storedOverrides = await db.select().from(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, existing.id));
		const forkShift = shiftTimeOfDay(existing.startsAt, startsAt, timeZone);
		if (input.repeatUntil === undefined && existing.repeatUntil && event.repeat !== "none" && event.repeat !== "custom") event.repeatUntil = forkShift(existing.repeatUntil);
		const forkExcluded = parseExcludedOccurrences(existing.excludedOccurrences)
			.filter((at) => at >= splitAt.getTime())
			.map((at) => forkShift(new Date(at)).getTime());
		const forkOverrides = storedOverrides
			.filter((override) => override.occurrenceMs >= splitAt.getTime())
			.map((override) => ({ ...override, occurrenceMs: forkShift(new Date(override.occurrenceMs)).getTime() }));
		let plan: SchedulingPlan | SchedulingRefusal | null = null;
		if (attendees.length && existing.mailboxId && input.from && !isInboundInvite) {
			const toOverrides = (rows: typeof storedOverrides) => rows.map((override) => ({ recurrenceId: new Date(override.occurrenceMs), startsAt: override.startsAt, endsAt: override.endsAt, title: override.title, description: override.description, location: override.location }));
			const { truncationFile, forkFile } = buildSplitAnnouncement({
				original: {
					uid: baseUid, exactUid: true, allDay: existing.allDay, timeZone: existing.timeZone, title: existing.title, description: existing.description, location: existing.location,
					startsAt: existing.startsAt, endsAt: existing.endsAt,
					repeat: existing.repeat, rrule: existing.rrule ? limitRrule(existing.rrule, splitAt, existing.startsAt, existing.timeZone, existing.allDay) : null, repeatDays: parseCalendarRepeatDays(existing.repeatDays), repeatAnchorDay: existing.repeatAnchorDay,
					repeatUntil: existing.rrule ? null : splitAt, repeatInterval: existing.repeat === "weekdays" ? 1 : normalizeRepeatInterval(existing.repeatInterval),
					repeatWeekday: existing.repeatWeekday, repeatWeek: existing.repeatWeek,
					reminderMinutes: existing.reminderMinutes, excludedOccurrences: parseExcludedOccurrences(existing.excludedOccurrences),
					overrides: toOverrides(storedOverrides.filter((override) => override.occurrenceMs < splitAt.getTime())),
					sequence: nextSequence,
				},
				fork: {
					uid: defaultCalendarUid(forkId), exactUid: true, allDay: event.allDay, timeZone: event.timeZone, title: event.title, description: event.description, location: event.location,
					startsAt: event.startsAt, endsAt: event.endsAt,
					repeat: event.repeat, rrule: event.rrule, repeatDays, repeatAnchorDay: event.repeatAnchorDay ?? null,
					repeatUntil: event.repeatUntil, repeatInterval: event.repeatInterval,
					repeatWeekday: event.repeatWeekday, repeatWeek: event.repeatWeek,
					reminderMinutes: event.reminderMinutes, excludedOccurrences: forkExcluded,
					overrides: toOverrides(forkOverrides),
					sequence: 0,
				},
				organizer: input.from, attendees,
			});
			const messages: SchedulingManualMessage[] = [
				{ eventId: existing.id, uid: baseUid, method: "REQUEST", sequence: nextSequence, recipients: attendees, subject: `Updated invitation: ${existing.title}`, text: existing.description || `This event has been updated: ${existing.title}.`, ics: decodeIcs(truncationFile), mailboxId: existing.mailboxId!, fromAddress: input.from! },
				{ eventId: forkId, uid: defaultCalendarUid(forkId), method: "REQUEST", sequence: 0, recipients: attendees, subject: `Invitation: ${event.title}`, text: event.description || `You are invited to ${event.title}.`, ics: decodeIcs(forkFile), mailboxId: existing.mailboxId!, fromAddress: input.from! },
			];
			plan = await planManual(env, user.id, input.from ?? null, existing.mailboxId, messages, allowedMailboxIds);
			if (plan && !plan.ok) return refusalResponse(plan);
		}
		const statements: unknown[] = [];
		if (hasBatch(db)) statements.push(...calendarSequenceGuardStatements(db, user.id, existing.id, expectedSequence));
		// The new series is a Mailflare event of its own, never part of the DAV resource it was split from.
		const oldExcluded = JSON.stringify(parseExcludedOccurrences(existing.excludedOccurrences).filter((at) => at < splitAt.getTime()));
		await splitSeriesRows(db, user.id, existing, splitAt, { ...event, ...(multipleReady ? { calendarId: targetCalendarId, useCalendarColor: targetUseCalendarColor } : {}), id: forkId, uid: defaultCalendarUid(forkId), eventSequence: 0, davObjectId: null, recurrenceId: null, excludedOccurrences: JSON.stringify(forkExcluded), createdAt: now, updatedAt: now }, existing.rrule ? { rrule: limitRrule(existing.rrule, splitAt, existing.startsAt, existing.timeZone, existing.allDay), excludedOccurrences: oldExcluded, eventSequence: nextSequence, updatedAt: now } : { repeatUntil: splitAt, excludedOccurrences: oldExcluded, eventSequence: nextSequence, updatedAt: now }, { batch: statements, now, expectedSequence, shiftOccurrence: forkShift });
		if (plan?.ok) statements.push(...plan.statements);
		const conflict = await runWriteBatch(db, statements);
		if (conflict) return conflict;
		await recordEventSaved(env, user.id, existing.id, existing, event.attendees, request);
		if (plan?.ok) {
			const delivered = await deliverScheduling(env, plan.planId, { allowedMailboxIds });
			inviteErrors = delivered.failed.map((entry) => entry.recipient);
		}
		return NextResponse.json(inviteErrors.length ? { ok: true, inviteErrors: [...new Set(inviteErrors)] } : { ok: true });
	}
	if (shifted?.moved) {
		if (event.repeat === "custom" && event.rrule) event.rrule = shiftRruleUntil(event.rrule, shifted.shift, timeZone, event.allDay) ?? event.rrule;
		else if (event.repeat !== "none" && event.repeat !== "custom" && input.repeatUntil === undefined && existing.repeatUntil) event.repeatUntil = shifted.shift(existing.repeatUntil);
	}
	const storedOverrides = await db.select().from(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, existing.id));
	const organizerAfter = existing.organizer ?? (isInboundInvite || attendees.length === 0 || existing.davObjectId === existing.id ? null : input.from?.trim() ?? null);
	const afterOverrides = shifted?.moved && shifted.shift
		? storedOverrides.map((row) => ({ recurrenceId: shifted.shift!(new Date(row.occurrenceMs)), startsAt: row.startsAt, endsAt: row.endsAt, title: row.title, description: row.description, location: row.location }))
		: overridesFromRows(storedOverrides);
	const shouldSend = hasGuests && existing.mailboxId && input.from && !isInboundInvite;
	let plan: SchedulingPlan | SchedulingRefusal | null = null;
	if (shouldSend) {
		plan = await planScheduling({
			userId: user.id,
			env,
			sendSchedulingMessages: true,
			allowedMailboxIds,
			changes: [{
				action: "update",
				eventId: existing.id,
				before: { ...existing, uid: calendarEventUid(existing), overrides: overridesFromRows(storedOverrides), fromAddress: input.from ?? null },
				after: {
					...event,
					uid: calendarEventUid(existing),
					eventSequence: existing.eventSequence ?? 0,
					organizer: organizerAfter,
					participants: buildParticipantsJson({ organizer: organizerAfter, attendees, attendeeResponses: existing.attendeeResponses ?? null, existing: existing.participants ?? null }),
					excludedOccurrences: shifted?.excludedOccurrences ?? existing.excludedOccurrences ?? "[]",
					overrides: afterOverrides,
					fromAddress: input.from ?? null,
				},
			}],
			mailboxId: existing.mailboxId,
			from: input.from,
		});
		if (plan && !plan.ok) return refusalResponse(plan);
	}
	const finalSequence = plan?.ok ? plan.sequences[existing.id] ?? expectedSequence : nextSequence;
	const statements: unknown[] = [];
	if (hasBatch(db)) statements.push(...calendarSequenceGuardStatements(db, user.id, existing.id, expectedSequence));
	await updateCalendarEvent(db, { id: existing.id, userId: user.id }, {
		title: event.title, description: event.description, location: event.location, attendees: event.attendees, color: event.color,
		...calendarUpdate,
		repeat: event.repeat, repeatDays: event.repeatDays, repeatAnchorDay: event.repeatAnchorDay, repeatInterval: event.repeatInterval,
		repeatWeekday: event.repeatWeekday, repeatWeek: event.repeatWeek, repeatUntil: event.repeatUntil, rrule: event.rrule, allDay: event.allDay,
		...(shifted ? { excludedOccurrences: shifted.excludedOccurrences } : {}), eventSequence: finalSequence, reminderMinutes: event.reminderMinutes,
		lastRemindedStart: null, timeZone, startsAt, endsAt,
		// A received invitation/DAV event keeps its organizer (even NULL), and a personal event with no guests never gains one from the editor.
		organizer: organizerAfter,
	}, { schemaReady, existing, expectedSequence, batch: statements, now });
	if (shifted?.moved) await shiftOverrides(db, user.id, existing.id, shifted.shift, { batch: statements, now });
	if (plan?.ok) statements.push(...plan.statements);
	const conflict = await runWriteBatch(db, statements);
	if (conflict) return conflict;
	await recordEventSaved(env, user.id, existing.id, existing, event.attendees, request);
	if (plan?.ok) {
		const delivered = await deliverScheduling(env, plan.planId, { allowedMailboxIds });
		inviteErrors = delivered.failed.map((entry) => entry.recipient);
	}
	return NextResponse.json(inviteErrors.length ? { ok: true, inviteErrors: [...new Set(inviteErrors)] } : { ok: true });
}

async function deleteHandler(request: Request, { params }: CalendarEventRouteParams) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:write");
	if (error) return error;
	const { eventId } = await params;
	const occurrence = parseCalendarOccurrenceId(eventId);
	const input = await request.json().catch(() => ({})) as CalendarEventInput;
	const effectiveFrom = input.effectiveFrom ? new Date(input.effectiveFrom) : occurrence?.startsAt;
	if (effectiveFrom && Number.isNaN(effectiveFrom.getTime())) return NextResponse.json({ error: "Invalid repeat start" }, { status: 400 });
	const db = getDb(env);
	const schemaReady = await calendarSchemaReady(env);
	const multipleReady = schemaReady && await calendarMultipleReady(env);
	const [existing] = await db.select(calendarEventColumns(schemaReady, multipleReady)).from(calendarEvents).where(and(eq(calendarEvents.id, occurrence?.seriesId ?? eventId), eq(calendarEvents.userId, user.id))).limit(1) as unknown as (typeof calendarEvents.$inferSelect)[];
	if (!existing) return NextResponse.json({ error: "Event not found" }, { status: 404 });
	if (occurrence && (existing.repeat === "none" || occurrence.startsAt < existing.startsAt || (existing.repeatUntil && occurrence.startsAt >= existing.repeatUntil))) return NextResponse.json({ error: "Occurrence not found" }, { status: 404 });
	const ownAddresses = await ownAddressesFor(db, user.id);
	const isOrigin = calendarEventIsOrigin(existing, ownAddresses);
	// An invitation received by mail is never announced to its guests from here; cancelling one only removes the row.
	const isInboundInvite = !isOrigin;
	const expectedSequence = existing.eventSequence ?? 0;
	const allowedMailboxIds = key?.mailboxIds ?? null;
	const baseUid = (await calendarStoredSentUid(db, user.id, existing.id)) ?? (await previousCalendarOutboxUid(db, user.id, existing.id)) ?? calendarEventUid(existing);
	const attendees = normalizeCalendarRecipients(readStoredAttendees(existing.attendees));
	if (existing.mailboxId && input.from && !isInboundInvite && !calendarKeyCanSendInvitations(key, existing.mailboxId)) return NextResponse.json({ error: "Sending invitations requires mail send permission for this mailbox" }, { status: 403 });
	if (existing.repeat !== "none" && effectiveFrom && effectiveFrom > existing.startsAt) {
		const statements: unknown[] = [];
		if (hasBatch(db)) statements.push(...calendarSequenceGuardStatements(db, user.id, existing.id, expectedSequence));
		const patch = existing.rrule ? { rrule: limitRrule(existing.rrule, effectiveFrom, existing.startsAt, existing.timeZone, existing.allDay), updatedAt: new Date() } : { repeatUntil: endLegacySeries(existing.repeatUntil, effectiveFrom), updatedAt: new Date() };
		await updateCalendarEvent(db, { id: existing.id, userId: user.id }, patch, { schemaReady, existing, expectedSequence, batch: statements });
		// Overrides and answers that fall in the part being deleted go with it, whatever kind of series this is.
		await deleteOverridesFrom(db, user.id, existing.id, effectiveFrom, { batch: statements });
		await deleteOccurrenceResponsesFrom(db, existing.id, effectiveFrom, { batch: statements });
		await deleteEventOverridesFrom(db, existing.id, effectiveFrom, { batch: statements, skipParentUpdate: true });
		const conflict = await runWriteBatch(db, statements);
		if (conflict) return conflict;
		await recordEventsDeleted(env, user.id, [existing], request);
		return NextResponse.json({ ok: true });
	}
	let inviteErrors: string[] = [];
	let plan: SchedulingPlan | SchedulingRefusal | null = null;
	if (!isInboundInvite && existing.mailboxId && input.from && attendees.length) {
		const file = createCalendarInvitation({
			title: existing.title, description: existing.description, location: existing.location, startsAt: existing.startsAt, endsAt: existing.endsAt, uid: baseUid, exactUid: true,
			allDay: existing.allDay, timeZone: existing.timeZone, method: "CANCEL", organizer: input.from, attendees, sequence: expectedSequence + 1,
			reminderMinutes: null, repeat: existing.repeat, rrule: existing.rrule, repeatDays: parseCalendarRepeatDays(existing.repeatDays),
			repeatAnchorDay: existing.repeatAnchorDay, repeatUntil: existing.repeatUntil,
			repeatInterval: existing.repeat === "weekdays" ? 1 : normalizeRepeatInterval(existing.repeatInterval),
			repeatWeekday: existing.repeatWeekday, repeatWeek: existing.repeatWeek,
			excludedOccurrences: parseExcludedOccurrences(existing.excludedOccurrences), overrides: [],
		});
		const messages: SchedulingManualMessage[] = [{
			eventId: existing.id, uid: baseUid, method: "CANCEL", sequence: expectedSequence + 1,
			recipients: attendees, subject: `Cancelled: ${existing.title}`, text: `This event has been cancelled: ${existing.title}.`,
			ics: decodeIcs(file), mailboxId: existing.mailboxId!, fromAddress: input.from!,
		}];
		plan = await planManual(env, user.id, input.from ?? null, existing.mailboxId, messages, allowedMailboxIds);
		if (plan && !plan.ok) return refusalResponse(plan);
	}
	const statements: unknown[] = [];
	if (hasBatch(db)) statements.push(...calendarSequenceGuardStatements(db, user.id, existing.id, expectedSequence));
	await deleteSeriesRows(db, user.id, existing.id, { batch: statements });
	if (plan?.ok) statements.push(...plan.statements);
	const conflict = await runWriteBatch(db, statements);
	if (conflict) return conflict;
	await recordEventsDeleted(env, user.id, [existing], request);
	// The room goes with the event. Not being able to close it never stops the delete.
	await cancelMeetingForEvent(env, user.id, existing.id).catch((cause) => console.error("Cancelling the meeting failed", cause));
	if (plan?.ok) {
		const delivered = await deliverScheduling(env, plan.planId, { allowedMailboxIds });
		inviteErrors = delivered.failed.map((entry) => entry.recipient);
	}
	return NextResponse.json(inviteErrors.length ? { ok: true, inviteErrors: [...new Set(inviteErrors)] } : { ok: true });
}

export const PATCH = appGate("app-calendar", patchHandler);
export const DELETE = appGate("app-calendar", deleteHandler);
