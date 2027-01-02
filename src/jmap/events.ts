import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, not, or, sql } from "drizzle-orm";
import type { AppDatabase } from "@mailflare/plugin-sdk/host/db";
import { calendarEventOverrides, calendarEvents, calendarOccurrenceResponses, davCalendarObjects, davChanges, davSyncState, users } from "@mailflare/plugin-sdk/host/db/schema";
import { ensureSyncState } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import { MAX_CALENDAR_BYTES } from "@mailflare/plugin-sdk/host/lib/dav/writes";
import { isMissingTableError, isUniqueConstraintError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { newId } from "@mailflare/plugin-sdk/host/lib/ids";
import { collectionKeyCondition, formatAreaState, parseAreaState, readAreaState, type AreaChanges, type AreaState } from "@mailflare/plugin-sdk/host/lib/jmap/changes";
import type { JmapAreaContext, JmapMethodResult } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { listOwnAddresses } from "@mailflare/plugin-sdk/host/lib/calendar/invite-store";
import { calendarEventIsOrigin } from "@mailflare/plugin-sdk/host/lib/calendar/origin";
import { calendarEventColumns, calendarEventUid, calendarEventsWriteTable, calendarMultipleReady, calendarRowsHash, calendarSchemaReady, ensureCalendarUidsForUser, findCalendarUidConflict, type CalendarEventRow } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { calendarJmapIdForStored, listCalendars, type Calendar } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { calendarSequenceGuardStatements, withCalendarSchemaColumns } from "@mailflare/plugin-sdk/host/lib/calendar/write-service";
import { isValidTimeZone, normalizeTimeZone } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { applyCalendarEventPatch, calendarEventToJscalendar, createCalendarEventState, deepEqualJson, MAX_CALENDAR_EVENT_BYTES } from "../system/lib/calendar/jscalendar";
import { decideCalendarBody } from "../dav/calendar-merge";
import { occurrenceOverrideRow } from "../dav/calendar-store";
import type { CalendarEventInput, CalendarEventRow as JscalendarRow, CalendarEventState, JscalendarEvent, JscalendarPatchObject } from "../system/lib/calendar/jscalendar";
import { addDurationToInstant, cloneJson, formatUtcDateTime, hasOwn, isPlainObject, lowerAddress, parseDurationParts, parseUtcDateTime, safeJson, stripMailto, toDate } from "../system/lib/calendar/jscalendar-util";
import { localDateTimeToInstant } from "../system/lib/calendar/jscalendar-rrule";
import { pointerSegments } from "../system/lib/calendar/jscalendar-validate";
import { NON_SEQUENCE_PROPERTIES, patchTouchesAlerts, PER_USER_PROPERTIES } from "./alerts";
import { planScheduling, deliverScheduling } from "../system/lib/calendar/scheduling";
import type { SchedulingChange, SchedulingEventState, SchedulingOverride, SchedulingPlan } from "../system/lib/calendar/scheduling-types";

/** Standard capability URIs of draft-ietf-jmap-calendars-36 sections 1.5.1 and 1.5.3. */
export const CALENDARS_CAPABILITY = "urn:ietf:params:jmap:calendars";
export const CALENDARS_PARSE_CAPABILITY = "urn:ietf:params:jmap:calendars:parse";
/** Calendars area vendor capability: gates `inviteStatus` and `unconfirmed` in answers. */
export const CALENDARS_VENDOR_CAPABILITY = "https://hyprflare.app/jmap/calendars";

export function hasCalendarVendorCapability(ctx: { using?: readonly string[] }): boolean {
	return ctx.using?.includes(CALENDARS_VENDOR_CAPABILITY) === true;
}

/** Maps the stored address-keyed invitation statuses to participant ids (the only keys clients see). */
function participantInviteStatus(event: JscalendarEvent): Record<string, unknown> | undefined {
	if (!isPlainObject(event.inviteStatus)) return undefined;
	const participants = isPlainObject(event.participants) ? event.participants : {};
	const byAddress = new Map<string, string>();
	const imipParticipants: string[] = [];
	let ownerId: string | undefined;
	for (const [participantId, rawParticipant] of Object.entries(participants)) {
		if (!isPlainObject(rawParticipant)) continue;
		if (rawParticipant.isOwner === true && ownerId === undefined) ownerId = participantId;
		for (const value of [rawParticipant.email, rawParticipant.calendarAddress]) {
			if (typeof value !== "string" || !value) continue;
			const address = lowerAddress(stripMailto(value));
			if (!address) continue;
			if (!byAddress.has(address)) byAddress.set(address, participantId);
			if (address.endsWith("@imip.me.com") && !imipParticipants.includes(participantId)) imipParticipants.push(participantId);
		}
	}
	const mapped: Record<string, unknown> = {};
	for (const [rawKey, value] of Object.entries(event.inviteStatus)) {
		if (value === null || value === undefined) continue;
		const address = lowerAddress(stripMailto(rawKey));
		let participantId = byAddress.get(address);
		if (!participantId && address === "[masked]@imip.me.com") participantId = imipParticipants.find((id) => id === ownerId) ?? imipParticipants[0] ?? ownerId;
		if (!participantId) continue;
		const previous = mapped[participantId];
		const previousUpdated = isPlainObject(previous) && typeof previous.updatedAt === "number" ? previous.updatedAt : -1;
		const nextUpdated = isPlainObject(value) && typeof value.updatedAt === "number" ? value.updatedAt : -1;
		if (previous !== undefined && nextUpdated < previousUpdated) continue;
		mapped[participantId] = cloneJson(value);
	}
	return Object.keys(mapped).length ? mapped : undefined;
}

/** Adds vendor data only when the request's `using` names the calendars vendor capability. */
function withCalendarVendorData(ctx: JmapAreaContext, event: JscalendarEvent): JscalendarEvent {
	if (!hasCalendarVendorCapability(ctx)) {
		delete event.inviteStatus;
		return event;
	}
	const status = participantInviteStatus(event);
	if (status) event.inviteStatus = status;
	else delete event.inviteStatus;
	return event;
}

export const CALENDAR_LIMITS = {
	maxCalendarsPerEvent: 1,
	minDateTime: "1900-01-01T00:00:00Z",
	maxDateTime: "2200-01-01T00:00:00Z",
	maxExpandedQueryDuration: "PT0S",
	maxParticipantsPerEvent: 100,
	mayCreateCalendar: false,
	maxObjectsInGet: 200,
	maxObjectsInSet: 200,
	maxChanges: 500,
	maxChangesMax: 5000,
	maxEventBytes: MAX_CALENDAR_EVENT_BYTES,
	maxCalendarBytes: MAX_CALENDAR_BYTES,
} as const;

export const calendarIdFor = (userId: string) => `cal-${userId}`;
export const calendarCollectionIdFor = (userId: string) => `cal:${userId}`;
export const isCalendarId = (value: unknown, userId: string): boolean => value === calendarIdFor(userId);

/** Every property a stored CalendarEvent can expose (JSCalendar 2.0 plus the JMAP computed utc fields). */
export const CALENDAR_EVENT_PROPERTIES: Record<string, true> = {
	"@type": true, version: true, id: true, baseEventId: true, uid: true, created: true, updated: true, sequence: true,
	calendarIds: true, isOrigin: true, isDraft: true, useDefaultAlerts: true, title: true, description: true, descriptionContentType: true,
	start: true, duration: true, timeZone: true, endTimeZone: true, showWithoutTime: true, recurrenceRule: true, recurrenceOverrides: true,
	recurrenceId: true, recurrenceIdTimeZone: true, status: true, privacy: true, organizerCalendarAddress: true, participants: true,
	alerts: true, locations: true, mainLocationId: true, virtualLocations: true, color: true, keywords: true, categories: true, links: true,
	relatedTo: true, mayInviteSelf: true, mayInviteOthers: true, hideAttendees: true, inviteStatus: true,
	freeBusyStatus: true, priority: true, locale: true, iCalendar: true, method: true, utcStart: true, utcEnd: true,
};

export const wholeSecondNow = (now: Date = new Date()) => new Date(Math.floor(now.getTime() / 1000) * 1000);

/** Parses an optional UTCDateTime argument; null when absent, "invalid" when not a valid date-time. */
export function parseUtcArg(value: unknown): Date | null | "invalid" {
	if (value === undefined || value === null) return null;
	return parseUtcDateTime(value) ?? "invalid";
}

/** Parses an optional LocalDateTime argument in `zone`; null when absent, "invalid" when unreadable. */
export function parseLocalArg(value: unknown, zone: string): Date | null | "invalid" {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string") return "invalid";
	return localDateTimeToInstant(value, zone) ?? "invalid";
}

type AccountInfo = { email: string; name: string; timeZone: string };
const ACCOUNT_KEY = "calendars:account";
const OWN_ADDRESSES_KEY = "calendars:ownAddresses";
const AREA_STATE_KEY = "calendars:areaState";

function memoized<T>(ctx: JmapAreaContext, key: string, run: () => Promise<T>): Promise<T> {
	const memo = ctx.memo;
	if (!memo) return run();
	if (!memo[key]) {
		const pending = run();
		memo[key] = pending;
		pending.catch(() => {
			if (memo[key] === pending) delete memo[key];
		});
	}
	return memo[key] as Promise<T>;
}

/** The account e-mail, display name and calendar fallback time zone (users.timeZone). */
export function loadCalendarAccount(ctx: JmapAreaContext): Promise<AccountInfo> {
	return memoized(ctx, ACCOUNT_KEY, async () => {
		const [user] = await ctx.db.select({ email: users.email, name: users.name, timeZone: users.timeZone }).from(users).where(eq(users.id, ctx.userId)).limit(1);
		return {
			email: user?.email ?? ctx.auth.email ?? "",
			name: user?.name ?? "",
			timeZone: normalizeTimeZone(user?.timeZone ?? ctx.auth.user?.timeZone ?? null),
		};
	});
}

/** Lower-case addresses the account owns (account e-mail, mailboxes, aliases, verified send-as). */
export function calendarOwnAddresses(ctx: JmapAreaContext): Promise<string[]> {
	return memoized(ctx, OWN_ADDRESSES_KEY, async () => {
		const addresses = await listOwnAddresses(ctx.db, ctx.userId);
		const email = ctx.auth.email ?? ctx.auth.user?.email;
		if (email) addresses.add(email.toLowerCase());
		return [...addresses].sort();
	});
}

/** The calendars area state token, memoised for read-only calls. */
export function calendarAreaState(ctx: JmapAreaContext): Promise<AreaState> {
	return memoized(ctx, AREA_STATE_KEY, () => readAreaState(ctx.env, "calendars", ctx.userId));
}

export async function calendarStateToken(ctx: JmapAreaContext): Promise<string> {
	return (await calendarAreaState(ctx)).state;
}

/** The user's calendars in display order, loaded at most once per read-only request memo. */
export function loadCalendarList(ctx: JmapAreaContext): Promise<Calendar[]> {
	return memoized(ctx, "calendars:list", () => listCalendars(ctx.db, ctx.userId));
}

function resolveCalendarIdRef(ctx: JmapAreaContext, raw: string): string | null {
	if (!raw.startsWith("#")) return raw;
	const key = raw.slice(1);
	return Object.hasOwn(ctx.createdIds, key) ? ctx.createdIds[key] : null;
}

function calendarForStored(calendars: Calendar[], storedCalendarId: string | null | undefined): Calendar {
	return calendars.find((calendar) => calendar.id === storedCalendarId) ?? calendars.find((calendar) => calendar.isBase)!;
}

function calendarForJmapId(calendars: Calendar[], jmapId: string): Calendar | null {
	return calendars.find((calendar) => calendar.jmapId === jmapId) ?? null;
}

function storedCalendarIdOf(calendar: Calendar): string | null {
	return calendar.isBase ? null : calendar.id;
}

/** First-use UID backfill + schema probe for the read paths; never fails a request. */
export async function ensureCalendarReadReady(ctx: JmapAreaContext): Promise<void> {
	const ready = await calendarSchemaReady(ctx.db);
	if (ready) await ensureCalendarUidsForUser(ctx.env, ctx.userId, { ready: true, token: ctx.memo ?? ctx });
}

const writeLocks = new WeakMap<object, Promise<unknown>>();

/**
 * Serialises guarded write batches of this isolate on one database binding. The database
 * constraint guard stays the authority across isolates; this only keeps two in-flight calls
 * of one process from interleaving their state check and batch.
 */
export function withCalendarWriteLock<T>(db: object, run: () => Promise<T>): Promise<T> {
	const previous = writeLocks.get(db) ?? Promise.resolve();
	const next = previous.catch(() => undefined).then(run);
	writeLocks.set(db, next.catch(() => undefined));
	return next;
}

export function parseMaxChanges(value: unknown): number | "invalid" {
	if (value === undefined || value === null) return CALENDAR_LIMITS.maxChanges;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return "invalid";
	return Math.min(value, CALENDAR_LIMITS.maxChangesMax);
}

/** The master-row predicate: one JMAP object per master row, never DAV override rows or `ntf_` rows. */
export const isCalendarMaster = and(or(isNull(calendarEvents.davObjectId), eq(calendarEvents.davObjectId, calendarEvents.id)), isNull(calendarEvents.recurrenceId));

export type CalendarEventBundle = {
	row: CalendarEventRow;
	input: CalendarEventInput;
	stored: { body: string | null; uid: string | null; name: string | null; size: number; rowsHash: string | null } | null;
};

/** Loads one user's master rows by id, in chunks under D1's 100 bound parameters. */
export async function loadCalendarMastersByIds(ctx: JmapAreaContext, ids: string[]): Promise<Map<string, CalendarEventRow>> {
	const found = new Map<string, CalendarEventRow>();
	const unique = [...new Set(ids)];
	const multipleReady = await calendarMultipleReady(ctx.db);
	for (let offset = 0; offset < unique.length; offset += 80) {
		const chunk = unique.slice(offset, offset + 80);
		const rows = await ctx.db
			.select(calendarEventColumns(true, multipleReady))
			.from(calendarEvents)
			.where(and(eq(calendarEvents.userId, ctx.userId), isCalendarMaster, inArray(calendarEvents.id, chunk)));
		for (const row of rows as unknown as CalendarEventRow[]) found.set(row.id, row);
	}
	return found;
}

/** Loads rows, DAV overrides, occurrence overrides/replies and stored bodies for these master rows. */
export async function loadCalendarEventBundles(
	ctx: JmapAreaContext,
	rows: CalendarEventRow[],
	context: { ownAddresses: string[]; accountTimeZone: string; calendars: Calendar[] },
): Promise<Map<string, CalendarEventBundle>> {
	const byId = new Map<string, CalendarEventBundle>();
	if (!rows.length) return byId;
	const masterIds = rows.map((row) => row.id);
	const multipleReady = await calendarMultipleReady(ctx.db);
	const davByMaster = new Map<string, CalendarEventRow[]>();
	const occByEvent = new Map<string, NonNullable<CalendarEventInput["occurrenceOverrides"]>>();
	const respByEvent = new Map<string, NonNullable<CalendarEventInput["occurrenceResponses"]>>();
	const storedById = new Map<string, { body: string | null; uid: string | null; name: string | null; size: number; rowsHash: string | null }>();
	for (let offset = 0; offset < masterIds.length; offset += 80) {
		const chunk = masterIds.slice(offset, offset + 80);
		const [davRows, occRows, respRows, objectRows] = await Promise.all([
			ctx.db
				.select(calendarEventColumns(true, multipleReady))
				.from(calendarEvents)
				.where(and(eq(calendarEvents.userId, ctx.userId), isNotNull(calendarEvents.davObjectId), ne(calendarEvents.davObjectId, calendarEvents.id), inArray(calendarEvents.davObjectId, chunk)))
				.orderBy(asc(calendarEvents.startsAt)),
			ctx.db.select().from(calendarEventOverrides).where(inArray(calendarEventOverrides.eventId, chunk)).orderBy(asc(calendarEventOverrides.occurrenceMs)),
			ctx.db.select().from(calendarOccurrenceResponses).where(inArray(calendarOccurrenceResponses.eventId, chunk)),
			ctx.db
				.select({ id: davCalendarObjects.id, body: davCalendarObjects.body, uid: davCalendarObjects.uid, name: davCalendarObjects.name, size: davCalendarObjects.size, rowsHash: davCalendarObjects.rowsHash })
				.from(davCalendarObjects)
				.where(and(eq(davCalendarObjects.userId, ctx.userId), inArray(davCalendarObjects.id, chunk))),
		]);
		for (const row of davRows as unknown as CalendarEventRow[]) {
			if (!row.davObjectId || toDate(row.recurrenceId) === null) continue;
			const list = davByMaster.get(row.davObjectId) ?? [];
			list.push(row);
			davByMaster.set(row.davObjectId, list);
		}
		for (const row of occRows) {
			const list = occByEvent.get(row.eventId) ?? [];
			list.push(row as unknown as NonNullable<CalendarEventInput["occurrenceOverrides"]>[number]);
			occByEvent.set(row.eventId, list);
		}
		for (const row of respRows) {
			// occurrence_ms 0 is the private whole-series ordering row, not an occurrence reply.
			if (Number(row.occurrenceMs) <= 0) continue;
			const list = respByEvent.get(row.eventId) ?? [];
			list.push(row as unknown as NonNullable<CalendarEventInput["occurrenceResponses"]>[number]);
			respByEvent.set(row.eventId, list);
		}
		for (const row of objectRows) storedById.set(row.id, { body: row.body ?? null, uid: row.uid ?? null, name: row.name ?? null, size: Number(row.size ?? 0), rowsHash: row.rowsHash ?? null });
	}
	for (const row of rows) {
		const stored = storedById.get(row.id) ?? null;
		const davOverrides = davByMaster.get(row.id) ?? [];
		const occurrenceOverrides = occByEvent.get(row.id) ?? [];
		const canonical = stored?.body !== null && stored?.body !== undefined
			? await decideCalendarBody({
				storedBody: stored.body,
				storedRowsHash: stored.rowsHash,
				master: row,
				overrides: [...davOverrides, ...occurrenceOverrides.map((override) => occurrenceOverrideRow(row, override as never))],
				userZone: context.accountTimeZone,
				resource: { id: row.id, name: stored.name ?? `${row.id}.ics`, uid: stored.uid ?? calendarEventUid(row, stored.uid) },
				ownAddresses: context.ownAddresses,
				occurrenceResponses: respByEvent.get(row.id) ?? [],
			})
			: { body: null, source: "rows" as const };
		byId.set(row.id, {
			row,
			stored: stored ? { ...stored, body: canonical.body } : null,
			input: {
				id: row.id,
				userId: ctx.userId,
				calendarId: calendarJmapIdForStored(ctx.userId, row.calendarId, context.calendars),
				master: row,
				davOverrides,
				occurrenceOverrides,
				occurrenceResponses: respByEvent.get(row.id) ?? [],
				storedBody: canonical.body,
				storedUid: stored?.uid ?? null,
				ownAddresses: context.ownAddresses,
				accountTimeZone: context.accountTimeZone,
			},
		});
	}
	return byId;
}

export function calendarEventFromBundle(
	ctx: JmapAreaContext,
	bundle: CalendarEventBundle,
	options: { ownAddresses: string[]; accountTimeZone: string; includeICalendar?: boolean; calendars: Calendar[] },
): JscalendarEvent {
	const calendarId = bundle.input.calendarId ?? calendarJmapIdForStored(ctx.userId, bundle.row.calendarId, options.calendars);
	return withCalendarVendorData(ctx, calendarEventToJscalendar(bundle.input, {
		calendarId,
		ownAddresses: options.ownAddresses,
		accountTimeZone: options.accountTimeZone,
		storedUid: bundle.stored?.uid ?? null,
		includeICalendar: options.includeICalendar === true,
	}));
}

function eventFromState(
	ctx: JmapAreaContext,
	state: CalendarEventState,
	options: { ownAddresses: string[]; accountTimeZone: string; calendars: Calendar[]; calendarJmapId?: string },
): JscalendarEvent {
	const calendarId = options.calendarJmapId ?? calendarJmapIdForStored(ctx.userId, state.master.calendarId, options.calendars);
	return withCalendarVendorData(ctx, calendarEventToJscalendar({
		id: state.master.id,
		userId: ctx.userId,
		calendarId,
		master: state.master,
		davOverrides: state.davOverrides,
		occurrenceOverrides: state.occurrenceOverrides,
		occurrenceResponses: state.occurrenceResponses,
		storedBody: state.body,
		storedUid: state.uid,
		ownAddresses: options.ownAddresses,
		accountTimeZone: options.accountTimeZone,
	}, {
		calendarId,
		ownAddresses: options.ownAddresses,
		accountTimeZone: options.accountTimeZone,
		storedUid: state.uid,
	}));
}

function utcRangeOf(event: JscalendarEvent, queryZone: string): { utcStart: string; utcEnd: string } {
	const zone = typeof event.timeZone === "string" && event.timeZone ? event.timeZone : queryZone;
	const zoneName = normalizeTimeZone(zone);
	const start = typeof event.start === "string" ? localDateTimeToInstant(event.start, zoneName) : null;
	if (!start) return { utcStart: "", utcEnd: "" };
	const parts = parseDurationParts(event.duration);
	const end = parts ? addDurationToInstant(start, parts, zoneName, Boolean(event.showWithoutTime)) : start;
	return { utcStart: formatUtcDateTime(start), utcEnd: formatUtcDateTime(end) };
}

function filterOverridesByTime(event: JscalendarEvent, queryZone: string, before: Date | null, after: Date | null): void {
	if ((!before && !after) || !isPlainObject(event.recurrenceOverrides)) return;
	const zone = normalizeTimeZone(typeof event.timeZone === "string" && event.timeZone ? event.timeZone : queryZone);
	const kept: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(event.recurrenceOverrides)) {
		const instant = localDateTimeToInstant(key, zone);
		if (!instant) continue;
		if (before && instant.getTime() >= before.getTime()) continue;
		// Draft -36: recurrenceOverridesAfter keeps overrides on or after the instant, hence equal times stay.
		if (after && instant.getTime() < after.getTime()) continue;
		kept[key] = value;
	}
	if (Object.keys(kept).length) event.recurrenceOverrides = kept as JscalendarEvent["recurrenceOverrides"];
	else delete event.recurrenceOverrides;
}

