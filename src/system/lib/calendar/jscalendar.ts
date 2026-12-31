import { escapeIcsText, formatIcsUtc } from "@mailflare/plugin-sdk/host/lib/calendar/ics";
import { buildParticipantsJson } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { addZonedDays, parseIcsDate, parseIcsDuration, resolveIcsTimeZone, unescapeText } from "@mailflare/plugin-sdk/host/lib/calendar/invite";
import { parseCalendarRepeatDays, parseExcludedOccurrences } from "@mailflare/plugin-sdk/host/lib/calendar/recurrence";
import { legacyRepeatFor, parseRrule } from "@mailflare/plugin-sdk/host/lib/calendar/rrule";
import { dateFromZonedFields, isValidTimeZone, normalizeTimeZone, zonedDateFields } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { buildVtimezone } from "./vtimezone";
import {
	firstRawProp, foldLineWithEol, isRawComponent, isRawProp, makeRawComponent, makeRawProp, parseRawCalendar, propText, rawChildren,
	rawProps, removeRawProps, replaceRawProps, serializeRawCalendar, splitTextList, toIcalComponent,
} from "./jscalendar-ical";
import { instantToLocalDateTime, jscalendarToRrule, localDateTimeToInstant, parseLocalDateTime, rruleToJscalendar } from "./jscalendar-rrule";
import { isForbiddenOverridePath, pointerSegments, validateJscalendarEvent, validateOverridePatchObject } from "./jscalendar-validate";
import {
	DAY_MS, DANGEROUS_KEYS, MAX_ALERTS, MAX_LINKS, MAX_LOCATIONS, MAX_OVERRIDE_KEYS, MAX_OVERRIDES, MAX_PARTICIPANTS, MAX_PATCH_KEYS,
	MAX_PATCH_PATH, MAX_PATCH_SEGMENTS, MAX_UID, addDurationToInstant, cloneJson, dateOnlyDateTime, ensureUri, formatDuration,
	formatDurationDays, formatUtcDateTime, hasOwn, isPlainObject, isUtcZoneName, localDateString, localDateTimeString, localDaySpan,
	lowerAddress, parseDurationParts, parseUtcDateTime, safeJson, stripMailto, toDate, validZone,
} from "./jscalendar-util";
import type {
	CalendarEventInput, CalendarEventOverrideRow, CalendarEventRow, CalendarEventState, CalendarOccurrenceResponseRow, ICalComponent,
	JscalendarAlert, JscalendarEvent, JscalendarLink, JscalendarLocation, JscalendarParticipant, JscalendarPatchError,
	JscalendarPatchObject, JscalendarPatchResult, JscalendarReadOptions, JscalendarRecurrenceRule, JscalendarTrigger,
	JscalendarVirtualLocation, JscalendarWriteOptions, ParsedCalendarRows, RawIcsComponent, RawIcsDocument, RawIcsProperty, ValidationIssue,
} from "./jscalendar-types";

export type {
	CalendarEventInput, CalendarEventOverrideRow, CalendarEventRow, CalendarEventState, CalendarOccurrenceResponseRow, ICalComponent,
	JscalendarAlert, JscalendarEvent, JscalendarLink, JscalendarLocation, JscalendarParticipant, JscalendarPatchError,
	JscalendarPatchObject, JscalendarPatchResult, JscalendarReadOptions, JscalendarRecurrenceRule, JscalendarTrigger,
	JscalendarVirtualLocation, JscalendarWriteOptions, ParsedCalendarRows, ValidationIssue,
} from "./jscalendar-types";
export { validateJscalendarEvent } from "./jscalendar-validate";
export type { JscalendarValidateOptions } from "./jscalendar-validate";

export const MAX_VEVENTS = 40;
export const MAX_CALENDAR_EVENT_BYTES = 1_048_576;

const KIND_FROM_ICS: Record<string, NonNullable<JscalendarParticipant["kind"]>> = { INDIVIDUAL: "individual", GROUP: "group", RESOURCE: "resource", ROOM: "room", UNKNOWN: "unknown" };
const KIND_TO_ICS: Record<string, string> = { individual: "INDIVIDUAL", group: "GROUP", resource: "RESOURCE", room: "ROOM", unknown: "UNKNOWN" };
const ROLE_FROM_ICS: Record<string, NonNullable<JscalendarParticipant["role"]>> = { CHAIR: "chair", "REQ-PARTICIPANT": "required", "OPT-PARTICIPANT": "optional", "NON-PARTICIPANT": "informational" };
const ROLE_TO_ICS: Record<string, string> = { chair: "CHAIR", required: "REQ-PARTICIPANT", optional: "OPT-PARTICIPANT", informational: "NON-PARTICIPANT" };
const PARTSTAT_FROM_ICS: Record<string, NonNullable<JscalendarParticipant["participationStatus"]>> = { "NEEDS-ACTION": "needs-action", ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "tentative", DELEGATED: "delegated" };
const PARTSTAT_TO_ICS: Record<string, string> = { "needs-action": "NEEDS-ACTION", accepted: "ACCEPTED", declined: "DECLINED", tentative: "TENTATIVE", delegated: "DELEGATED" };
const STATUS_FROM_ICS: Record<string, string> = { CANCELLED: "cancelled", TENTATIVE: "tentative", CONFIRMED: "confirmed" };
const STATUS_TO_ICS: Record<string, string> = { cancelled: "CANCELLED", tentative: "TENTATIVE", confirmed: "CONFIRMED" };
const PRIVACY_FROM_ICS: Record<string, string> = { PUBLIC: "public", PRIVATE: "private", CONFIDENTIAL: "secret" };
const PRIVACY_TO_ICS: Record<string, string> = { public: "PUBLIC", private: "PRIVATE", secret: "CONFIDENTIAL" };

const MAPPED_ICAL_PROPS = new Set([
	"UID", "DTSTAMP", "CREATED", "LAST-MODIFIED", "SEQUENCE", "SUMMARY", "DESCRIPTION", "LOCATION", "DTSTART", "DTEND", "DURATION",
	"RRULE", "EXDATE", "RDATE", "RECURRENCE-ID", "STATUS", "CLASS", "ORGANIZER", "ATTENDEE", "CATEGORIES", "CONCEPT", "COLOR", "TRANSP",
	"PRIORITY", "CONFERENCE", "X-GOOGLE-CONFERENCE", "URL", "LINK", "IMAGE", "ATTACH", "METHOD",
]);
const EXTRA_OWNED = new Set(["keywords", "categories", "links", "priority", "locale", "endTimeZone", "alerts"]);

const CONFERENCE_NAMES = new Set([
	"CONFERENCE", "X-GOOGLE-CONFERENCE", "X-MICROSOFT-SKYPETEAMSMEETINGURL", "X-MICROSOFT-SKYPETEAMSPROPERTIES",
	"X-ZOOM-MEETING", "X-ZOOM-JOIN-URL", "X-WEBEXJOIN", "X-GOTOMEETING", "X-CISCO-WEBEX", "X-JITSI-MEETING", "X-APPLE-CONFERENCE",
]);
const isConferenceProperty = (prop: RawIcsProperty): boolean => CONFERENCE_NAMES.has(prop.name) || (/^X-/.test(prop.name) && /(?:CONFERENCE|MEETING|WEBEX|ZOOM|TEAMS|JOIN)/i.test(prop.name));
const URI_VALUE = /^[A-Za-z][A-Za-z0-9+.-]*:[^\s\u0000-\u001f\u007f]+$/;

function firstPropValue(component: RawIcsComponent | undefined, name: string): string {
	return propText(component ? firstRawProp(component, name) : undefined);
}

function propParams(prop: RawIcsProperty, name: string): string | undefined {
	const value = prop.params[name];
	return value === undefined ? undefined : unescapeText(value).trim();
}

/** All VEVENT components of a body matching a UID (all when none carries one). */
function eventComponentsForUid(doc: RawIcsDocument | null, uid: string | null): RawIcsComponent[] {
	if (!doc) return [];
	const events = rawChildren(doc.root, "VEVENT");
	if (!uid) return events;
	return events.filter((event) => {
		const eventUid = firstPropValue(event, "UID");
		return !eventUid || eventUid === uid;
	});
}

function participantAddress(participant: JscalendarParticipant): string | null {
	const calendarAddress = typeof participant.calendarAddress === "string" ? participant.calendarAddress.trim() : "";
	if (calendarAddress) return ensureUri(calendarAddress);
	const email = typeof participant.email === "string" ? participant.email.trim() : "";
	return email ? ensureUri(email) : null;
}

function ensureOrganizerParticipant(participants: Record<string, JscalendarParticipant>, organizerAddress: string, organizerName?: string): JscalendarParticipant {
	const target = lowerAddress(organizerAddress);
	for (const [id, participant] of Object.entries(participants)) {
		const email = lowerAddress(participant.email ?? participant.calendarAddress ?? "");
		if (email && email === target) {
			participant.isOwner = true;
			participant.role = "chair";
			participant.participationStatus = "accepted";
			participant.expectReply = false;
			if (organizerName && !participant.name) participant.name = organizerName;
			return participant;
		}
	}
	let index = Object.keys(participants).length + 1;
	while (hasOwn(participants, `p${index}`)) index++;
	const participant: JscalendarParticipant = {
		"@type": "Participant",
		calendarAddress: ensureUri(organizerAddress),
		email: organizerAddress,
		role: "chair",
		isOwner: true,
		participationStatus: "accepted",
		expectReply: false,
	};
	if (organizerName) participant.name = organizerName;
	participants[`p${index}`] = participant;
	return participant;
}

function organizerParticipant(event: JscalendarEvent): JscalendarParticipant | undefined {
	if (!isPlainObject(event.participants)) return undefined;
	const organizer = typeof event.organizerCalendarAddress === "string" ? lowerAddress(event.organizerCalendarAddress) : "";
	const entries = Object.values(event.participants).filter(isPlainObject) as JscalendarParticipant[];
	return (organizer ? entries.find((participant) => lowerAddress(participant.email ?? participant.calendarAddress ?? "") === organizer) : undefined)
		?? entries.find((participant) => participant.isOwner === true);
}

function organizerProp(event: JscalendarEvent, eol: string): RawIcsProperty | null {
	const address = typeof event.organizerCalendarAddress === "string" && event.organizerCalendarAddress
		? event.organizerCalendarAddress
		: organizerParticipant(event)?.calendarAddress ?? organizerParticipant(event)?.email ?? "";
	if (!address) return null;
	const params: Record<string, string> = {};
	const owner = organizerParticipant(event);
	if (owner && typeof owner.name === "string" && owner.name) params.CN = owner.name;
	return makeRawProp("ORGANIZER", params, ensureUri(address), eol);
}

function parseAttendee(prop: RawIcsProperty): JscalendarParticipant {
	const rawAddress = stripMailto(prop.value);
	const participant: JscalendarParticipant = { "@type": "Participant" };
	if (rawAddress) {
		participant.calendarAddress = `mailto:${rawAddress}`;
		participant.email = rawAddress;
	}
	const cn = propParams(prop, "CN");
	if (cn) participant.name = cn;
	const kind = KIND_FROM_ICS[(prop.params.CUTYPE ?? "").trim().toUpperCase()];
	if (kind) participant.kind = kind;
	const role = ROLE_FROM_ICS[(prop.params.ROLE ?? "").trim().toUpperCase()];
	if (role) participant.role = role;
	participant.participationStatus = PARTSTAT_FROM_ICS[(prop.params.PARTSTAT ?? "").trim().toUpperCase()] ?? "needs-action";
	if (prop.params.RSVP !== undefined) participant.expectReply = /^TRUE$/i.test(prop.params.RSVP.trim());
	const sentBy = propParams(prop, "SENT-BY");
	if (sentBy) participant.sentBy = ensureUri(sentBy);
	const mapList = (name: string): Record<string, boolean> | undefined => {
		const value = propParams(prop, name);
		if (!value) return undefined;
		const map: Record<string, boolean> = {};
		for (const item of value.split(",")) {
			const address = lowerAddress(item);
			if (address) map[ensureUri(address)] = true;
		}
		return Object.keys(map).length ? map : undefined;
	};
	const delegatedFrom = mapList("DELEGATED-FROM");
	if (delegatedFrom) participant.delegatedFrom = delegatedFrom;
	const delegatedTo = mapList("DELEGATED-TO");
	if (delegatedTo) participant.delegatedTo = delegatedTo;
	const memberOf = mapList("MEMBER");
	if (memberOf) participant.memberOf = memberOf;
	const scheduleSequence = Number.parseInt(prop.params["SCHEDULE-SEQUENCE"] ?? "", 10);
	if (Number.isInteger(scheduleSequence) && scheduleSequence >= 0) participant.scheduleSequence = scheduleSequence;
	return participant;
}

function attendeesFromComponent(component: RawIcsComponent | undefined): { participants: Record<string, JscalendarParticipant>; addressOrder: string[] } {
	const participants: Record<string, JscalendarParticipant> = {};
	const addressOrder: string[] = [];
	if (!component) return { participants, addressOrder };
	for (const prop of rawProps(component, "ATTENDEE")) {
		if (Object.keys(participants).length >= MAX_PARTICIPANTS) break;
		const participant = parseAttendee(prop);
		const email = participant.email ? lowerAddress(participant.email) : "";
		if (email && addressOrder.includes(email)) continue;
		const key = `p${Object.keys(participants).length + 1}`;
		participants[key] = participant;
		if (email) addressOrder.push(email);
	}
	return { participants, addressOrder };
}

function legacyFromParticipants(participants: Record<string, JscalendarParticipant>, organizerAddress: string | null): { attendees: string; attendeeResponses: string | null } {
	const guests: string[] = [];
	const responses: Record<string, string> = {};
	const organizer = organizerAddress ? lowerAddress(organizerAddress) : "";
	for (const participant of Object.values(participants)) {
		if (!isPlainObject(participant)) continue;
		const email = participant.email ? lowerAddress(participant.email) : participant.calendarAddress ? lowerAddress(participant.calendarAddress) : "";
		if (!email || email === organizer || participant.isOwner === true) continue;
		if (guests.includes(email)) continue;
		guests.push(email);
		const status = participant.participationStatus;
		if (status === "accepted" || status === "declined" || status === "tentative") responses[email] = status;
		if (guests.length >= MAX_PARTICIPANTS) break;
	}
	return { attendees: JSON.stringify(guests), attendeeResponses: Object.keys(responses).length ? JSON.stringify(responses) : null };
}

function participantToAttendeeProps(participants: Record<string, JscalendarParticipant>, eol: string): RawIcsProperty[] {
	const props: RawIcsProperty[] = [];
	for (const participant of Object.values(participants)) {
		if (!isPlainObject(participant) || participant.isOwner === true) continue;
		const address = participantAddress(participant);
		if (!address) continue;
		const params: Record<string, string> = {};
		if (typeof participant.name === "string" && participant.name) params.CN = participant.name;
		if (typeof participant.kind === "string" && KIND_TO_ICS[participant.kind]) params.CUTYPE = KIND_TO_ICS[participant.kind];
		if (typeof participant.role === "string" && ROLE_TO_ICS[participant.role]) params.ROLE = ROLE_TO_ICS[participant.role];
		if (typeof participant.participationStatus === "string") params.PARTSTAT = PARTSTAT_TO_ICS[participant.participationStatus] ?? "NEEDS-ACTION";
		if (typeof participant.expectReply === "boolean") params.RSVP = participant.expectReply ? "TRUE" : "FALSE";
		if (typeof participant.sentBy === "string" && participant.sentBy) params["SENT-BY"] = ensureUri(participant.sentBy);
		for (const [param, key] of [["DELEGATED-FROM", "delegatedFrom"], ["DELEGATED-TO", "delegatedTo"], ["MEMBER", "memberOf"]] as const) {
			const map = participant[key];
			if (isPlainObject(map)) {
				const values = Object.keys(map).filter((item) => map[item] === true);
				if (values.length) params[param] = values.join(",");
			}
		}
		if (typeof participant.scheduleSequence === "number" && Number.isInteger(participant.scheduleSequence)) params["SCHEDULE-SEQUENCE"] = String(participant.scheduleSequence);
		props.push(makeRawProp("ATTENDEE", params, address, eol));
	}
	return props;
}

function offsetMinutesOf(value: string): number | null {
	const parts = parseDurationParts(value);
	if (!parts) return null;
	const total = (parts.days * DAY_MS + parts.ms) * (parts.negative ? -1 : 1);
	if (total > 0 || total % 60_000 !== 0) return null;
	return Math.abs(total) / 60_000;
}

function parseValarms(component: RawIcsComponent | undefined): { alerts: Record<string, JscalendarAlert>; reminderMinutes: number | null } {
	const alerts: Record<string, JscalendarAlert> = {};
	let reminderMinutes: number | null = null;
	if (!component) return { alerts, reminderMinutes };
	const valarms = rawChildren(component, "VALARM");
	if (valarms.length > MAX_ALERTS) return { alerts, reminderMinutes };
	for (let index = 0; index < valarms.length; index++) {
		const valarm = valarms[index];
		const action = (firstPropValue(valarm, "ACTION") || "display").toLowerCase();
		const triggerProp = firstRawProp(valarm, "TRIGGER");
		let trigger: JscalendarTrigger = { "@type": "UnknownTrigger" };
		if (triggerProp) {
			const valueType = (triggerProp.params.VALUE ?? "").trim().toUpperCase();
			const raw = triggerProp.value.trim();
			if (valueType === "DATE-TIME" || /^\d{8}T\d{6}Z?$/i.test(raw)) {
				const parsed = parseIcsDate(triggerProp, "UTC");
				if (parsed) trigger = { "@type": "AbsoluteTrigger", when: formatUtcDateTime(parsed.date) };
			} else {
				const relativeTo = (triggerProp.params.RELATED ?? "").trim().toUpperCase() === "END" ? "end" : "start";
				const offset = raw.toUpperCase();
				if (parseDurationParts(offset)) {
					trigger = { "@type": "OffsetTrigger", offset, relativeTo };
					if (index === 0 && action === "display" && relativeTo === "start" && reminderMinutes === null) {
						const minutes = offsetMinutesOf(offset);
						if (minutes !== null) reminderMinutes = minutes;
					}
				} else trigger = { "@type": "UnknownTrigger", value: raw };
			}
		}
		alerts[`a${index + 1}`] = { "@type": "Alert", action, trigger };
	}
	return { alerts, reminderMinutes };
}

