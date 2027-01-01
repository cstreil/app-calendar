import { createCalendarInvitation } from "@mailflare/plugin-sdk/host/lib/calendar/utils";
import { buildReplyMail, type InviteResponse } from "@mailflare/plugin-sdk/host/lib/calendar/invite";
import type { CalendarRepeat } from "@mailflare/plugin-sdk/host/lib/calendar/types";

/** Event fields every outgoing iTIP file is built from (already normalized dates/collections). */
export type ItipEvent = {
	uid: string;
	title: string;
	description: string;
	location: string;
	startsAt: Date;
	endsAt: Date;
	allDay: boolean;
	timeZone: string | null;
	repeat: string;
	repeatDays: number[];
	repeatAnchorDay: number | null;
	repeatUntil: Date | null;
	repeatInterval: number;
	repeatWeekday: number | null;
	repeatWeek: number | null;
	rrule: string | null;
	reminderMinutes: number | null;
	excludedOccurrences: number[];
	overrides: { recurrenceId: Date; startsAt: Date; endsAt: Date; title?: string | null; description?: string | null; location?: string | null }[];
	organizer: string | null;
};

export type ItipOccurrence = { recurrenceId: Date; startsAt: Date; endsAt: Date };

/** One occurrence (RECURRENCE-ID) REQUEST or CANCEL instead of the series. */
export function buildItipInvitationIcs(input: {
	event: ItipEvent;
	method: "REQUEST" | "CANCEL";
	sequence: number;
	attendees: string[];
	organizer?: string | null;
	occurrence?: ItipOccurrence | null;
	includeOverrides?: boolean;
	includeExcluded?: boolean;
}): ArrayBuffer {
	const { event } = input;
	const single = input.occurrence ?? null;
	const repeat = single ? "none" : event.repeat;
	return createCalendarInvitation({
		title: event.title,
		description: event.description,
		location: event.location,
		startsAt: single ? single.startsAt : event.startsAt,
		endsAt: single ? single.endsAt : event.endsAt,
		uid: event.uid,
		exactUid: true,
		allDay: event.allDay,
		timeZone: event.timeZone,
		method: input.method,
		organizer: input.organizer ?? event.organizer ?? undefined,
		attendees: input.attendees,
		reminderMinutes: input.method === "CANCEL" ? null : event.reminderMinutes,
		sequence: input.sequence,
		repeat: repeat as CalendarRepeat,
		rrule: single ? null : event.rrule,
		repeatDays: single ? [] : event.repeatDays,
		repeatAnchorDay: single ? null : event.repeatAnchorDay,
		repeatUntil: single ? null : event.repeatUntil,
		repeatInterval: single ? 1 : event.repeat === "weekdays" ? 1 : event.repeatInterval,
		repeatWeekday: single ? null : event.repeatWeekday,
		repeatWeek: single ? null : event.repeatWeek,
		excludedOccurrences: single || input.includeExcluded === false ? [] : event.excludedOccurrences,
		overrides: single || input.includeOverrides === false ? [] : event.overrides.map((override) => ({
			recurrenceId: override.recurrenceId,
			startsAt: override.startsAt,
			endsAt: override.endsAt,
			title: override.title,
			description: override.description,
			location: override.location,
		})),
		recurrenceId: single ? single.recurrenceId : null,
	});
}

export function invitationMailTexts(kind: "create" | "update", title: string, description: string): { subject: string; text: string } {
	return kind === "create"
		? { subject: `Invitation: ${title}`, text: description || `You are invited to ${title}.` }
		: { subject: `Updated invitation: ${title}`, text: description || `This event has been updated: ${title}.` };
}

export function cancellationMailTexts(title: string): { subject: string; text: string } {
	return { subject: `Cancelled: ${title}`, text: `This event has been cancelled: ${title}.` };
}

/** Exact REPLY mail shared by the web answer route and the scheduling outbox. */
export function buildItipReplyMail(input: {
	uid: string;
	title: string;
	startsAt: Date;
	allDay: boolean;
	timeZone?: string | null;
	recurrenceId?: Date | null;
	sequence: number;
	organizer: string | null;
	attendee: string;
	response: InviteResponse;
	note?: string | null;
}): { subject: string; text: string; ics: string; filename: "reply.ics"; attachmentType: string } {
	return buildReplyMail({
		invite: {
			uid: input.uid,
			allDay: input.allDay,
			recipientZone: input.timeZone || "UTC",
			startsAt: input.startsAt,
			recurrenceId: input.recurrenceId ?? null,
			sequence: input.sequence,
			title: input.title,
			organizer: input.organizer,
		},
		attendee: input.attendee,
		response: input.response,
		note: input.note,
	});
}
