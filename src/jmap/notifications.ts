import { and, desc, eq, inArray } from "drizzle-orm";
import { calendarEventNotifications } from "@mailflare/plugin-sdk/host/db/schema";
import { readAreaState } from "@mailflare/plugin-sdk/host/lib/jmap/changes";
import type { JmapAreaContext, JmapMethodResult } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { formatUtcDateTime, isPlainObject, parseUtcDateTime, safeJson } from "../system/lib/calendar/jscalendar-util";
import { CALENDAR_LIMITS, calendarObjectChanges, calendarStateToken, parseMaxChanges } from "./events";

type NotificationRow = typeof calendarEventNotifications.$inferSelect;

const NOTIFICATION_PROPERTIES: Record<string, true> = {
	id: true, created: true, changedBy: true, comment: true, type: true, calendarEventId: true, isDraft: true, event: true, eventPatch: true,
};

const NOTIFICATION_TYPES = new Set(["created", "updated", "destroyed"]);

export function notificationFromRow(row: NotificationRow): Record<string, unknown> {
	const changedBy = row.changedByName || row.changedByEmail || row.changedByCalendarAddress
		? {
			...(row.changedByName ? { name: row.changedByName } : {}),
			...(row.changedByEmail ? { email: row.changedByEmail } : {}),
			...(row.changedByCalendarAddress ? { calendarAddress: row.changedByCalendarAddress } : {}),
		}
		: null;
	const eventText = row.type === "destroyed" ? row.eventBefore ?? row.eventAfter : row.eventAfter ?? row.eventBefore;
	const event = eventText ? safeJson<unknown>(eventText, null) : null;
	const patch = row.eventPatch ? safeJson<unknown>(row.eventPatch, null) : null;
	return {
		id: row.id,
		created: formatUtcDateTime(row.createdAt),
		changedBy,
		comment: row.comment ?? null,
		type: row.type,
		calendarEventId: row.calendarEventId,
		isDraft: Boolean(row.isDraft),
		event,
		eventPatch: patch,
	};
}

function pickNotification(object: Record<string, unknown>, properties: unknown): Record<string, unknown> | string {
	if (properties === undefined || properties === null) return object;
	if (!Array.isArray(properties) || properties.some((name) => typeof name !== "string")) return "properties must be an array of property names or null";
	for (const name of properties as string[]) if (!NOTIFICATION_PROPERTIES[name]) return `Unknown CalendarEventNotification property ${name}`;
	const out: Record<string, unknown> = { id: object.id };
	for (const name of properties as string[]) if (Object.hasOwn(object, name)) out[name] = object[name];
	return out;
}

export async function calendarEventNotificationGet(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (!(await calendarSchemaReady(ctx.db))) return { type: "accountNotSupportedByMethod" };
	const ids = args.ids;
	if (ids !== undefined && ids !== null && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))) {
		return { type: "invalidArguments", description: "ids must be an array of ids or null" };
	}
	const properties = args.properties;
	if (properties !== undefined && properties !== null) {
		if (!Array.isArray(properties) || properties.some((name) => typeof name !== "string")) return { type: "invalidArguments", description: "properties must be an array of property names or null" };
		for (const name of properties as string[]) if (!NOTIFICATION_PROPERTIES[name]) return { type: "invalidArguments", description: `Unknown CalendarEventNotification property ${name}` };
	}
	const requested = ids === undefined || ids === null ? null : [...new Set(ids as string[])];
	if (requested && requested.length > CALENDAR_LIMITS.maxObjectsInGet) return { type: "requestTooLarge" };
	const state = await calendarStateToken(ctx);
	let rows: NotificationRow[] = [];
	const notFound: string[] = [];
	if (requested === null) {
		rows = await ctx.db
			.select()
			.from(calendarEventNotifications)
			.where(eq(calendarEventNotifications.userId, ctx.userId))
			.orderBy(desc(calendarEventNotifications.createdAt), desc(calendarEventNotifications.id))
			.limit(CALENDAR_LIMITS.maxObjectsInGet + 1);
		if (rows.length > CALENDAR_LIMITS.maxObjectsInGet) return { type: "requestTooLarge", description: "CalendarEventNotification/get needs an explicit list of ids" };
	} else {
		const byId = new Map<string, NotificationRow>();
		for (let offset = 0; offset < requested.length; offset += 80) {
			const chunk = requested.slice(offset, offset + 80);
			const found = await ctx.db
				.select()
				.from(calendarEventNotifications)
				.where(and(eq(calendarEventNotifications.userId, ctx.userId), inArray(calendarEventNotifications.id, chunk)));
			for (const row of found) byId.set(row.id, row);
		}
		for (const id of requested) {
			const row = byId.get(id);
			if (row) rows.push(row);
			else notFound.push(id);
		}
	}
	const list: Record<string, unknown>[] = [];
	for (const row of rows) {
		const picked = pickNotification(notificationFromRow(row), properties);
		if (typeof picked === "string") return { type: "invalidArguments", description: picked };
		list.push(picked);
	}
	return { accountId: ctx.accountId, state, list, notFound };
}