function alertToValarm(alert: JscalendarAlert, title: string, eol: string): RawIcsComponent {
	const action = (typeof alert.action === "string" && alert.action ? alert.action : "display").toUpperCase();
	const items: RawIcsProperty[] = [makeRawProp("ACTION", {}, action, eol)];
	const trigger = alert.trigger;
	if (isPlainObject(trigger) && trigger["@type"] === "AbsoluteTrigger" && typeof trigger.when === "string") {
		const when = parseUtcDateTime(trigger.when);
		if (when) items.push(makeRawProp("TRIGGER", { VALUE: "DATE-TIME" }, formatIcsUtc(when), eol));
	} else if (isPlainObject(trigger) && trigger["@type"] === "OffsetTrigger" && typeof trigger.offset === "string") {
		const params: Record<string, string> = {};
		if (trigger.relativeTo === "end") params.RELATED = "END";
		items.push(makeRawProp("TRIGGER", params, trigger.offset.toUpperCase(), eol));
	} else if (isPlainObject(trigger) && typeof trigger.value === "string") {
		items.push(makeRawProp("TRIGGER", {}, trigger.value, eol));
	}
	if (action === "DISPLAY") items.push(makeRawProp("DESCRIPTION", {}, escapeIcsText(title || "Reminder"), eol));
	return makeRawComponent("VALARM", items, eol);
}

function parseLinks(component: RawIcsComponent | undefined): Record<string, JscalendarLink> {
	const links: Record<string, JscalendarLink> = {};
	if (!component) return links;
	let index = 0;
	for (const prop of rawProps(component)) {
		if (links && Object.keys(links).length >= MAX_LINKS) break;
		if (!["ATTACH", "URL", "LINK", "IMAGE"].includes(prop.name)) continue;
		const rawValue = prop.value.trim();
		if (!rawValue) continue;
		const contentType = propParams(prop, "FMTTYPE") ?? propParams(prop, "TYPE");
		const link: JscalendarLink = { "@type": "Link", href: rawValue };
		if (prop.name === "ATTACH") {
			const valueType = (prop.params.VALUE ?? "").trim().toUpperCase();
			const encoding = (prop.params.ENCODING ?? "").trim().toUpperCase();
			link.rel = "enclosure";
			if ((valueType === "BINARY" || encoding === "BASE64") && !rawValue.startsWith("data:")) {
				link.href = `data:${contentType || "application/octet-stream"};base64,${rawValue}`;
			}
		} else if (prop.name === "LINK") {
			const rel = propParams(prop, "REL");
			if (rel) link.rel = rel;
		}
		if (contentType) link.contentType = contentType;
		const size = Number.parseInt(prop.params.SIZE ?? "", 10);
		if (Number.isInteger(size) && size >= 0) link.size = size;
		links[`l${++index}`] = link;
	}
	return links;
}

function linkToProps(relId: string, link: JscalendarLink, eol: string): RawIcsProperty {
	const params: Record<string, string> = {};
	if (link.contentType) params.FMTTYPE = link.contentType;
	if (typeof link.size === "number") params.SIZE = String(link.size);
	if (link.rel === "enclosure") return makeRawProp("ATTACH", params, link.href, eol);
	if (link.rel) {
		params.REL = link.rel;
		return makeRawProp("LINK", params, link.href, eol);
	}
	return makeRawProp("URL", params, link.href, eol);
}

function parseVirtualLocations(component: RawIcsComponent | undefined): Record<string, JscalendarVirtualLocation> {
	const locations: Record<string, JscalendarVirtualLocation> = {};
	if (!component) return locations;
	let index = 0;
	for (const prop of rawProps(component)) {
		if (!isConferenceProperty(prop)) continue;
		const uri = prop.value.trim();
		if (!URI_VALUE.test(uri)) continue;
		const name = propParams(prop, "NAME") ?? propParams(prop, "LABEL");
		const description = propParams(prop, "DESCRIPTION");
		const location: JscalendarVirtualLocation = { "@type": "VirtualLocation", uri };
		if (name) location.name = name;
		if (description) location.description = description;
		locations[`v${++index}`] = location;
	}
	return locations;
}

function parseKeywords(component: RawIcsComponent | undefined): Record<string, boolean> {
	const keywords: Record<string, boolean> = {};
	if (!component) return keywords;
	for (const prop of rawProps(component, "CATEGORIES")) {
		for (const item of splitTextList(prop.value)) {
			if (item.length <= 255) keywords[item] = true;
		}
	}
	return keywords;
}

function parseCategories(component: RawIcsComponent | undefined): string[] {
	const out: string[] = [];
	if (!component) return out;
	for (const prop of rawProps(component, "CONCEPT")) {
		for (const item of splitTextList(prop.value)) if (item && !out.includes(item)) out.push(item);
	}
	return out;
}

type RdateValue = { startMs: number; endMs?: number };

function parseRdateValues(prop: RawIcsProperty, localZone: string): RdateValue[] {
	const out: RdateValue[] = [];
	const valueType = (prop.params.VALUE ?? "").trim().toUpperCase();
	const parts = prop.value.split(",", MAX_OVERRIDES + 1);
	if (parts.length > MAX_OVERRIDES) parts.length = MAX_OVERRIDES;
	for (const item of parts) {
		const text = item.trim();
		if (!text) continue;
		const slash = text.indexOf("/");
		const startText = slash >= 0 ? text.slice(0, slash) : text;
		const rest = slash >= 0 ? text.slice(slash + 1) : "";
		const start = parseIcsDate({ ...prop, value: startText }, localZone);
		if (!start) continue;
		let endMs: number | undefined;
		if (valueType === "PERIOD" || slash >= 0) {
			const duration = rest ? parseDurationParts(rest) : null;
			if (duration) endMs = addDurationToInstant(start.date, duration, start.zone, start.allDay).getTime();
			else if (rest) {
				const end = parseIcsDate({ ...prop, value: rest }, localZone);
				if (end) endMs = end.date.getTime();
			}
		}
		out.push(endMs !== undefined ? { startMs: start.date.getTime(), endMs } : { startMs: start.date.getTime() });
	}
	return out;
}

function parseLegacyRepeat(row: Pick<CalendarEventRow, "id" | "title" | "startsAt" | "endsAt" | "allDay" | "timeZone" | "repeat" | "repeatDays" | "repeatAnchorDay" | "repeatUntil" | "repeatInterval" | "repeatWeekday" | "repeatWeek" | "rrule">): string | null {
	if (row.repeat === "custom") return row.rrule ? row.rrule.replace(/^RRULE:/i, "") : null;
	if (row.repeat === "none") return null;
	const repeatDays = parseCalendarRepeatDays(row.repeatDays);
	const days: number[] = repeatDays;
	const byDay = days.map((day) => ["SU", "MO", "TU", "WE", "TH", "FR", "SA"][day]).join(",");
	const interval = row.repeat === "weekdays" ? 1 : Number.isInteger(row.repeatInterval) && (row.repeatInterval as number) > 1 ? (row.repeatInterval as number) : 1;
	const parts: string[] = [];
	if (row.repeat === "daily") parts.push("FREQ=DAILY");
	else if (row.repeat === "weekly") parts.push("FREQ=WEEKLY");
	else if (row.repeat === "yearly") parts.push("FREQ=YEARLY");
	else if (row.repeat === "monthly") {
		parts.push("FREQ=MONTHLY");
		if (row.repeatWeekday != null && row.repeatWeek != null) parts.push(`BYDAY=${row.repeatWeek}${["SU", "MO", "TU", "WE", "TH", "FR", "SA"][row.repeatWeekday]}`);
		else {
			const zone = validZone(row.timeZone) ?? "UTC";
			const day = row.repeatAnchorDay || Number(localDateString(toDate(row.startsAt) ?? new Date(0), zone).slice(8, 10));
			parts.push(day < 29 ? `BYMONTHDAY=${day}` : `BYMONTHDAY=${Array.from({ length: day - 27 }, (_, index) => 28 + index).join(",")};BYSETPOS=-1`);
		}
	} else {
		parts.push("FREQ=WEEKLY");
		if (byDay) parts.push(`BYDAY=${byDay}`);
	}
	if (interval > 1) parts.push(`INTERVAL=${interval}`);
	const startsAt = toDate(row.startsAt);
	const repeatUntil = toDate(row.repeatUntil);
	if (repeatUntil && startsAt) {
		const last = new Date(repeatUntil.getTime() - 1000);
		const zone = validZone(row.timeZone) ?? "UTC";
		parts.push(`UNTIL=${row.allDay ? localDateString(last, zone).replace(/-/g, "") : formatIcsUtc(last)}`);
	}
	return parts.join(";");
}

function participantsFromLegacy(master: CalendarEventRow, component: RawIcsComponent | undefined): Record<string, JscalendarParticipant> {
	const responses = safeJson<Record<string, string>>(master.attendeeResponses, {});
	const organizer = master.organizer ? lowerAddress(master.organizer) : master.inviteSender ? lowerAddress(master.inviteSender) : "";
	// The shared writer's participant map is the base for every row; the raw body only enriches names, roles and RSVP flags.
	const baseJson = buildParticipantsJson({
		organizer: master.organizer ?? master.inviteSender ?? null,
		attendees: master.attendees,
		attendeeResponses: master.attendeeResponses,
	});
	const participants: Record<string, JscalendarParticipant> = baseJson ? JSON.parse(baseJson) as Record<string, JscalendarParticipant> : {};
	if (!component) return participants;
	const byEmail = new Map<string, string>();
	for (const [key, participant] of Object.entries(participants)) {
		const email = lowerAddress(participant.email ?? participant.calendarAddress ?? "");
		if (email) byEmail.set(email, key);
	}
	for (const prop of rawProps(component, "ATTENDEE")) {
		const parsed = parseAttendee(prop);
		const email = parsed.email ? lowerAddress(parsed.email) : lowerAddress(prop.value);
		if (!email) continue;
		const key = byEmail.get(email);
		if (key) {
			const base = participants[key]!;
			const merged = { ...base, ...parsed } as JscalendarParticipant;
			if (base.isOwner) merged.isOwner = true;
			if (!merged.email) merged.email = email;
			if (!merged.calendarAddress) merged.calendarAddress = ensureUri(email);
			participants[key] = merged;
			continue;
		}
		if (Object.keys(participants).length >= MAX_PARTICIPANTS) break;
		let index = Object.keys(participants).length + 1;
		while (hasOwn(participants, `p${index}`)) index++;
		const participant = { ...parsed } as JscalendarParticipant;
		if (!participant.email) participant.email = email;
		if (!participant.calendarAddress) participant.calendarAddress = ensureUri(email);
		participants[`p${index}`] = participant;
		byEmail.set(email, `p${index}`);
	}
	for (const participant of Object.values(participants)) {
		const email = lowerAddress(participant.email ?? participant.calendarAddress ?? "");
		const response = responses[email];
		if (response && PARTSTAT_FROM_ICS[response.toUpperCase()]) participant.participationStatus = PARTSTAT_FROM_ICS[response.toUpperCase()];
		if (organizer && email === organizer) participant.isOwner = true;
	}
	if (organizer) {
		const organizerProp = firstRawProp(component, "ORGANIZER");
		ensureOrganizerParticipant(participants, organizer, organizerProp ? propParams(organizerProp, "CN") : undefined);
	}
	return participants;
}

function bodyIcalComponent(doc: RawIcsDocument, vevents: RawIcsComponent[]): ICalComponent {
	const rootProperties: { name: string; params?: Record<string, string>; value: string }[] = [];
	const rootComponents: ICalComponent[] = [];
	for (const item of doc.root.items) {
		if (isRawComponent(item)) {
			if (item.name === "VTIMEZONE") rootComponents.push(toIcalComponent(item));
			else if (item.name === "VEVENT") {
				const component: ICalComponent = { "@type": "ICalComponent", name: "VEVENT" };
				const properties: { name: string; params?: Record<string, string>; value: string }[] = [];
				const components: ICalComponent[] = [];
				for (const child of item.items) {
					if (isRawProp(child)) {
						if (!MAPPED_ICAL_PROPS.has(child.name) || child.name === "ATTACH" || child.name === "X-") {
							const property: { name: string; params?: Record<string, string>; value: string } = { name: child.name, value: child.value };
							if (Object.keys(child.params).length) property.params = { ...child.params };
							properties.push(property);
						}
					} else if (isRawComponent(child)) components.push(toIcalComponent(child));
				}
				if (properties.length) component.properties = properties;
				if (components.length) component.components = components;
				rootComponents.push(component);
			} else rootComponents.push(toIcalComponent(item));
		} else if (isRawProp(item)) {
			if (["VERSION", "PRODID", "CALSCALE"].includes(item.name)) continue;
			const property: { name: string; params?: Record<string, string>; value: string } = { name: item.name, value: item.value };
			if (Object.keys(item.params).length) property.params = { ...item.params };
			rootProperties.push(property);
		}
	}
	const result: ICalComponent = { "@type": "ICalComponent", name: "VCALENDAR" };
	if (rootProperties.length) result.properties = rootProperties;
	if (rootComponents.length) result.components = rootComponents;
	void vevents;
	return result;
}

const KNOWN_EVENT_PROPS = new Set([
	"@type", "version", "id", "baseEventId", "uid", "created", "updated", "sequence", "calendarIds", "isOrigin", "isDraft",
	"useDefaultAlerts", "title", "description", "descriptionContentType", "start", "duration", "timeZone", "endTimeZone",
	"showWithoutTime", "recurrenceRule", "recurrenceOverrides", "recurrenceId", "recurrenceIdTimeZone", "status", "privacy",
	"organizerCalendarAddress", "participants", "alerts", "locations", "mainLocationId", "virtualLocations", "color", "keywords",
	"categories", "links", "freeBusyStatus", "priority", "locale", "iCalendar", "method",
]);

function participantsPatch(master: Record<string, JscalendarParticipant>, override: Record<string, JscalendarParticipant>): Record<string, JscalendarParticipant> | null {
	const byEmail = new Map<string, string>();
	for (const [id, participant] of Object.entries(master)) {
		const email = lowerAddress(participant.email ?? participant.calendarAddress ?? "");
		if (email) byEmail.set(email, id);
	}
	const patch: Record<string, JscalendarParticipant> = {};
	let next = Object.keys(master).length;
	for (const [candidateId, participant] of Object.entries(override)) {
		const email = lowerAddress(participant.email ?? participant.calendarAddress ?? "");
		let id = byEmail.get(email);
		if (!id) id = ID_CANDIDATE.test(candidateId) ? candidateId : `p${++next}`;
		const before = master[id];
		const partial: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(participant)) {
			if (key === "calendarAddress" || key === "@type" || DANGEROUS_KEYS.has(key)) continue;
			if (!before || JSON.stringify(before[key] ?? null) !== JSON.stringify(value ?? null)) partial[key] = value;
		}
		if (Object.keys(partial).length) patch[id] = partial as JscalendarParticipant;
	}
	return Object.keys(patch).length ? patch : null;
}
const ID_CANDIDATE = /^[A-Za-z0-9_-]{1,255}$/;

