import { and, eq, ne, or, sql } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEvents, calendarEventOverrides, calendarOccurrenceResponses, davCalendarObjects, davChanges } from "@mailflare/plugin-sdk/host/db/schema";
import { normalizeCalendarColor } from "@mailflare/plugin-sdk/host/lib/calendar/colors";
import { isConsistentRepeat } from "../system/lib/calendar/repeat-fields";
import { OFF_CALENDAR_RESPONSES } from "@mailflare/plugin-sdk/host/lib/calendar/response-status";
import { isMissingColumnError, isMissingTableError, isUniqueConstraintError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { newId } from "@mailflare/plugin-sdk/host/lib/ids";
import { rowsHash } from "./calendar-merge";
import { parseCalendarObject, type EventFields } from "./calendar-parse";
import { buildParticipantsJson, calendarEventsWriteTable, calendarMultipleReady, calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { effectiveCalendarId } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { withCalendarSchemaColumns } from "@mailflare/plugin-sdk/host/lib/calendar/write-service";
import { calendarBytes, findCalendarByName, findUidConflict, withOverrides } from "./calendar-store";
import type { CalendarResource, EventRow } from "./calendar-render";
import { calendarCollectionId, etagFromSeq, etagSeqs } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import { BASE_HEADERS, precondition, text, XML_HEADERS } from "@mailflare/plugin-sdk/host/lib/dav/common";
import { collectionPath, type DavContext } from "@mailflare/plugin-sdk/host/lib/dav/collections";
import { escapeXml } from "@mailflare/plugin-sdk/host/lib/dav/xml-writer";
import { created, failedPrecondition, insufficientStorage, MAX_CALENDAR_BYTES, readPutBody, replaced, staleGuard } from "@mailflare/plugin-sdk/host/lib/dav/writes";
import { recordEventSaved, recordEventsDeleted } from "../system/lib/calendar/activity";

/** Rows per insert: 25 bound values each, so three stay under D1's 100 bound parameters. */
const ROWS_PER_INSERT = 3;

const OWN_RESPONSE_STATUSES = new Set(["needs-action", "accepted", "tentative", "declined"]);

/** The own answer stored for each occurrence before this PUT: the newest of its override row and its occurrence replies. */
async function previousOccurrenceAnswers(env: CloudflareEnv, userId: string, resource: CalendarResource | undefined, ownAddresses: readonly string[], token?: object): Promise<Map<number, string | null>> {
	const answers = new Map<number, string | null>();
	if (!resource) return answers;
	const chosen = new Map<number, { status: string; at: number }>();
	const timeMs = (value: unknown): number => {
		if (value instanceof Date) return value.getTime();
		if (typeof value === "number") return Number.isFinite(value) ? value : 0;
		if (typeof value === "string" && value) {
			const parsed = Date.parse(value);
			return Number.isFinite(parsed) ? parsed : 0;
		}
		return 0;
	};
	const [loaded] = await withOverrides(env, userId, [resource], token);
	for (const row of loaded?.overrides ?? []) {
		if (!row.recurrenceId || row.davObjectId !== resource.id) continue;
		const status = row.responseStatus?.trim().toLowerCase() ?? "";
		if (!OWN_RESPONSE_STATUSES.has(status)) continue;
		chosen.set(row.recurrenceId.getTime(), { status, at: timeMs(row.updatedAt) });
	}
	try {
		const rows = await getDb(env).select({
			occurrenceMs: calendarOccurrenceResponses.occurrenceMs,
			guest: calendarOccurrenceResponses.guest,
			status: calendarOccurrenceResponses.status,
			updatedAt: calendarOccurrenceResponses.updatedAt,
		}).from(calendarOccurrenceResponses).where(eq(calendarOccurrenceResponses.eventId, resource.id));
		const own = new Set(ownAddresses.map((address) => address.trim().toLowerCase()).filter(Boolean));
		for (const row of rows) {
			const guest = (row.guest ?? "").trim().replace(/^mailto:/i, "").toLowerCase();
			if (!guest || !own.has(guest)) continue;
			const ms = Number(row.occurrenceMs);
			const status = (row.status ?? "").trim().toLowerCase();
			if (!Number.isFinite(ms) || ms <= 0 || !OWN_RESPONSE_STATUSES.has(status)) continue;
			const at = timeMs(row.updatedAt);
			const previous = chosen.get(ms);
			if (!previous || at >= previous.at) chosen.set(ms, { status, at });
		}
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error)) throw error;
	}
	for (const [ms, entry] of chosen) answers.set(ms, entry.status);
	return answers;
}

