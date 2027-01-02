"use client";

import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import toast from "react-hot-toast";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Spinner } from "@mailflare/plugin-sdk/host/design-system";
import { isTypingInInput, useShortcuts } from "@mailflare/plugin-sdk/host/components/shortcuts";
import { formatUserDate, getUserTimeZone, zonedDateFields } from "@mailflare/plugin-sdk/host/lib/time/utils";
import type { Translator } from "@mailflare/plugin-sdk/host/lib/i18n/utils";
import { eventDisplayColor, eventIsVisible, visibleEvents } from "./event-color";
import { displayStoredAttendee } from "../../../system/lib/calendar/stored-attendees";
import { useAgendaData, findAgendaEvent } from "./agenda-data";
import {
  anchorRestoreScroll, decidePendingOpen, pendingAfterJumpResult, pendingOpenFailed, pendingOpenReplaced,
  shrinkTailExtra, type PendingOpen,
} from "./agenda-window";
import {
  AGENDA_HEIGHTS, agendaGapText, agendaWindowBounds, anchorAt, buildAgendaRows, chunksNeeded,
  dateOfDayNumber, dayNumberOf, defaultSelectedRow, findAnchor, isAgendaEventPast, rowIndexAt,
  rowIndexForDay, type AgendaAnchor, type AgendaRow,
} from "./agenda-rows";
import { resolveAgendaLink } from "./agenda-window";
import { dateKey, formatEventRange, isPendingInvite } from "./utils";
import type { CalendarOccurrenceOverride, CalendarOccurrenceResponse } from "./utils";
import type { CalendarEvent, CalendarListItem } from "./types";
import { AgendaDetails, AgendaDetailsEmpty } from "./agenda-details";
import {
  applyInviteOutcome, clearInviteResult, inviteSuccessMessageKey, resultForMessage, retryInviteAnswer,
  type InviteAnswer, type InviteResults,
} from "./invite-state";
import { InviteResponseStatus, submitInviteAnswer } from "./invite-response";

export type AgendaViewHandle = {
  scrollToDay: (date: Date) => void;
  scrollByDays: (days: number) => void;
  scrollToToday: () => void;
};

export type AgendaEditContext = {
  overrides: Map<string, CalendarOccurrenceOverride[]> | undefined;
  occurrenceResponses: Record<string, CalendarOccurrenceResponse[]>;
};

type AgendaViewProps = {
	today: Date;
	currentTime: number;
	eventsVersion: number;
	calendars?: readonly CalendarListItem[] | null;
  ownAddresses: readonly string[];
  eventFromUrl?: string | null;
  onEventOpened?: () => void;
  onTopDayChange: (day: Date) => void;
  onEdit: (event: CalendarEvent, context: AgendaEditContext) => void;
  onDelete: (event: CalendarEvent) => Promise<boolean>;
  onAnswered: () => void;
};

function matchAgendaEvent(events: CalendarEvent[], eventId: string): CalendarEvent | null {
  const exact = events.find((event) => event.id === eventId);
  if (exact) return exact;
  const series = events.filter((event) => event.id.startsWith(`${eventId}@`));
  if (!series.length) return null;
  const now = Date.now();
  return series.reduce((best, event) => (
    Math.abs(new Date(event.startsAt).getTime() - now) < Math.abs(new Date(best.startsAt).getTime() - now) ? event : best
  ));
}

function DayHeader({ day, todayDay, t }: { day: number; todayDay: number; t: Translator }) {
  const date = dateOfDayNumber(day);
  const current = day === todayDay;
  const name = current ? t("calendar.today") : day === todayDay + 1 ? t("calendar.tomorrow") : formatUserDate(date, { weekday: "long" });
  return (
    <div className={clsx("w-full min-w-0 pt-1.5", current ? "text-accent" : "text-fg")}>
      <div className="text-2xl font-semibold leading-7">{formatUserDate(date, { day: "numeric" })}</div>
      <div className={clsx("truncate text-xs leading-4", current ? "text-accent" : "text-fg-muted")}>{name}</div>
    </div>
  );
}

