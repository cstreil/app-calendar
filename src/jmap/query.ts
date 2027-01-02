import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { JmapAreaContext, JmapMethodResult } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { calendarEventColumns, calendarMultipleReady, type CalendarEventRow } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { expandEvent, parseRrule } from "@mailflare/plugin-sdk/host/lib/calendar/rrule";
import { calendarEventOverrides, calendarEvents, davCalendarObjects } from "@mailflare/plugin-sdk/host/db/schema";
import { dateFromZonedFields, normalizeTimeZone, zonedDateFields } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { isPlainObject, lowerAddress, safeJson } from "../system/lib/calendar/jscalendar-util";
import { calendarJmapIdForStored, type Calendar } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { calendarStateToken, isCalendarMaster, loadCalendarList, parseLocalArg, parseTimeZoneArg } from "./events";

type QueryEventRow = CalendarEventRow & { objectUid: string | null };

type QueryOverride = {
	occurrenceMs: number;
	startsAt: Date;
	endsAt: Date;
	title: string | null;
	description: string | null;
	location: string | null;
	participants: string | null;
};

type QueryData = {
	row: QueryEventRow;
	calendarJmapId: string;
	occurrenceOverrides: QueryOverride[];
	davOverrides: QueryOverride[];
};

type Condition = {
	inCalendar?: string;
	after?: number;
	before?: number;
	text?: string;
	title?: string;
	description?: string;
	location?: string;
	owner?: string;
	participant?: string;
	uid?: string;
};

type FilterNode =
	| { kind: "operator"; operator: "AND" | "OR" | "NOT"; conditions: FilterNode[] }
	| { kind: "condition"; condition: Condition };

type Comparator = { property: "id" | "uid" | "start" | "created" | "updated"; isAscending: boolean; collation: string };

const FILTER_KEYS: Record<string, true> = {
	inCalendar: true, after: true, before: true, text: true, title: true, description: true, location: true, owner: true, participant: true, uid: true,
};
const SORT_PROPERTIES = new Set(["id", "uid", "start", "created", "updated"]);
const COLLATIONS = new Set(["i;ascii-casemap", "i;unicode-casemap"]);
const DAY_MS = 86_400_000;
const HORIZON_MS = 400 * 366 * DAY_MS;

function parseFilter(input: unknown, zone: string): { ok: true; filter: FilterNode | null } | { ok: false; error: Record<string, unknown> } {
	if (input === undefined || input === null) return { ok: true, filter: null };
	if (!isPlainObject(input)) return { ok: false, error: { type: "invalidArguments", description: "filter must be an object" } };
	if (Object.hasOwn(input, "operator")) {
		const unknown = Object.keys(input).filter((key) => key !== "operator" && key !== "conditions");
		if (unknown.length) return { ok: false, error: { type: "unsupportedFilter", description: `Unsupported filter key: ${unknown[0]}` } };
		const operator = input.operator;
		if (operator !== "AND" && operator !== "OR" && operator !== "NOT") return { ok: false, error: { type: "invalidArguments", description: "Unknown filter operator" } };
		if (!Array.isArray(input.conditions) || input.conditions.length === 0) return { ok: false, error: { type: "invalidArguments", description: "conditions must be a non-empty array" } };
		const conditions: FilterNode[] = [];
		for (const child of input.conditions) {
			const parsed = parseFilter(child, zone);
			if (!parsed.ok) return parsed;
			if (parsed.filter) conditions.push(parsed.filter);
		}
		return { ok: true, filter: { kind: "operator", operator, conditions } };
	}
	const condition: Condition = {};
	for (const [key, value] of Object.entries(input)) {
		if (!FILTER_KEYS[key]) return { ok: false, error: { type: "unsupportedFilter", description: `Unsupported filter condition: ${key}` } };
		if (typeof value !== "string") return { ok: false, error: { type: "invalidArguments", description: `${key} must be a string` } };
		if (key === "after" || key === "before") {
			const parsed = parseLocalArg(value, zone);
			if (parsed === "invalid" || parsed === null) return { ok: false, error: { type: "invalidArguments", description: `${key} must be a LocalDateTime` } };
			condition[key] = parsed.getTime();
			continue;
		}
		(condition as Record<string, unknown>)[key] = value;
	}
	return { ok: true, filter: { kind: "condition", condition } };
}

