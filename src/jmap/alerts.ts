import { pointerSegments } from "../system/lib/calendar/jscalendar-validate";

/**
 * Alert-specific parts of CalendarEvent/set (JMAP Calendars draft section 5.9 and section 6).
 * Acknowledging or snoozing an alert is a normal patch of the event's `alerts` map; the
 * converter stores it in the alerts JSON without creating a recurrence override. Patching
 * any other field must leave the stored alerts (including acknowledged and snoozed entries)
 * untouched, and only an alerts/useDefaultAlerts change resets the reminder cron marker.
 */

/** Properties a received invitation's owner may change on their own copy (draft section 5.4). */
export const PER_USER_PROPERTIES: Record<string, true> = {
	alerts: true,
	useDefaultAlerts: true,
	color: true,
	freeBusyStatus: true,
	keywords: true,
};

/** Properties whose change never bumps the outgoing SEQUENCE (draft section 5.9). */
export const NON_SEQUENCE_PROPERTIES: Record<string, true> = {
	...PER_USER_PROPERTIES,
	calendarIds: true,
	isDraft: true,
	updated: true,
	created: true,
	sequence: true,
};

/** Top-level property of a flat PatchObject key (`alerts/a1/acknowledged` or `/participants/p1/participationStatus`). */
export function patchTopProperty(key: string): string | null {
	const segments = pointerSegments(key);
	return segments && segments.length ? segments[0] : null;
}

/** True when a patch changes the stored alert map or the calendar default-alert flag. */
export function patchTouchesAlerts(patch: Record<string, unknown>): boolean {
	for (const key of Object.keys(patch)) {
		const top = patchTopProperty(key);
		if (top === "alerts" || top === "useDefaultAlerts") return true;
	}
	return false;
}

/** True when any patch key touches an alert entry, including per-occurrence alert maps. */
export function patchTouchesAlertEntries(patch: Record<string, unknown>): boolean {
	for (const key of Object.keys(patch)) {
		const segments = pointerSegments(key);
		if (!segments) continue;
		if (segments[0] === "alerts" || segments[0] === "useDefaultAlerts") return true;
		if (segments[0] === "recurrenceOverrides" && segments[2] === "alerts") return true;
	}
	return false;
}

/** Alert acknowledgement time as JSCalendar UTCDateTime (draft section 6.2). */
export function acknowledgementTime(now: Date = new Date()): string {
	return new Date(Math.floor(now.getTime() / 1000) * 1000).toISOString().replace(".000Z", "Z");
}
