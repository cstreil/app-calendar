import { buildVevent, validTimeZone, type FeedEvent } from "../system/lib/calendar/feed";
import { escapeIcsText, formatIcsUtc } from "@mailflare/plugin-sdk/host/lib/calendar/ics";
import { parseIcsDate } from "@mailflare/plugin-sdk/host/lib/calendar/invite";
import { buildVtimezone } from "../system/lib/calendar/vtimezone";
import { parseCalendarRepeatDays, parseExcludedOccurrences } from "@mailflare/plugin-sdk/host/lib/calendar/recurrence";
import { zonedDateFields } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { expandRrule, parseRrule, repeatMatchesRule } from "@mailflare/plugin-sdk/host/lib/calendar/rrule";
import {
	editRawProp, firstRawProp, isRawComponent, isRawProp, makeRawComponent, makeRawProp, parseRawCalendar, rawChildren, rawPropFromText, rawProps,
	removeRawProps, replaceRawProps, serializeRawCalendar,
} from "../system/lib/calendar/jscalendar-ical";
import type { RawIcsComponent, RawIcsDocument, RawIcsProperty } from "../system/lib/calendar/jscalendar-types";
import { occurrenceOwnAnswers, receivedInvitationAnswer, type OccurrenceResponseLike, type OwnAnswerStatus } from "../system/lib/calendar/own-answer";
import { davColorNameFor } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import type { CalendarResource, EventRow } from "./calendar-render";

const legacyChosenColor = (color: string | null | undefined) => {
	const raw = (color ?? "").trim().toLowerCase();
	return !!raw && raw !== "blue" && raw !== "#2563eb";
};

/** The CSS3 colour name an event renders with: its own chosen colour, or null while it uses its calendar's colour. */
export const eventColor = (row: EventRow): string | null => {
	if (typeof row.color !== "string") return null;
	// Before the multiple-calendar migration the flag is missing; the same backfill rule tells a chosen colour apart.
	if (row.useCalendarColor === false || (row.useCalendarColor === undefined && legacyChosenColor(row.color))) return davColorNameFor(row.color);
	return null;
};

/** Sets or removes the COLOR property of a stored body's master VEVENT, keeping every other line byte for byte. */
export function applyEventColorToBody(body: string, color: string | null): string {
	const doc = parseRawCalendar(body);
	if (!doc) return body;
	const events = rawChildren(doc.root, "VEVENT");
	if (!events.length) return body;
	const master = events.find((event) => !firstRawProp(event, "RECURRENCE-ID")) ?? events[0];
	if (!color) {
		let changed = false;
		for (const event of events) {
			if (!firstRawProp(event, "COLOR")) continue;
			removeRawProps(event, ["COLOR"]);
			changed = true;
		}
		return changed ? serializeRawCalendar(doc) : body;
	}
	const wanted = color.trim().toLowerCase();
	if (firstRawProp(master, "COLOR")?.value.trim().toLowerCase() === wanted) return body;
	replaceRawProps(master, ["COLOR"], [makeRawProp("COLOR", {}, color, doc.eol)]);
	for (const event of events) {
		if (event === master) continue;
		const existing = firstRawProp(event, "COLOR");
		if (!existing || existing.value.trim().toLowerCase() === wanted) continue;
		replaceRawProps(event, ["COLOR"], [makeRawProp("COLOR", {}, color, doc.eol)]);
	}
	return serializeRawCalendar(doc);
}

/** A row as the VEVENT builder reads it; `excluded` instants are left out of the exclusions (an override row stands in for them). */
export const feedRow = (row: EventRow, excluded?: Set<number>): FeedEvent => ({
	...row,
	repeat: row.repeat,
	excludedOccurrences: excluded ? JSON.stringify(parseExcludedOccurrences(row.excludedOccurrences).filter((at) => !excluded.has(at))) : row.excludedOccurrences,
});

const seconds = (date: Date | null) => (date ? Math.floor(date.getTime() / 1000) : null);

