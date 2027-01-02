import type { CSSProperties } from "react";
import { calendarVisibleColor } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { EVENT_COLOR_CLASSES, PAST_EVENT_COLOR_CLASSES } from "./utils";
import type { CalendarListItem } from "./types";

const INK = "#14171c";
const WHITE = "#ffffff";
const BLACK = "#000000";
const MINIMUM_CONTRAST = 4.5;

const UPCOMING_CLASSES: Record<string, string> = EVENT_COLOR_CLASSES;
const PAST_CLASSES: Record<string, string> = PAST_EVENT_COLOR_CLASSES;

type CalendarLike = Pick<CalendarListItem, "id" | "isBase" | "isVisible" | "color" | "name">;
type EventCalendarFields = { calendarId?: string | null; useCalendarColor?: boolean; color?: string | null };

function channels(color: string): [number, number, number] {
  const hex = calendarVisibleColor(color).slice(1, 7);
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

/** WCAG relative luminance of an sRGB hex colour; alpha is ignored because blocks draw the opaque colour. */
export function relativeLuminance(color: string): number {
  const [r, g, b] = channels(color).map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(first: string, second: string): number {
  const a = relativeLuminance(first);
  const b = relativeLuminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Opaque `#rrggbb` form of a calendar or event colour, so contrast never depends on what is behind it. */
export function opaqueColor(color: string | null | undefined): string {
  return calendarVisibleColor(color).slice(0, 7);
}

/** White or dark text on a solid colour, always at least 4.5:1. Kept for callers that need a text token. */
export function readableTextColor(background: string): string {
  const solid = opaqueColor(background);
  const white = contrastRatio(WHITE, solid);
  const ink = contrastRatio(INK, solid);
  if (white >= ink && white >= MINIMUM_CONTRAST) return WHITE;
  if (ink >= MINIMUM_CONTRAST) return INK;
  return BLACK;
}

function toHsl(color: string): [number, number, number] {
  const [red, green, blue] = channels(color).map((value) => value / 255) as [number, number, number];
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  const delta = max - min;
  if (delta === 0) return [0, 0, lightness * 100];
  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  let hue: number;
  if (max === red) hue = ((green - blue) / delta) % 6;
  else if (max === green) hue = (blue - red) / delta + 2;
  else hue = (red - green) / delta + 4;
  return [(hue * 60 + 360) % 360, saturation * 100, lightness * 100];
}

function hslToHex(hue: number, saturation: number, lightness: number): string {
  const s = Math.max(0, Math.min(100, saturation)) / 100;
  const l = Math.max(0, Math.min(100, lightness)) / 100;
  const chroma = (1 - Math.abs(2 * l - 1)) * s;
  const x = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - chroma / 2;
  const [r, g, b] = hue < 60 ? [chroma, x, 0]
    : hue < 120 ? [x, chroma, 0]
      : hue < 180 ? [0, chroma, x]
        : hue < 240 ? [0, x, chroma]
          : hue < 300 ? [x, 0, chroma]
            : [chroma, 0, x];
  const byte = (value: number) => Math.round((value + m) * 255).toString(16).padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

/**
 * Solid block colour: white text on the colour, darkened just enough when white would not reach 4.5:1. Light pastels
 * get a darker shade of the same hue instead of black text; palette colours keep their exact Tailwind classes.
 */
export function solidBlockColor(color: string | null | undefined): string {
  const solid = opaqueColor(color);
  if (contrastRatio(WHITE, solid) >= MINIMUM_CONTRAST) return solid;
  const [hue, saturation, lightness] = toHsl(solid);
  let low = 0;
  let high = lightness;
  for (let step = 0; step < 24; step++) {
    const mid = (low + high) / 2;
    if (contrastRatio(WHITE, hslToHex(hue, saturation, mid)) >= MINIMUM_CONTRAST) low = mid;
    else high = mid;
  }
  return hslToHex(hue, saturation, low);
}

export function eventCalendar(event: Pick<EventCalendarFields, "calendarId">, calendars: readonly CalendarLike[] | null | undefined): CalendarLike | null {
  if (!calendars?.length) return null;
  if (event.calendarId) {
    const found = calendars.find((calendar) => calendar.id === event.calendarId);
    if (found) return found;
  }
  return calendars.find((calendar) => calendar.isBase) ?? calendars[0] ?? null;
}

/** The event's own calendar id when the loaded list knows it; null for an unknown id or before the list arrives. */
export function eventKnownCalendarId(event: Pick<EventCalendarFields, "calendarId">, calendars: readonly CalendarLike[] | null | undefined): string | null {
  if (!calendars?.length) return null;
  if (event.calendarId) return calendars.find((calendar) => calendar.id === event.calendarId)?.id ?? null;
  return calendars.find((calendar) => calendar.isBase)?.id ?? null;
}

/** The calendar id a save sends: only a calendar the person picked, and only when it differs from the original. */
export function calendarChoicePayload(initialCalendarId: string | null, choice: string | null): string | undefined {
  if (choice === null || choice === "") return undefined;
  if (initialCalendarId !== null && choice === initialCalendarId) return undefined;
  return choice;
}

/** The colour an event is drawn in: its calendar's colour unless it has a colour of its own. */
export function eventDisplayColor(event: EventCalendarFields, calendars?: readonly CalendarLike[] | null): string {
  const calendar = eventCalendar(event, calendars);
  if (event.useCalendarColor === true && calendar) return opaqueColor(calendar.color);
  return opaqueColor(event.color);
}

export function eventIsVisible(event: Pick<EventCalendarFields, "calendarId">, calendars?: readonly CalendarLike[] | null): boolean {
  if (!calendars?.length) return true;
  const calendar = eventCalendar(event, calendars);
  return calendar ? calendar.isVisible !== false : true;
}

export function visibleEvents<T extends Pick<EventCalendarFields, "calendarId">>(events: T[], calendars?: readonly CalendarLike[] | null): T[] {
  if (!calendars?.length) return events;
  return events.filter((event) => eventIsVisible(event, calendars));
}

/**
 * Background and text of an event block. Palette colours keep the exact look they had before: upcoming blocks are
 * the solid colour with white text and stripe, past blocks a light tint of the hue with dark text and stripe. Any
 * other hex colour follows the same pattern: upcoming blocks use white text on a shade dark enough for 4.5:1; past
 * blocks use a tint and a dark tone of the same hue.
 */
export function eventBlockPresentation(color: string | null | undefined, past: boolean): { className: string; style: CSSProperties } {
  const solid = opaqueColor(color);
  if (past) {
    const palette = PAST_CLASSES[solid];
    if (palette) return { className: palette, style: {} };
    // Follow the surface and text tokens so a phone colour has the palette's tinted look in both themes.
    return {
      className: "",
      style: {
        backgroundColor: `color-mix(in srgb, ${solid} 22%, var(--color-surface))`,
        color: `color-mix(in srgb, ${solid} 38%, var(--color-fg))`,
      },
    };
  }
  const palette = UPCOMING_CLASSES[solid];
  if (palette) return { className: palette, style: {} };
  return { className: "", style: { backgroundColor: solidBlockColor(solid), color: WHITE } };
}
