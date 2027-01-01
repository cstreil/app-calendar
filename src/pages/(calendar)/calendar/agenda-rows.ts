import { defaultTranslator, type Translator } from "@mailflare/plugin-sdk/host/lib/i18n/utils";
import { dateFromZonedFields, formatUserDate, getUserTimeZone, zonedDateFields } from "@mailflare/plugin-sdk/host/lib/time/utils";
import type { CalendarEvent } from "./types";
import { addMonths, calendarTimeZone, dateKey, startOfDay, startOfMonth } from "./utils";

export const AGENDA_DAY_MS = 86_400_000;
export const AGENDA_CHUNK_DAYS = 28;
export const AGENDA_WINDOW_SPAN = 56;
export const AGENDA_EDGE_PAD = 14;

export type AgendaHeights = {
  sectionPad: number;
  headerHeight: number;
  headerPadTop: number;
  eventHeight: number;
  nowHeight: number;
  gapHeight: number;
  endHeight: number;
  emptyHeight: number;
};

/** Fixed row heights in pixels; the list's prefix sums and the CSS rows use the same numbers. */
export const AGENDA_HEIGHTS: AgendaHeights = {
  sectionPad: 12,
  headerHeight: 50,
  headerPadTop: 6,
  eventHeight: 52,
  nowHeight: 24,
  gapHeight: 36,
  endHeight: 40,
  emptyHeight: 2 * 12 + 50,
};

export type AgendaRowKind = "gap" | "empty" | "event" | "now" | "end";

export type AgendaRow = {
  id: string;
  kind: AgendaRowKind;
  /** First civil day the row covers, as a day number. */
  day: number;
  /** Exclusive end day (the day after the last one) for gap rows; day + 1 otherwise. */
  endDay: number;
  event?: CalendarEvent;
  /** 1-based day within a multi-day event. */
  dayOrdinal?: number;
  spanDays?: number;
  header: boolean;
  firstRow: boolean;
  lastRow: boolean;
  separator: boolean;
  rowHeight: number;
  endKind?: "start" | "end";
};

export type AgendaDayEvent = {
  event: CalendarEvent;
  allDay: boolean;
  startMinute: number;
  dayOrdinal: number;
  spanDays: number;
};

export type AgendaBuild = {
  rows: AgendaRow[];
  prefix: number[];
  totalHeight: number;
  events: CalendarEvent[];
  counts: Record<number, number>;
};

export type AgendaAnchor = {
  id: string;
  kind: AgendaRowKind;
  day: number;
  endKind: string;
  offset: number;
};

export type AgendaChunkRange = { start: number; end: number };

function dayNumberInZone(value: Date, timeZone: string): number {
  const fields = zonedDateFields(value, timeZone);
  return Date.UTC(fields.getUTCFullYear(), fields.getUTCMonth(), fields.getUTCDate()) / AGENDA_DAY_MS;
}

export function dayNumberOf(value: Date): number {
  const key = dateKey(value);
  return Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10))) / AGENDA_DAY_MS;
}

/** A local noon of the civil day, so formatting never lands on the neighbouring day. */
export function dateOfDayNumber(day: number): Date {
  const fields = new Date(day * AGENDA_DAY_MS);
  fields.setUTCHours(12, 0, 0, 0);
  return dateFromZonedFields(fields, getUserTimeZone());
}

/** Local midnight at the start of the civil day. */
export function dayStartDate(day: number): Date {
  const fields = new Date(day * AGENDA_DAY_MS);
  fields.setUTCHours(0, 0, 0, 0);
  return dateFromZonedFields(fields, getUserTimeZone());
}

export function eventStartMinute(event: CalendarEvent): number {
  if (event.allDay) return 0;
  const fields = zonedDateFields(new Date(event.startsAt), getUserTimeZone());
  return fields.getUTCHours() * 60 + fields.getUTCMinutes();
}

