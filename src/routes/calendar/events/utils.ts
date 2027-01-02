import { normalizeCalendarColor } from "@mailflare/plugin-sdk/host/lib/calendar/colors";

const DEFAULT_RANGE_MS = 31 * 86_400_000;
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const LEGACY_COLOR_NAMES: Record<string, string> = {
	blue: "#2563eb",
	violet: "#7c3aed",
	rose: "#db2777",
	orange: "#ea580c",
	emerald: "#16a34a",
};

/** Keeps every hex colour a phone or CalDAV client sends; named legacy colours still map to the palette. */
export function normalizeEventColor(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const raw = value.trim().toLowerCase();
	if (!raw) return null;
	if (HEX_COLOR.test(raw)) {
		if (raw.length === 4) return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`;
		return raw;
	}
	return LEGACY_COLOR_NAMES[raw] ?? null;
}

/** Stored value for a newly chosen colour; unknown values keep the legacy fallback to blue. */
export function storedEventColor(value: unknown): string {
	return normalizeEventColor(value) ?? normalizeCalendarColor(typeof value === "string" ? value : undefined);
}

/** Whether a PATCH colour really differs from the stored one; echoing the stored or legacy form is unchanged. */
export function eventColorChanged(inputColor: unknown, storedColor: unknown): boolean {
	if (inputColor === undefined) return false;
	const input = normalizeEventColor(inputColor);
	const stored = normalizeEventColor(storedColor);
	if (input && stored) return input !== stored;
	return String(inputColor).trim().toLowerCase() !== String(storedColor ?? "").trim().toLowerCase();
}

export function parseEventRange(params: URLSearchParams) {
	const start = new Date(params.get("start") ?? Date.now());
	const end = new Date(params.get("end") ?? start.getTime() + DEFAULT_RANGE_MS);
	if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) return null;
	return { start, end };
}