/** Reads one stored event (rows + optional stored body) as a JSCalendar 2.0 Event. Pure. */
export function calendarEventToJscalendar(input: CalendarEventInput, options: JscalendarReadOptions = {}): JscalendarEvent {
	const master = input.master;
	const doc = input.storedBody ? parseRawCalendar(input.storedBody) : null;
	const id = options.parseOutput || input.parseOutput ? (input.id ?? master.id ?? "") : (input.id ?? master.id ?? "");
	let uid = (master.uid ?? input.storedUid ?? options.storedUid ?? "").trim();
	const veventsAll = eventComponentsForUid(doc, uid || null);
	const masterComp = veventsAll.find((component) => !firstRawProp(component, "RECURRENCE-ID"));
	if (!uid) uid = firstPropValue(masterComp, "UID") || `${id}@mailflare`;
	const vevents = uid ? eventComponentsForUid(doc, uid) : veventsAll;
	const ownAddresses = options.ownAddresses ?? input.ownAddresses;
	const accountZone = normalizeTimeZone(options.accountTimeZone ?? input.accountTimeZone);
	let masterComponent = vevents.find((component) => !firstRawProp(component, "RECURRENCE-ID")) ?? masterComp;
	if (!masterComponent && master.recurrenceId) {
		const at = toDate(master.recurrenceId);
		if (at) masterComponent = vevents.find((component) => {
			const recurrence = firstRawProp(component, "RECURRENCE-ID");
			const parsed = recurrence ? parseIcsDate(recurrence, accountZone) : null;
			return !!parsed && parsed.date.getTime() === at.getTime();
		});
	}
	const overrideComponents = vevents.filter((component) => component !== masterComponent);
	const parseOutput = options.parseOutput ?? input.parseOutput ?? false;
	const includeICalendar = options.includeICalendar ?? input.includeICalendar ?? false;
	const calendarId = options.calendarId ?? input.calendarId ?? (input.userId ? `cal-${input.userId}` : undefined);
	const startsAt = toDate(master.startsAt) ?? new Date(0);
	const endsAt = toDate(master.endsAt) ?? startsAt;
	const allDay = Boolean(master.allDay);
	const rowZone = master.timeZone && isValidTimeZone(master.timeZone) ? master.timeZone : null;
	let timeZoneProp: string | null = null;
	let effectiveZone = accountZone;
	let startFields = zonedDateFields(startsAt, accountZone);
	if (allDay) {
		effectiveZone = rowZone ? normalizeTimeZone(rowZone) : accountZone;
		startFields = zonedDateFields(startsAt, effectiveZone);
	} else if (rowZone) {
		if (isUtcZoneName(rowZone)) {
			timeZoneProp = "Etc/UTC";
			effectiveZone = "UTC";
		} else {
			timeZoneProp = validZone(rowZone);
			effectiveZone = timeZoneProp ?? accountZone;
		}
		startFields = zonedDateFields(startsAt, effectiveZone);
	} else if (masterComponent) {
		const bodyStart = firstRawProp(masterComponent, "DTSTART");
		if (bodyStart) {
			const tzid = bodyStart.params.TZID?.trim();
			const value = bodyStart.value.trim();
			if (tzid) {
				const resolved = resolveIcsTimeZone(tzid);
				if (resolved && isUtcZoneName(resolved)) {
					timeZoneProp = "Etc/UTC";
					effectiveZone = "UTC";
				} else if (resolved) {
					timeZoneProp = validZone(resolved) ?? resolved;
					effectiveZone = timeZoneProp;
				}
			} else if (!parseIcsDate(bodyStart, accountZone)?.allDay && value.endsWith("Z")) {
				timeZoneProp = "Etc/UTC";
				effectiveZone = "UTC";
			}
			if (timeZoneProp) startFields = zonedDateFields(startsAt, effectiveZone);
		}
	}
	const startLocal = allDay ? `${localDateString(startsAt, effectiveZone)}T00:00:00` : localDateTimeString(startsAt, effectiveZone);
	const masterDurationMs = Math.max(0, endsAt.getTime() - startsAt.getTime());
	const masterDurationDays = allDay ? localDaySpan(startsAt, endsAt, effectiveZone) : null;
	const masterDuration = allDay ? formatDurationDays(masterDurationDays ?? 1) : formatDuration(masterDurationMs);

	const event: JscalendarEvent = { "@type": "Event", version: "2.0" };
	event.uid = uid;
	const created = toDate(master.createdAt);
	const updated = toDate(master.updatedAt);
	if (created) event.created = formatUtcDateTime(created);
	if (updated) event.updated = formatUtcDateTime(updated);
	event.title = master.title ?? "";
	if (master.description) {
		event.description = master.description;
		event.descriptionContentType = "text/plain";
	}
	event.start = startLocal;
	event.duration = masterDuration;
	event.showWithoutTime = allDay;
	if (!allDay && timeZoneProp) event.timeZone = timeZoneProp;
	if (!allDay && !timeZoneProp && rowZone === null && masterComponent) {
		// Floating: no timeZone property; the local wall time is the event's own.
	}
	if (master.recurrenceId) {
		const at = toDate(master.recurrenceId);
		if (at) {
			event.recurrenceId = instantToLocalDateTime(at, effectiveZone);
			if (!allDay && timeZoneProp) event.recurrenceIdTimeZone = timeZoneProp;
		}
	}

	// Recurrence rule from the row, with the stored body's rule as the fallback for unsupported parts.
	let ruleText: string | null = null;
	if (master.repeat === "custom" && master.rrule) ruleText = master.rrule.replace(/^RRULE:/i, "");
	else if (masterComponent) {
		const ruleProp = firstRawProp(masterComponent, "RRULE");
		if (ruleProp) ruleText = ruleProp.value.trim().replace(/^RRULE:/i, "");
	}
	if (!ruleText && master.repeat && master.repeat !== "none") ruleText = parseLegacyRepeat(master);
	if (ruleText) {
		const rule = rruleToJscalendar(ruleText, { eventZone: timeZoneProp === "Etc/UTC" ? "UTC" : timeZoneProp, allDay });
		if (rule) event.recurrenceRule = rule;
	}

	const organizerValue = master.organizer ?? (masterComponent ? firstPropValue(masterComponent, "ORGANIZER") : "");
	const organizerAddress = organizerValue ? stripMailto(organizerValue) : "";
	const organizerUri = organizerAddress ? ensureUri(stripMailto(organizerValue)) : null;
	if (organizerUri) event.organizerCalendarAddress = organizerUri;

	const bodyStatus = masterComponent ? STATUS_FROM_ICS[firstPropValue(masterComponent, "STATUS").toUpperCase()] : undefined;
	const rowStatus = master.eventStatus && ["confirmed", "tentative", "cancelled"].includes(master.eventStatus) ? master.eventStatus : undefined;
	const status = rowStatus ?? bodyStatus ?? (master.responseStatus === "cancelled" ? "cancelled" : master.responseStatus === "tentative" ? "tentative" : "confirmed");
	event.status = status as JscalendarEvent["status"];

	const bodyPrivacy = masterComponent ? PRIVACY_FROM_ICS[firstPropValue(masterComponent, "CLASS").toUpperCase()] : undefined;
	const rowPrivacy = master.privacy && ["public", "private", "secret"].includes(master.privacy) ? master.privacy : undefined;
	event.privacy = (rowPrivacy ?? bodyPrivacy ?? "public") as JscalendarEvent["privacy"];

	let participants: Record<string, JscalendarParticipant> | null = null;
	if (master.participants !== null && master.participants !== undefined) {
		const parsed = safeJson<unknown>(master.participants, null);
		if (isPlainObject(parsed)) participants = cloneJson(parsed) as Record<string, JscalendarParticipant>;
	}
	if (!participants) participants = participantsFromLegacy(master, masterComponent);
	const masterParticipants = participants ?? {};
	if (Object.keys(masterParticipants).length) event.participants = masterParticipants;

	let masterAlerts: Record<string, JscalendarAlert> | null = null;
	if (master.alerts !== null && master.alerts !== undefined) {
		const parsed = safeJson<unknown>(master.alerts, null);
		if (isPlainObject(parsed)) masterAlerts = cloneJson(parsed) as Record<string, JscalendarAlert>;
	}
	if (!masterAlerts) {
		const fromBody = parseValarms(masterComponent);
		masterAlerts = fromBody.alerts;
		if (!Object.keys(masterAlerts).length && typeof master.reminderMinutes === "number") {
			const offset = master.reminderMinutes ? `-PT${master.reminderMinutes}M` : "PT0S";
			masterAlerts = { a1: { "@type": "Alert", action: "display", trigger: { "@type": "OffsetTrigger", offset, relativeTo: "start" } } };
		}
	}
	if (masterAlerts && Object.keys(masterAlerts).length) event.alerts = masterAlerts;

	if (master.location) {
		event.locations = { l1: { "@type": "Location", name: master.location } };
		event.mainLocationId = "l1";
	}

	// Recurrence overrides: exclusions, moved/changed occurrences, DAV override rows, RDATEs and per-occurrence replies.
	const overrides: Record<string, JscalendarPatchObject> = {};
	const overrideKeys = new Set<string>();
	const bodyOverridesByMs = new Map<number, RawIcsComponent>();
	for (const component of overrideComponents) {
		const recurrenceProp = firstRawProp(component, "RECURRENCE-ID");
		if (!recurrenceProp) continue;
		const parsed = parseIcsDate(recurrenceProp, accountZone);
		if (parsed) bodyOverridesByMs.set(parsed.date.getTime(), component);
	}
	const keyForInstant = (ms: number) => instantToLocalDateTime(new Date(ms), effectiveZone);
	const mergeOverride = (key: string, patch: JscalendarPatchObject, isOverride = true) => {
		const existing = overrides[key];
		overrides[key] = existing ? { ...existing, ...patch } : { ...patch };
		if (isOverride) overrideKeys.add(key);
	};
	const matchedBodyMs = new Set<number>();
	const statusPatch = (overrideStatus: string | undefined): string | undefined => (overrideStatus && overrideStatus !== status ? overrideStatus : undefined);

	for (const row of input.occurrenceOverrides ?? []) {
		const at = Number.isFinite(row.occurrenceMs) ? Number(row.occurrenceMs) : toDate(row.startsAt)?.getTime() ?? 0;
		const starts = toDate(row.startsAt) ?? new Date(at);
		const ends = toDate(row.endsAt) ?? new Date(starts.getTime() + masterDurationMs);
		const key = keyForInstant(at);
		const patch: JscalendarPatchObject = {};
		const moved = starts.getTime() !== at;
		const rowDurationMs = Math.max(0, ends.getTime() - starts.getTime());
		if (moved) patch.start = instantToLocalDateTime(starts, effectiveZone);
		const durationChanged = allDay ? localDaySpan(starts, ends, effectiveZone) !== masterDurationDays : rowDurationMs !== masterDurationMs;
		if (moved || durationChanged) {
			patch.duration = allDay ? formatDurationDays(localDaySpan(starts, ends, effectiveZone)) : formatDuration(rowDurationMs);
		}
		if (typeof row.title === "string" && row.title !== (master.title ?? "")) patch.title = row.title;
		if (typeof row.description === "string" && row.description !== (master.description ?? "")) patch.description = row.description;
		if (typeof row.location === "string" && row.location !== (master.location ?? "")) {
			patch.locations = row.location ? { l1: { "@type": "Location", name: row.location } } : {};
		}
		mergeOverride(key, patch, true);
	}

	for (const row of input.davOverrides ?? []) {
		const at = toDate(row.recurrenceId);
		if (!at) continue;
		const atMs = at.getTime();
		matchedBodyMs.add(atMs);
		const component = bodyOverridesByMs.get(atMs);
		const key = keyForInstant(atMs);
		const starts = toDate(row.startsAt) ?? at;
		const ends = toDate(row.endsAt) ?? starts;
		const patch: JscalendarPatchObject = {};
		const moved = starts.getTime() !== atMs;
		const rowDurationMs = Math.max(0, ends.getTime() - starts.getTime());
		if (moved) patch.start = instantToLocalDateTime(starts, effectiveZone);
		const durationChanged = allDay ? localDaySpan(starts, ends, effectiveZone) !== masterDurationDays : rowDurationMs !== masterDurationMs;
		if (moved || durationChanged) patch.duration = allDay ? formatDurationDays(localDaySpan(starts, ends, effectiveZone)) : formatDuration(rowDurationMs);
		const title = component ? (firstRawProp(component, "SUMMARY") ? firstPropValue(component, "SUMMARY") : null) : (row.title ?? null);
		if (title !== null && title !== (master.title ?? "")) patch.title = title;
		const description = component ? (firstRawProp(component, "DESCRIPTION") ? firstPropValue(component, "DESCRIPTION") : null) : (row.description ?? null);
		if (description !== null && description !== (master.description ?? "")) patch.description = description;
		const location = component ? (firstRawProp(component, "LOCATION") ? firstPropValue(component, "LOCATION") : null) : (row.location ?? null);
		if (location !== null && location !== (master.location ?? "")) patch.locations = location ? { l1: { "@type": "Location", name: location } } : {};
		const overrideStatus = (row.eventStatus && ["confirmed", "tentative", "cancelled"].includes(row.eventStatus) ? row.eventStatus : undefined)
			?? (row.responseStatus === "cancelled" ? "cancelled" : row.responseStatus === "tentative" ? "tentative" : undefined)
			?? (component ? STATUS_FROM_ICS[firstPropValue(component, "STATUS").toUpperCase()] : undefined);
		const changedStatus = statusPatch(overrideStatus);
		if (changedStatus) patch.status = changedStatus;
		let overrideParticipants: Record<string, JscalendarParticipant> | null = null;
		if (row.participants !== null && row.participants !== undefined) {
			const parsed = safeJson<unknown>(row.participants, null);
			if (isPlainObject(parsed)) overrideParticipants = parsed as Record<string, JscalendarParticipant>;
		}
		if (!overrideParticipants && component) {
			const fromComponent = attendeesFromComponent(component).participants;
			if (Object.keys(fromComponent).length) overrideParticipants = fromComponent;
		}
		if (overrideParticipants) {
			const patchParticipants = participantsPatch(masterParticipants, overrideParticipants);
			if (patchParticipants) patch.participants = patchParticipants;
		}
		let overrideAlerts: Record<string, JscalendarAlert> | null = null;
		if (row.alerts !== null && row.alerts !== undefined) {
			const parsed = safeJson<unknown>(row.alerts, null);
			if (isPlainObject(parsed)) overrideAlerts = parsed as Record<string, JscalendarAlert>;
		}
		if (!overrideAlerts && component) {
			const parsed = parseValarms(component);
			if (Object.keys(parsed.alerts).length) overrideAlerts = parsed.alerts;
		}
		if (overrideAlerts && Object.keys(overrideAlerts).length && JSON.stringify(overrideAlerts) !== JSON.stringify(masterAlerts)) patch.alerts = overrideAlerts;
		if (Object.keys(patch).length || component) mergeOverride(key, patch, true);
	}

	const cancelledKeys = new Set<string>();
	for (const component of overrideComponents) {
		const recurrenceProp = firstRawProp(component, "RECURRENCE-ID");
		if (!recurrenceProp) continue;
		const parsed = parseIcsDate(recurrenceProp, accountZone);
		if (!parsed) continue;
		const atMs = parsed.date.getTime();
		if (matchedBodyMs.has(atMs)) continue;
		const key = keyForInstant(atMs);
		const componentStatus = STATUS_FROM_ICS[firstPropValue(component, "STATUS").toUpperCase()];
		if (componentStatus === "cancelled") {
			cancelledKeys.add(key);
			continue;
		}
		if (hasOwn(overrides, key) && overrideKeys.has(key)) continue;
		const patch: JscalendarPatchObject = {};
		const startProp = firstRawProp(component, "DTSTART");
		const startDate = startProp ? parseIcsDate(startProp, accountZone) : null;
		const endProp = firstRawProp(component, "DTEND");
		const endDate = endProp ? parseIcsDate(endProp, accountZone) : null;
		const duration = startDate && endProp && !endDate ? parseIcsDuration(firstRawProp(component, "DURATION")?.value) : null;
		if (startDate) {
			const startMs = startDate.date.getTime();
			const endMs = endDate ? endDate.date.getTime() : duration ? addDurationToInstant(startDate.date, { negative: false, days: duration.days, ms: duration.ms }, effectiveZone, allDay).getTime() : startMs + masterDurationMs;
			const moved = startMs !== atMs;
			if (moved) patch.start = instantToLocalDateTime(startDate.date, effectiveZone);
			const durationMs = Math.max(0, endMs - startMs);
			if (moved || durationMs !== masterDurationMs) patch.duration = allDay ? formatDurationDays(localDaySpan(startDate.date, new Date(endMs), effectiveZone)) : formatDuration(durationMs);
		}
		const title = firstPropValue(component, "SUMMARY");
		if (title !== (master.title ?? "")) patch.title = title;
		const description = firstPropValue(component, "DESCRIPTION");
		if (description !== (master.description ?? "")) patch.description = description;
		const location = firstPropValue(component, "LOCATION");
		if (location !== (master.location ?? "")) patch.locations = location ? { l1: { "@type": "Location", name: location } } : {};
		const changedStatus = statusPatch(componentStatus);
		if (changedStatus) patch.status = changedStatus;
		const fromComponent = attendeesFromComponent(component).participants;
		if (Object.keys(fromComponent).length) {
			const patchParticipants = participantsPatch(masterParticipants, fromComponent);
			if (patchParticipants) patch.participants = patchParticipants;
		}
		const parsedAlerts = parseValarms(component);
		if (Object.keys(parsedAlerts.alerts).length && JSON.stringify(parsedAlerts.alerts) !== JSON.stringify(masterAlerts)) patch.alerts = parsedAlerts.alerts;
		mergeOverride(key, patch, true);
	}

	if (masterComponent) {
		for (const prop of rawProps(masterComponent, "RDATE")) {
			for (const value of parseRdateValues(prop, accountZone)) {
				const key = keyForInstant(value.startMs);
				const durationMs = value.endMs !== undefined ? Math.max(0, value.endMs - value.startMs) : masterDurationMs;
				const durationChanged = value.endMs !== undefined && (allDay ? localDaySpan(new Date(value.startMs), new Date(value.endMs), effectiveZone) !== masterDurationDays : durationMs !== masterDurationMs);
				const durationPatch = durationChanged ? { duration: allDay ? formatDurationDays(localDaySpan(new Date(value.startMs), new Date(value.endMs!), effectiveZone)) : formatDuration(durationMs) } : {};
				const existing = overrides[key];
				overrides[key] = existing ? { ...durationPatch, ...existing } : durationPatch;
			}
		}
	}

	const excludedMs = new Set<number>();
	for (const ms of parseExcludedOccurrences(master.excludedOccurrences)) excludedMs.add(ms);
	if (masterComponent) {
		for (const prop of rawProps(masterComponent, "EXDATE")) {
			for (const value of prop.value.split(",", MAX_OVERRIDES)) {
				const parsed = parseIcsDate({ ...prop, value }, accountZone);
				if (parsed) excludedMs.add(parsed.date.getTime());
			}
			if (excludedMs.size >= MAX_OVERRIDES * 2) break;
		}
	}
	for (const ms of excludedMs) {
		const key = keyForInstant(ms);
		if (overrideKeys.has(key)) continue;
		if (hasOwn(overrides, key) && overrides[key].excluded !== true) continue;
		overrides[key] = { excluded: true };
	}
	for (const key of cancelledKeys) {
		if (!overrideKeys.has(key) && !hasOwn(overrides, key)) overrides[key] = { excluded: true };
	}

	for (const row of input.occurrenceResponses ?? []) {
		const at = Number.isFinite(row.occurrenceMs) ? Number(row.occurrenceMs) : 0;
		const key = keyForInstant(at);
		const current = overrides[key];
		if (current?.excluded === true) continue;
		const guest = lowerAddress(row.guest);
		let participantId: string | null = null;
		for (const [id, participant] of Object.entries(masterParticipants)) {
			const email = lowerAddress(participant.email ?? participant.calendarAddress ?? "");
			if (email && email === guest) {
				participantId = id;
				break;
			}
		}
		if (!participantId) continue;
		const statusValue = String(row.status ?? "").toLowerCase();
		const normalized = PARTSTAT_FROM_ICS[String(row.status ?? "").toUpperCase()] ?? (["needs-action", "accepted", "declined", "tentative", "delegated"].includes(statusValue) ? statusValue : null);
		if (!normalized) continue;
		const target = overrides[key] ?? {};
		const existingParticipants = isPlainObject(target.participants) ? { ...(target.participants as Record<string, unknown>) } : {};
		const previous = isPlainObject(existingParticipants[participantId]) ? existingParticipants[participantId] as Record<string, unknown> : {};
		existingParticipants[participantId] = { ...previous, participationStatus: normalized };
		target.participants = existingParticipants;
		overrides[key] = target;
		overrideKeys.add(key);
	}

	const sortedKeys = Object.keys(overrides).sort();
	if (sortedKeys.length) {
		const sorted: Record<string, JscalendarPatchObject> = {};
		for (const key of sortedKeys) sorted[key] = overrides[key];
		event.recurrenceOverrides = sorted;
	}

	const bodyColor = masterComponent ? firstPropValue(masterComponent, "COLOR") : "";
	const rowColor = master.color ?? null;
	const color = bodyColor && (!rowColor || rowColor === "blue") ? bodyColor : rowColor;
	if (color) event.color = color;

	const bodyTransp = masterComponent ? firstPropValue(masterComponent, "TRANSP").toUpperCase() : "";
	const rowFreeBusy = master.freeBusyStatus === "free" || master.freeBusyStatus === "busy" ? master.freeBusyStatus : null;
	event.freeBusyStatus = rowFreeBusy ?? (bodyTransp === "TRANSPARENT" ? "free" : "busy");

	const virtualLocations = parseVirtualLocations(masterComponent);
	if (Object.keys(virtualLocations).length) event.virtualLocations = virtualLocations;

	const extra = safeJson<unknown>(master.extra, null);
	if (isPlainObject(extra)) {
		for (const [key, value] of Object.entries(extra)) {
			if (DANGEROUS_KEYS.has(key)) continue;
			if (key === "keywords") {
				if (isPlainObject(value) && Object.values(value).every((flag) => flag === true)) event.keywords = { ...value } as Record<string, boolean>;
			} else if (key === "categories") {
				if ((isPlainObject(value) && Object.values(value).every((flag) => flag === true)) || (Array.isArray(value) && value.every((item) => typeof item === "string"))) event.categories = cloneJson(value) as JscalendarEvent["categories"];
			} else if (key === "links") {
				if (isPlainObject(value)) event.links = cloneJson(value) as Record<string, JscalendarLink>;
			} else if (key === "priority") {
				if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 9) event.priority = value;
			} else if (key === "locale") {
				if (typeof value === "string") event.locale = value;
			} else if (key === "endTimeZone") {
				if (typeof value === "string") event.endTimeZone = value;
			} else if (key === "alerts") {
				if (!event.alerts && isPlainObject(value)) event.alerts = cloneJson(value) as Record<string, JscalendarAlert>;
			} else if (!KNOWN_EVENT_PROPS.has(key)) {
				event[key] = cloneJson(value);
			}
		}
	}
	if (!event.keywords) {
		const keywords = parseKeywords(masterComponent);
		if (Object.keys(keywords).length) event.keywords = keywords;
	}
	if (!event.categories) {
		const categories = parseCategories(masterComponent);
		if (categories.length) event.categories = categories;
	}
	if (!event.links) {
		const links = parseLinks(masterComponent);
		if (Object.keys(links).length) event.links = links;
	}
	if (!event.priority && masterComponent) {
		const priority = Number.parseInt(firstPropValue(masterComponent, "PRIORITY"), 10);
		if (Number.isInteger(priority) && priority >= 0 && priority <= 9) event.priority = priority;
	}
	if (includeICalendar) event.iCalendar = doc ? bodyIcalComponent(doc, vevents) : null;

	const isOrigin = (() => {
		const organizer = organizerAddress ? lowerAddress(organizerAddress) : "";
		if (!organizer) return true;
		if (ownAddresses !== undefined) return ownAddresses.some((address) => lowerAddress(address) === organizer);
		if (master.inviteSender && lowerAddress(master.inviteSender) === organizer) return false;
		if (master.responseStatus && master.inviteSender) return false;
		return true;
	})();
	const sequence = isOrigin ? (master.eventSequence ?? 0) : (master.inviteSequence ?? master.eventSequence ?? 0);
	event.sequence = Number.isInteger(sequence) && sequence >= 0 ? sequence : 0;
	if (parseOutput) {
		event.id = null;
		event.baseEventId = null;
		event.calendarIds = null;
		event.isDraft = null;
		event.isOrigin = null;
		event.useDefaultAlerts = false;
		if (doc) {
			const method = firstRawProp(doc.root, "METHOD");
			if (method) event.method = method.value.trim().toLowerCase();
		}
	} else {
		event.id = id || master.id || null;
		event.baseEventId = null;
		event.calendarIds = calendarId ? { [calendarId]: true } : null;
		event.isOrigin = isOrigin;
		event.isDraft = Boolean(master.isDraft ?? false);
		event.useDefaultAlerts = Boolean(master.useDefaultAlerts ?? false);
	}
	return event;
}