/**
 * The days an event covers. A midnight end belongs to the day before, never the next day;
 * an all-day end is midnight after its last day; an event without length still shows one day.
 */
export function eventDaySpan(event: Pick<CalendarEvent, "startsAt" | "endsAt" | "allDay"> & { timeZone?: string | null }): { startDay: number; endDayExclusive: number; spanDays: number } {
  const start = new Date(event.startsAt);
  const end = new Date(event.endsAt);
  if (event.allDay) {
    // An all-day date is the date in its own zone; in every viewer zone it stays that many days.
    const zone = calendarTimeZone(event as CalendarEvent);
    const startDay = dayNumberInZone(start, zone);
    if (!(end.getTime() > start.getTime())) return { startDay, endDayExclusive: startDay + 1, spanDays: 1 };
    const endDayExclusive = Math.max(startDay + 1, dayNumberInZone(end, zone));
    return { startDay, endDayExclusive, spanDays: endDayExclusive - startDay };
  }
  const startDay = dayNumberOf(start);
  if (!(end.getTime() > start.getTime())) return { startDay, endDayExclusive: startDay + 1, spanDays: 1 };
  const endDay = dayNumberOf(end);
  const endsAtMidnight = end.getTime() === startOfDay(end).getTime();
  const endDayExclusive = endsAtMidnight ? Math.max(startDay + 1, endDay) : endDay + 1;
  return { startDay, endDayExclusive, spanDays: Math.max(1, endDayExclusive - startDay) };
}

function compareDayEvents(a: AgendaDayEvent, b: AgendaDayEvent): number {
  return Number(b.allDay) - Number(a.allDay)
    || a.startMinute - b.startMinute
    || a.event.title.localeCompare(b.event.title);
}

function computePrefix(rows: AgendaRow[]): number[] {
  const prefix = [0];
  for (let i = 0; i < rows.length; i++) prefix.push(prefix[i] + rows[i].rowHeight);
  return prefix;
}

