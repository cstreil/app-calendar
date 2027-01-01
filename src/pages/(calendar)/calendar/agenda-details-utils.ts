import type { Translator } from "@mailflare/plugin-sdk/host/lib/i18n/utils";
import { REMINDER_MINUTE_OPTIONS } from "@mailflare/plugin-sdk/host/lib/calendar/reminder-utils";
import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";
import { formatUserDate } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { dateKey, formatEventTime } from "./utils";
import { dateOfDayNumber, eventDaySpan } from "./agenda-rows";
import type { CalendarEvent } from "./types";

export type TextSegment = { type: "text"; value: string } | { type: "link"; value: string; href: string };

/** Splits off the "Video call: <url>" line the meetings service adds to the notes. */
export function splitMeetingLink(description: string | null | undefined): { notes: string; url: string } {
  const text = description ?? "";
  const match = /(?:^|\n)Video call: (https?:\/\/[^\s]+)[ \t]*(?=\n|$)/.exec(text);
  if (!match) return { notes: text.trim(), url: "" };
  const url = match[1];
  const notes = text.replace(match[0], "").replace(/\n{3,}/g, "\n\n").trim();
  return { notes, url: /^https?:\/\//i.test(url) ? url : "" };
}

/** Text with only http(s) links turned into links; line breaks stay in the surrounding element. */
export function linkifyText(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const pattern = /https?:\/\/[^\s<>"']+/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) segments.push({ type: "text", value: text.slice(last, index) });
    let url = match[0];
    let trailing = "";
    while (/[.,;:!?)\]]$/.test(url)) {
      trailing = url.slice(-1) + trailing;
      url = url.slice(0, -1);
    }
    if (/^https?:\/\//i.test(url)) segments.push({ type: "link", value: url, href: url });
    else segments.push({ type: "text", value: url });
    if (trailing) segments.push({ type: "text", value: trailing });
    last = index + match[0].length;
  }
  if (last < text.length) segments.push({ type: "text", value: text.slice(last) });
  return segments;
}

function detailDate(date: Date, today: Date): string {
  const sameYear = dateKey(date).slice(0, 4) === dateKey(today).slice(0, 4);
  return formatUserDate(date, { weekday: "long", month: "long", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

/** The event's date and time in words, all-day ranges inclusive and midnight ends on their day. */
export function eventScheduleText(event: CalendarEvent, t: Translator, today: Date): string {
  if (event.allDay) {
    const span = eventDaySpan(event);
    const first = dateOfDayNumber(span.startDay);
    const last = dateOfDayNumber(span.endDayExclusive - 1);
    const dates = span.spanDays > 1 ? `${detailDate(first, today)} – ${detailDate(last, today)}` : detailDate(first, today);
    return `${dates} · ${t("calendar.allDay")}`;
  }
  const start = new Date(event.startsAt);
  const end = new Date(event.endsAt);
  const startDay = dateKey(start);
  const endDay = dateKey(end);
  const startText = `${detailDate(start, today)}, ${formatEventTime(start)}`;
  const endText = `${startDay === endDay ? "" : `${detailDate(end, today)}, `}${formatEventTime(end)}`;
  return `${startText} – ${endText}`;
}

/** Repeat in the project's existing wording, or null when the event does not repeat. */
export function eventRepeatText(event: CalendarEvent, t: Translator): string | null {
  if (event.repeat === "none") return null;
  const key = `calendar.repeat.${event.repeat}` as TranslationKey;
  const label = t(key);
  return label === key ? null : label;
}

export function eventReminderText(minutes: number | null | undefined, t: Translator): string | null {
  if (minutes == null) return null;
  if ((REMINDER_MINUTE_OPTIONS as readonly number[]).includes(minutes)) {
    return t(`calendar.reminder.m${minutes}` as TranslationKey);
  }
  return `${minutes} min`;
}

export type GuestAnswer = "accepted" | "tentative" | "declined" | "none";

export type GuestRow = {
  email: string;
  answer: GuestAnswer;
  delivery: "refused" | "unknown" | "expired" | null;
};

function responseFor(guest: string, event: CalendarEvent): string {
  try {
    const responses = JSON.parse(event.attendeeResponses || "{}") as Record<string, string>;
    const found = Object.entries(responses).find(([email]) => email.toLowerCase() === guest.toLowerCase());
    return found?.[1] ?? "";
  } catch {
    return "";
  }
}

function occurrenceResponseFor(guest: string, event: CalendarEvent, occurrenceResponses: Record<string, Array<{ occurrenceMs: number; guest: string; status: string }>>): string {
  const separator = event.id.lastIndexOf("@");
  if (separator <= 0) return "";
  const seriesId = event.id.slice(0, separator);
  const occurrenceMs = Number(event.id.slice(separator + 1));
  if (!Number.isSafeInteger(occurrenceMs)) return "";
  const entry = (occurrenceResponses[seriesId] ?? []).find((item) => item.occurrenceMs === occurrenceMs && item.guest.toLowerCase() === guest.toLowerCase());
  return entry?.status ?? "";
}

/** Each guest's answer (per-occurrence answer first) and the delivery state of their invitation. */
export function guestRows(
  event: CalendarEvent,
  attendees: string[],
  occurrenceResponses: Record<string, Array<{ occurrenceMs: number; guest: string; status: string }>>,
): GuestRow[] {
  const statuses = event.inviteStatuses ?? {};
  return attendees.map((email) => {
    const status = (occurrenceResponseFor(email, event, occurrenceResponses) || responseFor(email, event)).toLowerCase();
    const answer: GuestAnswer = status === "accepted" || status === "yes" ? "accepted"
      : status === "tentative" || status === "maybe" ? "tentative"
      : status === "declined" || status === "no" ? "declined"
      : "none";
    const delivery = statuses[email.toLowerCase()];
    const problem = delivery?.state === "refused" || delivery?.state === "unknown" || delivery?.state === "expired" ? delivery.state : null;
    return { email, answer, delivery: problem };
  });
}
