import { agendaWindowRange } from "./agenda-rows";

export type AgendaLoadMode = "initial" | "reload" | "jump" | "earlier" | "later";

export type AgendaChunkLike = { start: number; end: number };

export type AgendaFailedRequest = { start: number; end: number; mode: AgendaLoadMode; targetDay?: number; version?: number };

/** A failed request keeps its scroll target for every mode, so Retry lands where the request was. */
export function agendaFailedRequest(input: {
  start: number;
  end: number;
  mode: AgendaLoadMode;
  version: number;
  targetDay?: number;
}): AgendaFailedRequest {
  return {
    start: input.start,
    end: input.end,
    mode: input.mode,
    version: input.version,
    ...(input.targetDay !== undefined ? { targetDay: input.targetDay } : {}),
  };
}

export type AgendaRange = { start: number; end: number };

/**
 * Adds a fetched chunk to the loaded window. Full-window loads replace it; edge loads
 * may only extend it next to the existing start or end, so the window stays one
 * contiguous range and no unloaded day can appear as free.
 */
export function applyAgendaChunk<T extends AgendaChunkLike>(current: T[], chunk: T, mode: AgendaLoadMode): T[] | null {
  if (!(chunk.end > chunk.start)) return null;
  if (mode === "initial" || mode === "reload" || mode === "jump") return [chunk];
  if (!current.length) return null;
  if (chunk.end === current[0].start) return [chunk, ...current];
  if (chunk.start === current[current.length - 1].end) return [...current, chunk];
  return null;
}

export function agendaChunksContiguous(chunks: AgendaChunkLike[]): boolean {
  if (!chunks.length) return true;
  for (let index = 1; index < chunks.length; index++) {
    if (chunks[index].start !== chunks[index - 1].end) return false;
  }
  return true;
}

/** The loaded window as one range, or null when the chunks are not contiguous. */
export function agendaLoadedRange(chunks: AgendaChunkLike[]): AgendaRange | null {
  if (!chunks.length || !agendaChunksContiguous(chunks)) return null;
  return { start: chunks[0].start, end: chunks[chunks.length - 1].end };
}

/** While a window is being replaced (jump, reload, midnight) or a range is not adjacent, edge loading is refused. */
export function canLoadEdgeRange(input: { chunks: AgendaChunkLike[]; range: AgendaRange; replacing: boolean }): boolean {
  if (input.replacing) return false;
  const loaded = agendaLoadedRange(input.chunks);
  if (!loaded) return false;
  const { start, end } = input.range;
  if (!(end > start)) return false;
  if (start >= loaded.start && end <= loaded.end) return false;
  return end === loaded.start || start === loaded.end;
}

export function clearFailedRequest<T extends { start: number; end: number }>(failed: T[], start: number, end: number): T[] {
  const next = failed.filter((item) => !(item.start === start && item.end === end));
  return next.length === failed.length ? failed : next;
}

export function jumpDayAfterFailure(jumpDay: number | null, failedTargetDay: number | undefined): number | null {
  return failedTargetDay !== undefined && jumpDay === failedTargetDay ? null : jumpDay;
}

export type AgendaRequestSummary = {
  mode: AgendaLoadMode;
  version: number;
  start?: number;
  end?: number;
  targetDay?: number;
};

export type AgendaNavigationPlan =
  | { kind: "ignore" }
  | { kind: "scroll"; jumpDay: number; abortJump: boolean; startReload: boolean }
  | { kind: "jump"; jumpDay: number; range: AgendaRange; abortAll: boolean };

/**
 * Decides what navigating to a day does. A day outside the synced window is ignored without
 * touching any request. A loaded day only cancels a pending far jump (a reload or edge load
 * keeps running); if that jump stood in for a reload, the dropped reload is requested again.
 * A far jump replaces the window and cancels everything else.
 */
export function planAgendaNavigation(input: {
  day: number;
  loaded: AgendaRange | null;
  windowStart: number;
  windowEnd: number;
  requests: AgendaRequestSummary[];
  reloadNeeded: boolean;
  failed: AgendaFailedRequest[];
  version: number;
}): AgendaNavigationPlan {
  if (input.day < input.windowStart || input.day >= input.windowEnd) return { kind: "ignore" };
  const loaded = input.loaded;
  if (loaded && input.day >= loaded.start && input.day < loaded.end) {
    const abortJump = input.requests.some((request) => request.mode === "jump");
    const failedReload = input.failed.some((item) => (
      (item.mode === "reload" || item.mode === "initial")
      && (item.version === undefined || item.version === input.version)
    ));
    const reloadAlreadyRunning = input.requests.some((request) => request.mode === "reload" || request.mode === "initial");
    return {
      kind: "scroll",
      jumpDay: input.day,
      abortJump,
      startReload: abortJump && input.reloadNeeded && !failedReload && !reloadAlreadyRunning,
    };
  }
  const range = agendaWindowRange(input.day, input.windowStart, input.windowEnd);
  if (!range) return { kind: "ignore" };
  return { kind: "jump", jumpDay: input.day, range, abortAll: input.requests.length > 0 };
}

