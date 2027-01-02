"use client";

import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Button } from "@mailflare/plugin-sdk/host/design-system";
import {
  AlignLeft, Bell, CalendarClock, CalendarDays, Edit04, ExternalLink, MapPin, Trash2, UsersRound, Video,
} from "@mailflare/plugin-sdk/host/components/icons";
import { displayStoredAttendee, readStoredAttendees } from "../../../system/lib/calendar/stored-attendees";
import { isPendingInvite } from "./utils";
import { eventCalendar, eventDisplayColor, opaqueColor } from "./event-color";
import type { CalendarOccurrenceResponse } from "./utils";
import type { CalendarEvent, CalendarListItem } from "./types";
import { InviteResponseButtons, InviteResponseStatus } from "./invite-response";
import type { InviteAnswer, StoredInviteResult } from "./invite-state";
import {
  eventReminderText, eventRepeatText, eventScheduleText, guestRows, linkifyText, ownInviteAnswer,
  splitMeetingLink, type GuestAnswer,
} from "./agenda-details-utils";

const answerClass: Record<GuestAnswer, string> = {
  accepted: "text-success-accent",
  tentative: "text-warning",
  declined: "text-fg-muted",
  "needs-action": "text-fg-muted",
  none: "text-fg-subtle",
};

export function AgendaDetailsEmpty({ label }: { label: string }) {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center px-7 pb-16 text-center">
      <div className="mb-4 grid size-16 shrink-0 place-items-center rounded-full bg-field text-fg-muted">
        <CalendarClock size={28} aria-hidden="true" />
      </div>
      <p className="m-0 max-w-[264px] text-sm leading-5 text-fg-muted">{label}</p>
    </div>
  );
}

