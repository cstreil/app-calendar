import { and, eq, isNull, ne } from "drizzle-orm";
import { davCollections, calendarEvents, users } from "@mailflare/plugin-sdk/host/db/schema";
import { isUniqueConstraintError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { areaChangesSince, readAreaState } from "@mailflare/plugin-sdk/host/lib/jmap/changes";
import type { JmapAreaContext, JmapMethodResult } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { planCalendarTimeZoneChange } from "@mailflare/plugin-sdk/host/lib/calendar/timezone-change";
import { isValidTimeZone, normalizeTimeZone } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { pointerSegments } from "../system/lib/calendar/jscalendar-validate";
import { isPlainObject } from "../system/lib/calendar/jscalendar-util";
import {
	CALENDAR_LIMITS,
	calendarCollectionIdFor,
	calendarIdFor,
	calendarStateToken,
	loadCalendarAccount,
	parseMaxChanges,
	stateGuardStatements,
	wholeSecondNow,
	withCalendarWriteLock,
} from "./events";

const DEFAULT_CALENDAR_NAME = "Mailflare";
const DEFAULT_COLOR = "#2563eb";
const WHITE = "#ffffff";

/** Common CSS color names (plus Mailflare's legacy event color names) mapped to `#rrggbb`. */
const CSS_COLORS: Record<string, string> = {
	black: "#000000", white: WHITE, red: "#ff0000", green: "#008000", blue: "#0000ff", yellow: "#ffff00",
	orange: "#ffa500", purple: "#800080", violet: "#7c3aed", rose: "#db2777", emerald: "#16a34a",
	gray: "#808080", grey: "#808080", silver: "#c0c0c0", maroon: "#800000", olive: "#808000",
	lime: "#00ff00", aqua: "#00ffff", cyan: "#00ffff", teal: "#008080", navy: "#000080",
	fuchsia: "#ff00ff", magenta: "#ff00ff", pink: "#ffc0cb", brown: "#a52a2a", gold: "#ffd700",
	indigo: "#4b0082", coral: "#ff7f50", crimson: "#dc143c", turquoise: "#40e0d0", salmon: "#fa8072",
	amber: "#d97706", slate: "#64748b", sky: "#0ea5e9",
};

const CALENDAR_PROPERTIES: Record<string, true> = {
	id: true, name: true, description: true, color: true, sortOrder: true, isSubscribed: true, isVisible: true, isDefault: true,
	includeInAvailability: true, defaultAlertsWithTime: true, defaultAlertsWithoutTime: true, timeZone: true, shareWith: true, myRights: true,
};

const RIGHTS = {
	mayReadFreeBusy: true, mayReadItems: true, mayWriteAll: true, mayWriteOwn: true, mayUpdatePrivate: true, mayRSVP: true, mayShare: false, mayDelete: false,
} as const;

type CalendarRow = { displayName: string | null; description: string | null; color: string | null; sortOrder: number | null };

/** Normalises a CSS name, #rgb, #rrggbb or #rrggbbaa to the stored `#rrggbbaa`; null when invalid. */
function storedColor(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const raw = value.trim().toLowerCase();
	if (/^#[0-9a-f]{3}$/.test(raw)) return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}ff`;
	if (/^#[0-9a-f]{6}$/.test(raw)) return `${raw}ff`;
	if (/^#[0-9a-f]{8}$/.test(raw)) return raw;
	if (/^[a-z]{3,32}$/.test(raw)) {
		const hex = CSS_COLORS[raw];
		return hex ? `${hex}ff` : null;
	}
	return null;
}

/** The JMAP Calendar.color value: `#rrggbb` for stored hex, else a CSS name, else the default. */
function exposedColor(stored: string | null): string {
	if (!stored) return DEFAULT_COLOR;
	const raw = stored.trim().toLowerCase();
	const hex = /^#([0-9a-f]{6})[0-9a-f]{2}$/.exec(raw);
	if (hex) return `#${hex[1]}`;
	if (/^#[0-9a-f]{6}$/.test(raw)) return raw;
	if (/^[a-z]{3,32}$/.test(raw)) return raw;
	return DEFAULT_COLOR;
}

async function loadCalendarRow(ctx: JmapAreaContext): Promise<CalendarRow | undefined> {
	const [row] = await ctx.db
		.select({ displayName: davCollections.displayName, description: davCollections.description, color: davCollections.color, sortOrder: davCollections.sortOrder })
		.from(davCollections)
		.where(eq(davCollections.id, calendarCollectionIdFor(ctx.userId)))
		.limit(1);
	return row;
}

function calendarObject(ctx: JmapAreaContext, row: CalendarRow | undefined, timeZone: string): Record<string, unknown> {
	return {
		id: calendarIdFor(ctx.userId),
		name: row?.displayName || DEFAULT_CALENDAR_NAME,
		description: row?.description ?? null,
		color: exposedColor(row?.color ?? null),
		sortOrder: row?.sortOrder ?? 0,
		isSubscribed: true,
		isVisible: true,
		isDefault: true,
		includeInAvailability: "all",
		defaultAlertsWithTime: null,
		defaultAlertsWithoutTime: null,
		timeZone,
		shareWith: null,
		myRights: { ...RIGHTS },
	};
}

export async function calendarGet(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (!(await calendarSchemaReady(ctx.db))) return { type: "accountNotSupportedByMethod" };
	const ids = args.ids;
	if (ids !== undefined && ids !== null && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))) {
		return { type: "invalidArguments", description: "ids must be an array of ids or null" };
	}
	const properties = args.properties;
	if (properties !== undefined && properties !== null && (!Array.isArray(properties) || properties.some((name) => typeof name !== "string"))) {
		return { type: "invalidArguments", description: "properties must be an array of property names or null" };
	}
	for (const name of (properties ?? []) as string[]) {
		if (!CALENDAR_PROPERTIES[name]) return { type: "invalidArguments", description: `Unknown Calendar property ${name}` };
	}
	const [row, account, state] = await Promise.all([loadCalendarRow(ctx), loadCalendarAccount(ctx), calendarStateToken(ctx)]);
	const calendar = calendarObject(ctx, row, account.timeZone);
	const pick = (value: Record<string, unknown>): Record<string, unknown> => {
		if (properties === undefined || properties === null) return value;
		const out: Record<string, unknown> = { id: value.id };
		for (const name of properties as string[]) if (Object.hasOwn(value, name)) out[name] = value[name];
		return out;
	};
	if (ids === undefined || ids === null) {
		return { accountId: ctx.accountId, state, list: [pick(calendar)], notFound: [] };
	}
	const requested = [...new Set(ids as string[])];
	const found = requested.includes(calendar.id as string);
	return {
		accountId: ctx.accountId,
		state,
		list: found ? [pick(calendar)] : [],
		notFound: requested.filter((id) => id !== calendar.id),
	};
}

export async function calendarChanges(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (typeof args.sinceState !== "string") return { type: "invalidArguments", description: "sinceState must be a string" };
	const maxChanges = parseMaxChanges(args.maxChanges);
	if (maxChanges === "invalid") return { type: "invalidArguments", description: "maxChanges must be a positive integer" };
	const result = await areaChangesSince(ctx.env, "calendars", ctx.userId, args.sinceState, maxChanges, { kind: "collection" });
	if (result === "cannotCalculateChanges") return { type: "cannotCalculateChanges" };
	const collectionId = calendarCollectionIdFor(ctx.userId);
	const id = calendarIdFor(ctx.userId);
	const mapIds = (keys: string[]) => keys.filter((key) => key === collectionId).map(() => id);
	return {
		accountId: ctx.accountId,
		oldState: args.sinceState,
		newState: result.newState,
		hasMoreChanges: result.hasMoreChanges,
		created: mapIds(result.created),
		updated: mapIds(result.updated),
		destroyed: mapIds(result.destroyed),
	};
}

type BookPatch = { name: string; description: string | null; color: string; sortOrder: number; timeZone: string };

function applyCalendarPatch(
	current: Record<string, unknown>,
	previous: { color: string; timeZone: string },
	patch: unknown,
): { ok: true; next: BookPatch; changed: boolean } | { ok: false; error: Record<string, unknown> } {
	if (!isPlainObject(patch)) return { ok: false, error: { type: "invalidPatch", description: "The update must be an object" } };
	const items: { tokens: string[]; value: unknown; key: string }[] = [];
	for (const [key, value] of Object.entries(patch)) {
		const tokens = pointerSegments(key);
		if (!tokens) return { ok: false, error: { type: "invalidPatch", description: `Invalid patch path ${key}` } };
		items.push({ tokens, value, key });
	}
	for (const a of items) {
		for (const b of items) {
			if (a === b) continue;
			if (a.tokens.length < b.tokens.length && a.tokens.every((token, index) => token === b.tokens[index])) {
				return { ok: false, error: { type: "invalidPatch", description: `Patch paths ${a.key} and ${b.key} overlap` } };
			}
		}
	}
	const copy = JSON.parse(JSON.stringify(current)) as Record<string, unknown>;
	for (const { tokens, value } of items) {
		let target: unknown = copy;
		for (let index = 0; index < tokens.length - 1; index++) {
			if (!isPlainObject(target) || !Object.hasOwn(target, tokens[index])) {
				return { ok: false, error: { type: "invalidPatch", description: "Patch path parent does not exist" } };
			}
			target = target[tokens[index]];
		}
		if (!isPlainObject(target)) return { ok: false, error: { type: "invalidPatch", description: "Patch path references a non-object" } };
		const last = tokens[tokens.length - 1];
		if (value === null) delete target[last];
		else target[last] = value;
	}
	const invalid: string[] = [];
	const forbidden: string[] = [];
	for (const key of Object.keys(copy)) if (!CALENDAR_PROPERTIES[key]) invalid.push(key);
	if (copy.id !== current.id) invalid.push("id");
	if (copy.isSubscribed !== true) invalid.push("isSubscribed");
	if (copy.isVisible !== true) invalid.push("isVisible");
	if (copy.isDefault !== true) invalid.push("isDefault");
	if (copy.includeInAvailability !== "all") invalid.push("includeInAvailability");
	if (JSON.stringify(copy.myRights) !== JSON.stringify(RIGHTS)) invalid.push("myRights");
	if (copy.defaultAlertsWithTime !== null && copy.defaultAlertsWithTime !== undefined) invalid.push("defaultAlertsWithTime");
	if (copy.defaultAlertsWithoutTime !== null && copy.defaultAlertsWithoutTime !== undefined) invalid.push("defaultAlertsWithoutTime");
	if (copy.shareWith !== null && copy.shareWith !== undefined) forbidden.push("shareWith");
	const name = copy.name;
	if (typeof name !== "string" || name.length === 0 || new TextEncoder().encode(name).byteLength > 255) invalid.push("name");
	const description = copy.description === undefined ? null : copy.description;
	if (description !== null && typeof description !== "string") invalid.push("description");
	const sortOrder = copy.sortOrder === undefined || copy.sortOrder === null ? 0 : copy.sortOrder;
	if (typeof sortOrder !== "number" || !Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder >= 2 ** 31) invalid.push("sortOrder");
	const nextColor = storedColor(copy.color === undefined || copy.color === null ? DEFAULT_COLOR : copy.color);
	if (!nextColor) invalid.push("color");
	const timeZone = copy.timeZone;
	if (typeof timeZone !== "string" || !isValidTimeZone(timeZone)) invalid.push("timeZone");
	if (forbidden.length) return { ok: false, error: { type: "forbidden", properties: forbidden, description: "Calendar sharing is not supported" } };
	if (invalid.length) return { ok: false, error: { type: "invalidProperties", properties: [...new Set(invalid)], description: "Invalid calendar properties" } };
	const next: BookPatch = {
		name: name as string,
		description: description as string | null,
		color: nextColor!,
		sortOrder: sortOrder as number,
		timeZone: timeZone as string,
	};
	const changed = next.name !== String(current.name ?? DEFAULT_CALENDAR_NAME)
		|| (next.description ?? null) !== (current.description ?? null)
		|| next.color !== (current.color ? storedColor(current.color) ?? previous.color : previous.color)
		|| next.sortOrder !== Number(current.sortOrder ?? 0)
		|| normalizeTimeZone(next.timeZone) !== normalizeTimeZone(previous.timeZone);
	return { ok: true, next, changed };
}

export async function calendarSet(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (!(await calendarSchemaReady(ctx.db))) return { type: "accountNotSupportedByMethod" };
	if (args.ifInState !== undefined && args.ifInState !== null && typeof args.ifInState !== "string") return { type: "invalidArguments", description: "ifInState must be a state string" };
	if (args.onDestroyRemoveEvents !== undefined && args.onDestroyRemoveEvents !== null && typeof args.onDestroyRemoveEvents !== "boolean") return { type: "invalidArguments", description: "onDestroyRemoveEvents must be a boolean" };
	if (args.onSuccessSetIsDefault !== undefined && args.onSuccessSetIsDefault !== null && typeof args.onSuccessSetIsDefault !== "string") return { type: "invalidArguments", description: "onSuccessSetIsDefault must be an id or null" };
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
	const [row, account] = await Promise.all([loadCalendarRow(ctx), loadCalendarAccount(ctx)]);
	const current = calendarObject(ctx, row, account.timeZone);
	const calendarId = calendarIdFor(ctx.userId);
	const notCreated: Record<string, Record<string, unknown>> = {};
	const notUpdated: Record<string, Record<string, unknown>> = {};
	const notDestroyed: Record<string, Record<string, unknown>> = {};
	for (const creationId of Object.keys(createMap)) {
		notCreated[creationId] = { type: "singleton", description: "This account has one calendar and cannot create another" };
	}
	for (const targetId of destroyIds) {
		notDestroyed[targetId] = targetId === calendarId
			? { type: "singleton", description: "This account has one calendar and cannot delete it" }
			: { type: "notFound", description: "Calendar not found" };
	}
	const updated: Record<string, Record<string, unknown> | null> = {};
	let changedRow: { name: string; description: string | null; color: string; sortOrder: number } | null = null;
	let newTimeZone: string | null = null;
	for (const [targetId, patch] of Object.entries(updateMap)) {
		if (targetId !== calendarId) {
			notUpdated[targetId] = { type: "notFound", description: "Calendar not found" };
			continue;
		}
		const parsed = applyCalendarPatch(current, { color: row?.color ?? DEFAULT_COLOR, timeZone: account.timeZone }, patch);
		if (!parsed.ok) {
			notUpdated[targetId] = parsed.error;
			continue;
		}
		updated[targetId] = null;
		if (!parsed.changed) continue;
		changedRow = { name: parsed.next.name, description: parsed.next.description, color: parsed.next.color, sortOrder: parsed.next.sortOrder };
		if (normalizeTimeZone(parsed.next.timeZone) !== normalizeTimeZone(account.timeZone)) newTimeZone = parsed.next.timeZone;
	}
	if (changedRow || newTimeZone) {
		const now = wholeSecondNow();
		const statements: unknown[] = [];
		if (typeof args.ifInState === "string") statements.push(...stateGuardStatements(ctx.db, calendarCollectionIdFor(ctx.userId), stateBefore.epoch, stateBefore.seq));
		if (newTimeZone) {
			const planned = await planCalendarTimeZoneChange(ctx.db, { userId: ctx.userId, oldTimeZone: account.timeZone, newTimeZone, now });
			statements.push(...planned.statements);
		}
		if (changedRow) {
			const next = changedRow;
			statements.push(ctx.db.insert(davCollections).values({
				id: calendarCollectionIdFor(ctx.userId),
				userId: ctx.userId,
				kind: "calendar",
				displayName: next.name,
				description: next.description,
				color: next.color,
				sortOrder: next.sortOrder,
				createdAt: now,
				updatedAt: now,
			}).onConflictDoUpdate({
				target: davCollections.id,
				set: { displayName: next.name, description: next.description, color: next.color, sortOrder: next.sortOrder, updatedAt: now },
			}));
		}
		try {
			const lockKey = (ctx.env as { DB?: object }).DB ?? ctx.env;
			await withCalendarWriteLock(lockKey, () => ctx.db.batch(statements as never));
		} catch (error) {
			if (!isUniqueConstraintError(error)) throw error;
			const currentState = await readAreaState(ctx.env, "calendars", ctx.userId);
			if (currentState.state !== stateBefore.state) return { type: "stateMismatch", description: "Calendar changes happened since the state was read" };
			throw error;
		}
	}
	const stateAfter = await readAreaState(ctx.env, "calendars", ctx.userId);
	const response: Record<string, unknown> = { accountId: ctx.accountId, oldState: stateBefore.state, newState: stateAfter.state };
	if (Object.keys(updated).length) response.updated = updated;
	if (Object.keys(notCreated).length) response.notCreated = notCreated;
	if (Object.keys(notUpdated).length) response.notUpdated = notUpdated;
	if (Object.keys(notDestroyed).length) response.notDestroyed = notDestroyed;
	return response;
}