export function parseTimeZoneArg(value: unknown): string | "invalid" {
	if (value === undefined || value === null) return "Etc/UTC";
	if (typeof value !== "string" || !isValidTimeZone(value)) return "invalid";
	return normalizeTimeZone(value);
}

export async function calendarEventGet(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (!(await calendarSchemaReady(ctx.db))) return { type: "accountNotSupportedByMethod" };
	const rawIds = args.ids;
	if (rawIds !== undefined && rawIds !== null && (!Array.isArray(rawIds) || rawIds.some((id) => typeof id !== "string"))) {
		return { type: "invalidArguments", description: "ids must be an array of ids or null" };
	}
	const properties = args.properties;
	if (properties !== undefined && properties !== null && (!Array.isArray(properties) || properties.some((name) => typeof name !== "string"))) {
		return { type: "invalidArguments", description: "properties must be an array of property names or null" };
	}
	let requestedProperties: string[] | null = null;
	if (Array.isArray(properties)) {
		requestedProperties = [...new Set(properties as string[])];
		for (const name of requestedProperties) {
			if (!CALENDAR_EVENT_PROPERTIES[name]) return { type: "invalidArguments", description: `Unknown CalendarEvent property ${name}` };
		}
	}
	const wantsUtc = requestedProperties !== null && (requestedProperties.includes("utcStart") || requestedProperties.includes("utcEnd"));
	if (wantsUtc && requestedProperties !== null && requestedProperties.includes("recurrenceOverrides")) {
		return { type: "invalidArguments", description: "utcStart/utcEnd cannot be combined with recurrenceOverrides" };
	}
	const queryZone = parseTimeZoneArg(args.timeZone);
	if (queryZone === "invalid") return { type: "invalidArguments", description: "timeZone must be a valid IANA time zone" };
	const before = parseUtcArg(args.recurrenceOverridesBefore);
	const after = parseUtcArg(args.recurrenceOverridesAfter);
	if (before === "invalid" || after === "invalid") return { type: "invalidArguments", description: "recurrenceOverridesBefore/After must be UTCDateTime values" };
	if (args.reduceParticipants !== undefined && args.reduceParticipants !== null && typeof args.reduceParticipants !== "boolean") {
		return { type: "invalidArguments", description: "reduceParticipants must be a boolean" };
	}
	const requestedIds = rawIds === undefined || rawIds === null ? null : [...new Set(rawIds as string[])];
	if (requestedIds && requestedIds.length > CALENDAR_LIMITS.maxObjectsInGet) return { type: "requestTooLarge" };

	const [state, account, ownAddresses, calendars] = await Promise.all([calendarStateToken(ctx), loadCalendarAccount(ctx), calendarOwnAddresses(ctx), loadCalendarList(ctx)]);
	let rows: CalendarEventRow[] = [];
	const notFound: string[] = [];
	if (requestedIds === null) {
		const multipleReady = await calendarMultipleReady(ctx.db);
		const found = await ctx.db
			.select(calendarEventColumns(true, multipleReady))
			.from(calendarEvents)
			.where(and(eq(calendarEvents.userId, ctx.userId), isCalendarMaster))
			.orderBy(asc(calendarEvents.startsAt), asc(calendarEvents.id))
			.limit(CALENDAR_LIMITS.maxObjectsInGet + 1);
		if (found.length > CALENDAR_LIMITS.maxObjectsInGet) return { type: "requestTooLarge", description: "CalendarEvent/get needs an explicit list of ids" };
		rows = found as unknown as CalendarEventRow[];
	} else if (requestedIds.length) {
		const byId = await loadCalendarMastersByIds(ctx, requestedIds);
		for (const id of requestedIds) {
			const row = byId.get(id);
			if (row) rows.push(row);
			else notFound.push(id);
		}
	}
	const bundles = await loadCalendarEventBundles(ctx, rows, { ownAddresses, accountTimeZone: account.timeZone, calendars });
	const includeICalendar = requestedProperties !== null && requestedProperties.includes("iCalendar");
	const list: Record<string, unknown>[] = [];
	for (const row of rows) {
		const bundle = bundles.get(row.id)!;
		const event = calendarEventFromBundle(ctx, bundle, { ownAddresses, accountTimeZone: account.timeZone, includeICalendar, calendars });
		if (wantsUtc) Object.assign(event, utcRangeOf(event, queryZone));
		filterOverridesByTime(event, queryZone, before, after);
		if (requestedProperties === null) {
			list.push(event as Record<string, unknown>);
			continue;
		}
		const picked: Record<string, unknown> = { id: event.id };
		for (const name of requestedProperties) if (hasOwn(event, name)) picked[name] = event[name];
		list.push(picked);
	}
	return { accountId: ctx.accountId, state, list, notFound };
}