export const rowsToJscalendar = calendarEventToJscalendar;

export type ParsedIcalendarOptions = {
	userId?: string;
	calendarId?: string;
	accountTimeZone?: string | null;
	ownAddresses?: string[];
	id?: string;
	now?: Date;
};

type ParsedSingle = {
	row: CalendarEventRow;
	recurrenceId: number | null;
	exdates: number[];
	rdates: RdateValue[];
	component: RawIcsComponent;
	uid: string;
};

function parseSingleVevent(component: RawIcsComponent, context: ParsedIcalendarOptions, id: string): ParsedSingle | null {
	const accountZone = normalizeTimeZone(context.accountTimeZone);
	const own = new Set((context.ownAddresses ?? []).map(lowerAddress));
	const uid = firstPropValue(component, "UID");
	if (!uid || uid.length > MAX_UID || /[\u0000-\u001f\u007f]/.test(uid)) return null;
	const startProp = firstRawProp(component, "DTSTART");
	const start = startProp ? parseIcsDate(startProp, accountZone) : null;
	if (!start) return null;
	if (start.date.getUTCFullYear() < 1900 || start.date.getUTCFullYear() > 2200) return null;
	const endProp = firstRawProp(component, "DTEND");
	const end = endProp ? parseIcsDate(endProp, accountZone) : null;
	const durationProp = firstRawProp(component, "DURATION");
	const icsDuration = parseIcsDuration(durationProp?.value);
	let endsAt: Date;
	if (end) endsAt = end.date;
	else if (icsDuration) endsAt = new Date(addZonedDays(start.date, icsDuration.days, start.zone).getTime() + icsDuration.ms);
	else endsAt = start.allDay ? addZonedDays(start.date, 1, start.zone) : start.date;
	if (endsAt < start.date || endsAt.getUTCFullYear() > 2200) endsAt = start.allDay ? addZonedDays(start.date, 1, start.zone) : start.date;

	const allDay = start.allDay;
	let timeZone: string | null = null;
	if (!allDay) {
		const tzid = startProp?.params.TZID?.trim();
		const value = startProp?.value.trim() ?? "";
		if (tzid) {
			const resolved = resolveIcsTimeZone(tzid);
			if (resolved && isUtcZoneName(resolved)) timeZone = "Etc/UTC";
			else if (resolved) timeZone = validZone(resolved) ?? resolved;
		} else if (value.endsWith("Z")) timeZone = "Etc/UTC";
	}

	const title = firstPropValue(component, "SUMMARY") || "(no title)";
	const description = firstPropValue(component, "DESCRIPTION");
	const location = firstPropValue(component, "LOCATION");

	const organizerProperty = firstRawProp(component, "ORGANIZER");
	const organizerRaw = propText(organizerProperty);
	const organizerAddress = organizerRaw ? stripMailto(organizerRaw) : "";
	const organizerName = organizerProperty ? propParams(organizerProperty, "CN") : undefined;
	const external = !!organizerAddress && !own.has(lowerAddress(organizerAddress));
	const statusRaw = firstPropValue(component, "STATUS").toUpperCase();
	const eventStatus = STATUS_FROM_ICS[statusRaw] ?? null;
	const { participants, addressOrder } = attendeesFromComponent(component);
	if (organizerAddress) ensureOrganizerParticipant(participants, organizerAddress, organizerName);
	const responses: Record<string, string> = {};
	for (const participant of Object.values(participants)) {
		if (participant.isOwner) continue;
		const email = lowerAddress(participant.email ?? participant.calendarAddress ?? "");
		const status = participant.participationStatus;
		if (email && (status === "accepted" || status === "declined" || status === "tentative")) responses[email] = status;
	}
	let ownStatus: string | undefined;
	for (const participant of Object.values(participants)) {
		if (participant.isOwner) continue;
		const email = lowerAddress(participant.email ?? participant.calendarAddress ?? "");
		if (own.has(email)) ownStatus = participant.participationStatus;
	}
	const responseStatus = statusRaw === "CANCELLED" ? "cancelled" : external && ownStatus ? (ownStatus === "needs-action" ? null : ownStatus) : statusRaw === "TENTATIVE" ? "tentative" : null;

	const classValue = firstPropValue(component, "CLASS").toUpperCase();
	const privacy = classValue ? (PRIVACY_FROM_ICS[classValue] ?? "private") : null;
	const alertsParsed = parseValarms(component);
	const alerts = Object.keys(alertsParsed.alerts).length ? JSON.stringify(alertsParsed.alerts) : null;

	const transp = firstPropValue(component, "TRANSP").toUpperCase();
	const freeBusyStatus = transp === "TRANSPARENT" ? "free" : transp === "OPAQUE" ? "busy" : null;

	const repeats = { repeat: "none" as CalendarEventRow["repeat"], repeatDays: "[]", repeatAnchorDay: null as number | null, repeatUntil: null as Date | null, repeatInterval: 1, repeatWeekday: null as number | null, repeatWeek: null as number | null, rrule: null as string | null };
	const ruleValue = firstPropValue(component, "RRULE").replace(/^RRULE:/i, "");
	if (ruleValue) {
		const zoneForRule = timeZone && !isUtcZoneName(timeZone) ? timeZone : "UTC";
		const legacy = legacyRepeatFor(ruleValue, start.date, zoneForRule);
		if (legacy) {
			const until = legacy.repeatUntil ? new Date(Math.ceil(legacy.repeatUntil.getTime() / 1000) * 1000) : null;
			repeats.repeat = legacy.repeat;
			repeats.repeatDays = JSON.stringify(legacy.repeatDays);
			repeats.repeatAnchorDay = legacy.repeatAnchorDay;
			repeats.repeatUntil = until;
			repeats.repeatInterval = legacy.repeatInterval ?? 1;
			repeats.repeatWeekday = legacy.repeatWeekday ?? null;
			repeats.repeatWeek = legacy.repeatWeek ?? null;
		} else if (parseRrule(ruleValue, zoneForRule)) {
			repeats.repeat = "custom";
			repeats.rrule = ruleValue;
		}
	}

	const exdates: number[] = [];
	for (const prop of rawProps(component, "EXDATE")) {
		for (const value of prop.value.split(",", 1000 - exdates.length)) {
			if (exdates.length >= 1000) break;
			const parsed = parseIcsDate({ ...prop, value }, accountZone);
			if (parsed) exdates.push(parsed.date.getTime());
		}
		if (exdates.length >= 1000) break;
	}
	const rdates: RdateValue[] = [];
	for (const prop of rawProps(component, "RDATE")) {
		for (const value of parseRdateValues(prop, accountZone)) {
			if (rdates.length >= MAX_OVERRIDES) break;
			rdates.push(value);
		}
		if (rdates.length >= MAX_OVERRIDES) break;
	}

	const createdProp = firstRawProp(component, "CREATED");
	const modifiedProp = firstRawProp(component, "LAST-MODIFIED");
	const stampProp = firstRawProp(component, "DTSTAMP");
	const created = createdProp ? parseIcsDate(createdProp, "UTC")?.date ?? null : null;
	const modified = modifiedProp ? parseIcsDate(modifiedProp, "UTC")?.date ?? null : null;
	const stamp = stampProp ? parseIcsDate(stampProp, "UTC")?.date ?? null : null;
	const fallbackTime = context.now ?? new Date(0);
	const updatedAt = modified ?? stamp ?? fallbackTime;
	const createdAt = created ?? updatedAt;
	const sequence = Number.parseInt(firstPropValue(component, "SEQUENCE"), 10);
	const sequenceNumber = Number.isInteger(sequence) && sequence >= 0 ? sequence : 0;

	const color = firstPropValue(component, "COLOR") || "blue";
	const keywords = parseKeywords(component);
	const categories = parseCategories(component);
	const links = parseLinks(component);
	const priorityRaw = Number.parseInt(firstPropValue(component, "PRIORITY"), 10);
	const priority = Number.isInteger(priorityRaw) && priorityRaw >= 0 && priorityRaw <= 9 ? priorityRaw : null;
	const extra: Record<string, unknown> = {};
	if (Object.keys(keywords).length) extra.keywords = keywords;
	if (categories.length) extra.categories = categories;
	if (Object.keys(links).length) extra.links = links;
	if (priority !== null) extra.priority = priority;

	const recurrenceProp = firstRawProp(component, "RECURRENCE-ID");
	const recurrence = recurrenceProp ? parseIcsDate(recurrenceProp, accountZone) : null;
	if (recurrenceProp && !recurrence) return null;

	const row: CalendarEventRow = {
		id,
		userId: context.userId ?? "",
		mailboxId: null,
		title,
		description,
		location,
		attendees: JSON.stringify(addressOrder),
		attendeeResponses: Object.keys(responses).length ? JSON.stringify(responses) : null,
		color,
		repeat: repeats.repeat,
		repeatDays: repeats.repeatDays,
		repeatAnchorDay: repeats.repeatAnchorDay,
		repeatUntil: repeats.repeatUntil,
		repeatInterval: repeats.repeatInterval,
		repeatWeekday: repeats.repeatWeekday,
		repeatWeek: repeats.repeatWeek,
		excludedOccurrences: JSON.stringify([...new Set(exdates)]),
		timeZone,
		startsAt: start.date,
		endsAt,
		reminderMinutes: alertsParsed.reminderMinutes,
		lastRemindedStart: null,
		responseStatus,
		inviteMessageId: null,
		inviteSender: external ? organizerAddress.toLowerCase() : null,
		inviteSequence: external ? sequenceNumber : null,
		eventSequence: external ? 0 : sequenceNumber,
		rrule: repeats.rrule,
		recurrenceId: recurrence ? recurrence.date : null,
		davObjectId: id,
		allDay,
		createdAt,
		updatedAt,
		uid,
		organizer: organizerAddress || null,
		privacy,
		eventStatus,
		participants: Object.keys(participants).length ? JSON.stringify(participants) : null,
		alerts,
		freeBusyStatus,
		inviteDtstamp: stamp,
		isDraft: false,
		useDefaultAlerts: false,
		extra: Object.keys(extra).length ? JSON.stringify(extra) : null,
	};
	return { row, recurrenceId: recurrence ? recurrence.date.getTime() : null, exdates: [...new Set(exdates)], rdates, component, uid };
}

/** Parses one iCalendar resource into rows plus the original body (raw source for every unmapped line). */
export function parseIcalendarObjectRows(body: string, context: ParsedIcalendarOptions = {}): ParsedCalendarRows | { error: "valid-calendar-object-resource" | "supported-calendar-component" | "max-instances" } {
	const doc = parseRawCalendar(body);
	if (!doc) return { error: "valid-calendar-object-resource" };
	if (body.length > MAX_CALENDAR_EVENT_BYTES) return { error: "max-instances" };
	const events = rawChildren(doc.root, "VEVENT");
	for (const child of doc.root.items) {
		if (isRawComponent(child) && child.name !== "VEVENT" && child.name !== "VTIMEZONE") return { error: "supported-calendar-component" };
	}
	if (!events.length) return { error: "valid-calendar-object-resource" };
	if (events.length > MAX_VEVENTS) return { error: "max-instances" };
	const baseId = context.id ?? "evt_parsed";
	const parsed: ParsedSingle[] = [];
	for (const event of events) {
		const single = parseSingleVevent(event, context, baseId);
		if (!single) return { error: "valid-calendar-object-resource" };
		parsed.push(single);
	}
	const uids = new Set(parsed.map((single) => single.uid));
	if (uids.size !== 1) return { error: "valid-calendar-object-resource" };
	const [uid] = [...uids];
	const masterIndex = parsed.findIndex((single) => single.recurrenceId === null);
	let master: ParsedSingle;
	let overrides: ParsedSingle[];
	if (masterIndex >= 0) {
		master = parsed[masterIndex];
		overrides = parsed.filter((_, index) => index !== masterIndex);
	} else {
		master = { ...parsed[0], row: { ...parsed[0].row, recurrenceId: null }, recurrenceId: null };
		overrides = parsed.slice(1);
	}
	const excluded = new Set<number>(master.exdates);
	const davOverrides: CalendarEventRow[] = [];
	for (let index = 0; index < overrides.length; index++) {
		const single = overrides[index];
		if (single.recurrenceId === null) continue;
		excluded.add(single.recurrenceId);
		if (single.row.eventStatus === "cancelled" || single.row.responseStatus === "cancelled") continue;
		const overrideRow: CalendarEventRow = {
			...single.row,
			id: `${baseId}_ov${index}`,
			recurrenceId: new Date(single.recurrenceId),
			uid: null,
			davObjectId: baseId,
			repeat: "none",
			rrule: null,
			repeatDays: "[]",
			repeatAnchorDay: null,
			repeatUntil: null,
			repeatInterval: 1,
			repeatWeekday: null,
			repeatWeek: null,
			excludedOccurrences: "[]",
		};
		davOverrides.push(overrideRow);
	}
	master.row = { ...master.row, excludedOccurrences: JSON.stringify([...excluded]) };
	const masterDurationMs = Math.max(0, master.row.endsAt.getTime() - master.row.startsAt.getTime());
	const occurrenceOverrides: CalendarEventOverrideRow[] = master.rdates.map((rdate, index) => ({
		id: `${baseId}_r${index}`,
		eventId: baseId,
		occurrenceMs: rdate.startMs,
		startsAt: new Date(rdate.startMs),
		endsAt: new Date(rdate.endMs ?? rdate.startMs + masterDurationMs),
		title: null,
		description: null,
		location: null,
		createdAt: master.row.updatedAt,
		updatedAt: master.row.updatedAt,
	}));
	const methodProp = firstRawProp(doc.root, "METHOD");
	return {
		uid,
		master: master.row,
		davOverrides,
		occurrenceOverrides,
		occurrenceResponses: [],
		body,
		...(methodProp ? { method: methodProp.value.trim().toLowerCase() } : {}),
	};
}