/** The row fields a DAV body is generated from, in one canonical form (timestamps in whole seconds, as the database keeps them). */
const project = (row: EventRow) => [row.title, row.description, row.location, row.attendees, row.attendeeResponses ?? "", row.repeat, row.rrule ?? "", row.repeatDays, row.repeatAnchorDay, seconds(row.repeatUntil), row.excludedOccurrences, row.timeZone ?? "", seconds(row.startsAt), seconds(row.endsAt), row.allDay, row.reminderMinutes ?? null, row.responseStatus ?? "", seconds(row.recurrenceId)];
const colorProject = (row: EventRow) => [row.color ?? "", row.useCalendarColor === undefined ? "" : row.useCalendarColor ? 1 : 0];

async function digestRows(master: EventRow, ordered: EventRow[], colorAware: boolean): Promise<string> {
	const payload = colorAware
		? [project(master), colorProject(master), ...ordered.map((row) => [project(row), colorProject(row)])]
		: [project(master), ...ordered.map(project)];
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(payload)));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * SHA-256 of the projected fields of a resource's rows, including the event colour state. Stored beside the body a
 * client PUT: while the rows still hash to the same value the body is exactly what the client sent, so it is served
 * byte for byte; once a Mailflare-side edit changes a watched field, the next read merges that edit into the body.
 */
export async function rowsHash(master: EventRow, overrides: EventRow[]): Promise<string> {
	const ordered = [...overrides].sort((a, b) => (seconds(a.recurrenceId) ?? 0) - (seconds(b.recurrenceId) ?? 0));
	// Before the multiple-calendar columns exist the row has no colour flag: keep the legacy hash shape so those bodies stay byte-identical after the upgrade.
	return digestRows(master, ordered, master.useCalendarColor !== undefined);
}

export type CalendarBodyDecision = { body: string | null; source: "stored" | "merged" | "rows" };

/**
 * The one place all calendar readers decide between the stored body and the rows: a body whose rowsHash still matches
 * the current rows is returned byte for byte; a stale body is merged from the rows so mapped edits win and unmapped
 * lines survive; an unreadable body (or no body) falls back to null, meaning the caller renders from rows.
 */
export async function decideCalendarBody(input: {
	storedBody: string | null;
	storedRowsHash: string | null;
	master: EventRow;
	overrides: EventRow[];
	userZone?: string | null;
	resource?: { id?: string; name?: string; uid?: string };
	ownAddresses?: readonly string[] | null;
	occurrenceResponses?: readonly OccurrenceResponseLike[] | null;
}): Promise<CalendarBodyDecision> {
	if (input.storedBody === null) return { body: null, source: "rows" };
	if (input.storedRowsHash !== null) {
		const ordered = [...input.overrides].sort((a, b) => (seconds(a.recurrenceId) ?? 0) - (seconds(b.recurrenceId) ?? 0));
		const current = await digestRows(input.master, ordered, true);
		// A body stored before the colour-aware hash was introduced stays byte-identical until the event is next written.
		const legacy = current === input.storedRowsHash ? null : await digestRows(input.master, ordered, false);
		if (current === input.storedRowsHash || legacy === input.storedRowsHash) {
			if (!input.ownAddresses?.length) return { body: input.storedBody, source: "stored" };
			const answer = receivedInvitationAnswer(input.master, input.ownAddresses);
			const occurrenceAnswers = occurrenceOwnAnswers({
				master: input.master,
				overrides: input.overrides,
				occurrenceResponses: input.occurrenceResponses,
				ownAddresses: input.ownAddresses,
			});
			if (!answer && !occurrenceAnswers.size) return { body: input.storedBody, source: "stored" };
			const patched = applyOwnAnswerToStoredBody(input.storedBody, input.ownAddresses, answer, occurrenceAnswers, input.userZone);
			return { body: patched, source: patched === input.storedBody ? "stored" : "merged" };
		}
	}
	const merged = mergeCalendarBody(input.storedBody, {
		id: input.resource?.id ?? input.master.id,
		name: input.resource?.name ?? `${input.master.id}.ics`,
		uid: input.resource?.uid ?? "",
		master: input.master,
		overrides: input.overrides,
	}, input.userZone, input.ownAddresses, input.occurrenceResponses);
	return merged === null ? { body: null, source: "rows" } : { body: merged, source: "merged" };
}

