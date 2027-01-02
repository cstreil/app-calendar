import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEvents, calendarEventOverrides, calendarOccurrenceResponses, davCalendarObjects, davChanges, davCollections, meetingLinks } from "@mailflare/plugin-sdk/host/db/schema";
import { normalizeCalendarColor } from "@mailflare/plugin-sdk/host/lib/calendar/colors";
import { isConsistentRepeat } from "../system/lib/calendar/repeat-fields";
import { OFF_CALENDAR_RESPONSES } from "@mailflare/plugin-sdk/host/lib/calendar/response-status";
import { isMissingColumnError, isMissingTableError, isUniqueConstraintError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { newId } from "@mailflare/plugin-sdk/host/lib/ids";
import { applyEventColorToBody, rowsHash } from "./calendar-merge";
import { parseCalendarObject, type EventFields } from "./calendar-parse";
import { buildParticipantsJson, calendarEventsWriteTable, calendarMultipleReady, calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { calendarMembershipCondition, calendarMoveTombstoneStatement, calendarVisibleColor, davColorNameFor, deleteCalendarWithEventsStatements, effectiveCalendarId, MAX_CALENDAR_DESTROY_EVENTS, moveCalendarEventStatements, parseDavColor } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { withCalendarSchemaColumns } from "@mailflare/plugin-sdk/host/lib/calendar/write-service";
import { calendarBytes, davCalendar, findCalendarByName, findUidConflict, withOverrides } from "./calendar-store";
import type { CalendarResource, EventRow } from "./calendar-render";
import { BASE_CALENDAR_SLUG, calendarCollectionId, calendarSlugFromCollectionId, etagFromSeq, etagSeqs } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import { BASE_HEADERS, etagMatches, precondition, text, XML_HEADERS } from "@mailflare/plugin-sdk/host/lib/dav/common";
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
const conflict = (href: string, status = 403) =>
	new Response(`<?xml version="1.0" encoding="utf-8"?>\n<D:error xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><C:no-uid-conflict><D:href>${escapeXml(href)}</D:href></C:no-uid-conflict></D:error>`, { status, headers: XML_HEADERS });

/** DAV slug of a stored calendar id: the base calendar for null or a dangling/foreign id. */
const slugOfStoredCalendar = (userId: string, storedId: string | null | undefined) =>
	storedId ? calendarSlugFromCollectionId(userId, storedId) ?? BASE_CALENDAR_SLUG : BASE_CALENDAR_SLUG;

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
	const calendar = davCalendar(userId, ctx.calendar);
	const cid = calendarCollectionId(userId);
	const targetCalendarId = calendar.isBase ? null : calendar.id;
	const db = getDb(env);
	const ready = await calendarSchemaReady(env);
	const multipleReady = ready && await calendarMultipleReady(env);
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
	let parsed = parseCalendarObject(body, ctx.timeZone, ownAddresses, {
		personalAddresses: personal,
		previousMasterStatus: atName?.master.responseStatus ?? null,
		previousOverrideStatuses: previousOverrides,
	});
	if ("error" in parsed) return precondition(403, parsed.error, "C");
	const atNameSeq = atName ? (await etagSeqs(env, cid, [atName.id])).get(atName.id) : undefined;
	const atNameCalendarId = atName ? (multipleReady ? await effectiveCalendarId(db, userId, atName.master.calendarId) : targetCalendarId) : null;
	const atNameInTarget = atName ? atNameCalendarId === targetCalendarId : false;
	// A resource keeps its UID (RFC 4791 5.3.2.1): the one at this name in this calendar is refused a different one,
	// while a name held by another UID in another calendar is a plain 409 name collision.
	if (atName && atName.uid !== parsed.uid) {
		const holder = collectionPath("calendars", userId, slugOfStoredCalendar(userId, atNameCalendarId)) + atName.name;
		return conflict(holder, atNameInTarget ? 403 : 409);
	}
	const other = await findUidConflict(env, userId, parsed.uid, atName?.id ?? null, request);
	const otherHidden = !!other && !!other.master.responseStatus && (OFF_CALENDAR_RESPONSES as readonly string[]).includes(other.master.responseStatus);
	const otherCalendarId = other ? (multipleReady ? await effectiveCalendarId(db, userId, other.master.calendarId) : targetCalendarId) : null;
	let existing = atName;
	if (!existing && other) {
		if (otherHidden || otherCalendarId !== targetCalendarId) existing = other;
		else return conflict(collectionPath("calendars", userId, slugOfStoredCalendar(userId, otherCalendarId)) + other.name);
	}
	if (existing && existing.id !== atName?.id) {
		const previous = hasOwnAttendee ? await previousOccurrenceAnswers(env, userId, existing, ownAddresses, request) : new Map<number, string | null>();
		parsed = parseCalendarObject(body, ctx.timeZone, ownAddresses, {
			personalAddresses: personal,
			previousMasterStatus: existing.master.responseStatus ?? null,
			previousOverrideStatuses: previous,
		});
		if ("error" in parsed) return precondition(403, parsed.error, "C");
	}
	const seq = existing === atName ? atNameSeq : existing ? (await etagSeqs(env, cid, [existing.id])).get(existing.id) : undefined;
	const existingEtag = existing ? etagFromSeq(seq, existing.master.updatedAt) : null;
	if (atName && atNameInTarget) {
		const refused = failedPrecondition(request, existingEtag);
		if (refused) return refused;
	} else {
		// The target URL does not name a resource in the addressed calendar: only If-Match can fail (against the event moved here).
		const ifMatch = request.headers.get("If-Match");
		if (ifMatch !== null && (existingEtag === null || !etagMatches(ifMatch, existingEtag))) return text(412, "Precondition failed", existingEtag ? { ETag: existingEtag } : {});
	}
	const now = new Date(Math.floor(Date.now() / 1000) * 1000);
	const id = existing?.id ?? newId("evt");
	const old = existing?.master;
	let storedColor = old?.color ?? normalizeCalendarColor(undefined);
	let useCalendarColor = true;
	let objectBody = body;
	if (multipleReady) {
		let calendarColorValue = calendar.color;
		if (calendar.isBase) {
			const [row] = await db.select({ color: davCollections.color }).from(davCollections).where(eq(davCollections.id, calendar.id)).limit(1);
			if (row?.color) calendarColorValue = calendarVisibleColor(row.color);
		}
		const calendarColor = parseDavColor(calendarColorValue) ?? "#2563eb";
		const rawColor = parsed.master.color?.trim() ?? null;
		if (rawColor) {
			const renderedOld = old && old.useCalendarColor === false ? davColorNameFor(old.color) : null;
			const parsedColor = parseDavColor(rawColor);
			if (renderedOld && rawColor.toLowerCase() === renderedOld) {
				// The client echoed the CSS3 name we rendered for the stored colour: keep the exact stored colour.
				storedColor = old!.color;
				useCalendarColor = false;
			} else if (parsedColor && parsedColor.slice(0, 7) !== calendarColor.slice(0, 7)) {
				storedColor = parsedColor;
				useCalendarColor = false;
			} else {
				storedColor = normalizeCalendarColor(undefined);
				useCalendarColor = true;
			}
		} else if (old) {
			storedColor = old.color;
			useCalendarColor = old.useCalendarColor ?? true;
		} else storedColor = normalizeCalendarColor(undefined);
		const colorName = useCalendarColor ? null : davColorNameFor(storedColor) ?? parseDavColor(storedColor);
		objectBody = applyEventColorToBody(body, colorName);
	}
	const size = new TextEncoder().encode(objectBody).byteLength;
	const oldSize = existing?.size ?? 0;
	if (size > oldSize && (await calendarBytes(env, userId)) - oldSize + size > MAX_CALENDAR_BYTES) return insufficientStorage("The calendar");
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
		color: storedColor,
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
		...(multipleReady ? { calendarId: targetCalendarId, useCalendarColor } : {}),
		...masterNew,
	}, ready, multipleReady);
	const overrideRows = parsed.overrides.map((fields) => withCalendarSchemaColumns({
		...columns(fields, now),
		id: newId("evt"),
		userId,
		color: storedColor,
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
		...(multipleReady ? { calendarId: targetCalendarId, useCalendarColor } : {}),
	}, ready, multipleReady));
	// The rows as they will be read back, for the hash the stored body is valid against.
	const masterRow = { ...(old ?? { reminderMinutes: null, color: storedColor }), ...masterColumns, id, userId } as EventRow;
	if (!isConsistentRepeat(masterRow)) return precondition(403, "valid-calendar-object-resource", "C");
	const hash = await rowsHash(masterRow, overrideRows.map((row) => ({ ...row, reminderMinutes: null }) as unknown as EventRow));

	// Shared unique-uid re-check inside the write path: the unique index catches a race, and the loser answers no-uid-conflict.
	const objectValues = { uid: parsed.uid, name, body: objectBody, rowsHash: hash, size, updatedAt: now };
	const statements: unknown[] = existing ? staleGuard(db, calendarEvents, cid, id, userId, { seq: seq ?? null, updatedAt: existing.master.updatedAt }) : [];
	if (existing && existing.name !== name) statements.push(calendarMoveTombstoneStatement(db, userId, existing.name));
	if (old?.davObjectId === id) statements.push(db.delete(calendarEvents).where(and(eq(calendarEvents.userId, userId), eq(calendarEvents.davObjectId, id), ne(calendarEvents.id, id))));
	// A PUT replaces the whole resource: old occurrence overrides (from JMAP/mail/web) must not survive beside the new VEVENTs.
	statements.push(db.delete(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, id)));
	const writeTable = calendarEventsWriteTable(ready, multipleReady);
	statements.push(existing ? db.update(calendarEvents).set(masterColumns).where(and(eq(calendarEvents.id, id), eq(calendarEvents.userId, userId))) : db.insert(writeTable).values({ ...masterColumns, id, userId, createdAt: now } as typeof calendarEvents.$inferInsert));
	for (let i = 0; i < overrideRows.length; i += ROWS_PER_INSERT) statements.push(db.insert(writeTable).values(overrideRows.slice(i, i + ROWS_PER_INSERT) as (typeof calendarEvents.$inferInsert)[]));
	// A native event written for the first time has no stored resource yet.
	const hasObject = (await db.select({ id: davCalendarObjects.id }).from(davCalendarObjects).where(eq(davCalendarObjects.id, id)).limit(1)).length > 0;
	statements.push(hasObject ? db.update(davCalendarObjects).set(objectValues).where(eq(davCalendarObjects.id, id)) : db.insert(davCalendarObjects).values({ ...objectValues, id, userId, collectionId: cid, createdAt: now }));
	statements.push(db.select({ seq: sql<number | null>`max(${davChanges.seq})` }).from(davChanges).where(and(eq(davChanges.collectionId, cid), eq(davChanges.objectKey, id))));
	let results: unknown[];
	try {
		results = (await db.batch(statements as never)) as unknown[];
	} catch (error) {
		// Two writes raced for the same name or UID; a UID conflict answers no-uid-conflict referencing the winner.
		if (isUniqueConstraintError(error)) {
			const raced = await findUidConflict(env, userId, parsed.uid, atName?.id ?? null, request);
			if (raced) {
				const racedCalendarId = multipleReady ? await effectiveCalendarId(db, userId, raced.master.calendarId) : targetCalendarId;
				return conflict(collectionPath("calendars", userId, slugOfStoredCalendar(userId, racedCalendarId)) + raced.name);
			}
			return text(412, "Precondition failed");
		}
		throw error;
	}
	const [last] = results[results.length - 1] as { seq: number | null }[];
	const etag = etagFromSeq(last?.seq, now);
	await recordEventSaved(env, userId, id, existing?.master ?? null, masterColumns.attendees, request);
	// RFC 4791 5.3.4: without an ETag the client knows the stored body differs from what it sent and fetches it again.
	if (objectBody !== body) return new Response(null, { status: atName ? 204 : 201, headers: BASE_HEADERS });
	return atName ? replaced(etag) : created(etag);
}