export type AgendaReloadPlan =
  | { kind: "none" }
  | { kind: "window"; range: AgendaRange; mode: "initial" | "reload"; targetDay?: number };

/**
 * Requests the reload still owed for the current version. A failed reload keeps its banner and
 * Retry instead of being retried automatically; a jump failure may restart a dropped reload.
 */
export function planAgendaReload(input: {
  reloadNeeded: boolean;
  requests: AgendaRequestSummary[];
  failed: AgendaFailedRequest[];
  loaded: AgendaRange | null;
  todayDay: number;
  todayRange: AgendaRange | null;
  version: number;
}): AgendaReloadPlan {
  if (!input.reloadNeeded) return { kind: "none" };
  if (input.requests.some((request) => request.mode === "reload" || request.mode === "jump" || request.mode === "initial")) {
    return { kind: "none" };
  }
  const failedReload = input.failed.some((item) => (
    (item.mode === "reload" || item.mode === "initial")
    && (item.version === undefined || item.version === input.version)
  ));
  if (failedReload) return { kind: "none" };
  if (input.loaded) return { kind: "window", range: input.loaded, mode: "reload" };
  if (input.todayRange) return { kind: "window", range: input.todayRange, mode: "initial", targetDay: input.todayDay };
  return { kind: "none" };
}

export type AgendaWindowSuccessPlan = { apply: boolean; reloadNeeded: boolean; clearAllFailed: boolean };

/** A response may update rows only for its version; only a full-window load satisfies a reload. */
export function planAgendaWindowSuccess(input: {
  mode: AgendaLoadMode;
  requestVersion: number;
  currentVersion: number;
  reloadNeeded: boolean;
  aborted: boolean;
}): AgendaWindowSuccessPlan {
  if (input.aborted || input.requestVersion !== input.currentVersion) {
    return { apply: false, reloadNeeded: input.reloadNeeded, clearAllFailed: false };
  }
  const fullWindow = input.mode === "initial" || input.mode === "reload" || input.mode === "jump";
  return {
    apply: true,
    reloadNeeded: fullWindow ? false : input.reloadNeeded,
    clearAllFailed: fullWindow,
  };
}

export type AgendaVersionChangePlan =
  | { kind: "jump"; jumpDay: number; range: AgendaRange }
  | { kind: "window"; range: AgendaRange; mode: "initial" | "reload"; targetDay?: number }
  | { kind: "none" };

/**
 * A saved change during a far jump repeats that jump for the new version instead of dropping it
 * for a reload of the old range; a jump success then satisfies the reload.
 */
export function planAgendaVersionChange(input: {
  requests: AgendaRequestSummary[];
  loaded: AgendaRange | null;
  todayDay: number;
  todayRange: AgendaRange | null;
  version: number;
}): AgendaVersionChangePlan {
  const jump = input.requests.find((request) => (
    request.mode === "jump"
    && request.targetDay !== undefined
    && request.start !== undefined
    && request.end !== undefined
    && request.end > request.start
  ));
  if (jump) {
    return {
      kind: "jump",
      jumpDay: jump.targetDay as number,
      range: { start: jump.start as number, end: jump.end as number },
    };
  }
  const reload = planAgendaReload({
    reloadNeeded: true,
    requests: [],
    failed: [],
    loaded: input.loaded,
    todayDay: input.todayDay,
    todayRange: input.todayRange,
    version: input.version,
  });
  if (reload.kind === "window") {
    return { kind: "window", range: reload.range, mode: reload.mode, ...(reload.targetDay !== undefined ? { targetDay: reload.targetDay } : {}) };
  }
  return { kind: "none" };
}

export type AgendaRequestFailurePlan = { recordFailure: boolean; reloadNeeded: boolean };

/** A reload failure keeps the reload owed, so its banner and Retry stay meaningful. */
export function planAgendaRequestFailure(input: {
  mode: AgendaLoadMode;
  requestVersion: number;
  currentVersion: number;
  reloadNeeded: boolean;
  aborted: boolean;
}): AgendaRequestFailurePlan {
  if (input.aborted || input.requestVersion !== input.currentVersion) {
    return { recordFailure: false, reloadNeeded: input.reloadNeeded };
  }
  return {
    recordFailure: true,
    reloadNeeded: input.mode === "reload" ? true : input.reloadNeeded,
  };
}

export type PendingOpenJump = "pending" | "landed" | "failed" | "replaced" | "invalid";
export type PendingOpen = { eventId: string; targetDay: number; jump: PendingOpenJump };