/** Parses an iCalendar file into JSCalendar Events (CalendarEvent/parse): one master with overrides plus standalone instances. */
export function parseIcalendarToJscalendarEvents(body: string, context: ParsedIcalendarOptions = {}): JscalendarEvent[] {
	const doc = parseRawCalendar(body);
	if (!doc || body.length > MAX_CALENDAR_EVENT_BYTES) return [];
	const events = rawChildren(doc.root, "VEVENT");
	if (!events.length || events.length > MAX_VEVENTS) return [];
	const groups = new Map<string, ParsedSingle[]>();
	let order = 0;
	for (const component of events) {
		const uid = firstPropValue(component, "UID");
		if (!uid) continue;
		const single = parseSingleVevent(component, context, `evt_${order}`);
		order++;
		if (!single) continue;
		const list = groups.get(uid) ?? [];
		list.push(single);
		groups.set(uid, list);
	}
	const out: JscalendarEvent[] = [];
	let groupIndex = 0;
	for (const [, singles] of groups) {
		const baseId = context.id ? `${context.id}_${groupIndex}` : `evt_${groupIndex}`;
		const masterIndex = singles.findIndex((single) => single.recurrenceId === null);
		if (masterIndex >= 0) {
			const master = singles[masterIndex];
			const excluded = new Set<number>(master.exdates);
			const davOverrides: CalendarEventRow[] = [];
			let overrideIndex = 0;
			for (let index = 0; index < singles.length; index++) {
				if (index === masterIndex) continue;
				const single = singles[index];
				if (single.recurrenceId === null) continue;
				excluded.add(single.recurrenceId);
				if (single.row.eventStatus === "cancelled" || single.row.responseStatus === "cancelled") continue;
				davOverrides.push({
					...single.row,
					id: `${baseId}_ov${overrideIndex++}`,
					recurrenceId: new Date(single.recurrenceId),
					uid: null,
					davObjectId: baseId,
					repeat: "none", rrule: null, repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null,
					excludedOccurrences: "[]",
				});
			}
			const masterDurationMs = Math.max(0, master.row.endsAt.getTime() - master.row.startsAt.getTime());
			const occurrenceOverrides: CalendarEventOverrideRow[] = master.rdates.map((rdate, index) => ({
				id: `${baseId}_r${index}`,
				eventId: baseId,
				occurrenceMs: rdate.startMs,
				startsAt: new Date(rdate.startMs),
				endsAt: new Date(rdate.endMs ?? rdate.startMs + masterDurationMs),
				title: null, description: null, location: null,
				createdAt: master.row.updatedAt, updatedAt: master.row.updatedAt,
			}));
			out.push(calendarEventToJscalendar({
				id: baseId,
				userId: context.userId,
				master: { ...master.row, id: baseId, excludedOccurrences: JSON.stringify([...excluded]), davObjectId: baseId },
				davOverrides,
				occurrenceOverrides,
				storedBody: body,
				accountTimeZone: context.accountTimeZone,
				ownAddresses: context.ownAddresses,
				parseOutput: true,
				includeICalendar: true,
			}));
		} else {
			for (let index = 0; index < singles.length; index++) {
				const single = singles[index];
				if (single.recurrenceId === null) continue;
				const row: CalendarEventRow = { ...single.row, id: `${baseId}_s${index}`, uid: single.uid, davObjectId: null };
				out.push(calendarEventToJscalendar({
					id: row.id,
					userId: context.userId,
					master: row,
					storedBody: body,
					accountTimeZone: context.accountTimeZone,
					ownAddresses: context.ownAddresses,
					parseOutput: true,
					includeICalendar: true,
				}));
			}
		}
		groupIndex++;
	}
	return out;
}

export const parseIcalendarToJscalendar = parseIcalendarToJscalendarEvents;

type EventTimes = {
	allDay: boolean;
	startLocal: string;
	endLocal: string;
	startsAt: Date;
	endsAt: Date;
	timeZoneRow: string | null;
	effectiveZone: string;
	durationParts: { negative: boolean; days: number; ms: number };
};

function wallAdd(startFields: Date, parts: { negative: boolean; days: number; ms: number }): Date {
	const sign = parts.negative ? -1 : 1;
	return new Date(startFields.getTime() + (parts.days * DAY_MS + parts.ms) * sign);
}

function timesFromEvent(event: JscalendarEvent, accountZone: string): EventTimes {
	const allDay = Boolean(event.showWithoutTime);
	const rawStart = typeof event.start === "string" ? event.start : "";
	const parsedStart = parseLocalDateTime(rawStart);
	const startFields = parsedStart ?? new Date(0);
	const rawDuration = typeof event.duration === "string" ? parseDurationParts(event.duration) : null;
	const parts = rawDuration && !rawDuration.negative ? rawDuration : { negative: false, days: allDay && !rawDuration ? 1 : 0, ms: 0 };
	const startLocal = allDay ? `${localDateFields(startFields)}T00:00:00` : `${localDateFields(startFields)}T${timeFields(startFields)}`;
	if (allDay) {
		const startMidnight = new Date(Date.UTC(startFields.getUTCFullYear(), startFields.getUTCMonth(), startFields.getUTCDate()));
		const days = Math.max(1, parts.days);
		const startsAt = dateFromZonedFields(startMidnight, normalizeTimeZone(accountZone));
		const endMidnight = new Date(startMidnight.getTime() + days * DAY_MS);
		const endsAt = dateFromZonedFields(endMidnight, normalizeTimeZone(accountZone));
		return { allDay: true, startLocal, endLocal: `${localDateFields(endMidnight)}T00:00:00`, startsAt, endsAt, timeZoneRow: null, effectiveZone: accountZone, durationParts: { negative: false, days, ms: 0 } };
	}
	const zoneValue = typeof event.timeZone === "string" ? event.timeZone : null;
	if (!zoneValue) {
		const startsAt = dateFromZonedFields(startFields, normalizeTimeZone(accountZone));
		const endFields = wallAdd(startFields, parts);
		const endsAt = dateFromZonedFields(endFields, normalizeTimeZone(accountZone));
		return { allDay: false, startLocal, endLocal: `${localDateFields(endFields)}T${timeFields(endFields)}`, startsAt, endsAt, timeZoneRow: null, effectiveZone: accountZone, durationParts: parts };
	}
	if (isUtcZoneName(zoneValue)) {
		const startsAt = new Date(startFields.getTime());
		const endFields = wallAdd(startFields, parts);
		const endsAt = new Date(endFields.getTime());
		return { allDay: false, startLocal, endLocal: `${localDateFields(endFields)}T${timeFields(endFields)}`, startsAt, endsAt, timeZoneRow: "Etc/UTC", effectiveZone: "UTC", durationParts: parts };
	}
	const zone = validZone(zoneValue) ?? normalizeTimeZone(zoneValue);
	const startsAt = dateFromZonedFields(startFields, zone);
	const endsAt = addDurationToInstant(startsAt, parts, zone, false);
	const endLocal = localDateTimeString(endsAt, zone);
	return { allDay: false, startLocal, endLocal, startsAt, endsAt, timeZoneRow: zone, effectiveZone: zone, durationParts: parts };
}

function localDateFields(fields: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${String(fields.getUTCFullYear()).padStart(4, "0")}-${pad(fields.getUTCMonth() + 1)}-${pad(fields.getUTCDate())}`;
}

function timeFields(fields: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${pad(fields.getUTCHours())}:${pad(fields.getUTCMinutes())}:${pad(fields.getUTCSeconds())}`;
}

function locationsName(locations: unknown, mainLocationId?: unknown): string | null {
	if (locations === null) return "";
	if (!isPlainObject(locations)) return null;
	const ids = Object.keys(locations);
	if (!ids.length) return "";
	const id = typeof mainLocationId === "string" && hasOwn(locations, mainLocationId) ? mainLocationId : ids[0];
	const location = locations[id];
	if (!isPlainObject(location)) return "";
	return typeof location.name === "string" ? location.name : "";
}

function mergeParticipantPatch(master: Record<string, JscalendarParticipant>, patch: unknown): Record<string, JscalendarParticipant> {
	const result: Record<string, JscalendarParticipant> = cloneJson(master);
	if (!isPlainObject(patch)) return result;
	for (const [id, partial] of Object.entries(patch)) {
		if (!DANGEROUS_KEYS.has(id)) {
			if (partial === null) delete result[id];
			else if (isPlainObject(partial)) result[id] = { ...(result[id] ?? {}), ...cloneJson(partial) } as JscalendarParticipant;
		}
	}
	return result;
}

function firstAlertReminderMinutes(alerts: unknown): number | null {
	if (!isPlainObject(alerts)) return null;
	for (const alert of Object.values(alerts)) {
		if (!isPlainObject(alert)) continue;
		if (typeof alert.action === "string" && alert.action.toLowerCase() !== "display") continue;
		const trigger = alert.trigger;
		if (!isPlainObject(trigger) || trigger["@type"] !== "OffsetTrigger" || typeof trigger.offset !== "string") continue;
		if (trigger.relativeTo === "end") continue;
		const minutes = offsetMinutesOf(trigger.offset);
		if (minutes !== null) return minutes;
	}
	return null;
}

function repeatRowFields(event: JscalendarEvent, times: EventTimes): Partial<CalendarEventRow> {
	if (!event.recurrenceRule) {
		return { repeat: "none", repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null, rrule: null };
	}
	const ruleText = jscalendarToRrule(event.recurrenceRule, { eventZone: times.timeZoneRow === "Etc/UTC" ? "UTC" : times.timeZoneRow, allDay: times.allDay });
	if (!ruleText) {
		return { repeat: "none", repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null, rrule: null };
	}
	const zoneForRule = times.timeZoneRow && !isUtcZoneName(times.timeZoneRow) ? times.timeZoneRow : "UTC";
	const legacy = legacyRepeatFor(ruleText, times.startsAt, zoneForRule);
	if (legacy) {
		return {
			repeat: legacy.repeat as CalendarEventRow["repeat"],
			repeatDays: JSON.stringify(legacy.repeatDays),
			repeatAnchorDay: legacy.repeatAnchorDay,
			repeatUntil: legacy.repeatUntil ? new Date(Math.ceil(legacy.repeatUntil.getTime() / 1000) * 1000) : null,
			repeatInterval: legacy.repeatInterval ?? 1,
			repeatWeekday: legacy.repeatWeekday ?? null,
			repeatWeek: legacy.repeatWeek ?? null,
			rrule: null,
		};
	}
	return { repeat: "custom", repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null, rrule: ruleText };
}

function setNested(target: Record<string, unknown>, segments: string[], value: unknown): boolean {
	let current: Record<string, unknown> = target;
	for (let index = 0; index < segments.length - 1; index++) {
		const segment = segments[index];
		if (DANGEROUS_KEYS.has(segment)) return false;
		const next = current[segment];
		if (next === null || next === undefined) {
			const child: Record<string, unknown> = {};
			current[segment] = child;
			current = child;
		} else if (isPlainObject(next)) current = next;
		else if (Array.isArray(next)) return false;
		else return false;
	}
	const last = segments[segments.length - 1];
	if (DANGEROUS_KEYS.has(last)) return false;
	if (value === null) delete current[last];
	else current[last] = value;
	return true;
}

/** Expands slash-separated keys of an override patch object into nested plain objects. */
function normalizeOverrideObject(patch: unknown): Record<string, unknown> {
	if (!isPlainObject(patch)) return {};
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(patch)) {
		if (DANGEROUS_KEYS.has(key)) continue;
		if (key.includes("/") || key.startsWith("/")) {
			const segments = pointerSegments(key);
			if (!segments) continue;
			setNested(result, segments, value);
		} else result[key] = cloneJson(value);
	}
	return result;
}

type SyncResult = {
	excludedOccurrences: string;
	davOverrides: CalendarEventRow[];
	occurrenceOverrides: CalendarEventOverrideRow[];
	occurrenceResponses: CalendarOccurrenceResponseRow[];
};

function syncOverridesFromEvent(event: JscalendarEvent, input: CalendarEventInput, times: EventTimes): SyncResult {
	const master = input.master;
	const effectiveZone = times.effectiveZone;
	const masterIsDav = master.davObjectId === master.id;
	const masterTitle = event.title ?? "";
	const masterDescription = event.description ?? "";
	const masterLocation = locationsName(event.locations, event.mainLocationId) ?? "";
	const masterStatus = event.status ?? "confirmed";
	const masterParticipants = isPlainObject(event.participants) ? cloneJson(event.participants) as Record<string, JscalendarParticipant> : {};
	const masterAlerts = isPlainObject(event.alerts) ? cloneJson(event.alerts) : {};
	const organizerAddress = typeof event.organizerCalendarAddress === "string" ? stripMailto(event.organizerCalendarAddress) : master.organizer ?? null;
	const existingDav = new Map<number, CalendarEventRow>();
	for (const row of input.davOverrides ?? []) {
		const at = toDate(row.recurrenceId);
		if (at) existingDav.set(at.getTime(), row);
	}
	const existingOcc = new Map<number, CalendarEventOverrideRow>();
	for (const row of input.occurrenceOverrides ?? []) existingOcc.set(Number(row.occurrenceMs), row);
	const existingResponses = new Map<string, CalendarOccurrenceResponseRow>();
	for (const row of input.occurrenceResponses ?? []) existingResponses.set(`${Number(row.occurrenceMs)}:${lowerAddress(row.guest)}`, row);

	const excluded = new Set<number>();
	const davOut = new Map<number, CalendarEventRow>();
	const occOut = new Map<number, CalendarEventOverrideRow>();
	const responseOut = new Map<string, CalendarOccurrenceResponseRow>();
	const overrides = isPlainObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {};

	for (const [key, rawPatch] of Object.entries(overrides)) {
		const instant = localDateTimeToInstant(key, effectiveZone);
		if (!instant) continue;
		const ms = instant.getTime();
		const patch = normalizeOverrideObject(rawPatch);
		if (patch.excluded === true) {
			excluded.add(ms);
			continue;
		}
		const startsAtMs = typeof patch.start === "string" ? localDateTimeToInstant(patch.start, effectiveZone)?.getTime() ?? ms : ms;
		const patchDuration = typeof patch.duration === "string" ? parseDurationParts(patch.duration) : null;
		const durationParts = patchDuration && !patchDuration.negative ? patchDuration : times.durationParts;
		const startsAt = new Date(startsAtMs);
		const endsAt = addDurationToInstant(startsAt, durationParts, effectiveZone, times.allDay);
		const hasParticipants = isPlainObject(patch.participants) && Object.keys(patch.participants).length > 0;
		const hasStatus = typeof patch.status === "string";
		const hasAlerts = hasOwn(patch, "alerts");
		const needsDav = existingDav.has(ms) || masterIsDav || hasStatus || hasParticipants || hasAlerts;
		const isRdateLike = !hasOwn(patch, "start") && !hasOwn(patch, "title") && !hasOwn(patch, "description") && !hasOwn(patch, "locations") && !hasStatus && !hasParticipants && !hasAlerts;
		if (!isRdateLike) excluded.add(ms);

		const title = typeof patch.title === "string" ? patch.title : masterTitle;
		const description = typeof patch.description === "string" ? patch.description : masterDescription;
		const location = hasOwn(patch, "locations") ? locationsName(patch.locations, patch.mainLocationId ?? event.mainLocationId) ?? "" : masterLocation;
		const participants = hasParticipants ? mergeParticipantPatch(masterParticipants, patch.participants) : cloneJson(masterParticipants);
		const legacy = legacyFromParticipants(participants, organizerAddress);
		const overrideStatus = hasStatus ? String(patch.status) : masterStatus;
		const overrideAlerts = hasAlerts ? (isPlainObject(patch.alerts) ? patch.alerts : {}) : masterAlerts;
		const alertsJson = Object.keys(overrideAlerts).length ? JSON.stringify(overrideAlerts) : null;
		const reminderMinutes = firstAlertReminderMinutes(overrideAlerts);

		if (needsDav) {
			const existing = existingDav.get(ms);
			const row: CalendarEventRow = {
				...(existing ?? {
					id: `${master.id}_ov_${ms}`,
					userId: master.userId,
					mailboxId: master.mailboxId ?? null,
					title: masterTitle,
					description: masterDescription,
					location: masterLocation,
					attendees: legacy.attendees,
					color: master.color ?? "blue",
					repeat: "none",
					repeatDays: "[]",
					repeatAnchorDay: null,
					repeatUntil: null,
					repeatInterval: 1,
					repeatWeekday: null,
					repeatWeek: null,
					excludedOccurrences: "[]",
					timeZone: times.timeZoneRow,
					startsAt,
					endsAt,
					reminderMinutes,
					lastRemindedStart: null,
					responseStatus: overrideStatus === "cancelled" ? "cancelled" : overrideStatus === "tentative" ? "tentative" : null,
					inviteMessageId: master.inviteMessageId ?? null,
					inviteSender: master.inviteSender ?? null,
					inviteSequence: master.inviteSequence ?? null,
					eventSequence: 0,
					attendeeResponses: legacy.attendeeResponses,
					rrule: null,
					recurrenceId: new Date(ms),
					davObjectId: master.davObjectId ?? master.id,
					allDay: times.allDay,
					createdAt: master.createdAt,
					updatedAt: master.updatedAt,
					uid: null,
					organizer: master.organizer ?? null,
					privacy: master.privacy ?? null,
					eventStatus: overrideStatus,
					participants: Object.keys(participants).length ? JSON.stringify(participants) : null,
					alerts: alertsJson,
					freeBusyStatus: master.freeBusyStatus ?? null,
					inviteDtstamp: master.inviteDtstamp ?? null,
					isDraft: false,
					useDefaultAlerts: false,
					extra: master.extra ?? null,
				}),
				id: existing?.id ?? `${master.id}_ov_${ms}`,
				title,
				description,
				location,
				attendees: legacy.attendees,
				attendeeResponses: legacy.attendeeResponses,
				timeZone: times.timeZoneRow,
				startsAt,
				endsAt,
				allDay: times.allDay,
				reminderMinutes,
				eventStatus: overrideStatus,
				responseStatus: overrideStatus === "cancelled" ? "cancelled" : overrideStatus === "tentative" ? "tentative" : (existing?.responseStatus ?? null),
				participants: Object.keys(participants).length ? JSON.stringify(participants) : null,
				alerts: alertsJson,
				recurrenceId: new Date(ms),
				davObjectId: master.davObjectId ?? master.id,
				uid: null,
				updatedAt: existing?.updatedAt ?? master.updatedAt,
			};
			davOut.set(ms, row);
		}
		const hasVisual = hasOwn(patch, "start") || hasOwn(patch, "duration") || hasOwn(patch, "title") || hasOwn(patch, "description") || hasOwn(patch, "locations") || isRdateLike;
		if (!masterIsDav && (hasVisual || !needsDav)) {
			const existing = existingOcc.get(ms);
			const row: CalendarEventOverrideRow = {
				id: existing?.id ?? `${master.id}_occ_${ms}`,
				eventId: master.id,
				occurrenceMs: ms,
				startsAt,
				endsAt,
				title: typeof patch.title === "string" ? patch.title : null,
				description: typeof patch.description === "string" ? patch.description : null,
				location: hasOwn(patch, "locations") ? locationsName(patch.locations, patch.mainLocationId ?? event.mainLocationId) ?? "" : null,
				createdAt: existing?.createdAt ?? master.createdAt,
				updatedAt: existing?.updatedAt ?? master.updatedAt,
			};
			occOut.set(ms, row);
		}
		if (hasParticipants) {
			for (const [participantId, partial] of Object.entries(patch.participants as Record<string, unknown>)) {
				if (!isPlainObject(partial) || typeof partial.participationStatus !== "string") continue;
				const participant = masterParticipants[participantId];
				if (!participant) continue;
				const email = participant.email ? lowerAddress(participant.email) : participant.calendarAddress ? lowerAddress(participant.calendarAddress) : "";
				if (!email) continue;
				const status = normalizePartstat(partial.participationStatus);
				if (!status) continue;
				const responseKey = `${ms}:${email}`;
				const previous = existingResponses.get(responseKey);
				responseOut.set(responseKey, {
					id: previous?.id ?? `${master.id}_resp_${ms}_${email}`,
					eventId: master.id,
					occurrenceMs: ms,
					guest: email,
					status,
					updatedAt: previous?.updatedAt ?? master.updatedAt,
				});
			}
		}
	}
	return {
		excludedOccurrences: JSON.stringify([...excluded].sort((a, b) => a - b)),
		davOverrides: [...davOut.values()],
		occurrenceOverrides: [...occOut.values()],
		occurrenceResponses: [...responseOut.values()],
	};
}