function coalesceChangeRows(rows: Array<{ objectKey: string; changeType: string }>): { created: string[]; updated: string[]; destroyed: string[] } {
	const created = new Set<string>();
	const updated = new Set<string>();
	const destroyed = new Set<string>();
	for (const row of rows) {
		const id = row.objectKey;
		if (row.changeType === "created") {
			if (destroyed.delete(id)) updated.add(id);
			else created.add(id);
		} else if (row.changeType === "updated") {
			if (!created.has(id)) updated.add(id);
		} else if (row.changeType === "destroyed") {
			if (created.delete(id)) continue;
			updated.delete(id);
			destroyed.add(id);
		}
	}
	return { created: [...created], updated: [...updated], destroyed: [...destroyed] };
}

async function calendarNewestSeq(db: AppDatabase, collectionId: string, floor: number): Promise<number> {
	const [row] = await db.select({ seq: sql<number | null>`max(${davChanges.seq})` }).from(davChanges).where(eq(davChanges.collectionId, collectionId));
	return Math.max(Number(row?.seq ?? 0), floor);
}

/**
 * Changes of one object family in the calendar area log. Event ids skip notification rows
 * (`ntf_…`) and the collection row (`cal:<userId>`); notification changes do the reverse.
 * Pages through skipped rows in SQL so `maxChanges` counts returned objects.
 */
export async function calendarObjectChanges(
	ctx: JmapAreaContext,
	sinceState: unknown,
	limit: number,
	filter: "events" | "notifications",
): Promise<AreaChanges | "cannotCalculateChanges"> {
	const parsed = parseAreaState(sinceState);
	if (!parsed || parsed.area !== "calendars") return "cannotCalculateChanges";
	const collectionId = calendarCollectionIdFor(ctx.userId);
	const maxChanges = Math.max(1, Math.min(Math.floor(Number.isFinite(limit) ? limit : CALENDAR_LIMITS.maxChanges), CALENDAR_LIMITS.maxChangesMax));
	try {
		const sync = await ensureSyncState(ctx.env, collectionId);
		if (parsed.epoch !== sync.epoch || parsed.seq < sync.floor) return "cannotCalculateChanges";
		const family = filter === "notifications"
			? sql`substr(${davChanges.objectKey}, 1, 4) = 'ntf_'`
			: and(not(collectionKeyCondition("calendars", collectionId)), sql`substr(${davChanges.objectKey}, 1, 4) <> 'ntf_'`, sql`substr(${davChanges.objectKey}, 1, 4) <> 'dav~'`);
		// Read the newest seq before the rows and bound the row query by it: a write landing between the
		// two reads is then never hidden inside newState while missing from the lists.
		const latest = await calendarNewestSeq(ctx.db, collectionId, sync.floor);
		if (parsed.seq > latest) return "cannotCalculateChanges";
		const rows = await ctx.db
			.select({ seq: davChanges.seq, objectKey: davChanges.objectKey, changeType: davChanges.changeType })
			.from(davChanges)
			.where(and(eq(davChanges.collectionId, collectionId), gt(davChanges.seq, parsed.seq), lte(davChanges.seq, latest), family))
			.orderBy(asc(davChanges.seq))
			.limit(maxChanges + 1);
		if (!rows.length) {
			return { created: [], updated: [], destroyed: [], hasMoreChanges: false, newState: formatAreaState("calendars", sync.epoch, latest) };
		}
		const hasMoreChanges = rows.length > maxChanges;
		const page = hasMoreChanges ? rows.slice(0, maxChanges) : rows;
		const changes = coalesceChangeRows(page);
		const newState = hasMoreChanges
			? formatAreaState("calendars", sync.epoch, page[page.length - 1].seq)
			: formatAreaState("calendars", sync.epoch, latest);
		return { ...changes, hasMoreChanges, newState };
	} catch (error) {
		if (isMissingTableError(error)) return "cannotCalculateChanges";
		throw error;
	}
}

export async function calendarEventChanges(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (typeof args.sinceState !== "string") return { type: "invalidArguments", description: "sinceState must be a string" };
	const maxChanges = parseMaxChanges(args.maxChanges);
	if (maxChanges === "invalid") return { type: "invalidArguments", description: "maxChanges must be a positive integer" };
	const result = await calendarObjectChanges(ctx, args.sinceState, maxChanges, "events");
	if (result === "cannotCalculateChanges") return { type: "cannotCalculateChanges" };
	return {
		accountId: ctx.accountId,
		oldState: args.sinceState,
		newState: result.newState,
		hasMoreChanges: result.hasMoreChanges,
		created: result.created,
		updated: result.updated,
		destroyed: result.destroyed,
	};
}

export async function calendarEventCopy(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (typeof args.fromAccountId !== "string" || !args.fromAccountId) return { type: "invalidArguments", description: "fromAccountId is required" };
	if (args.fromAccountId === ctx.accountId) return { type: "invalidArguments", description: "CalendarEvent/copy needs two different accounts" };
	return { type: "accountNotFound", description: "Unknown source account" };
}

/* ---------- CalendarEvent/set ---------- */

function overrideSnapshots(input: CalendarEventInput): SchedulingOverride[] {
	const overrides: SchedulingOverride[] = [];
	for (const row of input.occurrenceOverrides ?? []) {
		overrides.push({
			recurrenceId: new Date(Number(row.occurrenceMs)),
			startsAt: toDate(row.startsAt) ?? new Date(Number(row.occurrenceMs)),
			endsAt: toDate(row.endsAt) ?? toDate(row.startsAt) ?? new Date(Number(row.occurrenceMs)),
			title: row.title ?? null,
			description: row.description ?? null,
			location: row.location ?? null,
		});
	}
	for (const row of input.davOverrides ?? []) {
		const at = toDate(row.recurrenceId);
		if (!at) continue;
		overrides.push({
			recurrenceId: at,
			startsAt: toDate(row.startsAt) ?? at,
			endsAt: toDate(row.endsAt) ?? toDate(row.startsAt) ?? at,
			title: row.title ?? null,
			description: row.description ?? null,
			location: row.location ?? null,
			participants: row.participants ?? null,
			status: row.eventStatus ?? row.responseStatus ?? null,
			alerts: row.alerts ? safeJson<unknown>(row.alerts, null) : null,
			mailboxId: row.mailboxId ?? null,
		});
	}
	return overrides;
}