export function buildAgendaRows(input: {
  events: CalendarEvent[];
  loadedStart: number;
  loadedEnd: number;
  windowStart: number;
  windowEnd: number;
  todayDay: number;
  nowMinute: number;
  heights?: Partial<AgendaHeights>;
}): AgendaBuild {
  const h = { ...AGENDA_HEIGHTS, ...input.heights };
  const dayEvents = new Map<number, AgendaDayEvent[]>();
  const occurrences = new Map<string, CalendarEvent>();
  const counts: Record<number, number> = {};

  for (const event of input.events) {
    const dedupeKey = `${event.id}|${event.startsAt}|${event.endsAt}|${event.title}`;
    if (occurrences.has(dedupeKey)) continue;
    occurrences.set(dedupeKey, event);
    const { startDay, endDayExclusive, spanDays } = eventDaySpan(event);
    const lastVisibleDay = Math.min(endDayExclusive - 1, input.loadedEnd - 1);
    for (let day = Math.max(startDay, input.loadedStart); day <= lastVisibleDay; day++) {
      const entry: AgendaDayEvent = {
        event,
        allDay: event.allDay === true,
        // A continuing day of a multi-day event belongs at the top of the day, not at its first day's time.
        startMinute: day === startDay ? eventStartMinute(event) : 0,
        dayOrdinal: day - startDay + 1,
        spanDays,
      };
      let list = dayEvents.get(day);
      if (!list) { list = []; dayEvents.set(day, list); }
      list.push(entry);
      counts[day] = (counts[day] ?? 0) + 1;
    }
  }
  for (const list of dayEvents.values()) list.sort(compareDayEvents);

  const rows: AgendaRow[] = [];
  const endRow = (kind: "start" | "end", day: number, separator: boolean): AgendaRow => ({
    id: `x:${kind}`, kind: "end", day, endDay: day + 1,
    header: false, firstRow: false, lastRow: false, separator,
    rowHeight: h.endHeight + (separator ? 1 : 0), endKind: kind,
  });

  if (input.loadedEnd > input.loadedStart) {
    if (input.loadedStart <= input.windowStart) rows.push(endRow("start", input.windowStart, false));
    let day = input.loadedStart;
    while (day < input.loadedEnd) {
      const events = dayEvents.get(day) ?? [];
      const isToday = day === input.todayDay;
      if (events.length === 0 && !isToday) {
        let end = day + 1;
        while (end < input.loadedEnd && end !== input.todayDay && !(dayEvents.get(end)?.length)) end++;
        const separator = rows.length > 0;
        rows.push({
          id: `g:${day}`, kind: "gap", day, endDay: end,
          header: false, firstRow: false, lastRow: false, separator,
          rowHeight: h.gapHeight + (separator ? 1 : 0),
        });
        day = end;
        continue;
      }
      if (events.length === 0) {
        const separator = rows.length > 0;
        rows.push({
          id: `d:${day}`, kind: "empty", day, endDay: day + 1,
          header: true, firstRow: true, lastRow: true, separator,
          rowHeight: h.emptyHeight + (separator ? 1 : 0),
        });
        day++;
        continue;
      }
      const section: Array<{ kind: "event"; item: AgendaDayEvent } | { kind: "now" }> = [];
      let nowPlaced = false;
      for (const item of events) {
        if (isToday && !nowPlaced && !item.allDay && item.startMinute > input.nowMinute) {
          section.push({ kind: "now" });
          nowPlaced = true;
        }
        section.push({ kind: "event", item });
      }
      if (isToday && !nowPlaced) section.push({ kind: "now" });
      const contentHeights = section.map((entry) => entry.kind === "now" ? h.nowHeight : h.eventHeight);
      const contentSum = contentHeights.reduce((sum, value) => sum + value, 0);
      const separator = rows.length > 0;
      const extra = Math.max(0, h.headerHeight - contentSum);
      for (let i = 0; i < section.length; i++) {
        const first = i === 0;
        const last = i === section.length - 1;
        const entry = section[i];
        const base = {
          day, endDay: day + 1, header: first, firstRow: first, lastRow: last,
          separator: first && separator,
          rowHeight: contentHeights[i] + (first ? h.sectionPad : 0) + (last ? h.sectionPad : 0)
            + (first && separator ? 1 : 0) + (last ? extra : 0),
        };
        if (entry.kind === "event") {
          rows.push({
            ...base,
            id: `e:${entry.item.event.id}:${day}`, kind: "event", event: entry.item.event,
            dayOrdinal: entry.item.dayOrdinal, spanDays: entry.item.spanDays,
          });
        } else {
          rows.push({ ...base, id: `n:${day}`, kind: "now" });
        }
      }
      day++;
    }
    if (input.loadedEnd >= input.windowEnd) rows.push(endRow("end", input.loadedEnd, rows.length > 0));
  }

  const prefix = computePrefix(rows);
  return {
    rows, prefix, totalHeight: prefix[rows.length], counts,
    events: [...occurrences.values()],
  };
}

export function rowIndexAt(prefix: number[], y: number): number {
  const count = prefix.length - 1;
  if (count <= 0) return -1;
  if (y <= 0) return 0;
  if (y >= prefix[count]) return count - 1;
  let lo = 0;
  let hi = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (prefix[mid + 1] <= y) lo = mid + 1;
    else if (prefix[mid] > y) hi = mid - 1;
    else return mid;
  }
  return Math.max(0, Math.min(count - 1, lo));
}

export function rowIndexForDay(rows: AgendaRow[], day: number): number {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind === "end") continue;
    if (row.kind === "gap" ? day >= row.day && day < row.endDay : row.day === day) return i;
  }
  return -1;
}

export function anchorAt(rows: AgendaRow[], prefix: number[], contentY: number): AgendaAnchor | null {
  const index = rowIndexAt(prefix, contentY);
  if (index < 0 || index >= rows.length) return null;
  const row = rows[index];
  return {
    id: row.id, kind: row.kind, day: row.day, endKind: row.endKind ?? "",
    offset: contentY - prefix[index],
  };
}

