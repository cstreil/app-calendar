import { and, eq, inArray } from "drizzle-orm";
import type { AppDatabase } from "@mailflare/plugin-sdk/host/db";
import { calendarEvents, davCalendarObjects, domains, mailboxAliases, mailboxes } from "@mailflare/plugin-sdk/host/db/schema";
import { RequestBodyTooLargeError } from "@mailflare/plugin-sdk/host/lib/http/errors";
import { parseIcsEventGroup } from "@mailflare/plugin-sdk/host/lib/calendar/ics-import";
import type { CalendarImportSummary, PlannedGroup } from "@mailflare/plugin-sdk/host/lib/calendar/import-store-types";
import { parseInvite } from "@mailflare/plugin-sdk/host/lib/calendar/invite";
import { buildParticipantsJson, calendarEventsWriteTable, calendarRowsHash, calendarMultipleReady, calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { storedCalendarIdForWrite } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { withCalendarSchemaColumns } from "@mailflare/plugin-sdk/host/lib/calendar/write-service";
import { parseRawCalendar, serializeRawCalendar } from "./jscalendar-ical";
import { candidateIds, chunk, MAX_REQUEST_EVENTS, planCalendarImportRows, planGroupIds, ROWS_PER_INSERT, SELECT_CHUNK, STATEMENTS_PER_BATCH } from "@mailflare/plugin-sdk/host/lib/calendar/import-store-utils";

const MAX_ERRORS = 20;
const OBJECTS_PER_INSERT = 8;

/** The user's login address, mailbox addresses and aliases: they mean "me" in attendee and organizer lists. */
export async function listOwnAddresses(db: AppDatabase, userId: string, loginEmail: string, googleAddress?: string): Promise<string[]> {
	const rows = await db.select({ localPart: mailboxes.localPart, hostname: domains.hostname }).from(mailboxes)
		.innerJoin(domains, eq(domains.id, mailboxes.domainId)).where(eq(mailboxes.userId, userId)).limit(500);
	const aliases = await db.select({ localPart: mailboxAliases.localPart, hostname: domains.hostname }).from(mailboxAliases)
		.innerJoin(mailboxes, eq(mailboxes.id, mailboxAliases.mailboxId))
		.innerJoin(domains, eq(domains.id, mailboxAliases.domainId)).where(eq(mailboxes.userId, userId)).limit(500);
	return [...new Set([loginEmail, ...(googleAddress ? [googleAddress] : []), ...[...rows, ...aliases].map((row) => `${row.localPart}@${row.hostname}`)].map((address) => address.toLowerCase()))];
}

export type CalendarImportInput = {
	userId: string;
	userZone: string;
	ownAddresses: string[];
	color: string;
	reminders: boolean;
	skipDeclined: boolean;
	/** Target calendar: undefined = the default calendar, null = the base calendar, else one of the user's calendars. */
	calendarId?: string | null;
	/** True when a new calendar was made for this file: imported events show its colour. Otherwise they keep `color`. */
	useCalendarColor?: boolean;
	/** The VEVENT blocks of one UID each. */
	groups: string[];
};

/** Wraps the importer's VEVENT lines in a VCALENDAR with the converter's raw serializer so the stored body is a readable DAV/JSCalendar resource. */
function calendarBody(raw: string): string {
	const text = raw.replace(/\r\n?/g, "\n").trimEnd();
	const wrapped = /^BEGIN:VCALENDAR\b/i.test(text)
		? `${text.split("\n").join("\r\n")}\r\n`
		: `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Mailflare//Calendar//EN\r\n${text.split("\n").join("\r\n")}\r\nEND:VCALENDAR\r\n`;
	const doc = parseRawCalendar(wrapped);
	return doc ? serializeRawCalendar(doc) : wrapped;
}

/**
 * Imports one request's worth of events. Bounded: at most MAX_REQUEST_EVENTS rows, id lookups in chunks of 90 and
 * inserts of ROWS_PER_INSERT rows per statement, 50 statements per batch. Idempotent: every row has a deterministic id
 * and is inserted with ON CONFLICT DO NOTHING, so retrying a request (or re-importing the file) adds nothing twice.
 * New imports store the original UID and the raw VEVENT/VCALENDAR body (in dav_calendar_objects) immediately; a UID
 * already on the calendar is skipped whole.
 */
export async function importCalendarGroups(db: AppDatabase, input: CalendarImportInput): Promise<CalendarImportSummary> {
	const summary: CalendarImportSummary = { imported: 0, skipped: 0, simplified: 0, guessedZone: 0, failed: 0, errors: [] };
	const fail = (message: string) => { summary.failed++; if (summary.errors.length < MAX_ERRORS) summary.errors.push(message); };
	const planned: PlannedGroup[] = [];
	let events = 0;
	for (const text of input.groups) {
		const group = parseIcsEventGroup(text, { userZone: input.userZone, ownAddresses: input.ownAddresses, reminders: input.reminders, skipDeclined: input.skipDeclined });
		group.raw ??= text;
		for (const message of group.failures) fail(message);
		const count = (group.master ? 1 : 0) + group.overrides.length;
		if (!group.uid) { if (count) fail("(event): no UID"); continue; }
		events += count;
		if (events > MAX_REQUEST_EVENTS) throw new RequestBodyTooLargeError("Too many events in one request");
		planned.push({ group, ids: await planGroupIds(input.userId, group) });
	}
	const ready = await calendarSchemaReady(db);
	const multipleReady = ready && await calendarMultipleReady(db);
	const targetCalendarId = multipleReady ? await storedCalendarIdForWrite(db, input.userId, input.calendarId) : null;
	const existing = new Set<string>();
	for (const ids of chunk(candidateIds(planned), SELECT_CHUNK)) {
		const found = await db.select({ id: calendarEvents.id }).from(calendarEvents).where(and(eq(calendarEvents.userId, input.userId), inArray(calendarEvents.id, ids)));
		for (const { id } of found) existing.add(id);
	}
	const existingUids = new Set<string>();
	const uids = [...new Set(planned.map(({ group }) => group.uid).filter(Boolean))];
	for (const part of chunk(uids, SELECT_CHUNK)) {
		if (ready) {
			const found = await db.select({ uid: calendarEvents.uid }).from(calendarEvents).where(and(eq(calendarEvents.userId, input.userId), inArray(calendarEvents.uid, part)));
			for (const row of found as { uid?: string | null }[]) if (row.uid) existingUids.add(row.uid);
		}
		const objects = await db.select({ uid: davCalendarObjects.uid }).from(davCalendarObjects).where(and(eq(davCalendarObjects.userId, input.userId), inArray(davCalendarObjects.uid, part)));
		for (const row of objects) if (row.uid) existingUids.add(row.uid);
	}
	const plan = planCalendarImportRows(planned, existing, input.userId, input.color, existingUids);
	if (multipleReady) {
		for (const row of plan.rows) {
			row.calendarId = targetCalendarId;
			row.useCalendarColor = input.useCalendarColor === true;
		}
	}
	// Fill organizer/participants from the raw VEVENT where we can, on the series base row only.
	if (ready) {
		for (const { group, ids } of planned) {
			const holderId = ids.masterId ?? ids.overrideIds[0] ?? null;
			if (!holderId) continue;
			const holder = plan.rows.find((row) => row.id === holderId);
			if (!holder) continue;
			let organizer: string | null = null;
			let organizerName: string | null = null;
			let attendees: string[] = group.master?.attendees ?? group.overrides[0]?.attendees ?? [];
			try {
				const invite = group.raw ? parseInvite(group.raw, { timeZone: input.userZone }) : null;
				if (invite) {
					organizer = invite.organizer;
					organizerName = invite.organizerName;
					attendees = invite.attendees.map((attendee) => attendee.email);
				}
			} catch { /* keep the legacy attendee list */ }
			holder.organizer = organizer;
			holder.participants = buildParticipantsJson({ organizer, organizerName, attendees, attendeeResponses: null });
		}
	}
	const insertRows = plan.rows.map((row) => withCalendarSchemaColumns(row, ready, multipleReady)) as typeof calendarEvents.$inferInsert[];
	const now = new Date();
	const statements: unknown[] = chunk(insertRows, ROWS_PER_INSERT).map((rows) => db.insert(calendarEventsWriteTable(ready, multipleReady)).values(rows).onConflictDoNothing());
	// Raw bodies of the rows actually inserted (one per imported UID group).
	const objects: typeof davCalendarObjects.$inferInsert[] = [];
	for (const { group, ids } of planned) {
		const holderId = ids.masterId ?? ids.overrideIds[0] ?? null;
		if (!holderId || !group.raw || !group.uid) continue;
		const holder = plan.rows.find((row) => row.id === holderId);
		if (!holder) continue;
		const overrides = plan.rows.filter((row) => ids.overrideIds.includes(row.id));
		const body = calendarBody(group.raw);
		const rowsHash = await calendarRowsHash(holder as never, overrides as never);
		objects.push({
			id: holderId, userId: input.userId, collectionId: `cal:${input.userId}`, name: `${holderId}.ics`, uid: group.uid,
			body, rowsHash, size: new TextEncoder().encode(body).byteLength, createdAt: now, updatedAt: now,
		});
	}
	if (objects.length) statements.push(...chunk(objects, OBJECTS_PER_INSERT).map((rows) => db.insert(davCalendarObjects).values(rows).onConflictDoNothing()));
	for (const batch of chunk(statements, STATEMENTS_PER_BATCH)) await db.batch(batch as never);
	summary.imported = plan.imported;
	summary.skipped = plan.skipped;
	summary.simplified = plan.simplified;
	summary.guessedZone = plan.guessedZone;
	return summary;
}