/** A row's mapped columns as the insert and update statements write them. */
const columns = (fields: EventFields, now: Date) => ({
	title: fields.title,
	description: fields.description,
	location: fields.location,
	attendees: fields.attendees,
	attendeeResponses: fields.attendeeResponses,
	startsAt: fields.startsAt,
	endsAt: fields.endsAt,
	allDay: fields.allDay,
	timeZone: fields.timeZone,
	updatedAt: now,
});

/** RFC 4791 5.3.2.1: the UID is taken by another resource, whose href goes in the error. */
const conflict = (href: string) =>
	new Response(`<?xml version="1.0" encoding="utf-8"?>\n<D:error xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><C:no-uid-conflict><D:href>${escapeXml(href)}</D:href></C:no-uid-conflict></D:error>`, { status: 403, headers: XML_HEADERS });

/**
 * PUT of one calendar resource (spec 7.2). The body is read under the size cap, parsed with bounded work, checked against
 * If-Match / If-None-Match, the UID rules and the user's storage limit, then written in one atomic batch that starts with the
 * guard of `staleGuard` (the resource must still be as it was read, else the batch fails and the answer is 412): the old
 * override rows go, the master row is inserted or updated, the new override rows are inserted in chunks, the stored body and
 * the hash of the rows it maps to are written, and the last statement reads the resource's newest change number, which is
 * its ETag. At most 20 statements. The change-log triggers record every row written, so the write moves the ETag and the
 * sync token like any other edit.
 */