function schedulingSnapshot(master: JscalendarRow, uid: string, input: CalendarEventInput): SchedulingEventState {
	return {
		id: master.id,
		uid,
		title: master.title ?? "",
		description: master.description ?? "",
		location: master.location ?? "",
		startsAt: toDate(master.startsAt) ?? new Date(0),
		endsAt: toDate(master.endsAt) ?? new Date(0),
		allDay: Boolean(master.allDay),
		timeZone: master.timeZone ?? null,
		repeat: master.repeat,
		repeatDays: master.repeatDays,
		repeatAnchorDay: master.repeatAnchorDay ?? null,
		repeatUntil: master.repeatUntil ?? null,
		repeatInterval: master.repeatInterval ?? 1,
		repeatWeekday: master.repeatWeekday ?? null,
		repeatWeek: master.repeatWeek ?? null,
		rrule: master.rrule ?? null,
		excludedOccurrences: master.excludedOccurrences,
		overrides: overrideSnapshots(input),
		organizer: master.organizer ?? null,
		participants: master.participants ?? null,
		attendees: master.attendees,
		attendeeResponses: master.attendeeResponses ?? null,
		responseStatus: master.responseStatus ?? null,
		eventSequence: master.eventSequence ?? 0,
		inviteSequence: master.inviteSequence ?? null,
		inviteMessageId: master.inviteMessageId ?? null,
		inviteSender: master.inviteSender ?? null,
		isDraft: Boolean(master.isDraft),
		mailboxId: master.mailboxId ?? null,
		fromAddress: master.organizer ?? null,
		eventStatus: master.eventStatus ?? null,
		reminderMinutes: master.reminderMinutes ?? null,
	};
}

function snapshotOfBundle(bundle: CalendarEventBundle, event: JscalendarEvent): SchedulingEventState {
	const snapshot = schedulingSnapshot(bundle.row, event.uid ?? calendarEventUid(bundle.row, bundle.stored?.uid), bundle.input);
	snapshot.eventSequence = event.sequence ?? snapshot.eventSequence;
	snapshot.isDraft = Boolean(event.isDraft);
	snapshot.organizer = event.organizerCalendarAddress ? stripMailto(event.organizerCalendarAddress) : snapshot.organizer;
	snapshot.participants = event.participants ?? snapshot.participants;
	return snapshot;
}

function snapshotOfState(state: CalendarEventState, event: JscalendarEvent): SchedulingEventState {
	const input: CalendarEventInput = {
		master: state.master,
		davOverrides: state.davOverrides,
		occurrenceOverrides: state.occurrenceOverrides,
		occurrenceResponses: state.occurrenceResponses,
	};
	const snapshot = schedulingSnapshot(state.master, event.uid ?? state.uid, input);
	snapshot.eventSequence = event.sequence ?? snapshot.eventSequence;
	snapshot.isDraft = Boolean(event.isDraft);
	snapshot.organizer = event.organizerCalendarAddress ? stripMailto(event.organizerCalendarAddress) : snapshot.organizer;
	snapshot.participants = event.participants ?? snapshot.participants;
	return snapshot;
}

function rowWriteValues(master: JscalendarRow, options: { updatedAt: Date; uid?: string | null; lastRemindedStart?: Date | null }): Record<string, unknown> {
	const values: Record<string, unknown> = {
		title: master.title ?? "",
		description: master.description ?? "",
		location: master.location ?? "",
		attendees: master.attendees ?? "[]",
		color: master.color ?? "blue",
		repeat: master.repeat ?? "none",
		repeatDays: master.repeatDays ?? "[]",
		repeatAnchorDay: master.repeatAnchorDay ?? null,
		repeatUntil: master.repeatUntil ?? null,
		repeatInterval: master.repeatInterval ?? 1,
		repeatWeekday: master.repeatWeekday ?? null,
		repeatWeek: master.repeatWeek ?? null,
		excludedOccurrences: master.excludedOccurrences ?? "[]",
		timeZone: master.timeZone ?? null,
		startsAt: master.startsAt,
		endsAt: master.endsAt,
		reminderMinutes: master.reminderMinutes ?? null,
		lastRemindedStart: options.lastRemindedStart !== undefined ? options.lastRemindedStart : master.lastRemindedStart ?? null,
		responseStatus: master.responseStatus ?? null,
		inviteMessageId: master.inviteMessageId ?? null,
		inviteSender: master.inviteSender ?? null,
		inviteSequence: master.inviteSequence ?? null,
		eventSequence: master.eventSequence ?? 0,
		attendeeResponses: master.attendeeResponses ?? null,
		rrule: master.rrule ?? null,
		allDay: Boolean(master.allDay),
		organizer: master.organizer ?? null,
		privacy: master.privacy ?? null,
		eventStatus: master.eventStatus ?? null,
		participants: master.participants ?? null,
		alerts: master.alerts ?? null,
		freeBusyStatus: master.freeBusyStatus ?? null,
		inviteDtstamp: master.inviteDtstamp ?? null,
		isDraft: Boolean(master.isDraft),
		useDefaultAlerts: Boolean(master.useDefaultAlerts),
		extra: master.extra ?? null,
		updatedAt: options.updatedAt,
	};
	if (options.uid !== undefined) values.uid = options.uid;
	return values;
}

function davOverrideInsert(row: JscalendarRow, master: JscalendarRow, userId: string, now: Date, multipleReady = false, inheritedCalendarId?: string | null): typeof calendarEvents.$inferInsert {
	return {
		id: row.id,
		userId,
		mailboxId: row.mailboxId ?? master.mailboxId ?? null,
		title: row.title ?? "",
		description: row.description ?? "",
		location: row.location ?? "",
		attendees: row.attendees ?? "[]",
		color: row.color ?? master.color ?? "blue",
		repeat: "none",
		repeatDays: "[]",
		repeatAnchorDay: null,
		repeatUntil: null,
		repeatInterval: 1,
		repeatWeekday: null,
		repeatWeek: null,
		excludedOccurrences: "[]",
		timeZone: row.timeZone ?? master.timeZone ?? null,
		startsAt: toDate(row.startsAt) ?? now,
		endsAt: toDate(row.endsAt) ?? toDate(row.startsAt) ?? now,
		reminderMinutes: row.reminderMinutes ?? null,
		lastRemindedStart: row.lastRemindedStart ?? null,
		responseStatus: row.responseStatus ?? null,
		inviteMessageId: row.inviteMessageId ?? null,
		inviteSender: row.inviteSender ?? null,
		inviteSequence: row.inviteSequence ?? null,
		eventSequence: row.eventSequence ?? 0,
		attendeeResponses: row.attendeeResponses ?? null,
		rrule: null,
		recurrenceId: toDate(row.recurrenceId) ?? now,
		davObjectId: row.davObjectId ?? master.davObjectId ?? master.id,
		allDay: Boolean(row.allDay),
		uid: null,
		organizer: row.organizer ?? master.organizer ?? null,
		privacy: row.privacy ?? master.privacy ?? null,
		eventStatus: row.eventStatus ?? null,
		participants: row.participants ?? null,
		alerts: row.alerts ?? null,
		freeBusyStatus: row.freeBusyStatus ?? null,
		inviteDtstamp: row.inviteDtstamp ?? null,
		isDraft: false,
		useDefaultAlerts: false,
		extra: row.extra ?? null,
		...(multipleReady ? { calendarId: inheritedCalendarId === undefined ? master.calendarId ?? null : inheritedCalendarId, useCalendarColor: master.useCalendarColor ?? true } : {}),
		createdAt: toDate(row.createdAt) ?? now,
		updatedAt: toDate(row.updatedAt) ?? now,
	} as typeof calendarEvents.$inferInsert;
}

function insertChunked<T>(db: AppDatabase, table: typeof calendarEvents | typeof calendarEventOverrides | typeof calendarOccurrenceResponses, rows: T[], valuesPerRow: number): unknown[] {
	if (!rows.length) return [];
	const perStatement = Math.max(1, Math.floor(90 / Math.max(1, valuesPerRow)));
	const statements: unknown[] = [];
	for (let offset = 0; offset < rows.length; offset += perStatement) {
		const insert = db.insert(table) as unknown as { values: (values: unknown) => unknown };
		statements.push(insert.values(rows.slice(offset, offset + perStatement)));
	}
	return statements;
}

export function stateGuardStatements(db: AppDatabase, collectionId: string, epoch: string, seq: number): unknown[] {
	const token = `guard:${crypto.randomUUID()}`;
	const currentEpoch = sql`(select epoch from dav_sync_state where collection_id = ${collectionId})`;
	const floor = sql`coalesce((select floor from dav_sync_state where collection_id = ${collectionId}), 0)`;
	const maxSeq = sql`coalesce((select max(seq) from dav_changes where collection_id = ${collectionId}), 0)`;
	const newest = sql`(case when ${maxSeq} > ${floor} then ${maxSeq} else ${floor} end)`;
	const stale = sql`not (${currentEpoch} = ${epoch} and ${newest} = ${seq})`;
	return [
		db.insert(davSyncState).values({ collectionId: sql`case when ${stale} then ${collectionId} else ${token} end` as unknown as string, epoch: "guard", floor: 0 }),
		db.delete(davSyncState).where(eq(davSyncState.collectionId, token)),
	];
}

function topPatchValue(patch: Record<string, unknown>, name: string): unknown {
	for (const key of Object.keys(patch)) {
		if (key === name || key === `/${name}`) return patch[key];
	}
	return undefined;
}

function realChangedProperties(before: JscalendarEvent, after: JscalendarEvent, touched: string[]): string[] {
	const changed: string[] = [];
	for (const name of touched) {
		if (name === "updated") continue;
		if (JSON.stringify(before[name] ?? null) !== JSON.stringify(after[name] ?? null)) changed.push(name);
	}
	return changed;
}

function ownParticipantId(participants: unknown, ownAddresses: ReadonlySet<string>): string | null {
	if (!isPlainObject(participants)) return null;
	for (const [id, participant] of Object.entries(participants)) {
		if (!isPlainObject(participant)) continue;
		const address = lowerAddress(String(participant.calendarAddress ?? participant.email ?? ""));
		if (address && ownAddresses.has(address)) return id;
	}
	return null;
}

const RSVP_FIELDS: Record<string, true> = { participationStatus: true, expectReply: true, scheduleSequence: true, scheduleUpdated: true };

function rsvpFieldsAllowed(before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined): boolean {
	if (before !== undefined && !isPlainObject(before)) return false;
	if (after !== undefined && !isPlainObject(after)) return false;
	const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
	for (const key of keys) {
		if (RSVP_FIELDS[key]) continue;
		if (!deepEqualJson((before ?? {})[key], (after ?? {})[key])) return false;
	}
	return true;
}