export type PendingOpenDecision<T extends { event: { id: string } }> =
  | { kind: "idle" }
  | { kind: "open"; row: T }
  | { kind: "wait" }
  | { kind: "clear" };

export type AgendaLinkSource<T> =
  | { kind: "idle" }
  | { kind: "wait-calendars" }
  | { kind: "local"; event: T }
  | { kind: "lookup" };

/**
 * Which step an agenda `?event=` link is at. The calendar list must be loaded first: an event in a hidden calendar
 * is not visible yet (and when the list is missing, every calendar looks visible), so opening it before the list
 * arrives selects a row that vanishes at the next render and leaves a different event behind.
 */
export function resolveAgendaLink<T>(input: {
  eventFromUrl: string | null | undefined;
  calendars: readonly unknown[] | null | undefined;
  events: readonly T[];
  revealedEvent: T | null;
  match: (events: T[], eventId: string) => T | null;
}): AgendaLinkSource<T> {
  if (!input.eventFromUrl) return { kind: "idle" };
  if (input.calendars == null) return { kind: "wait-calendars" };
  const event = input.match([...input.events, ...(input.revealedEvent ? [input.revealedEvent] : [])], input.eventFromUrl);
  return event ? { kind: "local", event } : { kind: "lookup" };
}

/**
 * Decides what a pending linked-event open does. Failed and replaced jumps clear the pending id
 * so the normal selection reconcile continues; a missing or invalid target also clears it. When
 * the target row is already loaded, it opens there.
 */
export function decidePendingOpen<T extends { event: { id: string } }>(input: {
  pending: PendingOpen | null;
  rows: T[];
  windowStart: number;
  windowEnd: number;
}): PendingOpenDecision<T> {
  if (!input.pending) return { kind: "idle" };
  const { eventId, targetDay, jump } = input.pending;
  if (jump === "failed" || jump === "replaced") return { kind: "clear" };
  const row = input.rows.find((item) => item.event.id === eventId)
    ?? input.rows.find((item) => item.event.id.startsWith(`${eventId}@`));
  if (row) return { kind: "open", row };
  if (jump === "invalid" || jump === "landed") return { kind: "clear" };
  if (targetDay < input.windowStart || targetDay >= input.windowEnd) return { kind: "clear" };
  return { kind: "wait" };
}

export type AgendaJumpResult = "loaded" | "requested" | "outside";

export function pendingAfterJumpResult(pending: PendingOpen | null, result: AgendaJumpResult): PendingOpen | null {
  if (!pending) return null;
  if (result === "loaded") return { ...pending, jump: "landed" };
  if (result === "outside") return { ...pending, jump: "invalid" };
  return pending;
}

export function pendingOpenReplaced(pending: PendingOpen | null): PendingOpen | null {
  return pending ? { ...pending, jump: "replaced" } : null;
}

export function pendingOpenFailed(pending: PendingOpen | null): PendingOpen | null {
  return pending ? { ...pending, jump: "failed" } : null;
}

/** A full-window success clears every old failure; an edge success clears only its own range. */
export function clearFailedOnSuccess<T extends { start: number; end: number; mode: AgendaLoadMode }>(
  failed: T[],
  input: { start: number; end: number; fullWindow: boolean },
): T[] {
  if (input.fullWindow) return [];
  return clearFailedRequest(failed, input.start, input.end);
}

/** Starting a jump to a day replaces an older failure for that same target. */
export function clearFailedJump<T extends { mode: AgendaLoadMode; targetDay?: number }>(failed: T[], targetDay: number): T[] {
  const next = failed.filter((item) => !(item.mode === "jump" && item.targetDay === targetDay));
  return next.length === failed.length ? failed : next;
}

/** Restores an anchored row using the padded scroll height, then shrinks the padding as allowed. */
export function anchorRestoreScroll(input: {
  prefixY: number;
  anchorOffset: number;
  totalHeight: number;
  tailExtra: number;
  viewportHeight: number;
}): { y: number; extra: number } {
  const maxScroll = Math.max(0, input.totalHeight + input.tailExtra - input.viewportHeight);
  const y = Math.max(0, Math.min(maxScroll, input.prefixY + input.anchorOffset));
  return { y, extra: shrinkTailExtra(input.tailExtra, y, input.viewportHeight, input.totalHeight) };
}

/** Shrinks the jump's bottom padding only to what keeps the current scroll position valid. */
export function shrinkTailExtra(currentExtra: number, scrollTop: number, viewportHeight: number, totalHeight: number): number {
  if (currentExtra <= 0) return 0;
  const needed = Math.max(0, scrollTop + viewportHeight - totalHeight);
  return Math.max(0, Math.min(currentExtra, Math.ceil(needed)));
}