export async function putCalendarResource(ctx: DavContext, name: string, request: Request, addresses: () => Promise<string[]>, personalAddresses?: () => Promise<string[]>): Promise<Response> {
	const body = await readPutBody(request, ["text/calendar"]);
	if (body instanceof Response) return body;

	const { env, userId } = ctx;
	const cid = calendarCollectionId(userId);
	const atName = await findCalendarByName(env, userId, name, request);
	const ownAddresses = await addresses();
	const personal = personalAddresses ? await personalAddresses() : ownAddresses;
	const ownKeys = ownAddresses.map((address) => address.trim().toLowerCase()).filter(Boolean);
	// Long lines are folded, which can split an address.
	const lowerBody = ownKeys.length ? body.replace(/\r?\n[ \t]/g, "").toLowerCase() : "";
	const hasOwnAttendee = ownKeys.some((address) => lowerBody.includes(address));
	const previousOverrides = hasOwnAttendee
		? await previousOccurrenceAnswers(env, userId, atName, ownAddresses, request)
		: new Map<number, string | null>();
	const parsed = parseCalendarObject(body, ctx.timeZone, ownAddresses, {
		personalAddresses: personal,
		previousMasterStatus: atName?.master.responseStatus ?? null,
		previousOverrideStatuses: previousOverrides,
	});
	if ("error" in parsed) return precondition(403, parsed.error, "C");
	const atNameSeq = atName ? (await etagSeqs(env, cid, [atName.id])).get(atName.id) : undefined;
	const refused = failedPrecondition(request, atName ? etagFromSeq(atNameSeq, atName.master.updatedAt) : null);
	if (refused) return refused;
	const other = await findUidConflict(env, userId, parsed.uid, atName?.id ?? null, request);
	const hidden = !!other && !!other.master.responseStatus && (OFF_CALENDAR_RESPONSES as readonly string[]).includes(other.master.responseStatus);
	if (other && !hidden) return conflict(collectionPath("calendars", userId) + other.name);
	// A resource keeps its UID (RFC 4791 5.3.2.1): the one at this name is refused a different one, with its own href.
	if (atName && atName.uid !== parsed.uid) return conflict(collectionPath("calendars", userId) + atName.name);
	// The UID is held by a hidden (cancelled, declined) resource, which a client cannot see or name: the new name takes it over.
	const existing = atName ?? other;
	const seq = existing === atName ? atNameSeq : existing ? (await etagSeqs(env, cid, [existing.id])).get(existing.id) : undefined;
	const size = new TextEncoder().encode(body).byteLength;
	const oldSize = existing?.size ?? 0;
	if (size > oldSize && (await calendarBytes(env, userId)) - oldSize + size > MAX_CALENDAR_BYTES) return insufficientStorage("The calendar");

	const ready = await calendarSchemaReady(env);
	const multipleReady = ready && await calendarMultipleReady(env);
	const db = getDb(env);
	const now = new Date(Math.floor(Date.now() / 1000) * 1000);
	const id = existing?.id ?? newId("evt");
	const old = existing?.master;
	const oldCalendarId = multipleReady ? await effectiveCalendarId(db, userId, old?.calendarId) : null;
	const status = parsed.master.responseStatus ?? (old?.inviteMessageId ? old.responseStatus : null);
	const organizer = parsed.master.organizer ?? old?.organizer ?? null;
	const masterNew = {
		uid: parsed.uid,
		organizer,
		privacy: parsed.master.privacy ?? old?.privacy ?? null,
		eventStatus: parsed.master.eventStatus ?? old?.eventStatus ?? null,
		participants: buildParticipantsJson({ organizer, attendees: parsed.master.attendees, attendeeResponses: parsed.master.attendeeResponses, existing: old?.participants ?? null }),
		freeBusyStatus: parsed.master.freeBusyStatus ?? old?.freeBusyStatus ?? null,
	};
	const masterColumns = withCalendarSchemaColumns({
		...columns(parsed.master, now),
		repeat: parsed.master.repeat,
		repeatDays: parsed.master.repeatDays,
		repeatAnchorDay: parsed.master.repeatAnchorDay,
		repeatUntil: parsed.master.repeatUntil,
		rrule: parsed.master.rrule,
		excludedOccurrences: JSON.stringify(parsed.master.excludedOccurrences),
		responseStatus: status,
		inviteSender: parsed.master.inviteSender ?? old?.inviteSender ?? null,
		recurrenceId: null,
		davObjectId: id,
		...(multipleReady ? { calendarId: oldCalendarId, useCalendarColor: old?.useCalendarColor ?? true } : {}),
		...masterNew,
	}, ready, multipleReady);
	const color = old?.color ?? normalizeCalendarColor(undefined);
	const overrideRows = parsed.overrides.map((fields) => withCalendarSchemaColumns({
		...columns(fields, now),
		id: newId("evt"),
		userId,
		color,
		repeat: "none" as const,
		repeatDays: "[]",
		repeatAnchorDay: null,
		repeatUntil: null,
		rrule: null,
		excludedOccurrences: "[]",
		responseStatus: fields.responseStatus,
		recurrenceId: fields.recurrenceId,
		davObjectId: id,
		createdAt: now,
		uid: null,
		organizer: fields.organizer ?? organizer,
		privacy: fields.privacy ?? parsed.master.privacy ?? null,
		eventStatus: fields.eventStatus ?? null,
		participants: buildParticipantsJson({ organizer: fields.organizer ?? organizer, attendees: fields.attendees, attendeeResponses: fields.attendeeResponses }),
		freeBusyStatus: fields.freeBusyStatus ?? null,
		...(multipleReady ? { calendarId: oldCalendarId, useCalendarColor: old?.useCalendarColor ?? true } : {}),
	}, ready, multipleReady));
	// The rows as they will be read back, for the hash the stored body is valid against.
	const masterRow = { ...(old ?? { reminderMinutes: null, color }), ...masterColumns, id, userId } as EventRow;
	if (!isConsistentRepeat(masterRow)) return precondition(403, "valid-calendar-object-resource", "C");
	const hash = await rowsHash(masterRow, overrideRows.map((row) => ({ ...row, reminderMinutes: null }) as unknown as EventRow));

	// Shared unique-uid re-check inside the write path: the unique index catches a race, and the loser answers no-uid-conflict.
	const objectValues = { uid: parsed.uid, name, body, rowsHash: hash, size, updatedAt: now };
	const statements: unknown[] = existing ? staleGuard(db, calendarEvents, cid, id, userId, { seq: seq ?? null, updatedAt: existing.master.updatedAt }) : [];
	if (old?.davObjectId === id) statements.push(db.delete(calendarEvents).where(and(eq(calendarEvents.userId, userId), eq(calendarEvents.davObjectId, id), ne(calendarEvents.id, id))));
	// A PUT replaces the whole resource: old occurrence overrides (from JMAP/mail/web) must not survive beside the new VEVENTs.
	statements.push(db.delete(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, id)));
	const writeTable = calendarEventsWriteTable(ready, multipleReady);
	statements.push(existing ? db.update(calendarEvents).set(masterColumns).where(and(eq(calendarEvents.id, id), eq(calendarEvents.userId, userId))) : db.insert(writeTable).values({ ...masterColumns, id, userId, color, createdAt: now } as typeof calendarEvents.$inferInsert));
	for (let i = 0; i < overrideRows.length; i += ROWS_PER_INSERT) statements.push(db.insert(writeTable).values(overrideRows.slice(i, i + ROWS_PER_INSERT) as (typeof calendarEvents.$inferInsert)[]));
	// A native event written for the first time has no stored resource yet.
	const hasObject = (await db.select({ id: davCalendarObjects.id }).from(davCalendarObjects).where(eq(davCalendarObjects.id, id)).limit(1)).length > 0;
	statements.push(hasObject ? db.update(davCalendarObjects).set(objectValues).where(eq(davCalendarObjects.id, id)) : db.insert(davCalendarObjects).values({ ...objectValues, id, userId, collectionId: cid, createdAt: now }));
	statements.push(db.select({ seq: sql<number | null>`max(${davChanges.seq})` }).from(davChanges).where(and(eq(davChanges.collectionId, cid), eq(davChanges.objectKey, id))));
	let results: unknown[];
	try {
		results = (await db.batch(statements as never)) as unknown[];
	} catch (error) {
		// Two writes raced for the same name or UID; a UID conflict answers 403 no-uid-conflict referencing the winner.
		if (isUniqueConstraintError(error)) {
			const raced = await findUidConflict(env, userId, parsed.uid, atName?.id ?? null, request);
			if (raced) return conflict(collectionPath("calendars", userId) + raced.name);
			return text(412, "Precondition failed");
		}
		throw error;
	}
	const [last] = results[results.length - 1] as { seq: number | null }[];
	const etag = etagFromSeq(last?.seq, now);
	await recordEventSaved(env, userId, id, atName ? atName.master : null, masterColumns.attendees, request);
	return atName ? replaced(etag) : created(etag);
}