function normalizePartstat(value: string): "needs-action" | "accepted" | "declined" | "tentative" | "delegated" | null {
	const mapped = PARTSTAT_FROM_ICS[value.toUpperCase()] ?? value.toLowerCase();
	return ["needs-action", "accepted", "declined", "tentative", "delegated"].includes(mapped) ? mapped as "needs-action" | "accepted" | "declined" | "tentative" | "delegated" : null;
}

const BODY_PROPS = new Set([
	"title", "description", "start", "duration", "timeZone", "showWithoutTime", "utcStart", "utcEnd", "recurrenceRule", "recurrenceOverrides",
	"status", "privacy", "organizerCalendarAddress", "participants", "alerts", "useDefaultAlerts", "locations", "mainLocationId", "color",
	"keywords", "categories", "links", "freeBusyStatus", "priority", "updated", "created", "sequence", "uid",
]);

function compactLocal(local: string): string {
	return local.replace(/[-:]/g, "").replace("T", "T");
}

function makeDateProp(name: string, local: string, event: JscalendarEvent, allDay: boolean, eol: string): RawIcsProperty {
	if (allDay) return makeRawProp(name, { VALUE: "DATE" }, local.slice(0, 10).replace(/-/g, ""), eol);
	const compact = compactLocal(local);
	const zone = typeof event.timeZone === "string" ? event.timeZone : null;
	if (!zone) return makeRawProp(name, {}, compact, eol);
	if (isUtcZoneName(zone)) return makeRawProp(name, {}, `${compact}Z`, eol);
	return makeRawProp(name, { TZID: zone }, compact, eol);
}

function makeInstantProp(name: string, ms: number, event: JscalendarEvent, times: EventTimes, eol: string, accountZone: string): RawIcsProperty {
	if (times.allDay) {
		const local = localDateString(new Date(ms), times.effectiveZone || accountZone);
		return makeRawProp(name, { VALUE: "DATE" }, local.replace(/-/g, ""), eol);
	}
	const zone = typeof event.timeZone === "string" ? event.timeZone : null;
	if (!zone) return makeRawProp(name, {}, compactLocal(localDateTimeString(new Date(ms), times.effectiveZone || accountZone)), eol);
	if (isUtcZoneName(zone)) return makeRawProp(name, {}, `${compactLocal(localDateTimeString(new Date(ms), "UTC"))}Z`, eol);
	return makeRawProp(name, { TZID: zone }, compactLocal(localDateTimeString(new Date(ms), zone)), eol);
}

function writeDateLines(comp: RawIcsComponent, event: JscalendarEvent, times: EventTimes, eol: string): void {
	const start = makeDateProp("DTSTART", times.startLocal, event, times.allDay, eol);
	const end = makeDateProp("DTEND", times.endLocal, event, times.allDay, eol);
	replaceRawProps(comp, ["DTSTART", "DTEND", "DURATION"], [start, end]);
}

function componentFromVtimezoneLines(zone: string, year: number, eol: string): RawIcsComponent | null {
	const lines = buildVtimezone(zone, year);
	const wrapped = `${["BEGIN:VCALENDAR", ...lines, "END:VCALENDAR"].join(eol)}${eol}`;
	const doc = parseRawCalendar(wrapped);
	if (!doc) return null;
	return rawChildren(doc.root, "VTIMEZONE")[0] ?? null;
}

function ensureVtimezone(doc: RawIcsDocument, event: JscalendarEvent, year: number): void {
	const zone = typeof event.timeZone === "string" && !isUtcZoneName(event.timeZone) ? validZone(event.timeZone) : null;
	if (!zone) return;
	const existing = rawChildren(doc.root, "VTIMEZONE");
	if (existing.some((component) => firstPropValue(component, "TZID") === zone)) return;
	const component = componentFromVtimezoneLines(zone, year, doc.eol || "\r\n");
	if (!component) return;
	let insertAt = -1;
	for (let index = doc.root.items.length - 1; index >= 0; index--) {
		const item = doc.root.items[index];
		if (isRawComponent(item) && item.name === "VTIMEZONE") {
			insertAt = index + 1;
			break;
		}
	}
	if (insertAt < 0) {
		const firstEvent = doc.root.items.findIndex((item) => isRawComponent(item) && item.name === "VEVENT");
		insertAt = firstEvent < 0 ? doc.root.items.length : firstEvent;
	}
	doc.root.items.splice(insertAt, 0, component);
}

function replaceAlarmChildren(comp: RawIcsComponent, alarms: RawIcsComponent[]): void {
	let insertAt = -1;
	for (let index = 0; index < comp.items.length; ) {
		const item = comp.items[index];
		if (isRawComponent(item) && item.name === "VALARM") {
			if (insertAt < 0) insertAt = index;
			comp.items.splice(index, 1);
			if (insertAt > index) insertAt--;
		} else index++;
	}
	if (insertAt < 0) insertAt = comp.items.length;
	comp.items.splice(insertAt, 0, ...alarms);
}

function appendEventComponent(doc: RawIcsDocument, component: RawIcsComponent): void {
	let insertAt = doc.root.items.length;
	for (let index = doc.root.items.length - 1; index >= 0; index--) {
		const item = doc.root.items[index];
		if (isRawComponent(item) && item.name === "VEVENT") {
			insertAt = index + 1;
			break;
		}
	}
	doc.root.items.splice(insertAt, 0, component);
}

function updateMasterComponent(comp: RawIcsComponent, doc: RawIcsDocument, event: JscalendarEvent, times: EventTimes, props: Set<string>, eol: string, options: JscalendarWriteOptions): void {
	const setProp = (name: string, property: RawIcsProperty | null) => replaceRawProps(comp, [name], property ? [property] : []);
	if (props.has("uid") && typeof event.uid === "string" && event.uid) setProp("UID", makeRawProp("UID", {}, event.uid, eol));
	if (props.has("title")) {
		const title = event.title ?? "";
		setProp("SUMMARY", title ? makeRawProp("SUMMARY", {}, escapeIcsText(title), eol) : null);
	}
	if (props.has("description")) {
		const description = event.description ?? "";
		setProp("DESCRIPTION", description ? makeRawProp("DESCRIPTION", {}, escapeIcsText(description), eol) : null);
	}
	const dateChanged = props.has("start") || props.has("duration") || props.has("timeZone") || props.has("showWithoutTime");
	if (dateChanged) writeDateLines(comp, event, times, eol);
	if (props.has("recurrenceRule")) {
		const rule = event.recurrenceRule ? jscalendarToRrule(event.recurrenceRule, { eventZone: event.timeZone && !isUtcZoneName(event.timeZone) ? event.timeZone : event.timeZone ? "UTC" : null, allDay: times.allDay }) : null;
		setProp("RRULE", rule ? makeRawProp("RRULE", {}, rule, eol) : null);
	}
	if (props.has("status")) {
		const status = event.status ?? "confirmed";
		setProp("STATUS", status !== "confirmed" ? makeRawProp("STATUS", {}, STATUS_TO_ICS[status] ?? "CONFIRMED", eol) : null);
	}
	if (props.has("privacy")) {
		const privacy = event.privacy ?? "public";
		setProp("CLASS", privacy !== "public" ? makeRawProp("CLASS", {}, PRIVACY_TO_ICS[privacy] ?? "PUBLIC", eol) : null);
	}
	if (props.has("organizerCalendarAddress")) {
		setProp("ORGANIZER", organizerProp(event, eol));
	}
	if (props.has("participants")) {
		const participants = isPlainObject(event.participants) ? event.participants : {};
		replaceRawProps(comp, ["ATTENDEE"], participantToAttendeeProps(participants, eol));
	}
	if (props.has("alerts") || props.has("useDefaultAlerts")) {
		const alerts = isPlainObject(event.alerts) ? event.alerts : {};
		const alarms = Object.values(alerts).filter(isPlainObject).map((alert) => alertToValarm(alert as JscalendarAlert, event.title ?? "", eol));
		replaceAlarmChildren(comp, alarms);
	}
	if (props.has("locations") || props.has("mainLocationId")) {
		const location = locationsName(event.locations, event.mainLocationId) ?? "";
		setProp("LOCATION", location ? makeRawProp("LOCATION", {}, escapeIcsText(location), eol) : null);
	}
	if (props.has("color")) {
		setProp("COLOR", event.color ? makeRawProp("COLOR", {}, event.color, eol) : null);
	}
	if (props.has("keywords")) {
		const keys = isPlainObject(event.keywords) ? Object.keys(event.keywords).filter((key) => event.keywords![key] === true) : [];
		setProp("CATEGORIES", keys.length ? makeRawProp("CATEGORIES", {}, keys.map(escapeIcsText).join(","), eol) : null);
	}
	if (props.has("categories")) {
		const values = Array.isArray(event.categories) ? event.categories.filter((item): item is string => typeof item === "string") : isPlainObject(event.categories) ? Object.keys(event.categories).filter((key) => (event.categories as Record<string, boolean>)[key] === true) : [];
		setProp("CONCEPT", values.length ? makeRawProp("CONCEPT", {}, values.map(escapeIcsText).join(","), eol) : null);
	}
	if (props.has("links")) {
		const links = isPlainObject(event.links) ? event.links : {};
		const linkProps = Object.entries(links).filter(([, link]) => isPlainObject(link) && typeof link.href === "string").map(([id, link]) => linkToProps(id, link as JscalendarLink, eol));
		replaceRawProps(comp, ["ATTACH", "URL", "LINK", "IMAGE"], linkProps);
	}
	if (props.has("freeBusyStatus")) {
		const value = event.freeBusyStatus;
		setProp("TRANSP", value === "free" ? makeRawProp("TRANSP", {}, "TRANSPARENT", eol) : value === "busy" ? makeRawProp("TRANSP", {}, "OPAQUE", eol) : null);
	}
	if (props.has("priority")) {
		setProp("PRIORITY", typeof event.priority === "number" ? makeRawProp("PRIORITY", {}, String(event.priority), eol) : null);
	}
	if (props.has("updated")) {
		const updated = typeof event.updated === "string" ? parseUtcDateTime(event.updated) : null;
		if (updated) {
			setProp("LAST-MODIFIED", makeRawProp("LAST-MODIFIED", {}, formatIcsUtc(updated), eol));
			setProp("DTSTAMP", makeRawProp("DTSTAMP", {}, formatIcsUtc(updated), eol));
		}
	}
	if (props.has("created")) {
		const created = typeof event.created === "string" ? parseUtcDateTime(event.created) : null;
		if (created) setProp("CREATED", makeRawProp("CREATED", {}, formatIcsUtc(created), eol));
	}
	if (props.has("sequence") && typeof event.sequence === "number") {
		setProp("SEQUENCE", makeRawProp("SEQUENCE", {}, String(Math.max(0, Math.floor(event.sequence))), eol));
	}
	if (props.has("organizerCalendarAddress") && typeof event.organizerCalendarAddress === "string" && event.organizerCalendarAddress) {
		// The organizer stays on the same line as an existing ORGANIZER with its parameters; keep it simple and replace.
	}
	void doc;
	void options;
}

function buildEventComponent(event: JscalendarEvent, times: EventTimes, eol: string, isMaster: boolean): RawIcsComponent {
	const items: (RawIcsProperty | RawIcsComponent)[] = [];
	const uid = event.uid ?? "";
	if (uid) items.push(makeRawProp("UID", {}, uid, eol));
	if (isMaster) {
		if (event.updated) {
			const updated = parseUtcDateTime(event.updated);
			if (updated) {
				items.push(makeRawProp("DTSTAMP", {}, formatIcsUtc(updated), eol));
				items.push(makeRawProp("LAST-MODIFIED", {}, formatIcsUtc(updated), eol));
			}
		}
		if (event.created) {
			const created = parseUtcDateTime(event.created);
			if (created) items.push(makeRawProp("CREATED", {}, formatIcsUtc(created), eol));
		}
		items.push(makeRawProp("SEQUENCE", {}, String(Math.max(0, Math.floor(event.sequence ?? 0))), eol));
	}
	items.push(makeDateProp("DTSTART", times.startLocal, event, times.allDay, eol));
	items.push(makeDateProp("DTEND", times.endLocal, event, times.allDay, eol));
	if (isMaster && event.recurrenceRule) {
		const rule = jscalendarToRrule(event.recurrenceRule, { eventZone: event.timeZone && !isUtcZoneName(event.timeZone) ? event.timeZone : event.timeZone ? "UTC" : null, allDay: times.allDay });
		if (rule) items.push(makeRawProp("RRULE", {}, rule, eol));
	}
	if (event.title) items.push(makeRawProp("SUMMARY", {}, escapeIcsText(event.title), eol));
	if (event.description) items.push(makeRawProp("DESCRIPTION", {}, escapeIcsText(event.description), eol));
	const location = locationsName(event.locations, event.mainLocationId);
	if (location) items.push(makeRawProp("LOCATION", {}, escapeIcsText(location), eol));
	if (event.status && event.status !== "confirmed") items.push(makeRawProp("STATUS", {}, STATUS_TO_ICS[event.status] ?? "CONFIRMED", eol));
	if (event.privacy && event.privacy !== "public") items.push(makeRawProp("CLASS", {}, PRIVACY_TO_ICS[event.privacy] ?? "PUBLIC", eol));
	const organizer = organizerProp(event, eol);
	if (organizer) items.push(organizer);
	const participants = isPlainObject(event.participants) ? event.participants : {};
	items.push(...participantToAttendeeProps(participants, eol));
	if (event.color) items.push(makeRawProp("COLOR", {}, event.color, eol));
	if (event.freeBusyStatus) items.push(makeRawProp("TRANSP", {}, event.freeBusyStatus === "free" ? "TRANSPARENT" : "OPAQUE", eol));
	if (typeof event.priority === "number") items.push(makeRawProp("PRIORITY", {}, String(event.priority), eol));
	if (isPlainObject(event.keywords)) {
		const keys = Object.keys(event.keywords).filter((key) => event.keywords![key] === true);
		if (keys.length) items.push(makeRawProp("CATEGORIES", {}, keys.map(escapeIcsText).join(","), eol));
	}
	if (Array.isArray(event.categories)) {
		const values = event.categories.filter((item): item is string => typeof item === "string");
		if (values.length) items.push(makeRawProp("CONCEPT", {}, values.map(escapeIcsText).join(","), eol));
	} else if (isPlainObject(event.categories)) {
		const values = Object.keys(event.categories).filter((key) => (event.categories as Record<string, boolean>)[key] === true);
		if (values.length) items.push(makeRawProp("CONCEPT", {}, values.map(escapeIcsText).join(","), eol));
	}
	if (isPlainObject(event.links)) {
		for (const [id, link] of Object.entries(event.links)) {
			if (isPlainObject(link) && typeof link.href === "string") items.push(linkToProps(id, link as JscalendarLink, eol));
		}
	}
	const alerts = isPlainObject(event.alerts) ? event.alerts : {};
	for (const alert of Object.values(alerts)) if (isPlainObject(alert)) items.push(alertToValarm(alert as JscalendarAlert, event.title ?? "", eol));
	return makeRawComponent("VEVENT", items, eol);
}