/** DELETE of one calendar resource: the master row and its override rows in one statement, guarded like a PUT (the stored body goes with the master by cascade). */
export async function deleteCalendarResource(ctx: DavContext, name: string, request: Request): Promise<Response> {
	const cid = calendarCollectionId(ctx.userId);
	const calendar = davCalendar(ctx.userId, ctx.calendar);
	const existing = await findCalendarByName(ctx.env, ctx.userId, name, request, calendar);
	// A moved resource is not in the addressed calendar: absence is 404 before any precondition is looked at.
	if (!existing) return text(404, "Not found");
	const seq = (await etagSeqs(ctx.env, cid, [existing.id])).get(existing.id);
	const refused = failedPrecondition(request, etagFromSeq(seq, existing.master.updatedAt));
	if (refused) return refused;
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

/**
 * MOVE of one calendar resource: moves it to the destination calendar and/or renames it, replacing an occupied
 * destination only when Overwrite allows. The batch guards the source (and an overwritten destination) with
 * staleGuard, moves the master and its override rows, renames the stored resource, writes the tombstone for an old
 * name, and reads back the new change number for the ETag.
 */
export async function moveCalendarResource(ctx: DavContext, name: string, destination: { ctx: DavContext; name: string }, request: Request): Promise<Response> {
	const { env, userId } = ctx;
	const sourceCalendar = davCalendar(userId, ctx.calendar);
	const destCalendar = davCalendar(userId, destination.ctx.calendar);
	const destName = destination.name;
	const db = getDb(env);
	const cid = calendarCollectionId(userId);
	const ready = await calendarSchemaReady(env);
	const multipleReady = ready && await calendarMultipleReady(env);
	const source = await findCalendarByName(env, userId, name, request, sourceCalendar);
	if (!source) return text(404, "Not found");
	const sourceSeq = (await etagSeqs(env, cid, [source.id])).get(source.id);
	const refused = failedPrecondition(request, etagFromSeq(sourceSeq, source.master.updatedAt));
	if (refused) return refused;
	const overwriteHeader = request.headers.get("Overwrite");
	const overwriteValue = overwriteHeader === null ? "T" : overwriteHeader.trim().toUpperCase();
	if (overwriteValue !== "T" && overwriteValue !== "F") return text(400, "Overwrite must be T or F");
	const destStoredId = destCalendar.isBase ? null : destCalendar.id;
	const atDest = await findCalendarByName(env, userId, destName, request);
	let replaceTarget: typeof atDest = undefined;
	if (atDest && atDest.id !== source.id) {
		const atDestCalendarId = multipleReady ? await effectiveCalendarId(db, userId, atDest.master.calendarId) : null;
		if (atDestCalendarId !== destStoredId) return text(409, "A resource with this name exists in another calendar");
		replaceTarget = atDest;
	}
	if (replaceTarget && overwriteValue === "F") return text(412, "Precondition failed");
	// The change trigger watches updated_at, not dav_calendar_objects.name: a rename within the same second must still move the ETag.
	const latestRow = Math.max(source.master.updatedAt.getTime(), ...source.overrides.map((row) => row.updatedAt.getTime()));
	const now = new Date(Math.max(Math.floor(Date.now() / 1000) * 1000, latestRow + 1000));
	const statements: unknown[] = [];
	if (replaceTarget) {
		const destSeq = (await etagSeqs(env, cid, [replaceTarget.id])).get(replaceTarget.id);
		statements.push(...staleGuard(db, calendarEvents, cid, replaceTarget.id, userId, { seq: destSeq ?? null, updatedAt: replaceTarget.master.updatedAt }));
		statements.push(db.delete(calendarEvents).where(and(eq(calendarEvents.userId, userId), or(eq(calendarEvents.id, replaceTarget.id), eq(calendarEvents.davObjectId, replaceTarget.id)))));
	}
	statements.push(...staleGuard(db, calendarEvents, cid, source.id, userId, { seq: sourceSeq ?? null, updatedAt: source.master.updatedAt }));
	if (multipleReady) statements.push(...moveCalendarEventStatements(db, userId, source.id, destStoredId, { now }));
	else statements.push(db.update(calendarEvents).set({ updatedAt: now }).where(and(eq(calendarEvents.userId, userId), or(eq(calendarEvents.id, source.id), eq(calendarEvents.davObjectId, source.id)))));
	if (source.name !== destName) {
		const [objectRow] = await db.select({ id: davCalendarObjects.id }).from(davCalendarObjects).where(and(eq(davCalendarObjects.id, source.id), eq(davCalendarObjects.userId, userId))).limit(1);
		statements.push(objectRow
			? db.update(davCalendarObjects).set({ name: destName, updatedAt: now }).where(eq(davCalendarObjects.id, source.id))
			: db.insert(davCalendarObjects).values({ id: source.id, userId, collectionId: cid, name: destName, uid: source.uid, body: null, rowsHash: null, size: 0, createdAt: now, updatedAt: now }));
		statements.push(calendarMoveTombstoneStatement(db, userId, source.name));
	}
	statements.push(db.select({ seq: sql<number | null>`max(${davChanges.seq})` }).from(davChanges).where(and(eq(davChanges.collectionId, cid), eq(davChanges.objectKey, source.id))));
	let results: unknown[];
	try {
		results = (await db.batch(statements as never)) as unknown[];
	} catch (error) {
		if (isUniqueConstraintError(error)) return text(412, "Precondition failed");
		throw error;
	}
	const [last] = results[results.length - 1] as { seq: number | null }[];
	if (replaceTarget) await recordEventsDeleted(env, userId, [replaceTarget.master], request);
	const status = replaceTarget ? 204 : 201;
	return new Response(null, { status, headers: { ...BASE_HEADERS, ETag: etagFromSeq(last?.seq, now) } });
}

/** DELETE of a further calendar: one guarded batch removes its events and the calendar row, atomically. */
export async function deleteCalendarCollection(ctx: DavContext, request: Request): Promise<Response> {
	const calendar = ctx.calendar;
	if (!calendar) return text(404, "Not found");
	if (calendar.isBase) return text(403, "The base calendar cannot be deleted");
	if (calendar.isDefault) return text(403, "The default calendar cannot be deleted");
	const db = getDb(ctx.env);
	const rows = await db
		.select({ id: calendarEvents.id, title: calendarEvents.title, attendees: calendarEvents.attendees })
		.from(calendarEvents)
		.where(and(eq(calendarEvents.userId, ctx.userId), calendarMembershipCondition(ctx.userId, calendar)))
		.orderBy(asc(calendarEvents.id))
		.limit(MAX_CALENDAR_DESTROY_EVENTS + 1);
	if (rows.length > MAX_CALENDAR_DESTROY_EVENTS) return precondition(507, "number-of-matches-within-limits");
	try {
		await db.batch(deleteCalendarWithEventsStatements(db, ctx.userId, calendar) as never);
	} catch (error) {
		if (isUniqueConstraintError(error)) return text(403, "This calendar cannot be deleted");
		throw error;
	}
	const [remaining] = await db.select({ id: davCollections.id }).from(davCollections)
		.where(and(eq(davCollections.id, calendar.id), eq(davCollections.userId, ctx.userId))).limit(1);
	if (remaining) return text(403, "This calendar cannot be deleted");
	if (rows.length) {
		await recordEventsDeleted(ctx.env, ctx.userId, rows, request);
		const eventIds = rows.map((row) => row.id);
		for (let offset = 0; offset < eventIds.length; offset += 80) {
			try {
				await db.update(meetingLinks)
					.set({ status: "cancelled", updatedAt: new Date() })
					.where(and(
						eq(meetingLinks.userId, ctx.userId),
						inArray(meetingLinks.eventId, eventIds.slice(offset, offset + 80)),
						ne(meetingLinks.status, "cancelled"),
					));
			} catch (error) {
				console.error("Cancelling meeting links failed", error);
			}
		}
	}
	return new Response(null, { status: 204, headers: BASE_HEADERS });
}