export async function calendarEventNotificationChanges(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (typeof args.sinceState !== "string") return { type: "invalidArguments", description: "sinceState must be a string" };
	const maxChanges = parseMaxChanges(args.maxChanges);
	if (maxChanges === "invalid") return { type: "invalidArguments", description: "maxChanges must be a positive integer" };
	const result = await calendarObjectChanges(ctx, args.sinceState, maxChanges, "notifications");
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

export async function calendarEventNotificationSet(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (!(await calendarSchemaReady(ctx.db))) return { type: "accountNotSupportedByMethod" };
	if (args.ifInState !== undefined && args.ifInState !== null && typeof args.ifInState !== "string") return { type: "invalidArguments", description: "ifInState must be a state string" };
	for (const key of ["create", "update"] as const) {
		if (args[key] !== undefined && args[key] !== null && !isPlainObject(args[key])) return { type: "invalidArguments", description: `${key} must be an object` };
	}
	if (args.destroy !== undefined && args.destroy !== null && (!Array.isArray(args.destroy) || args.destroy.some((id) => typeof id !== "string"))) {
		return { type: "invalidArguments", description: "destroy must be an array of ids" };
	}
	const createMap = isPlainObject(args.create) ? args.create : {};
	const updateMap = isPlainObject(args.update) ? args.update : {};
	const destroyIds = [...new Set(Array.isArray(args.destroy) ? args.destroy as string[] : [])];
	const total = Object.keys(createMap).length + Object.keys(updateMap).length + destroyIds.length;
	if (total > CALENDAR_LIMITS.maxObjectsInSet) return { type: "requestTooLarge" };
	const stateBefore = await readAreaState(ctx.env, "calendars", ctx.userId);
	if (typeof args.ifInState === "string" && args.ifInState !== stateBefore.state) {
		return { type: "stateMismatch", description: "Calendar changes happened since the state was read" };
	}
	const notCreated: Record<string, Record<string, unknown>> = {};
	const notUpdated: Record<string, Record<string, unknown>> = {};
	const notDestroyed: Record<string, Record<string, unknown>> = {};
	for (const creationId of Object.keys(createMap)) {
		notCreated[creationId] = { type: "forbidden", description: "Calendar event notifications are created by the server" };
	}
	for (const id of Object.keys(updateMap)) {
		notUpdated[id] = { type: "forbidden", description: "Calendar event notifications can only be destroyed" };
	}
	const existing = new Set<string>();
	for (let offset = 0; offset < destroyIds.length; offset += 80) {
		const chunk = destroyIds.slice(offset, offset + 80);
		const rows = await ctx.db
			.select({ id: calendarEventNotifications.id })
			.from(calendarEventNotifications)
			.where(and(eq(calendarEventNotifications.userId, ctx.userId), inArray(calendarEventNotifications.id, chunk)));
		for (const row of rows) existing.add(row.id);
	}
	const destroyed: string[] = [];
	const toDelete: string[] = [];
	for (const id of destroyIds) {
		if (existing.has(id)) {
			destroyed.push(id);
			toDelete.push(id);
		} else {
			notDestroyed[id] = { type: "notFound", description: "Calendar event notification not found" };
		}
	}
	if (toDelete.length) {
		for (let offset = 0; offset < toDelete.length; offset += 80) {
			const chunk = toDelete.slice(offset, offset + 80);
			await ctx.db.delete(calendarEventNotifications).where(and(eq(calendarEventNotifications.userId, ctx.userId), inArray(calendarEventNotifications.id, chunk)));
		}
	}
	const stateAfter = await readAreaState(ctx.env, "calendars", ctx.userId);
	const response: Record<string, unknown> = { accountId: ctx.accountId, oldState: stateBefore.state, newState: stateAfter.state };
	if (destroyed.length) response.destroyed = destroyed;
	if (Object.keys(notCreated).length) response.notCreated = notCreated;
	if (Object.keys(notUpdated).length) response.notUpdated = notUpdated;
	if (Object.keys(notDestroyed).length) response.notDestroyed = notDestroyed;
	return response;
}

type NotificationFilterNode =
	| { kind: "operator"; operator: "AND" | "OR" | "NOT"; conditions: NotificationFilterNode[] }
	| { kind: "condition"; condition: NotificationCondition };

type NotificationCondition = {
	after?: number;
	before?: number;
	type?: string;
	calendarEventIds?: string[];
};

const NOTIFICATION_FILTER_KEYS: Record<string, true> = { after: true, before: true, type: true, calendarEventIds: true };

function parseNotificationDate(value: unknown, key: string): number | string {
	const parsed = parseUtcDateTime(value);
	if (!parsed) return `${key} must be a UTCDateTime string`;
	return parsed.getTime();
}

function parseNotificationFilter(input: unknown): { ok: true; filter: NotificationFilterNode | null } | { ok: false; error: Record<string, unknown> } {
	if (input === undefined || input === null) return { ok: true, filter: null };
	if (!isPlainObject(input)) return { ok: false, error: { type: "invalidArguments", description: "filter must be an object" } };
	if (Object.hasOwn(input, "operator")) {
		const unknown = Object.keys(input).filter((key) => key !== "operator" && key !== "conditions");
		if (unknown.length) return { ok: false, error: { type: "unsupportedFilter", description: `Unsupported filter key: ${unknown[0]}` } };
		const operator = input.operator;
		if (operator !== "AND" && operator !== "OR" && operator !== "NOT") return { ok: false, error: { type: "invalidArguments", description: "Unknown filter operator" } };
		if (!Array.isArray(input.conditions) || input.conditions.length === 0) return { ok: false, error: { type: "invalidArguments", description: "conditions must be a non-empty array" } };
		const conditions: NotificationFilterNode[] = [];
		for (const child of input.conditions) {
			const parsed = parseNotificationFilter(child);
			if (!parsed.ok) return parsed;
			if (parsed.filter) conditions.push(parsed.filter);
		}
		return { ok: true, filter: { kind: "operator", operator, conditions } };
	}
	const condition: NotificationCondition = {};
	for (const [key, value] of Object.entries(input)) {
		if (!NOTIFICATION_FILTER_KEYS[key]) return { ok: false, error: { type: "unsupportedFilter", description: `Unsupported filter condition: ${key}` } };
		if (key === "after" || key === "before") {
			const parsed = parseNotificationDate(value, key);
			if (typeof parsed === "string") return { ok: false, error: { type: "invalidArguments", description: parsed } };
			condition[key] = parsed;
		} else if (key === "type") {
			if (typeof value !== "string") return { ok: false, error: { type: "invalidArguments", description: "type must be a string" } };
			if (!NOTIFICATION_TYPES.has(value)) return { ok: false, error: { type: "unsupportedFilter", description: `Unsupported notification type: ${value}` } };
			condition.type = value;
		} else if (key === "calendarEventIds") {
			if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) return { ok: false, error: { type: "invalidArguments", description: "calendarEventIds must be an array of ids" } };
			condition.calendarEventIds = value as string[];
		}
	}
	return { ok: true, filter: { kind: "condition", condition } };
}