/** The properties the rows own. Everything else a client sent is kept as it was. */
const MAPPED = new Set(["UID", "DTSTAMP", "LAST-MODIFIED", "SEQUENCE", "SUMMARY", "DESCRIPTION", "LOCATION", "DTSTART", "DTEND", "DURATION", "RRULE", "EXDATE", "STATUS", "ATTENDEE", "COLOR"]);

const mailto = (value: string) => value.trim().replace(/^mailto:/i, "").toLowerCase();
const quote = (value: string) => (/[;:,]/.test(value) ? `"${value}"` : value);

function parseJson<T>(value: string | null, fallback: T): T {
	try {
		return (JSON.parse(value ?? "") as T) ?? fallback;
	} catch {
		return fallback;
	}
}

type AttendeeAnswerOptions = {
	ownAddresses?: readonly string[] | null;
	fallbackAnswer?: OwnAnswerStatus | null;
	storedOccurrenceAnswer?: OwnAnswerStatus | null;
	isOccurrence?: boolean;
};

/** The ATTENDEE lines for a row: a line the client wrote is kept (its PARTSTAT follows the row), a new guest gets a plain one. */
function attendeeProps(row: EventRow, stored: RawIcsComponent | undefined, eol: string, options: AttendeeAnswerOptions = {}): RawIcsProperty[] {
	const { ownAddresses, fallbackAnswer = null, storedOccurrenceAnswer = null, isOccurrence = false } = options;
	const guests = parseJson<string[]>(row.attendees, []);
	const responses = new Map(Object.entries(parseJson<Record<string, string>>(row.attendeeResponses, {})).map(([key, value]) => [mailto(key), String(value).toUpperCase()]));
	const answer = isOccurrence ? null : receivedInvitationAnswer(row, ownAddresses);
	const own = new Set((ownAddresses ?? []).map(mailto).filter(Boolean));
	const known = new Map<string, RawIcsProperty>();
	for (const property of stored ? rawProps(stored, "ATTENDEE") : []) {
		const address = mailto(property.value);
		if (!known.has(address)) known.set(address, property);
	}
	return guests.map((address) => {
		const key = mailto(address);
		const old = known.get(key);
		let status: string | undefined;
		if (own.has(key)) {
			if (isOccurrence) {
				if (storedOccurrenceAnswer) status = storedOccurrenceAnswer.toUpperCase();
				else {
					const current = (old?.params.PARTSTAT ?? "").trim().toUpperCase();
					if (current && current !== "NEEDS-ACTION") status = undefined;
					else if (fallbackAnswer) status = fallbackAnswer.toUpperCase();
					else status = responses.get(key);
				}
			} else if (answer) status = answer.toUpperCase();
			else status = responses.get(key);
		} else status = responses.get(key);
		if (!old) return rawPropFromText(`ATTENDEE;PARTSTAT=${status ?? "NEEDS-ACTION"}:mailto:${address}`, eol);
		if (!status || (old.params.PARTSTAT ?? "").toUpperCase() === status) return old;
		const params = Object.entries({ ...old.params, PARTSTAT: status }).map(([key, value]) => `;${key}=${quote(value)}`).join("");
		return rawPropFromText(`ATTENDEE${params}:${old.value}`, eol);
	});
}

/**
 * Changes only the PARTSTAT of matching own ATTENDEE properties of VEVENTs in a body that is
 * otherwise kept byte for byte. Occurrence components use their stored occurrence answer, keep a
 * client-written PARTSTAT other than NEEDS-ACTION, and only fall back to the master answer.
 */