function parseSort(input: unknown): { ok: true; comparators: Comparator[] } | { ok: false; error: Record<string, unknown> } {
	if (input === undefined || input === null) return { ok: true, comparators: [{ property: "start", isAscending: true, collation: "i;unicode-casemap" }] };
	if (!Array.isArray(input)) return { ok: false, error: { type: "invalidArguments", description: "sort must be an array of comparators" } };
	const comparators: Comparator[] = [];
	for (const item of input) {
		if (!isPlainObject(item) || typeof item.property !== "string") return { ok: false, error: { type: "invalidArguments", description: "Each comparator needs a property" } };
		if (!SORT_PROPERTIES.has(item.property)) return { ok: false, error: { type: "unsupportedSort", description: `Unsupported sort property: ${item.property}` } };
		const collation = item.collation === undefined || item.collation === null ? "i;unicode-casemap" : item.collation;
		if (typeof collation !== "string" || !COLLATIONS.has(collation)) return { ok: false, error: { type: "unsupportedSort", description: `Unsupported collation: ${String(item.collation)}` } };
		if (item.isAscending !== undefined && typeof item.isAscending !== "boolean") return { ok: false, error: { type: "invalidArguments", description: "isAscending must be a boolean" } };
		comparators.push({ property: item.property as Comparator["property"], isAscending: item.isAscending !== false, collation });
	}
	if (!comparators.length) comparators.push({ property: "start", isAscending: true, collation: "i;unicode-casemap" });
	return { ok: true, comparators };
}

function filterNeedsOverrides(filter: FilterNode | null): boolean {
	if (!filter) return false;
	if (filter.kind === "operator") return filter.conditions.some(filterNeedsOverrides);
	const keys = Object.keys(filter.condition);
	return keys.some((key) => key !== "inCalendar" && key !== "uid");
}

async function loadQueryData(ctx: JmapAreaContext, needsOverrides: boolean, calendars: Calendar[]): Promise<QueryData[]> {
	const multipleReady = await calendarMultipleReady(ctx.db);
	const selected = await ctx.db
		.select({ ...calendarEventColumns(true, multipleReady), objectUid: davCalendarObjects.uid })
		.from(calendarEvents)
		.leftJoin(davCalendarObjects, eq(davCalendarObjects.id, calendarEvents.id))
		.where(and(eq(calendarEvents.userId, ctx.userId), isCalendarMaster));
	const baseRows = selected as unknown as QueryEventRow[];
	const calendarJmapId = (row: QueryEventRow) => calendarJmapIdForStored(ctx.userId, row.calendarId, calendars);
	if (!needsOverrides) return baseRows.map((row) => ({ row, calendarJmapId: calendarJmapId(row), occurrenceOverrides: [], davOverrides: [] }));
	const occurrenceByEvent = new Map<string, QueryOverride[]>();
	const davByMaster = new Map<string, QueryOverride[]>();
	if (baseRows.length) {
		// One unbound statement each: the event id subquery carries the single bound user id.
		const occs = await ctx.db.select().from(calendarEventOverrides).where(sql`${calendarEventOverrides.eventId} in (select id from calendar_events where user_id = ${ctx.userId})`);
		for (const row of occs) {
			const list = occurrenceByEvent.get(row.eventId) ?? [];
			list.push({
				occurrenceMs: Number(row.occurrenceMs),
				startsAt: row.startsAt,
				endsAt: row.endsAt,
				title: row.title ?? null,
				description: row.description ?? null,
				location: row.location ?? null,
				participants: null,
			});
			occurrenceByEvent.set(row.eventId, list);
		}
		const davs = await ctx.db
			.select(calendarEventColumns(true, multipleReady))
			.from(calendarEvents)
			.where(and(eq(calendarEvents.userId, ctx.userId), isNotNull(calendarEvents.davObjectId), ne(calendarEvents.davObjectId, calendarEvents.id)));
		for (const row of davs as unknown as CalendarEventRow[]) {
			if (!row.davObjectId || !row.recurrenceId) continue;
			const list = davByMaster.get(row.davObjectId) ?? [];
			list.push({
				occurrenceMs: row.recurrenceId.getTime(),
				startsAt: row.startsAt,
				endsAt: row.endsAt,
				title: row.title ?? null,
				description: row.description ?? null,
				location: row.location ?? null,
				participants: row.participants ?? null,
			});
			davByMaster.set(row.davObjectId, list);
		}
	}
	return baseRows.map((row) => ({
		row,
		calendarJmapId: calendarJmapId(row),
		occurrenceOverrides: occurrenceByEvent.get(row.id) ?? [],
		davOverrides: davByMaster.get(row.id) ?? [],
	}));
}

function queryTokens(value: string): string[] {
	return value.replace(/\s+/g, " ").trim().toLowerCase().split(" ").filter(Boolean);
}