export function AgendaDetails({
  event,
  today,
  calendars,
  occurrenceResponses,
  ownAddresses,
  variant = "pane",
  inviteResult,
  invitePending,
  onEdit,
  onDelete,
  onInviteRespond,
  onInviteRetry,
  onInviteDismiss,
}: {
  event: CalendarEvent;
  today: Date;
  calendars?: readonly CalendarListItem[] | null;
  occurrenceResponses: Record<string, CalendarOccurrenceResponse[]>;
  ownAddresses: readonly string[];
  variant?: "pane" | "dialog";
  inviteResult: StoredInviteResult | null;
  invitePending: boolean;
  onEdit: (event: CalendarEvent) => void;
  onDelete: (event: CalendarEvent) => void | Promise<void>;
  onInviteRespond: (event: CalendarEvent, answer: InviteAnswer) => void;
  onInviteRetry: (messageId: string) => void;
  onInviteDismiss: (messageId: string) => void;
}) {
  const { t } = useLanguage();
  const openInvitation = isPendingInvite(event);
  const inviteMessageId = event.inviteMessageId ?? null;
  const boundResult = inviteResult?.messageId === inviteMessageId ? inviteResult : null;
  const guests = guestRows(event, readStoredAttendees(event.attendees), occurrenceResponses, ownAddresses);
  const ownAnswer = ownInviteAnswer(event, ownAddresses, guests);
  const { notes, url: meetingUrl } = splitMeetingLink(event.description);
  const eventCal = calendars?.length ? eventCalendar(event, calendars) : null;
  const calendar = eventCal && calendars && calendars.length > 1 ? eventCal : null;
  const hiddenCalendar = !!eventCal && eventCal.isVisible === false;
  const calendarDot = eventCal ? opaqueColor(eventCal.color) : opaqueColor(eventDisplayColor(event, calendars));
  const schedule = eventScheduleText(event, t, today);
  const repeat = eventRepeatText(event, t);
  const reminder = eventReminderText(event.reminderMinutes, t);
  const organizer = event.organizer ? displayStoredAttendee(event.organizer) : "";
  const answerLabels: Record<GuestAnswer, string> = {
    accepted: t("invite.acceptedLabel"),
    tentative: t("invite.maybe"),
    declined: t("invite.declinedLabel"),
    "needs-action": t("invite.needsConfirmation"),
    none: t("calendar.agenda.noAnswer"),
  };

  return (
    <div className={variant === "pane" ? "flex h-full min-h-0 flex-col" : "flex flex-col"}>
      <div className={variant === "pane" ? "flex h-[48px] shrink-0 items-center justify-end gap-0.5 px-2" : "flex shrink-0 items-center justify-start gap-0.5 pb-2 pr-8"}>
        {!openInvitation && (
          <>
            <Button type="button" variant="ghost" size="sm" className="gap-1.5 text-fg-secondary" onClick={() => onEdit(event)}>
              <Edit04 size={16} aria-hidden="true" />
              {t("calendar.editEvent")}
            </Button>
            <Button type="button" variant="ghost" size="sm" className="gap-1.5 text-fg-secondary" onClick={() => void onDelete(event)}>
              <Trash2 size={16} aria-hidden="true" />
              {t("common.delete")}
            </Button>
          </>
        )}
      </div>
      <div className={variant === "pane" ? "min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain scrollbar-gutter-stable" : "min-w-0"}>
        <div className={variant === "pane" ? "mx-auto w-full max-w-[640px] space-y-5 px-5 pb-12 pt-2 lg:px-7" : "mx-auto w-full max-w-[640px] space-y-5 pb-2"}>
          <div className="space-y-1">
            <h2 className="m-0 break-words text-2xl font-semibold leading-7 tracking-[-0.015em] text-fg">{event.title}</h2>
            {openInvitation && <p className="m-0 text-sm text-fg-muted">{t("invite.pending")}</p>}
            {hiddenCalendar && <p role="note" className="m-0 text-xs text-fg-muted">{t("calendar.hiddenCalendarHint")}</p>}
          </div>

          <div className="space-y-2.5">
            <div className="flex items-start gap-3 text-sm">
              <CalendarClock size={16} className="mt-0.5 shrink-0 text-fg-muted" aria-hidden="true" />
              <div className="min-w-0 space-y-1">
                <p className="m-0 break-words text-fg-body">{schedule}</p>
                {repeat && <p className="m-0 break-words text-xs text-fg-muted">{t("calendar.repeat")}: {repeat}</p>}
                {reminder && <p className="m-0 flex items-center gap-1.5 text-xs text-fg-muted"><Bell size={13} aria-hidden="true" />{t("calendar.reminder")}: {reminder}</p>}
              </div>
            </div>
            {calendar && (
              <div className="flex items-start gap-3 text-sm">
                <CalendarDays size={16} className="mt-0.5 shrink-0 text-fg-muted" aria-hidden="true" />
                <p className="m-0 flex min-w-0 items-center gap-2 break-words text-fg-body">
                  <span className="block size-2.5 shrink-0 rounded-full" style={{ backgroundColor: calendarDot }} aria-hidden="true" />
                  <span className="min-w-0 break-words">{calendar.name}</span>
                </p>
              </div>
            )}
            {event.location && (
              <div className="flex items-start gap-3 text-sm">
                <MapPin size={16} className="mt-0.5 shrink-0 text-fg-muted" aria-hidden="true" />
                <p className="m-0 min-w-0 break-words text-fg-body">{event.location}</p>
              </div>
            )}
            {meetingUrl && (
              <div className="flex items-start gap-3 text-sm">
                <Video size={16} className="mt-0.5 shrink-0 text-fg-muted" aria-hidden="true" />
                <a href={meetingUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-w-0 items-center gap-1 text-accent-strong hover:underline">
                  <span>{t("calendar.agenda.videoCall")}</span>
                  <ExternalLink size={13} aria-hidden="true" />
                </a>
              </div>
            )}
            {organizer && (
              <div className="flex items-start gap-3 text-sm">
                <UsersRound size={16} className="mt-0.5 shrink-0 text-fg-muted" aria-hidden="true" />
                <p className="m-0 min-w-0 break-words text-fg-body"><span className="text-fg-muted">{t("invite.organizerRole")}: </span>{organizer}</p>
              </div>
            )}
          </div>

          {openInvitation && inviteMessageId && (
            <section className="space-y-3 rounded-panel border border-line p-4">
              {!boundResult?.gone && (
                <InviteResponseButtons
                  messageId={inviteMessageId}
                  pending={invitePending}
                  t={t}
                  onRespond={(answer) => onInviteRespond(event, answer)}
                />
              )}
              {boundResult && (
                <InviteResponseStatus
                  result={boundResult}
                  pending={invitePending}
                  t={t}
                  onRetry={() => onInviteRetry(boundResult.messageId)}
                  onDismiss={() => onInviteDismiss(boundResult.messageId)}
                />
              )}
            </section>
          )}

          {!openInvitation && boundResult && (
            <section className="space-y-3">
              <InviteResponseStatus
                result={boundResult}
                pending={invitePending}
                t={t}
                onRetry={() => onInviteRetry(boundResult.messageId)}
                onDismiss={() => onInviteDismiss(boundResult.messageId)}
              />
            </section>
          )}

          {!openInvitation && inviteMessageId && (
            <div>
              <a href={`/inbox/${inviteMessageId}`} className="text-sm font-medium text-accent-strong hover:underline">{t("invite.openMessage")}</a>
            </div>
          )}

          {ownAnswer && (
            <p className="m-0 text-sm text-fg-body">
              <span className="text-fg-muted">{t("calendar.agenda.yourAnswer")}: </span>
              <span className={`font-medium ${answerClass[ownAnswer]}`}>{answerLabels[ownAnswer]}</span>
            </p>
          )}

          {guests.length > 0 && (
            <section className="space-y-2">
              <h3 className="m-0 text-sm font-semibold text-fg">{t("calendar.agenda.guests")}</h3>
              <ul className="m-0 list-none space-y-2 p-0">
                {guests.map((guest) => (
                  <li key={guest.email} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-sm">
                    <span className="min-w-0 break-words text-fg-body">{displayStoredAttendee(guest.email)}</span>
                    {guest.answer !== null && (
                      <span className={`shrink-0 text-xs font-medium ${answerClass[guest.answer]}`}>{answerLabels[guest.answer]}</span>
                    )}
                    {guest.delivery && (
                      <span className="w-full text-xs text-warning">
                        {guest.delivery === "unknown" ? t("calendar.deliveryUnknown") : t("calendar.deliveryNotDelivered")}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {notes && (
            <section className="space-y-2">
              <h3 className="m-0 flex items-center gap-1.5 text-sm font-semibold text-fg">
                <AlignLeft size={15} className="text-fg-muted" aria-hidden="true" />
                {t("note.title")}
              </h3>
              <p className="m-0 whitespace-pre-wrap break-words text-sm leading-6 text-fg-body">
                {linkifyText(notes).map((segment, index) => (segment.type === "link"
                  ? <a key={index} href={segment.href} target="_blank" rel="noopener noreferrer" className="break-all text-accent-strong underline underline-offset-2 hover:text-accent">{segment.value}</a>
                  : <span key={index}>{segment.value}</span>))}
              </p>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