function applyOwnAnswerToStoredBody(
	storedBody: string,
	ownAddresses: readonly string[],
	masterAnswer: OwnAnswerStatus | null,
	occurrenceAnswers: ReadonlyMap<number, OwnAnswerStatus>,
	userZone?: string | null,
): string {
	const doc = parseRawCalendar(storedBody);
	if (!doc) return storedBody;
	const own = new Set(ownAddresses.map(mailto).filter(Boolean));
	if (!own.size) return storedBody;
	const zone = validTimeZone(userZone) ?? "UTC";
	let changed = false;
	for (const event of rawChildren(doc.root, "VEVENT")) {
		const recurrenceProp = firstRawProp(event, "RECURRENCE-ID");
		let occurrenceAnswer: OwnAnswerStatus | null = null;
		if (recurrenceProp) {
			const parsed = parseIcsDate(recurrenceProp, zone);
			if (!parsed) continue;
			occurrenceAnswer = occurrenceAnswers.get(parsed.date.getTime()) ?? null;
		}
		for (let index = 0; index < event.items.length; index += 1) {
			const item = event.items[index];
			if (!isRawProp(item) || item.name !== "ATTENDEE" || !own.has(mailto(item.value))) continue;
			const current = (item.params.PARTSTAT ?? "").trim().toUpperCase();
			let target: string | null = null;
			if (!recurrenceProp) {
				target = masterAnswer ? masterAnswer.toUpperCase() : null;
			} else if (occurrenceAnswer) {
				target = occurrenceAnswer.toUpperCase();
			} else {
				if (current && current !== "NEEDS-ACTION") continue;
				target = masterAnswer ? masterAnswer.toUpperCase() : null;
			}
			if (!target || current === target) continue;
			event.items[index] = editRawProp(item, { params: { PARTSTAT: target } }, item.eol || doc.eol);
			changed = true;
		}
	}
	return changed ? serializeRawCalendar(doc) : storedBody;
}

type DesiredProps = { name: string; props: RawIcsProperty[] };

function generatedLines(row: EventRow, resource: CalendarResource, recurrenceId: Date | undefined, userZone: string | null | undefined, extra: { sequence: number; alarm: boolean; overridden?: Set<number> }): string[] {
	const lines = buildVevent(feedRow(row, extra.overridden), { stamp: formatIcsUtc(row.updatedAt), recurrenceId, uid: resource.uid, fallbackZone: userZone });
	const color = eventColor(row);
	if (color) lines.splice(lines.length - 1, 0, `COLOR:${escapeIcsText(color)}`);
	return lines;
}

/** Whether a client RRULE still describes exactly the row's repeat columns (so the client's COUNT or wording can be kept). */
function storedRuleStillMatches(row: EventRow, storedRule: string, zone: string): boolean {
	if (row.repeat === "none") return true;
	if (row.repeat === "custom") return false;
	const candidate = {
		repeat: row.repeat as "daily" | "weekly" | "monthly" | "weekdays" | "yearly",
		repeatDays: parseCalendarRepeatDays(row.repeatDays),
		repeatAnchorDay: row.repeatAnchorDay,
		repeatUntil: row.repeatUntil,
		repeatInterval: row.repeatInterval,
		repeatWeekday: row.repeatWeekday,
		repeatWeek: row.repeatWeek,
	};
	if (repeatMatchesRule(storedRule, candidate, row.startsAt, zone)) return true;
	// A COUNT rule stays COUNT even if an older row lost the one-second inclusive pad at the exclusive row bound.
	const parsed = parseRrule(storedRule, zone);
	if (!parsed || parsed.count === null || !row.repeatUntil) return false;
	const far = new Date(row.startsAt.getTime() + 400 * 366 * 86_400_000);
	const starts = expandRrule(parsed, row.startsAt, zone, row.startsAt, far, Math.min(parsed.count + 1, 500));
	const last = starts[parsed.count - 1];
	if (!last) return false;
	// The row's exclusive end must lie after the last occurrence. An old row that lost its one-second pad ends exactly at
	// the last occurrence, which cannot be told apart from a user shortening the series (deleting its last occurrence):
	// prefer the row and let the COUNT rule go, so every reader agrees. New rows write the padded end.
	if (row.repeatUntil.getTime() <= last.getTime()) return false;
	const expected = last.getTime() + 1000;
	if (Math.abs(row.repeatUntil.getTime() - expected) > 1000) return false;
	return repeatMatchesRule(storedRule, { ...candidate, repeatUntil: new Date(expected) }, row.startsAt, zone);
}

function floatingStamp(value: Date, zone: string): string {
	const fields = zonedDateFields(value, zone);
	const pad = (number: number) => String(number).padStart(2, "0");
	return `${fields.getUTCFullYear()}${pad(fields.getUTCMonth() + 1)}${pad(fields.getUTCDate())}T${pad(fields.getUTCHours())}${pad(fields.getUTCMinutes())}${pad(fields.getUTCSeconds())}`;
}

