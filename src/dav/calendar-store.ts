import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEvents, calendarEventOverrides, calendarOccurrenceResponses, davCalendarObjects } from "@mailflare/plugin-sdk/host/db/schema";
import { isMissingTableError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { parseExcludedOccurrences } from "@mailflare/plugin-sdk/host/lib/calendar/recurrence";
import { OFF_CALENDAR_RESPONSES } from "@mailflare/plugin-sdk/host/lib/calendar/response-status";
import { expandEvent, rruleEndedBefore } from "@mailflare/plugin-sdk/host/lib/calendar/rrule";
import { etagFromSeq, newestSeqOf, calendarCollectionId } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import type { ListedRow } from "@mailflare/plugin-sdk/host/lib/dav/common";
import { LIST_PAGE, MAX_LISTED } from "@mailflare/plugin-sdk/host/lib/dav/common";
export { LIST_PAGE, MAX_LISTED };
import { calendarMembershipCondition, type Calendar } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { inviteEventId } from "@mailflare/plugin-sdk/host/lib/calendar/invite-store";
import { calendarEventColumns, calendarEventUid, calendarMultipleReady, calendarSchemaReady, ensureCalendarUidsForUser } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { decideCalendarBody } from "./calendar-merge";
import { nativeResourceName, type CalendarResource, type EventRow } from "./calendar-render";

type Env = Pick<CloudflareEnv, "DB">;

/**
 * Names or ids per query. A statement binds the chunk twice (ids and names) plus the user and the three hidden
 * response states, which must stay under D1's 100 bound parameters.
 */
export const CALENDAR_CHUNK = 40;
/** Rows read for one calendar-query before it answers 507, so one request cannot read a whole large calendar. */
export const MAX_QUERY_CANDIDATES = 2000;
/** Ids per override query: the chunk plus the user stay under D1's 100 bound parameters. */
const OVERRIDE_CHUNK = 90;

const visible = or(isNull(calendarEvents.responseStatus), notInArray(calendarEvents.responseStatus, [...OFF_CALENDAR_RESPONSES]));
const isMaster = or(isNull(calendarEvents.davObjectId), eq(calendarEvents.davObjectId, calendarEvents.id));

/** The calendar a DAV request addresses; a request without one acts on the base calendar. */
export function davCalendar(userId: string, calendar?: Calendar): Calendar {
	if (calendar) return calendar;
	return {
		id: calendarCollectionId(userId),
		slug: "default",
		jmapId: `cal-${userId}`,
		name: "Mailflare",
		description: null,
		color: "#2563eb",
		sortOrder: 0,
		isVisible: true,
		inAvailability: true,
		isDefault: true,
		isBase: true,
	};
}

/** Membership condition for the addressed calendar once the multiple-calendar schema exists; before it every event is the base calendar's. */
function calendarFilter(userId: string, calendar: Calendar | undefined, multipleReady: boolean) {
	return multipleReady && calendar ? calendarMembershipCondition(userId, calendar) : undefined;
}

/** The existing schema probe doubles as the first-use UID backfill trigger, adding no extra query on the old schema. */
async function readyFor(env: Env, userId: string, token?: object): Promise<boolean> {
	const ready = await calendarSchemaReady(env);
	if (ready) await ensureCalendarUidsForUser(env as CloudflareEnv, userId, { ready: true, ...(token ? { token } : {}) });
	return ready;
}

const joined = (env: Env, ready: boolean, multipleReady: boolean) =>
	getDb(env)
		.select({ event: calendarEventColumns(ready, multipleReady), name: davCalendarObjects.name, uid: davCalendarObjects.uid, size: davCalendarObjects.size })
		.from(calendarEvents)
		.leftJoin(davCalendarObjects, eq(davCalendarObjects.id, calendarEvents.id));

type Joined = { event: EventRow; name: string | null; uid: string | null; size: number | null };

const toResource = ({ event, name, uid, size }: Joined): CalendarResource => ({ id: event.id, name: name ?? nativeResourceName(event.id), uid: calendarEventUid(event, uid), master: event, overrides: [], size: size ?? undefined });

type OccurrenceOverrideRow = typeof calendarEventOverrides.$inferSelect;

/**
 * A `calendar_event_overrides` row (a moved/renamed occurrence written by JMAP, mail or the web app) as a
 * synthetic override row, so the same CalDAV renderer/merger that handles DAV override rows renders it as a
 * RECURRENCE-ID VEVENT and removes its instant from the master's EXDATEs.
 */
export function occurrenceOverrideRow(master: EventRow, row: OccurrenceOverrideRow): EventRow {
	return {
		...master,
		id: row.id,
		title: row.title ?? master.title,
		description: row.description ?? master.description,
		location: row.location ?? master.location,
		startsAt: row.startsAt,
		endsAt: row.endsAt,
		timeZone: master.timeZone,
		allDay: master.allDay,
		repeat: "none",
		rrule: null,
		repeatDays: "[]",
		repeatAnchorDay: null,
		repeatUntil: null,
		repeatInterval: 1,
		repeatWeekday: null,
		repeatWeek: null,
		excludedOccurrences: "[]",
		reminderMinutes: null,
		lastRemindedStart: null,
		recurrenceId: new Date(row.occurrenceMs),
		davObjectId: null,
		eventSequence: 0,
		uid: null,
		alerts: null,
		inviteMessageId: null,
		inviteSender: null,
		inviteSequence: null,
		inviteDtstamp: null,
		isDraft: false,
		useDefaultAlerts: false,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

/** A response is cut into groups whose stored bodies add up to at most this many bytes (always at least one resource), so bodies never sit in memory together. */
const CHUNK_BYTES = 8 * 1024 * 1024;

/** Groups of resources that have their bodies loaded and rendered together: at most 90 resources and CHUNK_BYTES, from the sizes already known. */
export function planCalendarChunks(resources: CalendarResource[]): CalendarResource[][] {
	const chunks: CalendarResource[][] = [];
	let current: CalendarResource[] = [];
	let bytes = 0;
	for (const resource of resources) {
		const size = resource.size ?? 0;
		if (current.length && (current.length >= OVERRIDE_CHUNK || bytes + size > CHUNK_BYTES)) {
			chunks.push(current);
			current = [];
			bytes = 0;
		}
		current.push(resource);
		bytes += size;
	}
	if (current.length) chunks.push(current);
	return chunks;
}

/** Bytes of the user's stored calendar resources (the covering index on user and size answers it without reading bodies). */
export async function calendarBytes(env: Env, userId: string): Promise<number> {
	const [row] = await getDb(env).select({ total: sql<number | null>`sum(${davCalendarObjects.size})` }).from(davCalendarObjects).where(eq(davCalendarObjects.userId, userId));
	return Number(row?.total ?? 0);
}

/** Only masters made by a DAV client can have override rows. */
export const isDavMaster = (resource: CalendarResource) => resource.master.davObjectId === resource.id;

/**
 * Attach override rows. DAV-written masters (`dav_object_id = id`) carry their overrides in `calendar_events`;
 * native masters (JMAP/web/mail) carry moved or renamed occurrences in `calendar_event_overrides`. Both become
 * synthetic override rows so every CalDAV reader sees RECURRENCE-ID VEVENTs.
 */
export async function withOverrides(env: Env, userId: string, resources: CalendarResource[], token?: object): Promise<CalendarResource[]> {
	if (!resources.length) return resources;
	const byId = new Map(resources.map((resource) => [resource.id, resource]));
	const davIds = resources.filter(isDavMaster).map((resource) => resource.id);
	const nativeIds = resources.filter((resource) => !isDavMaster(resource)).map((resource) => resource.id);
	if (!davIds.length && !nativeIds.length) return resources;
	const ready = await readyFor(env, userId, token);
	const multipleReady = ready && await calendarMultipleReady(env);
	for (let i = 0; i < davIds.length; i += OVERRIDE_CHUNK) {
		const rows = await getDb(env)
			.select(calendarEventColumns(ready, multipleReady))
			.from(calendarEvents)
			.where(and(eq(calendarEvents.userId, userId), isNotNull(calendarEvents.davObjectId), ne(calendarEvents.davObjectId, calendarEvents.id), inArray(calendarEvents.davObjectId, davIds.slice(i, i + OVERRIDE_CHUNK))))
			.orderBy(asc(calendarEvents.startsAt));
		for (const row of rows as unknown as EventRow[]) byId.get(row.davObjectId as string)?.overrides.push(row);
	}
	if (nativeIds.length) {
		for (let i = 0; i < nativeIds.length; i += OVERRIDE_CHUNK) {
			let rows: OccurrenceOverrideRow[] = [];
			try {
				rows = await getDb(env)
					.select()
					.from(calendarEventOverrides)
					.where(inArray(calendarEventOverrides.eventId, nativeIds.slice(i, i + OVERRIDE_CHUNK)))
					.orderBy(asc(calendarEventOverrides.startsAt));
			} catch (error) {
				if (!isMissingTableError(error)) throw error;
				return resources;
			}
			for (const row of rows) {
				const resource = byId.get(row.eventId);
				if (!resource) continue;
				if (resource.overrides.some((existing) => existing.recurrenceId?.getTime() === row.occurrenceMs)) continue;
				resource.overrides.push(occurrenceOverrideRow(resource.master, row));
			}
		}
	}
	return resources;
}

/**
 * Attach the canonical body (decideCalendarBody) for the DAV-written resources whose bodies are answered, using the
 * same stored-vs-rows decision as JMAP. Kept apart from withOverrides because only answered resources need bodies.
 */
export async function withStored(env: Env, userId: string, resources: CalendarResource[], userZone?: string | null, ownAddresses?: readonly string[] | null): Promise<CalendarResource[]> {
	const byId = new Map(resources.filter(isDavMaster).map((resource) => [resource.id, resource]));
	const ids = [...byId.keys()];
	for (let i = 0; i < ids.length; i += OVERRIDE_CHUNK) {
		const chunk = ids.slice(i, i + OVERRIDE_CHUNK);
		const [rows, responseRows] = await Promise.all([
			getDb(env).select({ id: davCalendarObjects.id, body: davCalendarObjects.body, rowsHash: davCalendarObjects.rowsHash }).from(davCalendarObjects).where(and(eq(davCalendarObjects.userId, userId), inArray(davCalendarObjects.id, chunk))),
			getDb(env).select({ eventId: calendarOccurrenceResponses.eventId, occurrenceMs: calendarOccurrenceResponses.occurrenceMs, guest: calendarOccurrenceResponses.guest, status: calendarOccurrenceResponses.status, updatedAt: calendarOccurrenceResponses.updatedAt }).from(calendarOccurrenceResponses).where(inArray(calendarOccurrenceResponses.eventId, chunk)),
		]);
		const responsesByEvent = new Map<string, typeof responseRows>();
		for (const response of responseRows) {
			const list = responsesByEvent.get(response.eventId) ?? [];
			list.push(response);
			responsesByEvent.set(response.eventId, list);
		}
		for (const row of rows) {
			const resource = byId.get(row.id)!;
			const decision = await decideCalendarBody({
				storedBody: row.body, storedRowsHash: row.rowsHash ?? null, master: resource.master, overrides: resource.overrides, userZone,
				resource: { id: resource.id, name: resource.name, uid: resource.uid }, ownAddresses,
				occurrenceResponses: responsesByEvent.get(row.id) ?? [],
			});
			if (decision.body !== null) resource.stored = { body: decision.body };
		}
	}
	return resources;
}

/** Drops the stored bodies of a group once its response has been sent, so at most one group of bodies is in memory. */
export function releaseStored(resources: CalendarResource[]): void {
	for (const resource of resources) resource.stored = undefined;
}

/**
 * The visible resources behind a set of href names, in one query per chunk (`bodies` false: without the stored bodies, which the caller loads with `withStored` in planned chunks). A name only matches the resource that
 * is served under exactly that name: `<id>.ics` for a native event, the stored name for a DAV-created one.
 */
export async function loadCalendarByNames(env: Env, userId: string, names: string[], bodies = true, token?: object, userZone?: string | null, calendar?: Calendar): Promise<CalendarResource[]> {
	if (!names.length) return [];
	const wanted = new Set(names);
	const callToken = token ?? {};
	const ready = await readyFor(env, userId, callToken);
	const multipleReady = ready && await calendarMultipleReady(env);
	const rows = await joined(env, ready, multipleReady)
		.where(and(eq(calendarEvents.userId, userId), isMaster, visible, calendarFilter(userId, calendar, multipleReady), or(inArray(calendarEvents.id, names.map((name) => name.replace(/\.ics$/, ""))), inArray(davCalendarObjects.name, names))))
		.orderBy(asc(calendarEvents.id));
	const resources = await withOverrides(env, userId, rows.map((row) => toResource(row as unknown as Joined)).filter((resource) => wanted.has(resource.name)), callToken);
	return bodies ? withStored(env, userId, resources, userZone) : resources;
}

/**
 * The resource served under a name whether or not it is visible: a PUT onto the name of a hidden (cancelled, declined)
 * resource replaces it, and DELETE removes it. Without the stored body and overrides: a write replaces both.
 */
export async function findCalendarByName(env: Env, userId: string, name: string, token?: object, calendar?: Calendar): Promise<CalendarResource | undefined> {
	const ready = await readyFor(env, userId, token);
	const multipleReady = ready && await calendarMultipleReady(env);
	const rows = await joined(env, ready, multipleReady).where(and(eq(calendarEvents.userId, userId), isMaster, calendarFilter(userId, calendar, multipleReady), or(eq(davCalendarObjects.name, name), eq(calendarEvents.id, name.replace(/\.ics$/, "")))));
	return rows.map((row) => toResource(row as unknown as Joined)).find((resource) => resource.name === name);
}

/** Another resource of this user that already has this UID (a stored UID, an invitation row's UID or `<id>@mailflare` of a native event), hidden ones included. */
export async function findUidConflict(env: Env, userId: string, uid: string, exceptId: string | null, token?: object): Promise<CalendarResource | undefined> {
	const ready = await readyFor(env, userId, token);
	const multipleReady = ready && await calendarMultipleReady(env);
	const invitedId = await inviteEventId(userId, uid);
	const rows = await joined(env, ready, multipleReady).where(and(
		eq(calendarEvents.userId, userId), isMaster,
		or(matchesUid(uid, ready), eq(calendarEvents.id, invitedId)),
		exceptId === null ? undefined : ne(calendarEvents.id, exceptId),
	));
	return rows.map((row) => toResource(row as unknown as Joined)).find((resource) => resource.uid === uid || resource.id === invitedId);
}

/** Visible resources in id order after `after`, one more than `limit` so the caller can tell it was cut. Without overrides: `withOverrides` adds them to the rows that need them. */
export async function listCalendar(env: Env, userId: string, limit: number, where?: ReturnType<typeof and>, after?: string, token?: object, calendar?: Calendar): Promise<CalendarResource[]> {
	const ready = await readyFor(env, userId, token);
	const multipleReady = ready && await calendarMultipleReady(env);
	const rows = await joined(env, ready, multipleReady)
		.where(and(eq(calendarEvents.userId, userId), isMaster, visible, calendarFilter(userId, calendar, multipleReady), where, after === undefined ? undefined : gt(calendarEvents.id, after)))
		.orderBy(asc(calendarEvents.id))
		.limit(limit + 1);
	return rows.map((row) => toResource(row as unknown as Joined));
}

/**
 * Whether a repeating series has ended before the range, so it cannot have an occurrence in it and is not a candidate:
 * by its UNTIL column or, for a custom rule, by walking the rule (never when the walk ran out of budget). A DAV series is
 * never ended here: its override rows can still stand in the range.
 */
export function endedBefore(resource: CalendarResource, start: Date): boolean {
	const { master } = resource;
	if (master.repeat === "none" || isDavMaster(resource)) return false;
	const duration = master.endsAt.getTime() - master.startsAt.getTime();
	if (master.repeat === "custom") return !!master.rrule && rruleEndedBefore(master.rrule, master.startsAt, master.timeZone, duration === 0 ? start : new Date(start.getTime() - duration + 1));
	// `repeatUntil` is exclusive: the last occurrence starts before it and ends before it plus the duration.
	return !!master.repeatUntil && master.repeatUntil.getTime() + duration <= start.getTime();
}

/** Rows that could have an occurrence inside the range: selected like `availableBookingSlots`, so repeating events always qualify. */
export const overlapsRange = (start: Date, end: Date) => and(lt(calendarEvents.startsAt, end), or(gt(calendarEvents.endsAt, start), ne(calendarEvents.repeat, "none")));

/** The resource with a given iCalendar UID: stored uid, stored object uid, or legacy `<id>@mailflare` for a native event. */
export const matchesUid = (uid: string, ready = false) =>
	or(
		eq(davCalendarObjects.uid, uid),
		ready ? eq(calendarEvents.uid, uid) : undefined,
		uid.endsWith("@mailflare") ? eq(calendarEvents.id, uid.slice(0, -"@mailflare".length)) : undefined,
	);

/** Whether a resource has an occurrence overlapping [start, end). `exhausted` when the expansion budget ended before an answer. */
export function occursInRange(resource: CalendarResource, start: Date, end: Date): { match: boolean; exhausted: boolean } {
	const overlaps = (at: number, duration: number) => (duration === 0 ? at >= start.getTime() && at < end.getTime() : at < end.getTime() && at + duration > start.getTime());
	const duration = resource.master.endsAt.getTime() - resource.master.startsAt.getTime();
	// An override stands in for its rule occurrence: exclude those instants from the master walk and test the overrides.
	const overridden = new Set(resource.overrides.flatMap((row) => (row.recurrenceId ? [row.recurrenceId.getTime()] : [])));
	const excluded = new Set(parseExcludedOccurrences(resource.master.excludedOccurrences));
	for (const at of overridden) excluded.add(at);
	const master = overridden.size ? { ...resource.master, excludedOccurrences: JSON.stringify([...excluded].sort((a, b) => a - b)) } : resource.master;
	// Two results are enough: only an occurrence ending exactly at `start` can sit in the window without overlapping it.
	const { starts, exhausted } = expandEvent(master, new Date(start.getTime() - duration), end, 2);
	if (starts.some((at) => overlaps(at.getTime(), duration))) return { match: true, exhausted: false };
	for (const row of resource.overrides) if (overlaps(row.startsAt.getTime(), row.endsAt.getTime() - row.startsAt.getTime())) return { match: true, exhausted: false };
	return { match: false, exhausted };
}

/** Name and update time of the visible resources among some event ids (the master rows) in the addressed calendar, for sync-collection. */
export async function liveCalendarNames(env: Env, userId: string, ids: string[], calendar?: Calendar): Promise<Map<string, { name: string; updatedAt: Date }>> {
	const live = new Map<string, { name: string; updatedAt: Date }>();
	if (!ids.length) return live;
	const ready = await calendarSchemaReady(env);
	const multipleReady = ready && await calendarMultipleReady(env);
	for (let i = 0; i < ids.length; i += 90) {
		const rows = await getDb(env)
			.select({ id: calendarEvents.id, name: davCalendarObjects.name, updatedAt: calendarEvents.updatedAt })
			.from(calendarEvents)
			.leftJoin(davCalendarObjects, eq(davCalendarObjects.id, calendarEvents.id))
			.where(and(eq(calendarEvents.userId, userId), isMaster, visible, calendarFilter(userId, calendar, multipleReady), inArray(calendarEvents.id, ids.slice(i, i + 90))));
		for (const row of rows) live.set(row.id, { name: row.name ?? nativeResourceName(row.id), updatedAt: row.updatedAt });
	}
	return live;
}

/** The names among `names` that are currently visible resources of the addressed calendar. */
export async function liveCalendarNamesByNames(env: Env, userId: string, calendar: Calendar | undefined, names: string[]): Promise<Set<string>> {
	const found = new Set<string>();
	if (!names.length) return found;
	const wanted = new Set(names);
	const ready = await readyFor(env, userId);
	const multipleReady = ready && await calendarMultipleReady(env);
	const byId = names.map((name) => name.replace(/\.ics$/, "")).filter(Boolean);
	for (let offset = 0; offset < names.length; offset += 40) {
		const nameChunk = names.slice(offset, offset + 40);
		const idChunk = byId.slice(offset, offset + 40);
		const rows = await getDb(env)
			.select({ id: calendarEvents.id, name: davCalendarObjects.name })
			.from(calendarEvents)
			.leftJoin(davCalendarObjects, eq(davCalendarObjects.id, calendarEvents.id))
			.where(and(
				eq(calendarEvents.userId, userId), isMaster, visible, calendarFilter(userId, calendar, multipleReady),
				or(inArray(davCalendarObjects.name, nameChunk), inArray(calendarEvents.id, idChunk)),
			));
		for (const row of rows) {
			const name = row.name ?? nativeResourceName(row.id);
			if (wanted.has(name)) found.add(name);
		}
	}
	return found;
}

/** Names of masters that exist but are not served (needs-action, declined, cancelled), so sync can still report them gone by name. */
export async function hiddenCalendarNames(env: Env, userId: string, ids: string[]): Promise<Map<string, string>> {
	const names = new Map<string, string>();
	for (let i = 0; i < ids.length; i += 90) {
		const rows = await getDb(env)
			.select({ id: calendarEvents.id, name: davCalendarObjects.name })
			.from(calendarEvents)
			.leftJoin(davCalendarObjects, eq(davCalendarObjects.id, calendarEvents.id))
			.where(and(eq(calendarEvents.userId, userId), isMaster, inArray(calendarEvents.id, ids.slice(i, i + 90))));
		for (const row of rows) names.set(row.id, row.name ?? nativeResourceName(row.id));
	}
	return names;
}

const listing = (env: Env, userId: string, cid: string, after: string, calendar: Calendar | undefined, multipleReady: boolean) =>
	getDb(env)
		.select({ id: calendarEvents.id, name: davCalendarObjects.name, updatedAt: calendarEvents.updatedAt, seq: newestSeqOf(cid, calendarEvents.id) })
		.from(calendarEvents)
		.leftJoin(davCalendarObjects, eq(davCalendarObjects.id, calendarEvents.id))
		.where(and(eq(calendarEvents.userId, userId), isMaster, visible, calendarFilter(userId, calendar, multipleReady), gt(calendarEvents.id, after)))
		.orderBy(asc(calendarEvents.id))
		.limit(LIST_PAGE);

/** How many visible resources the addressed calendar has. */
export async function countCalendar(env: Env, userId: string, calendar?: Calendar, multipleReadyHint?: boolean): Promise<number> {
	const multipleReady = multipleReadyHint ?? (await calendarSchemaReady(env) && await calendarMultipleReady(env));
	const [row] = await getDb(env).select({ count: sql<number>`count(*)` }).from(calendarEvents).where(and(eq(calendarEvents.userId, userId), isMaster, visible, calendarFilter(userId, calendar, multipleReady)));
	return Number(row?.count ?? 0);
}

/** Every visible resource's name and ETag in the addressed calendar, in pages of LIST_PAGE by id (keyset): one statement a page, for PROPFIND depth 1 and the first sync. Stops at MAX_LISTED. */
export async function* pageCalendar(env: Env, userId: string, cid: string, calendar?: Calendar, multipleReadyHint?: boolean): AsyncGenerator<ListedRow[]> {
	const multipleReady = multipleReadyHint ?? (await calendarSchemaReady(env) && await calendarMultipleReady(env));
	let after = "";
	for (let listed = 0; listed < MAX_LISTED; ) {
		const rows = await listing(env, userId, cid, after, calendar, multipleReady);
		if (!rows.length) return;
		yield rows.map((row) => ({ name: row.name ?? nativeResourceName(row.id), etag: etagFromSeq(row.seq, row.updatedAt), updatedAt: row.updatedAt }));
		if (rows.length < LIST_PAGE) return;
		listed += rows.length;
		after = rows[rows.length - 1].id;
	}
}
