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

export type GuestAnswer = "accepted" | "tentative" | "declined" | "needs-action" | "none";

export type GuestRow = {
  email: string;
  /** Null means we cannot know this guest's answer and show no status text at all. */
  answer: GuestAnswer | null;
  isOwn: boolean;
  delivery: "refused" | "unknown" | "expired" | null;
};

export function normalizeAddress(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/^mailto:/i, "").trim().toLowerCase();
}

function answerFromStatus(status: string | null | undefined): GuestAnswer | null {
  const value = (status ?? "").trim().toLowerCase();
  if (value === "accepted" || value === "yes") return "accepted";
  if (value === "tentative" || value === "maybe") return "tentative";
  if (value === "declined" || value === "no") return "declined";
  if (value === "needs-action") return "needs-action";
  return null;
}

function responseFor(guest: string, event: CalendarEvent): string {
  const wanted = normalizeAddress(guest);
  try {
    const responses = JSON.parse(event.attendeeResponses || "{}") as Record<string, string>;
    const found = Object.entries(responses).find(([email]) => normalizeAddress(email) === wanted);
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
  const wanted = normalizeAddress(guest);
  const entry = (occurrenceResponses[seriesId] ?? []).find((item) => item.occurrenceMs === occurrenceMs && normalizeAddress(item.guest) === wanted);
  return entry?.status ?? "";
}

function participantStatusFor(event: CalendarEvent): Map<string, string> {
  const statuses = new Map<string, string>();
  if (!event.participants) return statuses;
  try {
    const parsed = JSON.parse(event.participants) as unknown;
    const values = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" ? Object.values(parsed as Record<string, unknown>) : [];
    for (const value of values) {
      if (!value || typeof value !== "object") continue;
      const participant = value as Record<string, unknown>;
      const address = normalizeAddress(
        typeof participant.calendarAddress === "string" ? participant.calendarAddress
          : typeof participant.email === "string" ? participant.email : "",
      );
      const status = typeof participant.participationStatus === "string" ? participant.participationStatus : "";
      if (address && status) statuses.set(address, status);
    }
  } catch { /* ignore malformed participant data */ }
  return statuses;
}

/** A received invitation has the message id, or is organized by someone who is not one of the user's addresses. */
export function isReceivedInvite(event: CalendarEvent, ownAddresses: readonly string[] = []): boolean {
  const own = new Set(ownAddresses.map(normalizeAddress).filter(Boolean));
  const organizer = normalizeAddress(event.organizer);
  return !!event.inviteMessageId || (!!organizer && own.size > 0 && !own.has(organizer));
}

/**
 * Each guest's answer and delivery state. For received invitations the user's own row shows
 * `responseStatus`, known other answers come from `participants`, and unknown guests get no
 * status text; organized events keep "No answer yet" for guests who have not replied yet.
 */
export function guestRows(
  event: CalendarEvent,
  attendees: string[],
  occurrenceResponses: Record<string, Array<{ occurrenceMs: number; guest: string; status: string }>>,
  ownAddresses: readonly string[] = [],
): GuestRow[] {
  const organizer = normalizeAddress(event.organizer);
  const own = new Set(ownAddresses.map(normalizeAddress).filter(Boolean));
  const received = isReceivedInvite(event, ownAddresses);
  const participants = received ? participantStatusFor(event) : null;
  const ownAnswer = received ? answerFromStatus(event.responseStatus) ?? "needs-action" : null;
  const inviteStatuses = event.inviteStatuses ?? {};
  const rows: GuestRow[] = [];
  const seen = new Set<string>();
  for (const raw of attendees) {
    const email = raw.trim();
    const normalized = normalizeAddress(email);
    if (!normalized || normalized === organizer || seen.has(normalized)) continue;
    seen.add(normalized);
    const isOwn = received && own.has(normalized);
    let answer: GuestAnswer | null;
    if (received) {
      if (isOwn) {
        answer = ownAnswer;
      } else {
        const status = answerFromStatus(participants?.get(normalized));
        answer = status === "accepted" || status === "tentative" || status === "declined" ? status : null;
      }
    } else {
      const status = occurrenceResponseFor(email, event, occurrenceResponses) || responseFor(email, event);
      const parsed = answerFromStatus(status);
      answer = parsed === "needs-action" ? "none" : parsed ?? "none";
    }
    const delivery = inviteStatuses[normalized];
    const problem = delivery?.state === "refused" || delivery?.state === "unknown" || delivery?.state === "expired" ? delivery.state : null;
    rows.push({ email, answer, isOwn, delivery: problem });
  }
  return rows;
}

/** The user's own answer when it cannot be attached to a guest row (their address is not known on the client). */
export function ownInviteAnswer(
  event: CalendarEvent,
  ownAddresses: readonly string[],
  guests: readonly GuestRow[],
): GuestAnswer | null {
  if (!isReceivedInvite(event, ownAddresses)) return null;
  if (!event.inviteMessageId && !event.responseStatus) return null;
  if (guests.some((guest) => guest.isOwn)) return null;
  return answerFromStatus(event.responseStatus) ?? "needs-action";
}
