"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import type { CalendarEvent } from "./types";
import {
  agendaWindowBounds, agendaWindowRange, dayNumberOf, dayStartDate, type AgendaChunkRange,
} from "./agenda-rows";
import {
  agendaFailedRequest, applyAgendaChunk, agendaLoadedRange, canLoadEdgeRange, clearFailedJump,
  clearFailedOnSuccess, jumpDayAfterFailure, planAgendaNavigation, planAgendaReload,
  planAgendaRequestFailure, planAgendaVersionChange, planAgendaWindowSuccess,
  type AgendaFailedRequest, type AgendaJumpResult, type AgendaLoadMode, type AgendaRequestSummary,
} from "./agenda-window";
import {
  expandCalendarEvents, toCalendarOverrides,
  type CalendarOccurrenceOverride, type CalendarOccurrenceResponse, type CalendarOverridesInput,
} from "./utils";

type Chunk = { start: number; end: number; events: CalendarEvent[] };

type InFlight = {
  controller: AbortController;
  mode: AgendaLoadMode;
  version: number;
  start: number;
  end: number;
  targetDay?: number;
  pendingKey: string;
};

type EventsResponse = {
  events?: CalendarEvent[];
  overrides?: CalendarOverridesInput;
  occurrenceResponses?: Record<string, CalendarOccurrenceResponse[]>;
};

export type AgendaData = {
  events: CalendarEvent[];
  occurrenceResponses: Record<string, CalendarOccurrenceResponse[]>;
  overrides: Map<string, CalendarOccurrenceOverride[]> | undefined;
  loadedStart: number;
  loadedEnd: number;
  loading: boolean;
  error: boolean;
  /** The day the list should scroll to once its rows are ready (today on opening, a far jump target). */
  jumpDay: number | null;
  clearJumpDay: () => void;
  loadRange: (range: AgendaChunkRange) => void;
  jumpToDay: (day: number) => AgendaJumpResult;
  retry: () => void;
  /** Target day of the latest failed far jump for the current version, if any. */
  failedJumpTarget: number | null;
};

function mergeResponses(previous: Record<string, CalendarOccurrenceResponse[]>, next: Record<string, CalendarOccurrenceResponse[]> | undefined) {
  if (!next) return previous;
  // A new chunk carries every reply of the series it returns, so its entries replace older ones.
  return { ...previous, ...next };
}

function mergeOverrides(previous: Map<string, CalendarOccurrenceOverride[]> | undefined, next: Map<string, CalendarOccurrenceOverride[]> | undefined) {
  if (!next?.size) return previous;
  if (!previous?.size) return next;
  const merged = new Map(previous);
  for (const [id, list] of next) merged.set(id, list);
  return merged;
}

/** Finds an event by id in the synced window for a `/calendar?event=…` link that is outside the loaded days. */
export async function findAgendaEvent(eventId: string, today: Date): Promise<CalendarEvent | null> {
  const bounds = agendaWindowBounds(today);
  const start = dayStartDate(bounds.start);
  const end = dayStartDate(bounds.end);
  const query = new URLSearchParams({ start: start.toISOString(), end: end.toISOString() });
  const response = await authFetch(`/api/calendar/events?${query.toString()}`);
  // Only a successful response without the event means "not found"; network/server errors are load errors.
  if (!response.ok) throw new Error("load failed");
  const data = await response.json() as EventsResponse;
  const events = expandCalendarEvents(data.events ?? [], start, end, toCalendarOverrides(data.overrides));
  const exact = events.find((event) => event.id === eventId);
  if (exact) return exact;
  // A link to a series keeps its base id: pick the occurrence nearest to now.
  const series = events.filter((event) => event.id.startsWith(`${eventId}@`));
  if (!series.length) return null;
  const now = Date.now();
  return series.reduce((best, event) => (
    Math.abs(new Date(event.startsAt).getTime() - now) < Math.abs(new Date(best.startsAt).getTime() - now) ? event : best
  ));
}