export function findAnchor(rows: AgendaRow[], anchor: AgendaAnchor | null): number {
  if (!anchor || !rows.length) return -1;
  let index = rows.findIndex((row) => row.id === anchor.id);
  if (index >= 0) return index;
  if (anchor.kind === "end") {
    index = rows.findIndex((row) => row.kind === "end" && row.endKind === anchor.endKind);
    if (index >= 0) return index;
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind === "end") continue;
    if (row.kind === "gap" ? anchor.day >= row.day && anchor.day < row.endDay : row.day === anchor.day) return i;
  }
  let closest = -1;
  let distance = Infinity;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind === "end") continue;
    const d = anchor.day < row.day ? row.day - anchor.day
      : anchor.day >= row.endDay ? anchor.day - row.endDay + 1 : 0;
    if (d < distance) { distance = d; closest = i; }
  }
  return closest >= 0 ? closest : rows.length - 1;
}

export function dayAtY(rows: AgendaRow[], prefix: number[], y: number, top: boolean): number {
  const index = rowIndexAt(prefix, y);
  if (index < 0 || index >= rows.length) return 0;
  const row = rows[index];
  if (row.kind === "gap") return top ? row.day : row.endDay - 1;
  if (row.kind === "end") return row.endKind === "start" ? row.day : row.day - 1;
  return row.day;
}

/**
 * The next missing ranges to request. A range is only asked for when the visible days
 * come near the loaded edge, and only the missing 28-day step is returned.
 */
export function chunksNeeded(input: {
  rows: AgendaRow[];
  prefix: number[];
  loadedStart: number;
  loadedEnd: number;
  windowStart: number;
  windowEnd: number;
  chunkDays?: number;
  contentY: number;
  height: number;
}): { earlier: AgendaChunkRange | null; later: AgendaChunkRange | null } {
  const { loadedStart, loadedEnd, rows, prefix } = input;
  if (!(loadedEnd > loadedStart) || !rows.length) return { earlier: null, later: null };
  const windowStart = input.windowStart ?? loadedStart;
  const windowEnd = input.windowEnd ?? loadedEnd;
  const chunkDays = input.chunkDays ?? AGENDA_CHUNK_DAYS;
  const total = prefix[rows.length];
  const height = Math.max(0, input.height ?? 0);
  const contentY = input.contentY ?? 0;
  const topY = Math.max(0, Math.min(Math.max(0, total - 0.001), contentY));
  const bottomY = Math.max(0, Math.min(Math.max(0, total - 0.001), contentY + height));
  const top = dayAtY(rows, prefix, topY, true);
  const bottom = contentY + height >= total - 0.01 ? loadedEnd - 1 : dayAtY(rows, prefix, bottomY, false);
  return {
    earlier: loadedStart > windowStart && Math.max(windowStart, top - chunkDays) < loadedStart
      ? { start: Math.max(windowStart, loadedStart - chunkDays), end: loadedStart }
      : null,
    later: loadedEnd < windowEnd && Math.min(windowEnd, bottom + 1 + chunkDays) > loadedEnd
      ? { start: loadedEnd, end: Math.min(windowEnd, loadedEnd + chunkDays) }
      : null,
  };
}

export function agendaWindowBounds(today: Date): { start: number; end: number } {
  return {
    start: dayNumberOf(startOfMonth(addMonths(today, -12))),
    end: dayNumberOf(startOfMonth(addMonths(today, 25))),
  };
}

/** The 56-day window around a target day, clamped to the synced window; null when the day is outside it. */
export function agendaWindowRange(target: number, windowStart: number, windowEnd: number): AgendaChunkRange | null {
  if (target < windowStart || target >= windowEnd) return null;
  const wanted = Math.max(windowStart, Math.min(target - AGENDA_EDGE_PAD, windowEnd - AGENDA_WINDOW_SPAN));
  const start = Math.max(windowStart, Math.min(wanted, windowEnd - 1));
  const end = Math.min(windowEnd, Math.max(start + AGENDA_WINDOW_SPAN, Math.min(target + 1, windowEnd)));
  return { start, end };
}