function desiredProperties(row: EventRow, resource: CalendarResource, stored: RawIcsComponent | undefined, recurrenceId: Date | undefined, userZone: string | null | undefined, extra: { sequence: number; alarm: boolean; overridden?: Set<number> }, eol: string, answerOptions: AttendeeAnswerOptions = {}): { uid: RawIcsProperty | null; recurrenceId: RawIcsComponent["items"][number] | null; desired: DesiredProps[]; attendees: RawIcsProperty[]; sequence: RawIcsProperty; keepRule: boolean; preserveExdate: boolean } {
	let lines = generatedLines(row, resource, recurrenceId, userZone, extra);
	// A floating event (no zone on the row) keeps its floating wall time when a stale body is merged; otherwise the
	// generated UTC markers would change its meaning after a zone change.
	const storedStart = stored ? firstRawProp(stored, "DTSTART") : undefined;
	const storedStartValue = storedStart?.value.trim() ?? "";
	if (!row.allDay && storedStart && !storedStart.params.TZID && !/Z$/i.test(storedStartValue) && !/^\d{8}$/.test(storedStartValue)) {
		const zone = validTimeZone(userZone) ?? "UTC";
		lines = lines.map((line) => {
			if (/^DTSTART[;:]/i.test(line)) return `DTSTART:${floatingStamp(row.startsAt, zone)}`;
			if (/^DTEND[;:]/i.test(line)) return `DTEND:${floatingStamp(row.endsAt, zone)}`;
			return line;
		});
	}
	const storedRule = !recurrenceId && stored ? firstRawProp(stored, "RRULE") : undefined;
	const preserveExdate = !!storedRule && row.repeat === "none";
	const keepRule = !!storedRule && (row.repeat === "none" || (row.repeat !== "custom" && storedRuleStillMatches(row, storedRule.value.trim().replace(/^RRULE:/i, ""), validTimeZone(row.timeZone) ?? userZone ?? "UTC")));
	const parsed = lines.slice(1, -1).map((line) => rawPropFromText(line, eol));
	const uid = parsed.find((prop) => prop.name === "UID") ?? null;
	const recurrence = parsed.find((prop) => prop.name === "RECURRENCE-ID") ?? null;
	const own = parsed.filter((prop) => MAPPED.has(prop.name) && prop.name !== "UID" && !(keepRule && prop.name === "RRULE") && !(preserveExdate && prop.name === "EXDATE"));
	const grouped: DesiredProps[] = [];
	const add = (name: string, props: RawIcsProperty[]) => {
		if (!props.length) return;
		const existing = grouped.find((entry) => entry.name === name);
		if (existing) existing.props.push(...props);
		else grouped.push({ name, props });
	};
	for (const prop of own) add(prop.name, [prop]);
	return {
		uid,
		recurrenceId: stored && firstRawProp(stored, "RECURRENCE-ID") ? null : recurrence,
		desired: grouped,
		attendees: attendeeProps(row, stored, eol, answerOptions),
		sequence: rawPropFromText(`SEQUENCE:${extra.sequence}`, eol),
		keepRule,
		preserveExdate,
	};
}

function updateValarmTrigger(valarm: RawIcsComponent, reminderMinutes: number, eol: string): void {
	const trigger = makeRawProp("TRIGGER", {}, reminderMinutes ? `-PT${reminderMinutes}M` : "PT0S", eol);
	const index = valarm.items.findIndex((item) => isRawProp(item) && item.name === "TRIGGER");
	if (index >= 0) valarm.items[index] = trigger;
	else {
		const firstChild = valarm.items.findIndex((item) => isRawComponent(item));
		valarm.items.splice(firstChild < 0 ? valarm.items.length : firstChild, 0, trigger);
	}
}

function newValarm(reminderMinutes: number, title: string, eol: string): RawIcsComponent {
	return makeRawComponent("VALARM", [
		makeRawProp("ACTION", {}, "DISPLAY", eol),
		makeRawProp("DESCRIPTION", {}, escapeIcsText(title), eol),
		makeRawProp("TRIGGER", {}, reminderMinutes ? `-PT${reminderMinutes}M` : "PT0S", eol),
	], eol);
}