/** DELETE of one calendar resource: the master row and its override rows in one statement, guarded like a PUT (the stored body goes with the master by cascade). */
export async function deleteCalendarResource(ctx: DavContext, name: string, request: Request): Promise<Response> {
	const cid = calendarCollectionId(ctx.userId);
	const existing = await findCalendarByName(ctx.env, ctx.userId, name, request);
	const seq = existing ? (await etagSeqs(ctx.env, cid, [existing.id])).get(existing.id) : undefined;
	const refused = failedPrecondition(request, existing ? etagFromSeq(seq, existing.master.updatedAt) : null);
	if (refused) return refused;
	if (!existing) return text(404, "Not found");
	const db = getDb(ctx.env);
	try {
		await db.batch([...staleGuard(db, calendarEvents, cid, existing.id, ctx.userId, { seq: seq ?? null, updatedAt: existing.master.updatedAt }), db.delete(calendarEvents).where(and(eq(calendarEvents.userId, ctx.userId), or(eq(calendarEvents.id, existing.id), eq(calendarEvents.davObjectId, existing.id))))] as never);
	} catch (error) {
		// Changed or removed since it was read.
		if (isUniqueConstraintError(error)) return text(412, "Precondition failed");
		throw error;
	}
	await recordEventsDeleted(ctx.env, ctx.userId, [existing.master], request);
	return new Response(null, { status: 204, headers: BASE_HEADERS });
}