function formatGapDay(date: Date, today: Date, withMonth: boolean, short: boolean): string {
  const options: Intl.DateTimeFormatOptions = { weekday: short ? "short" : "long", day: "numeric" };
  if (withMonth) options.month = short ? "short" : "long";
  if (dateKey(date).slice(0, 4) !== dateKey(today).slice(0, 4)) options.year = "numeric";
  return formatUserDate(date, options);
}

/**
 * The quiet line for a run of empty days: one day, two days or a range. The month is named
 * only when the run is not in today's month (short with two or more dates), the year only
 * when it is not today's year.
 */
export function agendaGapText(startDay: number, endDay: number, todayDay: number, t: Translator = defaultTranslator): string {
  const count = endDay - startDay;
  if (count <= 0) return "";
  const first = dateOfDayNumber(startDay);
  const last = dateOfDayNumber(endDay - 1);
  const today = dateOfDayNumber(todayDay);
  const firstMonth = dateKey(first).slice(0, 7);
  const lastMonth = dateKey(last).slice(0, 7);
  const todayMonth = dateKey(today).slice(0, 7);
  const sameMonth = firstMonth === lastMonth;
  const currentMonth = sameMonth && firstMonth === todayMonth;
  const withMonth = !currentMonth;
  const short = withMonth && count > 1;
  const finished = (date: Date) => formatGapDay(date, today, withMonth, short);
  if (count === 1) return t("calendar.agenda.nothingOnOne", { date: finished(first) });
  if (count === 2) return t("calendar.agenda.nothingOnTwo", { first: finished(first), second: finished(last) });
  return t("calendar.agenda.nothingOnRange", { first: finished(first), last: finished(last) });
}

/** Whether an event occurrence on `day` is over; all-day events stay current for the whole day. */
export function isAgendaEventPast(event: CalendarEvent, day: number, todayDay: number, nowMs: number): boolean {
  if (event.allDay) return day < todayDay;
  return new Date(event.endsAt).getTime() <= nowMs;
}

/**
 * The running or next event when the list opens: today's first timed event that is not over,
 * then today's all-day event, then the next day's first timed event, then the first future one.
 */
export function defaultSelectedRow(input: {
  rows: AgendaRow[];
  todayDay: number;
  nowMs: number;
  todayLoaded: boolean;
}): AgendaRow | null {
  const { rows, todayDay, nowMs, todayLoaded } = input;
  const eventRows = rows.filter((row): row is AgendaRow & { event: CalendarEvent } => row.kind === "event" && !!row.event);
  if (!eventRows.length) return null;
  let chosen: AgendaRow | null = null;
  if (todayLoaded) {
    chosen = eventRows.find((row) => row.day === todayDay && !row.event.allDay && !isAgendaEventPast(row.event, todayDay, todayDay, nowMs)) ?? null;
    if (!chosen) chosen = eventRows.find((row) => row.day === todayDay && row.event.allDay) ?? null;
    if (!chosen) {
      const later = eventRows.find((row) => row.day > todayDay) ?? null;
      if (later) chosen = eventRows.find((row) => row.day === later.day && !row.event.allDay) ?? later;
    }
  }
  if (!chosen) {
    const base = todayLoaded ? todayDay : (eventRows[0]?.day ?? todayDay);
    chosen = eventRows.find((row) => row.day > base && !row.event.allDay) ?? null;
    if (!chosen) chosen = eventRows.find((row) => row.day > base) ?? null;
    if (!chosen) chosen = eventRows.find((row) => row.day >= base && !isAgendaEventPast(row.event, row.day, todayDay, nowMs)) ?? null;
  }
  return chosen ?? eventRows[0];
}
