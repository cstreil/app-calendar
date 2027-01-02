import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { calendarEvents, calendarOptions, davCollections, meetingLinks } from "@mailflare/plugin-sdk/host/db/schema";
import { isUniqueConstraintError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { areaChangesSince, readAreaState, type AreaState } from "@mailflare/plugin-sdk/host/lib/jmap/changes";
import type { JmapAreaContext, JmapMethodResult } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { calendarMultipleReady, calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { planCalendarTimeZoneChange } from "@mailflare/plugin-sdk/host/lib/calendar/timezone-change";
import {
	calendarMembershipCondition,
	createCalendarStatements,
	createCalendarsBatchStatements,
	deleteCalendarWithEventsStatements,
	listCalendars,
	setDefaultCalendarStatementsForTarget,
	updateCalendarStatements,
	type Calendar,
	type CalendarError,
	type CreateCalendarInput,
} from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { normalizeCalendarColorInput } from "@mailflare/plugin-sdk/host/lib/calendar/colors";
import { BASE_CALENDAR_SLUG, calendarCollectionId, calendarSlugFromCollectionId } from "@mailflare/plugin-sdk/host/lib/dav/changes";
import { isValidTimeZone, normalizeTimeZone } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { recordEventsDeleted } from "../system/lib/calendar/activity";
import { pointerSegments } from "../system/lib/calendar/jscalendar-validate";
import { isPlainObject } from "../system/lib/calendar/jscalendar-util";
import { deepEqualJson } from "../system/lib/calendar/jscalendar";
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
/** Keeps one Calendar/set destroy atomic: above this many event rows the calendar is refused with tooLarge. */
const MAX_DESTROY_EVENTS_PER_CALL = 5000;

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

function calendarRights(ctx: JmapAreaContext, calendar: Calendar): Record<string, unknown> {
	return { ...RIGHTS, mayDelete: !calendar.isBase && !calendar.isDefault && ctx.auth.mailboxIds === null };
}

function calendarObjectOf(ctx: JmapAreaContext, calendar: Calendar, timeZone: string): Record<string, unknown> {
	return {
		id: calendar.jmapId,
		name: calendar.name,
		description: calendar.description,
		color: exposedColor(calendar.color),
		sortOrder: calendar.sortOrder,
		isSubscribed: true,
		isVisible: calendar.isVisible,
		isDefault: calendar.isDefault,
		includeInAvailability: calendar.inAvailability ? "all" : "none",
		defaultAlertsWithTime: null,
		defaultAlertsWithoutTime: null,
		timeZone,
		shareWith: null,
		myRights: calendarRights(ctx, calendar),
	};
}

function pickCalendarProperties(value: Record<string, unknown>, properties: unknown): Record<string, unknown> {
	if (properties === undefined || properties === null) return value;
	const out: Record<string, unknown> = { id: value.id };
	for (const name of properties as string[]) if (Object.hasOwn(value, name)) out[name] = value[name];
	return out;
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
	const [calendars, account, state] = await Promise.all([listCalendars(ctx.db, ctx.userId), loadCalendarAccount(ctx), calendarStateToken(ctx)]);
	const objects = calendars.map((calendar) => calendarObjectOf(ctx, calendar, account.timeZone));
	if (ids === undefined || ids === null) {
		return { accountId: ctx.accountId, state, list: objects.map((object) => pickCalendarProperties(object, properties)), notFound: [] };
	}
	const requested = [...new Set(ids as string[])];
	const byId = new Map(objects.map((object) => [object.id as string, object]));
	const list: Record<string, unknown>[] = [];
	const notFound: string[] = [];
	for (const id of requested) {
		const object = byId.get(id);
		if (object) list.push(pickCalendarProperties(object, properties));
		else notFound.push(id);
	}
	return { accountId: ctx.accountId, state, list, notFound };
}

function calendarJmapIdFromCollectionKey(userId: string, key: string): string | null {
	if (key === calendarCollectionId(userId)) return calendarIdFor(userId);
	const slug = calendarSlugFromCollectionId(userId, key);
	if (!slug || slug === BASE_CALENDAR_SLUG) return null;
	return `cal-${slug}`;
}

function mapCalendarKeys(userId: string, keys: string[]): string[] {
	const out: string[] = [];
	for (const key of keys) {
		const id = calendarJmapIdFromCollectionKey(userId, key);
		if (id && !out.includes(id)) out.push(id);
	}
	return out;
}

export async function calendarChanges(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (typeof args.sinceState !== "string") return { type: "invalidArguments", description: "sinceState must be a string" };
	const maxChanges = parseMaxChanges(args.maxChanges);
	if (maxChanges === "invalid") return { type: "invalidArguments", description: "maxChanges must be a positive integer" };
	const result = await areaChangesSince(ctx.env, "calendars", ctx.userId, args.sinceState, maxChanges, { kind: "collection" });
	if (result === "cannotCalculateChanges") return { type: "cannotCalculateChanges" };
	return {
		accountId: ctx.accountId,
		oldState: args.sinceState,
		newState: result.newState,
		hasMoreChanges: result.hasMoreChanges,
		created: mapCalendarKeys(ctx.userId, result.created),
		updated: mapCalendarKeys(ctx.userId, result.updated),
		destroyed: mapCalendarKeys(ctx.userId, result.destroyed),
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

type MultiCalendarPatch = {
	name: string;
	description: string | null;
	color: string;
	sortOrder: number;
	isVisible: boolean;
	includeInAvailability: "all" | "none";
	timeZone: string;
};

function applyMultiCalendarPatch(
	current: Record<string, unknown>,
	flower: { accountTimeZone: string; multipleReady: boolean },
	patch: unknown,
): { ok: true; next: MultiCalendarPatch; metadataChanged: boolean; optionsChanged: boolean; timeZoneChanged: boolean } | { ok: false; error: Record<string, unknown> } {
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
	if (!deepEqualJson(copy.myRights ?? null, current.myRights ?? null)) invalid.push("myRights");
	if (copy.isDefault !== current.isDefault) invalid.push("isDefault");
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
	if (typeof copy.isVisible !== "boolean") invalid.push("isVisible");
	const includeInAvailability = copy.includeInAvailability;
	if (includeInAvailability !== "all" && includeInAvailability !== "none") invalid.push("includeInAvailability");
	const timeZone = copy.timeZone;
	if (typeof timeZone !== "string" || !isValidTimeZone(timeZone)) invalid.push("timeZone");
	if (!flower.multipleReady && (copy.isVisible !== true || includeInAvailability !== "all")) invalid.push(copy.isVisible !== true ? "isVisible" : "includeInAvailability");
	if (forbidden.length) return { ok: false, error: { type: "forbidden", properties: forbidden, description: "Calendar sharing is not supported" } };
	if (invalid.length) return { ok: false, error: { type: "invalidProperties", properties: [...new Set(invalid)], description: "Invalid calendar properties" } };
	const next: MultiCalendarPatch = {
		name: name as string,
		description: description as string | null,
		color: nextColor!,
		sortOrder: sortOrder as number,
		isVisible: copy.isVisible as boolean,
		includeInAvailability: includeInAvailability as "all" | "none",
		timeZone: timeZone as string,
	};
	const currentStoredColor = current.color ? storedColor(current.color) ?? `${DEFAULT_COLOR}ff` : `${DEFAULT_COLOR}ff`;
	const metadataChanged = next.name !== String(current.name ?? DEFAULT_CALENDAR_NAME)
		|| (next.description ?? null) !== (current.description ?? null)
		|| next.color !== currentStoredColor
		|| next.sortOrder !== Number(current.sortOrder ?? 0);
	const optionsChanged = next.isVisible !== Boolean(current.isVisible)
		|| next.includeInAvailability !== String(current.includeInAvailability ?? "all");
	const timeZoneChanged = normalizeTimeZone(next.timeZone) !== normalizeTimeZone(flower.accountTimeZone);
	return { ok: true, next, metadataChanged, optionsChanged, timeZoneChanged };
}

function calendarErrorToSet(error: CalendarError, description?: string): Record<string, unknown> {
	switch (error) {
		case "notFound":
		case "destinationNotFound":
			return { type: "notFound", description: "Calendar not found" };
		case "invalidName":
			return { type: "invalidProperties", properties: ["name"], description: "Invalid calendar name" };
		case "invalidColor":
			return { type: "invalidProperties", properties: ["color"], description: "Invalid calendar color" };
		case "invalidSortOrder":
			return { type: "invalidProperties", properties: ["sortOrder"], description: "Invalid sort order" };
		case "invalidSlug":
			return { type: "invalidProperties", properties: ["name"], description: "Invalid calendar name" };
		case "slugTaken":
			return { type: "invalidProperties", properties: ["name"], description: "A calendar with this name already exists" };
		case "invalidInput":
			return { type: "invalidProperties", properties: [], description: description ?? "Invalid calendar properties" };
		case "limitReached":
			return { type: "overQuota", description: "This account has reached the maximum number of calendars" };
		case "cannotDeleteBase":
			return { type: "forbidden", description: "The base calendar cannot be destroyed" };
		case "cannotDeleteDefault":
			return { type: "forbidden", description: "The default calendar cannot be destroyed" };
		case "unavailable":
			return { type: "forbidden", description: "Multiple calendars are not available before the database update" };
		default:
			return { type: "invalidProperties", properties: [], description: description ?? "Invalid calendar operation" };
	}
}

function resolveCalendarRef(ctx: JmapAreaContext, local: Map<string, string>, raw: string): string | null {
	if (!raw.startsWith("#")) return raw;
	const key = raw.slice(1);
	if (local.has(key)) return local.get(key)!;
	return Object.hasOwn(ctx.createdIds, key) ? ctx.createdIds[key] : null;
}

const CREATE_CALENDAR_KEYS = new Set([
	"name", "description", "color", "sortOrder", "isVisible", "includeInAvailability", "timeZone",
	"isSubscribed", "isDefault", "defaultAlertsWithTime", "defaultAlertsWithoutTime", "shareWith",
]);

async function calendarSetMultiple(
	ctx: JmapAreaContext,
	args: Record<string, unknown>,
	stateBefore: AreaState,
): Promise<JmapMethodResult> {
	const createMap = isPlainObject(args.create) ? args.create as Record<string, unknown> : {};
	const updateMap = isPlainObject(args.update) ? args.update as Record<string, unknown> : {};
	const destroyIds = [...new Set(Array.isArray(args.destroy) ? args.destroy as string[] : [])];
	const canManage = ctx.auth.mailboxIds === null;
	const [calendars, account] = await Promise.all([listCalendars(ctx.db, ctx.userId), loadCalendarAccount(ctx)]);
	const byJmap = new Map(calendars.map((calendar) => [calendar.jmapId, calendar]));
	const oldDefault = calendars.find((calendar) => calendar.isDefault) ?? null;
	const notCreated: Record<string, Record<string, unknown>> = {};
	const notUpdated: Record<string, Record<string, unknown>> = {};
	const notDestroyed: Record<string, Record<string, unknown>> = {};
	const created: Record<string, Record<string, unknown>> = {};
	const updated: Record<string, Record<string, unknown> | null> = {};
	const createdByJmap = new Map<string, { creationId: string; calendar: Calendar }>();
	const createdIdsLocal = new Map<string, string>();
	const createdSlugs: string[] = [];
	const createdCalendars: Calendar[] = [];
	const statements: unknown[] = [];
	let destroyedCandidates: string[] = [];
	const destroyCleanup = new Map<string, { id: string; attendees: string | null }[]>();
	let destroyEventBudget = MAX_DESTROY_EVENTS_PER_CALL;
	let targetTimeZone: string | null = null;

	for (const [creationId, raw] of Object.entries(createMap)) {
		if (!canManage) {
			notCreated[creationId] = { type: "forbidden", description: "Creating calendars needs a key that is not limited to mailboxes" };
			continue;
		}
		if (!isPlainObject(raw)) {
			notCreated[creationId] = { type: "invalidProperties", properties: [], description: "A created calendar must be an object" };
			continue;
		}
		const invalid: string[] = [];
		const forbidden: string[] = [];
		for (const key of Object.keys(raw)) {
			if (key === "id" || key === "slug") invalid.push(key);
			else if (!CREATE_CALENDAR_KEYS.has(key)) invalid.push(key);
		}
		if (raw.isSubscribed !== undefined && raw.isSubscribed !== null && raw.isSubscribed !== true) invalid.push("isSubscribed");
		if (raw.isDefault !== undefined && raw.isDefault !== null && raw.isDefault !== false) invalid.push("isDefault");
		if (raw.defaultAlertsWithTime !== undefined && raw.defaultAlertsWithTime !== null) invalid.push("defaultAlertsWithTime");
		if (raw.defaultAlertsWithoutTime !== undefined && raw.defaultAlertsWithoutTime !== null) invalid.push("defaultAlertsWithoutTime");
		if (raw.shareWith !== undefined && raw.shareWith !== null) forbidden.push("shareWith");
		if (typeof raw.name !== "string" || !raw.name.trim()) invalid.push("name");
		if (raw.description !== undefined && raw.description !== null && typeof raw.description !== "string") invalid.push("description");
		if (raw.sortOrder !== undefined && raw.sortOrder !== null
			&& (typeof raw.sortOrder !== "number" || !Number.isInteger(raw.sortOrder) || raw.sortOrder < 0 || raw.sortOrder >= 2 ** 31)) invalid.push("sortOrder");
		if (raw.color !== undefined && raw.color !== null && !storedColor(raw.color)) invalid.push("color");
		if (raw.isVisible !== undefined && typeof raw.isVisible !== "boolean") invalid.push("isVisible");
		let includeInAvailability: "all" | "none" = "all";
		if (raw.includeInAvailability !== undefined) {
			if (raw.includeInAvailability === "all" || raw.includeInAvailability === "none") includeInAvailability = raw.includeInAvailability;
			else invalid.push("includeInAvailability");
		}
		if (raw.timeZone !== undefined && raw.timeZone !== null
			&& (typeof raw.timeZone !== "string" || !isValidTimeZone(raw.timeZone) || normalizeTimeZone(raw.timeZone) !== normalizeTimeZone(account.timeZone))) invalid.push("timeZone");
		if (forbidden.length) {
			notCreated[creationId] = { type: "forbidden", properties: forbidden, description: "Calendar sharing is not supported" };
			continue;
		}
		if (invalid.length) {
			notCreated[creationId] = { type: "invalidProperties", properties: [...new Set(invalid)], description: "Invalid calendar properties" };
			continue;
		}
		const input: CreateCalendarInput = {
			name: raw.name as string,
			...(typeof raw.description === "string" || raw.description === null ? { description: raw.description as string | null } : {}),
			...(typeof raw.color === "string" ? { color: raw.color } : {}),
			...(typeof raw.sortOrder === "number" ? { sortOrder: raw.sortOrder } : {}),
			...(typeof raw.isVisible === "boolean" ? { isVisible: raw.isVisible } : {}),
			inAvailability: includeInAvailability === "all",
		};
		const built = await createCalendarStatements(ctx.db, ctx.userId, input, { reservedSlugs: createdSlugs, reservedCount: createdSlugs.length });
		if (!built.ok) {
			notCreated[creationId] = calendarErrorToSet(built.error);
			continue;
		}
		createdCalendars.push(built.calendar);
		createdSlugs.push(built.calendar.slug);
		createdIdsLocal.set(creationId, built.calendar.jmapId);
		createdByJmap.set(built.calendar.jmapId, { creationId, calendar: built.calendar });
		created[creationId] = calendarObjectOf(ctx, built.calendar, account.timeZone);
	}
	if (createdCalendars.length) statements.push(...createCalendarsBatchStatements(ctx.db, ctx.userId, createdCalendars));

	const resolvedDestroy = new Map<string, string>();
	const destroyTargets = new Set<string>();
	for (const raw of destroyIds) {
		const resolved = resolveCalendarRef(ctx, createdIdsLocal, raw) ?? raw;
		resolvedDestroy.set(raw, resolved);
		destroyTargets.add(resolved);
	}
	const destroySet = new Set(destroyTargets);

	for (const [rawTargetId, rawPatch] of Object.entries(updateMap)) {
		const targetId = resolveCalendarRef(ctx, createdIdsLocal, rawTargetId) ?? rawTargetId;
		if (destroySet.has(targetId)) {
			notUpdated[targetId] = { type: "willDestroy", description: "The calendar is also being destroyed in this call" };
			continue;
		}
		const existingCurrent = byJmap.get(targetId);
		const createdEntry = existingCurrent ? null : createdByJmap.get(targetId) ?? null;
		const current = existingCurrent ?? createdEntry?.calendar ?? null;
		if (!current) {
			notUpdated[targetId] = { type: "notFound", description: "Calendar not found" };
			continue;
		}
		if (!canManage && !current.isBase) {
			notUpdated[targetId] = { type: "forbidden", description: "Changing further calendars needs a key that is not limited to mailboxes" };
			continue;
		}
		const currentObject = calendarObjectOf(ctx, current, account.timeZone);
		const parsed = applyMultiCalendarPatch(currentObject, { accountTimeZone: account.timeZone, multipleReady: true }, rawPatch);
		if (!parsed.ok) {
			notUpdated[targetId] = parsed.error;
			continue;
		}
		if (!canManage && parsed.optionsChanged) {
			notUpdated[targetId] = { type: "forbidden", properties: ["isVisible", "includeInAvailability"], description: "Calendar options need a key that is not limited to mailboxes" };
			continue;
		}
		if (createdEntry) {
			const now = wholeSecondNow();
			const storedColorValue = storedColor(parsed.next.color) ?? `${DEFAULT_COLOR}ff`;
			const inAvailability = parsed.next.includeInAvailability === "all";
			if (parsed.metadataChanged) {
				statements.push(ctx.db.update(davCollections).set({
					displayName: parsed.next.name,
					description: parsed.next.description,
					color: storedColorValue,
					sortOrder: parsed.next.sortOrder,
					updatedAt: now,
				}).where(and(eq(davCollections.id, current.id), eq(davCollections.userId, ctx.userId))));
			}
			if (parsed.optionsChanged) {
				statements.push(ctx.db.insert(calendarOptions).values({
					collectionId: current.id,
					userId: ctx.userId,
					isVisible: parsed.next.isVisible,
					inAvailability,
					isDefault: current.isDefault,
				}).onConflictDoUpdate({
					target: calendarOptions.collectionId,
					set: { isVisible: parsed.next.isVisible, inAvailability },
				}));
			}
			const nextCalendar: Calendar = {
				...current,
				...(parsed.metadataChanged ? {
					name: parsed.next.name,
					description: parsed.next.description,
					color: exposedColor(storedColorValue),
					sortOrder: parsed.next.sortOrder,
				} : {}),
				...(parsed.optionsChanged ? { isVisible: parsed.next.isVisible, inAvailability } : {}),
			};
			createdEntry.calendar = nextCalendar;
			created[createdEntry.creationId] = calendarObjectOf(ctx, nextCalendar, account.timeZone);
			if (parsed.timeZoneChanged) targetTimeZone = parsed.next.timeZone;
			updated[targetId] = null;
			continue;
		}
		const built = await updateCalendarStatements(ctx.db, ctx.userId, current.id, {
			name: parsed.next.name,
			description: parsed.next.description,
			color: parsed.next.color,
			sortOrder: parsed.next.sortOrder,
			isVisible: parsed.next.isVisible,
			inAvailability: parsed.next.includeInAvailability === "all",
		});
		if (!built.ok) {
			notUpdated[targetId] = calendarErrorToSet(built.error);
			continue;
		}
		if (parsed.timeZoneChanged) targetTimeZone = parsed.next.timeZone;
		statements.push(...built.statements);
		updated[targetId] = null;
	}

	if (targetTimeZone && normalizeTimeZone(targetTimeZone) !== normalizeTimeZone(account.timeZone)) {
		const planned = await planCalendarTimeZoneChange(ctx.db, {
			userId: ctx.userId,
			oldTimeZone: account.timeZone,
			newTimeZone: targetTimeZone,
			now: wholeSecondNow(),
		});
		statements.push(...planned.statements);
	}

	for (const raw of destroyIds) {
		const targetId = resolvedDestroy.get(raw) ?? raw;
		if (!canManage) {
			notDestroyed[targetId] = { type: "forbidden", description: "Deleting calendars needs a key that is not limited to mailboxes" };
			continue;
		}
		const target = byJmap.get(targetId) ?? createdByJmap.get(targetId)?.calendar ?? null;
		if (!target) {
			notDestroyed[targetId] = { type: "notFound", description: "Calendar not found" };
			continue;
		}
		if (target.isBase) {
			notDestroyed[targetId] = { type: "forbidden", description: "The base calendar cannot be destroyed" };
			continue;
		}
		if (target.isDefault) {
			notDestroyed[targetId] = { type: "forbidden", description: "The default calendar cannot be destroyed" };
			continue;
		}
		const removeEvents = args.onDestroyRemoveEvents === true;
		if (!removeEvents) {
			const any = await ctx.db
				.select({ id: calendarEvents.id })
				.from(calendarEvents)
				.where(and(eq(calendarEvents.userId, ctx.userId), calendarMembershipCondition(ctx.userId, target)))
				.limit(1);
			if (any.length) {
				notDestroyed[targetId] = { type: "calendarHasEvent", description: "The calendar still has events; set onDestroyRemoveEvents to destroy them" };
				continue;
			}
		} else {
			const rows = await ctx.db
				.select({ id: calendarEvents.id, attendees: calendarEvents.attendees })
				.from(calendarEvents)
				.where(and(eq(calendarEvents.userId, ctx.userId), calendarMembershipCondition(ctx.userId, target)))
				.orderBy(asc(calendarEvents.id))
				.limit(destroyEventBudget + 1);
			if (rows.length > destroyEventBudget) {
				notDestroyed[targetId] = {
					type: "tooLarge",
					description: `The calendar has too many events to destroy in one request (at most ${MAX_DESTROY_EVENTS_PER_CALL} events across the call); empty it before destroying it`,
				};
				continue;
			}
			if (rows.length) {
				destroyEventBudget -= rows.length;
				destroyCleanup.set(targetId, rows);
			}
		}
		// One guarded DELETE by membership (dependent rows cascade) plus the final calendar row delete.
		statements.push(...deleteCalendarWithEventsStatements(ctx.db, ctx.userId, target));
		destroyedCandidates.push(targetId);
	}

	let createdDefaultId: string | null = null;
	const callFailed = Object.keys(notCreated).length > 0 || Object.keys(notUpdated).length > 0 || Object.keys(notDestroyed).length > 0;
	if (typeof args.onSuccessSetIsDefault === "string" && canManage && !callFailed) {
		const resolved = resolveCalendarRef(ctx, createdIdsLocal, args.onSuccessSetIsDefault);
		const target = resolved && !destroySet.has(resolved) ? byJmap.get(resolved) ?? createdByJmap.get(resolved)?.calendar ?? null : null;
		if (target && !target.isDefault) {
			const built = await setDefaultCalendarStatementsForTarget(ctx.db, ctx.userId, target);
			if (built.ok) {
				statements.push(...built.statements);
				if (createdByJmap.has(target.jmapId)) createdDefaultId = target.jmapId;
				else updated[target.jmapId] = { ...(updated[target.jmapId] ?? {}), isDefault: true };
				if (oldDefault && oldDefault.jmapId !== target.jmapId) updated[oldDefault.jmapId] = { ...(updated[oldDefault.jmapId] ?? {}), isDefault: false };
			}
		}
	}

	if (statements.length) {
		const batch: unknown[] = [];
		if (typeof args.ifInState === "string") batch.push(...stateGuardStatements(ctx.db, calendarCollectionIdFor(ctx.userId), stateBefore.epoch, stateBefore.seq));
		batch.push(...statements);
		try {
			const lockKey = (ctx.env as { DB?: object }).DB ?? ctx.env;
			await withCalendarWriteLock(lockKey, () => ctx.db.batch(batch as never));
		} catch (error) {
			if (!isUniqueConstraintError(error)) throw error;
			const current = await readAreaState(ctx.env, "calendars", ctx.userId);
			if (typeof args.ifInState === "string" && current.state !== stateBefore.state) return { type: "stateMismatch", description: "Calendar changes happened since the state was read" };
			throw error;
		}
	}
	if (destroyedCandidates.length) {
		const byCollection = new Map<string, string>();
		for (const jmapId of destroyedCandidates) {
			const collectionId = byJmap.get(jmapId)?.id ?? createdByJmap.get(jmapId)?.calendar.id;
			if (collectionId) byCollection.set(collectionId, jmapId);
		}
		const stillThere = byCollection.size
			? await ctx.db.select({ id: davCollections.id }).from(davCollections).where(and(
				eq(davCollections.userId, ctx.userId),
				inArray(davCollections.id, [...byCollection.keys()]),
			))
			: [];
		const remaining = new Set(stillThere.map((row) => byCollection.get(row.id)).filter((id): id is string => !!id));
		destroyedCandidates = destroyedCandidates.filter((id) => !remaining.has(id));
		for (const id of remaining) if (!notDestroyed[id]) notDestroyed[id] = { type: "forbidden", description: "The calendar could not be destroyed" };
		for (const id of destroyedCandidates) {
			const rows = destroyCleanup.get(id);
			if (!rows?.length) continue;
			await recordEventsDeleted(ctx.env, ctx.userId, rows).catch((cause) => console.error("Recording deleted events failed", cause));
			const eventIds = rows.map((row) => row.id);
			for (let offset = 0; offset < eventIds.length; offset += 80) {
				try {
					await ctx.db.update(meetingLinks)
						.set({ status: "cancelled", updatedAt: new Date() })
						.where(and(
							eq(meetingLinks.userId, ctx.userId),
							inArray(meetingLinks.eventId, eventIds.slice(offset, offset + 80)),
							ne(meetingLinks.status, "cancelled"),
						));
				} catch (cause) {
					console.error("Cancelling meeting links failed", cause);
				}
			}
		}
	}

	for (const [creationId, jmapId] of createdIdsLocal) ctx.createdIds[creationId] = jmapId;
	if (createdDefaultId) {
		const entry = createdByJmap.get(createdDefaultId);
		if (entry) {
			created[entry.creationId].isDefault = true;
			created[entry.creationId].myRights = calendarRights(ctx, { ...entry.calendar, isDefault: true });
		}
	}
	const stateAfter = await readAreaState(ctx.env, "calendars", ctx.userId);
	const response: Record<string, unknown> = { accountId: ctx.accountId, oldState: stateBefore.state, newState: stateAfter.state };
	if (Object.keys(created).length) response.created = created;
	if (Object.keys(updated).length) response.updated = updated;
	if (destroyedCandidates.length) response.destroyed = destroyedCandidates;
	if (Object.keys(notCreated).length) response.notCreated = notCreated;
	if (Object.keys(notUpdated).length) response.notUpdated = notUpdated;
	if (Object.keys(notDestroyed).length) response.notDestroyed = notDestroyed;
	return response;
}

async function calendarSetLegacy(
	ctx: JmapAreaContext,
	args: Record<string, unknown>,
	stateBefore: AreaState,
): Promise<JmapMethodResult> {
	const createMap = isPlainObject(args.create) ? args.create : {};
	const updateMap = isPlainObject(args.update) ? args.update : {};
	const destroyIds = [...new Set(Array.isArray(args.destroy) ? args.destroy as string[] : [])];
	const [row, account] = await Promise.all([loadCalendarRow(ctx), loadCalendarAccount(ctx)]);
	const current = legacyCalendarObject(ctx, row, account.timeZone);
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

async function loadCalendarRow(ctx: JmapAreaContext): Promise<CalendarRow | undefined> {
	const [row] = await ctx.db
		.select({ displayName: davCollections.displayName, description: davCollections.description, color: davCollections.color, sortOrder: davCollections.sortOrder })
		.from(davCollections)
		.where(eq(davCollections.id, calendarCollectionIdFor(ctx.userId)))
		.limit(1);
	return row;
}

function legacyCalendarObject(ctx: JmapAreaContext, row: CalendarRow | undefined, timeZone: string): Record<string, unknown> {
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
	if (!(await calendarMultipleReady(ctx.db))) return calendarSetLegacy(ctx, args, stateBefore);
	if (typeof args.ifInState === "string") return calendarSetMultiple(ctx, args, stateBefore);
	for (let attempt = 0; ; attempt++) {
		try {
			return await calendarSetMultiple(ctx, args, await readAreaState(ctx.env, "calendars", ctx.userId));
		} catch (error) {
			if (!isUniqueConstraintError(error) || attempt >= 1) throw error;
		}
	}
}