function participantsAllowedDiff(before: unknown, after: unknown, ownId: string | null): boolean {
	if (ownId === null) return deepEqualJson(before, after);
	if (!isPlainObject(before) || !isPlainObject(after)) return false;
	const ids = new Set([...Object.keys(before), ...Object.keys(after)]);
	for (const id of ids) {
		if (id === ownId) {
			if (!isPlainObject(before[id]) || !isPlainObject(after[id])) return false;
			if (!rsvpFieldsAllowed(before[id] as Record<string, unknown>, after[id] as Record<string, unknown>)) return false;
		} else if (!deepEqualJson(before[id], after[id])) return false;
	}
	return true;
}

function effectiveParticipantsDiff(before: unknown, after: unknown, ownAddresses: ReadonlySet<string>): boolean {
	const ownBefore = ownParticipantId(before, ownAddresses);
	const ownAfter = ownParticipantId(after, ownAddresses);
	if (ownBefore === null || ownAfter === null) return ownBefore === ownAfter && deepEqualJson(before, after);
	if (ownBefore !== ownAfter) return false;
	return participantsAllowedDiff(before, after, ownBefore);
}

function overrideParticipantsAllowedDiff(
	existing: JscalendarEvent,
	next: JscalendarEvent,
	before: unknown,
	after: unknown,
	ownAddresses: ReadonlySet<string>,
): boolean {
	const beforeObject = isPlainObject(before) ? before as Record<string, unknown> : null;
	const afterObject = isPlainObject(after) ? after as Record<string, unknown> : null;
	if (!beforeObject) {
		if (!afterObject) return true;
		if (Object.keys(afterObject).some((name) => name !== "participants")) return false;
		const beforeParticipants = isPlainObject(existing.participants) ? existing.participants : {};
		const afterParticipants = isPlainObject(afterObject.participants) ? afterObject.participants : next.participants ?? {};
		return effectiveParticipantsDiff(beforeParticipants, afterParticipants, ownAddresses);
	}
	if (!afterObject) return false;
	for (const name of new Set([...Object.keys(beforeObject), ...Object.keys(afterObject)])) {
		if (name === "participants") continue;
		if (!deepEqualJson(beforeObject[name], afterObject[name])) return false;
	}
	const beforeParticipants = isPlainObject(beforeObject.participants)
		? beforeObject.participants
		: isPlainObject(existing.participants) ? existing.participants : {};
	const afterParticipants = isPlainObject(afterObject.participants)
		? afterObject.participants
		: isPlainObject(next.participants) ? next.participants : {};
	return effectiveParticipantsDiff(beforeParticipants, afterParticipants, ownAddresses);
}

function nonOriginViolations(existing: JscalendarEvent, next: JscalendarEvent, changed: string[], ownAddresses: ReadonlySet<string>): string[] {
	const violations: string[] = [];
	for (const name of changed) {
		if (PER_USER_PROPERTIES[name] || name === "calendarIds") continue;
		if (name === "participants" || name === "recurrenceOverrides") continue;
		violations.push(name);
	}
	if (changed.includes("participants") && !participantsAllowedDiff(existing.participants, next.participants, ownParticipantId(existing.participants, ownAddresses))) {
		violations.push("participants");
	}
	if (changed.includes("recurrenceOverrides")) {
		const before = isPlainObject(existing.recurrenceOverrides) ? existing.recurrenceOverrides : {};
		const after = isPlainObject(next.recurrenceOverrides) ? next.recurrenceOverrides : {};
		const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
		for (const key of keys) {
			if (!overrideParticipantsAllowedDiff(existing, next, before[key], after[key], ownAddresses)) {
				violations.push("recurrenceOverrides");
				break;
			}
		}
	}
	return [...new Set(violations)];
}

function invalidProperties(properties: string[], description = "Invalid calendar event properties"): Record<string, unknown> {
	return { type: "invalidProperties", properties: [...new Set(properties)], description };
}

function explicitSequenceOf(patch: Record<string, unknown>): number | undefined {
	const value = topPatchValue(patch, "sequence");
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return undefined;
	return value;
}

function computeNextSequence(input: { isOrigin: boolean; isCreate: boolean; contentChanged: boolean; explicitSequence?: number; currentSequence: number }): number {
	if (!input.isOrigin) return input.currentSequence;
	const explicitGreater = input.explicitSequence !== undefined && input.explicitSequence > input.currentSequence;
	if (input.isCreate) return input.explicitSequence ?? input.currentSequence;
	if (input.contentChanged) return explicitGreater ? input.explicitSequence! : input.currentSequence + 1;
	return explicitGreater ? input.explicitSequence! : input.currentSequence;
}

type CreateCandidate = {
	kind: "create";
	creationId: string;
	eventId: string;
	input: Record<string, unknown>;
	state: CalendarEventState;
	event: JscalendarEvent;
	isOrigin: boolean;
	explicitSequence?: number;
	contentChanged: boolean;
	currentSequence: number;
	renderedSequence: number;
	bodyBytes: number;
	autoOrganizer: boolean;
	targetCalendarId: string | null;
	calendarJmapId: string;
};

type UpdateCandidate = {
	kind: "update";
	id: string;
	eventId: string;
	bundle: CalendarEventBundle;
	existingEvent: JscalendarEvent;
	patch: Record<string, unknown>;
	userPatchTop: string[];
	state: CalendarEventState;
	event: JscalendarEvent;
	isOrigin: boolean;
	explicitSequence?: number;
	contentChanged: boolean;
	currentSequence: number;
	renderedSequence: number;
	bodyBytes: number;
	oldBytes: number;
	beforeSnapshot: SchedulingEventState;
	currentCalendarJmapId: string;
	currentStoredCalendarId: string | null;
	targetCalendarId: string | null;
	targetCalendarJmapId: string;
	calendarPatched: boolean;
};

type DestroyCandidate = {
	kind: "destroy";
	id: string;
	eventId: string;
	bundle: CalendarEventBundle;
	beforeSnapshot: SchedulingEventState;
};

type Candidate = CreateCandidate | UpdateCandidate | DestroyCandidate;

async function prepareCreate(
	ctx: JmapAreaContext,
	creationId: string,
	rawInput: unknown,
	context: { ownAddresses: string[]; ownSet: ReadonlySet<string>; account: AccountInfo; now: Date; calendars: Calendar[] },
): Promise<{ ok: true; candidate: CreateCandidate } | { ok: false; error: Record<string, unknown> }> {
	if (!isPlainObject(rawInput)) return { ok: false, error: invalidProperties([], "A created CalendarEvent must be an object") };
	if (hasOwn(rawInput, "inviteStatus")) return { ok: false, error: invalidProperties(["inviteStatus"], "inviteStatus is set by the server") };
	const input = cloneJson(rawInput) as Record<string, unknown>;
	for (const key of Object.keys(input)) {
		if (input[key] === null || input[key] === undefined) delete input[key];
	}
	if (!isPlainObject(input.calendarIds) || Object.keys(input.calendarIds).length !== 1) {
		return { ok: false, error: invalidProperties(["calendarIds"], "calendarIds must name exactly one calendar") };
	}
	const rawCalendarKey = Object.keys(input.calendarIds)[0]!;
	const resolvedCalendarId = resolveCalendarIdRef(ctx, rawCalendarKey);
	const targetCalendar = resolvedCalendarId ? calendarForJmapId(context.calendars, resolvedCalendarId) : null;
	if (!targetCalendar || input.calendarIds[rawCalendarKey] !== true) {
		return { ok: false, error: invalidProperties(["calendarIds"], "calendarIds must name one of this account's calendars") };
	}
	const calendarId = targetCalendar.jmapId;
	const targetCalendarId = storedCalendarIdOf(targetCalendar);
	input.calendarIds = { [calendarId]: true };
	const readOnly = ["method", "virtualLocations", "iCalendar"].filter((key) => hasOwn(input, key));
	if (readOnly.length) return { ok: false, error: invalidProperties(readOnly) };
	for (const key of ["id", "baseEventId", "created", "updated", "isOrigin"]) delete input[key];
	const participants = input.participants;
	const autoOrganizer = isPlainObject(participants) && Object.keys(participants).length > 0 && (typeof input.organizerCalendarAddress !== "string" || !input.organizerCalendarAddress);
	if (autoOrganizer) input.organizerCalendarAddress = `mailto:${context.account.email.toLowerCase()}`;
	const organizer = typeof input.organizerCalendarAddress === "string" ? lowerAddress(stripMailto(input.organizerCalendarAddress)) : "";
	const isOrigin = calendarEventIsOrigin({ organizer: organizer || null, responseStatus: null, inviteMessageId: null }, context.ownSet);
	const explicitSequence = explicitSequenceOf(input);
	const id = newId("evt");
	const result = createCalendarEventState(input as JscalendarEvent, {
		userId: ctx.userId,
		calendarId,
		ownAddresses: context.ownAddresses,
		accountTimeZone: context.account.timeZone,
		now: context.now,
		id,
		isOrigin,
	});
	if (!result.ok) return { ok: false, error: result.error as Record<string, unknown> };
	result.state.master.calendarId = targetCalendarId;
	result.state.master.useCalendarColor = !hasOwn(input, "color");
	const body = result.state.body ?? "";
	const bodyBytes = new TextEncoder().encode(body).byteLength;
	if (bodyBytes > CALENDAR_LIMITS.maxEventBytes) return { ok: false, error: { type: "tooLarge", description: "The calendar event exceeds 1 MiB" } };
	const uid = result.event.uid ?? result.state.uid;
	const conflict = await findCalendarUidConflict(ctx.db, ctx.userId, uid, null, { ready: true });
	if (conflict) return { ok: false, error: { type: "alreadyExists", existingId: conflict.id, description: "An event with this uid already exists" } };
	if (result.event.privacy && (await privacyConflict(ctx, uid, result.event.privacy, id))) {
		return { ok: false, error: invalidProperties(["privacy"], "Events with the same uid must share privacy") };
	}
	return {
		ok: true,
		candidate: {
			kind: "create",
			creationId,
			eventId: id,
			input,
			state: result.state,
			event: result.event,
			isOrigin,
			explicitSequence,
			contentChanged: true,
			currentSequence: 0,
			renderedSequence: result.event.sequence ?? 0,
			bodyBytes,
			autoOrganizer,
			targetCalendarId,
			calendarJmapId: calendarId,
		},
	};
}

async function privacyConflict(ctx: JmapAreaContext, uid: string, privacy: string | null | undefined, exceptId: string): Promise<boolean> {
	if (!privacy) return false;
	const rows = await ctx.db.select({ id: calendarEvents.id, privacy: calendarEvents.privacy }).from(calendarEvents).where(and(eq(calendarEvents.userId, ctx.userId), eq(calendarEvents.uid, uid), ne(calendarEvents.id, exceptId)));
	return rows.some((row) => row.privacy && row.privacy !== privacy);
}