function updateOverridesInBody(doc: RawIcsDocument, masterComp: RawIcsComponent, event: JscalendarEvent, times: EventTimes, eol: string, options: JscalendarWriteOptions, accountZone: string): void {
	const overrides = isPlainObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {};
	const existingComponents = new Map<number, RawIcsComponent>();
	for (const component of rawChildren(doc.root, "VEVENT")) {
		if (component === masterComp) continue;
		const prop = firstRawProp(component, "RECURRENCE-ID");
		if (!prop) continue;
		const parsed = parseIcsDate(prop, accountZone);
		if (parsed) existingComponents.set(parsed.date.getTime(), component);
	}
	const usedExisting = new Set<RawIcsComponent>();
	const exclusions: number[] = [];
	const rdates: { ms: number; duration?: string }[] = [];
	const requested = new Map<number, { key: string; patch: Record<string, unknown> }>();
	for (const [key, rawPatch] of Object.entries(overrides)) {
		const instant = localDateTimeToInstant(key, times.effectiveZone);
		if (!instant) continue;
		const ms = instant.getTime();
		const patch = normalizeOverrideObject(rawPatch);
		if (patch.excluded === true) {
			exclusions.push(ms);
			continue;
		}
		requested.set(ms, { key, patch });
	}
	// Decide which entries are RDATE-only (no occurrence replacement) and which need a RECURRENCE-ID VEVENT.
	const overrideEntries = new Map<number, { key: string; patch: Record<string, unknown> }>();
	for (const [ms, entry] of requested) {
		const patch = entry.patch;
		const hasFields = hasOwn(patch, "start") || hasOwn(patch, "title") || hasOwn(patch, "description") || hasOwn(patch, "locations") || hasOwn(patch, "status") || hasOwn(patch, "participants") || hasOwn(patch, "alerts");
		if (!hasFields && !existingComponents.has(ms)) {
			rdates.push({ ms, duration: typeof patch.duration === "string" ? patch.duration : undefined });
		} else overrideEntries.set(ms, entry);
	}
	const exProps = exclusions.sort((a, b) => a - b).map((ms) => makeInstantProp("EXDATE", ms, event, times, eol, accountZone));
	replaceRawProps(masterComp, ["EXDATE"], exProps);
	const rdateProps: RawIcsProperty[] = [];
	for (const rdate of rdates.sort((a, b) => a.ms - b.ms)) {
		if (rdate.duration && !times.allDay) {
			const startProp = makeInstantProp("RDATE", rdate.ms, event, times, eol, accountZone);
			const startValue = startProp.value;
			const durationText = rdate.duration.toUpperCase();
			rdateProps.push(makeRawProp("RDATE", { ...startProp.params, VALUE: "PERIOD" }, `${startValue}/${durationText}`, eol));
		} else rdateProps.push(makeInstantProp("RDATE", rdate.ms, event, times, eol, accountZone));
	}
	replaceRawProps(masterComp, ["RDATE"], rdateProps);

	const masterParticipants = isPlainObject(event.participants) ? event.participants : {};
	const masterLocation = locationsName(event.locations, event.mainLocationId) ?? "";
	const organizerLine = firstRawProp(masterComp, "ORGANIZER");
	for (const [ms, entry] of overrideEntries) {
		const patch = entry.patch;
		let component = existingComponents.get(ms);
		const isNew = !component;
		if (component) usedExisting.add(component);
		else component = makeRawComponent("VEVENT", [], eol);
		const target = component;
		if (!firstRawProp(target, "UID")) {
			const uid = event.uid ?? firstPropValue(masterComp, "UID");
			if (uid) replaceRawProps(target, ["UID"], [makeRawProp("UID", {}, uid, eol)]);
		}
		if (!firstRawProp(target, "RECURRENCE-ID")) replaceRawProps(target, ["RECURRENCE-ID"], [makeInstantProp("RECURRENCE-ID", ms, event, times, eol, accountZone)]);
		if (isNew && organizerLine) replaceRawProps(target, ["ORGANIZER"], [makeRawProp("ORGANIZER", organizerLine.params, organizerLine.value, eol)]);
		const startPatch = typeof patch.start === "string" ? patch.start : null;
		const durationPatch = typeof patch.duration === "string" ? patch.duration : null;
		if (startPatch || durationPatch || isNew) {
			const startValue = startPatch ?? instantToLocalDateTime(new Date(ms), times.effectiveZone);
			const synthetic: JscalendarEvent = { ...event, start: startValue, duration: durationPatch ?? event.duration, recurrenceOverrides: undefined, recurrenceRule: undefined };
			const overrideTimes = timesFromEvent(synthetic, accountZone);
			writeDateLines(target, synthetic, overrideTimes, eol);
		}
		if (hasOwn(patch, "title") || isNew) {
			const title = typeof patch.title === "string" ? patch.title : isNew ? event.title ?? "" : null;
			if (title !== null) replaceRawProps(target, ["SUMMARY"], title ? [makeRawProp("SUMMARY", {}, escapeIcsText(title), eol)] : []);
		}
		if (hasOwn(patch, "description") || isNew) {
			const description = typeof patch.description === "string" ? patch.description : isNew ? event.description ?? "" : null;
			if (description !== null) replaceRawProps(target, ["DESCRIPTION"], description ? [makeRawProp("DESCRIPTION", {}, escapeIcsText(description), eol)] : []);
		}
		if (hasOwn(patch, "locations") || isNew) {
			const location = hasOwn(patch, "locations") ? locationsName(patch.locations, patch.mainLocationId ?? event.mainLocationId) ?? "" : isNew ? masterLocation : null;
			if (location !== null) replaceRawProps(target, ["LOCATION"], location ? [makeRawProp("LOCATION", {}, escapeIcsText(location), eol)] : []);
		}
		if (hasOwn(patch, "status") || isNew) {
			const status = typeof patch.status === "string" ? patch.status : isNew ? event.status ?? "confirmed" : null;
			if (status !== null) replaceRawProps(target, ["STATUS"], status !== "confirmed" ? [makeRawProp("STATUS", {}, STATUS_TO_ICS[status] ?? "CONFIRMED", eol)] : []);
		}
		if (isPlainObject(patch.participants) || isNew) {
			const participants = isPlainObject(patch.participants) ? mergeParticipantPatch(masterParticipants, patch.participants) : masterParticipants;
			replaceRawProps(target, ["ATTENDEE"], participantToAttendeeProps(participants, eol));
		}
		if (hasOwn(patch, "alerts") || isNew) {
			const alerts = isPlainObject(patch.alerts) ? patch.alerts : {};
			replaceAlarmChildren(target, Object.values(alerts).filter(isPlainObject).map((alert) => alertToValarm(alert as JscalendarAlert, typeof patch.title === "string" ? patch.title : event.title ?? "", eol)));
		}
		if (isNew) appendEventComponent(doc, target);
	}
	for (const [ms, component] of existingComponents) {
		if (usedExisting.has(component)) continue;
		if (requested.has(ms) && !overrideEntries.has(ms)) continue;
		if (overrideEntries.has(ms)) continue;
		const index = doc.root.items.indexOf(component);
		if (index >= 0) doc.root.items.splice(index, 1);
	}
	void options;
}

function renderCanonicalCalendar(event: JscalendarEvent, times: EventTimes, eol: string, options: JscalendarWriteOptions, accountZone: string): string {
	const master = buildEventComponent(event, times, eol, true);
	const doc: RawIcsDocument = {
		root: makeRawComponent("VCALENDAR", [
			makeRawProp("VERSION", {}, "2.0", eol),
			makeRawProp("PRODID", {}, "-//Mailflare//Calendar//EN", eol),
			makeRawProp("CALSCALE", {}, "GREGORIAN", eol),
		], eol),
		before: "",
		after: "",
		eol,
	};
	ensureVtimezone(doc, event, times.startsAt.getUTCFullYear());
	doc.root.items.push(master);
	updateOverridesInBody(doc, master, event, times, eol, options, accountZone);
	return serializeRawCalendar(doc);
}

function mergeBodyWithEvent(event: JscalendarEvent, baseBody: string | null, changed: Set<string>, times: EventTimes, options: JscalendarWriteOptions, accountZone: string): string {
	const BodyPropsChanged = [...changed].some((prop) => BODY_PROPS.has(prop));
	if (!baseBody) return renderCanonicalCalendar(event, times, "\r\n", options, accountZone);
	if (!BodyPropsChanged) return baseBody;
	const doc = parseRawCalendar(baseBody);
	if (!doc) return renderCanonicalCalendar(event, times, "\r\n", options, accountZone);
	const eol = doc.eol || "\r\n";
	const events = rawChildren(doc.root, "VEVENT");
	const masterComp = events.find((component) => !firstRawProp(component, "RECURRENCE-ID")) ?? events[0];
	if (!masterComp) {
		const created = buildEventComponent(event, times, eol, true);
		doc.root.items.push(created);
		updateMasterComponent(created, doc, event, times, changed, eol, options);
		if (changed.has("recurrenceOverrides")) updateOverridesInBody(doc, created, event, times, eol, options, accountZone);
		ensureVtimezone(doc, event, times.startsAt.getUTCFullYear());
		return serializeRawCalendar(doc);
	}
	updateMasterComponent(masterComp, doc, event, times, changed, eol, options);
	if (changed.has("recurrenceOverrides")) updateOverridesInBody(doc, masterComp, event, times, eol, options, accountZone);
	if (changed.has("start") || changed.has("duration") || changed.has("timeZone") || changed.has("showWithoutTime")) ensureVtimezone(doc, event, times.startsAt.getUTCFullYear());
	return serializeRawCalendar(doc);
}

const ROW_KEYS_BY_PROP: Record<string, (keyof CalendarEventRow)[]> = {
	title: ["title"],
	description: ["description"],
	start: ["startsAt", "endsAt", "timeZone", "allDay"],
	duration: ["endsAt", "allDay", "timeZone"],
	timeZone: ["timeZone", "startsAt", "endsAt", "allDay"],
	showWithoutTime: ["allDay", "startsAt", "endsAt", "timeZone"],
	recurrenceRule: ["repeat", "repeatDays", "repeatAnchorDay", "repeatUntil", "repeatInterval", "repeatWeekday", "repeatWeek", "rrule"],
	recurrenceOverrides: ["excludedOccurrences"],
	status: ["eventStatus", "responseStatus"],
	privacy: ["privacy"],
	organizerCalendarAddress: ["organizer"],
	participants: ["participants", "attendees", "attendeeResponses", "responseStatus"],
	alerts: ["alerts", "reminderMinutes"],
	useDefaultAlerts: ["useDefaultAlerts", "alerts", "reminderMinutes"],
	locations: ["location"],
	mainLocationId: ["location"],
	color: ["color"],
	keywords: ["extra"],
	categories: ["extra"],
	links: ["extra"],
	priority: ["extra"],
	locale: ["extra"],
	endTimeZone: ["extra"],
	freeBusyStatus: ["freeBusyStatus"],
	updated: ["updatedAt"],
	created: ["createdAt"],
	sequence: ["eventSequence", "inviteSequence"],
	uid: ["uid"],
	isDraft: ["isDraft"],
};

function computeExtra(event: JscalendarEvent, existingExtra: string | null | undefined): string | null {
	const parsed = safeJson<unknown>(existingExtra, null);
	const extra: Record<string, unknown> = isPlainObject(parsed) ? cloneJson(parsed) : {};
	const mapped: [string, string][] = [["keywords", "keywords"], ["categories", "categories"], ["links", "links"], ["priority", "priority"], ["locale", "locale"], ["endTimeZone", "endTimeZone"]];
	const mappedKeys = new Set(mapped.map(([key]) => key));
	for (const [extraKey, eventKey] of mapped) {
		if (hasOwn(event, eventKey) && event[eventKey] !== undefined && event[eventKey] !== null) extra[extraKey] = cloneJson(event[eventKey]);
		else delete extra[extraKey];
	}
	for (const key of Object.keys(extra)) {
		if (!mappedKeys.has(key) && !KNOWN_EVENT_PROPS.has(key) && !hasOwn(event, key)) delete extra[key];
	}
	for (const [key, value] of Object.entries(event)) {
		if (DANGEROUS_KEYS.has(key) || KNOWN_EVENT_PROPS.has(key)) continue;
		extra[key] = cloneJson(value);
	}
	return Object.keys(extra).length ? JSON.stringify(extra) : null;
}

function originOfEvent(event: JscalendarEvent, master: CalendarEventRow, options: JscalendarWriteOptions): boolean {
	if (typeof options.isOrigin === "boolean") return options.isOrigin;
	if (typeof event.isOrigin === "boolean") return event.isOrigin;
	const organizer = typeof event.organizerCalendarAddress === "string" ? lowerAddress(event.organizerCalendarAddress) : "";
	if (!organizer) return true;
	if (Array.isArray(options.ownAddresses)) return options.ownAddresses.some((address) => lowerAddress(address) === organizer);
	if (master.inviteSender && lowerAddress(master.inviteSender) === organizer) return false;
	return !master.inviteSender;
}

type FullRowFields = Partial<CalendarEventRow> & {
	createdAt: Date;
	updatedAt: Date;
	interval?: never;
};

function fullRowFields(event: JscalendarEvent, input: CalendarEventInput, options: JscalendarWriteOptions, times: EventTimes): FullRowFields {
	const master = input.master;
	const organizerAddress = typeof event.organizerCalendarAddress === "string" && event.organizerCalendarAddress ? stripMailto(event.organizerCalendarAddress) : null;
	const participants = isPlainObject(event.participants) ? cloneJson(event.participants) as Record<string, JscalendarParticipant> : {};
	const legacy = legacyFromParticipants(participants, organizerAddress);
	const alerts = isPlainObject(event.alerts) ? event.alerts : {};
	const status = event.status ?? "confirmed";
	let responseStatus = master.responseStatus ?? null;
	const own = new Set((options.ownAddresses ?? input.ownAddresses ?? []).map(lowerAddress));
	let ownParticipation: string | undefined;
	if (own.size && isPlainObject(event.participants)) {
		for (const participant of Object.values(participants)) {
			const email = participant.email ? lowerAddress(participant.email) : participant.calendarAddress ? lowerAddress(participant.calendarAddress) : "";
			if (email && own.has(email)) ownParticipation = participant.participationStatus;
		}
	}
	if (status === "cancelled") responseStatus = "cancelled";
	else if (status === "tentative") responseStatus = "tentative";
	else if (responseStatus === "cancelled" || responseStatus === "tentative") responseStatus = null;
	if (ownParticipation && ["needs-action", "accepted", "declined", "tentative"].includes(ownParticipation)) responseStatus = ownParticipation;
	const repeat = event.recurrenceRule === undefined || event.recurrenceRule === null
		? { repeat: "none" as const, repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null, rrule: null }
		: repeatRowFields(event, times);
	const isOrigin = originOfEvent(event, master, options);
	const sequence = typeof event.sequence === "number" && Number.isInteger(event.sequence) && event.sequence >= 0 ? event.sequence : null;
	const updatedAt = typeof event.updated === "string" ? parseUtcDateTime(event.updated) ?? master.updatedAt : master.updatedAt;
	const createdAt = typeof event.created === "string" ? parseUtcDateTime(event.created) ?? master.createdAt : master.createdAt;
	const alertsJson = Object.keys(alerts).length ? JSON.stringify(alerts) : null;
	return {
		title: event.title ?? "",
		description: event.description ?? "",
		location: locationsName(event.locations, event.mainLocationId) ?? "",
		attendees: legacy.attendees,
		attendeeResponses: legacy.attendeeResponses,
		color: event.color ?? "blue",
		repeat: repeat.repeat ?? "none",
		repeatDays: repeat.repeatDays ?? "[]",
		repeatAnchorDay: repeat.repeatAnchorDay ?? null,
		repeatUntil: repeat.repeatUntil ?? null,
		repeatInterval: repeat.repeatInterval ?? 1,
		repeatWeekday: repeat.repeatWeekday ?? null,
		repeatWeek: repeat.repeatWeek ?? null,
		excludedOccurrences: master.excludedOccurrences ?? "[]",
		timeZone: times.timeZoneRow,
		startsAt: times.startsAt,
		endsAt: times.endsAt,
		reminderMinutes: firstAlertReminderMinutes(alerts),
		lastRemindedStart: master.lastRemindedStart ?? null,
		responseStatus,
		inviteMessageId: master.inviteMessageId ?? null,
		inviteSender: master.inviteSender ?? null,
		inviteSequence: sequence !== null && !isOrigin ? sequence : (master.inviteSequence ?? null),
		eventSequence: sequence !== null && isOrigin ? sequence : (master.eventSequence ?? 0),
		rrule: repeat.rrule ?? null,
		recurrenceId: master.recurrenceId ?? null,
		davObjectId: master.davObjectId ?? null,
		allDay: times.allDay,
		createdAt,
		updatedAt,
		uid: event.uid ?? master.uid ?? options.uid ?? null,
		organizer: organizerAddress,
		privacy: event.privacy ?? "public",
		eventStatus: status,
		participants: event.participants === undefined ? (master.participants ?? null) : event.participants === null ? null : JSON.stringify(participants),
		alerts: alertsJson,
		freeBusyStatus: event.freeBusyStatus ?? null,
		inviteDtstamp: master.inviteDtstamp ?? null,
		isDraft: Boolean(event.isDraft ?? false),
		useDefaultAlerts: Boolean(event.useDefaultAlerts ?? false),
		extra: computeExtra(event, master.extra),
	};
}

function validateRecurrenceOverridesValue(value: unknown, issues: ValidationIssue[]): void {
	if (value === null) return;
	if (!isPlainObject(value)) {
		issues.push({ property: "recurrenceOverrides", description: "recurrenceOverrides must be an object" });
		return;
	}
	const entries = Object.entries(value);
	if (entries.length > MAX_OVERRIDES) {
		issues.push({ property: "recurrenceOverrides", description: "too many recurrenceOverrides" });
		return;
	}
	for (const [key, patch] of entries) {
		if (typeof key !== "string" || key.length > 32 || parseLocalDateTime(key) === null) {
			issues.push({ property: "recurrenceOverrides", description: "invalid override key" });
			continue;
		}
		if (patch === null) continue;
		validateOverridePatchObject(patch, `recurrenceOverrides/${key}`, issues);
	}
}

function issueProperties(issues: ValidationIssue[]): string[] {
	const out = new Set<string>();
	for (const issue of issues) {
		const top = issue.property.split("/")[0];
		out.add(top === "recurrenceOverrides" ? "recurrenceOverrides" : top === "participants" ? "participants" : top);
	}
	return [...out];
}