function notificationMatches(filter: NotificationFilterNode | null, row: NotificationRow, createdMs: number): boolean {
	if (!filter) return true;
	if (filter.kind === "operator") {
		if (filter.operator === "AND") return filter.conditions.every((child) => notificationMatches(child, row, createdMs));
		if (filter.operator === "OR") return filter.conditions.some((child) => notificationMatches(child, row, createdMs));
		return !filter.conditions.some((child) => notificationMatches(child, row, createdMs));
	}
	const condition = filter.condition;
	if (condition.after !== undefined && createdMs < condition.after) return false;
	if (condition.before !== undefined && createdMs >= condition.before) return false;
	if (condition.type !== undefined && row.type !== condition.type) return false;
	if (condition.calendarEventIds !== undefined && !condition.calendarEventIds.includes(row.calendarEventId)) return false;
	return true;
}

export async function calendarEventNotificationQuery(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (!(await calendarSchemaReady(ctx.db))) return { type: "accountNotSupportedByMethod" };
	const parsedFilter = parseNotificationFilter(args.filter);
	if (!parsedFilter.ok) return parsedFilter.error;
	let comparators: Array<{ property: "created"; isAscending: boolean }> = [{ property: "created", isAscending: false }];
	if (args.sort !== undefined && args.sort !== null) {
		if (!Array.isArray(args.sort)) return { type: "invalidArguments", description: "sort must be an array of comparators" };
		const parsedComparators: Array<{ property: "created"; isAscending: boolean }> = [];
		for (const item of args.sort) {
			if (!isPlainObject(item) || typeof item.property !== "string") return { type: "invalidArguments", description: "Each comparator needs a property" };
			if (item.property !== "created") return { type: "unsupportedSort", description: `Unsupported sort property: ${item.property}` };
			if (item.isAscending !== undefined && typeof item.isAscending !== "boolean") return { type: "invalidArguments", description: "isAscending must be a boolean" };
			parsedComparators.push({ property: "created", isAscending: item.isAscending !== false });
		}
		if (parsedComparators.length) comparators = parsedComparators;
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
	const [state, rows] = await Promise.all([
		calendarStateToken(ctx),
		ctx.db.select().from(calendarEventNotifications).where(eq(calendarEventNotifications.userId, ctx.userId)),
	]);
	const matched = rows
		.map((row) => ({ row, createdMs: row.createdAt.getTime() }))
		.filter(({ row, createdMs }) => notificationMatches(parsedFilter.filter, row, createdMs));
	matched.sort((left, right) => {
		for (const comparator of comparators) {
			const diff = left.createdMs - right.createdMs;
			if (diff !== 0) return comparator.isAscending ? diff : -diff;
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

export async function calendarEventNotificationQueryChanges(): Promise<JmapMethodResult> {
	return { type: "cannotCalculateChanges" };
}
