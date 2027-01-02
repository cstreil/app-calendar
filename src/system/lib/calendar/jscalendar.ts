import { escapeIcsText, formatIcsUtc } from "@mailflare/plugin-sdk/host/lib/calendar/ics";
import { calendarEventIsOrigin } from "@mailflare/plugin-sdk/host/lib/calendar/origin";
import { buildParticipantsJson } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { addZonedDays, parseIcsDate, parseIcsDuration, resolveIcsTimeZone, unescapeText } from "@mailflare/plugin-sdk/host/lib/calendar/invite";
import { parseCalendarRepeatDays, parseExcludedOccurrences } from "@mailflare/plugin-sdk/host/lib/calendar/recurrence";
import { legacyRepeatFor, parseRrule } from "@mailflare/plugin-sdk/host/lib/calendar/rrule";
import { shiftRruleUntil, shiftSeriesTimes } from "./repeat-fields";
import { dateFromZonedFields, isValidTimeZone, normalizeTimeZone, zonedDateFields } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { buildVtimezone } from "./vtimezone";
import { applyOccurrenceOwnAnswer, applyOwnAnswer, occurrenceOwnAnswers, ownAnswerStatus, participantIsOwn, type OwnAnswerStatus } from "./own-answer";
import {
	cloneRawComponent, cloneRawItem, editRawProp, firstRawProp, foldLineWithEol, icalPropertyObject, isRawComponent, isRawProp, makeRawComponent,
	makeRawProp, parseRawCalendar, propText, quoteParam, rawChildren, rawComponentToJCal, rawPropParameters, rawProps, rawPropToJCal,
	removeRawProps, replaceRawProps, serializeRawCalendar, serializeRawComponent,
} from "./jscalendar-ical";
import { instantToLocalDateTime, jscalendarToRrule, localDateTimeToInstant, parseLocalDateTime, rruleToJscalendar } from "./jscalendar-rrule";
import { isForbiddenOverridePath, isIgnoredOverridePath, pointerSegments, validateJscalendarEvent, validateOverridePatchObject } from "./jscalendar-validate";
import {
	DAY_MS, DANGEROUS_KEYS, MAX_ALERTS, MAX_LINKS, MAX_LOCATIONS, MAX_OVERRIDE_KEYS, MAX_OVERRIDES, MAX_PARTICIPANTS, MAX_PATCH_KEYS,
	MAX_PATCH_PATH, MAX_PATCH_SEGMENTS, MAX_UID, addDurationToInstant, cloneJson, dateOnlyDateTime, durationBetween, ensureUri,
	formatDurationDays, formatNominalDuration, formatUtcDateTime, hasOwn, isPlainObject, isUtcZoneName, localDateString,
	localDateTimeString, localDaySpan, lowerAddress, parseDurationParts, parseUtcDateTime, safeJson, stripMailto, validMailAddress,
	toDate, validZone,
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

const KIND_FROM_ICS: Record<string, string> = { INDIVIDUAL: "individual", GROUP: "group", RESOURCE: "resource", ROOM: "location" };
const KIND_TO_ICS: Record<string, string> = { individual: "INDIVIDUAL", group: "GROUP", resource: "RESOURCE", location: "ROOM" };
const MAX_KEYWORDS = 500;
const MAX_CATEGORIES = 500;
const MAX_VIRTUAL_LOCATIONS = 100;
const VALARM_KEY = /^[A-Za-z0-9_-]{1,255}$/;
class CalendarBodyLimitError extends Error {}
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

/** The identity of a participant: the calendar address, falling back to its email. */
function participantIdentity(participant: JscalendarParticipant): string {
	return lowerAddress(typeof participant.calendarAddress === "string" && participant.calendarAddress ? participant.calendarAddress : participant.email ?? "");
}

function decodeMailtoEmail(value: string): string | null {
	const raw = value.trim();
	if (!/^mailto:/i.test(raw)) return null;
	let decoded = raw.slice("mailto:".length);
	try { decoded = decodeURIComponent(decoded); } catch { /* keep raw */ }
	return validMailAddress(decoded) ? decoded : null;
}

function mailtoUri(email: string): string {
	const trimmed = email.trim();
	const at = trimmed.lastIndexOf("@");
	if (at <= 0) return ensureUri(trimmed);
	return `mailto:${encodeURI(trimmed.slice(0, at))}@${trimmed.slice(at + 1)}`;
}

function ensureOrganizerParticipant(participants: Record<string, JscalendarParticipant>, organizerAddress: string, organizerParams: { name?: string; email?: string; sentBy?: string } = {}): JscalendarParticipant {
	const target = lowerAddress(organizerAddress);
	for (const participant of Object.values(participants)) {
		if (participantIdentity(participant) === target) {
			participant.isOwner = true;
			if (organizerParams.name && !participant.name) participant.name = organizerParams.name;
			if (organizerParams.email && !participant.email) participant.email = organizerParams.email;
			if (organizerParams.sentBy && !participant.sentBy) participant.sentBy = organizerParams.sentBy;
			return participant;
		}
	}
	let index = Object.keys(participants).length + 1;
	while (hasOwn(participants, `p${index}`)) index++;
	const participant: JscalendarParticipant = {
		"@type": "Participant",
		calendarAddress: ensureUri(organizerAddress),
		email: organizerParams.email ?? stripMailto(organizerAddress),
		isOwner: true,
	};
	if (organizerParams.name) participant.name = organizerParams.name;
	if (organizerParams.sentBy) participant.sentBy = organizerParams.sentBy;
	participants[`p${index}`] = participant;
	return participant;
}

function organizerParticipant(event: JscalendarEvent): JscalendarParticipant | undefined {
	if (!isPlainObject(event.participants)) return undefined;
	const organizer = typeof event.organizerCalendarAddress === "string" ? lowerAddress(event.organizerCalendarAddress) : "";
	const entries = Object.values(event.participants).filter(isPlainObject) as JscalendarParticipant[];
	return (organizer ? entries.find((participant) => participantIdentity(participant) === organizer) : undefined)
		?? entries.find((participant) => participant.isOwner === true);
}

function organizerProp(event: JscalendarEvent, eol: string): RawIcsProperty | null {
	const owner = organizerParticipant(event);
	const address = typeof event.organizerCalendarAddress === "string" && event.organizerCalendarAddress
		? event.organizerCalendarAddress
		: owner?.calendarAddress ?? owner?.email ?? "";
	if (!address) return null;
	const params: Record<string, string> = {};
	if (owner && typeof owner.name === "string" && owner.name) params.CN = owner.name;
	if (owner && typeof owner.email === "string" && owner.email) params.EMAIL = owner.email;
	if (owner && typeof owner.sentBy === "string" && owner.sentBy) params["SENT-BY"] = mailtoUri(owner.sentBy);
	return makeRawProp("ORGANIZER", params, ensureUri(address), eol);
}

function parseAttendee(prop: RawIcsProperty): JscalendarParticipant {
	const rawAddress = stripMailto(prop.value);
	const participant: JscalendarParticipant = { "@type": "Participant" };
	if (rawAddress) {
		participant.calendarAddress = ensureUri(rawAddress);
		const emailParam = propParams(prop, "EMAIL");
		participant.email = emailParam && validMailAddress(emailParam) ? emailParam : rawAddress;
	}
	const cn = propParams(prop, "CN");
	if (cn) participant.name = cn;
	const kind = KIND_FROM_ICS[(prop.params.CUTYPE ?? "").trim().toUpperCase()];
	if (kind) participant.kind = kind;
	const role = ROLE_FROM_ICS[(prop.params.ROLE ?? "").trim().toUpperCase()];
	if (role) participant.role = role;
	participant.participationStatus = PARTSTAT_FROM_ICS[(prop.params.PARTSTAT ?? "").trim().toUpperCase()] ?? "needs-action";
	if (prop.params.RSVP !== undefined) participant.expectReply = /^TRUE$/i.test(prop.params.RSVP.trim());
	if (prop.params.OWNER !== undefined && /^TRUE$/i.test(prop.params.OWNER.trim())) participant.isOwner = true;
	const sentByRaw = propParams(prop, "SENT-BY");
	if (sentByRaw) {
		const sentBy = decodeMailtoEmail(sentByRaw);
		if (sentBy) participant.sentBy = sentBy;
	}
	const mapList = (name: string): Record<string, boolean> | undefined => {
		const value = propParams(prop, name);
		if (!value) return undefined;
		const map: Record<string, boolean> = {};
		for (const item of value.split(",")) {
			const address = item.trim();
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
	return participant;
}

function attendeesFromComponent(component: RawIcsComponent | undefined): { participants: Record<string, JscalendarParticipant>; addressOrder: string[] } {
	const participants: Record<string, JscalendarParticipant> = {};
	const addressOrder: string[] = [];
	if (!component) return { participants, addressOrder };
	for (const prop of rawProps(component, "ATTENDEE")) {
		if (Object.keys(participants).length >= MAX_PARTICIPANTS) break;
		const participant = parseAttendee(prop);
		const email = participantIdentity(participant);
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
		const email = participantIdentity(participant);
		if (!email || email === organizer || participant.isOwner === true) continue;
		if (guests.includes(email)) continue;
		guests.push(email);
		const status = participant.participationStatus;
		if (status === "accepted" || status === "declined" || status === "tentative") responses[email] = status;
		if (guests.length >= MAX_PARTICIPANTS) break;
	}
	return { attendees: JSON.stringify(guests), attendeeResponses: Object.keys(responses).length ? JSON.stringify(responses) : null };
}

/** The guests that belong to this occurrence's own ATTENDEE list: the previous list plus changed or new participants. */
function overrideOwnParticipants(
	masterParticipants: Record<string, JscalendarParticipant>,
	fullParticipants: Record<string, JscalendarParticipant>,
	existingRow: CalendarEventRow,
): Record<string, JscalendarParticipant> {
	const identities = new Set<string>();
	if (existingRow.attendees) {
		try {
			const parsed = JSON.parse(existingRow.attendees) as unknown;
			if (Array.isArray(parsed)) for (const value of parsed) if (typeof value === "string" && value) identities.add(lowerAddress(value));
		} catch {
			// Older rows may carry plain text; the participants map below is still authoritative.
		}
	}
	const masterByIdentity = participantIdentityMap(masterParticipants);
	for (const participant of Object.values(fullParticipants)) {
		const identity = participantIdentity(participant);
		if (!identity) continue;
		const masterParticipant = masterByIdentity.get(identity);
		if (!masterParticipant || !jsonEqual(masterParticipant, participant)) identities.add(identity);
	}
	const own: Record<string, JscalendarParticipant> = {};
	for (const [id, participant] of Object.entries(fullParticipants)) {
		const identity = participantIdentity(participant);
		if (identity && identities.has(identity)) own[id] = participant;
	}
	return own;
}

function participantToAttendeeProps(participants: Record<string, JscalendarParticipant>, eol: string, organizerAddress?: string | null): RawIcsProperty[] {
	const props: RawIcsProperty[] = [];
	const organizer = organizerAddress ? lowerAddress(organizerAddress) : "";
	for (const participant of Object.values(participants)) {
		if (!isPlainObject(participant)) continue;
		const address = participantAddress(participant);
		if (!address) continue;
		const identity = lowerAddress(address);
		// A participant fully represented by ORGANIZER (address matches and only ORGANIZER-representable properties) stays on ORGANIZER only.
		const extraKeys = Object.keys(participant).filter((key) => !["@type", "calendarAddress", "email", "name", "sentBy", "isOwner"].includes(key));
		if (organizer && identity === organizer && !extraKeys.length) continue;
		const params: Record<string, string> = {};
		if (typeof participant.name === "string" && participant.name) params.CN = participant.name;
		const email = typeof participant.email === "string" ? participant.email : "";
		if (email && email.toLowerCase() !== stripMailto(address).toLowerCase()) params.EMAIL = email;
		if (typeof participant.kind === "string" && KIND_TO_ICS[participant.kind]) params.CUTYPE = KIND_TO_ICS[participant.kind];
		if (typeof participant.role === "string" && ROLE_TO_ICS[participant.role]) params.ROLE = ROLE_TO_ICS[participant.role];
		if (typeof participant.participationStatus === "string") params.PARTSTAT = PARTSTAT_TO_ICS[participant.participationStatus] ?? "NEEDS-ACTION";
		if (typeof participant.expectReply === "boolean") params.RSVP = participant.expectReply ? "TRUE" : "FALSE";
		if (typeof participant.sentBy === "string" && participant.sentBy) params["SENT-BY"] = mailtoUri(participant.sentBy);
		if (participant.isOwner === true) params.OWNER = "TRUE";
		for (const [param, key] of [["DELEGATED-FROM", "delegatedFrom"], ["DELEGATED-TO", "delegatedTo"], ["MEMBER", "memberOf"]] as const) {
			const map = participant[key];
			if (isPlainObject(map)) {
				const values = Object.keys(map).filter((item) => map[item] === true);
				if (values.length) params[param] = values.join(",");
			}
		}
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

function valarmKeyOf(valarm: RawIcsComponent, index: number, used: Set<string>): string {
	const jsid = propText(firstRawProp(valarm, "JSID"));
	if (jsid && VALARM_KEY.test(jsid) && !used.has(jsid)) {
		used.add(jsid);
		return jsid;
	}
	const uid = propText(firstRawProp(valarm, "UID"));
	if (uid && VALARM_KEY.test(uid) && !used.has(uid)) {
		used.add(uid);
		return uid;
	}
	let suffix = index + 1;
	let key = `a${suffix}`;
	while (used.has(key)) key = `a${++suffix}`;
	used.add(key);
	return key;
}

function parseValarms(component: RawIcsComponent | undefined): { alerts: Record<string, JscalendarAlert>; reminderMinutes: number | null } {
	const alerts: Record<string, JscalendarAlert> = {};
	let reminderMinutes: number | null = null;
	if (!component) return { alerts, reminderMinutes };
	const valarms = rawChildren(component, "VALARM").slice(0, MAX_ALERTS);
	if (!valarms.length) return { alerts, reminderMinutes };
	const usedKeys = new Set<string>();
	const entries = valarms.map((valarm, index) => ({ valarm, key: valarmKeyOf(valarm, index, usedKeys) }));
	const uidToKey = new Map<string, string>();
	for (const { valarm, key } of entries) {
		uidToKey.set(key, key);
		const uid = propText(firstRawProp(valarm, "UID"));
		if (uid) uidToKey.set(uid, key);
		const jsid = propText(firstRawProp(valarm, "JSID"));
		if (jsid) uidToKey.set(jsid, key);
	}
	for (const { valarm, key } of entries) {
		const alert: JscalendarAlert = { "@type": "Alert" };
		const unconverted: RawIcsProperty[] = [];
		const actionProperty = firstRawProp(valarm, "ACTION");
		const actionValue = actionProperty ? propText(actionProperty).toLowerCase() : "";
		if (actionValue === "display" || actionValue === "email") alert.action = actionValue;
		else if (actionProperty) unconverted.push(actionProperty);
		const triggerProp = firstRawProp(valarm, "TRIGGER");
		if (triggerProp) {
			const valueType = (triggerProp.params.VALUE ?? "").trim().toUpperCase();
			const raw = triggerProp.value.trim();
			if (valueType === "DATE-TIME" || /^\d{8}T\d{6}Z?$/i.test(raw)) {
				const parsed = parseIcsDate(triggerProp, "UTC");
				if (parsed) alert.trigger = { "@type": "AbsoluteTrigger", when: formatUtcDateTime(parsed.date) };
				else unconverted.push(triggerProp);
			} else {
				const relativeTo = (triggerProp.params.RELATED ?? "").trim().toUpperCase() === "END" ? "end" : "start";
				const offset = raw.toUpperCase();
				if (parseDurationParts(offset)) {
					alert.trigger = { "@type": "OffsetTrigger", offset, relativeTo };
					if (alert.action !== "email" && relativeTo === "start" && reminderMinutes === null) {
						const minutes = offsetMinutesOf(offset);
						if (minutes !== null) reminderMinutes = minutes;
					}
				} else unconverted.push(triggerProp);
			}
		}
		if (!alert.trigger) alert.trigger = { "@type": "UnknownTrigger" };
		const acknowledgedProp = firstRawProp(valarm, "ACKNOWLEDGED");
		if (acknowledgedProp) {
			const parsed = parseIcsDate(acknowledgedProp, "UTC");
			if (parsed) alert.acknowledged = formatUtcDateTime(parsed.date);
			else unconverted.push(acknowledgedProp);
		}
		const relatedTo: Record<string, { "@type": "Relation"; relation?: Record<string, boolean> }> = {};
		const converted = new Set<string>(["ACTION", "TRIGGER", "ACKNOWLEDGED", "RELATED-TO"]);
		for (const prop of rawProps(valarm, "RELATED-TO")) {
			const targetRaw = propText(prop);
			const target = uidToKey.get(targetRaw) ?? targetRaw;
			if (!target) continue;
			const relation: Record<string, boolean> = {};
			const reltypes = propParams(prop, "RELTYPE");
			if (reltypes) for (const type of reltypes.split(",")) {
				const normalized = type.trim().toLowerCase();
				if (normalized) relation[normalized] = true;
			}
			relatedTo[target] = { "@type": "Relation", ...(Object.keys(relation).length ? { relation } : {}) };
		}
		if (Object.keys(relatedTo).length) alert.relatedTo = relatedTo;
		for (const item of valarm.items) {
			if (isRawProp(item) && !converted.has(item.name) && item.name !== "JSID") unconverted.push(item);
		}
		if (unconverted.length) {
			alert.iCalendar = { "@type": "ICalComponent", name: "valarm", properties: unconverted.map(rawPropToJCal) };
		}
		alerts[key] = alert;
	}
	return { alerts, reminderMinutes };
}

function jCalPropToRaw(prop: unknown, eol: string): RawIcsProperty | null {
	if (!Array.isArray(prop) || typeof prop[0] !== "string") return null;
	const name = prop[0].toUpperCase();
	const params: Record<string, string> = {};
	if (isPlainObject(prop[1])) {
		for (const [key, value] of Object.entries(prop[1])) {
			if (Array.isArray(value)) params[key.toUpperCase()] = value.filter((item) => typeof item === "string").join(",");
			else if (typeof value === "string") params[key.toUpperCase()] = value;
		}
	}
	const valueType = typeof prop[2] === "string" ? prop[2].toLowerCase() : "";
	const value = typeof prop[3] === "string" ? prop[3] : "";
	if (valueType && valueType !== "text" && valueType !== "unknown" && !hasOwn(params, "VALUE")) params.VALUE = valueType.toUpperCase();
	return makeRawProp(name, params, value, eol);
}

function alertToValarm(alert: JscalendarAlert, key: string, title: string, eol: string): RawIcsComponent {
	const iCalItems: RawIcsProperty[] = [];
	if (isPlainObject(alert.iCalendar) && Array.isArray(alert.iCalendar.properties)) {
		for (const jCal of alert.iCalendar.properties) {
			const raw = jCalPropToRaw(jCal, eol);
			if (raw) iCalItems.push(raw);
		}
	}
	const iCalHasAction = iCalItems.some((prop) => prop.name === "ACTION");
	let action = typeof alert.action === "string" && alert.action ? alert.action.toUpperCase() : "";
	if (!action && !iCalHasAction) action = "DISPLAY";
	const items: RawIcsProperty[] = [];
	if (key && !/^a\d+$/.test(key) && VALARM_KEY.test(key)) items.push(makeRawProp("JSID", {}, key, eol));
	if (action && !iCalHasAction) items.push(makeRawProp("ACTION", {}, action, eol));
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
	if (typeof alert.acknowledged === "string") {
		const acknowledged = parseUtcDateTime(alert.acknowledged);
		if (acknowledged) items.push(makeRawProp("ACKNOWLEDGED", {}, formatIcsUtc(acknowledged), eol));
	}
	if (isPlainObject(alert.relatedTo)) {
		for (const [target, relation] of Object.entries(alert.relatedTo)) {
			if (!isPlainObject(relation)) continue;
			const types = isPlainObject(relation.relation) ? Object.keys(relation.relation).filter((type) => relation.relation![type] === true) : [];
			if (!types.length) items.push(makeRawProp("RELATED-TO", {}, target, eol));
			else for (const type of types) items.push(makeRawProp("RELATED-TO", { RELTYPE: type.toUpperCase() }, target, eol));
		}
	}
	const hasDescription = iCalItems.some((prop) => prop.name === "DESCRIPTION");
	if (action === "DISPLAY" && !hasDescription) items.push(makeRawProp("DESCRIPTION", {}, escapeIcsText(title || "Reminder"), eol));
	items.push(...iCalItems);
	return makeRawComponent("VALARM", items, eol);
}

function parseLinks(component: RawIcsComponent | undefined): Record<string, JscalendarLink> {
	const links: Record<string, JscalendarLink> = {};
	if (!component) return links;
	let index = 0;
	const used = new Set<string>();
	const nextKey = (jsid: string | undefined): string => {
		if (jsid && VALARM_KEY.test(jsid) && !used.has(jsid)) { used.add(jsid); return jsid; }
		let key = `l${++index}`;
		while (used.has(key)) key = `l${++index}`;
		used.add(key);
		return key;
	};
	for (const item of component.items) {
		if (Object.keys(links).length >= MAX_LINKS) break;
		if (!isRawProp(item)) continue;
		const prop = item;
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
		} else if (prop.name === "URL") {
			link.rel = "describedby";
		} else if (prop.name === "IMAGE") {
			link.rel = "icon";
			const display = propParams(prop, "DISPLAY");
			if (display) {
				const map: Record<string, boolean> = {};
				for (const entry of display.split(",")) {
					const value = entry.trim().toLowerCase();
					if (value) map[value] = true;
				}
				if (Object.keys(map).length) link.display = map;
			}
		} else if (prop.name === "LINK") {
			const rel = propParams(prop, "LINKREL") ?? propParams(prop, "REL");
			if (rel) link.rel = rel;
		}
		const title = propParams(prop, "FILENAME") ?? propParams(prop, "LABEL");
		if (title) link.title = title;
		if (contentType) link.contentType = contentType;
		const size = Number.parseInt(prop.params.SIZE ?? "", 10);
		if (Number.isInteger(size) && size >= 0) link.size = size;
		links[nextKey(propParams(prop, "JSID"))] = link;
	}
	return links;
}

function parseVirtualLocations(component: RawIcsComponent | undefined): Record<string, JscalendarVirtualLocation> {
	const locations: Record<string, JscalendarVirtualLocation> = {};
	if (!component) return locations;
	let index = 0;
	for (const item of component.items) {
		if (Object.keys(locations).length >= MAX_VIRTUAL_LOCATIONS) break;
		if (!isRawProp(item) || !isConferenceProperty(item)) continue;
		const prop = item;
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

function forEachTextListItem(value: string, limit: number, callback: (item: string) => void): void {
	let count = 0;
	let current = "";
	for (let index = 0; index <= value.length; index++) {
		const char = index < value.length ? value[index] : ",";
		if (index < value.length && char === "\\" && index + 1 < value.length) {
			const next = value[++index];
			if (next === ",") current += ",";
			else if (next === "n" || next === "N") current += "\n";
			else current += next;
		} else if (char === ",") {
			const item = current.trim();
			current = "";
			if (item) {
				callback(item);
				if (++count >= limit) return;
			}
		} else current += char;
	}
}

function parseKeywords(component: RawIcsComponent | undefined): Record<string, boolean> {
	const keywords: Record<string, boolean> = {};
	if (!component) return keywords;
	let count = 0;
	for (const prop of rawProps(component, "CATEGORIES")) {
		forEachTextListItem(prop.value, MAX_KEYWORDS - count, (item) => {
			if (item.length <= 255 && !hasOwn(keywords, item)) {
				keywords[item] = true;
				count++;
			}
		});
		if (count >= MAX_KEYWORDS) break;
	}
	return keywords;
}

function parseCategories(component: RawIcsComponent | undefined): Record<string, boolean> {
	const categories: Record<string, boolean> = {};
	const seen = new Set<string>();
	if (!component) return categories;
	for (const prop of rawProps(component, "CONCEPT")) {
		forEachTextListItem(prop.value, MAX_CATEGORIES - seen.size, (item) => {
			if (item.length <= 1024 && !seen.has(item)) {
				seen.add(item);
				categories[item] = true;
			}
		});
		if (seen.size >= MAX_CATEGORIES) break;
	}
	return categories;
}

type RdateValue = { startMs: number; endMs?: number; rawStart: string };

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
		out.push(endMs !== undefined ? { startMs: start.date.getTime(), endMs, rawStart: startText } : { startMs: start.date.getTime(), rawStart: startText });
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
		const organizerSentBy = organizerProp ? decodeMailtoEmail(propParams(organizerProp, "SENT-BY") ?? "") : null;
		const organizerEmail = organizerProp ? propParams(organizerProp, "EMAIL") : undefined;
		ensureOrganizerParticipant(participants, organizer, { name: organizerProp ? propParams(organizerProp, "CN") : undefined, email: organizerEmail ?? undefined, sentBy: organizerSentBy ?? undefined });
	}
	return participants;
}

const ICAL_CONVERTED_NAMES: Record<string, string> = {
	UID: "uid", DTSTAMP: "updated", "LAST-MODIFIED": "updated", CREATED: "created", SEQUENCE: "sequence",
	SUMMARY: "title", DESCRIPTION: "description", LOCATION: "locations", DTSTART: "start", DTEND: "start", DURATION: "start",
	STATUS: "status", CLASS: "privacy", TRANSP: "freeBusyStatus", COLOR: "color", CATEGORIES: "keywords", CONCEPT: "categories",
	RRULE: "recurrenceRule", RDATE: "recurrenceOverrides", EXDATE: "recurrenceOverrides", "RECURRENCE-ID": "recurrenceOverrides",
	ORGANIZER: "organizerCalendarAddress", ATTENDEE: "participants", URL: "links", ATTACH: "links", LINK: "links", IMAGE: "links",
	CONFERENCE: "virtualLocations", "X-APPLE-STRUCTURED-LOCATION": "locations", GEO: "locations", PRIORITY: "priority",
};

function bodyIcalComponent(doc: RawIcsDocument | null, vevents: RawIcsComponent[]): ICalComponent | null {
	if (!doc || !vevents.length) return null;
	const master = vevents.find((component) => !rawProps(component, "RECURRENCE-ID").length) ?? vevents[0]!;
	const properties: unknown[][] = [];
	const components: unknown[][] = [];
	const convertedProperties: Record<string, ICalPropertyObject> = {};
	for (const item of master.items) {
		if (isRawProp(item)) {
			const destination = ICAL_CONVERTED_NAMES[item.name] ?? (isConferenceProperty(item) ? "virtualLocations" : undefined);
			if (!destination) {
				properties.push(rawPropToJCal(item));
				continue;
			}
			const parameters = rawPropParameters(item);
			if (Object.keys(parameters).length) {
				const existing = convertedProperties[destination];
				if (existing) {
					for (const [key, value] of Object.entries(parameters)) if (!(key in existing.parameters!)) existing.parameters![key] = value;
				} else convertedProperties[destination] = icalPropertyObject(item, { parameters: true });
			}
			continue;
		}
		if (isRawComponent(item)) {
			if (item.name === "VALARM") continue;
			components.push(rawComponentToJCal(item));
		}
	}
	const result: ICalComponent = { "@type": "ICalComponent", name: "vevent", properties, components };
	if (Object.keys(convertedProperties).length) result.convertedProperties = convertedProperties;
	return result;
}

type ICalPropertyObject = { "@type": "ICalProperty"; name: string; parameters?: Record<string, string> };

const KNOWN_EVENT_PROPS = new Set([
	"@type", "version", "id", "baseEventId", "uid", "created", "updated", "sequence", "calendarIds", "isOrigin", "isDraft",
	"useDefaultAlerts", "title", "description", "descriptionContentType", "start", "duration", "timeZone", "endTimeZone",
	"showWithoutTime", "recurrenceRule", "recurrenceOverrides", "recurrenceId", "recurrenceIdTimeZone", "status", "privacy",
	"organizerCalendarAddress", "participants", "alerts", "locations", "mainLocationId", "virtualLocations", "color", "keywords",
	"categories", "links", "freeBusyStatus", "priority", "locale", "iCalendar", "method",
]);

const ID_CANDIDATE = /^[A-Za-z0-9_-]{1,255}$/;

function participantCalendarAddress(participant: JscalendarParticipant): string {
	const raw = typeof participant.calendarAddress === "string" && participant.calendarAddress.trim()
		? participant.calendarAddress
		: typeof participant.email === "string" ? participant.email : "";
	return raw ? ensureUri(raw) : "";
}

function normalizedParticipant(participant: JscalendarParticipant): JscalendarParticipant {
	const out = cloneJson(participant) as JscalendarParticipant;
	for (const key of Object.keys(out)) if (DANGEROUS_KEYS.has(key)) delete (out as Record<string, unknown>)[key];
	out["@type"] = "Participant";
	const address = participantCalendarAddress(out);
	if (address && !out.calendarAddress) out.calendarAddress = address;
	return out;
}

function nextParticipantId(used: Set<string>): string {
	let index = 1;
	while (used.has(`p${index}`)) index += 1;
	return `p${index}`;
}

function participantIdByIdentity(map: Record<string, JscalendarParticipant>, identity: string): string | null {
	if (!identity) return null;
	for (const [id, participant] of Object.entries(map)) if (participantIdentity(participant) === identity) return id;
	return null;
}

function mergedParticipant(before: JscalendarParticipant, patch: JscalendarParticipant): JscalendarParticipant {
	const merged = { ...before, ...patch } as JscalendarParticipant;
	// An override answer may repeat the whole participant object, but it never changes an existing address.
	if (typeof before.calendarAddress === "string" && before.calendarAddress) merged.calendarAddress = before.calendarAddress;
	if (typeof before.email === "string" && before.email) merged.email = before.email;
	return normalizedParticipant(merged);
}

/** The effective participant map of one override: the master map merged with the override entries by identity. */
function effectiveOverrideParticipantsMap(
	master: Record<string, JscalendarParticipant>,
	override: Record<string, JscalendarParticipant> | null | undefined,
): Record<string, JscalendarParticipant> {
	const result: Record<string, JscalendarParticipant> = {};
	for (const [id, participant] of Object.entries(master)) if (isPlainObject(participant)) result[id] = normalizedParticipant(participant);
	const used = new Set(Object.keys(result));
	for (const [candidateId, raw] of Object.entries(override ?? {})) {
		if (!isPlainObject(raw)) continue;
		const participant = normalizedParticipant(raw as JscalendarParticipant);
		const identity = participantIdentity(participant);
		let id = participantIdByIdentity(result, identity);
		if (!id && !identity && Object.hasOwn(result, candidateId)) id = candidateId;
		if (id) {
			result[id] = mergedParticipant(result[id]!, participant);
			continue;
		}
		id = ID_CANDIDATE.test(candidateId) && !used.has(candidateId) ? candidateId : nextParticipantId(used);
		used.add(id);
		result[id] = participant;
	}
	return result;
}

/** Applies a participant patch map onto the previous effective override map, keeping existing addresses and ids. */
function applyOverrideParticipantPatch(
	previous: Record<string, JscalendarParticipant>,
	patch: Record<string, unknown> | null | undefined,
): Record<string, JscalendarParticipant> {
	const result: Record<string, JscalendarParticipant> = {};
	for (const [id, participant] of Object.entries(previous)) result[id] = normalizedParticipant(participant);
	const used = new Set(Object.keys(result));
	for (const [candidateId, raw] of Object.entries(patch ?? {})) {
		if (!isPlainObject(raw)) continue;
		const participant = normalizedParticipant(raw as JscalendarParticipant);
		const identity = participantIdentity(participant);
		if (Object.hasOwn(result, candidateId)) {
			result[candidateId] = mergedParticipant(result[candidateId]!, participant);
			continue;
		}
		const matchId = participantIdByIdentity(result, identity);
		if (matchId) {
			result[matchId] = mergedParticipant(result[matchId]!, participant);
			continue;
		}
		const id = ID_CANDIDATE.test(candidateId) && !used.has(candidateId) ? candidateId : nextParticipantId(used);
		used.add(id);
		result[id] = participant;
	}
	return result;
}

/**
 * The complete effective participant map for an override when it differs from the master, else null. JSCalendar
 * replaces the whole participants map in an override patch, so partial entries are not sent to clients.
 */
function participantsPatch(master: Record<string, JscalendarParticipant>, override: Record<string, JscalendarParticipant>): Record<string, JscalendarParticipant> | null {
	const effective = effectiveOverrideParticipantsMap(master, override);
	return deepEqualJson(effective, master) ? null : effective;
}

function normalizeOverrideParticipantMaps(event: JscalendarEvent, existing?: JscalendarEvent): void {
	if (!isPlainObject(event.recurrenceOverrides)) return;
	const master = isPlainObject(event.participants) ? event.participants as Record<string, JscalendarParticipant> : {};
	for (const [key, rawPatch] of Object.entries(event.recurrenceOverrides)) {
		if (!isPlainObject(rawPatch)) continue;
		const patch = rawPatch as Record<string, unknown>;
		if (!isPlainObject(patch.participants)) continue;
		const existingPatch = existing && isPlainObject(existing.recurrenceOverrides) && isPlainObject(existing.recurrenceOverrides[key])
			? existing.recurrenceOverrides[key] as Record<string, unknown>
			: null;
		const previous = existingPatch && isPlainObject(existingPatch.participants) ? existingPatch.participants as Record<string, JscalendarParticipant> : {};
		patch.participants = applyOverrideParticipantPatch(
			effectiveOverrideParticipantsMap(master, previous),
			patch.participants as Record<string, unknown>,
		);
	}
}

/** The wall-clock LocalDateTime written in an iCalendar DATE/DATE-TIME value, ignoring any DST resolution. */
function rawLocalKeyFromIcs(rawValue: string, allDay: boolean): string | null {
	const value = rawValue.trim().replace(/Z$/i, "");
	const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?$/.exec(value);
	if (!match) return null;
	if (allDay || match[4] === undefined) return `${match[1]}-${match[2]}-${match[3]}T00:00:00`;
	return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`;
}

/**
 * The recurrence key of a date property or value: the body's own local wall time when it names the series zone
 * (including a DST-gap wall time, which must keep matching the rule's local time), otherwise the instant converted
 * to the event zone. This keeps a Melbourne 02:30 occurrence key at 02:30 even though it resolves to 03:30 locally.
 */
function propKeyForEvent(prop: RawIcsProperty, rawValue: string, eventZone: string | null, effectiveZone: string, allDay: boolean, masterTzid: string | null): string | null {
	const rawKey = rawLocalKeyFromIcs(rawValue, allDay);
	if (!rawKey) return null;
	if (allDay) return rawKey;
	const value = rawValue.trim();
	const propTzid = prop.params.TZID?.trim() ?? "";
	if (propTzid) {
		if (masterTzid && propTzid === masterTzid) return rawKey;
		const resolved = resolveIcsTimeZone(propTzid);
		const resolvedEvent = eventZone ? resolveIcsTimeZone(eventZone) : null;
		if (resolved && resolvedEvent && (normalizeTimeZone(resolved) === normalizeTimeZone(resolvedEvent) || (isUtcZoneName(resolved) && isUtcZoneName(resolvedEvent)))) return rawKey;
		if (!resolved && (!eventZone || isUtcZoneName(eventZone))) return rawKey;
	} else if (/Z$/i.test(value)) {
		if (isUtcZoneName(eventZone)) return rawKey;
	} else if (!masterTzid || propTzid === masterTzid) {
		// Floating value in a floating/all-day series, or a property without TZID matching the body's own local time.
		if (!masterTzid || !eventZone) return rawKey;
	}
	const parsed = parseIcsDate(prop, effectiveZone);
	return parsed ? instantToLocalDateTime(parsed.date, effectiveZone) : rawKey;
}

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
	const rowZoneNorm = rowZone ? normalizeTimeZone(rowZone) : null;
	let timeZoneProp: string | null = null;
	let effectiveZone = allDay ? (rowZoneNorm ?? accountZone) : accountZone;
	const bodyStart = !allDay && masterComponent ? firstRawProp(masterComponent, "DTSTART") : undefined;
	const bodyStartValue = bodyStart?.value.trim() ?? "";
	const bodyTzid = bodyStart?.params.TZID?.trim() ?? "";
	const bodyFloating = !!bodyStart && !bodyTzid && !bodyStartValue.endsWith("Z") && !/^\d{8}$/.test(bodyStartValue);
	if (!allDay) {
		if (bodyStart) {
			if (bodyFloating) {
				// The stored body is the source: no TZID and no Z stays floating even though the row carries the account zone.
				timeZoneProp = null;
				effectiveZone = accountZone;
			} else if (bodyTzid) {
				const resolved = resolveIcsTimeZone(bodyTzid);
				if (resolved && isUtcZoneName(resolved)) {
					timeZoneProp = "Etc/UTC";
					effectiveZone = "UTC";
				} else if (resolved) {
					timeZoneProp = validZone(resolved) ?? resolved;
					effectiveZone = timeZoneProp;
				} else {
					// Unknown TZID: preserved in the body; the row fallback zone is the account zone.
					timeZoneProp = null;
					effectiveZone = rowZoneNorm ?? accountZone;
				}
			} else if (bodyStartValue.endsWith("Z")) {
				timeZoneProp = "Etc/UTC";
				effectiveZone = "UTC";
			}
		} else if (rowZone) {
			if (isUtcZoneName(rowZone)) {
				timeZoneProp = "Etc/UTC";
				effectiveZone = "UTC";
			} else {
				timeZoneProp = validZone(rowZone);
				effectiveZone = timeZoneProp ?? accountZone;
			}
		}
	}
	const masterTzidForKeys = masterComponent ? (firstRawProp(masterComponent, "DTSTART")?.params.TZID?.trim() || null) : null;
	const startLocal = allDay ? `${localDateString(startsAt, effectiveZone)}T00:00:00` : localDateTimeString(startsAt, effectiveZone);
	const masterDurationMs = Math.max(0, endsAt.getTime() - startsAt.getTime());
	const masterDurationDays = allDay ? localDaySpan(startsAt, endsAt, effectiveZone) : null;
	const durationOf = (start: Date, end: Date): string => allDay ? formatDurationDays(localDaySpan(start, end, effectiveZone)) : durationBetween(start, end, effectiveZone, false);
	const masterDuration = durationOf(startsAt, endsAt);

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

	const invitationRow = {
		id: master.id,
		organizer: organizerAddress || master.organizer,
		responseStatus: master.responseStatus,
		inviteMessageId: master.inviteMessageId,
		inviteSender: master.inviteSender,
		attendees: master.attendees,
	};
	const isOrigin = (() => {
		if (ownAddresses !== undefined) return calendarEventIsOrigin(invitationRow, ownAddresses);
		const organizer = organizerAddress ? lowerAddress(organizerAddress) : "";
		if (!organizer) return true;
		if (master.inviteSender && lowerAddress(master.inviteSender) === organizer) return false;
		if (master.responseStatus && master.inviteSender) return false;
		return true;
	})();
	const masterAnswer = isOrigin ? null : ownAnswerStatus(master.responseStatus);
	const occurrenceAnswers = isOrigin ? new Map<number, OwnAnswerStatus>() : occurrenceOwnAnswers({
		master: invitationRow,
		overrides: input.davOverrides,
		occurrenceResponses: input.occurrenceResponses,
		ownAddresses,
	});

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
	if (organizerUri) {
		const bodyOrganizer = masterComponent ? firstRawProp(masterComponent, "ORGANIZER") : undefined;
		const organizerSentBy = bodyOrganizer ? decodeMailtoEmail(propParams(bodyOrganizer, "SENT-BY") ?? "") : null;
		ensureOrganizerParticipant(masterParticipants, organizerAddress, {
			name: bodyOrganizer ? propParams(bodyOrganizer, "CN") : undefined,
			email: bodyOrganizer ? propParams(bodyOrganizer, "EMAIL") : undefined,
			sentBy: organizerSentBy ?? undefined,
		});
	}
	applyOwnAnswer(masterParticipants, ownAddresses, masterAnswer);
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
	const relatedTo = parseRelatedToProps(masterComponent);
	if (Object.keys(relatedTo).length) event.relatedTo = relatedTo;

	if (master.location) {
		event.locations = { l1: { "@type": "Location", name: master.location } };
		event.mainLocationId = "l1";
	}

	// Recurrence overrides: exclusions, moved/changed occurrences, DAV override rows, RDATEs and per-occurrence replies.
	const overrides: Record<string, JscalendarPatchObject> = {};
	const overrideKeys = new Set<string>();
	const keyForInstant = (ms: number) => instantToLocalDateTime(new Date(ms), effectiveZone);
	const bodyOverridesByMs = new Map<number, RawIcsComponent>();
	const bodyOverrideKeys = new Map<number, string>();
	for (const component of overrideComponents) {
		const recurrenceProp = firstRawProp(component, "RECURRENCE-ID");
		if (!recurrenceProp) continue;
		const parsed = parseIcsDate(recurrenceProp, effectiveZone);
		if (parsed) {
			const atMs = parsed.date.getTime();
			bodyOverridesByMs.set(atMs, component);
			bodyOverrideKeys.set(atMs, propKeyForEvent(recurrenceProp, recurrenceProp.value.trim(), timeZoneProp, effectiveZone, allDay, masterTzidForKeys) ?? keyForInstant(atMs));
		}
	}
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
		const overrideDuration = durationOf(starts, ends);
		if (moved) patch.start = instantToLocalDateTime(starts, effectiveZone);
		if (overrideDuration !== masterDuration) patch.duration = overrideDuration;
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
		const key = (component ? bodyOverrideKeys.get(atMs) : undefined) ?? keyForInstant(atMs);
		const starts = toDate(row.startsAt) ?? at;
		const ends = toDate(row.endsAt) ?? starts;
		const patch: JscalendarPatchObject = {};
		const moved = starts.getTime() !== atMs;
		const overrideDuration = durationOf(starts, ends);
		if (moved) patch.start = instantToLocalDateTime(starts, effectiveZone);
		if (overrideDuration !== masterDuration) patch.duration = overrideDuration;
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
		if (component) {
			const fromComponent = attendeesFromComponent(component).participants;
			if (Object.keys(fromComponent).length) overrideParticipants = fromComponent;
		} else if (row.participants !== null && row.participants !== undefined) {
			const parsed = safeJson<unknown>(row.participants, null);
			if (isPlainObject(parsed)) overrideParticipants = parsed as Record<string, JscalendarParticipant>;
		}
		if (overrideParticipants) {
			if (!isOrigin) applyOccurrenceOwnAnswer(overrideParticipants, ownAddresses, occurrenceAnswers.get(atMs) ?? null, masterAnswer);
			const patchParticipants = participantsPatch(masterParticipants, overrideParticipants);
			if (patchParticipants) patch.participants = patchParticipants;
		}
		let overrideAlerts: Record<string, JscalendarAlert> | null = null;
		if (component) {
			const parsed = parseValarms(component);
			if (Object.keys(parsed.alerts).length) overrideAlerts = parsed.alerts;
		} else if (row.alerts !== null && row.alerts !== undefined) {
			const parsed = safeJson<unknown>(row.alerts, null);
			if (isPlainObject(parsed)) overrideAlerts = parsed as Record<string, JscalendarAlert>;
		}
		if (overrideAlerts && Object.keys(overrideAlerts).length && JSON.stringify(overrideAlerts) !== JSON.stringify(masterAlerts)) patch.alerts = overrideAlerts;
		if (component) {
			const overrideRelated = parseRelatedToProps(component);
			if (Object.keys(overrideRelated).length && relatedCanonical(overrideRelated) !== relatedCanonical(event.relatedTo)) patch.relatedTo = overrideRelated;
		}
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
		const key = bodyOverrideKeys.get(atMs) ?? keyForInstant(atMs);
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
			const overrideDuration = durationOf(startDate.date, new Date(endMs));
			if (overrideDuration !== masterDuration) patch.duration = overrideDuration;
		}
		const title = firstRawProp(component, "SUMMARY") ? firstPropValue(component, "SUMMARY") : null;
		if (title !== null && title !== (master.title ?? "")) patch.title = title;
		const description = firstRawProp(component, "DESCRIPTION") ? firstPropValue(component, "DESCRIPTION") : null;
		if (description !== null && description !== (master.description ?? "")) patch.description = description;
		const location = firstRawProp(component, "LOCATION") ? firstPropValue(component, "LOCATION") : null;
		if (location !== null && location !== (master.location ?? "")) patch.locations = location ? { l1: { "@type": "Location", name: location } } : {};
		const changedStatus = statusPatch(componentStatus);
		if (changedStatus) patch.status = changedStatus;
		const fromComponent = attendeesFromComponent(component).participants;
		if (Object.keys(fromComponent).length) {
			if (!isOrigin) applyOccurrenceOwnAnswer(fromComponent, ownAddresses, occurrenceAnswers.get(atMs) ?? null, masterAnswer);
			const patchParticipants = participantsPatch(masterParticipants, fromComponent);
			if (patchParticipants) patch.participants = patchParticipants;
		}
		const parsedAlerts = parseValarms(component);
		if (Object.keys(parsedAlerts.alerts).length && JSON.stringify(parsedAlerts.alerts) !== JSON.stringify(masterAlerts)) patch.alerts = parsedAlerts.alerts;
		const componentRelated = parseRelatedToProps(component);
		if (Object.keys(componentRelated).length && relatedCanonical(componentRelated) !== relatedCanonical(event.relatedTo)) patch.relatedTo = componentRelated;
		mergeOverride(key, patch, true);
	}

	if (masterComponent) {
		let rdateCount = 0;
		for (const prop of rawProps(masterComponent, "RDATE")) {
			if (rdateCount >= MAX_OVERRIDES) break;
			for (const value of parseRdateValues(prop, accountZone)) {
				if (rdateCount >= MAX_OVERRIDES) break;
				rdateCount++;
				const key = propKeyForEvent(prop, value.rawStart, timeZoneProp, effectiveZone, allDay, masterTzidForKeys) ?? keyForInstant(value.startMs);
				const rdateDuration = value.endMs !== undefined ? durationOf(new Date(value.startMs), new Date(value.endMs)) : masterDuration;
				const durationPatch = value.endMs !== undefined && rdateDuration !== masterDuration ? { duration: rdateDuration } : {};
				const existing = overrides[key];
				overrides[key] = existing ? { ...durationPatch, ...existing } : durationPatch;
			}
		}
	}

	const excludedMs = new Set<number>();
	const excludedEntries = new Map<string, number>();
	if (masterComponent) {
		let scanned = 0;
		for (const prop of rawProps(masterComponent, "EXDATE")) {
			if (scanned >= MAX_OVERRIDES) break;
			for (const value of prop.value.split(",", MAX_OVERRIDES - scanned)) {
				if (scanned >= MAX_OVERRIDES) break;
				scanned++;
				const parsed = parseIcsDate({ ...prop, value }, effectiveZone);
				if (!parsed) continue;
				const atMs = parsed.date.getTime();
				const key = propKeyForEvent(prop, value, timeZoneProp, effectiveZone, allDay, masterTzidForKeys) ?? keyForInstant(atMs);
				excludedMs.add(atMs);
				excludedEntries.set(key, atMs);
			}
			if (excludedMs.size >= MAX_OVERRIDES * 2) break;
		}
	}
	for (const ms of parseExcludedOccurrences(master.excludedOccurrences)) {
		if (excludedMs.has(ms) || bodyOverridesByMs.has(ms)) continue;
		excludedMs.add(ms);
		excludedEntries.set(keyForInstant(ms), ms);
	}
	for (const key of excludedEntries.keys()) {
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
		const statusValue = String(row.status ?? "").toLowerCase();
		const normalized = PARTSTAT_FROM_ICS[String(row.status ?? "").toUpperCase()] ?? (["needs-action", "accepted", "declined", "tentative", "delegated"].includes(statusValue) ? statusValue : null);
		if (!normalized) continue;
		const target = overrides[key] ?? {};
		const existingParticipants = isPlainObject(target.participants)
			? effectiveOverrideParticipantsMap(masterParticipants, target.participants as Record<string, JscalendarParticipant>) as unknown as Record<string, unknown>
			: cloneJson(masterParticipants) as unknown as Record<string, unknown>;
		let participantId: string | null = null;
		for (const pool of [existingParticipants, masterParticipants] as Record<string, JscalendarParticipant>[]) {
			for (const [id, participant] of Object.entries(pool)) {
				const email = participantIdentity(participant);
				if (email && email === guest) {
					participantId = id;
					break;
				}
			}
			if (participantId) break;
		}
		if (!participantId) continue;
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

	if (master.useCalendarColor !== true) {
		const bodyColor = masterComponent ? firstPropValue(masterComponent, "COLOR") : "";
		const rowColor = master.color ?? null;
		const color = bodyColor && (!rowColor || rowColor === "blue") ? bodyColor : rowColor;
		if (color) event.color = color;
	}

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
				if (isPlainObject(value) && Object.values(value).every((flag) => flag === true)) event.categories = cloneJson(value) as JscalendarEvent["categories"];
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
		if (Object.keys(categories).length) event.categories = categories;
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
	// Like calendar-parse.ts: a floating, all-day or unknown-TZID time is stored in the account zone; UTC stays Etc/UTC.
	let timeZone: string | null = accountZone;
	if (!allDay) {
		const tzid = startProp?.params.TZID?.trim();
		const value = startProp?.value.trim() ?? "";
		if (tzid) {
			const resolved = resolveIcsTimeZone(tzid);
			if (resolved && isUtcZoneName(resolved)) timeZone = "Etc/UTC";
			else if (resolved) timeZone = validZone(resolved) ?? resolved;
			else timeZone = accountZone;
		} else if (value.endsWith("Z")) timeZone = "Etc/UTC";
		else timeZone = accountZone;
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
	if (organizerAddress) {
		const organizerSentBy = organizerProperty ? decodeMailtoEmail(propParams(organizerProperty, "SENT-BY") ?? "") : null;
		ensureOrganizerParticipant(participants, organizerAddress, { name: organizerName, email: organizerProperty ? propParams(organizerProperty, "EMAIL") : undefined, sentBy: organizerSentBy ?? undefined });
	}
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
	if (Object.keys(categories).length) extra.categories = categories;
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
	if (typeof body !== "string" || body.length > MAX_CALENDAR_EVENT_BYTES) return { error: "max-instances" };
	const doc = parseRawCalendar(body);
	if (!doc) return { error: "valid-calendar-object-resource" };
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
	if (typeof body !== "string" || body.length > MAX_CALENDAR_EVENT_BYTES) return [];
	const doc = parseRawCalendar(body);
	if (!doc) return [];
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
	const account = normalizeTimeZone(accountZone);
	if (allDay) {
		const startMidnight = new Date(Date.UTC(startFields.getUTCFullYear(), startFields.getUTCMonth(), startFields.getUTCDate()));
		const days = Math.max(1, parts.days);
		const startsAt = dateFromZonedFields(startMidnight, account);
		const endMidnight = new Date(startMidnight.getTime() + days * DAY_MS);
		const endsAt = dateFromZonedFields(endMidnight, account);
		// Rule: rows store a concrete zone for every series; floating and all-day rows keep the account zone at write time.
		return { allDay: true, startLocal, endLocal: `${localDateFields(endMidnight)}T00:00:00`, startsAt, endsAt, timeZoneRow: account, effectiveZone: account, durationParts: { negative: false, days, ms: 0 } };
	}
	const zoneValue = typeof event.timeZone === "string" ? event.timeZone : null;
	if (!zoneValue) {
		const startsAt = dateFromZonedFields(startFields, account);
		const endFields = wallAdd(startFields, parts);
		const endsAt = dateFromZonedFields(endFields, account);
		return { allDay: false, startLocal, endLocal: `${localDateFields(endFields)}T${timeFields(endFields)}`, startsAt, endsAt, timeZoneRow: account, effectiveZone: account, durationParts: parts };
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
			if (!segments || isIgnoredOverridePath(segments)) continue;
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
	const previousMasterRaw = input.master.participants ? safeJson<unknown>(input.master.participants, null) : null;
	const newMasterIdentities = participantIdentityMap(masterParticipants);
	const removedGuests = new Set<string>();
	if (isPlainObject(previousMasterRaw)) {
		for (const participant of Object.values(previousMasterRaw as Record<string, JscalendarParticipant>)) {
			const identity = participantIdentity(participant);
			if (identity && !newMasterIdentities.has(identity)) removedGuests.add(identity);
		}
	} else {
		const oldAttendees = safeJson<unknown>(input.master.attendees, []);
		if (Array.isArray(oldAttendees)) {
			for (const value of oldAttendees) {
				if (typeof value !== "string" || !value.trim()) continue;
				const identity = lowerAddress(value);
				if (identity && !newMasterIdentities.has(identity)) removedGuests.add(identity);
			}
		}
	}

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
		const explicitFields = Object.keys(patch).filter((key) => key !== "participants");
		let droppedGuestParticipant = false;
		if (removedGuests.size && isPlainObject(patch.participants)) {
			const filtered: Record<string, unknown> = {};
			for (const [participantId, value] of Object.entries(patch.participants)) {
				const identity = isPlainObject(value) ? participantIdentity(value as JscalendarParticipant) : null;
				if (identity && removedGuests.has(identity)) droppedGuestParticipant = true;
				else filtered[participantId] = value;
			}
			patch.participants = filtered;
		}
		const startsAtMs = typeof patch.start === "string" ? localDateTimeToInstant(patch.start, effectiveZone)?.getTime() ?? ms : ms;
		const patchDuration = typeof patch.duration === "string" ? parseDurationParts(patch.duration) : null;
		const durationParts = patchDuration && !patchDuration.negative ? patchDuration : times.durationParts;
		const startsAt = new Date(startsAtMs);
		const endsAt = addDurationToInstant(startsAt, durationParts, effectiveZone, times.allDay);
		const hasParticipants = isPlainObject(patch.participants) && Object.keys(patch.participants).length > 0;
		const hasStatus = typeof patch.status === "string";
		const hasAlerts = hasOwn(patch, "alerts");

		const title = typeof patch.title === "string" ? patch.title : masterTitle;
		const description = typeof patch.description === "string" ? patch.description : masterDescription;
		const location = hasOwn(patch, "locations") ? locationsName(patch.locations, patch.mainLocationId ?? event.mainLocationId) ?? "" : masterLocation;
		const existingRow = existingDav.get(ms);
		const previousParticipantsRaw = existingRow?.participants ? safeJson<unknown>(existingRow.participants, null) : null;
		const previousEffective = cloneJson(effectiveOverrideParticipantsMap(masterParticipants, isPlainObject(previousParticipantsRaw) ? previousParticipantsRaw as Record<string, JscalendarParticipant> : null)) as Record<string, JscalendarParticipant>;
		for (const participantId of Object.keys(previousEffective)) {
			const identity = participantIdentity(previousEffective[participantId]!);
			if (identity && removedGuests.has(identity)) delete previousEffective[participantId];
		}
		// The occurrence's own answers override the series answer for comparing a new answer.
		for (const existingResponse of existingResponses.values()) {
			if (Number(existingResponse.occurrenceMs) !== ms) continue;
			const guest = lowerAddress(existingResponse.guest);
			if (removedGuests.has(guest)) continue;
			const status = normalizePartstat(existingResponse.status);
			if (!status) continue;
			for (const participant of Object.values(previousEffective)) {
				if (participantIdentity(participant) !== guest) continue;
				participant.participationStatus = status;
				break;
			}
		}
		const participants = hasParticipants ? applyOverrideParticipantPatch(previousEffective, patch.participants as Record<string, unknown>) : cloneJson(masterParticipants);
		for (const participantId of Object.keys(participants)) {
			const identity = participantIdentity(participants[participantId]!);
			if (identity && removedGuests.has(identity)) delete participants[participantId];
		}
		const listedAddresses = new Set<string>();
		for (const participant of Object.values(participants)) {
			const address = participant.email ? lowerAddress(participant.email) : participant.calendarAddress ? lowerAddress(participant.calendarAddress) : "";
			if (address) listedAddresses.add(address);
		}
		for (const [responseKey, existingResponse] of existingResponses) {
			if (Number(existingResponse.occurrenceMs) !== ms) continue;
			const guest = lowerAddress(existingResponse.guest);
			if (removedGuests.has(guest)) continue;
			if (listedAddresses.has(guest)) responseOut.set(responseKey, existingResponse);
		}
		if (hasParticipants) {
			for (const participantId of new Set([...Object.keys(previousEffective), ...Object.keys(participants)])) {
				const participant = participants[participantId];
				if (!participant || typeof participant.participationStatus !== "string") continue;
				const status = normalizePartstat(participant.participationStatus);
				if (!status) continue;
				const before = previousEffective[participantId];
				const beforeStatus = before && typeof before.participationStatus === "string" ? normalizePartstat(before.participationStatus) : null;
				const email = participant.email ? lowerAddress(participant.email) : participant.calendarAddress ? lowerAddress(participant.calendarAddress) : "";
				if (!email) continue;
				const responseKey = `${ms}:${email}`;
				const previous = existingResponses.get(responseKey);
				if (before && beforeStatus === status) {
					if (previous) responseOut.set(responseKey, previous);
					continue;
				}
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
		const hasResponseRowsForMs = [...responseOut.values()].some((row) => Number(row.occurrenceMs) === ms);
		const participantsDifferFromMaster = (() => {
			let count = 0;
			for (const participant of Object.values(participants)) {
				const identity = participantIdentity(participant);
				if (!identity) continue;
				count++;
				const masterParticipant = newMasterIdentities.get(identity);
				if (!masterParticipant || !jsonEqual(masterParticipant, participant)) return true;
			}
			return count !== newMasterIdentities.size;
		})();
		if (removedGuests.size && droppedGuestParticipant) {
			if (!participantsDifferFromMaster && explicitFields.length === 0 && !hasResponseRowsForMs) {
				delete overrides[key];
				continue;
			}
			overrides[key] = patch as JscalendarPatchObject;
		}
		const isRdateLike = !hasOwn(patch, "start") && !hasOwn(patch, "title") && !hasOwn(patch, "description") && !hasOwn(patch, "locations") && !hasStatus && !hasParticipants && !hasAlerts;
		if (!isRdateLike) excluded.add(ms);
		const needsDav = existingDav.has(ms) || masterIsDav || hasStatus || hasParticipants || hasAlerts;
		const legacyParticipants = existingRow ? overrideOwnParticipants(masterParticipants, participants, existingRow) : participants;
		const legacy = legacyFromParticipants(legacyParticipants, organizerAddress);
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

type DateLineOpts = { preserveUnknownTzid?: boolean; preserveTzid?: boolean; tzidOverride?: string };

export function deepEqualJson(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a === null || b === null || a === undefined || b === undefined || typeof a !== "object" || typeof b !== "object") return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		return a.every((value, index) => deepEqualJson(value, b[index]));
	}
	const left = a as Record<string, unknown>;
	const right = b as Record<string, unknown>;
	const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
	for (const key of keys) {
		if (!Object.hasOwn(left, key) || !Object.hasOwn(right, key)) return false;
		if (!deepEqualJson(left[key], right[key])) return false;
	}
	return true;
}

function jsonEqual(a: unknown, b: unknown): boolean {
	return deepEqualJson(a ?? null, b ?? null);
}

function eventZoneOf(event: JscalendarEvent): string | null {
	return typeof event.timeZone === "string" && event.timeZone.trim() ? event.timeZone.trim() : null;
}

function isUtcZoneValue(zone: string | null | undefined): boolean {
	return !!zone && isUtcZoneName(zone);
}

function rawItemIndex(comp: RawIcsComponent, item: RawIcsComponent["items"][number]): number {
	return comp.items.indexOf(item);
}

function replaceRawItem(comp: RawIcsComponent, oldItem: RawIcsComponent["items"][number], newItem: RawIcsComponent["items"][number]): void {
	const index = rawItemIndex(comp, oldItem);
	if (index >= 0) comp.items[index] = newItem;
}

function removeRawItem(comp: RawIcsComponent, item: RawIcsComponent["items"][number]): void {
	const index = rawItemIndex(comp, item);
	if (index >= 0) comp.items.splice(index, 1);
}

function insertPropBeforeChildren(comp: RawIcsComponent, prop: RawIcsProperty): void {
	const index = comp.items.findIndex((item) => isRawComponent(item));
	comp.items.splice(index < 0 ? comp.items.length : index, 0, prop);
}

function insertPropAfter(comp: RawIcsComponent, prop: RawIcsProperty, names: string[]): void {
	let index = -1;
	for (let i = 0; i < comp.items.length; i++) {
		const item = comp.items[i];
		if (isRawProp(item) && names.includes(item.name)) index = i;
	}
	if (index >= 0) comp.items.splice(index + 1, 0, prop);
	else insertPropBeforeChildren(comp, prop);
}

function setTextProp(comp: RawIcsComponent, name: string, value: string | null | undefined, eol: string, escape = true): void {
	const text = value ?? "";
	if (!text) {
		removeRawProps(comp, [name]);
		return;
	}
	const raw = escape ? escapeIcsText(text) : text;
	const existing = firstRawProp(comp, name);
	if (existing) {
		if (existing.value !== raw) replaceRawItem(comp, existing, editRawProp(existing, { value: raw }, eol));
		return;
	}
	insertPropBeforeChildren(comp, makeRawProp(name, {}, raw, eol));
}

/** Sets a property value while preserving the existing line's parameters; adds the line only when value is given. */
function setRawValueProp(comp: RawIcsComponent, name: string, value: string | null | undefined, eol: string, removeOnEmpty = false): void {
	const existing = firstRawProp(comp, name);
	if (value === null || value === undefined || (value === "" && removeOnEmpty)) {
		if (existing && removeOnEmpty) removeRawProps(comp, [name]);
		return;
	}
	if (existing) {
		if (existing.value !== value) replaceRawItem(comp, existing, editRawProp(existing, { value }, eol));
		return;
	}
	insertPropBeforeChildren(comp, makeRawProp(name, {}, value, eol));
}

function formattedDateValue(local: string, allDay: boolean, zone: string | null): string {
	if (allDay) return local.slice(0, 10).replace(/-/g, "");
	const compact = compactLocal(local.slice(0, 19));
	return zone && isUtcZoneName(zone) ? `${compact}Z` : compact;
}

function sameZoneName(left: string, right: string): boolean {
	if (left === right) return true;
	if (isUtcZoneName(left) && isUtcZoneName(right)) return true;
	const leftResolved = resolveIcsTimeZone(left);
	const rightResolved = resolveIcsTimeZone(right);
	if (!leftResolved || !rightResolved) return false;
	return normalizeTimeZone(leftResolved) === normalizeTimeZone(rightResolved) || (isUtcZoneName(leftResolved) && isUtcZoneName(rightResolved));
}

function datePropParamsFor(existing: RawIcsProperty | undefined, allDay: boolean, zone: string | null, opts: DateLineOpts): Record<string, string | null | undefined> {
	const changes: Record<string, string | null | undefined> = {};
	const existingValue = existing?.params.VALUE?.trim().toUpperCase();
	const existingTzid = existing?.params.TZID?.trim();
	if (allDay) {
		if (existingValue !== "DATE") changes.VALUE = "DATE";
		if (existingTzid !== undefined) changes.TZID = null;
		return changes;
	}
	if (existingValue === "DATE") changes.VALUE = null;
	if (zone && isUtcZoneName(zone)) {
		if (existingTzid !== undefined) changes.TZID = null;
		return changes;
	}
	const desiredTzid = opts.tzidOverride ?? zone ?? null;
	if (desiredTzid) {
		if (existingTzid !== desiredTzid) {
			const preserveRaw = opts.preserveTzid && existingTzid !== undefined && sameZoneName(existingTzid, desiredTzid);
			if (!preserveRaw) changes.TZID = quoteParam(desiredTzid);
		}
		return changes;
	}
	if (existingTzid !== undefined) {
		if (opts.preserveUnknownTzid && !resolveIcsTimeZone(existingTzid)) return changes;
		changes.TZID = null;
	}
	return changes;
}

function updateDateProp(comp: RawIcsComponent, name: string, local: string, allDay: boolean, zone: string | null, eol: string, opts: DateLineOpts = {}): void {
	const value = formattedDateValue(local, allDay, zone);
	const existing = firstRawProp(comp, name);
	if (existing) {
		const changes = datePropParamsFor(existing, allDay, zone, opts);
		const hasParamChange = Object.values(changes).some((entry) => entry !== undefined);
		if (existing.value === value && !hasParamChange) return;
		replaceRawItem(comp, existing, editRawProp(existing, { params: changes, ...(existing.value !== value ? { value } : {}) }, eol));
		return;
	}
	const params: Record<string, string> = {};
	if (allDay) params.VALUE = "DATE";
	else if (zone && !isUtcZoneName(zone)) params.TZID = opts.tzidOverride ?? zone;
	else if (!zone && opts.tzidOverride) params.TZID = opts.tzidOverride;
	insertPropBeforeChildren(comp, makeRawProp(name, params, value, eol));
}

function makeEventDateProp(name: string, local: string, event: JscalendarEvent, allDay: boolean, eol: string, tzidOverride?: string): RawIcsProperty {
	if (!allDay && tzidOverride) return makeRawProp(name, { TZID: tzidOverride }, compactLocal(local.slice(0, 19)), eol);
	return makeDateProp(name, local, event, allDay, eol);
}

function updateEventDateLines(
	comp: RawIcsComponent, event: JscalendarEvent, times: EventTimes, eol: string,
	flags: { startChanged: boolean; durationChanged: boolean; zoneChanged: boolean; allDayChanged: boolean },
	opts: DateLineOpts = {},
): void {
	const zone = eventZoneOf(event);
	const touchStart = flags.startChanged || flags.zoneChanged || flags.allDayChanged;
	const touchEnd = flags.startChanged || flags.durationChanged || flags.zoneChanged || flags.allDayChanged;
	if (touchStart) updateDateProp(comp, "DTSTART", times.startLocal, times.allDay, zone, eol, opts);
	const durationProp = firstRawProp(comp, "DURATION");
	const endProp = firstRawProp(comp, "DTEND");
	if (durationProp && !endProp) {
		if (flags.durationChanged || flags.allDayChanged || flags.startChanged) {
			const value = (typeof event.duration === "string" && event.duration ? event.duration : allDayDurationText(times)).toUpperCase();
			if (durationProp.value !== value) replaceRawItem(comp, durationProp, editRawProp(durationProp, { value }, eol));
		}
		return;
	}
	if (touchEnd) updateDateProp(comp, "DTEND", times.endLocal, times.allDay, zone, eol, opts);
}

function allDayDurationText(times: EventTimes): string {
	return times.allDay ? formatDurationDays(Math.max(1, times.durationParts.days)) : formatNominalDuration(times.durationParts.days, times.durationParts.ms);
}

type ParticipantParamSpec = { value: unknown; raw: string | null };

function participantMappedParams(participant: JscalendarParticipant, address: string): Record<string, ParticipantParamSpec> {
	const email = typeof participant.email === "string" ? participant.email.trim() : "";
	const emailExplicit = email && lowerAddress(email) !== lowerAddress(stripMailto(address)) ? email : undefined;
	const status = typeof participant.participationStatus === "string" ? participant.participationStatus : "needs-action";
	const delegated = (key: "delegatedFrom" | "delegatedTo" | "memberOf"): string[] | undefined => {
		const map = participant[key];
		if (!isPlainObject(map)) return undefined;
		const values = Object.keys(map).filter((item) => map[item] === true).sort();
		return values.length ? values : undefined;
	};
	const sentBy = typeof participant.sentBy === "string" && participant.sentBy ? participant.sentBy : undefined;
	const delegatedFrom = delegated("delegatedFrom");
	const delegatedTo = delegated("delegatedTo");
	const memberOf = delegated("memberOf");
	const kind = typeof participant.kind === "string" && KIND_TO_ICS[participant.kind] ? KIND_TO_ICS[participant.kind] : undefined;
	const role = typeof participant.role === "string" && ROLE_TO_ICS[participant.role] ? ROLE_TO_ICS[participant.role] : undefined;
	const partstat = PARTSTAT_TO_ICS[status] ?? "NEEDS-ACTION";
	return {
		CN: { value: typeof participant.name === "string" && participant.name ? participant.name : undefined, raw: typeof participant.name === "string" && participant.name ? quoteParam(participant.name) : null },
		EMAIL: { value: emailExplicit, raw: emailExplicit ? quoteParam(emailExplicit) : null },
		CUTYPE: { value: kind, raw: kind ?? null },
		ROLE: { value: role, raw: role ?? null },
		PARTSTAT: { value: partstat, raw: partstat },
		RSVP: { value: typeof participant.expectReply === "boolean" ? participant.expectReply : undefined, raw: typeof participant.expectReply === "boolean" ? (participant.expectReply ? "TRUE" : "FALSE") : null },
		"OWNER": { value: participant.isOwner === true ? true : undefined, raw: participant.isOwner === true ? "TRUE" : null },
		"SENT-BY": { value: sentBy, raw: sentBy ? quoteParam(mailtoUri(sentBy)) : null },
		"DELEGATED-FROM": { value: delegatedFrom, raw: delegatedFrom ? quoteParam(delegatedFrom.join(",")) : null },
		"DELEGATED-TO": { value: delegatedTo, raw: delegatedTo ? quoteParam(delegatedTo.join(",")) : null },
		"MEMBER": { value: memberOf, raw: memberOf ? quoteParam(memberOf.join(",")) : null },
	};
}

function updateParticipantProp(prop: RawIcsProperty, oldParticipant: JscalendarParticipant, newParticipant: JscalendarParticipant, eol: string): RawIcsProperty {
	const oldFields = participantMappedParams(oldParticipant, prop.value);
	const newFields = participantMappedParams(newParticipant, prop.value);
	const changes: Record<string, string | null> = {};
	for (const param of Object.keys(newFields)) {
		const before = oldFields[param]?.value;
		const after = newFields[param]?.value;
		if (jsonEqual(before, after)) continue;
		changes[param] = newFields[param]?.raw ?? null;
	}
	if (!Object.keys(changes).length) return prop;
	return editRawProp(prop, { params: changes }, eol);
}

function participantLineProp(participant: JscalendarParticipant, address: string, eol: string): RawIcsProperty {
	const fields = participantMappedParams(participant, address);
	const params: Record<string, string> = {};
	for (const [param, spec] of Object.entries(fields)) {
		if (spec.value === undefined || spec.value === null) continue;
		let value: string;
		if (param === "SENT-BY") value = mailtoUri(String(spec.value));
		else if (["OWNER", "RSVP", "PARTSTAT", "CUTYPE", "ROLE"].includes(param)) value = spec.raw ?? String(spec.value);
		else if (Array.isArray(spec.value)) value = spec.value.join(",");
		else value = String(spec.value);
		params[param] = value;
	}
	return makeRawProp("ATTENDEE", params, ensureUri(address), eol);
}

function isOrganizerOnlyParticipant(participant: JscalendarParticipant, address: string, organizerAddress: string | null): boolean {
	if (!organizerAddress || lowerAddress(stripMailto(organizerAddress)) !== lowerAddress(stripMailto(address))) return false;
	const extra = Object.keys(participant).filter((key) => !["@type", "calendarAddress", "email", "name", "sentBy", "isOwner"].includes(key));
	return !extra.length;
}

function participantIdentityMap(participants: Record<string, JscalendarParticipant> | null | undefined): Map<string, JscalendarParticipant> {
	const map = new Map<string, JscalendarParticipant>();
	if (!participants) return map;
	for (const participant of Object.values(participants)) {
		if (!isPlainObject(participant)) continue;
		const identity = participantIdentity(participant);
		if (identity && !map.has(identity)) map.set(identity, participant);
	}
	return map;
}

function participantPropsByIdentity(comp: RawIcsComponent): Map<string, RawIcsProperty[]> {
	const map = new Map<string, RawIcsProperty[]>();
	for (const prop of rawProps(comp, "ATTENDEE")) {
		const identity = lowerAddress(prop.value);
		const list = map.get(identity) ?? [];
		list.push(prop);
		map.set(identity, list);
	}
	return map;
}

function applyParticipantLines(
	comp: RawIcsComponent, oldMapIn: Record<string, JscalendarParticipant> | null | undefined, newMapIn: Record<string, JscalendarParticipant> | null | undefined,
	eol: string, organizerAddress: string | null, opts: { addIdentities?: Set<string> | "all"; removeMissing?: boolean },
): void {
	const oldByIdentity = participantIdentityMap(oldMapIn);
	const newByIdentity = participantIdentityMap(newMapIn);
	const oldKeys = new Set(oldByIdentity.keys());
	for (const [identity, newParticipant] of newByIdentity) {
		const props = participantPropsByIdentity(comp).get(identity);
		if (props && props.length) {
			const oldParticipant = oldByIdentity.get(identity);
			for (const prop of props) {
				const baseline = oldParticipant ?? parseAttendee(prop);
				const updated = updateParticipantProp(prop, baseline, newParticipant, eol);
				if (updated !== prop) replaceRawItem(comp, prop, updated);
			}
			continue;
		}
		const allowed = opts.addIdentities === "all" || !!opts.addIdentities?.has(identity);
		if (!allowed) continue;
		const address = participantAddress(newParticipant);
		if (!address) continue;
		if (isOrganizerOnlyParticipant(newParticipant, address, organizerAddress)) continue;
		insertPropAfter(comp, participantLineProp(newParticipant, address, eol), ["ATTENDEE", "ORGANIZER"]);
	}
	if (opts.removeMissing) {
		const propsByIdentity = participantPropsByIdentity(comp);
		for (const [identity, props] of propsByIdentity) {
			if (newByIdentity.has(identity) || !oldKeys.has(identity)) continue;
			for (const prop of props) removeRawItem(comp, prop);
		}
	}
}

function valarmEntriesOf(comp: RawIcsComponent): { key: string; component: RawIcsComponent }[] {
	const used = new Set<string>();
	return rawChildren(comp, "VALARM").map((component, index) => ({ key: valarmKeyOf(component, index, used), component }));
}

function alertTriggerCanonical(alert: JscalendarAlert): string {
	const trigger = alert.trigger;
	if (!isPlainObject(trigger)) return "";
	if (trigger["@type"] === "OffsetTrigger") return `offset|${String(trigger.offset ?? "").toUpperCase()}|${trigger.relativeTo === "end" ? "end" : "start"}`;
	if (trigger["@type"] === "AbsoluteTrigger") return `abs|${String(trigger.when ?? "")}`;
	return `unknown|${String(trigger.value ?? "")}`;
}

function alertRelatedCanonical(alert: JscalendarAlert): string {
	if (!isPlainObject(alert.relatedTo)) return "";
	const out: Record<string, string[]> = {};
	for (const [target, relation] of Object.entries(alert.relatedTo)) {
		if (!isPlainObject(relation)) continue;
		out[target] = isPlainObject(relation.relation) ? Object.keys(relation.relation).filter((type) => relation.relation![type] === true).sort() : [];
	}
	return JSON.stringify(out);
}

function applyAlertDiffToValarm(valarm: RawIcsComponent, oldAlert: JscalendarAlert, newAlert: JscalendarAlert, eol: string): void {
	const oldAction = typeof oldAlert.action === "string" ? oldAlert.action : "display";
	const newAction = typeof newAlert.action === "string" ? newAlert.action : "display";
	if (oldAction !== newAction) {
		const value = newAction.toUpperCase();
		const existing = firstRawProp(valarm, "ACTION");
		if (existing) {
			if (existing.value !== value) replaceRawItem(valarm, existing, editRawProp(existing, { value }, eol));
		} else insertPropBeforeChildren(valarm, makeRawProp("ACTION", {}, value, eol));
	}
	if (alertTriggerCanonical(oldAlert) !== alertTriggerCanonical(newAlert)) {
		const trigger = isPlainObject(newAlert.trigger) ? newAlert.trigger : {};
		const existing = firstRawProp(valarm, "TRIGGER");
		let value = "";
		const params: Record<string, string | null | undefined> = {};
		if (trigger["@type"] === "AbsoluteTrigger" && typeof trigger.when === "string") {
			const when = parseUtcDateTime(trigger.when);
			if (when) value = formatIcsUtc(when);
			params.VALUE = "DATE-TIME";
			params.RELATED = null;
		} else if (trigger["@type"] === "OffsetTrigger" && typeof trigger.offset === "string") {
			value = trigger.offset.toUpperCase();
			params.VALUE = null;
			params.RELATED = trigger.relativeTo === "end" ? "END" : null;
		} else if (typeof trigger.value === "string") {
			value = trigger.value;
		}
		if (existing) replaceRawItem(valarm, existing, editRawProp(existing, { params, ...(value ? { value } : {}) }, eol));
		else insertPropAfter(valarm, makeRawProp("TRIGGER", {}, value, eol), ["ACTION"]);
	}
	const oldAck = typeof oldAlert.acknowledged === "string" ? oldAlert.acknowledged : "";
	const newAck = typeof newAlert.acknowledged === "string" ? newAlert.acknowledged : "";
	if (oldAck !== newAck) {
		const existing = firstRawProp(valarm, "ACKNOWLEDGED");
		if (newAck) {
			const when = parseUtcDateTime(newAck);
			if (when) {
				const value = formatIcsUtc(when);
				if (existing) {
					if (existing.value !== value) replaceRawItem(valarm, existing, editRawProp(existing, { value }, eol));
				} else insertPropAfter(valarm, makeRawProp("ACKNOWLEDGED", {}, value, eol), ["TRIGGER"]);
			}
		} else if (existing) removeRawProps(valarm, ["ACKNOWLEDGED"]);
	}
	if (alertRelatedCanonical(oldAlert) !== alertRelatedCanonical(newAlert)) {
		removeRawProps(valarm, ["RELATED-TO"]);
		const relatedTo = isPlainObject(newAlert.relatedTo) ? newAlert.relatedTo : {};
		const additions: RawIcsProperty[] = [];
		for (const [target, relation] of Object.entries(relatedTo)) {
			if (!isPlainObject(relation)) continue;
			const types = isPlainObject(relation.relation) ? Object.keys(relation.relation).filter((type) => relation.relation![type] === true) : [];
			if (!types.length) additions.push(makeRawProp("RELATED-TO", {}, target, eol));
			else for (const type of types) additions.push(makeRawProp("RELATED-TO", { RELTYPE: type.toUpperCase() }, target, eol));
		}
		let insertAt = valarm.items.length;
		for (let index = valarm.items.length - 1; index >= 0; index--) {
			const item = valarm.items[index];
			if (isRawComponent(item)) insertAt = index;
			else break;
		}
		valarm.items.splice(insertAt, 0, ...additions);
	}
}

function applyAlertsToComponent(comp: RawIcsComponent, oldAlertsIn: unknown, newAlertsIn: unknown, title: string, eol: string): void {
	const oldAlerts = isPlainObject(oldAlertsIn) ? oldAlertsIn : {};
	const newAlerts = isPlainObject(newAlertsIn) ? newAlertsIn : {};
	if (jsonEqual(oldAlerts, newAlerts)) return;
	const existingEntries = valarmEntriesOf(comp);
	const byKey = new Map(existingEntries.map((entry) => [entry.key, entry.component]));
	const intended = new Map<RawIcsComponent, string>();
	const additions: RawIcsComponent[] = [];
	for (const [key, rawAlert] of Object.entries(newAlerts)) {
		if (!isPlainObject(rawAlert)) continue;
		const newAlert = rawAlert as JscalendarAlert;
		let valarm = byKey.get(key);
		if (valarm) {
			byKey.delete(key);
			const oldAlert = isPlainObject(oldAlerts[key]) ? oldAlerts[key] as JscalendarAlert : newAlert;
			applyAlertDiffToValarm(valarm, oldAlert, newAlert, eol);
		} else {
			valarm = alertToValarm(newAlert, key, title, eol);
			additions.push(valarm);
		}
		intended.set(valarm, key);
	}
	for (const valarm of byKey.values()) {
		removeRawItem(comp, valarm);
		intended.delete(valarm);
	}
	if (additions.length) {
		let insertAt = -1;
		for (let index = 0; index < comp.items.length; index++) {
			const item = comp.items[index];
			if (isRawComponent(item) && item.name === "VALARM") insertAt = index + 1;
		}
		if (insertAt < 0) insertAt = comp.items.length;
		comp.items.splice(insertAt, 0, ...additions);
	}
	// Keep the alert id mapping stable when earlier alarms were removed and fallback keys shifted.
	const used = new Set<string>();
	let index = 0;
	for (const item of comp.items) {
		if (!isRawComponent(item) || item.name !== "VALARM") continue;
		const expected = intended.get(item);
		const current = valarmKeyOf(item, index, used);
		index++;
		if (expected && expected !== current) {
			const jsid = firstRawProp(item, "JSID");
			if (jsid) replaceRawItem(item, jsid, editRawProp(jsid, { value: expected }, eol));
			else insertPropAfter(item, makeRawProp("JSID", {}, expected, eol), ["UID", "ACTION"]);
		}
	}
}

function parseRelatedToProps(component: RawIcsComponent | undefined): Record<string, { "@type": "Relation"; relation?: Record<string, boolean> }> {
	const related: Record<string, { "@type": "Relation"; relation?: Record<string, boolean> }> = {};
	if (!component) return related;
	for (const prop of rawProps(component, "RELATED-TO")) {
		if (Object.keys(related).length >= 500) break;
		const target = propText(prop);
		if (!target) continue;
		const rel = related[target] ?? { "@type": "Relation" };
		const reltypes = propParams(prop, "RELTYPE");
		if (reltypes) {
			const relation = rel.relation ?? {};
			for (const type of reltypes.split(",")) {
				const normalized = type.trim().toLowerCase();
				if (normalized) relation[normalized] = true;
			}
			if (Object.keys(relation).length) rel.relation = relation;
		}
		related[target] = rel;
	}
	return related;
}

function relatedCanonical(map: unknown): string {
	if (!isPlainObject(map)) return "";
	const out: Record<string, string[]> = {};
	for (const [target, relation] of Object.entries(map)) {
		if (!isPlainObject(relation)) continue;
		out[target] = isPlainObject(relation.relation) ? Object.keys(relation.relation).filter((type) => relation.relation![type] === true).sort() : [];
	}
	return JSON.stringify(out);
}

function applyRelatedToDiff(comp: RawIcsComponent, oldMapIn: unknown, newMapIn: unknown, eol: string): void {
	const oldMap = isPlainObject(oldMapIn) ? oldMapIn : {};
	const newMap = isPlainObject(newMapIn) ? newMapIn : {};
	if (relatedCanonical(oldMap) === relatedCanonical(newMap)) return;
	const propsByTarget = new Map<string, RawIcsProperty[]>();
	for (const prop of rawProps(comp, "RELATED-TO")) {
		const target = propText(prop);
		const list = propsByTarget.get(target) ?? [];
		list.push(prop);
		propsByTarget.set(target, list);
	}
	const targets = new Set([...Object.keys(oldMap), ...Object.keys(newMap)]);
	for (const target of targets) {
		const oldRel = oldMap[target];
		const newRel = newMap[target];
		if (relatedCanonical({ [target]: oldRel }) === relatedCanonical({ [target]: newRel })) continue;
		for (const prop of propsByTarget.get(target) ?? []) removeRawItem(comp, prop);
		if (!isPlainObject(newRel) || !target) continue;
		const types = isPlainObject(newRel.relation) ? Object.keys(newRel.relation).filter((type) => newRel.relation![type] === true) : [];
		const additions = types.length
			? types.map((type) => makeRawProp("RELATED-TO", { RELTYPE: type.toUpperCase() }, target, eol))
			: [makeRawProp("RELATED-TO", {}, target, eol)];
		insertPropAfter(comp, additions[0]!, ["RELATED-TO", "ATTENDEE", "ORGANIZER"]);
		for (let index = 1; index < additions.length; index++) {
			const previous = additions[index - 1]!;
			const position = comp.items.indexOf(previous);
			comp.items.splice(position >= 0 ? position + 1 : comp.items.length, 0, additions[index]!);
		}
	}
}

function linkIdentityKeyMap(comp: RawIcsComponent): Map<string, RawIcsProperty> {
	const map = new Map<string, RawIcsProperty>();
	let index = 0;
	const used = new Set<string>();
	for (const item of comp.items) {
		if (map.size >= MAX_LINKS) break;
		if (!isRawProp(item)) continue;
		if (!["ATTACH", "URL", "LINK", "IMAGE"].includes(item.name)) continue;
		const jsid = propParams(item, "JSID");
		let key: string;
		if (jsid && VALARM_KEY.test(jsid) && !used.has(jsid)) key = jsid;
		else {
			do { key = `l${++index}`; } while (used.has(key));
		}
		used.add(key);
		map.set(key, item);
	}
	return map;
}

const LINK_MANAGED_PARAMS = new Set(["FMTTYPE", "SIZE", "FILENAME", "LABEL", "DISPLAY", "LINKREL", "JSID", "VALUE"]);

function linkPropNameFor(link: JscalendarLink): string {
	if (!link.rel || link.rel === "enclosure") return "ATTACH";
	if (link.rel === "icon") return "IMAGE";
	if (link.rel === "describedby") return "URL";
	return "LINK";
}

function linkParamsFor(link: JscalendarLink, existing?: RawIcsProperty): Record<string, string> {
	const params: Record<string, string> = {};
	if (link.contentType) params.FMTTYPE = link.contentType;
	if (typeof link.size === "number") params.SIZE = String(link.size);
	const property = linkPropNameFor(link);
	if (property === "LINK") {
		if (typeof link.title === "string" && link.title) params.LABEL = link.title;
		if (link.rel) params.LINKREL = link.rel;
		params.VALUE = "URI";
	} else if (property === "IMAGE") {
		params.VALUE = "URI";
		if (typeof link.title === "string" && link.title) params.FILENAME = link.title;
		if (isPlainObject(link.display)) {
			const values = Object.keys(link.display).filter((key) => link.display![key] === true);
			if (values.length) params.DISPLAY = values.join(",").toUpperCase();
		}
	} else if (property === "ATTACH") {
		if (typeof link.title === "string" && link.title) params.FILENAME = link.title;
	}
	if (existing) {
		for (const [key, value] of Object.entries(existing.params)) {
			if (!LINK_MANAGED_PARAMS.has(key) && !(key in params)) params[key] = value;
		}
	}
	return params;
}

function applyLinksDiff(comp: RawIcsComponent, oldLinksIn: unknown, newLinksIn: unknown, eol: string): void {
	const oldLinks = isPlainObject(oldLinksIn) ? oldLinksIn as Record<string, JscalendarLink> : {};
	const newLinks = isPlainObject(newLinksIn) ? newLinksIn as Record<string, JscalendarLink> : {};
	if (jsonEqual(oldLinks, newLinks)) return;
	const propsByKey = linkIdentityKeyMap(comp);
	const intended = new Map<RawIcsProperty, string>();
	for (const [key, rawLink] of Object.entries(newLinks)) {
		if (!isPlainObject(rawLink) || typeof rawLink.href !== "string") continue;
		const link = rawLink as JscalendarLink;
		const oldLink = isPlainObject(oldLinks[key]) ? oldLinks[key] as JscalendarLink : undefined;
		const existing = propsByKey.get(key);
		if (existing && oldLink) {
			const desiredName = linkPropNameFor(link);
			let nextProp = existing;
			if (existing.name === desiredName) {
				const oldParams = linkParamsFor(oldLink);
				const newParams = linkParamsFor(link);
				const params: Record<string, string | null | undefined> = {};
				for (const name of new Set([...Object.keys(oldParams), ...Object.keys(newParams)])) {
					if (oldParams[name] === newParams[name]) continue;
					params[name] = newParams[name] === undefined ? null : newParams[name];
				}
				const value = link.href;
				const hasParams = Object.values(params).some((entry) => entry !== undefined);
				if (existing.value !== value || hasParams) {
					nextProp = editRawProp(existing, { params, ...(existing.value !== value ? { value } : {}) }, eol);
					if (nextProp !== existing) replaceRawItem(comp, existing, nextProp);
				}
			} else {
				const params = linkParamsFor(link, existing);
				nextProp = makeRawProp(desiredName, params, link.href, eol);
				replaceRawItem(comp, existing, nextProp);
			}
			intended.set(nextProp, key);
			propsByKey.delete(key);
		} else if (!existing) {
			let position = 0;
			for (const item of comp.items) if (isRawProp(item) && ["ATTACH", "URL", "LINK", "IMAGE"].includes(item.name)) position++;
			const params = linkParamsFor(link);
			if (key !== `l${position + 1}`) params.JSID = key;
			const prop = makeRawProp(linkPropNameFor(link), params, link.href, eol);
			insertPropAfter(comp, prop, ["ATTACH", "URL", "LINK", "IMAGE"]);
			intended.set(prop, key);
		} else if (existing && !oldLink) {
			const params = linkParamsFor(link, existing);
			const prop = makeRawProp(linkPropNameFor(link), params, link.href, eol);
			replaceRawItem(comp, existing, prop);
			intended.set(prop, key);
			propsByKey.delete(key);
		}
	}
	for (const [key, prop] of propsByKey) {
		if (hasOwn(oldLinks, key) && !hasOwn(newLinks, key)) removeRawItem(comp, prop);
	}
	// If removing lines shifted positional keys, pin the surviving ids with JSID.
	let position = 0;
	for (const item of comp.items) {
		if (!isRawProp(item) || !["ATTACH", "URL", "LINK", "IMAGE"].includes(item.name)) continue;
		position++;
		const expectedKey = Array.from(intended.entries()).find(([prop]) => prop === item)?.[1];
		if (expectedKey && expectedKey !== `l${position}` && !(propParams(item, "JSID"))) {
			replaceRawItem(comp, item, editRawProp(item, { params: { JSID: quoteParam(expectedKey) } }, eol));
		}
	}
}

function applyTextListProp(comp: RawIcsComponent, name: string, values: string[], eol: string): void {
	const props = rawProps(comp, name);
	if (!values.length) {
		removeRawProps(comp, [name]);
		return;
	}
	const value = values.map(escapeIcsText).join(",");
	if (props.length) {
		const first = props[0]!;
		if (first.value !== value) replaceRawItem(comp, first, editRawProp(first, { value }, eol));
		for (const extra of props.slice(1)) removeRawItem(comp, extra);
		return;
	}
	insertPropBeforeChildren(comp, makeRawProp(name, {}, value, eol));
}

function organizerFields(owner: JscalendarParticipant | undefined, address: string): { CN: string | undefined; EMAIL: string | undefined; SENT_BY: string | undefined } {
	return {
		CN: owner && typeof owner.name === "string" && owner.name ? owner.name : undefined,
		EMAIL: owner && typeof owner.email === "string" && owner.email ? owner.email : (address ? stripMailto(address) : undefined),
		SENT_BY: owner && typeof owner.sentBy === "string" && owner.sentBy ? owner.sentBy : undefined,
	};
}

function updateOrganizerComponent(
	comp: RawIcsComponent, oldEvent: JscalendarEvent, event: JscalendarEvent, eol: string,
	opts: { isMaster: boolean; oldOwner?: JscalendarParticipant; newOwner?: JscalendarParticipant },
): void {
	const oldAddr = typeof oldEvent.organizerCalendarAddress === "string" && oldEvent.organizerCalendarAddress ? stripMailto(oldEvent.organizerCalendarAddress) : "";
	const newAddr = typeof event.organizerCalendarAddress === "string" && event.organizerCalendarAddress ? stripMailto(event.organizerCalendarAddress) : "";
	const existing = firstRawProp(comp, "ORGANIZER");
	if (!existing) {
		if (opts.isMaster && newAddr) {
			const prop = organizerProp(event, eol);
			if (prop) insertPropAfter(comp, prop, ["UID", "SEQUENCE", "DTSTART", "DTEND"]);
		}
		return;
	}
	const oldOwner = opts.oldOwner ?? organizerParticipant(oldEvent);
	const newOwner = opts.newOwner ?? organizerParticipant(event);
	const oldFields = organizerFields(oldOwner, oldAddr);
	const newFields = organizerFields(newOwner, newAddr);
	const params: Record<string, string | null | undefined> = {};
	let value: string | undefined;
	if (oldAddr !== newAddr && (opts.isMaster || lowerAddress(existing.value) === lowerAddress(oldAddr))) {
		if (newAddr) value = ensureUri(newAddr);
		else value = existing.value;
	}
	for (const [param, oldVal, newVal, rawValue] of [
		["CN", oldFields.CN, newFields.CN, newFields.CN],
		["EMAIL", oldFields.EMAIL, newFields.EMAIL, newFields.EMAIL],
		["SENT-BY", oldFields.SENT_BY, newFields.SENT_BY, newFields.SENT_BY ? mailtoUri(newFields.SENT_BY) : undefined],
	] as const) {
		if (oldVal === newVal) continue;
		const current = existing.params[param];
		if (!opts.isMaster && current !== undefined && current !== oldVal) continue;
		params[param] = rawValue ? quoteParam(rawValue) : null;
	}
	if (value === undefined && !Object.values(params).some((entry) => entry !== undefined)) return;
	replaceRawItem(comp, existing, editRawProp(existing, { params, ...(value !== undefined && value !== existing.value ? { value } : {}) }, eol));
}

function updateMasterRecurrenceDateLines(masterComp: RawIcsComponent, event: JscalendarEvent, oldAllDay: boolean, newAllDay: boolean, eol: string, zoneChanged: boolean, allDayChanged: boolean): void {
	if (!zoneChanged && !allDayChanged) return;
	const zone = eventZoneOf(event);
	for (const name of ["EXDATE", "RDATE"]) {
		for (const prop of rawProps(masterComp, name)) {
			let value = prop.value;
			const parts = value.split(",");
			const converted = parts.map((part) => {
				const slash = part.indexOf("/");
				let start = slash >= 0 ? part.slice(0, slash) : part;
				const rest = slash >= 0 ? part.slice(slash) : "";
				if (allDayChanged) {
					if (newAllDay) return start.slice(0, 8) + rest;
					start = /^\d{8}$/.test(start) ? `${start}T000000` : start;
				}
				if (!newAllDay) {
					const hasZ = /Z$/i.test(start);
					if (zone && isUtcZoneName(zone)) {
						if (!hasZ) start += "Z";
					} else if (hasZ) start = start.slice(0, -1);
				}
				return start + rest;
			});
			value = converted.join(",");
			const changes = datePropParamsFor(prop, newAllDay, zone, {});
			if (newAllDay && name === "RDATE" && prop.params.VALUE?.toUpperCase() === "PERIOD") changes.VALUE = "PERIOD";
			const hasParamChange = Object.values(changes).some((entry) => entry !== undefined);
			if (value === prop.value && !hasParamChange) continue;
			replaceRawItem(masterComp, prop, editRawProp(prop, { params: changes, ...(value !== prop.value ? { value } : {}) }, eol));
		}
	}
	void oldAllDay;
}

function eventRuleText(event: JscalendarEvent, allDay: boolean): string | null {
	if (!event.recurrenceRule) return null;
	const audioZone = typeof event.timeZone === "string" && event.timeZone ? event.timeZone : null;
	const ruleZone = allDay ? null : audioZone;
	const text = jscalendarToRrule(event.recurrenceRule, { eventZone: ruleZone, allDay });
	return text ?? null;
}

function updateMasterFields(
	masterComp: RawIcsComponent, doc: RawIcsDocument, oldEvent: JscalendarEvent, event: JscalendarEvent, oldTimes: EventTimes, times: EventTimes,
	eol: string, options: JscalendarWriteOptions, accountZone: string,
): void {
	const oldZone = eventZoneOf(oldEvent);
	const zone = eventZoneOf(event);
	const zoneChanged = oldZone !== zone;
	const oldAllDay = Boolean(oldEvent.showWithoutTime);
	const allDayChanged = oldAllDay !== Boolean(event.showWithoutTime);
	const startChanged = (oldEvent.start ?? "") !== (event.start ?? "") || zoneChanged || allDayChanged;
	const durationChanged = (oldEvent.duration ?? "") !== (event.duration ?? "") || allDayChanged;
	if (startChanged || durationChanged || zoneChanged || allDayChanged) {
		updateEventDateLines(masterComp, event, times, eol, { startChanged, durationChanged, zoneChanged, allDayChanged }, { preserveUnknownTzid: !zoneChanged, preserveTzid: !zoneChanged });
	}
	const oldRule = eventRuleText(oldEvent, oldAllDay);
	const newRule = eventRuleText(event, times.allDay);
	if (oldRule !== newRule || zoneChanged || allDayChanged) {
		if (newRule) setRawValueProp(masterComp, "RRULE", newRule, eol);
		else removeRawProps(masterComp, ["RRULE"]);
	}
	const oldTitle = oldEvent.title ?? "";
	const newTitle = event.title ?? "";
	if (oldTitle !== newTitle) setTextProp(masterComp, "SUMMARY", newTitle, eol);
	const oldDescription = oldEvent.description ?? "";
	const newDescription = event.description ?? "";
	if (oldDescription !== newDescription) setTextProp(masterComp, "DESCRIPTION", newDescription, eol);
	const oldLocation = locationsName(oldEvent.locations, oldEvent.mainLocationId) ?? "";
	const newLocation = locationsName(event.locations, event.mainLocationId) ?? "";
	if (oldLocation !== newLocation) setTextProp(masterComp, "LOCATION", newLocation, eol);
	const oldStatus = oldEvent.status ?? "confirmed";
	const newStatus = event.status ?? "confirmed";
	if (oldStatus !== newStatus) {
		const existing = firstRawProp(masterComp, "STATUS");
		const value = STATUS_TO_ICS[newStatus] ?? "CONFIRMED";
		if (existing) replaceRawItem(masterComp, existing, editRawProp(existing, { value }, eol));
		else if (newStatus !== "confirmed") insertPropBeforeChildren(masterComp, makeRawProp("STATUS", {}, value, eol));
	}
	const oldPrivacy = oldEvent.privacy ?? "public";
	const newPrivacy = event.privacy ?? "public";
	if (oldPrivacy !== newPrivacy) {
		const existing = firstRawProp(masterComp, "CLASS");
		const value = PRIVACY_TO_ICS[newPrivacy] ?? "PUBLIC";
		if (existing) replaceRawItem(masterComp, existing, editRawProp(existing, { value }, eol));
		else if (newPrivacy !== "public") insertPropBeforeChildren(masterComp, makeRawProp("CLASS", {}, value, eol));
	}
	if ((oldEvent.organizerCalendarAddress ?? "") !== (event.organizerCalendarAddress ?? "") || !jsonEqual(oldEvent.participants ?? null, event.participants ?? null)) {
		updateOrganizerComponent(masterComp, oldEvent, event, eol, { isMaster: true });
	}
	const oldMasterParticipants = isPlainObject(oldEvent.participants) ? oldEvent.participants as Record<string, JscalendarParticipant> : {};
	const newMasterParticipants = isPlainObject(event.participants) ? event.participants as Record<string, JscalendarParticipant> : {};
	if (!jsonEqual(oldMasterParticipants, newMasterParticipants)) {
		applyParticipantLines(masterComp, oldMasterParticipants, newMasterParticipants, eol, typeof event.organizerCalendarAddress === "string" ? event.organizerCalendarAddress : null, { addIdentities: "all", removeMissing: true });
	}
	const oldAlerts = isPlainObject(oldEvent.alerts) ? oldEvent.alerts : {};
	const newAlerts = isPlainObject(event.alerts) ? event.alerts : {};
	if (!jsonEqual(oldAlerts, newAlerts)) applyAlertsToComponent(masterComp, oldAlerts, newAlerts, newTitle, eol);
	if (relatedCanonical(oldEvent.relatedTo ?? {}) !== relatedCanonical(event.relatedTo ?? {})) applyRelatedToDiff(masterComp, oldEvent.relatedTo, event.relatedTo, eol);
	if (!jsonEqual(oldEvent.links ?? {}, event.links ?? {})) applyLinksDiff(masterComp, oldEvent.links, event.links, eol);
	if (!jsonEqual(oldEvent.keywords ?? {}, event.keywords ?? {})) {
		const keys = isPlainObject(event.keywords) ? Object.keys(event.keywords).filter((key) => (event.keywords as Record<string, boolean>)[key] === true) : [];
		applyTextListProp(masterComp, "CATEGORIES", keys, eol);
	}
	if (!jsonEqual(oldEvent.categories ?? {}, event.categories ?? {})) {
		const keys = isPlainObject(event.categories) ? Object.keys(event.categories).filter((key) => (event.categories as Record<string, boolean>)[key] === true) : [];
		applyTextListProp(masterComp, "CONCEPT", keys, eol);
	}
	if ((oldEvent.color ?? "") !== (event.color ?? "")) {
		const color = typeof event.color === "string" ? event.color : "";
		const existing = firstRawProp(masterComp, "COLOR");
		if (color) {
			if (existing) replaceRawItem(masterComp, existing, editRawProp(existing, { value: color }, eol));
			else insertPropBeforeChildren(masterComp, makeRawProp("COLOR", {}, color, eol));
		} else if (existing) removeRawProps(masterComp, ["COLOR"]);
	}
	if ((oldEvent.freeBusyStatus ?? "") !== (event.freeBusyStatus ?? "")) {
		const value = event.freeBusyStatus;
		const existing = firstRawProp(masterComp, "TRANSP");
		const raw = value === "free" ? "TRANSPARENT" : value === "busy" ? "OPAQUE" : "";
		if (raw) {
			if (existing) replaceRawItem(masterComp, existing, editRawProp(existing, { value: raw }, eol));
			else insertPropBeforeChildren(masterComp, makeRawProp("TRANSP", {}, raw, eol));
		} else if (existing) removeRawProps(masterComp, ["TRANSP"]);
	}
	if ((oldEvent.priority ?? null) !== (event.priority ?? null)) {
		const existing = firstRawProp(masterComp, "PRIORITY");
		if (typeof event.priority === "number") {
			const value = String(event.priority);
			if (existing) replaceRawItem(masterComp, existing, editRawProp(existing, { value }, eol));
			else insertPropBeforeChildren(masterComp, makeRawProp("PRIORITY", {}, value, eol));
		} else if (existing) removeRawProps(masterComp, ["PRIORITY"]);
	}
	if ((oldEvent.updated ?? "") !== (event.updated ?? "")) {
		const updated = typeof event.updated === "string" ? parseUtcDateTime(event.updated) : null;
		if (updated) {
			const value = formatIcsUtc(updated);
			setRawValueProp(masterComp, "LAST-MODIFIED", value, eol);
			setRawValueProp(masterComp, "DTSTAMP", value, eol);
		}
	}
	if ((oldEvent.created ?? "") !== (event.created ?? "")) {
		const created = typeof event.created === "string" ? parseUtcDateTime(event.created) : null;
		if (created) setRawValueProp(masterComp, "CREATED", formatIcsUtc(created), eol);
	}
	if (typeof event.sequence === "number") {
		// A received invitation keeps its invite_sequence (event.sequence for non-origin events); rewrite a body that drifted.
		const desired = String(Math.max(0, Math.floor(event.sequence)));
		const current = firstRawProp(masterComp, "SEQUENCE")?.value.trim();
		const sequenceChanged = (oldEvent.sequence ?? null) !== (event.sequence ?? null);
		if (current === undefined ? sequenceChanged && event.sequence !== 0 : current !== desired) {
			setRawValueProp(masterComp, "SEQUENCE", desired, eol);
		}
	}
	if ((oldEvent.uid ?? "") !== (event.uid ?? "") && typeof event.uid === "string" && event.uid) setRawValueProp(masterComp, "UID", event.uid, eol);
	updateMasterRecurrenceDateLines(masterComp, event, oldAllDay, Boolean(event.showWithoutTime), eol, zoneChanged, allDayChanged);
	if (zoneChanged || startChanged || allDayChanged) ensureVtimezone(doc, event, times.startsAt.getUTCFullYear());
	void options;
	void accountZone;
}

function normalizedOverrideMap(event: JscalendarEvent): Record<string, Record<string, unknown>> {
	const source = isPlainObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {};
	const out: Record<string, Record<string, unknown>> = {};
	for (const [key, value] of Object.entries(source)) {
		if (isPlainObject(value)) out[key] = normalizeOverrideObject(value);
	}
	return out;
}

function normalizeKeyLocal(key: string, allDay: boolean): string {
	if (allDay) return `${key.slice(0, 10)}T00:00:00`;
	return key.includes("T") ? key : `${key}T00:00:00`;
}

function effectiveOverrideParticipants(event: JscalendarEvent, masterParticipants: Record<string, JscalendarParticipant>, patch: Record<string, unknown>): Record<string, JscalendarParticipant> {
	if (!isPlainObject(patch.participants)) return masterParticipants;
	return applyOverrideParticipantPatch(effectiveOverrideParticipantsMap(masterParticipants, null), patch.participants as Record<string, unknown>);
}

function effectiveOverrideAlerts(event: JscalendarEvent, masterAlerts: unknown, patch: Record<string, unknown>): Record<string, unknown> {
	if (hasOwn(patch, "alerts")) return isPlainObject(patch.alerts) ? patch.alerts : {};
	return isPlainObject(masterAlerts) ? masterAlerts : {};
}

function effectiveOverrideTitle(event: JscalendarEvent, patch: Record<string, unknown>): string {
	return typeof patch.title === "string" ? patch.title : event.title ?? "";
}

function effectiveOverrideDescription(event: JscalendarEvent, patch: Record<string, unknown>): string {
	return typeof patch.description === "string" ? patch.description : event.description ?? "";
}

function effectiveOverrideLocation(event: JscalendarEvent, patch: Record<string, unknown>): string {
	if (hasOwn(patch, "locations")) return locationsName(patch.locations, patch.mainLocationId ?? event.mainLocationId) ?? "";
	return locationsName(event.locations, event.mainLocationId) ?? "";
}

function effectiveOverrideStatus(event: JscalendarEvent, patch: Record<string, unknown>): string {
	return typeof patch.status === "string" ? patch.status : event.status ?? "confirmed";
}

function effectiveOverrideStart(event: JscalendarEvent, key: string, patch: Record<string, unknown>): string {
	if (typeof patch.start === "string") return patch.start;
	return normalizeKeyLocal(key, Boolean(event.showWithoutTime));
}

function effectiveOverrideDuration(event: JscalendarEvent, patch: Record<string, unknown>): string {
	return typeof patch.duration === "string" ? patch.duration : event.duration ?? "PT0S";
}

function overrideTimesFor(event: JscalendarEvent, key: string, patch: Record<string, unknown>, accountZone: string): EventTimes {
	const synthetic: JscalendarEvent = {
		...event,
		start: effectiveOverrideStart(event, key, patch),
		duration: effectiveOverrideDuration(event, patch),
		recurrenceRule: undefined,
		recurrenceOverrides: undefined,
	};
	return timesFromEvent(synthetic, accountZone);
}

function updateOverrideTextLine(comp: RawIcsComponent, name: string, oldValue: string, newValue: string, explicit: boolean, masterValue: string, eol: string): void {
	if (oldValue === newValue) return;
	const existing = rawProps(comp, name);
	if (existing.length) {
		const first = existing[0]!;
		if (!newValue) {
			if (explicit && masterValue) {
				if (first.value !== "") replaceRawItem(comp, first, editRawProp(first, { value: "" }, eol));
				for (const extra of existing.slice(1)) removeRawItem(comp, extra);
			} else {
				for (const prop of existing) removeRawItem(comp, prop);
			}
			return;
		}
		const escaped = escapeIcsText(newValue);
		if (first.value !== escaped) replaceRawItem(comp, first, editRawProp(first, { value: escaped }, eol));
		for (const extra of existing.slice(1)) removeRawItem(comp, extra);
		return;
	}
	if (explicit && (newValue || masterValue)) insertPropBeforeChildren(comp, makeRawProp(name, {}, escapeIcsText(newValue), eol));
}

function updateOverrideStatusLine(comp: RawIcsComponent, oldStatus: string, newStatus: string, explicit: boolean, masterStatus: string, eol: string): void {
	if (oldStatus === newStatus) return;
	const existing = firstRawProp(comp, "STATUS");
	const value = STATUS_TO_ICS[newStatus] ?? "CONFIRMED";
	if (existing) {
		if (existing.value !== value) replaceRawItem(comp, existing, editRawProp(existing, { value }, eol));
		return;
	}
	if (explicit || newStatus !== masterStatus) insertPropBeforeChildren(comp, makeRawProp("STATUS", {}, value, eol));
}

function updateOverrideDateProps(
	comp: RawIcsComponent, key: string, oldEvent: JscalendarEvent, event: JscalendarEvent, oldPatch: Record<string, unknown>, newPatch: Record<string, unknown>,
	accountZone: string, eol: string, opts: DateLineOpts,
): void {
	const oldZone = eventZoneOf(oldEvent);
	const zone = eventZoneOf(event);
	const zoneChanged = oldZone !== zone;
	const oldAllDay = Boolean(oldEvent.showWithoutTime);
	const newAllDay = Boolean(event.showWithoutTime);
	const allDayChanged = oldAllDay !== newAllDay;
	const oldStart = effectiveOverrideStart(oldEvent, key, oldPatch);
	const newStart = effectiveOverrideStart(event, key, newPatch);
	const oldDuration = effectiveOverrideDuration(oldEvent, oldPatch);
	const newDuration = effectiveOverrideDuration(event, newPatch);
	const startChanged = oldStart !== newStart;
	const durationChanged = oldDuration !== newDuration;
	if (!startChanged && !durationChanged && !zoneChanged && !allDayChanged) return;
	if (zoneChanged || allDayChanged) {
		updateDateProp(comp, "RECURRENCE-ID", normalizeKeyLocal(key, newAllDay), newAllDay, zone, eol, { preserveUnknownTzid: false });
	}
	const newTimes = overrideTimesFor(event, key, newPatch, accountZone);
	if (rawProps(comp, "DTSTART").length && (startChanged || zoneChanged || allDayChanged)) {
		updateDateProp(comp, "DTSTART", newTimes.startLocal, newTimes.allDay, zone, eol, opts);
	}
	if (rawProps(comp, "DTEND").length && (startChanged || durationChanged || zoneChanged || allDayChanged)) {
		updateDateProp(comp, "DTEND", newTimes.endLocal, newTimes.allDay, zone, eol, opts);
	}
	const durationProp = firstRawProp(comp, "DURATION");
	if (durationProp && (durationChanged || allDayChanged)) {
		const value = (newDuration || allDayDurationText(newTimes)).toUpperCase();
		if (durationProp.value !== value) replaceRawItem(comp, durationProp, editRawProp(durationProp, { value }, eol));
	}
}

function effectiveOverrideRelated(event: JscalendarEvent, patch: Record<string, unknown>): Record<string, unknown> {
	if (hasOwn(patch, "relatedTo")) return isPlainObject(patch.relatedTo) ? patch.relatedTo : {};
	return isPlainObject(event.relatedTo) ? event.relatedTo : {};
}

function updateExistingOverride(
	comp: RawIcsComponent, key: string, oldEvent: JscalendarEvent, event: JscalendarEvent, oldPatch: Record<string, unknown>, newPatch: Record<string, unknown>,
	oldMasterParticipants: Record<string, JscalendarParticipant>, newMasterParticipants: Record<string, JscalendarParticipant>,
	oldMasterAlerts: unknown, newMasterAlerts: unknown, accountZone: string, eol: string, preserveUnknownTzid: boolean,
): void {
	const oldTitle = effectiveOverrideTitle(oldEvent, oldPatch);
	const newTitle = effectiveOverrideTitle(event, newPatch);
	const titleExplicit = typeof newPatch.title === "string";
	updateOverrideTextLine(comp, "SUMMARY", oldTitle, newTitle, titleExplicit, event.title ?? "", eol);
	const oldDescription = effectiveOverrideDescription(oldEvent, oldPatch);
	const newDescription = effectiveOverrideDescription(event, newPatch);
	updateOverrideTextLine(comp, "DESCRIPTION", oldDescription, newDescription, typeof newPatch.description === "string", event.description ?? "", eol);
	const oldLocation = effectiveOverrideLocation(oldEvent, oldPatch);
	const newLocation = effectiveOverrideLocation(event, newPatch);
	updateOverrideTextLine(comp, "LOCATION", oldLocation, newLocation, hasOwn(newPatch, "locations") && newPatch.locations !== null, locationsName(event.locations, event.mainLocationId) ?? "", eol);
	const oldStatus = effectiveOverrideStatus(oldEvent, oldPatch);
	const newStatus = effectiveOverrideStatus(event, newPatch);
	updateOverrideStatusLine(comp, oldStatus, newStatus, typeof newPatch.status === "string", event.status ?? "confirmed", eol);
	const oldParticipants = effectiveOverrideParticipants(oldEvent, oldMasterParticipants, oldPatch);
	const newParticipants = effectiveOverrideParticipants(event, newMasterParticipants, newPatch);
	const explicitParticipantIds = isPlainObject(newPatch.participants) ? Object.keys(newPatch.participants) : [];
	const oldByIdentity = participantIdentityMap(oldParticipants);
	const allowedAdds = new Set<string>();
	for (const participant of Object.values(newParticipants)) {
		const identity = participantIdentity(participant);
		if (!identity) continue;
		const oldParticipant = oldByIdentity.get(identity);
		if (!oldParticipant || !jsonEqual(oldParticipant, participant)) allowedAdds.add(identity);
	}
	const participantsDiffer = !jsonEqual(oldParticipants, newParticipants) || explicitParticipantIds.length > 0;
	if (participantsDiffer) {
		applyParticipantLines(comp, oldParticipants, newParticipants, eol, typeof event.organizerCalendarAddress === "string" ? event.organizerCalendarAddress : null, { addIdentities: allowedAdds, removeMissing: true });
	}
	const oldAlerts = effectiveOverrideAlerts(oldEvent, oldMasterAlerts, oldPatch);
	const newAlerts = effectiveOverrideAlerts(event, newMasterAlerts, newPatch);
	const hasValarms = rawChildren(comp, "VALARM").length > 0;
	const patchAlerts = hasOwn(newPatch, "alerts");
	if (!jsonEqual(oldAlerts, newAlerts)) {
		if (hasValarms) applyAlertsToComponent(comp, oldAlerts, newAlerts, newTitle, eol);
		else if (patchAlerts && !jsonEqual(newAlerts, isPlainObject(newMasterAlerts) ? newMasterAlerts : {})) {
			applyAlertsToComponent(comp, {}, newAlerts, newTitle, eol);
		}
	}
	const oldRelated = effectiveOverrideRelated(oldEvent, oldPatch);
	const newRelated = effectiveOverrideRelated(event, newPatch);
	if (relatedCanonical(oldRelated) !== relatedCanonical(newRelated)) {
		const hasRelatedLines = rawProps(comp, "RELATED-TO").length > 0;
		const explicitRelated = hasOwn(newPatch, "relatedTo");
		if (hasRelatedLines) applyRelatedToDiff(comp, oldRelated, newRelated, eol);
		else if (explicitRelated && relatedCanonical(newRelated) !== relatedCanonical(event.relatedTo ?? {})) applyRelatedToDiff(comp, {}, newRelated, eol);
	}
	updateOverrideDateProps(comp, key, oldEvent, event, oldPatch, newPatch, accountZone, eol, { preserveUnknownTzid, preserveTzid: preserveUnknownTzid });
	updateOrganizerComponent(comp, oldEvent, event, eol, { isMaster: false });
}

function createOverrideComponent(
	doc: RawIcsDocument, masterComp: RawIcsComponent, event: JscalendarEvent, key: string, patch: Record<string, unknown>,
	times: EventTimes, accountZone: string, eol: string, opts: DateLineOpts,
): RawIcsComponent {
	const comp = cloneRawComponent(masterComp);
	removeRawProps(comp, ["RRULE", "EXDATE", "RDATE", "RECURRENCE-ID"]);
	const uid = typeof event.uid === "string" && event.uid ? event.uid : firstPropValue(masterComp, "UID");
	if (uid && !firstRawProp(comp, "UID")) insertPropBeforeChildren(comp, makeRawProp("UID", {}, uid, eol));
	const allDay = Boolean(event.showWithoutTime);
	const keyLocal = normalizeKeyLocal(key, allDay);
	const rec = makeEventDateProp("RECURRENCE-ID", keyLocal, event, allDay, eol, opts.tzidOverride);
	insertPropAfter(comp, rec, ["UID"]);
	const synthetic: JscalendarEvent = { ...event, start: effectiveOverrideStart(event, key, patch), duration: effectiveOverrideDuration(event, patch), recurrenceRule: undefined, recurrenceOverrides: undefined };
	const overrideTimes = timesFromEvent(synthetic, accountZone);
	updateEventDateLines(comp, synthetic, overrideTimes, eol, { startChanged: true, durationChanged: true, zoneChanged: false, allDayChanged: false }, opts);
	const masterParticipants = isPlainObject(event.participants) ? event.participants as Record<string, JscalendarParticipant> : {};
	const newParticipants = effectiveOverrideParticipants(event, masterParticipants, patch);
	const masterByIdentity = participantIdentityMap(masterParticipants);
	const allowedAdds = new Set<string>();
	if (isPlainObject(patch.participants)) {
		for (const id of Object.keys(patch.participants)) {
			const participant = newParticipants[id];
			if (participant) {
				const identity = participantIdentity(participant);
				if (identity && !masterByIdentity.has(identity)) allowedAdds.add(identity);
			}
		}
	}
	if (!jsonEqual(masterParticipants, newParticipants) || allowedAdds.size) {
		applyParticipantLines(comp, masterParticipants, newParticipants, eol, typeof event.organizerCalendarAddress === "string" ? event.organizerCalendarAddress : null, { addIdentities: allowedAdds, removeMissing: false });
	}
	const masterAlerts = isPlainObject(event.alerts) ? event.alerts : {};
	const newAlerts = effectiveOverrideAlerts(event, masterAlerts, patch);
	if (!jsonEqual(masterAlerts, newAlerts)) applyAlertsToComponent(comp, masterAlerts, newAlerts, effectiveOverrideTitle(event, patch), eol);
	const masterRelated = isPlainObject(event.relatedTo) ? event.relatedTo : {};
	const newRelated = effectiveOverrideRelated(event, patch);
	if (relatedCanonical(masterRelated) !== relatedCanonical(newRelated)) applyRelatedToDiff(comp, masterRelated, newRelated, eol);
	const newTitle = effectiveOverrideTitle(event, patch);
	updateOverrideTextLine(comp, "SUMMARY", event.title ?? "", newTitle, typeof patch.title === "string", event.title ?? "", eol);
	const newDescription = effectiveOverrideDescription(event, patch);
	updateOverrideTextLine(comp, "DESCRIPTION", event.description ?? "", newDescription, typeof patch.description === "string", event.description ?? "", eol);
	const newLocation = effectiveOverrideLocation(event, patch);
	updateOverrideTextLine(comp, "LOCATION", locationsName(event.locations, event.mainLocationId) ?? "", newLocation, hasOwn(patch, "locations") && patch.locations !== null, locationsName(event.locations, event.mainLocationId) ?? "", eol);
	const newStatus = effectiveOverrideStatus(event, patch);
	updateOverrideStatusLine(comp, event.status ?? "confirmed", newStatus, typeof patch.status === "string", event.status ?? "confirmed", eol);
	void times;
	void doc;
	return comp;
}

function removeOverrideComponent(doc: RawIcsDocument, comp: RawIcsComponent): void {
	const index = doc.root.items.indexOf(comp);
	if (index >= 0) doc.root.items.splice(index, 1);
}

function addExdateKey(masterComp: RawIcsComponent, key: string, event: JscalendarEvent, eol: string, tzidOverride?: string): void {
	const allDay = Boolean(event.showWithoutTime);
	const local = normalizeKeyLocal(key, allDay);
	const prop = makeEventDateProp("EXDATE", local, event, allDay, eol, tzidOverride);
	insertPropAfter(masterComp, prop, ["EXDATE", "RDATE", "RRULE", "DTSTART", "DTEND"]);
}

function exdateMatchesKey(prop: RawIcsProperty, key: string, event: JscalendarEvent): boolean {
	const allDay = Boolean(event.showWithoutTime);
	const local = normalizeKeyLocal(key, allDay);
	const wantCompact = allDay ? local.slice(0, 10).replace(/-/g, "") : local.slice(0, 19).replace(/[-:]/g, "");
	for (const part of prop.value.split(",")) {
		const value = part.trim();
		const start = value.includes("/") ? value.slice(0, value.indexOf("/")) : value;
		const compact = start.replace(/Z$/i, "").slice(0, allDay ? 8 : 15);
		if (compact === wantCompact.slice(0, allDay ? 8 : 15)) return true;
	}
	return false;
}

function removeKeyFromDateList(masterComp: RawIcsComponent, name: string, key: string, event: JscalendarEvent, eol: string): boolean {
	for (const prop of rawProps(masterComp, name)) {
		if (!exdateMatchesKey(prop, key, event)) continue;
		const allDay = Boolean(event.showWithoutTime);
		const local = normalizeKeyLocal(key, allDay);
		const wantCompact = allDay ? local.slice(0, 10).replace(/-/g, "") : local.slice(0, 19).replace(/[-:]/g, "");
		const remaining = prop.value.split(",").filter((part) => {
			const value = part.trim();
			const start = value.includes("/") ? value.slice(0, value.indexOf("/")) : value;
			const compact = start.replace(/Z$/i, "").slice(0, allDay ? 8 : 15);
			return compact !== wantCompact.slice(0, allDay ? 8 : 15);
		});
		if (!remaining.length) removeRawItem(masterComp, prop);
		else replaceRawItem(masterComp, prop, editRawProp(prop, { value: remaining.join(",") }, eol));
		return true;
	}
	return false;
}

function addOrUpdateRdateKey(masterComp: RawIcsComponent, key: string, patch: Record<string, unknown>, event: JscalendarEvent, eol: string, tzidOverride?: string): void {
	const allDay = Boolean(event.showWithoutTime);
	const zone = eventZoneOf(event);
	const local = normalizeKeyLocal(key, allDay);
	const duration = typeof patch.duration === "string" && !allDay ? patch.duration.toUpperCase() : null;
	let rdateProps = rawProps(masterComp, "RDATE");
	for (const prop of rdateProps) {
		if (!exdateMatchesKey(prop, key, event)) continue;
		if (duration) {
			const parts = prop.value.split(",").map((part) => {
				const slash = part.indexOf("/");
				const start = slash >= 0 ? part.slice(0, slash) : part;
				const matches = exdateMatchesKey({ ...prop, value: part }, key, event);
				return matches ? `${start}/${duration}` : part;
			});
			const value = parts.join(",");
			const changes: Record<string, string | null | undefined> = { VALUE: "PERIOD" };
			const desiredTzid = zone && !isUtcZoneName(zone) ? (tzidOverride ?? zone) : null;
			const existingTzid = prop.params.TZID?.trim();
			if (desiredTzid ? existingTzid !== desiredTzid : existingTzid !== undefined) changes.TZID = desiredTzid ? quoteParam(desiredTzid) : null;
			if (prop.value !== value || Object.values(changes).some((entry) => entry !== undefined)) {
				replaceRawItem(masterComp, prop, editRawProp(prop, { params: changes, value }, eol));
			}
		}
		return;
	}
	const base = makeEventDateProp("RDATE", local, event, allDay, eol, tzidOverride);
	if (duration) {
		const params: Record<string, string> = { ...base.params, VALUE: "PERIOD" };
		const prop = makeRawProp("RDATE", params, `${base.value}/${duration}`, eol);
		insertPropAfter(masterComp, prop, ["RDATE", "EXDATE", "RRULE", "DTSTART", "DTEND"]);
	} else {
		insertPropAfter(masterComp, base, ["RDATE", "EXDATE", "RRULE", "DTSTART", "DTEND"]);
	}
	rdateProps = [];
}

function removeRdateKey(masterComp: RawIcsComponent, key: string, event: JscalendarEvent, eol: string): void {
	removeKeyFromDateList(masterComp, "RDATE", key, event, eol);
}

/** Master VEVENT rebuilt for a brand-new body; merges keep the stored bytes and edit lines in place. */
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
	const durationProp = makeDateProp("DTEND", times.endLocal, event, times.allDay, eol);
	items.push(durationProp);
	if (isMaster && event.recurrenceRule) {
		const rule = eventRuleText(event, times.allDay);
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
	items.push(...participantToAttendeeProps(participants, eol, typeof event.organizerCalendarAddress === "string" ? event.organizerCalendarAddress : null));
	if (event.color) items.push(makeRawProp("COLOR", {}, event.color, eol));
	if (event.freeBusyStatus) items.push(makeRawProp("TRANSP", {}, event.freeBusyStatus === "free" ? "TRANSPARENT" : "OPAQUE", eol));
	if (typeof event.priority === "number") items.push(makeRawProp("PRIORITY", {}, String(event.priority), eol));
	if (isPlainObject(event.keywords)) {
		const keys = Object.keys(event.keywords).filter((key) => event.keywords![key] === true);
		if (keys.length) items.push(makeRawProp("CATEGORIES", {}, keys.map(escapeIcsText).join(","), eol));
	}
	if (isPlainObject(event.categories)) {
		const values = Object.keys(event.categories).filter((key) => (event.categories as Record<string, boolean>)[key] === true);
		if (values.length) items.push(makeRawProp("CONCEPT", {}, values.map(escapeIcsText).join(","), eol));
	}
	if (isPlainObject(event.links)) {
		let linkIndex = 0;
		for (const [key, link] of Object.entries(event.links)) {
			if (!isPlainObject(link) || typeof link.href !== "string") continue;
			linkIndex++;
			const params = linkParamsFor(link as JscalendarLink);
			if (key !== `l${linkIndex}`) params.JSID = key;
			delete params.VALUE;
			const typed = link as JscalendarLink;
			const propName = linkPropNameFor(typed);
			if (propName === "LINK" || propName === "IMAGE") params.VALUE = "URI";
			items.push(makeRawProp(propName, params, typed.href, eol));
		}
	}
	if (isPlainObject(event.relatedTo)) {
		for (const [target, relation] of Object.entries(event.relatedTo)) {
			if (!isPlainObject(relation)) continue;
			const types = isPlainObject(relation.relation) ? Object.keys(relation.relation).filter((type) => relation.relation![type] === true) : [];
			if (!types.length) items.push(makeRawProp("RELATED-TO", {}, target, eol));
			else for (const type of types) items.push(makeRawProp("RELATED-TO", { RELTYPE: type.toUpperCase() }, target, eol));
		}
	}
	const alerts = isPlainObject(event.alerts) ? event.alerts : {};
	for (const [key, alert] of Object.entries(alerts)) if (isPlainObject(alert)) items.push(alertToValarm(alert as JscalendarAlert, key, event.title ?? "", eol));
	return makeRawComponent("VEVENT", items, eol);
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
	const baseBody = serializeRawCalendar(doc);
	const oldEvent: JscalendarEvent = { ...event, recurrenceOverrides: undefined };
	return mergeBodyWithEvent(event, baseBody, new Set(["recurrenceOverrides"]), times, options, accountZone, oldEvent, {});
}

/** Applies old event -> new event changes to the stored body, editing only the lines those changes own. */
function mergeBodyWithEvent(
	event: JscalendarEvent, baseBody: string | null, changed: Set<string>, times: EventTimes, options: JscalendarWriteOptions, accountZone: string,
	oldEvent?: JscalendarEvent, patch?: JscalendarPatchObject,
): string {
	if (!baseBody) return renderCanonicalCalendar(event, times, "\r\n", options, accountZone);
	const doc = parseRawCalendar(baseBody);
	if (!doc) return renderCanonicalCalendar(event, times, "\r\n", options, accountZone);
	if (!oldEvent) return renderCanonicalCalendar(event, times, "\r\n", options, accountZone);
	const eol = doc.eol || "\r\n";
	const events = rawChildren(doc.root, "VEVENT");
	const masterComp = events.find((component) => !firstRawProp(component, "RECURRENCE-ID")) ?? events[0];
	if (!masterComp) {
		const created = buildEventComponent(event, times, eol, true);
		doc.root.items.push(created);
		ensureVtimezone(doc, event, times.startsAt.getUTCFullYear());
		return serializeRawCalendar(doc);
	}
	const existingOverrideSequences = new Map<RawIcsComponent, string | null>();
	for (const component of events) {
		if (component === masterComp) continue;
		existingOverrideSequences.set(component, firstRawProp(component, "SEQUENCE")?.value.trim() ?? null);
	}
	const oldTimes = timesFromEvent(oldEvent, accountZone);
	const oldZone = eventZoneOf(oldEvent);
	const newZone = eventZoneOf(event);
	const zoneChanged = oldZone !== newZone;
	const allDayChanged = Boolean(oldEvent.showWithoutTime) !== Boolean(event.showWithoutTime);
	const reanchorOldKeys = allDayChanged && Boolean(event.showWithoutTime);
	const preserveUnknownTzid = !zoneChanged;
	const oldOverridesRaw = normalizedOverrideMap(oldEvent);
	const oldOverrides: Record<string, Record<string, unknown>> = {};
	for (const [key, value] of Object.entries(oldOverridesRaw)) oldOverrides[reanchorOldKeys ? normalizeKeyLocal(key, true) : key] = value;
	const newOverrides = normalizedOverrideMap(event);
	const oldMasterParticipants = isPlainObject(oldEvent.participants) ? oldEvent.participants as Record<string, JscalendarParticipant> : {};
	const newMasterParticipants = isPlainObject(event.participants) ? event.participants as Record<string, JscalendarParticipant> : {};
	const oldMasterAlerts = isPlainObject(oldEvent.alerts) ? oldEvent.alerts : {};
	const newMasterAlerts = isPlainObject(event.alerts) ? event.alerts : {};

	updateMasterFields(masterComp, doc, oldEvent, event, oldTimes, times, eol, options, accountZone);

	// Existing override components are matched by their old RECURRENCE-ID wall time before any line is edited.
	const masterTzidOverride = !event.showWithoutTime ? (firstRawProp(masterComp, "DTSTART")?.params.TZID?.trim() || undefined) : undefined;
	const overrideComponents = rawChildren(doc.root, "VEVENT").filter((component) => component !== masterComp);
	const componentByKey = new Map<string, RawIcsComponent>();
	for (const component of overrideComponents) {
		const recProp = firstRawProp(component, "RECURRENCE-ID");
		if (!recProp) continue;
		const parsed = parseIcsDate(recProp, oldTimes.effectiveZone);
		if (!parsed) continue;
		const rawKey = instantToLocalDateTime(parsed.date, oldTimes.effectiveZone);
		const key = reanchorOldKeys ? normalizeKeyLocal(rawKey, true) : rawKey;
		componentByKey.set(key, component);
	}
	// Refuse before cloning master blocks for new overrides when the result cannot fit the 1 MiB calendar object cap.
	const baseBytes = byteLength(baseBody);
	const masterBlockBytes = byteLength(serializeRawComponent(masterComp));
	let clonedOverrides = 0;
	let addedOverrides = 0;
	for (const [key, rawNew] of Object.entries(newOverrides)) {
		if (componentByKey.has(key) || !rawNew) continue;
		const patchObj = rawNew;
		if (patchObj.excluded === true) {
			if (oldOverrides[key]?.excluded !== true) addedOverrides++;
			continue;
		}
		const hasVisual = hasOwn(patchObj, "start") || hasOwn(patchObj, "title") || hasOwn(patchObj, "description") || hasOwn(patchObj, "locations") || hasOwn(patchObj, "status") || hasOwn(patchObj, "participants") || hasOwn(patchObj, "alerts");
		if (hasVisual) clonedOverrides++;
		else addedOverrides++;
	}
	if (baseBytes + clonedOverrides * (masterBlockBytes + 1024) + addedOverrides * 256 + 4096 > MAX_CALENDAR_EVENT_BYTES) {
		throw new CalendarBodyLimitError("resulting calendar object is too large");
	}
	const handled = new Set<RawIcsComponent>();
	const allKeys = Array.from(new Set([...Object.keys(oldOverrides), ...Object.keys(newOverrides)])).sort();
	for (const key of allKeys) {
		const oldPatch = oldOverrides[key];
		const newPatch = newOverrides[key];
		const oldExcluded = oldPatch?.excluded === true;
		const newExcluded = newPatch?.excluded === true;
		const component = componentByKey.get(key);
		if (newExcluded) {
			if (!oldExcluded) addExdateKey(masterComp, key, event, eol, masterTzidOverride);
			if (component) {
				removeOverrideComponent(doc, component);
				handled.add(component);
			}
			continue;
		}
		if (oldExcluded && !newExcluded) removeKeyFromDateList(masterComp, "EXDATE", key, event, eol);
		if (!oldPatch && newPatch) {
			const hasVisual = hasOwn(newPatch, "start") || hasOwn(newPatch, "title") || hasOwn(newPatch, "description") || hasOwn(newPatch, "locations") || hasOwn(newPatch, "status") || hasOwn(newPatch, "participants") || hasOwn(newPatch, "alerts");
			if (!hasVisual) {
				addOrUpdateRdateKey(masterComp, key, newPatch, event, eol, masterTzidOverride);
			} else {
				const created = createOverrideComponent(doc, masterComp, event, key, newPatch, times, accountZone, eol, { preserveUnknownTzid, preserveTzid: true, tzidOverride: masterTzidOverride });
				appendEventComponent(doc, created);
				handled.add(created);
			}
			continue;
		}
		if (oldPatch && !newPatch) {
			if (component) {
				removeOverrideComponent(doc, component);
				handled.add(component);
			} else {
				removeRdateKey(masterComp, key, event, eol);
			}
			continue;
		}
		if (oldPatch && newPatch) {
			if (component) {
				updateExistingOverride(component, key, oldEvent, event, oldPatch, newPatch, oldMasterParticipants, newMasterParticipants, oldMasterAlerts, newMasterAlerts, accountZone, eol, preserveUnknownTzid);
				handled.add(component);
			} else {
				const hasVisual = hasOwn(newPatch, "start") || hasOwn(newPatch, "title") || hasOwn(newPatch, "description") || hasOwn(newPatch, "locations") || hasOwn(newPatch, "status") || hasOwn(newPatch, "participants") || hasOwn(newPatch, "alerts");
				if (hasVisual) {
					removeRdateKey(masterComp, key, event, eol);
					const created = createOverrideComponent(doc, masterComp, event, key, newPatch, times, accountZone, eol, { preserveUnknownTzid, preserveTzid: true, tzidOverride: masterTzidOverride });
					appendEventComponent(doc, created);
					handled.add(created);
				} else {
					addOrUpdateRdateKey(masterComp, key, newPatch, event, eol, masterTzidOverride);
				}
			}
		}
	}
	for (const component of overrideComponents) {
		if (handled.has(component)) continue;
		const recProp = firstRawProp(component, "RECURRENCE-ID");
		if (!recProp) continue;
		const parsed = parseIcsDate(recProp, oldTimes.effectiveZone);
		if (!parsed) continue;
		const rawKey = instantToLocalDateTime(parsed.date, oldTimes.effectiveZone);
		const key = reanchorOldKeys ? normalizeKeyLocal(rawKey, true) : rawKey;
		const oldPatch = oldOverrides[key];
		const newPatch = newOverrides[key] ?? oldPatch ?? {};
		updateExistingOverride(component, key, oldEvent, event, oldPatch ?? {}, newPatch, oldMasterParticipants, newMasterParticipants, oldMasterAlerts, newMasterAlerts, accountZone, eol, preserveUnknownTzid);
	}
	if (typeof event.sequence === "number") {
		const desired = String(Math.max(0, Math.floor(event.sequence)));
		for (const component of rawChildren(doc.root, "VEVENT")) {
			if (component === masterComp) continue;
			if (existingOverrideSequences.has(component)) {
				// An existing occurrence keeps its own number; the series number never lowers or raises it.
				const original = existingOverrideSequences.get(component) ?? null;
				const sequenceProp = firstRawProp(component, "SEQUENCE");
				if (original === null) {
					if (sequenceProp) removeRawProps(component, ["SEQUENCE"]);
				} else if (!sequenceProp || sequenceProp.value.trim() !== original) {
					setRawValueProp(component, "SEQUENCE", original, eol);
				}
				continue;
			}
			const sequenceProp = firstRawProp(component, "SEQUENCE");
			if (sequenceProp && sequenceProp.value.trim() !== desired) setRawValueProp(component, "SEQUENCE", desired, eol);
		}
	}
	void changed;
	void patch;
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
		// inviteStatus is server-set outbox state: never dropped or overwritten by a client patch.
		if (key === "inviteStatus") continue;
		if (!mappedKeys.has(key) && !KNOWN_EVENT_PROPS.has(key) && !hasOwn(event, key)) delete extra[key];
	}
	for (const [key, value] of Object.entries(event)) {
		// inviteStatus is server-set outbox state: never dropped or overwritten by a client patch.
		if (key === "inviteStatus" || DANGEROUS_KEYS.has(key) || KNOWN_EVENT_PROPS.has(key)) continue;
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
	const own = new Set((options.ownAddresses ?? input.ownAddresses ?? []).map(lowerAddress).filter(Boolean));
	let ownParticipation: string | undefined;
	let changedOwnParticipation: string | undefined;
	if (own.size && isPlainObject(event.participants)) {
		const previousParticipants = options.existing && isPlainObject(options.existing.participants) ? options.existing.participants : null;
		const previousStatus = new Map<string, string | undefined>();
		if (previousParticipants) {
			for (const previous of Object.values(previousParticipants)) {
				if (!isPlainObject(previous)) continue;
				const status = typeof previous.participationStatus === "string" ? previous.participationStatus : undefined;
				for (const value of [previous.email, previous.calendarAddress]) {
					if (typeof value !== "string" || !value) continue;
					const address = lowerAddress(value);
					if (address && !previousStatus.has(address)) previousStatus.set(address, status);
				}
			}
		}
		for (const participant of Object.values(participants)) {
			if (!participantIsOwn(participant, own)) continue;
			const status = participant.participationStatus;
			ownParticipation = status;
			if (!previousParticipants) continue;
			let previousKnown = false;
			let before: string | undefined;
			for (const value of [participant.email, participant.calendarAddress]) {
				if (typeof value !== "string" || !value) continue;
				const address = lowerAddress(value);
				if (address && previousStatus.has(address)) {
					previousKnown = true;
					before = previousStatus.get(address);
					break;
				}
			}
			if (previousKnown && status !== before) changedOwnParticipation = status;
		}
		if (changedOwnParticipation) ownParticipation = changedOwnParticipation;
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

function normalizeAllDayDatesForPatch(event: JscalendarEvent): boolean {
	let changed = false;
	if (typeof event.start === "string" && event.start.length >= 10 && event.start.slice(11) !== "00:00:00") {
		event.start = `${event.start.slice(0, 10)}T00:00:00`;
		changed = true;
	}
	if (typeof event.duration === "string") {
		const parts = parseDurationParts(event.duration);
		const days = Math.max(1, parts?.days ?? 0);
		const next = formatDurationDays(days);
		if (event.duration !== next) {
			event.duration = next;
			changed = true;
		}
	}
	if (isPlainObject(event.recurrenceOverrides)) {
		const out: Record<string, JscalendarPatchObject> = {};
		for (const [key, raw] of Object.entries(event.recurrenceOverrides)) {
			const newKey = normalizeKeyLocal(key, true);
			if (newKey !== key) changed = true;
			const patch = isPlainObject(raw) ? cloneJson(raw) as Record<string, unknown> : raw;
			if (isPlainObject(patch)) {
				if (typeof patch.start === "string") {
					const normalized = normalizeKeyLocal(patch.start, true);
					if (normalized !== patch.start) { patch.start = normalized; changed = true; }
				}
				if (typeof patch.duration === "string") {
					const parts = parseDurationParts(patch.duration);
					const normalized = formatDurationDays(Math.max(1, parts?.days ?? 0));
					if (normalized !== patch.duration) { patch.duration = normalized; changed = true; }
				}
			}
			out[newKey] = patch as JscalendarPatchObject;
		}
		event.recurrenceOverrides = out;
	}
	return changed;
}

const MAX_OVERRIDE_PARTICIPANT_COMBINATIONS = 10_000;

function combinedLimitExceeded(event: JscalendarEvent): boolean {
	if (!isPlainObject(event.recurrenceOverrides) || !isPlainObject(event.participants)) return false;
	return Object.keys(event.recurrenceOverrides).length * Object.keys(event.participants).length > MAX_OVERRIDE_PARTICIPANT_COMBINATIONS;
}

function byteLength(text: string): number {
	return new TextEncoder().encode(text).length;
}

function patchParentExists(existing: JscalendarEvent, segments: string[]): boolean {
	if (segments.length <= 1) return true;
	let current: unknown = existing;
	for (let index = 0; index < segments.length - 1; index++) {
		if (Array.isArray(current)) return false;
		if (!isPlainObject(current) || !hasOwn(current, segments[index])) return false;
		current = current[segments[index]];
	}
	return !Array.isArray(current);
}

function patchPathsOverlap(paths: string[][]): boolean {
	for (let left = 0; left < paths.length; left++) {
		for (let right = left + 1; right < paths.length; right++) {
			const a = paths[left], b = paths[right];
			const shorter = a.length <= b.length ? a : b;
			const longer = a.length <= b.length ? b : a;
			let prefix = true;
			for (let index = 0; index < shorter.length; index++) if (shorter[index] !== longer[index]) { prefix = false; break; }
			if (prefix) return true;
		}
	}
	return false;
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
	const parsedPaths: { key: string; segments: string[] }[] = [];
	for (const key of patchKeys) {
		const segments = pointerSegments(key);
		if (!segments || segments.length > MAX_PATCH_SEGMENTS || key.length > MAX_PATCH_PATH) {
			invalidPatchMessages.push(`invalid patch path ${key}`);
			continue;
		}
		parsedPaths.push({ key, segments });
		const top = segments[0];
		const value = patch[key];
		if (top === "virtualLocations" || top === "method" || top === "iCalendar" || top === "inviteStatus") {
			invalid.push(top);
			continue;
		}
		if (top === "calendarIds") {
			const valid = segments.length === 1 && isPlainObject(value) && Object.keys(value).length === 1 && Object.values(value)[0] === true;
			if (!valid) {
				invalid.push("calendarIds");
				continue;
			}
			entries.push({ segments, value });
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
					// JSCalendar 2.0 ignores a direct participants/*/calendarAddress pointer in an override.
					if (isIgnoredOverridePath(rest)) continue;
					if (isForbiddenOverridePath(rest)) {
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
	for (const entry of parsedPaths) {
		if (invalid.includes(entry.segments[0])) continue;
		if (!patchParentExists(existing, entry.segments)) invalidPatchMessages.push(`patch path ${entry.key} does not exist`);
	}
	if (!invalidPatchMessages.length && patchPathsOverlap(parsedPaths.map((entry) => entry.segments))) {
		invalidPatchMessages.push("overlapping patch paths");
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
	if (combinedLimitExceeded(next)) return { ok: false, error: { type: "invalidProperties", properties: ["recurrenceOverrides", "participants"], description: "too many recurrenceOverrides with participants" } };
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
			const durationZone = typeof next.timeZone === "string" && next.timeZone ? next.timeZone : accountZone;
			next.duration = durationBetween(startInstant, utcEndInstant, durationZone, false);
			changed.add("duration");
		}
		delete next.utcStart;
		delete next.utcEnd;
		if (!baseTimes && !next.start) return { ok: false, error: { type: "invalidProperties", properties: ["start"] } };
	}
	if (Boolean(next.showWithoutTime) && !Boolean(existing.showWithoutTime)) {
		if (normalizeAllDayDatesForPatch(next)) {
			changed.add("start");
			changed.add("duration");
			changed.add("recurrenceOverrides");
		}
	}
	normalizeOverrideParticipantMaps(next, existing);
	const issues = validateJscalendarEvent(next, {
		forWrite: true,
		existing,
		calendarId: changed.has("calendarIds") ? undefined : options.calendarId ?? input.calendarId,
		properties: changed,
	});
	if (issues.length) return { ok: false, error: { type: "invalidProperties", properties: issueProperties(issues), description: issues[0].description } };
	const times = timesFromEvent(next, accountZone);
	const timeChanged = changed.has("start") || changed.has("duration") || changed.has("timeZone") || changed.has("showWithoutTime");
	// Moving a repeating series' time moves its end too, exactly as the web PATCH does: a legacy end bound shifts by the
	// same wall-clock delta and a custom rule's UNTIL is rewritten with it; an explicit recurrenceRule patch wins.
	if (timeChanged && !changed.has("recurrenceRule") && input.master.repeat !== "none" && next.recurrenceRule) {
		const shifted = shiftSeriesTimes(input.master, times.startsAt, times.timeZoneRow);
		if (shifted.moved) {
			const ruleZone = times.timeZoneRow && !isUtcZoneName(times.timeZoneRow) ? times.timeZoneRow : "UTC";
			const ruleText = jscalendarToRrule(next.recurrenceRule, { eventZone: ruleZone, allDay: times.allDay });
			if (ruleText) {
				const movedRuleText = shiftRruleUntil(ruleText, shifted.shift, ruleZone, times.allDay);
				if (typeof movedRuleText === "string" && movedRuleText !== ruleText) {
					const movedRule = rruleToJscalendar(movedRuleText, { eventZone: ruleZone, allDay: times.allDay });
					if (movedRule) {
						next.recurrenceRule = movedRule;
						changed.add("recurrenceRule");
					}
				}
			}
		}
	}
	const sync = changed.has("recurrenceOverrides") || changed.has("participants") || changed.has("timeZone") || changed.has("showWithoutTime") ? syncOverridesFromEvent(next, input, times) : null;
	const full = fullRowFields(next, input, options, times);
	const master: CalendarEventRow = { ...input.master };
	const colorPatch = Object.entries(patch).find(([key]) => pointerSegments(key)?.[0] === "color");
	if (colorPatch) master.useCalendarColor = colorPatch[1] === null || colorPatch[1] === undefined;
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
	if (timeChanged && input.master.repeat !== "none") {
		const repeatKeys = ROW_KEYS_BY_PROP.recurrenceRule ?? [];
		for (const key of repeatKeys) {
			const value = full[key];
			if (value !== undefined) (master as unknown as Record<string, unknown>)[key] = value;
		}
	}
	if (sync) master.excludedOccurrences = sync.excludedOccurrences;
	let body: string;
	try {
		body = mergeBodyWithEvent(next, input.storedBody ?? options.baseBody ?? null, changed, times, options, accountZone, existing, patch);
	} catch (error) {
		if (error instanceof CalendarBodyLimitError) return { ok: false, error: { type: "invalidProperties", properties: ["recurrenceOverrides", "participants"], description: "resulting calendar object is too large" } };
		throw error;
	}
	if (typeof body !== "string" || byteLength(body) > MAX_CALENDAR_EVENT_BYTES) return { ok: false, error: { type: "invalidProperties", properties: ["recurrenceOverrides", "participants"], description: "resulting calendar object is too large" } };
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
	const userId = options.userId;
	const requestedCalendarIds = next.calendarIds;
	const firstCalendar = isPlainObject(requestedCalendarIds) && Object.keys(requestedCalendarIds).length === 1 ? Object.keys(requestedCalendarIds)[0] : undefined;
	const calendarId = options.calendarId ?? (userId ? `cal-${userId}` : undefined) ?? firstCalendar;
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
	if (combinedLimitExceeded(next)) return { ok: false, error: { type: "invalidProperties", properties: ["recurrenceOverrides", "participants"], description: "too many recurrenceOverrides with participants" } };
	normalizeOverrideParticipantMaps(next);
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
	try {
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
	} catch (error) {
		if (error instanceof CalendarBodyLimitError) return { ok: false, error: { type: "invalidProperties", properties: ["recurrenceOverrides", "participants"], description: "resulting calendar object is too large" } };
		throw error;
	}
	if (typeof state.body !== "string" || byteLength(state.body) > MAX_CALENDAR_EVENT_BYTES) return { ok: false, error: { type: "invalidProperties", properties: ["recurrenceOverrides", "participants"], description: "resulting calendar object is too large" } };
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