function tokenMatch(query: string, candidates: string[]): boolean {
	const tokens = queryTokens(query);
	if (!tokens.length) return true;
	const haystack = candidates.join("\n").replace(/\s+/g, " ").toLowerCase();
	return tokens.every((token) => haystack.includes(token));
}

function parseParticipants(value: string | null | undefined): Record<string, unknown>[] {
	if (!value) return [];
	const parsed = safeJson<unknown>(value, null);
	if (!isPlainObject(parsed)) return [];
	return Object.values(parsed).filter(isPlainObject);
}

function participantStrings(entries: Record<string, unknown>[]): string[] {
	const out: string[] = [];
	for (const entry of entries) {
		for (const key of ["name", "email", "calendarAddress"]) {
			if (typeof entry[key] === "string" && entry[key]) out.push(entry[key] as string);
		}
	}
	return out;
}

function legacyAttendees(row: CalendarEventRow): string[] {
	const parsed = safeJson<unknown>(row.attendees, []);
	return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
}

function ownerCandidates(data: QueryData): string[] {
	const { row } = data;
	const entries = parseParticipants(row.participants);
	const owners = entries.filter((entry) => entry.isOwner === true);
	const out = participantStrings(owners);
	if (row.organizer) out.push(row.organizer);
	if (row.inviteSender) out.push(row.inviteSender);
	if (!out.length && (row.inviteMessageId || row.responseStatus)) {
		const guests = legacyAttendees(row);
		if (guests[0]) out.push(guests[0]);
	}
	return out;
}

function participantCandidates(data: QueryData): string[] {
	const { row } = data;
	const out = participantStrings(parseParticipants(row.participants));
	out.push(...legacyAttendees(row));
	if (row.organizer) out.push(row.organizer);
	if (row.inviteSender) out.push(row.inviteSender);
	for (const override of [...data.davOverrides, ...data.occurrenceOverrides]) {
		if (override.participants) out.push(...participantStrings(parseParticipants(override.participants)));
	}
	return out;
}

function eventTextCandidates(data: QueryData): string[] {
	const out: string[] = [
		data.row.title ?? "",
		data.row.description ?? "",
		data.row.location ?? "",
		...participantCandidates(data),
		...ownerCandidates(data),
	];
	for (const override of [...data.occurrenceOverrides, ...data.davOverrides]) {
		if (override.title) out.push(override.title);
		if (override.description) out.push(override.description);
		if (override.location) out.push(override.location);
	}
	return out;
}

function computedUid(data: QueryData): string {
	return data.row.uid || data.row.objectUid || `${data.row.id}@mailflare`;
}

function excludedOccurrencesFor(data: QueryData): string {
	const excluded = new Set<number>();
	const parsed = safeJson<unknown>(data.row.excludedOccurrences, []);
	if (Array.isArray(parsed)) for (const value of parsed) if (typeof value === "number" && Number.isFinite(value)) excluded.add(value);
	for (const override of data.occurrenceOverrides) excluded.add(override.occurrenceMs);
	for (const override of data.davOverrides) excluded.add(override.occurrenceMs);
	return JSON.stringify([...excluded].sort((a, b) => a - b));
}

function recurringRow(data: QueryData) {
	return { ...data.row, excludedOccurrences: excludedOccurrencesFor(data) };
}

function customRuleUnsupported(row: CalendarEventRow): boolean {
	if (row.repeat !== "custom" || !row.rrule) return false;
	return !parseRrule(row.rrule, normalizeTimeZone(row.timeZone));
}

type Match = boolean | "cannot";

/** Whole calendar days an all-day series lasts, from the master's local dates in its own zone. */
function allDayDays(row: QueryData["row"]): number {
	const zone = normalizeTimeZone(row.timeZone);
	const start = zonedDateFields(row.startsAt, zone);
	const end = zonedDateFields(row.endsAt, zone);
	const startDay = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
	const endDay = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
	return Math.max(1, Math.round((endDay - startDay) / DAY_MS));
}

/** Local midnight N calendar days after an all-day occurrence start (keeps wall dates across DST). */
function allDayEnd(start: Date, days: number, zone: string): Date {
	const fields = zonedDateFields(start, zone);
	return dateFromZonedFields(new Date(Date.UTC(fields.getUTCFullYear(), fields.getUTCMonth(), fields.getUTCDate() + days)), zone);
}