/**
 * Merges one VEVENT in place: client lines that the rows do not own keep their exact bytes (folding and line ending
 * included); the mapped properties are replaced by what the rows say. `stored` may be null for a new override VEVENT.
 */
function mergeEventComponent(stored: RawIcsComponent | undefined, row: EventRow, resource: CalendarResource, recurrenceId: Date | undefined, userZone: string | null | undefined, extra: { sequence: number; alarm: boolean; overridden?: Set<number> }, eol: string, answerOptions: AttendeeAnswerOptions = {}): RawIcsComponent {
	const info = desiredProperties(row, resource, stored, recurrenceId, userZone, extra, eol, answerOptions);
	const uid = stored && firstRawProp(stored, "UID") ? stored.items.find((item): item is RawIcsProperty => isRawProp(item) && item.name === "UID")! : info.uid;
	if (!stored) {
		const items: (RawIcsProperty | RawIcsComponent)[] = [];
		if (uid) items.push(uid);
		if (info.recurrenceId && isRawProp(info.recurrenceId)) items.push(info.recurrenceId);
		for (const entry of info.desired) items.push(...entry.props);
		items.push(...info.attendees);
		items.push(info.sequence);
		return makeRawComponent("VEVENT", items, eol);
	}
	const items: (RawIcsProperty | RawIcsComponent | { kind: "junk"; raw: string })[] = [];
	const inserted = new Set<string>();
	const desiredByName = new Map(info.desired.map((entry) => [entry.name, entry.props]));
	const storedHasRecurrence = !!firstRawProp(stored, "RECURRENCE-ID");
	const storedHasAttendee = !!firstRawProp(stored, "ATTENDEE");
	let recurrencesInserted = storedHasRecurrence || !info.recurrenceId;
	let uidSeen = false;
	const seenValarm = { value: false };

	const pushDesired = (entryName: string) => {
		if (inserted.has(entryName)) return;
		const props = desiredByName.get(entryName);
		if (!props) return;
		items.push(...props);
		inserted.add(entryName);
	};

	for (const item of stored.items) {
		if (isRawComponent(item)) {
			if (item.name === "VALARM" && extra.alarm && row.reminderMinutes !== null && !seenValarm.value) {
				seenValarm.value = true;
				const copy: RawIcsComponent = { ...item, begin: item.begin, end: item.end, items: [...item.items] };
				updateValarmTrigger(copy, row.reminderMinutes, eol);
				items.push(copy);
			} else {
				if (item.name === "VALARM" && extra.alarm && row.reminderMinutes !== null) seenValarm.value = true;
				items.push(item);
			}
			continue;
		}
		if (!isRawProp(item)) {
			items.push(item);
			continue;
		}
		const name = item.name;
		if (name === "UID") {
			items.push(uid!);
			uidSeen = true;
			if (!recurrencesInserted && info.recurrenceId && isRawProp(info.recurrenceId)) {
				items.push(info.recurrenceId);
				recurrencesInserted = true;
			}
			continue;
		}
		if (name === "RECURRENCE-ID") {
			if (storedHasRecurrence) items.push(item);
			recurrencesInserted = true;
			continue;
		}
		if (name === "ATTENDEE") {
			if (!inserted.has("ATTENDEE")) {
				items.push(...info.attendees);
				inserted.add("ATTENDEE");
			}
			continue;
		}
		if (name === "RRULE" && info.keepRule) {
			items.push(item);
			inserted.add("RRULE");
			continue;
		}
		if (name === "EXDATE" && info.preserveExdate) {
			items.push(item);
			inserted.add("EXDATE");
			continue;
		}
		if (name === "COLOR" && row.useCalendarColor === undefined) {
			items.push(item);
			continue;
		}
		if (MAPPED.has(name)) {
			if (desiredByName.has(name)) pushDesired(name);
			continue;
		}
		items.push(item);
	}
	if (!uidSeen && uid) items.unshift(uid);
	if (!storedHasAttendee && info.attendees.length) {
		const insertAt = items.findIndex((item) => isRawComponent(item));
		items.splice(insertAt < 0 ? items.length : insertAt, 0, ...info.attendees);
		inserted.add("ATTENDEE");
	}
	const remaining: RawIcsProperty[] = [];
	for (const entry of info.desired) {
		if (inserted.has(entry.name)) continue;
		if (stored && entry.name === "UID" && uid) continue;
		remaining.push(...entry.props);
		inserted.add(entry.name);
	}
	if (!storedHasRecurrence && recurrencesInserted && info.recurrenceId && isRawProp(info.recurrenceId) && !items.some((entry) => isRawProp(entry) && entry.name === "RECURRENCE-ID")) {
		const afterUid = items.findIndex((entry) => isRawProp(entry) && entry.name === "UID");
		items.splice(afterUid >= 0 ? afterUid + 1 : 0, 0, info.recurrenceId);
	}
	remaining.push(info.sequence);
	const firstChild = items.findIndex((entry) => isRawComponent(entry));
	const insertAt = firstChild < 0 ? items.length : firstChild;
	items.splice(insertAt, 0, ...remaining);
	if (extra.alarm && row.reminderMinutes !== null && !seenValarm.value) {
		const alarm = newValarm(row.reminderMinutes, row.title, eol);
		items.push(alarm);
	}
	return { name: "VEVENT", begin: stored.begin, end: stored.end, items };
}