/** Applies one JMAP PatchObject to an existing stored event and returns the new JSCalendar object, rows and stored body. Pure. */
export function applyCalendarEventPatch(input: CalendarEventInput, patch: JscalendarPatchObject, options: JscalendarWriteOptions = {}): JscalendarPatchResult {
	if (!isPlainObject(patch)) return { ok: false, error: { type: "invalidPatch", description: "patch must be an object" } };
	const patchKeys = Object.keys(patch);
	if (patchKeys.length > MAX_PATCH_KEYS) return { ok: false, error: { type: "invalidPatch", description: "too many patch paths" } };
	const readOptions: JscalendarReadOptions = {
		calendarId: options.calendarId ?? input.calendarId,
		ownAddresses: options.ownAddresses ?? input.ownAddresses,
		accountTimeZone: options.accountTimeZone ?? input.accountTimeZone,
		storedUid: input.storedUid,
	};
	const existing = calendarEventToJscalendar(input, readOptions);
	const accountZone = normalizeTimeZone(options.accountTimeZone ?? input.accountTimeZone);
	const entries: { segments: string[]; value: unknown }[] = [];
	const invalid: string[] = [];
	const invalidPatchMessages: string[] = [];
	for (const key of patchKeys) {
		const segments = pointerSegments(key);
		if (!segments || segments.length > MAX_PATCH_SEGMENTS || key.length > MAX_PATCH_PATH) {
			invalidPatchMessages.push(`invalid patch path ${key}`);
			continue;
		}
		const top = segments[0];
		const value = patch[key];
		if (top === "virtualLocations" || top === "method" || top === "iCalendar") {
			invalid.push(top);
			continue;
		}
		if (top === "calendarIds") {
			if (value === null || JSON.stringify(value) !== JSON.stringify(existing.calendarIds ?? null)) invalid.push("calendarIds");
			continue;
		}
		if (top === "uid") {
			if (value !== null && value !== existing.uid) invalid.push("uid");
			continue;
		}
		if (["id", "baseEventId", "isOrigin", "recurrenceId", "recurrenceIdTimeZone", "created"].includes(top)) {
			if (value !== null && JSON.stringify(value) !== JSON.stringify(existing[top] ?? null)) invalid.push(top);
			continue;
		}
		if (top === "@type" && value !== null && value !== "Event") {
			invalid.push("@type");
			continue;
		}
		if (top === "version" && value !== null && value !== "2.0") {
			invalid.push("version");
			continue;
		}
		if (top === "isDraft" && value === true && existing.isDraft === false) {
			invalid.push("isDraft");
			continue;
		}
		if (top === "organizerCalendarAddress" && (options.isOrigin === false || existing.isOrigin === false) && JSON.stringify(value) !== JSON.stringify(existing.organizerCalendarAddress ?? null)) {
			invalid.push("organizerCalendarAddress");
			continue;
		}
		if (top === "recurrenceOverrides") {
			if (segments.length === 1) {
				const issues: ValidationIssue[] = [];
				validateRecurrenceOverridesValue(value, issues);
				if (issues.length) invalid.push("recurrenceOverrides");
				else entries.push({ segments, value });
			} else {
				const overrideKey = segments[1];
				if (!overrideKey || overrideKey.length > 32 || parseLocalDateTime(overrideKey) === null) {
					invalid.push("recurrenceOverrides");
					continue;
				}
				if (segments.length === 2) {
					if (value !== null && !isPlainObject(value)) {
						invalid.push("recurrenceOverrides");
						continue;
					}
					if (isPlainObject(value)) {
						const issues: ValidationIssue[] = [];
						validateOverridePatchObject(value, `recurrenceOverrides/${overrideKey}`, issues);
						if (issues.length) {
							invalid.push("recurrenceOverrides");
							continue;
						}
					}
				} else {
					const rest = segments.slice(2);
					if (isForbiddenOverridePath(rest) || (rest[0] === "participants" && rest.includes("calendarAddress"))) {
						invalid.push("recurrenceOverrides");
						continue;
					}
					if (rest.length === 1 && rest[0] === "excluded" && value !== null && value !== true) {
						invalid.push("recurrenceOverrides");
						continue;
					}
				}
				entries.push({ segments, value });
			}
			continue;
		}
		if (top === "utcStart" || top === "utcEnd") {
			if (segments.length !== 1 || (value !== null && !parseUtcDateTime(value))) {
				invalid.push(top);
				continue;
			}
			entries.push({ segments, value });
			continue;
		}
		entries.push({ segments, value });
	}
	if (patchKeys.some((key) => {
		const segments = pointerSegments(key);
		return segments && segments.length === 1 && (segments[0] === "utcStart" || segments[0] === "utcEnd");
	}) && ["start", "duration", "timeZone"].some((key) => patchKeys.some((path) => pointerSegments(path)?.[0] === key))) {
		invalid.push("utcStart");
	}
	if (invalidPatchMessages.length) return { ok: false, error: { type: "invalidPatch", properties: invalidPatchMessages, description: invalidPatchMessages[0] } };
	if (invalid.length) return { ok: false, error: { type: "invalidProperties", properties: [...new Set(invalid)] } };
	if (!entries.length) {
		const state: CalendarEventState = {
			uid: existing.uid ?? input.master.uid ?? `${input.master.id}@mailflare`,
			master: input.master,
			davOverrides: input.davOverrides ?? [],
			occurrenceOverrides: input.occurrenceOverrides ?? [],
			occurrenceResponses: input.occurrenceResponses ?? [],
			body: input.storedBody ?? options.baseBody ?? null,
		};
		return { ok: true, event: existing, state, changed: false, changedProperties: [] };
	}

	const next = cloneJson(existing) as JscalendarEvent;
	const changed = new Set<string>();
	const sorted = [...entries].sort((a, b) => a.segments.length - b.segments.length);
	const utcEntries: { key: string; value: unknown }[] = [];
	for (const { segments, value } of sorted) {
		const top = segments[0];
		if (top === "utcStart" || top === "utcEnd") {
			utcEntries.push({ key: top, value });
			continue;
		}
		if (top === "recurrenceOverrides") {
			if (segments.length === 1) {
				if (value === null) delete next.recurrenceOverrides;
				else if (isPlainObject(value)) {
					const normalized: Record<string, JscalendarPatchObject> = {};
					for (const [key, entry] of Object.entries(value)) {
						if (entry === null) continue;
						normalized[key] = normalizeOverrideObject(entry) as JscalendarPatchObject;
					}
					next.recurrenceOverrides = normalized;
				}
			} else {
				const key = segments[1];
				if (!isPlainObject(next.recurrenceOverrides)) next.recurrenceOverrides = {};
				const map = next.recurrenceOverrides;
				if (segments.length === 2) {
					if (value === null) {
						delete map[key];
						if (!Object.keys(map).length) delete next.recurrenceOverrides;
					} else if (isPlainObject(value)) map[key] = normalizeOverrideObject(value) as JscalendarPatchObject;
				} else {
					const target = isPlainObject(map[key]) ? cloneJson(map[key]) as Record<string, unknown> : {};
					if (!setNested(target, segments.slice(2), value)) return { ok: false, error: { type: "invalidPatch", properties: ["recurrenceOverrides"], description: "invalid override patch path" } };
					map[key] = target;
				}
			}
			changed.add("recurrenceOverrides");
			continue;
		}
		if (segments.length === 1 && value === null && (top === "start" || top === "utcStart")) {
			return { ok: false, error: { type: "invalidProperties", properties: [top], description: `${top} cannot be null` } };
		}
		if (!setNested(next as Record<string, unknown>, segments, value === null ? null : cloneJson(value))) {
			return { ok: false, error: { type: "invalidPatch", properties: [top], description: `cannot patch ${segments.join("/")}` } };
		}
		changed.add(top);
	}
	if (changed.has("locations") && !changed.has("mainLocationId") && (!isPlainObject(next.locations) || !Object.keys(next.locations).length)) delete next.mainLocationId;
	if (utcEntries.length) {
		const hasStart = typeof next.start === "string";
		const baseTimes = hasStart ? timesFromEvent(next, accountZone) : null;
		let startInstant = baseTimes?.startsAt ?? null;
		const zone = typeof next.timeZone === "string" && next.timeZone ? next.timeZone : "Etc/UTC";
		let utcStartInstant: Date | null = null;
		let utcEndInstant: Date | null = null;
		for (const entry of utcEntries) {
			if (entry.value === null) continue;
			const parsed = parseUtcDateTime(entry.value);
			if (!parsed) return { ok: false, error: { type: "invalidProperties", properties: [entry.key] } };
			if (entry.key === "utcStart") utcStartInstant = parsed;
			else utcEndInstant = parsed;
		}
		if (next.showWithoutTime) return { ok: false, error: { type: "invalidProperties", properties: ["utcStart", "utcEnd"] } };
		if (utcStartInstant) {
			startInstant = utcStartInstant;
			if (!next.timeZone) {
				next.timeZone = "Etc/UTC";
				changed.add("timeZone");
			}
			next.start = instantToLocalDateTime(startInstant, next.timeZone === "Etc/UTC" || next.timeZone === "UTC" ? "UTC" : normalizeTimeZone(next.timeZone));
			changed.add("start");
		}
		if (utcEndInstant) {
			if (!startInstant) return { ok: false, error: { type: "invalidProperties", properties: ["utcStart"] } };
			const durationMs = utcEndInstant.getTime() - startInstant.getTime();
			if (durationMs < 0) return { ok: false, error: { type: "invalidProperties", properties: ["utcEnd"] } };
			next.duration = formatDuration(durationMs);
			changed.add("duration");
		}
		delete next.utcStart;
		delete next.utcEnd;
		if (!baseTimes && !next.start) return { ok: false, error: { type: "invalidProperties", properties: ["start"] } };
	}
	const issues = validateJscalendarEvent(next, {
		forWrite: true,
		existing,
		calendarId: options.calendarId ?? input.calendarId,
		properties: changed,
	});
	if (issues.length) return { ok: false, error: { type: "invalidProperties", properties: issueProperties(issues), description: issues[0].description } };
	const times = timesFromEvent(next, accountZone);
	const sync = changed.has("recurrenceOverrides") ? syncOverridesFromEvent(next, input, times) : null;
	const full = fullRowFields(next, input, options, times);
	const master: CalendarEventRow = { ...input.master };
	for (const prop of changed) {
		if (prop === "recurrenceOverrides") {
			if (sync) master.excludedOccurrences = sync.excludedOccurrences;
			continue;
		}
		const keys = ROW_KEYS_BY_PROP[prop];
		if (keys) {
			for (const key of keys) {
				const value = full[key];
				if (value !== undefined) (master as unknown as Record<string, unknown>)[key] = value;
			}
		} else master.extra = full.extra;
	}
	if (changed.has("recurrenceOverrides") && sync) {
		// The master's own mapped fields may still be needed by sync's DAV override rows; those rows were built from the next event.
		master.excludedOccurrences = sync.excludedOccurrences;
	}
	const body = mergeBodyWithEvent(next, input.storedBody ?? options.baseBody ?? null, changed, times, options, accountZone);
	const state: CalendarEventState = {
		uid: next.uid ?? master.uid ?? `${master.id}@mailflare`,
		master,
		davOverrides: sync ? sync.davOverrides : input.davOverrides ?? [],
		occurrenceOverrides: sync ? sync.occurrenceOverrides : input.occurrenceOverrides ?? [],
		occurrenceResponses: sync ? sync.occurrenceResponses : input.occurrenceResponses ?? [],
		body,
	};
	return { ok: true, event: next, state, changed: changed.size > 0, changedProperties: [...changed] };
}

export const applyJscalendarPatch = applyCalendarEventPatch;

/** Creates a stored event state from a new JSCalendar object: rows plus a canonical iCalendar body (or merged into baseBody). */
export function createCalendarEventState(eventInput: JscalendarEvent, options: JscalendarWriteOptions & { id?: string } = {}): JscalendarPatchResult {
	if (!isPlainObject(eventInput)) return { ok: false, error: { type: "invalidProperties", properties: ["@type"] } };
	const next = cloneJson(eventInput) as JscalendarEvent;
	const now = options.now ?? new Date();
	const id = options.id ?? (typeof next.id === "string" && next.id ? next.id : crypto.randomUUID());
	let userId = options.userId;
	const requestedCalendarIds = next.calendarIds;
	const firstCalendar = isPlainObject(requestedCalendarIds) && Object.keys(requestedCalendarIds).length === 1 ? Object.keys(requestedCalendarIds)[0] : undefined;
	const calendarId = options.calendarId ?? (userId ? `cal-${userId}` : undefined) ?? firstCalendar;
	if (!userId && calendarId && calendarId.startsWith("cal-")) userId = calendarId.slice(4);
	if (calendarId && requestedCalendarIds !== undefined && requestedCalendarIds !== null) {
		const valid = isPlainObject(requestedCalendarIds) && Object.keys(requestedCalendarIds).length === 1 && requestedCalendarIds[calendarId] === true;
		if (!valid) return { ok: false, error: { type: "invalidProperties", properties: ["calendarIds"], description: "calendarIds must name this calendar" } };
	}
	if (!calendarId && requestedCalendarIds !== undefined && requestedCalendarIds !== null) {
		return { ok: false, error: { type: "invalidProperties", properties: ["calendarIds"], description: "calendarIds is not valid" } };
	}
	next["@type"] = "Event";
	next.version = "2.0";
	next.id = id;
	next.baseEventId = null;
	next.uid = typeof next.uid === "string" && next.uid ? next.uid : options.uid ?? crypto.randomUUID();
	if (!next.created) next.created = formatUtcDateTime(now);
	if (!next.updated) next.updated = next.created;
	if (next.sequence === undefined) next.sequence = 0;
	if (calendarId) next.calendarIds = { [calendarId]: true };
	next.isDraft = Boolean(next.isDraft ?? false);
	next.isOrigin = next.isOrigin ?? true;
	next.useDefaultAlerts = Boolean(next.useDefaultAlerts ?? false);
	next.status = next.status ?? "confirmed";
	next.privacy = next.privacy ?? "public";
	next.title = next.title ?? "";
	const invalid: string[] = [];
	if (typeof next.start !== "string") invalid.push("start");
	if (next.uid.length > MAX_UID) invalid.push("uid");
	if (invalid.length) return { ok: false, error: { type: "invalidProperties", properties: invalid } };
	const preIssues = validateJscalendarEvent(next, { forWrite: true, calendarId, enforceDateRange: true });
	if (preIssues.length) return { ok: false, error: { type: "invalidProperties", properties: issueProperties(preIssues), description: preIssues[0].description } };
	const accountZone = normalizeTimeZone(options.accountTimeZone);
	const times = timesFromEvent(next, accountZone);
	const stub: CalendarEventRow = {
		id, userId: userId ?? "", mailboxId: null, title: "", description: "", location: "", attendees: "[]", attendeeResponses: null,
		color: "blue", repeat: "none", repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null,
		excludedOccurrences: "[]", timeZone: times.timeZoneRow, startsAt: times.startsAt, endsAt: times.endsAt, reminderMinutes: null,
		lastRemindedStart: null, responseStatus: null, inviteMessageId: null, inviteSender: null, inviteSequence: null, eventSequence: 0,
		rrule: null, recurrenceId: null, davObjectId: null, allDay: times.allDay, createdAt: now, updatedAt: now,
		uid: next.uid ?? null, organizer: null, privacy: null, eventStatus: null, participants: null, alerts: null, freeBusyStatus: null,
		inviteDtstamp: null, isDraft: false, useDefaultAlerts: false, extra: null,
	};
	const stubInput: CalendarEventInput = { id, userId, calendarId, master: stub };
	const full = fullRowFields(next, stubInput, options, times);
	const master: CalendarEventRow = { ...stub, ...full, id, userId: userId ?? "", davObjectId: null, recurrenceId: null, createdAt: full.createdAt ?? now, updatedAt: full.updatedAt ?? now };
	const sync = syncOverridesFromEvent(next, { ...stubInput, master }, times);
	master.excludedOccurrences = sync.excludedOccurrences;
	const state: CalendarEventState = {
		uid: next.uid ?? `${id}@mailflare`,
		master,
		davOverrides: sync.davOverrides,
		occurrenceOverrides: sync.occurrenceOverrides,
		occurrenceResponses: sync.occurrenceResponses,
		body: null,
	};
	if (options.baseBody) {
		const baseRows = parseIcalendarObjectRows(options.baseBody, { id, userId, accountTimeZone: options.accountTimeZone, ownAddresses: options.ownAddresses });
		if (!("error" in baseRows)) {
			const baseInput: CalendarEventInput = {
				id, userId, calendarId, master: baseRows.master, davOverrides: baseRows.davOverrides,
				occurrenceOverrides: baseRows.occurrenceOverrides, occurrenceResponses: baseRows.occurrenceResponses,
				storedBody: options.baseBody, storedUid: baseRows.uid, accountTimeZone: options.accountTimeZone, ownAddresses: options.ownAddresses,
			};
			const merged = jscalendarToState(next, baseInput, options);
			if (merged.ok) {
				return { ...merged, event: next, changed: merged.changedProperties.length > 0, changedProperties: merged.changedProperties.length ? merged.changedProperties : [] };
			}
		}
		const changed = new Set<string>([...Object.keys(next), "recurrenceOverrides"]);
		state.body = mergeBodyWithEvent(next, options.baseBody, changed, times, options, accountZone);
	} else {
		state.body = renderCanonicalCalendar(next, times, "\r\n", options, accountZone);
	}
	return { ok: true, event: next, state, changed: true, changedProperties: Object.keys(next) };
}

/** Renders a JSCalendar Event as a canonical iCalendar VCALENDAR (pure; no base body). */
export function jscalendarToIcalendar(event: JscalendarEvent, options: JscalendarWriteOptions = {}): string {
	const accountZone = normalizeTimeZone(options.accountTimeZone);
	const times = timesFromEvent(event, accountZone);
	return renderCanonicalCalendar(event, times, "\r\n", options, accountZone);
}

/** Writes a full JSCalendar Event against existing rows/body: only properties that differ from the stored event are rewritten. */
export function jscalendarToState(event: JscalendarEvent, input: CalendarEventInput, options: JscalendarWriteOptions = {}): JscalendarPatchResult {
	const readOptions: JscalendarReadOptions = {
		calendarId: options.calendarId ?? input.calendarId,
		ownAddresses: options.ownAddresses ?? input.ownAddresses,
		accountTimeZone: options.accountTimeZone ?? input.accountTimeZone,
		storedUid: input.storedUid,
	};
	const base = calendarEventToJscalendar(input, readOptions);
	const ignored = new Set(["iCalendar", "method", "virtualLocations"]);
	const patch: JscalendarPatchObject = {};
	const keys = new Set([...Object.keys(base), ...Object.keys(event)]);
	for (const key of keys) {
		if (ignored.has(key) || DANGEROUS_KEYS.has(key)) continue;
		const before = base[key];
		const after = event[key];
		if (JSON.stringify(before ?? null) === JSON.stringify(after ?? null)) continue;
		patch[key] = after === undefined ? null : after;
	}
	if (!Object.keys(patch).length) {
		const state: CalendarEventState = {
			uid: input.master.uid ?? base.uid ?? `${input.master.id}@mailflare`,
			master: input.master,
			davOverrides: input.davOverrides ?? [],
			occurrenceOverrides: input.occurrenceOverrides ?? [],
			occurrenceResponses: input.occurrenceResponses ?? [],
			body: input.storedBody ?? options.baseBody ?? null,
		};
		return { ok: true, event, state, changed: false, changedProperties: [] };
	}
	return applyCalendarEventPatch(input, patch, options);
}