function eventEndsAfter(data: QueryData, instant: number): Match {
	for (const override of [...data.occurrenceOverrides, ...data.davOverrides]) {
		if (override.endsAt.getTime() > instant) return true;
	}
	const row = data.row;
	if (customRuleUnsupported(row)) return "cannot";
	const duration = Math.max(0, row.endsAt.getTime() - row.startsAt.getTime());
	if (row.allDay) {
		const zone = normalizeTimeZone(row.timeZone);
		const days = allDayDays(row);
		// A day is 23/25 hours across DST, so look a couple of days back and test each start's calendar end.
		const from = new Date(instant - days * DAY_MS - 2 * DAY_MS + 1);
		const { starts, exhausted } = expandEvent(recurringRow(data), from, new Date(instant + 1), 8);
		for (const start of starts) {
			if (allDayEnd(start, days, zone).getTime() > instant) return true;
		}
		if (exhausted) return "cannot";
		return false;
	}
	const from = new Date(instant - duration + 1);
	const { starts, exhausted } = expandEvent(recurringRow(data), from, new Date(from.getTime() + HORIZON_MS), 1);
	if (starts.length && starts[0].getTime() + duration > instant) return true;
	if (exhausted) return "cannot";
	return false;
}

function eventStartsBefore(data: QueryData, instant: number): Match {
	for (const override of [...data.occurrenceOverrides, ...data.davOverrides]) {
		if (override.startsAt.getTime() < instant) return true;
	}
	const row = data.row;
	if (customRuleUnsupported(row)) return "cannot";
	const to = new Date(instant);
	if (to.getTime() <= Date.UTC(1900, 0, 1)) return false;
	const { starts, exhausted } = expandEvent(recurringRow(data), new Date(Date.UTC(1900, 0, 1)), to, 1);
	if (starts.length) return true;
	if (exhausted) return "cannot";
	return false;
}

function conditionMatches(condition: Condition, data: QueryData, userId: string): Match {
	const row = data.row;
	if (condition.inCalendar !== undefined && condition.inCalendar !== data.calendarJmapId) return false;
	if (condition.uid !== undefined && computedUid(data) !== condition.uid) return false;
	if (condition.after !== undefined) {
		const result = eventEndsAfter(data, condition.after);
		if (result !== true) return result;
	}
	if (condition.before !== undefined) {
		const result = eventStartsBefore(data, condition.before);
		if (result !== true) return result;
	}
	if (condition.text !== undefined && !tokenMatch(condition.text, eventTextCandidates(data))) return false;
	if (condition.title !== undefined) {
		const candidates = [row.title ?? "", ...data.occurrenceOverrides.map((o) => o.title ?? ""), ...data.davOverrides.map((o) => o.title ?? "")];
		if (!tokenMatch(condition.title, candidates)) return false;
	}
	if (condition.description !== undefined) {
		const candidates = [row.description ?? "", ...data.occurrenceOverrides.map((o) => o.description ?? ""), ...data.davOverrides.map((o) => o.description ?? "")];
		if (!tokenMatch(condition.description, candidates)) return false;
	}
	if (condition.location !== undefined) {
		const candidates = [row.location ?? "", ...data.occurrenceOverrides.map((o) => o.location ?? ""), ...data.davOverrides.map((o) => o.location ?? "")];
		if (!tokenMatch(condition.location, candidates)) return false;
	}
	if (condition.owner !== undefined && !tokenMatch(condition.owner, ownerCandidates(data))) return false;
	if (condition.participant !== undefined && !tokenMatch(condition.participant, participantCandidates(data))) return false;
	return true;
}

function filterMatches(filter: FilterNode | null, data: QueryData, userId: string): Match {
	if (!filter) return true;
	if (filter.kind === "operator") {
		if (filter.operator === "AND") {
			let pending = false;
			for (const child of filter.conditions) {
				const result = filterMatches(child, data, userId);
				if (result === false) return false;
				if (result === "cannot") pending = true;
			}
			return pending ? "cannot" : true;
		}
		if (filter.operator === "OR") {
			let pending = false;
			for (const child of filter.conditions) {
				const result = filterMatches(child, data, userId);
				if (result === true) return true;
				if (result === "cannot") pending = true;
			}
			return pending ? "cannot" : false;
		}
		// RFC 8620 §5.1: NOT matches when none of its conditions match.
		let pending = false;
		for (const child of filter.conditions) {
			const result = filterMatches(child, data, userId);
			if (result === true) return false;
			if (result === "cannot") pending = true;
		}
		return pending ? "cannot" : true;
	}
	return conditionMatches(filter.condition, data, userId);
}

