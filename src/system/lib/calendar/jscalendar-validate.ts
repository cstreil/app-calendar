import {
	DANGEROUS_KEYS, MAX_ALERTS, MAX_LINKS, MAX_LOCATIONS, MAX_OVERRIDE_KEYS, MAX_OVERRIDES, MAX_PARTICIPANTS, MAX_RULE_KEYS, MAX_UID,
	isPlainObject, parseDurationParts, parseUtcDateTime, validMailAddress, validZone,
} from "./jscalendar-util";
import { parseLocalDateTime } from "./jscalendar-rrule";
import type {
	JscalendarEvent, JscalendarParticipant, ValidationIssue,
} from "./jscalendar-types";

export type JscalendarValidateOptions = {
	/** True for CalendarEvent/set create/update: read-only properties are refused and immutable ones compared with `existing`. */
	forWrite?: boolean;
	parseOutput?: boolean;
	/** The one calendar id allowed in calendarIds when the caller enforces a target (create/base path). */
	calendarId?: string;
	/** The stored event before an update, for immutable property checks. */
	existing?: JscalendarEvent;
	/** When set, only these top-level properties (and their dependencies) are checked. */
	properties?: Set<string>;
	enforceDateRange?: boolean;
};

const KNOWN_PROPERTIES = new Set([
	"@type", "version", "id", "baseEventId", "uid", "created", "updated", "sequence", "calendarIds", "isOrigin", "isDraft",
	"useDefaultAlerts", "title", "description", "descriptionContentType", "start", "duration", "timeZone", "endTimeZone",
	"showWithoutTime", "recurrenceRule", "recurrenceOverrides", "recurrenceId", "recurrenceIdTimeZone", "status", "privacy",
	"organizerCalendarAddress", "participants", "alerts", "locations", "mainLocationId", "virtualLocations", "color", "keywords",
	"categories", "links", "freeBusyStatus", "priority", "locale", "iCalendar", "method",
]);
const READ_ONLY = new Set(["virtualLocations", "method", "iCalendar"]);
const IMMUTABLE = new Set(["uid", "created", "id", "baseEventId", "isOrigin", "recurrenceId", "recurrenceIdTimeZone"]);
const FORBIDDEN_OVERRIDE = new Set([
	"@type", "version", "id", "baseEventId", "uid", "created", "updated", "sequence", "calendarIds", "isOrigin", "isDraft",
	"recurrenceRule", "recurrenceOverrides", "recurrenceId", "recurrenceIdTimeZone", "method", "privacy", "organizerCalendarAddress",
	"virtualLocations", "iCalendar",
]);
const RECURRENCE_RULE_KEYS = new Set([
	"@type", "frequency", "interval", "rscale", "skip", "firstDayOfWeek", "wkst", "byDay", "byMonthDay", "byMonth", "byYearDay",
	"byWeekNo", "byHour", "byMinute", "bySecond", "bySetPosition", "bySetPos", "count", "until",
]);
const URI_RE = /^[A-Za-z][A-Za-z0-9+.-]*:[^\s\u0000-\u001f\u007f]*$/;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const NAME_RE = /^[\p{L}\p{N}_@.:-][\p{L}\p{N}_@.:/-]*$/u;
const ID_RE = /^[A-Za-z0-9_-]{1,255}$/;
const COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|[A-Za-z]{1,32}|(?:rgb|rgba|hsl|hsla)\([^)]{1,80}\))$/;
const LANGUAGE_RE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;
const PARTICIPANT_KINDS = new Set(["individual", "group", "location", "resource"]);
const PARTICIPANT_ROLES = new Set(["chair", "required", "optional", "informational"]);
const PARTICIPATION_STATUSES = new Set(["needs-action", "accepted", "declined", "tentative", "delegated"]);
const VENDOR_VALUE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*:[^\s"\/~]{1,255}$/;
const validEnumValue = (value: unknown, allowed: Set<string>): boolean => typeof value === "string" && (allowed.has(value) || VENDOR_VALUE_RE.test(value));
const EVENT_STATUSES = new Set(["confirmed", "tentative", "cancelled"]);
const PRIVACIES = new Set(["public", "private", "secret"]);

const isString = (value: unknown): value is string => typeof value === "string";
const isNonNegativeInt = (value: unknown, max = 2_147_483_647): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;
const validLocal = (value: unknown): boolean => typeof value === "string" && value.length <= 32 && parseLocalDateTime(value) !== null;
const validUri = (value: unknown): boolean => typeof value === "string" && value.length <= 1024 && URI_RE.test(value) && CONTROL_RE.test(value) === false;
const validCalendarAddress = (value: unknown): boolean => {
	if (!validUri(value)) return false;
	const uri = value as string;
	if (!uri.toLowerCase().startsWith("mailto:")) return true;
	return validMailAddress(uri.slice("mailto:".length));
};
const validText = (value: unknown, max = 1_048_576): boolean => typeof value === "string" && value.length <= max && !/[\u0000\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const validBooleanMap = (value: unknown): boolean => isPlainObject(value) && Object.keys(value).length <= 500 && Object.entries(value).every(([key, flag]) => key.length > 0 && key.length <= 1024 && flag === true);

/** A direct participants/*&#47;calendarAddress pointer in an override is ignored (jscalendarbis section 3.3.4). */
export function isIgnoredOverridePath(segments: string[]): boolean {
	return segments[0] === "participants" && segments.length >= 3 && segments[2] === "calendarAddress";
}

/** Forbidden pointers inside one recurrenceOverrides patch value (jscal-bis section 3.3.4). */
export function isForbiddenOverridePath(segments: string[]): boolean {
	if (!segments.length) return false;
	const first = segments[0];
	if (FORBIDDEN_OVERRIDE.has(first)) return true;
	if (first === "excluded" && segments.length > 1) return true;
	if (first === "recurrenceRule" || first === "recurrenceOverrides") return true;
	return false;
}

/** Splits a flat or slash-separated override patch key into path segments. */
export function pointerSegments(path: string): string[] | null {
	if (typeof path !== "string" || !path || path.length > 4096) return null;
	let body = path;
	if (body.startsWith("/")) body = body.slice(1);
	if (!body) return null;
	const raw = body.split("/");
	if (raw.length > 32) return null;
	const segments: string[] = [];
	for (const part of raw) {
		if (part === "" || part === "." || part === "..") return null;
		let decoded = "";
		for (let index = 0; index < part.length; index++) {
			const char = part[index];
			if (char === "~") {
				const next = part[index + 1];
				if (next !== "0" && next !== "1") return null;
				decoded += next === "1" ? "/" : "~";
				index++;
			} else decoded += char;
		}
		if (DANGEROUS_KEYS.has(decoded)) return null;
		segments.push(decoded);
	}
	return segments;
}

function validateParticipantPatch(value: unknown, path: string, issues: ValidationIssue[]): void {
	if (!isPlainObject(value)) {
		issues.push({ property: path, description: "participant must be an object" });
		return;
	}
	if (value["@type"] !== undefined && value["@type"] !== "Participant") issues.push({ property: path, description: "invalid @type" });
	if (value.name !== undefined && !validText(value.name, 1000)) issues.push({ property: path, description: "name must be a string" });
	if (value.email !== undefined && (typeof value.email !== "string" || !validText(value.email, 320) || !validMailAddress(value.email))) issues.push({ property: path, description: "invalid email" });
	if (value.calendarAddress !== undefined && !validCalendarAddress(value.calendarAddress)) issues.push({ property: path, description: "invalid calendarAddress" });
	if (value.participationStatus !== undefined && !validEnumValue(value.participationStatus, PARTICIPATION_STATUSES)) issues.push({ property: path, description: "invalid participationStatus" });
	if (value.isOwner !== undefined && typeof value.isOwner !== "boolean") issues.push({ property: path, description: "invalid isOwner" });
	if (value.expectReply !== undefined && typeof value.expectReply !== "boolean") issues.push({ property: path, description: "invalid expectReply" });
	if (value.scheduleSequence !== undefined && !isNonNegativeInt(value.scheduleSequence)) issues.push({ property: path, description: "invalid scheduleSequence" });
	if (value.scheduleUpdated !== undefined && !parseUtcDateTime(value.scheduleUpdated)) issues.push({ property: path, description: "invalid scheduleUpdated" });
}

function validateParticipant(value: unknown, path: string, issues: ValidationIssue[]): void {
	if (!isPlainObject(value)) {
		issues.push({ property: path, description: "participant must be an object" });
		return;
	}
	if (value["@type"] !== undefined && value["@type"] !== "Participant") issues.push({ property: path, description: "invalid @type" });
	if (value.name !== undefined && !validText(value.name, 1000)) issues.push({ property: path, description: "name must be a string" });
	if (value.email !== undefined && (typeof value.email !== "string" || !validText(value.email, 320) || !validMailAddress(value.email))) issues.push({ property: path, description: "invalid email" });
	if (value.calendarAddress !== undefined && !validCalendarAddress(value.calendarAddress)) issues.push({ property: path, description: "invalid calendarAddress" });
	if (value.kind !== undefined && !validEnumValue(value.kind, PARTICIPANT_KINDS)) issues.push({ property: path, description: "invalid kind" });
	if (value.role !== undefined && !validEnumValue(value.role, PARTICIPANT_ROLES)) issues.push({ property: path, description: "invalid role" });
	if (value.participationStatus !== undefined && !validEnumValue(value.participationStatus, PARTICIPATION_STATUSES)) issues.push({ property: path, description: "invalid participationStatus" });
	if (value.isOwner !== undefined && typeof value.isOwner !== "boolean") issues.push({ property: path, description: "isOwner must be boolean" });
	if (value.expectReply !== undefined && typeof value.expectReply !== "boolean") issues.push({ property: path, description: "expectReply must be boolean" });
	if (value.sentBy !== undefined && (!isString(value.sentBy) || !validMailAddress(value.sentBy))) issues.push({ property: path, description: "invalid sentBy" });
	const needsAddress = value.kind !== undefined || value.role !== undefined || value.participationStatus !== undefined || value.isOwner !== undefined || value.expectReply !== undefined || value.sentBy !== undefined || value.delegatedTo !== undefined || value.delegatedFrom !== undefined || value.memberOf !== undefined;
	if (needsAddress && value.calendarAddress === undefined) issues.push({ property: path, description: "participant properties require calendarAddress" });
	for (const key of ["delegatedTo", "delegatedFrom", "memberOf"] as const) {
		const map = value[key];
		if (map !== undefined && !(isPlainObject(map) && Object.entries(map).every(([entry, flag]) => entry.length > 0 && entry.length <= 1024 && validUri(entry) && flag === true))) issues.push({ property: path, description: `invalid ${key}` });
	}
	if (value.scheduleSequence !== undefined && !isNonNegativeInt(value.scheduleSequence)) issues.push({ property: path, description: "invalid scheduleSequence" });
	if (value.scheduleUpdated !== undefined && !parseUtcDateTime(value.scheduleUpdated)) issues.push({ property: path, description: "invalid scheduleUpdated" });
	if (Object.keys(value).length > 64) issues.push({ property: path, description: "too many participant properties" });
}

function validateParticipants(value: unknown, issues: ValidationIssue[]): void {
	if (!isPlainObject(value)) {
		issues.push({ property: "participants", description: "participants must be an object" });
		return;
	}
	const entries = Object.entries(value);
	if (entries.length > MAX_PARTICIPANTS) issues.push({ property: "participants", description: "too many participants" });
	for (const [id, participant] of entries) {
		if (!ID_RE.test(id)) {
			issues.push({ property: "participants", description: "invalid participant id" });
			continue;
		}
		validateParticipant(participant, `participants/${id}`, issues);
	}
}

function validateRelatedTo(value: unknown, path: string, issues: ValidationIssue[], keyPattern: RegExp): void {
	if (!isPlainObject(value)) {
		issues.push({ property: path, description: "relatedTo must be an object" });
		return;
	}
	const entries = Object.entries(value);
	if (entries.length > 500) issues.push({ property: path, description: "too many relatedTo entries" });
	for (const [key, relation] of entries) {
		if (!key || key.length > 1024 || CONTROL_RE.test(key) || !keyPattern.test(key)) {
			issues.push({ property: path, description: "invalid relatedTo key" });
			continue;
		}
		if (!isPlainObject(relation)) {
			issues.push({ property: path, description: "relatedTo values must be Relation objects" });
			continue;
		}
		if (relation["@type"] !== undefined && relation["@type"] !== "Relation") issues.push({ property: path, description: "invalid Relation @type" });
		if (relation.relation !== undefined) {
			if (!isPlainObject(relation.relation) || Object.keys(relation.relation).length > 64) issues.push({ property: path, description: "invalid Relation relation" });
			else for (const [type, flag] of Object.entries(relation.relation)) {
				if (!type || type.length > 255 || CONTROL_RE.test(type) || flag !== true) {
					issues.push({ property: path, description: "invalid Relation relation entry" });
					break;
				}
			}
		}
		const extra = Object.keys(relation).filter((key) => key !== "@type" && key !== "relation");
		if (extra.length) issues.push({ property: path, description: "invalid Relation property" });
	}
}

function validateAlerts(value: unknown, issues: ValidationIssue[]): void {
	if (!isPlainObject(value)) {
		issues.push({ property: "alerts", description: "alerts must be an object" });
		return;
	}
	const entries = Object.entries(value);
	if (entries.length > MAX_ALERTS) issues.push({ property: "alerts", description: "too many alerts" });
	for (const [id, alert] of entries) {
		if (!ID_RE.test(id)) {
			issues.push({ property: "alerts", description: "invalid alert id" });
			continue;
		}
		if (!isPlainObject(alert)) {
			issues.push({ property: "alerts", description: "alert must be an object" });
			continue;
		}
		if (alert["@type"] !== undefined && alert["@type"] !== "Alert") issues.push({ property: "alerts", description: "invalid @type" });
		if (alert.action !== undefined && !(alert.action === "display" || alert.action === "email" || (typeof alert.action === "string" && VENDOR_VALUE_RE.test(alert.action)))) issues.push({ property: "alerts", description: "invalid action" });
		if (alert.acknowledged !== undefined && !parseUtcDateTime(alert.acknowledged)) issues.push({ property: "alerts", description: "invalid acknowledged" });
		if (alert.relatedTo !== undefined) validateRelatedTo(alert.relatedTo, "alerts", issues, ID_RE);
		if (alert.trigger === undefined) issues.push({ property: "alerts", description: "trigger is mandatory" });
		else if (!isPlainObject(alert.trigger)) issues.push({ property: "alerts", description: "invalid trigger" });
		else {
			const trigger = alert.trigger;
			if (Object.keys(trigger).length > 32) issues.push({ property: "alerts", description: "too many trigger properties" });
			if (trigger["@type"] === "OffsetTrigger") {
				if (parseDurationParts(trigger.offset) === null) issues.push({ property: "alerts", description: "invalid offset" });
				if (trigger.relativeTo !== undefined && trigger.relativeTo !== "start" && trigger.relativeTo !== "end") issues.push({ property: "alerts", description: "invalid relativeTo" });
			} else if (trigger["@type"] === "AbsoluteTrigger") {
				if (!parseUtcDateTime(trigger.when)) issues.push({ property: "alerts", description: "invalid when" });
			} else if (trigger["@type"] !== undefined && typeof trigger["@type"] !== "string") issues.push({ property: "alerts", description: "invalid trigger type" });
		}
	}
}

function validateLocations(value: unknown, mainLocationId: unknown, issues: ValidationIssue[]): void {
	if (!isPlainObject(value)) {
		issues.push({ property: "locations", description: "locations must be an object" });
		return;
	}
	const entries = Object.entries(value);
	if (entries.length > MAX_LOCATIONS) issues.push({ property: "locations", description: "too many locations" });
	for (const [id, location] of entries) {
		if (!ID_RE.test(id) || !isPlainObject(location)) {
			issues.push({ property: "locations", description: "invalid location" });
			continue;
		}
		if (location.name !== undefined && !validText(location.name, 1000)) issues.push({ property: "locations", description: "invalid location name" });
		if (location.description !== undefined && !validText(location.description, 4000)) issues.push({ property: "locations", description: "invalid location description" });
		if (location.timeZone !== undefined && !validZone(location.timeZone)) issues.push({ property: "locations", description: "invalid location timeZone" });
	}
	if (mainLocationId !== undefined && mainLocationId !== null) {
		if (!isString(mainLocationId) || !hasOwnSafe(value, mainLocationId)) issues.push({ property: "mainLocationId", description: "mainLocationId must name a location" });
	}
}

function hasOwnSafe(value: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(value, key);
}

function validateLinks(value: unknown, issues: ValidationIssue[]): void {
	if (!isPlainObject(value)) {
		issues.push({ property: "links", description: "links must be an object" });
		return;
	}
	const entries = Object.entries(value);
	if (entries.length > MAX_LINKS) issues.push({ property: "links", description: "too many links" });
	for (const [id, link] of entries) {
		if (!ID_RE.test(id) || !isPlainObject(link)) {
			issues.push({ property: "links", description: "invalid link" });
			continue;
		}
		if (hasOwnSafe(link, "blobId")) issues.push({ property: "links", description: "blobId is not supported (no managed attachments)" });
		if (!isString(link.href) || !link.href || link.href.length > 1_048_576 || CONTROL_RE.test(link.href)) issues.push({ property: "links", description: "invalid href" });
		if (link.contentType !== undefined && (!isString(link.contentType) || link.contentType.length > 255 || CONTROL_RE.test(link.contentType))) issues.push({ property: "links", description: "invalid contentType" });
		if (link.size !== undefined && !isNonNegativeInt(link.size, Number.MAX_SAFE_INTEGER)) issues.push({ property: "links", description: "invalid size" });
		if (link.rel !== undefined && !validText(link.rel, 255)) issues.push({ property: "links", description: "invalid rel" });
		if (link.cid !== undefined && !validText(link.cid, 1024)) issues.push({ property: "links", description: "invalid cid" });
		if (link.title !== undefined && !validText(link.title, 1024)) issues.push({ property: "links", description: "invalid link title" });
		if (link.display !== undefined) {
			const validDisplay = isPlainObject(link.display) && Object.keys(link.display).length <= 32
				&& Object.entries(link.display).every(([key, flag]) => (["badge", "graphic", "fullsize", "thumbnail"].includes(key) || VENDOR_VALUE_RE.test(key)) && flag === true);
			if (!validDisplay) issues.push({ property: "links", description: "invalid display" });
			if (link.rel !== "icon") issues.push({ property: "links", description: "display requires rel icon" });
		}
	}
}

function validateRecurrenceRule(rule: unknown, issues: ValidationIssue[]): void {
	if (!isPlainObject(rule)) {
		issues.push({ property: "recurrenceRule", description: "recurrenceRule must be an object" });
		return;
	}
	const keys = Object.keys(rule);
	if (keys.length > MAX_RULE_KEYS || keys.some((key) => !RECURRENCE_RULE_KEYS.has(key))) {
		issues.push({ property: "recurrenceRule", description: "invalid recurrenceRule property" });
		return;
	}
	const frequencies = new Set(["secondly", "minutely", "hourly", "daily", "weekly", "monthly", "yearly"]);
	if (!isString(rule.frequency) || !frequencies.has(rule.frequency)) {
		issues.push({ property: "recurrenceRule", description: "invalid frequency" });
		return;
	}
	if (rule["@type"] !== undefined && rule["@type"] !== "RecurrenceRule") issues.push({ property: "recurrenceRule", description: "invalid @type" });
	if (rule.interval !== undefined && (typeof rule.interval !== "number" || !Number.isInteger(rule.interval) || rule.interval < 1 || rule.interval > 999)) issues.push({ property: "recurrenceRule", description: "invalid interval" });
	if (rule.count !== undefined && !isNonNegativeInt(rule.count, 2_147_483_647)) issues.push({ property: "recurrenceRule", description: "invalid count" });
	if (rule.until !== undefined && !validLocal(rule.until)) issues.push({ property: "recurrenceRule", description: "invalid until" });
	if (rule.rscale !== undefined && (!isString(rule.rscale) || !/^[A-Za-z0-9-]{1,64}$/.test(rule.rscale))) issues.push({ property: "recurrenceRule", description: "invalid rscale" });
	if (rule.skip !== undefined && rule.skip !== "omit" && rule.skip !== "backward" && rule.skip !== "forward") issues.push({ property: "recurrenceRule", description: "invalid skip" });
	for (const key of ["firstDayOfWeek", "wkst"] as const) {
		if (rule[key] !== undefined && !["mo", "tu", "we", "th", "fr", "sa", "su"].includes(String(rule[key]))) issues.push({ property: "recurrenceRule", description: `invalid ${key}` });
	}
	if (rule.byDay !== undefined) {
		if (!Array.isArray(rule.byDay) || !rule.byDay.length || rule.byDay.length > 366) issues.push({ property: "recurrenceRule", description: "invalid byDay" });
		else for (const day of rule.byDay) {
			if (!isPlainObject(day) || (day["@type"] !== undefined && day["@type"] !== "NDay") || !["mo", "tu", "we", "th", "fr", "sa", "su"].includes(String(day.day)) || (day.nthOfPeriod !== undefined && (typeof day.nthOfPeriod !== "number" || !Number.isInteger(day.nthOfPeriod) || day.nthOfPeriod === 0 || Math.abs(day.nthOfPeriod) > 366))) {
				issues.push({ property: "recurrenceRule", description: "invalid byDay item" });
				break;
			}
		}
	}
	if (rule.byMonth !== undefined) {
		const months = rule.byMonth;
		if (!Array.isArray(months) || !months.length || months.length > 366 || months.some((item) => typeof item !== "string" || !/^\d{1,2}L?$/.test(item) || Number(item.replace(/L$/, "")) < 1 || Number(item.replace(/L$/, "")) > 13)) {
			issues.push({ property: "recurrenceRule", description: "invalid byMonth" });
		}
	}
	const intLists: [string, number, number, boolean][] = [
		["byMonthDay", -31, 31, true], ["byYearDay", -366, 366, true], ["byWeekNo", -53, 53, true],
		["byHour", 0, 23, false], ["byMinute", 0, 59, false], ["bySecond", 0, 60, false], ["bySetPosition", -366, 366, true], ["bySetPos", -366, 366, true],
	];
	for (const [key, min, max, nonZero] of intLists) {
		const value = rule[key];
		if (value === undefined) continue;
		if (!Array.isArray(value) || !value.length || value.length > 366) {
			issues.push({ property: "recurrenceRule", description: `invalid ${key}` });
			continue;
		}
		const bad = value.some((item) => typeof item !== "number" || !Number.isInteger(item) || item < min || item > max || (nonZero && item === 0));
		if (bad) issues.push({ property: "recurrenceRule", description: `invalid ${key}` });
	}
}

/** Validates one recurrenceOverrides patch object (or flat pointer map) for forbidden pointers and field values. */
export function validateOverridePatchObject(patch: unknown, prefix: string, issues: ValidationIssue[], validateValue?: (segments: string[], value: unknown) => void): void {
	if (!isPlainObject(patch)) {
		issues.push({ property: prefix, description: "override patch must be an object" });
		return;
	}
	const keys = Object.keys(patch);
	if (keys.length > MAX_OVERRIDE_KEYS) {
		issues.push({ property: prefix, description: "too many properties in override patch" });
		return;
	}
	for (const key of keys) {
		const value = patch[key];
		const segments = key.includes("/") || key.startsWith("/") ? pointerSegments(key) : [key];
		if (!segments) {
			issues.push({ property: "recurrenceOverrides", description: `invalid override pointer ${key}` });
			continue;
		}
		if (isForbiddenOverridePath(segments)) {
			issues.push({ property: "recurrenceOverrides", description: `forbidden override pointer ${key}` });
			continue;
		}
		if (segments[0] === "excluded") {
			if (segments.length !== 1 || typeof value !== "boolean") issues.push({ property: "recurrenceOverrides", description: "excluded must be true" });
			continue;
		}
		if (segments[0] === "participants") {
			if (isIgnoredOverridePath(segments)) continue;
			if (segments.length === 1) {
				if (value !== null && !isPlainObject(value)) issues.push({ property: "recurrenceOverrides", description: "invalid override participants" });
				else if (isPlainObject(value)) {
					for (const [id, partial] of Object.entries(value)) {
						if (!ID_RE.test(id) || !isPlainObject(partial)) {
							issues.push({ property: "recurrenceOverrides", description: "invalid override participant" });
							continue;
						}
						validateParticipantPatch(partial, `recurrenceOverrides/${id}`, issues);
					}
				}
				continue;
			}
			if (segments.length >= 2) {
				const field = segments[segments.length - 1];
				if (segments.length === 2) {
					if (value !== null && !isPlainObject(value)) issues.push({ property: "recurrenceOverrides", description: "invalid override participant" });
					else if (isPlainObject(value)) validateParticipantPatch(value, "recurrenceOverrides", issues);
				} else if (field === "calendarAddress") {
					continue;
				} else if (field === "participationStatus" && value !== null && !PARTICIPATION_STATUSES.has(String(value))) issues.push({ property: "recurrenceOverrides", description: "invalid participationStatus" });
				else if (field === "isOwner" && value !== null && typeof value !== "boolean") issues.push({ property: "recurrenceOverrides", description: "invalid isOwner" });
				continue;
			}
		}
		validateValue?.(segments, value);
	}
}

function validateOverrides(value: unknown, issues: ValidationIssue[]): void {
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
			issues.push({ property: "recurrenceOverrides", description: "invalid recurrenceOverrides key" });
			continue;
		}
		const prefix = `recurrenceOverrides/${key}`;
		validateOverridePatchObject(patch, prefix, issues, (segments, fieldValue) => {
			const field = segments[0];
			if (segments.length > 1) {
				if (field === "locations" && fieldValue !== null && typeof fieldValue !== "string") issues.push({ property: "recurrenceOverrides", description: "invalid override locations" });
				else if (field === "alerts" && fieldValue !== null && typeof fieldValue !== "string" && typeof fieldValue !== "boolean") issues.push({ property: "recurrenceOverrides", description: "invalid override alerts" });
				return;
			}
			if (field === "start" && fieldValue !== null && !validLocal(fieldValue)) issues.push({ property: "recurrenceOverrides", description: "invalid override start" });
			else if (field === "duration" && fieldValue !== null && parseDurationParts(fieldValue) === null) issues.push({ property: "recurrenceOverrides", description: "invalid override duration" });
			else if (field === "title" && fieldValue !== null && !validText(fieldValue, 4000)) issues.push({ property: "recurrenceOverrides", description: "invalid override title" });
			else if (field === "description" && fieldValue !== null && !validText(fieldValue, 64_000)) issues.push({ property: "recurrenceOverrides", description: "invalid override description" });
			else if (field === "status" && fieldValue !== null && !EVENT_STATUSES.has(String(fieldValue))) issues.push({ property: "recurrenceOverrides", description: "invalid override status" });
			else if (field === "locations" && fieldValue !== null) validateLocations(fieldValue, undefined, issues);
			else if (field === "alerts" && fieldValue !== null) validateAlerts(fieldValue, issues);
		});
	}
}