function AgendaRowItem({
	row, top, selected, tabbable, todayDay, nowText, nowMs, t, calendars, onChoose, onFocusRow,
}: {
	row: AgendaRow;
	top: number;
	selected: boolean;
	tabbable: boolean;
	todayDay: number;
	nowText: string;
	nowMs: number;
	t: Translator;
	calendars?: readonly CalendarListItem[] | null;
	onChoose: (row: AgendaRow) => void;
	onFocusRow: (row: AgendaRow) => void;
}) {
  if (row.kind === "end") {
    return (
      <div className="absolute inset-x-0" style={{ top, height: row.rowHeight }}>
        {row.separator && <div className="absolute inset-x-4 top-0 h-px bg-line-subtle sm:inset-x-5" />}
        <div className="flex h-full items-center justify-center px-4 text-xs text-fg-muted" style={{ paddingTop: row.separator ? 1 : 0 }}>
          {row.endKind === "start" ? t("calendar.agenda.nothingEarlier") : t("calendar.agenda.nothingLater")}
        </div>
      </div>
    );
  }
  const paddingTop = (row.separator ? 1 : 0) + (row.firstRow ? AGENDA_HEIGHTS.sectionPad : 0);
  const event = row.event;
  const openInvitation = !!event && isPendingInvite(event);
  const past = !!event && isAgendaEventPast(event, row.day, todayDay, nowMs);
  const timeText = event ? event.allDay ? t("calendar.allDay") : formatEventRange(event) : "";
  const detailText = event
    ? row.spanDays && row.spanDays > 1 ? t("calendar.agenda.dayOf", { day: row.dayOrdinal ?? 1, count: row.spanDays })
      : event.location ? event.location
      : event.inviteMessageId && event.organizer ? t("calendar.agenda.invitesYou", { name: displayStoredAttendee(event.organizer) })
      : ""
    : "";
  const color = event ? eventDisplayColor(event, calendars) : "";
  const rowDate = dateOfDayNumber(row.day);
  const todayDate = dateOfDayNumber(todayDay);
  const dateLabel = formatUserDate(rowDate, {
    weekday: "long", month: "long", day: "numeric",
    ...(dateKey(rowDate).slice(0, 4) !== dateKey(todayDate).slice(0, 4) ? { year: "numeric" } : {}),
  });
  const ariaLabel = [dateLabel, timeText, event?.title, detailText].filter(Boolean).join(", ") + (openInvitation ? `, ${t("message.reply")}` : "");

  return (
    <div className="absolute inset-x-0" style={{ top, height: row.rowHeight }}>
      {row.separator && <div className="absolute inset-x-4 top-0 h-px bg-line-subtle sm:inset-x-5" />}
      <div
        className="grid h-full grid-cols-[64px_minmax(0,1fr)] px-4 sm:grid-cols-[72px_minmax(0,1fr)] sm:px-5"
        style={{ paddingTop }}
      >
        <div className="relative min-w-0">
          {row.header && <DayHeader day={row.day} todayDay={todayDay} t={t} />}
        </div>
        <div className="relative min-w-0">
          {row.kind === "gap" && (
            <p className="m-0 truncate py-2.5 text-xs leading-4 text-fg-muted">{agendaGapText(row.day, row.endDay, todayDay, t)}</p>
          )}
          {row.kind === "empty" && (
            <p className="m-0 truncate pt-1.5 text-sm leading-5 text-fg-muted">{t("calendar.agenda.noEvents")}</p>
          )}
          {row.kind === "now" && (
            <div className="flex items-center gap-2 px-3" style={{ height: AGENDA_HEIGHTS.nowHeight }}>
              <span className="shrink-0 text-xs font-semibold leading-4 text-accent">{nowText}</span>
              <span className="h-0.5 flex-1 rounded-full bg-accent" aria-hidden="true" />
            </div>
          )}
          {row.kind === "event" && event && (
            <Button
              type="button"
              role="option"
              aria-selected={selected}
              aria-label={ariaLabel}
              tabIndex={tabbable ? 0 : -1}
              data-agenda-row={row.id}
              onFocus={() => onFocusRow(row)}
              onClick={() => onChoose(row)}
              variant="ghost"
              size="icon"
              className={clsx(
                "flex w-full min-w-0 items-stretch justify-start gap-0 whitespace-normal !rounded-row p-0 text-left hover:bg-surface-muted",
                selected && "bg-accent-selected hover:bg-accent-selected",
              )}
              style={{ height: AGENDA_HEIGHTS.eventHeight }}
            >
              <span
                aria-hidden="true"
                className={clsx("my-2 w-1 shrink-0 self-stretch rounded-full", past && "opacity-50")}
                style={{
                  backgroundColor: openInvitation ? "transparent" : color,
                  border: openInvitation ? `1px solid ${color}` : undefined,
                }}
              />
              <span className={clsx("flex min-w-0 flex-1 flex-col justify-center py-2 ps-3 pe-1", past && "opacity-60")}>
                <span className={clsx("truncate text-sm leading-5 font-medium", past ? "text-fg-muted" : "text-fg")}>{event.title}</span>
                <span className="flex min-w-0 items-center gap-2 text-xs leading-4 text-fg-muted">
                  <span className="shrink-0">{timeText}</span>
                  <span className="min-w-0 flex-1 truncate">{detailText}</span>
                  {openInvitation && <span className="shrink-0 text-xs font-medium text-accent">{t("message.reply")}</span>}
                </span>
              </span>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

export const AgendaView = forwardRef<AgendaViewHandle, AgendaViewProps>(function AgendaView({
  today, currentTime, eventsVersion, calendars, ownAddresses, eventFromUrl, onEventOpened, onTopDayChange, onEdit, onDelete, onAnswered,
}, ref) {
  const { t } = useLanguage();
  const { shortcutsEnabled } = useShortcuts();
  const windowBounds = useMemo(() => agendaWindowBounds(today), [today]);
  const todayDay = useMemo(() => dayNumberOf(today), [today]);
  const nowMinute = useMemo(() => {
    const fields = zonedDateFields(new Date(currentTime), getUserTimeZone());
    return fields.getUTCHours() * 60 + fields.getUTCMinutes();
  }, [currentTime]);
  const nowText = useMemo(() => formatUserDate(new Date(currentTime), { hour: "numeric", minute: "2-digit" }), [currentTime]);
  const data = useAgendaData(today, eventsVersion);
  const { jumpDay, clearJumpDay, loadRange, jumpToDay, retry: retryLoad, overrides, occurrenceResponses, failedJumpTarget } = data;
  const [revealedEvent, setRevealedEvent] = useState<CalendarEvent | null>(null);
  const shownEvents = useMemo(() => {
    const visible = visibleEvents(data.events, calendars);
    if (!revealedEvent || visible.some((event) => event.id === revealedEvent.id)) return visible;
    return [...visible, revealedEvent];
  }, [data.events, calendars, revealedEvent]);
  const built = useMemo(() => buildAgendaRows({
    events: shownEvents,
    loadedStart: data.loadedStart,
    loadedEnd: data.loadedEnd,
    windowStart: windowBounds.start,
    windowEnd: windowBounds.end,
    todayDay,
    nowMinute,
  }), [shownEvents, data.loadedStart, data.loadedEnd, windowBounds.start, windowBounds.end, todayDay, nowMinute]);

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const paneRef = useRef<HTMLElement | null>(null);
  const anchorRef = useRef<AgendaAnchor | null>(null);
  const prevRowsRef = useRef<{ rows: AgendaRow[]; prefix: number[] } | null>(null);
  const programmaticScrollRef = useRef<number | null>(null);
  const lastTopDayRef = useRef<number | null>(null);
  const selectionInitRef = useRef(false);
  const previousEventRowsRef = useRef<Array<{ id: string; day: number }>>([]);
  const inviteInFlightRef = useRef(new Set<string>());
  const handledEventUrlRef = useRef<string | null>(null);
  const lookupEventUrlRef = useRef<string | null>(null);
  const builtEventsRef = useRef(built.events);
  const onEventOpenedRef = useRef(onEventOpened);

  const [scrollerNode, setScrollerNode] = useState<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 800 });
  const [isWide, setIsWide] = useState(() => typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedDay, setSelectedDay] = useState(0);
  const [mobileEventId, setMobileEventId] = useState<string | null>(null);
  const [pendingOpen, setPendingOpen] = useState<PendingOpen | null>(null);
  const [tailExtra, setTailExtra] = useState(0);
  const [pinnedDay, setPinnedDay] = useState<number | null>(null);
  const [inviteResults, setInviteResults] = useState<InviteResults>({});
  const [invitePending, setInvitePending] = useState<Record<string, true>>({});

  const setScroller = useCallback((node: HTMLDivElement | null) => {
    scrollerRef.current = node;
    setScrollerNode(node);
  }, []);

  useEffect(() => {
    builtEventsRef.current = built.events;
  }, [built.events]);
  useEffect(() => {
    onEventOpenedRef.current = onEventOpened;
  }, [onEventOpened]);

  const eventRows = useMemo(
    () => built.rows.filter((row): row is AgendaRow & { event: CalendarEvent } => row.kind === "event" && !!row.event),
    [built.rows],
  );
  const selectedRow = useMemo(() => {
    if (!selectedId) return null;
    return eventRows.find((row) => row.event.id === selectedId && row.day === selectedDay)
      ?? eventRows.find((row) => row.event.id === selectedId)
      ?? null;
  }, [eventRows, selectedId, selectedDay]);
  const selectedEvent = selectedRow?.event ?? null;
  const mobileEvent = useMemo(() => {
    if (!mobileEventId) return null;
    return eventRows.find((row) => row.event.id === mobileEventId)?.event ?? null;
  }, [eventRows, mobileEventId]);
  const activeEvent = isWide ? selectedEvent : mobileEvent;
  const activeInviteMessageId = activeEvent?.inviteMessageId ?? null;
  const otherInviteResults = useMemo(
    () => Object.values(inviteResults).filter((result) => result.messageId !== activeInviteMessageId),
    [inviteResults, activeInviteMessageId],
  );
  const effectivePending = useMemo(() => (
    pendingOpen && pendingOpen.jump === "pending" && failedJumpTarget !== null && pendingOpen.targetDay === failedJumpTarget
      ? pendingOpenFailed(pendingOpen)
      : pendingOpen
  ), [pendingOpen, failedJumpTarget]);

  const topDay = useMemo(() => {
    if (jumpDay !== null) return jumpDay;
    if (pinnedDay !== null) return pinnedDay;
    if (!built.rows.length) return todayDay;
    const index = rowIndexAt(built.prefix, viewport.scrollTop + 1);
    if (index < 0 || index >= built.rows.length) return todayDay;
    const row = built.rows[index];
    if (row.kind === "end") return row.endKind === "start" ? windowBounds.start : Math.max(windowBounds.start, windowBounds.end - 1);
    return row.day;
  }, [jumpDay, pinnedDay, built.rows, built.prefix, viewport.scrollTop, todayDay, windowBounds.start, windowBounds.end]);

  const sticky = useMemo(() => {
    if (!built.rows.length) return null;
    const index = rowIndexAt(built.prefix, viewport.scrollTop + 12.5);
    if (index < 0 || index >= built.rows.length) return null;
    const row = built.rows[index];
    if (row.kind === "gap" || row.kind === "end") return null;
    const day = row.day;
    let first = index;
    while (first > 0 && built.rows[first - 1].kind !== "gap" && built.rows[first - 1].kind !== "end" && built.rows[first - 1].day === day) first--;
    let last = index;
    while (last + 1 < built.rows.length && built.rows[last + 1].kind !== "gap" && built.rows[last + 1].kind !== "end" && built.rows[last + 1].day === day) last++;
    const firstY = built.prefix[first];
    const sectionEnd = built.prefix[last + 1];
    if (firstY + (built.rows[first].separator ? 1 : 0) >= viewport.scrollTop) return null;
    const top = Math.min(viewport.scrollTop + 8, sectionEnd - AGENDA_HEIGHTS.headerHeight) - viewport.scrollTop;
    return { day, top };
  }, [built.rows, built.prefix, viewport.scrollTop]);

  const visibleRows = useMemo(() => {
    if (!built.rows.length) return [];
    const overscan = 320;
    const startIndex = Math.max(0, rowIndexAt(built.prefix, Math.max(0, viewport.scrollTop - overscan)));
    const limit = viewport.scrollTop + viewport.height + overscan;
    const endIndex = limit >= built.totalHeight ? built.rows.length - 1 : Math.min(built.rows.length - 1, rowIndexAt(built.prefix, limit));
    const slice: Array<{ row: AgendaRow; index: number }> = [];
    for (let index = startIndex; index <= endIndex; index++) slice.push({ row: built.rows[index], index });
    return slice;
  }, [built.rows, built.prefix, built.totalHeight, viewport.scrollTop, viewport.height]);

  const tabbableRowId = useMemo(() => {
    if (selectedRow?.id && visibleRows.some((entry) => entry.row.id === selectedRow.id)) return selectedRow.id;
    return visibleRows.find((entry) => entry.row.kind === "event")?.row.id ?? null;
  }, [selectedRow, visibleRows]);

  // Header title and month follow the top day; callers update only when the day changes.
  useEffect(() => {
    if (lastTopDayRef.current === topDay) return;
    lastTopDayRef.current = topDay;
    onTopDayChange(dateOfDayNumber(topDay));
  }, [topDay, onTopDayChange]);

  useEffect(() => {
    const scroller = scrollerNode;
    if (!scroller) return;
    const measure = () => {
      const height = scroller.clientHeight;
      setViewport((current) => current.height === height && current.scrollTop === scroller.scrollTop ? current : { height, scrollTop: scroller.scrollTop });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scrollerNode]);

  useEffect(() => {
    const query = window.matchMedia("(min-width: 1024px)");
    const update = () => setIsWide(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (isWide && mobileEventId !== null) {
      // eslint-disable-next-line react/set-state-in-effect -- the dialog gives way to the pane on a wide window
      setMobileEventId(null);
    }
  }, [isWide, mobileEventId]);

  // Open a linked event from the agenda's own data, loading the synced window to find a far one. The helper waits
  // until the calendar list exists, so a hidden calendar's event is revealed as hidden from the first attempt.
  useEffect(() => {
    const source = resolveAgendaLink({ eventFromUrl, calendars, events: data.events, revealedEvent, match: matchAgendaEvent });
    if (source.kind === "idle") {
      handledEventUrlRef.current = null;
      lookupEventUrlRef.current = null;
      return;
    }
    if (source.kind === "wait-calendars" || !eventFromUrl) return;
    if (handledEventUrlRef.current === eventFromUrl) return;
    const revealIfHidden = (event: CalendarEvent) => {
      setRevealedEvent(eventIsVisible(event, calendars) ? null : event);
    };
    const markNotFound = () => {
      handledEventUrlRef.current = eventFromUrl;
      lookupEventUrlRef.current = null;
      toast.error(t("calendar.agenda.eventNotFound"));
      onEventOpenedRef.current?.();
    };
    const openPending = (event: CalendarEvent, targetDay: number) => {
      handledEventUrlRef.current = eventFromUrl;
      setPendingOpen({ eventId: event.id, targetDay, jump: "pending" });
      const result = jumpToDay(targetDay);
      setPendingOpen((current) => current?.eventId === event.id ? pendingAfterJumpResult(current, result) : current);
    };
    if (source.kind === "local") {
      revealIfHidden(source.event);
      openPending(source.event, dayNumberOf(new Date(source.event.startsAt)));
      return;
    }
    if (lookupEventUrlRef.current === eventFromUrl) return;
    lookupEventUrlRef.current = eventFromUrl;
    let cancelled = false;
    void findAgendaEvent(eventFromUrl, today).then((found) => {
      if (cancelled) return;
      if (!found) { markNotFound(); return; }
      const targetDay = dayNumberOf(new Date(found.startsAt));
      if (targetDay < windowBounds.start || targetDay >= windowBounds.end) { markNotFound(); return; }
      revealIfHidden(found);
      openPending(found, targetDay);
    }).catch(() => {
      // A network error is a load error, not "not found"; the lookup ref prevents retrying it in a loop.
      if (!cancelled) toast.error(t("calendar.loadFailed"));
    });
    return () => {
      cancelled = true;
      if (lookupEventUrlRef.current === eventFromUrl && handledEventUrlRef.current !== eventFromUrl) lookupEventUrlRef.current = null;
    };
  }, [eventFromUrl, jumpToDay, today, t, calendars, data.events, revealedEvent, windowBounds.end, windowBounds.start]);

  // A revealed hidden-calendar event stays only while it is the selected one; choosing another hides it again.
  useEffect(() => {
    if (!revealedEvent || effectivePending) return;
    if (selectedId && selectedId !== revealedEvent.id && mobileEventId !== revealedEvent.id) setRevealedEvent(null);
  }, [effectivePending, mobileEventId, revealedEvent, selectedId]);

  const ensureChunks = useMemo(() => {
    return () => {
      const scroller = scrollerRef.current;
      if (!scroller || !built.rows.length) return;
      const height = scroller.clientHeight;
      if (height <= 0) return;
      const need = chunksNeeded({
        rows: built.rows,
        prefix: built.prefix,
        loadedStart: data.loadedStart,
        loadedEnd: data.loadedEnd,
        windowStart: windowBounds.start,
        windowEnd: windowBounds.end,
        contentY: scroller.scrollTop,
        height,
      });
      if (need.earlier) loadRange(need.earlier);
      if (need.later) loadRange(need.later);
    };
  }, [built.rows, built.prefix, data.loadedStart, data.loadedEnd, loadRange, windowBounds.start, windowBounds.end]);

  useEffect(() => {
    ensureChunks();
  }, [ensureChunks, data.loadedStart, data.loadedEnd, viewport.height]);

  function handleScroll() {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const top = scroller.scrollTop;
    const programmatic = programmaticScrollRef.current !== null && Math.abs(top - programmaticScrollRef.current) < 0.5;
    if (programmatic) {
      programmaticScrollRef.current = null;
    } else {
      if (pinnedDay !== null) setPinnedDay(null);
      if (tailExtra > 0) {
        const nextExtra = shrinkTailExtra(tailExtra, top, scroller.clientHeight, built.totalHeight);
        if (nextExtra !== tailExtra) {
          setTailExtra(nextExtra);
          if (canvasRef.current) canvasRef.current.style.height = `${built.totalHeight + nextExtra}px`;
        }
      }
      anchorRef.current = anchorAt(built.rows, built.prefix, top);
    }
    setViewport((current) => current.scrollTop === top ? current : { ...current, scrollTop: top });
    ensureChunks();
  }

  // Keep the row in view where it was while rows change above or below; land jumps at their day.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const canvas = canvasRef.current;
    const rows = built.rows;
    const prefix = built.prefix;
    const total = built.totalHeight;
    if (!scroller || !rows.length) {
      prevRowsRef.current = { rows, prefix };
      return;
    }
    const viewportHeight = scroller.clientHeight || viewport.height;
    const scrollToDayTop = (day: number) => {
      const index = rowIndexForDay(rows, day);
      if (index < 0) return false;
      const y = prefix[index];
      // Pad the end when the day is near the list end or the whole list is shorter than the viewport,
      // so the browser can actually place that day at the top.
      const extra = Math.max(0, viewportHeight + y - total);
      programmaticScrollRef.current = y;
      if (canvas) canvas.style.height = `${total + extra}px`;
      // eslint-disable-next-line react/set-state-in-effect -- scrolling to a day moves the scroll position
      setTailExtra(extra);
      // eslint-disable-next-line react/set-state-in-effect -- scrolling to a day pins the day at the top
      setPinnedDay(day);
      scroller.scrollTop = y;
      setViewport((current) => current.scrollTop === scroller.scrollTop && current.height === viewportHeight ? current : { scrollTop: scroller.scrollTop, height: viewportHeight });
      anchorRef.current = anchorAt(rows, prefix, scroller.scrollTop);
      return true;
    };
    if (jumpDay !== null && scrollToDayTop(jumpDay)) {
      clearJumpDay();
      prevRowsRef.current = { rows, prefix };
      return;
    }
    const previous = prevRowsRef.current;
    const rowsChanged = !!previous && previous.rows !== rows;
    if (rowsChanged) {
      // Keep the visible rows exactly in place across a reload or a late chunk; the pinned day is
      // only a fallback when there is no anchor row to restore.
      const anchor = anchorRef.current;
      const index = anchor ? findAnchor(rows, anchor) : -1;
      if (anchor && index >= 0) {
        const restored = anchorRestoreScroll({
          prefixY: prefix[index], anchorOffset: anchor.offset, totalHeight: total, tailExtra, viewportHeight,
        });
        programmaticScrollRef.current = restored.y;
        if (canvas) canvas.style.height = `${total + restored.extra}px`;
        // eslint-disable-next-line react/set-state-in-effect -- the anchored row no longer needs all of the jump padding
        if (restored.extra !== tailExtra) setTailExtra(restored.extra);
        scroller.scrollTop = restored.y;
        setViewport((current) => current.scrollTop === scroller.scrollTop && current.height === viewportHeight ? current : { scrollTop: scroller.scrollTop, height: viewportHeight });
        anchorRef.current = anchorAt(rows, prefix, scroller.scrollTop);
        prevRowsRef.current = { rows, prefix };
        return;
      }
      if (pinnedDay !== null && scrollToDayTop(pinnedDay)) {
        prevRowsRef.current = { rows, prefix };
        return;
      }
    }
    prevRowsRef.current = { rows, prefix };
  }, [built.rows, built.prefix, built.totalHeight, jumpDay, clearJumpDay, viewport.height, pinnedDay, tailExtra]);

  // Reconcile the selection after a reload: keep it when present, otherwise take the next event.
  useLayoutEffect(() => {
    if (!built.rows.length) return;
    const previousOrder = previousEventRowsRef.current;
    previousEventRowsRef.current = eventRows.map((row) => ({ id: row.event.id, day: row.day }));
    const pendingDecision = decidePendingOpen({
      pending: effectivePending,
      rows: eventRows,
      windowStart: windowBounds.start,
      windowEnd: windowBounds.end,
    });
    if (pendingDecision.kind === "wait") return;
    if (pendingDecision.kind === "clear") {
      // eslint-disable-next-line react/set-state-in-effect -- a failed, replaced or invalid linked-event jump is dropped
      setPendingOpen(null);
      onEventOpenedRef.current?.();
    }
    if (pendingDecision.kind === "open") {
      const target = pendingDecision.row;
      selectionInitRef.current = true;
      // eslint-disable-next-line react/set-state-in-effect -- a linked event becomes the selection
      setSelectedId(target.event.id);
      // eslint-disable-next-line react/set-state-in-effect -- a linked event becomes the selection
      setSelectedDay(target.day);
      // eslint-disable-next-line react/set-state-in-effect -- the linked event is now open
      setPendingOpen(null);
      if (!isWide) {
        // eslint-disable-next-line react/set-state-in-effect -- the linked event opens in the narrow dialog
        setMobileEventId(target.event.id);
      }
      // The jump already put the linked event's day at the top; focusing it must not scroll above that day.
      focusRow(target, false);
      onEventOpenedRef.current?.();
      return;
    }
    if (!selectionInitRef.current) {
      const chosen = defaultSelectedRow({
        rows: built.rows, todayDay, nowMs: currentTime,
        todayLoaded: todayDay >= data.loadedStart && todayDay < data.loadedEnd,
      });
      if (chosen?.event) {
        selectionInitRef.current = true;
        // eslint-disable-next-line react/set-state-in-effect -- the first rows choose the running or next event
        setSelectedId(chosen.event.id);
        // eslint-disable-next-line react/set-state-in-effect -- the first rows choose the running or next event
        setSelectedDay(chosen.day);
      }
      return;
    }
    if (mobileEventId && !eventRows.some((row) => row.event.id === mobileEventId)) {
      // eslint-disable-next-line react/set-state-in-effect -- the event opened in the dialog disappeared
      setMobileEventId(null);
    }
    if (!selectedId) return;
    const onSelectedDay = eventRows.some((row) => row.event.id === selectedId && row.day === selectedDay);
    if (onSelectedDay) return;
    const sameEvent = eventRows.find((row) => row.event.id === selectedId);
    if (sameEvent) {
      // eslint-disable-next-line react/set-state-in-effect -- the occurrence moved to another day
      setSelectedDay(sameEvent.day);
      return;
    }
    const oldIndex = previousOrder.findIndex((row) => row.id === selectedId && row.day === selectedDay);
    let next: (typeof eventRows)[number] | undefined;
    if (oldIndex >= 0) {
      for (let index = oldIndex + 1; index < previousOrder.length && !next; index++) {
        const old = previousOrder[index];
        next = eventRows.find((row) => row.event.id === old.id);
      }
      for (let index = oldIndex - 1; index >= 0 && !next; index--) {
        const old = previousOrder[index];
        next = eventRows.find((row) => row.event.id === old.id);
      }
    }
    next ??= eventRows.find((row) => row.day >= selectedDay) ?? eventRows[0];
    if (next) {
      // eslint-disable-next-line react/set-state-in-effect -- the selected event was removed; take the next
      setSelectedId(next.event.id);
      // eslint-disable-next-line react/set-state-in-effect -- the selected event was removed; take the next
      setSelectedDay(next.day);
    } else {
      // eslint-disable-next-line react/set-state-in-effect -- nothing is left to select
      setSelectedId(null);
      // eslint-disable-next-line react/set-state-in-effect -- nothing is left to select
      setSelectedDay(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- focusRow only scrolls and focuses the row in the current render; its inputs are covered by built.rows
  }, [built.rows, eventRows, selectedId, selectedDay, todayDay, currentTime, data.loadedStart, data.loadedEnd, effectivePending, mobileEventId, isWide, windowBounds.start, windowBounds.end]);

  const navigateToDay = useCallback((day: number) => {
    setPendingOpen((current) => pendingOpenReplaced(current));
    jumpToDay(day);
  }, [jumpToDay]);

  useImperativeHandle(ref, () => ({
    scrollToDay(date: Date) {
      navigateToDay(dayNumberOf(date));
    },
    scrollByDays(days: number) {
      navigateToDay((pinnedDay ?? topDay) + days);
    },
    scrollToToday() {
      navigateToDay(todayDay);
    },
  }), [navigateToDay, pinnedDay, topDay, todayDay]);

  function editEventWithData(event: CalendarEvent) {
    onEdit(event, { overrides, occurrenceResponses });
  }

  async function respondInvite(event: CalendarEvent, answer: InviteAnswer) {
    const messageId = event.inviteMessageId;
    if (!messageId || inviteInFlightRef.current.has(messageId)) return;
    inviteInFlightRef.current.add(messageId);
    setInvitePending((current) => ({ ...current, [messageId]: true }));
    try {
      const outcome = await submitInviteAnswer(messageId, answer, t);
      setInviteResults((current) => applyInviteOutcome(current, { messageId, answer, title: event.title, outcome }));
      const successKey = inviteSuccessMessageKey(outcome, answer);
      if (successKey) toast.success(t(successKey));
      onAnswered();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("invite.failed"));
    } finally {
      inviteInFlightRef.current.delete(messageId);
      setInvitePending((current) => {
        if (!(messageId in current)) return current;
        const next = { ...current };
        delete next[messageId];
        return next;
      });
    }
  }

  async function retryInvite(messageId: string) {
    const stored = resultForMessage(inviteResults, messageId);
    if (!stored || inviteInFlightRef.current.has(messageId)) return;
    const answer = retryInviteAnswer(stored);
    inviteInFlightRef.current.add(messageId);
    setInvitePending((current) => ({ ...current, [messageId]: true }));
    try {
      const outcome = await submitInviteAnswer(messageId, answer, t);
      setInviteResults((current) => applyInviteOutcome(current, { messageId, answer, title: stored.title, outcome }));
      const successKey = inviteSuccessMessageKey(outcome, answer);
      if (successKey) toast.success(t(successKey));
      onAnswered();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("invite.failed"));
    } finally {
      inviteInFlightRef.current.delete(messageId);
      setInvitePending((current) => {
        if (!(messageId in current)) return current;
        const next = { ...current };
        delete next[messageId];
        return next;
      });
    }
  }

  function dismissInvite(messageId: string) {
    setInviteResults((current) => clearInviteResult(current, messageId));
  }

  async function handleDelete(event: CalendarEvent) {
    if (isPendingInvite(event)) return;
    const deleted = await onDelete(event);
    if (deleted) setMobileEventId(null);
  }

  function selectFocusedRow(row: AgendaRow) {
    if (!row.event) return;
    if (selectedId === row.event.id && selectedDay === row.day) return;
    setSelectedId(row.event.id);
    setSelectedDay(row.day);
  }

  function chooseRow(row: AgendaRow) {
    if (!row.event) return;
    setSelectedId(row.event.id);
    setSelectedDay(row.day);
    if (!isWide) setMobileEventId(row.event.id);
  }

  function ensureRowVisible(row: AgendaRow) {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const index = built.rows.indexOf(row);
    if (index < 0) return;
    const topLimit = 16;
    const top = built.prefix[index];
    const bottom = top + row.rowHeight;
    let y = scroller.scrollTop;
    // A row already fully in view keeps its place; only an off-screen row pulls the scroll position.
    if (top < y) y = Math.max(0, top - topLimit);
    else if (bottom > y + scroller.clientHeight - 12) y = bottom - scroller.clientHeight + 12;
    else return;
    if (Math.abs(y - scroller.scrollTop) < 0.5) return;
    if (pinnedDay !== null) setPinnedDay(null);
    if (tailExtra > 0) {
      setTailExtra(0);
      if (canvasRef.current) canvasRef.current.style.height = `${built.totalHeight}px`;
    }
    programmaticScrollRef.current = null;
    scroller.scrollTop = y;
    anchorRef.current = anchorAt(built.rows, built.prefix, scroller.scrollTop);
    setViewport((current) => current.scrollTop === scroller.scrollTop ? current : { ...current, scrollTop: scroller.scrollTop });
  }

  function focusRow(row: AgendaRow, ensureVisible = true) {
    if (ensureVisible) ensureRowVisible(row);
    requestAnimationFrame(() => {
      const element = scrollerRef.current?.querySelector<HTMLElement>(`[data-agenda-row="${CSS.escape(row.id)}"]`);
      element?.focus({ preventScroll: true });
    });
  }

  function moveSelection(step: number, focusedRowId?: string | null) {
    if (!eventRows.length) return;
    const focused = focusedRowId ? eventRows.find((row) => row.id === focusedRowId) : undefined;
    const current = focused ?? selectedRow;
    const currentIndex = current ? eventRows.indexOf(current) : -1;
    let nextIndex = -1;
    if (currentIndex < 0) {
      nextIndex = step > 0 ? 0 : eventRows.length - 1;
    } else {
      const currentEventId = eventRows[currentIndex].event.id;
      for (let index = currentIndex + step; index >= 0 && index < eventRows.length; index += step) {
        if (eventRows[index].event.id !== currentEventId) { nextIndex = index; break; }
      }
    }
    if (nextIndex < 0) return;
    const target = eventRows[nextIndex];
    setSelectedId(target.event.id);
    setSelectedDay(target.day);
    focusRow(target);
  }

  function moveToEdge(last: boolean) {
    if (!eventRows.length) return;
    const target = eventRows[last ? eventRows.length - 1 : 0];
    setSelectedId(target.event.id);
    setSelectedDay(target.day);
    focusRow(target);
  }

  function openDetails(row: AgendaRow | null) {
    if (!row?.event) return;
    setSelectedId(row.event.id);
    setSelectedDay(row.day);
    if (isWide) paneRef.current?.focus();
    else setMobileEventId(row.event.id);
  }

  const keyboardActions = useRef({
    moveSelection, moveToEdge, openDetails, editEventWithData, handleDelete, selectFocusedRow,
    findRow: (id: string) => built.rows.find((row) => row.id === id) ?? null,
    selectedRow, isWide, paneRef,
  });
  // Keep the key handler current without re-registering it on every scroll render.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs after every render so the handler reads current actions
  useEffect(() => {
    keyboardActions.current = {
      moveSelection, moveToEdge, openDetails, editEventWithData, handleDelete, selectFocusedRow,
      findRow: (id: string) => built.rows.find((row) => row.id === id) ?? null,
      selectedRow, isWide, paneRef,
    };
  });

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (!shortcutsEnabled) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (isTypingInInput(target)) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (target?.closest('[role="menu"], [role="menuitem"]')) return;
      const interactive = target?.closest("a, button, input, textarea, select, [contenteditable='true']");
      const inList = target?.closest("[data-agenda-list='true']");
      if (interactive && !inList) return;
      const actions = keyboardActions.current;
      const rowElement = target?.closest<HTMLElement>("[data-agenda-row]");
      const focusedRow = rowElement?.getAttribute("data-agenda-row") ? actions.findRow(rowElement.getAttribute("data-agenda-row") ?? "") : null;
      const targetRow = focusedRow?.event ? focusedRow : actions.selectedRow;
      const key = event.key;
      if (key === "j" || key === "J" || key === "ArrowDown") { event.preventDefault(); actions.moveSelection(1, focusedRow?.event ? focusedRow.id : null); return; }
      if (key === "k" || key === "K" || key === "ArrowUp") { event.preventDefault(); actions.moveSelection(-1, focusedRow?.event ? focusedRow.id : null); return; }
      if (key === "Home") { event.preventDefault(); actions.moveToEdge(false); return; }
      if (key === "End") { event.preventDefault(); actions.moveToEdge(true); return; }
      if (key === "Enter") {
        if (!targetRow?.event) return;
        event.preventDefault();
        actions.selectFocusedRow(targetRow);
        actions.openDetails(targetRow);
        return;
      }
      if (key === "e" || key === "E") {
        if (!targetRow?.event || isPendingInvite(targetRow.event)) return;
        event.preventDefault();
        actions.selectFocusedRow(targetRow);
        actions.editEventWithData(targetRow.event);
        return;
      }
      if (key === "Delete" || key === "Backspace") {
        if (!targetRow?.event) return;
        event.preventDefault();
        if (isPendingInvite(targetRow.event)) return;
        actions.selectFocusedRow(targetRow);
        void actions.handleDelete(targetRow.event);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shortcutsEnabled]);

  return (
    <div className="flex h-full min-h-0 min-w-0 bg-surface">
      <section className="relative flex h-full min-h-0 w-full min-w-0 flex-col bg-surface lg:w-[420px] lg:shrink-0" aria-label={t("calendar.agenda")}>
        {data.error && (
          <div role="alert" className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-warning-tint px-4 py-2 text-xs text-fg">
            <span>{t("calendar.loadFailed")}</span>
            <Button type="button" size="sm" variant="outline" onClick={retryLoad}>{t("undo.retry")}</Button>
          </div>
        )}
        {otherInviteResults.map((result) => (
          <div key={result.messageId} className="shrink-0 space-y-1 border-b border-line bg-surface px-4 py-2.5">
            {result.title && <p className="m-0 truncate text-xs font-medium text-fg">{result.title}</p>}
            <InviteResponseStatus
              result={result}
              pending={!!invitePending[result.messageId]}
              t={t}
              onRetry={() => void retryInvite(result.messageId)}
              onDismiss={() => dismissInvite(result.messageId)}
            />
          </div>
        ))}
        <div className="relative min-h-0 flex-1">
          {built.rows.length === 0 && data.loading && !data.error ? (
            <div role="status" className="flex h-full items-center justify-center gap-2 text-sm text-fg-muted">
              <Spinner size="sm" />
              {t("calendar.agenda.loading")}
            </div>
          ) : (
            <div
              ref={setScroller}
              data-agenda-list="true"
              onScroll={handleScroll}
              tabIndex={-1}
              role="listbox"
              aria-label={t("calendar.agenda")}
              className="h-full min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain outline-none"
            >
              <div ref={canvasRef} className="relative w-full" style={{ height: built.totalHeight + tailExtra }}>
                {visibleRows.map(({ row, index }) => (
                  <AgendaRowItem
                    key={row.id}
                    row={row}
                    top={built.prefix[index]}
                    selected={!!selectedRow && selectedRow.id === row.id}
                    tabbable={row.id === tabbableRowId}
                    todayDay={todayDay}
                    nowText={nowText}
                    nowMs={currentTime}
                    t={t}
                    calendars={calendars}
                    onChoose={chooseRow}
                    onFocusRow={selectFocusedRow}
                  />
                ))}
                {sticky && (
                  <div className="pointer-events-none absolute inset-x-0 z-20 px-4 sm:px-5" style={{ top: viewport.scrollTop + sticky.top }}>
                    <div className="grid grid-cols-[64px_minmax(0,1fr)] sm:grid-cols-[72px_minmax(0,1fr)]">
                      <div className="bg-surface">
                        <DayHeader day={sticky.day} todayDay={todayDay} t={t} />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
          {data.loading && built.rows.length > 0 && (
            <div role="status" className="pointer-events-none absolute bottom-3 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1 text-xs text-fg-muted shadow-panel">
              <Spinner size="sm" />
              {t("calendar.agenda.loading")}
            </div>
          )}
        </div>
      </section>

      <aside
        ref={paneRef}
        tabIndex={-1}
        aria-label={selectedEvent ? selectedEvent.title : t("calendar.agenda")}
        className="hidden min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-l border-line bg-surface outline-none lg:flex"
      >
        {selectedEvent ? (
          <AgendaDetails
            key={selectedEvent.inviteMessageId ?? selectedEvent.id}
            event={selectedEvent}
            today={today}
            calendars={calendars}
            occurrenceResponses={occurrenceResponses}
            ownAddresses={ownAddresses}
            inviteResult={resultForMessage(inviteResults, selectedEvent.inviteMessageId)}
            invitePending={!!(selectedEvent.inviteMessageId && invitePending[selectedEvent.inviteMessageId])}
            onEdit={editEventWithData}
            onDelete={handleDelete}
            onInviteRespond={(event, answer) => void respondInvite(event, answer)}
            onInviteRetry={(messageId) => void retryInvite(messageId)}
            onInviteDismiss={dismissInvite}
          />
        ) : (
          <AgendaDetailsEmpty label={t("calendar.agenda.selectEvent")} />
        )}
      </aside>

      {!isWide && mobileEvent && (
        <Dialog open onOpenChange={(open) => { if (!open) setMobileEventId(null); }}>
          <DialogContent
            className="max-h-[calc(100dvh-2rem)] w-[min(520px,calc(100vw-32px))] overflow-y-auto p-4 sm:p-6"
            closeLabel={t("navigation.close")}
          >
            <DialogHeader className="sr-only">
              <DialogTitle>{mobileEvent.title}</DialogTitle>
              <DialogDescription>{t("calendar.agenda")}</DialogDescription>
            </DialogHeader>
            <AgendaDetails
              key={mobileEvent.inviteMessageId ?? mobileEvent.id}
              variant="dialog"
              event={mobileEvent}
              today={today}
              calendars={calendars}
              occurrenceResponses={occurrenceResponses}
              ownAddresses={ownAddresses}
              inviteResult={resultForMessage(inviteResults, mobileEvent.inviteMessageId)}
              invitePending={!!(mobileEvent.inviteMessageId && invitePending[mobileEvent.inviteMessageId])}
              onEdit={editEventWithData}
              onDelete={handleDelete}
              onInviteRespond={(event, answer) => void respondInvite(event, answer)}
              onInviteRetry={(messageId) => void retryInvite(messageId)}
              onInviteDismiss={dismissInvite}
            />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
});