/**
 * Loads agenda days in steps: 56 days around today at first, then 28-day steps near the
 * loaded edges, within 12 months back to 24 months ahead. Far jumps replace the loaded
 * window. Loaded chunks are always one contiguous range; answers from an older version are dropped.
 */
export function useAgendaData(today: Date, eventsVersion: number): AgendaData {
  const todayDay = useMemo(() => dayNumberOf(today), [today]);
  const window = useMemo(() => agendaWindowBounds(today), [today]);

  const [chunks, setChunks] = useState<Chunk[]>([]);
  const chunksRef = useRef<Chunk[]>([]);
  const [occurrenceResponses, setOccurrenceResponses] = useState<Record<string, CalendarOccurrenceResponse[]>>({});
  const [overrides, setOverrides] = useState<Map<string, CalendarOccurrenceOverride[]> | undefined>(undefined);
  const [pending, setPending] = useState<Record<string, true>>({});
  const [failed, setFailed] = useState<AgendaFailedRequest[]>([]);
  const failedRef = useRef<AgendaFailedRequest[]>([]);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [jumpDay, setJumpDay] = useState<number | null>(() => todayDay);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(new Map<string, InFlight>());
  const requestSeqRef = useRef(0);
  const versionRef = useRef(eventsVersion);
  // Set on a version change; cleared only when a full-window load of the current version succeeds.
  const reloadNeededRef = useRef(false);
  const maybeRequestReloadRef = useRef<() => void>(() => {});

  const setFailedNow = useCallback((updater: (current: AgendaFailedRequest[]) => AgendaFailedRequest[]) => {
    const next = updater(failedRef.current);
    if (next === failedRef.current) return;
    failedRef.current = next;
    setFailed(next);
  }, []);

  const abortRequests = useCallback((modes?: AgendaLoadMode[]) => {
    const removedPending: string[] = [];
    for (const [key, request] of [...inFlightRef.current]) {
      if (modes && !modes.includes(request.mode)) continue;
      request.controller.abort();
      inFlightRef.current.delete(key);
      removedPending.push(request.pendingKey);
    }
    if (!removedPending.length) return;
    setPending((current) => {
      let next = current;
      for (const key of removedPending) {
        if (!(key in next)) continue;
        if (next === current) next = { ...current };
        delete next[key];
      }
      return next;
    });
  }, []);

  const requestSummaries = useCallback((): AgendaRequestSummary[] => (
    [...inFlightRef.current.values()].map((request) => ({
      mode: request.mode, version: request.version, start: request.start, end: request.end,
      ...(request.targetDay !== undefined ? { targetDay: request.targetDay } : {}),
    }))
  ), []);

  const hasReplaceInFlight = useCallback(() => {
    for (const request of inFlightRef.current.values()) {
      if (request.mode === "initial" || request.mode === "reload" || request.mode === "jump") return true;
    }
    return false;
  }, []);

  const requestRange = useCallback((start: number, end: number, mode: AgendaLoadMode, targetDay?: number) => {
    if (end <= start) return;
    const version = versionRef.current;
    for (const existing of inFlightRef.current.values()) {
      if (existing.start === start && existing.end === end && existing.mode === mode && existing.version === version) return;
    }
    const controller = new AbortController();
    const seq = requestSeqRef.current++;
    const pendingKey = `${seq}|${mode}`;
    inFlightRef.current.set(pendingKey, {
      controller, mode, version, start, end, pendingKey,
      ...(targetDay !== undefined ? { targetDay } : {}),
    });
    setPending((current) => ({ ...current, [pendingKey]: true }));
    const query = new URLSearchParams({ start: dayStartDate(start).toISOString(), end: dayStartDate(end).toISOString() });
    void authFetch(`/api/calendar/events?${query.toString()}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("load failed");
        return await response.json() as EventsResponse;
      })
      .then((data) => {
        const decision = planAgendaWindowSuccess({
          mode, requestVersion: version, currentVersion: versionRef.current,
          reloadNeeded: reloadNeededRef.current, aborted: controller.signal.aborted,
        });
        if (!decision.apply || !mountedRef.current) return;
        const parsedOverrides = toCalendarOverrides(data.overrides);
        const events = expandCalendarEvents(data.events ?? [], dayStartDate(start), dayStartDate(end), parsedOverrides);
        const chunk: Chunk = { start, end, events };
        const nextChunks = applyAgendaChunk(chunksRef.current, chunk, mode);
        // A late chunk that does not touch the loaded range would leave an unloaded hole; drop it.
        if (!nextChunks) return;
        chunksRef.current = nextChunks;
        setChunks(nextChunks);
        const replace = mode === "initial" || mode === "reload" || mode === "jump";
        if (replace) {
          setOccurrenceResponses(data.occurrenceResponses ?? {});
          setOverrides(parsedOverrides);
          if (targetDay !== undefined) setJumpDay(targetDay);
        } else {
          setOccurrenceResponses((current) => mergeResponses(current, data.occurrenceResponses));
          setOverrides((current) => mergeOverrides(current, parsedOverrides));
        }
        reloadNeededRef.current = decision.reloadNeeded;
        setFailedNow((current) => clearFailedOnSuccess(current, {
          start, end, fullWindow: decision.clearAllFailed,
        }));
        setLoadedOnce(true);
      })
      .catch(() => {
        const failure = planAgendaRequestFailure({
          mode, requestVersion: version, currentVersion: versionRef.current,
          reloadNeeded: reloadNeededRef.current, aborted: controller.signal.aborted,
        });
        if (!failure.recordFailure || !mountedRef.current) return;
        reloadNeededRef.current = failure.reloadNeeded;
        const entry: AgendaFailedRequest = agendaFailedRequest({ start, end, mode, version, targetDay });
        setFailedNow((current) => current.some((item) => (
          item.start === start && item.end === end && item.mode === mode && item.version === version
        )) ? current : [...current, entry]);
        if (mode === "initial" || mode === "jump") {
          setJumpDay((current) => jumpDayAfterFailure(current, targetDay));
        }
        setLoadedOnce(true);
      })
      .finally(() => {
        const stored = inFlightRef.current.get(pendingKey);
        if (stored?.controller === controller) inFlightRef.current.delete(pendingKey);
        setPending((current) => {
          if (!(pendingKey in current)) return current;
          const next = { ...current };
          delete next[pendingKey];
          return next;
        });
        if (mountedRef.current) maybeRequestReloadRef.current();
      });
  }, [setFailedNow]);

  const loadRange = useCallback((range: AgendaChunkRange) => {
    const current = chunksRef.current;
    if (!canLoadEdgeRange({ chunks: current, range, replacing: hasReplaceInFlight() })) return;
    const loaded = agendaLoadedRange(current);
    if (!loaded) return;
    requestRange(range.start, range.end, range.end === loaded.start ? "earlier" : "later");
  }, [hasReplaceInFlight, requestRange]);

  const maybeRequestReload = useCallback(() => {
    const loaded = agendaLoadedRange(chunksRef.current);
    const todayRange = agendaWindowRange(todayDay, window.start, window.end);
    const plan = planAgendaReload({
      reloadNeeded: reloadNeededRef.current,
      requests: requestSummaries(),
      failed: failedRef.current,
      loaded,
      todayDay,
      todayRange,
      version: versionRef.current,
    });
    if (plan.kind === "window") requestRange(plan.range.start, plan.range.end, plan.mode, plan.targetDay);
  }, [requestRange, requestSummaries, todayDay, window.end, window.start]);

  useEffect(() => {
    maybeRequestReloadRef.current = maybeRequestReload;
  }, [maybeRequestReload]);

  const jumpToDay = useCallback((day: number): AgendaJumpResult => {
    const loaded = agendaLoadedRange(chunksRef.current);
    const plan = planAgendaNavigation({
      day,
      loaded,
      windowStart: window.start,
      windowEnd: window.end,
      requests: requestSummaries(),
      reloadNeeded: reloadNeededRef.current,
      failed: failedRef.current,
      version: versionRef.current,
    });
    if (plan.kind === "ignore") return "outside";
    if (plan.kind === "scroll") {
      if (plan.abortJump) abortRequests(["jump"]);
      setJumpDay(plan.jumpDay);
      if (plan.startReload) maybeRequestReload();
      return "loaded";
    }
    abortRequests();
    setFailedNow((current) => clearFailedJump(current, plan.jumpDay));
    requestRange(plan.range.start, plan.range.end, "jump", plan.jumpDay);
    setJumpDay(plan.jumpDay);
    return "requested";
  }, [abortRequests, maybeRequestReload, requestRange, requestSummaries, setFailedNow, window.end, window.start]);

  const retry = useCallback(() => {
    const entries = failedRef.current;
    if (!entries.length) return;
    setFailedNow(() => []);
    for (const entry of entries) {
      if (entry.mode === "earlier" || entry.mode === "later") loadRange({ start: entry.start, end: entry.end });
      else requestRange(entry.start, entry.end, entry.mode, entry.targetDay);
    }
  }, [loadRange, requestRange, setFailedNow]);

  const clearJumpDay = useCallback(() => setJumpDay(null), []);

  // Opening today's window. Every full-window load replaces the chunk list, so midnight never appends.
  useEffect(() => {
    mountedRef.current = true;
    const range = agendaWindowRange(todayDay, window.start, window.end);
    if (!range) return;
    // eslint-disable-next-line react/set-state-in-effect -- opening today's window aborts older requests
    abortRequests();
    reloadNeededRef.current = false;
    // eslint-disable-next-line react/set-state-in-effect -- opening today resets old error banners
    setFailedNow(() => []);
    // eslint-disable-next-line react/set-state-in-effect -- the window follows today at midnight
    setJumpDay(todayDay);
    requestRange(range.start, range.end, "initial", todayDay);
  }, [abortRequests, requestRange, setFailedNow, todayDay, window.end, window.start]);

  useEffect(() => () => {
    mountedRef.current = false;
    abortRequests();
  }, [abortRequests]);

  // A saved change needs fresh data, even if a navigation interrupts the request.
  useEffect(() => {
    if (versionRef.current === eventsVersion) return;
    versionRef.current = eventsVersion;
    reloadNeededRef.current = true;
    const plan = planAgendaVersionChange({
      requests: requestSummaries(),
      loaded: agendaLoadedRange(chunksRef.current),
      todayDay,
      todayRange: agendaWindowRange(todayDay, window.start, window.end),
      version: eventsVersion,
    });
    // eslint-disable-next-line react/set-state-in-effect -- stale responses are dropped on a version change
    abortRequests();
    // eslint-disable-next-line react/set-state-in-effect -- a new version starts with fresh error banners
    setFailedNow(() => []);
    if (plan.kind === "jump") {
      requestRange(plan.range.start, plan.range.end, "jump", plan.jumpDay);
      // eslint-disable-next-line react/set-state-in-effect -- the repeated jump lands on its own day
      setJumpDay(plan.jumpDay);
    } else if (plan.kind === "window") {
      requestRange(plan.range.start, plan.range.end, plan.mode, plan.targetDay);
    }
  }, [abortRequests, eventsVersion, requestRange, requestSummaries, setFailedNow, todayDay, window.end, window.start]);

  const events = useMemo(() => chunks.flatMap((chunk) => chunk.events), [chunks]);
  const loaded = agendaLoadedRange(chunks);
  const loadedStart = loaded?.start ?? 0;
  const loadedEnd = loaded?.end ?? 0;
  const loading = !loadedOnce || Object.keys(pending).length > 0;
  const failedJumpTarget = useMemo(() => {
    for (let index = failed.length - 1; index >= 0; index--) {
      const entry = failed[index];
      if (entry.mode === "jump" && entry.targetDay !== undefined && (entry.version === undefined || entry.version === eventsVersion)) {
        return entry.targetDay;
      }
    }
    return null;
  }, [failed, eventsVersion]);

  return {
    events,
    occurrenceResponses,
    overrides,
    loadedStart,
    loadedEnd,
    loading,
    error: failed.length > 0,
    jumpDay,
    clearJumpDay,
    loadRange,
    jumpToDay,
    retry,
    failedJumpTarget,
  };
}