/** Validates a JSCalendar Event, returning every issue found; an empty list means valid. */
export function validateJscalendarEvent(event: unknown, options: JscalendarValidateOptions = {}): ValidationIssue[] {
	const issues: ValidationIssue[] = [];
	if (!isPlainObject(event)) return [{ property: "@type", description: "event must be an object" }];
	const forWrite = options.forWrite === true;
	const props = options.properties;
	const want = (property: string) => !props || props.has(property);
	const fail = (property: string, description: string) => issues.push({ property, description });
	const keys = Object.keys(event);
	if (keys.length > 1000) fail("@type", "too many properties");
	for (const key of keys) {
		if (DANGEROUS_KEYS.has(key)) {
			fail(key, "forbidden property name");
			continue;
		}
		if (forWrite && READ_ONLY.has(key) && event[key] !== undefined && event[key] !== null) {
			fail(key, `${key} is read-only`);
			continue;
		}
		if (forWrite && IMMUTABLE.has(key) && options.existing && !options.parseOutput && JSON.stringify(event[key] ?? null) !== JSON.stringify(options.existing[key] ?? null)) {
			if (key === "uid" || key === "id" || key === "baseEventId" || key === "created" || key === "isOrigin" || key === "recurrenceId" || key === "recurrenceIdTimeZone") fail(key, `${key} is immutable`);
		}
	}
	if (event["@type"] !== undefined && event["@type"] !== "Event") fail("@type", "must be Event");
	if (event.version !== undefined && event.version !== "2.0") fail("version", "must be 2.0");
	if (event.id !== undefined && event.id !== null && !idValid(event.id)) fail("id", "invalid id");
	if (event.baseEventId !== undefined && event.baseEventId !== null && !idValid(event.baseEventId)) fail("baseEventId", "invalid baseEventId");
	if (event.uid !== undefined) {
		if (!isString(event.uid) || !event.uid.trim() || event.uid.length > MAX_UID || /[\u0000-\u001f\u007f]/.test(event.uid)) fail("uid", "invalid uid");
	}
	if (event.created !== undefined && !parseUtcDateTime(event.created)) fail("created", "invalid created");
	if (event.updated !== undefined && !parseUtcDateTime(event.updated)) fail("updated", "invalid updated");
	if (event.sequence !== undefined && !isNonNegativeInt(event.sequence)) fail("sequence", "invalid sequence");
	if (event.calendarIds !== undefined && event.calendarIds !== null) {
		if (!isPlainObject(event.calendarIds)) fail("calendarIds", "calendarIds must be an object");
		else {
			const entries = Object.entries(event.calendarIds);
			if (!entries.length || entries.some(([, flag]) => flag !== true)) fail("calendarIds", "calendarIds values must be true");
			if (options.calendarId && (entries.length !== 1 || event.calendarIds[options.calendarId] !== true)) fail("calendarIds", "calendarIds must name this calendar");
		}
	}
	for (const key of ["isOrigin", "isDraft", "useDefaultAlerts", "showWithoutTime"] as const) {
		if (event[key] !== undefined && event[key] !== null && typeof event[key] !== "boolean") fail(key, `${key} must be boolean`);
	}
	if (forWrite && event.isDraft === true && options.existing && options.existing.isDraft === false) fail("isDraft", "isDraft cannot become true");
	if (event.title !== undefined && !validText(event.title, 4000)) fail("title", "title must be a string");
	if (event.description !== undefined && event.description !== null && !validText(event.description, 64_000)) fail("description", "description must be a string");
	if (event.descriptionContentType !== undefined && event.descriptionContentType !== "text/plain") fail("descriptionContentType", "only text/plain is supported");
	if (event.start !== undefined && !validLocal(event.start)) fail("start", "invalid LocalDateTime");
	if (event.start !== undefined && options.enforceDateRange !== false) {
		const fields = parseLocalDateTime(event.start as string);
		if (fields && (fields.getUTCFullYear() < 1900 || fields.getUTCFullYear() > 2200)) fail("start", "date outside 1900..2200");
	}
	if (event.duration !== undefined && event.duration !== null) {
		const duration = parseDurationParts(event.duration);
		if (!duration || duration.negative) fail("duration", "invalid duration");
	}
	if (event.timeZone !== undefined && event.timeZone !== null && !validZone(event.timeZone)) fail("timeZone", "invalid timeZone");
	if (event.endTimeZone !== undefined && event.endTimeZone !== null && !validZone(event.endTimeZone)) fail("endTimeZone", "invalid endTimeZone");
	if (event.showWithoutTime === true && event.timeZone !== undefined && event.timeZone !== null) fail("timeZone", "timeZone cannot be set when showWithoutTime is true");
	if (event.recurrenceRule !== undefined && event.recurrenceRule !== null) validateRecurrenceRule(event.recurrenceRule, issues);
	if (event.recurrenceOverrides !== undefined) validateOverrides(event.recurrenceOverrides, issues);
	if (event.recurrenceId !== undefined && event.recurrenceId !== null && !validLocal(event.recurrenceId)) fail("recurrenceId", "invalid recurrenceId");
	if (event.recurrenceIdTimeZone !== undefined && event.recurrenceIdTimeZone !== null && !validZone(event.recurrenceIdTimeZone)) fail("recurrenceIdTimeZone", "invalid recurrenceIdTimeZone");
	if (event.status !== undefined && !EVENT_STATUSES.has(String(event.status))) fail("status", "invalid status");
	if (event.privacy !== undefined && !PRIVACIES.has(String(event.privacy))) fail("privacy", "invalid privacy");
	if (event.organizerCalendarAddress !== undefined && event.organizerCalendarAddress !== null && !validCalendarAddress(event.organizerCalendarAddress)) fail("organizerCalendarAddress", "invalid organizerCalendarAddress");
	if (event.participants !== undefined && event.participants !== null) validateParticipants(event.participants, issues);
	if (event.relatedTo !== undefined && event.relatedTo !== null) validateRelatedTo(event.relatedTo, "relatedTo", issues, /^[^\s\u0000-\u001f\u007f]+$/);
	if (event.organizerCalendarAddress && event.organizerCalendarAddress !== null) {
		const participants = isPlainObject(event.participants) ? Object.values(event.participants) : [];
		if (!participants.some((participant) => isPlainObject(participant) && typeof participant.calendarAddress === "string" && participant.calendarAddress)) {
			fail("organizerCalendarAddress", "organizer requires at least one participant with a calendarAddress");
		}
	}
	if (event.alerts !== undefined && event.alerts !== null) validateAlerts(event.alerts, issues);
	if (event.locations !== undefined && event.locations !== null) validateLocations(event.locations, event.mainLocationId, issues);
	if (event.mainLocationId !== undefined && event.mainLocationId !== null) {
		if (!isString(event.mainLocationId)) fail("mainLocationId", "mainLocationId must be a string");
		else if (!(isPlainObject(event.locations) && hasOwnSafe(event.locations, event.mainLocationId))) fail("mainLocationId", "mainLocationId must name a location");
	}
	if (event.virtualLocations !== undefined && event.virtualLocations !== null) {
		if (!forWrite) {
			if (!isPlainObject(event.virtualLocations)) fail("virtualLocations", "virtualLocations must be an object");
		}
	}
	if (event.color !== undefined && event.color !== null && (!isString(event.color) || !COLOR_RE.test(event.color))) fail("color", "invalid color");
	if (event.keywords !== undefined) {
		if (!isPlainObject(event.keywords) || Object.keys(event.keywords).length > 500 || Object.entries(event.keywords).some(([key, flag]) => !key || key.length > 255 || flag !== true)) fail("keywords", "invalid keywords");
	}
	if (event.categories !== undefined) {
		const valid = isPlainObject(event.categories) && Object.keys(event.categories).length <= 500
			&& Object.entries(event.categories).every(([key, flag]) => validUri(key) && flag === true);
		if (!valid) fail("categories", "invalid categories");
	}
	if (event.links !== undefined && event.links !== null) validateLinks(event.links, issues);
	if (event.freeBusyStatus !== undefined && event.freeBusyStatus !== "free" && event.freeBusyStatus !== "busy") fail("freeBusyStatus", "invalid freeBusyStatus");
	if (event.priority !== undefined && (!isNonNegativeInt(event.priority, 9))) fail("priority", "priority must be 0..9");
	if (event.locale !== undefined && (!isString(event.locale) || !LANGUAGE_RE.test(event.locale))) fail("locale", "invalid locale");
	if (event.method !== undefined && !forWrite && typeof event.method !== "string") fail("method", "invalid method");
	void KNOWN_PROPERTIES;
	void want;
	if (props) return issues.filter((issue) => props.has(issue.property) || (issue.property === "organizerCalendarAddress" && (props.has("participants") || props.has("organizerCalendarAddress"))) || (issue.property.startsWith("recurrenceOverrides") && props.has("recurrenceOverrides")) || (issue.property.startsWith("participants") && props.has("participants")));
	return issues;
}

function idValid(value: unknown): boolean {
	return typeof value === "string" ? value.length > 0 && value.length <= 255 && CONTROL_RE.test(value) === false : typeof value === "string";
}