function compareText(left: string, right: string, collation: string): number {
	const a = collation === "i;ascii-casemap" ? left.replace(/[A-Z]/g, (char) => char.toLowerCase()) : left.toLowerCase();
	const b = collation === "i;ascii-casemap" ? right.replace(/[A-Z]/g, (char) => char.toLowerCase()) : right.toLowerCase();
	return a < b ? -1 : a > b ? 1 : 0;
}

export async function calendarEventQuery(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	const zone = parseTimeZoneArg(args.timeZone);
	if (zone === "invalid") return { type: "invalidArguments", description: "timeZone must be a valid IANA time zone" };
	const parsedFilter = parseFilter(args.filter, zone);
	if (!parsedFilter.ok) return parsedFilter.error;
	const parsedSort = parseSort(args.sort);
	if (!parsedSort.ok) return parsedSort.error;
	if (args.expandRecurrences !== undefined && args.expandRecurrences !== null) {
		if (typeof args.expandRecurrences !== "boolean") return { type: "invalidArguments", description: "expandRecurrences must be a boolean" };
		if (args.expandRecurrences === true) return { type: "invalidArguments", description: "expandRecurrences is not supported" };
	}
	let limit: number | null = null;
	if (args.limit !== undefined && args.limit !== null) {
		if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 0) return { type: "invalidArguments", description: "limit must be a non-negative integer" };
		limit = args.limit;
	}
	let position = 0;
	if (args.position !== undefined && args.position !== null) {
		if (typeof args.position !== "number" || !Number.isInteger(args.position)) return { type: "invalidArguments", description: "position must be an integer" };
		position = args.position;
	}
	const anchor = args.anchor;
	if (anchor !== undefined && anchor !== null && typeof anchor !== "string") return { type: "invalidArguments", description: "anchor must be an id" };
	let anchorOffset = 0;
	if (args.anchorOffset !== undefined && args.anchorOffset !== null) {
		if (typeof args.anchorOffset !== "number" || !Number.isInteger(args.anchorOffset)) return { type: "invalidArguments", description: "anchorOffset must be an integer" };
		anchorOffset = args.anchorOffset;
	}
	if (args.calculateTotal !== undefined && args.calculateTotal !== null && typeof args.calculateTotal !== "boolean") {
		return { type: "invalidArguments", description: "calculateTotal must be a boolean" };
	}
	const calculateTotal = args.calculateTotal === true;

	const [state, calendars] = await Promise.all([calendarStateToken(ctx), loadCalendarList(ctx)]);
	const data = await loadQueryData(ctx, filterNeedsOverrides(parsedFilter.filter), calendars);
	const matched: QueryData[] = [];
	for (const item of data) {
		const result = filterMatches(parsedFilter.filter, item, ctx.userId);
		if (result === "cannot") return { type: "cannotCalculateOccurrences", description: "The recurrence rule could not be expanded within the budget" };
		if (result) matched.push(item);
	}
	const comparators = parsedSort.comparators;
	matched.sort((left, right) => {
		for (const comparator of comparators) {
			let comparison: number;
			if (comparator.property === "id") comparison = compareText(left.row.id, right.row.id, comparator.collation);
			else if (comparator.property === "uid") comparison = compareText(computedUid(left), computedUid(right), comparator.collation);
			else if (comparator.property === "start") comparison = left.row.startsAt.getTime() - right.row.startsAt.getTime();
			else if (comparator.property === "created") comparison = left.row.createdAt.getTime() - right.row.createdAt.getTime();
			else comparison = left.row.updatedAt.getTime() - right.row.updatedAt.getTime();
			if (comparison !== 0) return comparator.isAscending ? comparison : -comparison;
		}
		return left.row.id < right.row.id ? -1 : left.row.id > right.row.id ? 1 : 0;
	});
	const total = matched.length;
	if (typeof anchor === "string") {
		const index = matched.findIndex((item) => item.row.id === anchor);
		if (index < 0) return { type: "anchorNotFound", description: "Anchor not found" };
		position = Math.max(index + anchorOffset, 0);
	} else if (position < 0) {
		position = Math.max(total + position, 0);
	}
	const page = (limit === null ? matched.slice(position) : matched.slice(position, position + limit)).map((item) => item.row.id);
	const response: Record<string, unknown> = {
		accountId: ctx.accountId,
		queryState: state,
		canCalculateChanges: false,
		position: position > total ? total : position,
		ids: page,
	};
	if (calculateTotal) response.total = total;
	return response;
}

export async function calendarEventQueryChanges(): Promise<JmapMethodResult> {
	return { type: "cannotCalculateChanges" };
}