function componentFromVtimezone(zone: string, year: number, eol: string): RawIcsComponent | null {
	const lines = buildVtimezone(zone, year);
	const wrapped = `${["BEGIN:VCALENDAR", ...lines, "END:VCALENDAR"].join(eol)}${eol}`;
	const doc = parseRawCalendar(wrapped);
	if (!doc) return null;
	return rawChildren(doc.root, "VTIMEZONE")[0] ?? null;
}

/**
 * The stored body of a DAV event after a Mailflare-side edit (spec 7.3, second case): the client's own lines are kept
 * byte for byte, the properties the rows own (summary, description, location, start, end, repeat, exclusions, guests,
 * status) are rewritten from the rows, SEQUENCE goes up by one and LAST-MODIFIED and DTSTAMP are the rows' update time.
 * Every unmapped property, parameter, folded line, child component and the document's line endings survive verbatim.
 * Override VEVENTs are rebuilt from the override rows, keeping the client's other lines for the same RECURRENCE-ID;
 * overrides whose rows are gone are dropped; a zone the rows now use gets its VTIMEZONE. A first reminder set in
 * Mailflare becomes the first alarm's trigger. Null when the stored text cannot be read, so the caller generates the body.
 */
export function mergeCalendarBody(storedBody: string, resource: CalendarResource, userZone?: string | null, ownAddresses?: readonly string[] | null, occurrenceResponses?: readonly OccurrenceResponseLike[] | null): string | null {
	try {
		return mergeBody(storedBody, resource, userZone, ownAddresses, occurrenceResponses);
	} catch (error) {
		// Whatever the client's text holds, a read must still answer: the caller generates the body from the rows.
		if (!warned) {
			warned = true;
			console.warn("DAV: a stored calendar body could not be merged; serving the generated body", error);
		}
		return null;
	}
}

let warned = false;