async function prepareUpdate(
	ctx: JmapAreaContext,
	id: string,
	rawPatch: unknown,
	bundle: CalendarEventBundle,
	context: { ownAddresses: string[]; ownSet: ReadonlySet<string>; account: AccountInfo; now: Date; calendars: Calendar[] },
): Promise<{ ok: true; candidate: UpdateCandidate } | { ok: false; error: Record<string, unknown> }> {
	if (!isPlainObject(rawPatch)) return { ok: false, error: { type: "invalidPatch", description: "The update must be a patch object" } };
	const currentCalendar = calendarForStored(context.calendars, bundle.row.calendarId);
	const currentCalendarJmapId = calendarJmapIdForStored(ctx.userId, bundle.row.calendarId, context.calendars);
	const existingEvent = calendarEventFromBundle(ctx, bundle, { ownAddresses: context.ownAddresses, accountTimeZone: context.account.timeZone, calendars: context.calendars });
	// One shared origin decision with web, delete and transfer (imported and shared-mailbox own events mail).
	const existingIsOrigin = calendarEventIsOrigin({
		id: bundle.row.id,
		organizer: bundle.row.organizer,
		responseStatus: bundle.row.responseStatus,
		inviteMessageId: bundle.row.inviteMessageId,
		inviteSender: bundle.row.inviteSender,
		attendees: bundle.row.attendees,
	}, context.ownSet);
	// RFC 8620 §5.3 and draft -36 §5.9.1: every path in a PatchObject needs its parent to exist. Adding a
	// recurrence override therefore patches `recurrenceOverrides` or `recurrenceOverrides/<time>`, never a
	// sub-property of an override that is not there yet.
	const patch = cloneJson(rawPatch) as Record<string, unknown>;
	const userPatchTop = [...new Set(Object.keys(patch).map((key) => pointerSegments(key)?.[0]).filter((key): key is string => !!key))];
	let targetCalendar = currentCalendar;
	const calendarIdsKeys = Object.keys(patch).filter((key) => pointerSegments(key)?.[0] === "calendarIds");
	const calendarPatched = calendarIdsKeys.length > 0;
	if (calendarPatched) {
		const paths = calendarIdsKeys.map((key) => ({ key, segments: pointerSegments(key)! }));
		for (let index = 0; index < paths.length; index++) {
			for (let other = index + 1; other < paths.length; other++) {
				const left = paths[index]!.segments;
				const right = paths[other]!.segments;
				const shorter = Math.min(left.length, right.length);
				let overlap = true;
				for (let depth = 0; depth < shorter; depth++) {
					if (left[depth] !== right[depth]) {
						overlap = false;
						break;
					}
				}
				if (overlap) return { ok: false, error: { type: "invalidPatch", description: "calendarIds patch paths overlap" } };
			}
		}
		const resolveCalendarId = (rawId: string): string | null => {
			if (!rawId.startsWith("#")) return rawId;
			return resolveCalendarIdRef(ctx, rawId);
		};
		let calendarMap: Record<string, true> = {};
		const currentIds = existingEvent.calendarIds;
		if (isPlainObject(currentIds)) {
			for (const [rawId, flag] of Object.entries(currentIds)) if (flag === true) calendarMap[rawId] = true;
		}
		for (const { key, segments } of paths) {
			const value = patch[key];
			if (segments.length === 1) {
				if (!isPlainObject(value)) return { ok: false, error: invalidProperties(["calendarIds"], "calendarIds must name exactly one calendar") };
				calendarMap = {};
				for (const [rawId, flag] of Object.entries(value)) {
					if (flag !== true) continue;
					const resolved = resolveCalendarId(rawId);
					if (!resolved) return { ok: false, error: invalidProperties(["calendarIds"], "calendarIds must name one of this account's calendars") };
					calendarMap[resolved] = true;
				}
				continue;
			}
			if (segments.length !== 2) return { ok: false, error: invalidProperties(["calendarIds"], "calendarIds must name exactly one calendar") };
			const resolved = resolveCalendarId(segments[1]!);
			if (!resolved) return { ok: false, error: invalidProperties(["calendarIds"], "calendarIds must name one of this account's calendars") };
			if (value === true) calendarMap[resolved] = true;
			else if (value === null || value === false) delete calendarMap[resolved];
			else return { ok: false, error: invalidProperties(["calendarIds"], "calendarIds must name exactly one calendar") };
		}
		const selected = Object.keys(calendarMap);
		if (selected.length !== 1) return { ok: false, error: invalidProperties(["calendarIds"], "calendarIds must name exactly one calendar") };
		const requested = calendarForJmapId(context.calendars, selected[0]!);
		if (!requested) return { ok: false, error: invalidProperties(["calendarIds"], "calendarIds must name one of this account's calendars") };
		targetCalendar = requested;
		for (const key of calendarIdsKeys) delete patch[key];
		patch["calendarIds"] = { [requested.jmapId]: true };
	}
	const updatedAt = formatUtcDateTime(context.now);
	const first = applyCalendarEventPatch(bundle.input, { ...patch, updated: updatedAt } as JscalendarPatchObject, {
		userId: ctx.userId,
		calendarId: currentCalendarJmapId,
		ownAddresses: context.ownAddresses,
		accountTimeZone: context.account.timeZone,
		now: context.now,
		existing: existingEvent,
		isOrigin: existingIsOrigin,
	});
	if (!first.ok) return { ok: false, error: first.error as Record<string, unknown> };
	first.state.master.calendarId = storedCalendarIdOf(targetCalendar);
	const realChanged = realChangedProperties(existingEvent, first.event, first.changedProperties);
	if (!realChanged.length) return { ok: false, error: { type: "__noop" } };
	if (!existingIsOrigin) {
		const violations = nonOriginViolations(existingEvent, first.event, realChanged, context.ownSet);
		if (violations.length) return { ok: false, error: { type: "forbidden", properties: violations, description: "Received invitations only allow per-user changes and your own participation" } };
	}
	const explicit = explicitSequenceOf(patch);
	const contentChanged = realChanged.some((name) => !NON_SEQUENCE_PROPERTIES[name]);
	const currentSequence = existingEvent.sequence ?? 0;
	const isOrigin = existingIsOrigin;
	if (isOrigin && !contentChanged && realChanged.every((name) => name === "sequence") && (explicit === undefined || explicit <= currentSequence)) {
		return { ok: false, error: { type: "__noop" } };
	}
	if (existingEvent.uid && first.event.privacy && (await privacyConflict(ctx, existingEvent.uid, first.event.privacy, id))) {
		return { ok: false, error: invalidProperties(["privacy"], "Events with the same uid must share privacy") };
	}
	const body = first.state.body ?? "";
	const bodyBytes = new TextEncoder().encode(body).byteLength;
	if (bodyBytes > CALENDAR_LIMITS.maxEventBytes) return { ok: false, error: { type: "tooLarge", description: "The calendar event exceeds 1 MiB" } };
	const oldBytes = bundle.stored?.size ?? (bundle.stored?.body ? new TextEncoder().encode(bundle.stored.body).byteLength : 0);
	return {
		ok: true,
		candidate: {
			kind: "update",
			id,
			eventId: id,
			bundle,
 			existingEvent,
 			patch,
 			userPatchTop,
 			state: first.state,
			event: first.event,
			isOrigin,
			explicitSequence: explicit,
			contentChanged,
			currentSequence,
			renderedSequence: first.event.sequence ?? currentSequence,
			bodyBytes,
			oldBytes,
			beforeSnapshot: snapshotOfBundle(bundle, existingEvent),
			currentCalendarJmapId,
			currentStoredCalendarId: storedCalendarIdOf(currentCalendar),
			targetCalendarId: storedCalendarIdOf(targetCalendar),
			targetCalendarJmapId: targetCalendar.jmapId,
			calendarPatched,
		},
	};
}

function updateCandidateWithSequence(
	ctx: JmapAreaContext,
	candidate: UpdateCandidate,
	sequence: number,
	context: { ownAddresses: string[]; account: AccountInfo; now: Date },
): boolean {
	if (candidate.renderedSequence === sequence) return true;
	const patch: Record<string, unknown> = { ...candidate.patch, updated: formatUtcDateTime(context.now), sequence };
	const result = applyCalendarEventPatch(candidate.bundle.input, patch as JscalendarPatchObject, {
		userId: ctx.userId,
		calendarId: candidate.currentCalendarJmapId,
		ownAddresses: context.ownAddresses,
		accountTimeZone: context.account.timeZone,
		now: context.now,
		existing: candidate.existingEvent,
		isOrigin: candidate.isOrigin,
	});
	if (!result.ok) return false;
	result.state.master.calendarId = candidate.targetCalendarId;
	candidate.patch = patch;
	candidate.state = result.state;
	candidate.event = result.event;
	candidate.renderedSequence = result.event.sequence ?? sequence;
	return true;
}

function createCandidateWithSequence(
	ctx: JmapAreaContext,
	candidate: CreateCandidate,
	sequence: number,
	context: { ownAddresses: string[]; account: AccountInfo; now: Date },
): boolean {
	if (candidate.renderedSequence === sequence) return true;
	const input = { ...candidate.input, sequence };
	const result = createCalendarEventState(input as JscalendarEvent, {
		userId: ctx.userId,
		calendarId: candidate.calendarJmapId,
		ownAddresses: context.ownAddresses,
		accountTimeZone: context.account.timeZone,
		now: context.now,
		id: candidate.eventId,
		isOrigin: candidate.isOrigin,
	});
	if (!result.ok) return false;
	result.state.master.calendarId = candidate.targetCalendarId;
	result.state.master.useCalendarColor = !hasOwn(input, "color");
	candidate.input = input;
	candidate.state = result.state;
	candidate.event = result.event;
	candidate.renderedSequence = result.event.sequence ?? sequence;
	return true;
}