function mergeBody(storedBody: string, resource: CalendarResource, userZone?: string | null, ownAddresses?: readonly string[] | null, occurrenceResponses?: readonly OccurrenceResponseLike[] | null): string | null {
	const doc: RawIcsDocument | null = parseRawCalendar(storedBody);
	if (!doc) return null;
	const eol = doc.eol || "\r\n";
	const events = rawChildren(doc.root, "VEVENT");
	const zone = userZone ?? "UTC";
	const recurrenceOf = (event: RawIcsComponent): number | undefined => {
		const property = firstRawProp(event, "RECURRENCE-ID");
		return property ? parseIcsDate(property, zone)?.date.getTime() : undefined;
	};
	const storedMaster = events.find((event) => !firstRawProp(event, "RECURRENCE-ID")) ?? events[0];
	const storedOverrides = new Map<number, RawIcsComponent>();
	for (const event of events) {
		if (event === storedMaster) continue;
		const at = recurrenceOf(event);
		if (at !== undefined && !storedOverrides.has(at)) storedOverrides.set(at, event);
	}
	const sequenceOf = (event: RawIcsComponent | undefined) => {
		const value = event ? Number.parseInt(firstRawProp(event, "SEQUENCE")?.value ?? "", 10) : 0;
		return (Number.isInteger(value) ? value : 0) + 1;
	};
	const overridden = new Set(resource.overrides.flatMap((row) => (row.recurrenceId ? [row.recurrenceId.getTime()] : [])));
	const masterAnswer = receivedInvitationAnswer(resource.master, ownAddresses);
	const occurrenceAnswers = occurrenceOwnAnswers({
		master: resource.master,
		overrides: resource.overrides,
		occurrenceResponses,
		ownAddresses,
	});

	const master = mergeEventComponent(storedMaster, resource.master, resource, undefined, userZone, { sequence: sequenceOf(storedMaster), alarm: true, overridden }, eol, { ownAddresses });
	const newOverrides: RawIcsComponent[] = [];
	for (const row of resource.overrides) {
		const at = row.recurrenceId ?? undefined;
		const old = at ? storedOverrides.get(at.getTime()) : undefined;
		const storedOccurrenceAnswer = at ? occurrenceAnswers.get(at.getTime()) ?? null : null;
		const merged = mergeEventComponent(old, row, resource, at, userZone, { sequence: sequenceOf(old), alarm: false }, eol, {
			ownAddresses,
			fallbackAnswer: masterAnswer,
			storedOccurrenceAnswer,
			isOccurrence: true,
		});
		if (old) old.items = merged.items;
		else newOverrides.push(merged);
	}

	// Replace the master in place, drop stored overrides whose rows are gone and insert new override VEVENTs after the last one.
	if (storedMaster) {
		storedMaster.items = master.items;
		storedMaster.begin = master.begin;
		storedMaster.end = master.end;
	} else {
		let insertAt = -1;
		for (let index = doc.root.items.length - 1; index >= 0; index--) {
			const item = doc.root.items[index];
			if (isRawComponent(item) && item.name === "VEVENT") {
				insertAt = index + 1;
				break;
			}
		}
		doc.root.items.splice(insertAt < 0 ? doc.root.items.length : insertAt, 0, master);
	}
	for (const [at, component] of storedOverrides) {
		const stillThere = resource.overrides.some((row) => row.recurrenceId && row.recurrenceId.getTime() === at);
		if (stillThere) continue;
		const index = doc.root.items.indexOf(component);
		if (index >= 0) doc.root.items.splice(index, 1);
	}
	// Any stored override without a matching row (including duplicates) is dropped too.
	for (const event of events) {
		if (event === storedMaster) continue;
		const at = recurrenceOf(event);
		if (at === undefined) continue;
		const stillThere = resource.overrides.some((row) => row.recurrenceId && row.recurrenceId.getTime() === at);
		if (stillThere) continue;
		const index = doc.root.items.indexOf(event);
		if (index >= 0) doc.root.items.splice(index, 1);
	}
	if (newOverrides.length) {
		let insertAt = doc.root.items.length;
		for (let index = doc.root.items.length - 1; index >= 0; index--) {
			const item = doc.root.items[index];
			if (isRawComponent(item) && item.name === "VEVENT") {
				insertAt = index + 1;
				break;
			}
		}
		doc.root.items.splice(insertAt, 0, ...newOverrides);
	}

	// Zones the merged events now use get a VTIMEZONE when missing; existing zones keep their raw bytes.
	const zones = new Map(rawChildren(doc.root, "VTIMEZONE").map((child) => [firstRawProp(child, "TZID")?.value.trim() ?? "", child]));
	const needed = new Set<string>();
	for (const item of doc.root.items) {
		if (!isRawComponent(item) || item.name !== "VEVENT") continue;
		for (const child of item.items) {
			if (!isRawProp(child)) continue;
			const tzid = child.params.TZID;
			if (tzid && !zones.has(tzid) && validTimeZone(tzid)) needed.add(tzid);
		}
	}
	for (const tzid of needed) {
		const component = componentFromVtimezone(tzid, resource.master.startsAt.getUTCFullYear(), eol);
		if (!component) continue;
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
		zones.set(tzid, component);
	}
	return serializeRawCalendar(doc);
}