async function statementsForCandidate(ctx: JmapAreaContext, candidate: Candidate, now: Date): Promise<unknown[]> {
	const db = ctx.db;
	const multipleReady = await calendarMultipleReady(ctx.db);
	const writeTable = calendarEventsWriteTable(true, multipleReady);
	const statements: unknown[] = [];
	if (candidate.kind === "destroy") {
		const masterId = candidate.bundle.row.id;
		statements.push(db.delete(calendarEvents).where(and(eq(calendarEvents.userId, ctx.userId), eq(calendarEvents.id, masterId), eq(calendarEvents.eventSequence, candidate.bundle.row.eventSequence ?? 0))));
		statements.push(db.delete(calendarEvents).where(and(eq(calendarEvents.userId, ctx.userId), eq(calendarEvents.davObjectId, masterId), ne(calendarEvents.id, masterId))));
		return statements;
	}
	const state = candidate.state;
	const master = state.master;
	const body = state.body ?? "";
	const bytes = candidate.bodyBytes;
	const targetCalendarId = candidate.targetCalendarId;
	if (candidate.kind === "create") {
		const uid = candidate.event.uid ?? state.uid;
		const insertValues = withCalendarSchemaColumns({
			...rowWriteValues(master, { updatedAt: now, uid }),
			id: candidate.eventId,
			userId: ctx.userId,
			mailboxId: master.mailboxId ?? null,
			recurrenceId: null,
			davObjectId: null,
			...(multipleReady ? { calendarId: targetCalendarId, useCalendarColor: !hasOwn(candidate.input, "color") } : {}),
			createdAt: now,
		}, true, multipleReady);
		statements.push(db.insert(writeTable).values(insertValues as typeof calendarEvents.$inferInsert));
		const davRows = (state.davOverrides ?? []).filter((row) => toDate(row.recurrenceId) !== null);
		if (davRows.length) statements.push(...insertChunked(db, writeTable, davRows.map((row) => davOverrideInsert(row, master, ctx.userId, now, multipleReady, targetCalendarId)), 34));
		const occRows = (state.occurrenceOverrides ?? []).map((row) => ({
			id: row.id,
			eventId: candidate.eventId,
			occurrenceMs: Number(row.occurrenceMs),
			startsAt: toDate(row.startsAt) ?? now,
			endsAt: toDate(row.endsAt) ?? now,
			title: row.title ?? null,
			description: row.description ?? null,
			location: row.location ?? null,
			createdAt: toDate(row.createdAt) ?? now,
			updatedAt: now,
		}));
		if (occRows.length) statements.push(...insertChunked(db, calendarEventOverrides, occRows, 11));
		const respRows = (state.occurrenceResponses ?? []).filter((row) => Number(row.occurrenceMs) > 0).map((row) => ({
			id: row.id,
			eventId: candidate.eventId,
			occurrenceMs: Number(row.occurrenceMs),
			guest: lowerAddress(row.guest),
			status: row.status,
			updatedAt: now,
		}));
		if (respRows.length) statements.push(...insertChunked(db, calendarOccurrenceResponses, respRows, 6));
		const occurrenceHashRows = (state.occurrenceOverrides ?? []).map((row) => ({
			...master,
			id: row.id,
			title: row.title ?? master.title,
			description: row.description ?? master.description,
			location: row.location ?? master.location,
			startsAt: row.startsAt,
			endsAt: row.endsAt,
			repeat: "none",
			rrule: null,
			repeatDays: "[]",
			repeatAnchorDay: null,
			repeatUntil: null,
			excludedOccurrences: "[]",
			reminderMinutes: null,
			recurrenceId: new Date(row.occurrenceMs),
		})) as unknown as Partial<CalendarEventRow>[];
		const hash = await calendarRowsHash(master as Partial<CalendarEventRow>, [...davRows, ...occurrenceHashRows] as Partial<CalendarEventRow>[]);
		statements.push(db.insert(davCalendarObjects).values({
			id: candidate.eventId,
			userId: ctx.userId,
			collectionId: calendarCollectionIdFor(ctx.userId),
			name: `${candidate.eventId}.ics`,
			uid,
			body,
			rowsHash: hash,
			size: bytes,
			createdAt: now,
			updatedAt: now,
		}).onConflictDoUpdate({
			target: davCalendarObjects.id,
			set: { uid, body, rowsHash: hash, size: bytes, updatedAt: now },
		}));
		return statements;
	}
	// update
	const bundle = candidate.bundle;
	const existing = bundle.row;
	const values = rowWriteValues(master, {
		updatedAt: now,
		uid: existing.uid ? existing.uid : undefined,
		lastRemindedStart: patchTouchesAlerts(candidate.patch) ? null : master.lastRemindedStart ?? existing.lastRemindedStart ?? null,
	}) as Record<string, unknown>;
	if (multipleReady) {
		if (candidate.calendarPatched) values.calendarId = targetCalendarId;
		if (Object.keys(candidate.patch).some((key) => key === "color" || key === "/color")) {
			const patchedColor = topPatchValue(candidate.patch, "color");
			values.useCalendarColor = patchedColor === null || patchedColor === undefined;
		}
	}
	statements.push(db.update(calendarEvents).set(values as Partial<typeof calendarEvents.$inferInsert>).where(and(
		eq(calendarEvents.id, existing.id),
		eq(calendarEvents.userId, ctx.userId),
		eq(calendarEvents.eventSequence, existing.eventSequence ?? 0),
	)));
	const recurrenceChanged = state.davOverrides !== bundle.input.davOverrides || state.occurrenceOverrides !== bundle.input.occurrenceOverrides || state.occurrenceResponses !== bundle.input.occurrenceResponses;
	if (multipleReady && candidate.calendarPatched && targetCalendarId !== candidate.currentStoredCalendarId && !recurrenceChanged) {
		statements.push(db.update(calendarEvents).set({ calendarId: targetCalendarId, updatedAt: now }).where(and(
			eq(calendarEvents.userId, ctx.userId),
			eq(calendarEvents.davObjectId, existing.id),
			ne(calendarEvents.id, existing.id),
		)));
	}
	let davRows: JscalendarRow[] = bundle.input.davOverrides ?? [];
	if (recurrenceChanged) {
		davRows = (state.davOverrides ?? []).filter((row) => toDate(row.recurrenceId) !== null);
		statements.push(db.delete(calendarEvents).where(and(eq(calendarEvents.userId, ctx.userId), eq(calendarEvents.davObjectId, existing.id), ne(calendarEvents.id, existing.id))));
		statements.push(db.delete(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, existing.id)));
		statements.push(db.delete(calendarOccurrenceResponses).where(and(eq(calendarOccurrenceResponses.eventId, existing.id), gt(calendarOccurrenceResponses.occurrenceMs, 0))));
		if (davRows.length) statements.push(...insertChunked(db, writeTable, davRows.map((row) => davOverrideInsert(row, master, ctx.userId, now, multipleReady, targetCalendarId)), 34));
		const occRows = (state.occurrenceOverrides ?? []).map((row) => ({
			id: row.id,
			eventId: existing.id,
			occurrenceMs: Number(row.occurrenceMs),
			startsAt: toDate(row.startsAt) ?? now,
			endsAt: toDate(row.endsAt) ?? now,
			title: row.title ?? null,
			description: row.description ?? null,
			location: row.location ?? null,
			createdAt: toDate(row.createdAt) ?? now,
			updatedAt: now,
		}));
		if (occRows.length) statements.push(...insertChunked(db, calendarEventOverrides, occRows, 11));
		const respRows = (state.occurrenceResponses ?? []).filter((row) => Number(row.occurrenceMs) > 0).map((row) => ({
			id: row.id,
			eventId: existing.id,
			occurrenceMs: Number(row.occurrenceMs),
			guest: lowerAddress(row.guest),
			status: row.status,
			updatedAt: now,
		}));
		if (respRows.length) statements.push(...insertChunked(db, calendarOccurrenceResponses, respRows, 6));
	}
	const occurrenceHashRows = (state.occurrenceOverrides ?? []).map((row) => ({
		...master,
		id: row.id,
		title: row.title ?? master.title,
		description: row.description ?? master.description,
		location: row.location ?? master.location,
		startsAt: row.startsAt,
		endsAt: row.endsAt,
		repeat: "none",
		rrule: null,
		repeatDays: "[]",
		repeatAnchorDay: null,
		repeatUntil: null,
		excludedOccurrences: "[]",
		reminderMinutes: null,
		recurrenceId: new Date(row.occurrenceMs),
	})) as unknown as Partial<CalendarEventRow>[];
	const hash = await calendarRowsHash(master as Partial<CalendarEventRow>, [...davRows, ...occurrenceHashRows] as Partial<CalendarEventRow>[]);
	const objectUid = existing.uid || bundle.stored?.uid || calendarEventUid(existing, bundle.stored?.uid ?? null);
	statements.push(db.insert(davCalendarObjects).values({
		id: existing.id,
		userId: ctx.userId,
		collectionId: calendarCollectionIdFor(ctx.userId),
		name: bundle.stored?.name ?? `${existing.id}.ics`,
		uid: objectUid,
		body,
		rowsHash: hash,
		size: bytes,
		createdAt: now,
		updatedAt: now,
	}).onConflictDoUpdate({
		target: davCalendarObjects.id,
		set: { uid: objectUid, body, rowsHash: hash, size: bytes, updatedAt: now },
	}));
	return statements;
}

export async function calendarEventSet(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (!(await calendarSchemaReady(ctx.db))) return { type: "accountNotSupportedByMethod" };
	if (args.ifInState !== undefined && args.ifInState !== null && typeof args.ifInState !== "string") return { type: "invalidArguments", description: "ifInState must be a state string" };
	if (args.sendSchedulingMessages !== undefined && args.sendSchedulingMessages !== null && typeof args.sendSchedulingMessages !== "boolean") {
		return { type: "invalidArguments", description: "sendSchedulingMessages must be a boolean" };
	}
	const sendSchedulingMessages = args.sendSchedulingMessages === true;
	for (const key of ["create", "update"] as const) {
		if (args[key] !== undefined && args[key] !== null && !isPlainObject(args[key])) return { type: "invalidArguments", description: `${key} must be an object` };
	}
	if (args.destroy !== undefined && args.destroy !== null && (!Array.isArray(args.destroy) || args.destroy.some((id) => typeof id !== "string"))) {
		return { type: "invalidArguments", description: "destroy must be an array of ids" };
	}
	const createMap = isPlainObject(args.create) ? args.create : {};
	const updateMap = isPlainObject(args.update) ? args.update : {};
	const destroyIds = [...new Set(Array.isArray(args.destroy) ? args.destroy as string[] : [])];
	const totalObjects = Object.keys(createMap).length + Object.keys(updateMap).length + destroyIds.length;
	if (totalObjects > CALENDAR_LIMITS.maxObjectsInSet) return { type: "requestTooLarge" };

	const stateBefore = await readAreaState(ctx.env, "calendars", ctx.userId);
	if (typeof args.ifInState === "string" && args.ifInState !== stateBefore.state) {
		return { type: "stateMismatch", description: "Calendar changes happened since the state was read" };
	}
	if (!totalObjects) {
		return { accountId: ctx.accountId, oldState: stateBefore.state, newState: stateBefore.state };
	}

	const [account, ownAddresses, calendars] = await Promise.all([loadCalendarAccount(ctx), calendarOwnAddresses(ctx), loadCalendarList(ctx)]);
	const ownSet = new Set(ownAddresses);
	const now = wholeSecondNow();
	const context = { ownAddresses, ownSet, account, now, calendars };
	const existingBundles = new Map<string, CalendarEventBundle>();
	const updateIds = Object.keys(updateMap);
	const destroySet = new Set(destroyIds);
	const idsToLoad = [...new Set([...updateIds, ...destroyIds])];
	if (idsToLoad.length) {
		const rows = await loadCalendarMastersByIds(ctx, idsToLoad);
		const orderedRows = idsToLoad.map((id) => rows.get(id)).filter((row): row is CalendarEventRow => !!row);
		const bundles = await loadCalendarEventBundles(ctx, orderedRows, { ownAddresses, accountTimeZone: account.timeZone, calendars });
		for (const [id, bundle] of bundles) existingBundles.set(id, bundle);
	}

	const notCreated: Record<string, Record<string, unknown>> = {};
	const notUpdated: Record<string, Record<string, unknown>> = {};
	const notDestroyed: Record<string, Record<string, unknown>> = {};
	const updatedInCall = new Set<string>();

	const candidates: Candidate[] = [];
	const usedCreateUids = new Map<string, string>();
	for (const [creationId, raw] of Object.entries(createMap)) {
		const prepared = await prepareCreate(ctx, creationId, raw, context);
		if (!prepared.ok) {
			notCreated[creationId] = prepared.error;
			continue;
		}
		const uid = prepared.candidate.event.uid ?? prepared.candidate.state.uid;
		const sameCall = usedCreateUids.get(uid);
		if (sameCall) {
			notCreated[creationId] = { type: "alreadyExists", existingId: sameCall, description: "An event with this uid already exists" };
			continue;
		}
		usedCreateUids.set(uid, prepared.candidate.eventId);
		candidates.push(prepared.candidate);
	}
	for (const [id, rawPatch] of Object.entries(updateMap)) {
		const bundle = existingBundles.get(id);
		if (!bundle) {
			notUpdated[id] = { type: "notFound", description: "Calendar event not found" };
			continue;
		}
		if (destroySet.has(id)) {
			notUpdated[id] = { type: "willDestroy", description: "The event is also being destroyed in this call" };
			continue;
		}
		const prepared = await prepareUpdate(ctx, id, rawPatch, bundle, context);
		if (!prepared.ok) {
			if (prepared.error.type === "__noop") updatedInCall.add(id);
			else notUpdated[id] = prepared.error;
			continue;
		}
		candidates.push(prepared.candidate);
		updatedInCall.add(id);
	}
	for (const id of destroyIds) {
		const bundle = existingBundles.get(id);
		if (!bundle) {
			notDestroyed[id] = { type: "notFound", description: "Calendar event not found" };
			continue;
		}
		const event = calendarEventFromBundle(ctx, bundle, { ownAddresses, accountTimeZone: account.timeZone, calendars });
		candidates.push({ kind: "destroy", id, eventId: id, bundle, beforeSnapshot: snapshotOfBundle(bundle, event) });
	}

	const dropCandidate = (candidate: Candidate, error: Record<string, unknown>): void => {
		if (candidate.kind === "create") notCreated[candidate.creationId] = error;
		else if (candidate.kind === "update") notUpdated[candidate.id] = error;
		else notDestroyed[candidate.id] = error;
	};
	const isAccepted = (candidate: Candidate): boolean => {
		if (candidate.kind === "create") return !hasOwn(notCreated, candidate.creationId);
		if (candidate.kind === "update") return !hasOwn(notUpdated, candidate.id);
		return !hasOwn(notDestroyed, candidate.id);
	};

	// Quota check before scheduling, so mail is never planned for an object that is refused.
	let active = candidates;
	const [usageRow] = await ctx.db.select({ total: sql<number | null>`sum(${davCalendarObjects.size})` }).from(davCalendarObjects).where(eq(davCalendarObjects.userId, ctx.userId));
	let remainingBytes = Number(usageRow?.total ?? 0);
	for (const candidate of [...active]) {
		if (candidate.kind === "destroy") continue;
		const oldBytes = candidate.kind === "update" ? candidate.oldBytes : 0;
		if (remainingBytes - oldBytes + candidate.bodyBytes > CALENDAR_LIMITS.maxCalendarBytes) {
			dropCandidate(candidate, { type: "overQuota", description: "The calendar storage limit is full" });
			continue;
		}
		remainingBytes += candidate.bodyBytes - oldBytes;
	}
	active = active.filter(isAccepted);

	const planRef: { plan: SchedulingPlan | null } = { plan: null };
	// planScheduling runs for every write: with sendSchedulingMessages false it still computes the
	// sequence rules and returns sequence-only statements, with no outbox rows and no refusals.
	const planActive = async (): Promise<SchedulingPlan | null> => {
		if (!active.length) return null;
		for (;;) {
			const changes: SchedulingChange[] = active.map((candidate) => {
				if (candidate.kind === "create") return { action: "create", eventId: candidate.eventId, before: null, after: snapshotOfState(candidate.state, { ...candidate.event, sequence: candidate.renderedSequence }) };
				if (candidate.kind === "update") return { action: "update", eventId: candidate.eventId, before: candidate.beforeSnapshot, after: snapshotOfState(candidate.state, { ...candidate.event, sequence: candidate.renderedSequence }) };
				return { action: "destroy", eventId: candidate.eventId, before: candidate.beforeSnapshot, after: null };
			});
			const planned = await planScheduling({ env: ctx.env, userId: ctx.userId, changes, sendSchedulingMessages, allowedMailboxIds: ctx.auth.mailboxIds, now, ownAddresses, timeZone: account.timeZone });
			if (planned.ok) {
				planRef.plan = planned;
				return planned;
			}
			const refused = active[planned.changeIndex] ?? active.find((candidate) => candidate.eventId === planned.eventId);
			if (!refused) return null;
			dropCandidate(refused, planned.setError as Record<string, unknown>);
			active = active.filter((candidate) => candidate !== refused);
			if (!active.length) return null;
		}
	};
	const finalizeSequences = (): void => {
		for (const candidate of [...active]) {
			if (candidate.kind === "destroy") continue;
			const planned = planRef.plan?.sequences?.[candidate.eventId];
			const finalSequence = typeof planned === "number"
				? planned
				: computeNextSequence({
					isOrigin: candidate.isOrigin,
					isCreate: candidate.kind === "create",
					contentChanged: candidate.contentChanged,
					explicitSequence: candidate.explicitSequence,
					currentSequence: candidate.currentSequence,
				});
			const ok = candidate.kind === "create"
				? createCandidateWithSequence(ctx, candidate, finalSequence, context)
				: updateCandidateWithSequence(ctx, candidate, finalSequence, context);
			if (!ok) dropCandidate(candidate, invalidProperties(["sequence"], "The event could not be updated with the planned sequence"));
		}
		active = active.filter(isAccepted);
	};
	const planAndFinalize = async (): Promise<void> => {
		planRef.plan = await planActive();
		const before = active.length;
		finalizeSequences();
		if (active.length !== before) {
			planRef.plan = await planActive();
			finalizeSequences();
		}
	};

	await planAndFinalize();

	let committed = false;
	for (let attempt = 0; attempt < 2 && !committed; attempt++) {
		const ops = active.filter(isAccepted);
		if (!ops.length) break;
		const statements: unknown[] = [];
		if (typeof args.ifInState === "string") statements.push(...stateGuardStatements(ctx.db, calendarCollectionIdFor(ctx.userId), stateBefore.epoch, stateBefore.seq));
		for (const candidate of ops) {
			if (candidate.kind === "update" || candidate.kind === "destroy") {
				const row = candidate.bundle.row;
				statements.push(...calendarSequenceGuardStatements(ctx.db, ctx.userId, row.id, row.eventSequence ?? 0));
			}
			statements.push(...await statementsForCandidate(ctx, candidate, now));
		}
		if (planRef.plan) statements.push(...planRef.plan.statements);
		try {
			const lockKey = (ctx.env as { DB?: object }).DB ?? ctx.env;
			if (statements.length) await withCalendarWriteLock(lockKey, () => ctx.db.batch(statements as never));
			committed = true;
		} catch (error) {
			if (!isUniqueConstraintError(error)) throw error;
			const current = await readAreaState(ctx.env, "calendars", ctx.userId);
			if (current.state !== stateBefore.state) return { type: "stateMismatch", description: "Calendar changes happened since the state was read" };
			let removed = false;
			for (const candidate of [...active]) {
				if (candidate.kind === "destroy") continue;
				const uid = candidate.kind === "create" ? candidate.event.uid ?? candidate.state.uid : candidate.existingEvent.uid;
				if (!uid) continue;
				const conflict = await findCalendarUidConflict(ctx.db, ctx.userId, uid, candidate.kind === "update" ? candidate.id : null, { ready: true });
				if (!conflict) continue;
				dropCandidate(candidate, { type: "alreadyExists", existingId: conflict.id, description: "An event with this uid already exists" });
				removed = true;
			}
			if (!removed || attempt === 1) throw error;
			active = active.filter(isAccepted);
			await planAndFinalize();
		}
	}
	let unconfirmed: { recipient: string; reason: string }[] = [];
	if (sendSchedulingMessages && planRef.plan && planRef.plan.planId) {
		try {
			const delivered = await deliverScheduling(ctx.env, planRef.plan.planId, { allowedMailboxIds: ctx.auth.mailboxIds });
			if (delivered.unconfirmed?.length) unconfirmed = delivered.unconfirmed;
		} catch (error) {
			console.error("JMAP calendar scheduling delivery failed", error);
		}
	}
	const stateAfter = await readAreaState(ctx.env, "calendars", ctx.userId);
	const created: Record<string, Record<string, unknown>> = {};
	const updated: Record<string, Record<string, unknown> | null> = {};
	const destroyed: string[] = [];
	for (const candidate of active.filter(isAccepted)) {
		if (candidate.kind === "create") {
			const event = eventFromState(ctx, candidate.state, { ownAddresses, accountTimeZone: account.timeZone, calendars, calendarJmapId: candidate.calendarJmapId });
 			created[candidate.creationId] = {
 				id: candidate.eventId,
 				"@type": "Event",
 				version: "2.0",
 				uid: event.uid,
 				created: event.created,
 				updated: event.updated,
 				sequence: event.sequence,
 				calendarIds: event.calendarIds,
 				isOrigin: event.isOrigin,
 				isDraft: event.isDraft,
 				...(candidate.autoOrganizer && event.organizerCalendarAddress ? { organizerCalendarAddress: event.organizerCalendarAddress } : {}),
 			};
		} else if (candidate.kind === "update") {
			const after = eventFromState(ctx, candidate.state, { ownAddresses, accountTimeZone: account.timeZone, calendars, calendarJmapId: candidate.targetCalendarJmapId }) as Record<string, unknown>;
 			const before = candidate.existingEvent as Record<string, unknown>;
 			const clientTop = new Set(candidate.userPatchTop);
 			const changed: Record<string, unknown> = {};
 			for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
 				if (key === "updated" || key === "sequence" || clientTop.has(key)) continue;
 				if (!Object.hasOwn(after, key)) changed[key] = null;
 				else if (!Object.hasOwn(before, key) || JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed[key] = after[key];
 			}
 			// RFC 8620 §5.3: every property the server set or changed goes back in `updated`.
 			changed.updated = after.updated;
 			if ((after.sequence ?? 0) !== (before.sequence ?? 0)) changed.sequence = after.sequence;
 			updated[candidate.id] = Object.keys(changed).length ? changed : null;
 		} else destroyed.push(candidate.id);
 	}
	for (const id of updatedInCall) {
		if (!hasOwn(updated, id) && !hasOwn(notUpdated, id)) updated[id] = null;
	}
	const response: Record<string, unknown> = { accountId: ctx.accountId, oldState: stateBefore.state, newState: stateAfter.state };
	if (unconfirmed.length && hasCalendarVendorCapability(ctx)) response.unconfirmed = unconfirmed;
	if (Object.keys(created).length) response.created = created;
	if (Object.keys(updated).length) response.updated = updated;
	if (destroyed.length) response.destroyed = destroyed;
	if (Object.keys(notCreated).length) response.notCreated = notCreated;
	if (Object.keys(notUpdated).length) response.notUpdated = notUpdated;
	if (Object.keys(notDestroyed).length) response.notDestroyed = notDestroyed;
	return response;
}
