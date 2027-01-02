import { and, eq, inArray } from "drizzle-orm";
import { getDb, type AppDatabase } from "@mailflare/plugin-sdk/host/db";
import { calendarEvents, calendarItipOutbox, domains, mailboxAccess, mailboxAliases, mailboxes, sendAsAddresses, users } from "@mailflare/plugin-sdk/host/db/schema";
import { isMissingColumnError, isMissingTableError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { normalizeCalendarRecipient, singleCalendarAddress } from "@mailflare/plugin-sdk/host/lib/calendar/invite-rules";
import { calendarEventIsOrigin } from "@mailflare/plugin-sdk/host/lib/calendar/origin";
import { isICloudOrganizer, maskICloudSecret } from "@mailflare/plugin-sdk/host/lib/calendar/icloud-reply";
import { expandEvent } from "@mailflare/plugin-sdk/host/lib/calendar/rrule";
import { defaultCalendarUid, calendarOutboxId, calendarSchemaReady, calendarStoredSentUid, previousCalendarOutboxUid } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import type {
	SchedulingChange, SchedulingDeliveryOptions, SchedulingDeliveryResult, SchedulingEventState, SchedulingInput, SchedulingManualMessage, SchedulingPlan, SchedulingRefusal,
} from "./scheduling-types";
import { buildItipInvitationIcs, buildItipReplyMail, cancellationMailTexts, invitationMailTexts, type ItipEvent, type ItipOccurrence } from "./itip";
import { decodeOutboxPlanId, deliverOutboxPlan, deliverPendingOutbox, encodeOutboxPlanId, outboxColumnsReady, outboxContentId, outboxContentStatements, outboxInsertStatements, outboxSupersedeStatements, storeFallbackOutboxPlan, type ICloudDeliveryMeta, type OutboxDraft, type OutboxPlanPayload } from "./outbox";

export type { SchedulingDeliveryResult, SchedulingInput, SchedulingPlan, SchedulingRefusal } from "./scheduling-types";
export { deliverPendingOutbox };

type NormalizedParticipant = {
	key: string;
	address: string | null;
	isOwner: boolean;
	status: string;
	name: string | null;
	role: string | null;
};

type NormalizedOverride = {
	key: number;
	startsAt: Date | null;
	endsAt: Date | null;
	excluded: boolean;
	signature: string;
	title: string | null;
	description: string | null;
	location: string | null;
	participants: Map<string, NormalizedParticipant> | null;
	mailboxId: string | null;
};

type NormalizedEvent = {
	id: string;
	uid: string;
	title: string;
	description: string;
	location: string;
	startsAt: Date;
	endsAt: Date;
	allDay: boolean;
	timeZone: string | null;
	repeat: string;
	repeatDays: number[];
	repeatAnchorDay: number | null;
	repeatUntil: Date | null;
	repeatInterval: number;
	repeatWeekday: number | null;
	repeatWeek: number | null;
	rrule: string | null;
	reminderMinutes: number | null;
	excluded: number[];
	overrides: Map<number, NormalizedOverride>;
	participants: Map<string, NormalizedParticipant>;
	organizerRaw: string | null;
	fromAddress: string | null;
	responseStatus: string | null;
	eventSequence: number;
	inviteSequence: number | null;
	inviteMessageId: string | null;
	isDraft: boolean;
	mailboxId: string | null;
	eventStatus: string | null;
};

function asDate(value: unknown): Date | null {
	if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
	if (typeof value === "number" && Number.isFinite(value)) return new Date(value);
	if (typeof value === "string" && value.trim()) {
		const parsed = new Date(value);
		return Number.isFinite(parsed.getTime()) ? parsed : null;
	}
	return null;
}

function asSequence(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function asNullableString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeStatus(value: unknown): string | null {
	const normalized = asString(value).trim().toLowerCase();
	return normalized === "accepted" || normalized === "tentative" || normalized === "declined" || normalized === "delegated" || normalized === "needs-action" ? normalized : null;
}

function parseStringArray(value: unknown): string[] {
	let parsed: unknown = value;
	if (typeof value === "string") {
		if (!value.trim()) return [];
		try { parsed = JSON.parse(value); } catch { return []; }
	}
	if (!Array.isArray(parsed)) return [];
	return parsed.filter((entry): entry is string => typeof entry === "string" && !!entry.trim()).map((entry) => entry.trim());
}

function parseResponseMap(value: unknown): Record<string, string> {
	if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, string>;
	if (typeof value !== "string" || !value.trim()) return {};
	try {
		const parsed = JSON.parse(value) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, string> : {};
	} catch {
		return {};
	}
}

function parseNumberArray(value: unknown): number[] {
	let parsed: unknown = value;
	if (typeof value === "string") {
		if (!value.trim()) return [];
		try { parsed = JSON.parse(value); } catch { return []; }
	}
	if (!Array.isArray(parsed)) return [];
	return [...new Set(parsed.map((entry) => {
		if (typeof entry === "number" && Number.isFinite(entry)) return entry;
		if (entry instanceof Date) return entry.getTime();
		if (typeof entry === "string") return Date.parse(entry);
		return NaN;
	}).filter((entry) => Number.isFinite(entry) && entry >= 0))].sort((a, b) => a - b);
}

function participantSource(value: unknown): unknown[] | null {
	if (value == null || value === "") return null;
	let parsed: unknown = value;
	if (typeof value === "string") {
		try { parsed = JSON.parse(value); } catch { return null; }
	}
	if (Array.isArray(parsed)) return parsed;
	if (parsed && typeof parsed === "object") return Object.values(parsed as Record<string, unknown>);
	return null;
}

function normalizeParticipantEntries(entries: unknown[]): Map<string, NormalizedParticipant> {
	const result = new Map<string, NormalizedParticipant>();
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		let rawAddress = "";
		let name: string | null = null;
		let role: string | null = null;
		let isOwner = false;
		let status: string | null = null;
		if (typeof entry === "string") {
			rawAddress = entry.trim();
		} else if (entry && typeof entry === "object") {
			const item = entry as Record<string, unknown>;
			const calendarAddress = asString(item.calendarAddress).trim();
			const email = asString(item.email).trim();
			if (calendarAddress) {
				const stripped = calendarAddress.replace(/^mailto:/i, "").trim();
				if (/^mailto:/i.test(calendarAddress) || stripped.includes("@")) rawAddress = stripped;
				else rawAddress = email;
			} else rawAddress = email;
			name = asNullableString(item.name);
			role = asNullableString(item.role);
			isOwner = item.isOwner === true;
			status = normalizeStatus(item.participationStatus);
		}
		rawAddress = rawAddress.replace(/^mailto:/i, "").trim();
		const key = rawAddress ? rawAddress.toLowerCase() : `__missing_${index}`;
		if (result.has(key)) {
			const existing = result.get(key)!;
			if (existing.status === "needs-action" && status && status !== "needs-action") existing.status = status;
			if (!existing.name && name) existing.name = name;
			if (!existing.role && role) existing.role = role;
			existing.isOwner = existing.isOwner || isOwner;
			continue;
		}
		result.set(key, { key, address: rawAddress || null, isOwner, status: status ?? "needs-action", name, role });
	}
	return result;
}

function legacyParticipants(state: SchedulingEventState, organizerLower: string): Map<string, NormalizedParticipant> {
	const responses = parseResponseMap(state.attendeeResponses);
	const guests = parseStringArray(state.attendees);
	const entries: unknown[] = guests.map((address) => ({
		email: address,
		isOwner: false,
		participationStatus: responses[address] ?? responses[address.toLowerCase()] ?? "needs-action",
	}));
	const map = normalizeParticipantEntries(entries);
	if (organizerLower && map.has(organizerLower)) {
		const organizer = map.get(organizerLower)!;
		organizer.isOwner = true;
	}
	return map;
}

function normalizeParticipantMap(state: SchedulingEventState, organizerLower: string): Map<string, NormalizedParticipant> {
	const source = participantSource(state.participants);
	if (source === null) return legacyParticipants(state, organizerLower);
	return normalizeParticipantEntries(source);
}

function overrideSignature(value: Record<string, unknown>): string {
	return JSON.stringify([
		value.excluded === true,
		asDate(value.startsAt ?? value.start)?.getTime() ?? null,
		asDate(value.endsAt ?? value.end)?.getTime() ?? null,
		asNullableString(value.title),
		asNullableString(value.description),
		asNullableString(value.location),
		value.participants == null ? null : participantMapSignature(normalizeParticipantEntries(participantSource(value.participants) ?? [])),
	]);
}

function parseOverrideKey(key: string, value: unknown): number | null {
	if (/^\d+$/.test(key)) return Number(key);
	const date = asDate(value && typeof value === "object" && typeof (value as Record<string, unknown>).recurrenceId === "string" ? (value as Record<string, unknown>).recurrenceId : key);
	if (date) return date.getTime();
	if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/.test(key)) {
		const withZone = new Date(`${key}Z`);
		if (Number.isFinite(withZone.getTime())) return withZone.getTime();
	}
	return null;
}

function normalizeOverrides(state: SchedulingEventState): Map<number, NormalizedOverride> {
	const result = new Map<number, NormalizedOverride>();
	if (Array.isArray(state.overrides)) {
		for (const item of state.overrides) {
			if (!item || typeof item !== "object") continue;
			const keyDate = asDate(item.recurrenceId);
			if (!keyDate) continue;
			const key = keyDate.getTime();
			const startsAt = asDate(item.startsAt);
			const endsAt = asDate(item.endsAt);
			const participants = item.participants == null ? null : normalizeParticipantEntries(participantSource(item.participants) ?? []);
			result.set(key, {
				key,
				startsAt,
				endsAt,
				excluded: item.excluded === true,
				signature: overrideSignature(item as Record<string, unknown>),
				title: asNullableString(item.title),
				description: asNullableString(item.description),
				location: asNullableString(item.location),
				participants,
				mailboxId: asNullableString(item.mailboxId),
			});
		}
	}
	if (state.recurrenceOverrides && typeof state.recurrenceOverrides === "object") {
		for (const [keyText, raw] of Object.entries(state.recurrenceOverrides)) {
			if (!raw || typeof raw !== "object") continue;
			const key = parseOverrideKey(keyText, raw);
			if (key == null || result.has(key)) continue;
			const value = raw as Record<string, unknown>;
			const participants = value.participants == null ? null : normalizeParticipantEntries(participantSource(value.participants) ?? []);
			result.set(key, {
				key,
				startsAt: asDate(value.startsAt ?? value.start),
				endsAt: asDate(value.endsAt ?? value.end),
				excluded: value.excluded === true,
				signature: JSON.stringify(value),
				title: asNullableString(value.title),
				description: asNullableString(value.description),
				location: asNullableString(value.location),
				participants,
				mailboxId: asNullableString(value.mailboxId),
			});
		}
	}
	return result;
}

function normalizeState(state: SchedulingEventState): NormalizedEvent {
	const id = String(state.id);
	const organizerRaw = asNullableString(state.organizer);
	const organizerLower = organizerRaw?.replace(/^mailto:/i, "").trim().toLowerCase() ?? "";
	const startsAt = asDate(state.startsAt) ?? new Date(0);
	const endsAt = asDate(state.endsAt) ?? startsAt;
	const participants = normalizeParticipantMap(state, organizerLower);
	return {
		id,
		uid: asNullableString(state.uid) ?? defaultCalendarUid(id),
		title: asString(state.title),
		description: asString(state.description),
		location: asString(state.location),
		startsAt,
		endsAt,
		allDay: state.allDay === true,
		timeZone: asNullableString(state.timeZone),
		repeat: asNullableString(state.repeat) ?? "none",
		repeatDays: parseNumberArray(state.repeatDays),
		repeatAnchorDay: typeof state.repeatAnchorDay === "number" && Number.isInteger(state.repeatAnchorDay) ? state.repeatAnchorDay : null,
		repeatUntil: asDate(state.repeatUntil),
		repeatInterval: typeof state.repeatInterval === "number" && Number.isInteger(state.repeatInterval) && state.repeatInterval >= 1 ? state.repeatInterval : 1,
		repeatWeekday: typeof state.repeatWeekday === "number" && Number.isInteger(state.repeatWeekday) ? state.repeatWeekday : null,
		repeatWeek: typeof state.repeatWeek === "number" && Number.isInteger(state.repeatWeek) ? state.repeatWeek : null,
		rrule: asNullableString(state.rrule),
		reminderMinutes: typeof state.reminderMinutes === "number" && Number.isFinite(state.reminderMinutes) ? state.reminderMinutes : null,
		excluded: parseNumberArray(state.excludedOccurrences),
		overrides: normalizeOverrides(state),
		participants,
		organizerRaw,
		fromAddress: asNullableString(state.fromAddress),
		responseStatus: normalizeStatus(state.responseStatus),
		eventSequence: asSequence(state.eventSequence) ?? 0,
		inviteSequence: asSequence(state.inviteSequence),
		inviteMessageId: asNullableString(state.inviteMessageId),
		isDraft: state.isDraft === true,
		mailboxId: asNullableString(state.mailboxId),
		eventStatus: normalizeStatus(state.eventStatus),
	};
}

function participantMapSignature(map: Map<string, NormalizedParticipant>): string {
	return JSON.stringify([...map.values()].map((participant) => [participant.address?.toLowerCase() ?? "", participant.isOwner ? 1 : 0, participant.status, participant.role ?? ""]).sort());
}

function participantList(norm: NormalizedEvent): NormalizedParticipant[] {
	return [...norm.participants.values()];
}

function overridesForBuilder(norm: NormalizedEvent): ItipEvent["overrides"] {
	const duration = Math.max(0, norm.endsAt.getTime() - norm.startsAt.getTime());
	return [...norm.overrides.values()]
		.filter((override) => !override.excluded)
		.sort((a, b) => a.key - b.key)
		.map((override) => ({
			recurrenceId: new Date(override.key),
			startsAt: override.startsAt ?? new Date(override.key),
			endsAt: override.endsAt ?? new Date((override.startsAt ?? new Date(override.key)).getTime() + duration),
			title: override.title,
			description: override.description,
			location: override.location,
		}));
}

function itipEvent(norm: NormalizedEvent, organizer: string | null): ItipEvent {
	return {
		uid: norm.uid,
		title: norm.title,
		description: norm.description,
		location: norm.location,
		startsAt: norm.startsAt,
		endsAt: norm.endsAt,
		allDay: norm.allDay,
		timeZone: norm.timeZone,
		repeat: norm.repeat,
		repeatDays: norm.repeatDays,
		repeatAnchorDay: norm.repeatAnchorDay,
		repeatUntil: norm.repeatUntil,
		repeatInterval: norm.repeatInterval,
		repeatWeekday: norm.repeatWeekday,
		repeatWeek: norm.repeatWeek,
		rrule: norm.rrule,
		reminderMinutes: norm.reminderMinutes,
		excludedOccurrences: norm.excluded,
		overrides: overridesForBuilder(norm),
		organizer,
	};
}

function decodeIcs(buffer: ArrayBuffer): string {
	return new TextDecoder().decode(buffer);
}

function recurrenceKey(value: string | number | Date | null | undefined): string {
	if (value instanceof Date) return String(value.getTime());
	return value == null ? "" : String(value);
}

type RecipientResult = { recipients: NormalizedParticipant[]; invalid: boolean };

function recipientsFor(norm: NormalizedEvent, own: Set<string>, organizerLower: string): RecipientResult {
	const seen = new Set<string>();
	const recipients: NormalizedParticipant[] = [];
	let invalid = false;
	for (const participant of participantList(norm)) {
		if (participant.isOwner) continue;
		if (!participant.address) {
			invalid = true;
			continue;
		}
		const clean = normalizeCalendarRecipient(participant.address);
		if (!clean) {
			invalid = true;
			continue;
		}
		const lower = clean.toLowerCase();
		if (own.has(lower) || (organizerLower && lower === organizerLower) || seen.has(lower)) continue;
		seen.add(lower);
		recipients.push({ ...participant, address: clean });
	}
	return { recipients, invalid };
}

function filterRecipients(values: string[], own: Set<string>, organizerLower: string): { recipients: string[]; invalid: boolean } {
	const seen = new Set<string>();
	const recipients: string[] = [];
	let invalid = false;
	for (const value of values) {
		const raw = value.trim();
		if (!raw) continue;
		const clean = normalizeCalendarRecipient(raw);
		if (!clean) {
			invalid = true;
			continue;
		}
		const lower = clean.toLowerCase();
		if (own.has(lower) || (organizerLower && lower === organizerLower) || seen.has(lower)) continue;
		seen.add(lower);
		recipients.push(clean);
	}
	return { recipients, invalid };
}

async function loadOwnAddresses(db: AppDatabase, userId: string, supplied?: string[]): Promise<Set<string>> {
	const result = new Set<string>((supplied ?? []).map((address) => address.trim().toLowerCase()).filter(Boolean));
	try {
		const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
		if (user?.email) result.add(user.email.trim().toLowerCase());
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error) && !(error instanceof TypeError)) throw error;
	}
	try {
		const boxes = await db.select({ localPart: mailboxes.localPart, hostname: domains.hostname }).from(mailboxes)
			.innerJoin(domains, eq(domains.id, mailboxes.domainId)).where(eq(mailboxes.userId, userId)).limit(500);
		for (const box of boxes) result.add(`${box.localPart}@${box.hostname}`.toLowerCase());
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error) && !(error instanceof TypeError)) throw error;
	}
	try {
		const aliases = await db.select({ localPart: mailboxAliases.localPart, hostname: domains.hostname }).from(mailboxAliases)
			.innerJoin(mailboxes, eq(mailboxes.id, mailboxAliases.mailboxId))
			.innerJoin(domains, eq(domains.id, mailboxAliases.domainId))
			.where(eq(mailboxes.userId, userId)).limit(500);
		for (const alias of aliases) result.add(`${alias.localPart}@${alias.hostname}`.toLowerCase());
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error) && !(error instanceof TypeError)) throw error;
	}
	try {
		const sendAs = await db.select({ address: sendAsAddresses.address }).from(sendAsAddresses)
			.where(and(eq(sendAsAddresses.userId, userId), eq(sendAsAddresses.status, "verified"))).limit(500);
		for (const entry of sendAs) result.add(entry.address.trim().toLowerCase());
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error) && !(error instanceof TypeError)) throw error;
	}
	try {
		const shared = await db.select({ localPart: mailboxes.localPart, hostname: domains.hostname }).from(mailboxAccess)
			.innerJoin(mailboxes, eq(mailboxes.id, mailboxAccess.mailboxId))
			.innerJoin(domains, eq(domains.id, mailboxes.domainId))
			.where(and(
				eq(mailboxAccess.userId, userId),
				eq(mailboxes.type, "shared"),
				inArray(mailboxAccess.permission, ["send_on_behalf", "send_as", "full_access"]),
			)).limit(500);
		for (const box of shared) result.add(`${box.localPart}@${box.hostname}`.toLowerCase());
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error) && !(error instanceof TypeError)) throw error;
	}
	return result;
}

async function resolveMailboxId(db: AppDatabase, userId: string, fromAddress: string | null, current: string | null): Promise<string | null> {
	if (current) return current;
	try {
		const boxes = await db.select({ id: mailboxes.id, localPart: mailboxes.localPart, hostname: domains.hostname, type: mailboxes.type }).from(mailboxes)
			.innerJoin(domains, eq(domains.id, mailboxes.domainId)).where(eq(mailboxes.userId, userId)).limit(50);
		const wanted = fromAddress?.trim().replace(/^mailto:/i, "").toLowerCase();
		if (wanted) {
			const match = boxes.find((box) => `${box.localPart}@${box.hostname}`.toLowerCase() === wanted);
			if (match) return match.id;
			try {
				const aliases = await db.select({ mailboxId: mailboxAliases.mailboxId, localPart: mailboxAliases.localPart, hostname: domains.hostname }).from(mailboxAliases)
					.innerJoin(mailboxes, eq(mailboxes.id, mailboxAliases.mailboxId))
					.innerJoin(domains, eq(domains.id, mailboxAliases.domainId))
					.where(eq(mailboxes.userId, userId)).limit(500);
				const alias = aliases.find((row) => `${row.localPart}@${row.hostname}`.toLowerCase() === wanted);
				if (alias) return alias.mailboxId;
			} catch { /* aliases are optional on an old schema */ }
		}
		return boxes.find((box) => box.type === "personal")?.id ?? boxes[0]?.id ?? null;
	} catch (error) {
		if (isMissingTableError(error) || isMissingColumnError(error) || error instanceof TypeError) return null;
		throw error;
	}
}

function eventFieldsChanged(before: NormalizedEvent, after: NormalizedEvent): boolean {
	return before.title !== after.title
		|| before.description !== after.description
		|| before.location !== after.location
		|| before.startsAt.getTime() !== after.startsAt.getTime()
		|| before.endsAt.getTime() !== after.endsAt.getTime()
		|| before.allDay !== after.allDay
		|| (before.timeZone ?? null) !== (after.timeZone ?? null)
		|| before.repeat !== after.repeat
		|| JSON.stringify(before.repeatDays) !== JSON.stringify(after.repeatDays)
		|| before.repeatAnchorDay !== after.repeatAnchorDay
		|| (before.repeatUntil?.getTime() ?? null) !== (after.repeatUntil?.getTime() ?? null)
		|| before.repeatInterval !== after.repeatInterval
		|| before.repeatWeekday !== after.repeatWeekday
		|| before.repeatWeek !== after.repeatWeek
		|| (before.rrule ?? null) !== (after.rrule ?? null)
		|| before.reminderMinutes !== after.reminderMinutes
		|| (before.organizerRaw?.toLowerCase() ?? null) !== (after.organizerRaw?.toLowerCase() ?? null)
		|| (before.eventStatus ?? null) !== (after.eventStatus ?? null);
}

function excludedAdded(before: NormalizedEvent, after: NormalizedEvent): number[] {
	const prior = new Set(before.excluded);
	return after.excluded.filter((value) => !prior.has(value));
}

function excludedRemoved(before: NormalizedEvent, after: NormalizedEvent): number[] {
	const next = new Set(after.excluded);
	return before.excluded.filter((value) => !next.has(value));
}

/** Whether `occurrenceMs` is a real occurrence of the rule; a removed override that is not was an added instance. */
function isRuleOccurrence(norm: NormalizedEvent, occurrenceMs: number): boolean {
	try {
		const result = expandEvent({
			startsAt: norm.startsAt,
			endsAt: norm.endsAt,
			timeZone: norm.timeZone,
			repeat: norm.repeat,
			rrule: norm.rrule,
			repeatDays: JSON.stringify(norm.repeatDays),
			repeatAnchorDay: norm.repeatAnchorDay,
			repeatUntil: norm.repeatUntil,
			repeatInterval: norm.repeatInterval,
			repeatWeekday: norm.repeatWeekday,
			repeatWeek: norm.repeatWeek,
			excludedOccurrences: JSON.stringify(norm.excluded),
		}, new Date(occurrenceMs), new Date(occurrenceMs + 1), 2);
		return result.starts.some((start) => start.getTime() === occurrenceMs);
	} catch {
		return true;
	}
}

function ownStatus(norm: NormalizedEvent, own: Set<string>, organizerLower: string): { participant: NormalizedParticipant | null; status: string } {
	const candidates = participantList(norm).filter((participant) => participant.address && own.has(participant.address.toLowerCase()) && participant.address.toLowerCase() !== organizerLower);
	const participant = candidates.find((entry) => entry.status !== "needs-action") ?? candidates[0] ?? null;
	const partStatus = participant?.status ?? null;
	const response = norm.responseStatus;
	let status = "needs-action";
	if (partStatus && partStatus !== "needs-action") status = partStatus;
	else if (response && response !== "needs-action") status = response;
	else if (partStatus) status = partStatus;
	else if (response) status = response;
	return { participant, status };
}

function overrideParticipants(override: NormalizedOverride | undefined, master: Map<string, NormalizedParticipant>): Map<string, NormalizedParticipant> | null {
	if (!override) return null;
	if (!override.participants) return master;
	const merged = new Map(master);
	for (const [key, participant] of override.participants) merged.set(key, participant);
	return merged;
}

function overrideOwnStatus(override: NormalizedOverride | undefined, master: Map<string, NormalizedParticipant>, own: Set<string>, organizerLower: string): string {
	const participants = overrideParticipants(override, master);
	if (!participants) return "needs-action";
	const candidate = [...participants.values()].find((participant) => participant.address && own.has(participant.address.toLowerCase()) && participant.address.toLowerCase() !== organizerLower);
	return candidate?.status ?? "needs-action";
}

function sequenceUpdateStatement(db: AppDatabase, userId: string, eventId: string, sequence: number): unknown {
	return db.update(calendarEvents).set({ eventSequence: sequence }).where(and(eq(calendarEvents.id, eventId), eq(calendarEvents.userId, userId)));
}

function emptyPlan(): SchedulingPlan {
	return { ok: true, planId: encodeOutboxPlanId({ ids: [] }), statements: [], sequences: {}, messageCount: 0 };
}

/** Hash of the meaningful mail content, without the volatile DTSTAMP line so identical content keeps one key. */
async function schedulingContentHash(spec: { method: string; subject: string; textBody: string; icsBody: string }): Promise<string> {
	const stableIcs = spec.icsBody.replace(/^DTSTAMP:[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*\r?\n/gmi, "");
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([spec.method, spec.subject, spec.textBody, stableIcs])));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Plans scheduling for all changes of one write before the caller commits. Builds the outbox rows and
 * sequence updates as statements for the caller's batch, or returns the per-object SetError refusal.
 */
export async function planScheduling(input: SchedulingInput): Promise<SchedulingPlan | SchedulingRefusal> {
	if (!Array.isArray(input.changes) || input.changes.length === 0) return emptyPlan();
	if (!input.env) throw new Error("planScheduling needs the request environment");
	const env = input.env;
	const db = getDb(env);
	const now = input.now instanceof Date ? input.now : new Date();
	const send = input.sendSchedulingMessages === true;
	const own = await loadOwnAddresses(db, input.userId, input.ownAddresses);
	const organizerOverrideLower = input.from?.trim().toLowerCase();
	if (organizerOverrideLower) own.add(organizerOverrideLower);
	const ready = send ? await calendarSchemaReady(env) : false;
	const v2 = ready ? await outboxColumnsReady(db) : false;
	const allowedMailboxes = Array.isArray(input.allowedMailboxIds) ? new Set(input.allowedMailboxIds) : null;
	const mailboxAllowed = (mailboxId: string | null) => !allowedMailboxes || (!!mailboxId && allowedMailboxes.has(mailboxId));

	const drafts = new Map<string, OutboxDraft>();
	const statements: unknown[] = [];
	const sequences: Record<string, number> = {};
	const icloudMeta: Record<string, ICloudDeliveryMeta> = {};
	const sentUidUpdates = new Map<string, string>();
	const existingOutboxGroups = new Map<string, { maxRevision: number; ids: Set<string> }>();
	const outboxGroupKey = (eventId: string, uid: string, method: string, recipient: string, recurrenceId: string, sequence: number) =>
		[eventId, uid, method, recipient.trim().toLowerCase(), recurrenceId, String(sequence)].join("\u0000");
	if (ready && v2) {
		const eventIds = [...new Set(input.changes.flatMap((change) => [
			change.eventId,
			change.before?.id ?? "",
			change.after?.id ?? "",
			...(change.messages ?? []).map((message) => message.eventId),
		]).filter(Boolean))];
		for (let index = 0; index < eventIds.length; index += 80) {
			const part = eventIds.slice(index, index + 80);
			const existingRows = await db.select({
				id: calendarItipOutbox.id,
				eventId: calendarItipOutbox.eventId,
				uid: calendarItipOutbox.uid,
				method: calendarItipOutbox.method,
				recipient: calendarItipOutbox.recipient,
				recurrenceId: calendarItipOutbox.recurrenceId,
				sequence: calendarItipOutbox.sequence,
				revision: calendarItipOutbox.revision,
			}).from(calendarItipOutbox).where(and(eq(calendarItipOutbox.userId, input.userId), inArray(calendarItipOutbox.eventId, part)));
			for (const row of existingRows) {
				const key = outboxGroupKey(row.eventId, row.uid, row.method, row.recipient, row.recurrenceId, row.sequence);
				const group = existingOutboxGroups.get(key) ?? { maxRevision: 0, ids: new Set<string>() };
				group.maxRevision = Math.max(group.maxRevision, row.revision ?? 0);
				group.ids.add(row.id);
				existingOutboxGroups.set(key, group);
			}
		}
	}

	const refuse = (changeIndex: number, eventId: string, description: string, type: SchedulingRefusal["setError"]["type"] = "noSupportedScheduleMethods"): SchedulingRefusal => ({
		ok: false,
		eventId,
		changeIndex,
		setError: { type, description },
	});

	const addDraft = async (spec: {
		eventId: string; uid: string; method: string; recipient: string; sequence: number; revision?: number;
		recurrenceId?: string | number | Date | null; mailboxId: string | null; fromAddress: string | null;
		subject: string; textBody: string; icsBody: string;
	}): Promise<OutboxDraft> => {
		const rec = recurrenceKey(spec.recurrenceId);
		const contentHash = await schedulingContentHash(spec);
		const contentId = await outboxContentId(input.userId, spec.eventId, spec.subject, spec.textBody, spec.icsBody);
		const groupKey = outboxGroupKey(spec.eventId, spec.uid, spec.method, spec.recipient, rec, spec.sequence);
		let revision = 0;
		if (v2) {
			const group = existingOutboxGroups.get(groupKey);
			if (typeof spec.revision === "number" && spec.revision >= 0) {
				revision = spec.revision;
			} else if (group) {
				const candidate = await calendarOutboxId({ eventId: spec.eventId, uid: spec.uid, method: spec.method, recipient: spec.recipient, recurrenceId: rec, sequence: spec.sequence, contentHash, revision: group.maxRevision });
				revision = group.ids.has(candidate) ? group.maxRevision : group.maxRevision + 1;
			}
		}
		const id = await calendarOutboxId({ eventId: spec.eventId, uid: spec.uid, method: spec.method, recipient: spec.recipient, recurrenceId: rec, sequence: spec.sequence, contentHash, revision: v2 ? revision : 0 });
		if (!drafts.has(id)) {
			if (v2) {
				const group = existingOutboxGroups.get(groupKey) ?? { maxRevision: 0, ids: new Set<string>() };
				group.maxRevision = Math.max(group.maxRevision, revision);
				group.ids.add(id);
				existingOutboxGroups.set(groupKey, group);
			}
			if (spec.method !== "REPLY") sentUidUpdates.set(spec.eventId, spec.uid);
			drafts.set(id, {
				id,
				userId: input.userId,
				eventId: spec.eventId,
				uid: spec.uid,
				method: spec.method,
				recipient: spec.recipient,
				recurrenceId: rec,
				sequence: spec.sequence,
				revision: v2 ? revision : 0,
				contentId,
				mailboxId: spec.mailboxId,
				fromAddress: spec.fromAddress,
				subject: spec.subject,
				textBody: spec.textBody,
				icsBody: spec.icsBody,
			});
		}
		return drafts.get(id)!;
	};

	const planManualMessages = async (change: SchedulingChange, changeIndex: number, ownSet: Set<string>, changeFrom: string | null): Promise<SchedulingRefusal | null> => {
		for (const message of change.messages ?? []) {
			const organizerLower = (message.fromAddress ?? changeFrom ?? change.after?.organizer ?? change.before?.organizer ?? "").trim().toLowerCase();
			const recipients = filterRecipients(message.recipients, ownSet, organizerLower);
			if (send && recipients.invalid) return refuse(changeIndex, change.eventId, "A recipient has no sendable calendarAddress");
			const mailboxId = await resolveMailboxId(db, input.userId, message.fromAddress ?? changeFrom, message.mailboxId ?? input.mailboxId ?? change.after?.mailboxId ?? change.before?.mailboxId ?? null);
			if (send && recipients.recipients.length > 0 && !mailboxAllowed(mailboxId)) return refuse(changeIndex, change.eventId, "Sending invitations requires permission for this mailbox", "forbidden");
			const fromAddress = message.fromAddress ?? changeFrom ?? change.after?.fromAddress ?? change.after?.organizer ?? change.before?.fromAddress ?? change.before?.organizer ?? null;
			if (!send) continue;
			for (const recipient of recipients.recipients) {
				const draft = await addDraft({
					eventId: message.eventId,
					uid: message.uid,
					method: message.method,
					recipient,
					sequence: message.sequence,
					revision: message.revision,
					recurrenceId: message.recurrenceId,
					mailboxId,
					fromAddress,
					subject: message.subject,
					textBody: message.text,
					icsBody: message.ics,
				});
				if (message.method === "REPLY") {
					icloudMeta[draft.id] = { inviteMessageId: change.after?.inviteMessageId ?? change.before?.inviteMessageId ?? null };
				}
			}
		}
		return null;
	};

	for (let changeIndex = 0; changeIndex < input.changes.length; changeIndex++) {
		const change = input.changes[changeIndex];
		const eventId = change.eventId || change.after?.id || change.before?.id || "";
		if (!eventId) continue;
		const before = change.before ? normalizeState({ ...change.before, id: change.before.id || eventId }) : null;
		const after = change.after ? normalizeState({ ...change.after, id: change.after.id || eventId }) : null;
		// The UID guests already got stays the event UID in every later mail (imported, CalDAV, <id>@mailflare).
		const sentUid = send && before
			? (v2 ? await calendarStoredSentUid(db, input.userId, eventId) : null) ?? await previousCalendarOutboxUid(db, input.userId, eventId)
			: null;
		const effectiveUid = sentUid ?? before?.uid ?? after?.uid ?? defaultCalendarUid(eventId);

		const changeOrganizerLower = (after?.organizerRaw ?? before?.organizerRaw ?? input.from ?? "").replace(/^mailto:/i, "").trim().toLowerCase();
		const changeFrom = asNullableString(change.after?.fromAddress ?? change.before?.fromAddress ?? input.from);
		const excludedAddresses = new Set(own);
		if (changeOrganizerLower) excludedAddresses.add(changeOrganizerLower);
		if (changeFrom) excludedAddresses.add(changeFrom.toLowerCase());

		if (change.messages && change.messages.length) {
			if (after) sequences[eventId] = asSequence(change.after?.eventSequence) ?? before?.eventSequence ?? 0;
			if (before && after) {
				const beforeSeq = before.eventSequence;
				const afterSeq = asSequence(change.after?.eventSequence) ?? beforeSeq;
				const sequence = afterSeq > beforeSeq ? afterSeq : beforeSeq + 1;
				sequences[eventId] = sequence;
				if (afterSeq !== sequence) statements.push(sequenceUpdateStatement(db, input.userId, eventId, sequence));
			}
			const refusal = await planManualMessages(change, changeIndex, excludedAddresses, changeFrom);
			if (refusal) return refusal;
			continue;
		}

		const beforeSeq = before?.eventSequence ?? 0;
		const originState = after ?? before!;
		const isOrigin = calendarEventIsOrigin({
			id: eventId,
			organizer: before?.organizerRaw ?? after?.organizerRaw ?? null,
			responseStatus: before?.responseStatus ?? after?.responseStatus ?? null,
			inviteMessageId: before?.inviteMessageId ?? after?.inviteMessageId ?? null,
			attendees: participantList(originState).map((participant) => participant.address).filter((address): address is string => !!address),
		}, own);
		const organizerAddress = before?.organizerRaw ?? after?.organizerRaw ?? null;
		const organizerValid = singleCalendarAddress(organizerAddress);
		const organizerLower = organizerValid?.toLowerCase() ?? "";
		const effectiveOrganizer = isOrigin
			? singleCalendarAddress(organizerAddress) ?? singleCalendarAddress(changeFrom) ?? null
			: organizerValid;

		/* ---------- non-origin (received invitation): own RSVP changes send REPLY to the organizer ---------- */
		if (!isOrigin) {
			const stateBefore = before ?? after!;
			const stateAfter = after ?? before!;
			const beforeOwn = ownStatus(stateBefore, own, organizerLower);
			const afterOwn = ownStatus(stateAfter, own, organizerLower);
			const inviteSequence = stateBefore.inviteSequence ?? stateAfter.inviteSequence ?? 0;
			sequences[eventId] = beforeSeq;
			if (!send) continue;
			const replies: { recurrenceId: Date | null; response: "accepted" | "tentative" | "declined"; override?: NormalizedOverride }[] = [];
			if (change.action === "destroy" && before) {
				if (beforeOwn.status !== "needs-action") replies.push({ recurrenceId: null, response: "declined" });
			} else if (before && after && eventId && change.action === "update") {
				const baseBefore = ownStatus(before, own, organizerLower).status;
				const baseAfter = ownStatus(after, own, organizerLower).status;
				if ((baseAfter === "accepted" || baseAfter === "tentative" || baseAfter === "declined") && baseAfter !== baseBefore) {
					replies.push({ recurrenceId: null, response: baseAfter });
				}
				for (const [key, afterOverride] of after.overrides) {
					const beforeOverride = before.overrides.get(key);
					const statusAfter = overrideOwnStatus(afterOverride, after.participants, own, organizerLower);
					const statusBefore = overrideOwnStatus(beforeOverride, before.participants, own, organizerLower);
					if ((statusAfter === "accepted" || statusAfter === "tentative" || statusAfter === "declined") && statusAfter !== statusBefore) {
						replies.push({ recurrenceId: new Date(key), response: statusAfter, override: afterOverride });
					}
				}
			}
			if (!replies.length) continue;
			const organizer = singleCalendarAddress(organizerAddress);
			if (!organizer) return refuse(changeIndex, eventId, "No valid organizer address for the reply");
			const masterAttendee = stateAfter.participants.get(afterOwn.participant?.key ?? "") ?? stateBefore.participants.get(beforeOwn.participant?.key ?? "") ?? null;
			const masterAttendeeAddress = masterAttendee?.address && singleCalendarAddress(masterAttendee.address);
			for (const reply of replies) {
				const ownOverride = reply.override?.participants
					? [...reply.override.participants.values()].find((participant) => participant.address && own.has(participant.address.toLowerCase()) && participant.address.toLowerCase() !== organizerLower)
					: null;
				const attendeeAddress = (ownOverride?.address && singleCalendarAddress(ownOverride.address)) ?? masterAttendeeAddress;
				if (!attendeeAddress) return refuse(changeIndex, eventId, "No invited attendee address for the reply");
				const mailboxId = await resolveMailboxId(db, input.userId, attendeeAddress, reply.override?.mailboxId ?? stateAfter.mailboxId ?? stateBefore.mailboxId ?? input.mailboxId ?? null);
				if (!mailboxAllowed(mailboxId)) return refuse(changeIndex, eventId, "Sending invitations requires permission for this mailbox", "forbidden");
				const startsAt = reply.override?.startsAt ?? reply.recurrenceId ?? stateAfter.startsAt;
				const iCloud = isICloudOrganizer(organizer);
				const replyToken = iCloud ? organizer.slice(0, organizer.lastIndexOf("@")) : null;
				// Mask the relay address BEFORE folding: a folded 75-octet line would hide most of the token
				// from the post-fold pattern and leave it in ics_body.
				const replyOrganizer = iCloud ? "[masked]@imip.me.com" : organizer;
				const mail = buildItipReplyMail({
					uid: effectiveUid,
					title: reply.override?.title ?? stateAfter.title,
					startsAt,
					allDay: stateAfter.allDay,
					timeZone: stateAfter.timeZone,
					recurrenceId: reply.recurrenceId,
					sequence: inviteSequence,
					organizer: replyOrganizer,
					attendee: attendeeAddress,
					response: reply.response,
				});
				const draft = await addDraft({
					eventId,
					uid: effectiveUid,
					method: "REPLY",
					// iCloud's relay address is itself the secret token: never write it into an outbox row.
					recipient: iCloud ? "[masked]@imip.me.com" : organizer,
					sequence: inviteSequence,
					recurrenceId: reply.recurrenceId,
					mailboxId,
					fromAddress: attendeeAddress,
					subject: mail.subject,
					textBody: mail.text,
					icsBody: iCloud ? maskICloudSecret(mail.ics, replyToken) : mail.ics,
				});
				icloudMeta[draft.id] = {
					inviteMessageId: stateAfter.inviteMessageId ?? stateBefore.inviteMessageId ?? null,
					response: reply.response,
					readFirst: false,
				};
			}
			continue;
		}

		/* ---------- origin: create / update / destroy ---------- */
		if (change.action === "create" || (!before && after)) {
			const state = after!;
			const explicitSeq = asSequence(change.after?.eventSequence);
			const finalSeq = explicitSeq ?? 0;
			sequences[eventId] = finalSeq;
			if (!send || state.isDraft) continue;
			const sanitizedOrganizer = effectiveOrganizer ?? singleCalendarAddress(changeFrom);
			const organizerL = sanitizedOrganizer?.toLowerCase() ?? organizerLower;
			const { recipients, invalid } = recipientsFor(state, excludedAddresses, organizerL);
			if (invalid) return refuse(changeIndex, eventId, "A participant has no sendable calendarAddress");
			if (!recipients.length) continue;
			const mailboxId = await resolveMailboxId(db, input.userId, changeFrom ?? sanitizedOrganizer, state.mailboxId ?? input.mailboxId ?? null);
			if (!mailboxAllowed(mailboxId)) return refuse(changeIndex, eventId, "Sending invitations requires permission for this mailbox", "forbidden");
			const ics = decodeIcs(buildItipInvitationIcs({
				event: itipEvent(state, sanitizedOrganizer),
				method: "REQUEST",
				sequence: finalSeq,
				attendees: recipients.map((participant) => participant.address!),
				organizer: sanitizedOrganizer,
			}));
			const texts = invitationMailTexts("create", state.title, state.description);
			for (const recipient of recipients) {
				await addDraft({
					eventId, uid: effectiveUid, method: "REQUEST", recipient: recipient.address!, sequence: finalSeq,
					recurrenceId: "", mailboxId, fromAddress: changeFrom ?? sanitizedOrganizer, subject: texts.subject, textBody: texts.text, icsBody: ics,
				});
			}
			continue;
		}

		if (change.action === "destroy" || (!after && before)) {
			const state = before!;
			const cancelSeq = state.eventSequence + 1;
			sequences[eventId] = cancelSeq;
			if (!send || state.isDraft) continue;
			const sanitizedOrganizer = effectiveOrganizer ?? singleCalendarAddress(changeFrom);
			const organizerL = sanitizedOrganizer?.toLowerCase() ?? organizerLower;
			const { recipients, invalid } = recipientsFor(state, excludedAddresses, organizerL);
			if (invalid) return refuse(changeIndex, eventId, "A participant has no sendable calendarAddress");
			if (!recipients.length) continue;
			const mailboxId = await resolveMailboxId(db, input.userId, changeFrom ?? sanitizedOrganizer, state.mailboxId ?? input.mailboxId ?? null);
			if (!mailboxAllowed(mailboxId)) return refuse(changeIndex, eventId, "Sending invitations requires permission for this mailbox", "forbidden");
			const ics = decodeIcs(buildItipInvitationIcs({
				event: itipEvent(state, sanitizedOrganizer),
				method: "CANCEL",
				sequence: cancelSeq,
				attendees: recipients.map((participant) => participant.address!),
				organizer: sanitizedOrganizer,
				includeOverrides: false,
			}));
			const texts = cancellationMailTexts(state.title);
			for (const recipient of recipients) {
				await addDraft({
					eventId, uid: effectiveUid, method: "CANCEL", recipient: recipient.address!, sequence: cancelSeq,
					recurrenceId: "", mailboxId, fromAddress: changeFrom ?? sanitizedOrganizer, subject: texts.subject, textBody: texts.text, icsBody: ics,
				});
			}
			continue;
		}

		if (before && after) {
			const explicitAfterSeq = asSequence(change.after?.eventSequence);
			const explicitGreater = explicitAfterSeq !== null && explicitAfterSeq > before.eventSequence;
			const fieldsChanged = eventFieldsChanged(before, after);
			const addedExcluded = excludedAdded(before, after);
			const removedExcluded = excludedRemoved(before, after);
			const addedOverrides = [...after.overrides.keys()].filter((key) => !before.overrides.has(key));
			const removedOverrides = [...before.overrides.keys()].filter((key) => !after.overrides.has(key));
			const changedOverrides = [...after.overrides.entries()].filter(([key, value]) => before.overrides.has(key) && before.overrides.get(key)!.signature !== value.signature).map(([key]) => key);
			const overridesAddedOrChanged = [...new Set([...addedOverrides, ...changedOverrides])];
			const removedAddedInstances = removedOverrides.filter((key) => !before.excluded.includes(key) && !isRuleOccurrence(before, key));
			const removedAddedSet = new Set(removedAddedInstances);
			const removedRuleOverrides = removedOverrides.filter((key) => !removedAddedSet.has(key));
			const sanitizedOrganizer = effectiveOrganizer ?? singleCalendarAddress(changeFrom);
			const organizerL = sanitizedOrganizer?.toLowerCase() ?? organizerLower;
			const beforeRecipients = recipientsFor(before, excludedAddresses, organizerL);
			const afterRecipients = recipientsFor(after, excludedAddresses, organizerL);
			const beforeByLower = new Map(beforeRecipients.recipients.map((participant) => [participant.address!.toLowerCase(), participant]));
			const afterByLower = new Map(afterRecipients.recipients.map((participant) => [participant.address!.toLowerCase(), participant]));
			const addedRecipients = afterRecipients.recipients.filter((participant) => !beforeByLower.has(participant.address!.toLowerCase()));
			const removedRecipients = beforeRecipients.recipients.filter((participant) => !afterByLower.has(participant.address!.toLowerCase()));
			const statusChanged = [...afterByLower.entries()].some(([lower, participant]) => {
				const prior = beforeByLower.get(lower);
				return prior !== undefined && prior.status !== participant.status;
			});
			const participantsChanged = addedRecipients.length > 0 || removedRecipients.length > 0 || statusChanged;
			const draftFlip = before.isDraft && !after.isDraft;
			const contentChanged = fieldsChanged || addedExcluded.length > 0 || removedExcluded.length > 0 || addedOverrides.length > 0 || changedOverrides.length > 0 || removedOverrides.length > 0 || participantsChanged;
			let finalSeq = before.eventSequence;
			if (contentChanged || explicitGreater) finalSeq = explicitGreater ? explicitAfterSeq! : before.eventSequence + 1;
			sequences[eventId] = finalSeq;
			const afterSeqValue = explicitAfterSeq ?? before.eventSequence;
			if (finalSeq !== afterSeqValue) statements.push(sequenceUpdateStatement(db, input.userId, eventId, finalSeq));
			if (!send || after.isDraft) continue;
			const mailDue = contentChanged || draftFlip || explicitGreater;
			if (!mailDue) continue;
			if (afterRecipients.invalid || (removedRecipients.length > 0 && beforeRecipients.invalid)) {
				return refuse(changeIndex, eventId, "A participant has no sendable calendarAddress");
			}
			const mailboxId = await resolveMailboxId(db, input.userId, changeFrom ?? sanitizedOrganizer, after.mailboxId ?? before.mailboxId ?? input.mailboxId ?? null);
			if (!mailboxAllowed(mailboxId)) return refuse(changeIndex, eventId, "Sending invitations requires permission for this mailbox", "forbidden");
			const fromAddress = changeFrom ?? sanitizedOrganizer;
			const afterWithUid: NormalizedEvent = { ...after, uid: effectiveUid };
			const seriesRequestDue = fieldsChanged || removedExcluded.length > 0 || overridesAddedOrChanged.length > 0 || removedRuleOverrides.length > 0 || statusChanged || draftFlip || (explicitGreater && addedRecipients.length === 0 && removedRecipients.length === 0 && addedExcluded.length === 0);
			const buildBaseRequest = async (targets: NormalizedParticipant[], kind: "create" | "update") => {
				const ics = decodeIcs(buildItipInvitationIcs({
					event: itipEvent(afterWithUid, sanitizedOrganizer),
					method: "REQUEST",
					sequence: finalSeq,
					attendees: afterRecipients.recipients.map((participant) => participant.address!),
					organizer: sanitizedOrganizer,
				}));
				const texts = invitationMailTexts(kind, after.title, after.description);
				for (const recipient of targets) {
					await addDraft({
						eventId, uid: effectiveUid, method: "REQUEST", recipient: recipient.address!, sequence: finalSeq,
						recurrenceId: "", mailboxId, fromAddress, subject: texts.subject, textBody: texts.text, icsBody: ics,
					});
				}
			};
			const buildRemovedCancel = async (recipients: NormalizedParticipant[]) => {
				if (!recipients.length) return;
				const ics = decodeIcs(buildItipInvitationIcs({
					event: itipEvent(afterWithUid, sanitizedOrganizer),
					method: "CANCEL",
					sequence: finalSeq,
					attendees: recipients.map((participant) => participant.address!),
					organizer: sanitizedOrganizer,
					includeOverrides: false,
				}));
				const texts = cancellationMailTexts(after.title);
				for (const recipient of recipients) {
					await addDraft({
						eventId, uid: effectiveUid, method: "CANCEL", recipient: recipient.address!, sequence: finalSeq,
						recurrenceId: "", mailboxId, fromAddress, subject: texts.subject, textBody: texts.text, icsBody: ics,
					});
				}
			};
			const buildOccurrenceCancel = async (occurrenceKey: number, targets: NormalizedParticipant[]) => {
				if (!targets.length) return;
				const duration = Math.max(0, after.endsAt.getTime() - after.startsAt.getTime());
				const beforeOverride = before.overrides.get(occurrenceKey);
				const afterOverride = after.overrides.get(occurrenceKey);
				const startsAt = beforeOverride?.startsAt ?? afterOverride?.startsAt ?? new Date(occurrenceKey);
				const endsAt = beforeOverride?.endsAt ?? afterOverride?.endsAt ?? new Date(startsAt.getTime() + duration);
				const occurrence: ItipOccurrence = { recurrenceId: new Date(occurrenceKey), startsAt, endsAt };
				const ics = decodeIcs(buildItipInvitationIcs({
					event: itipEvent(afterWithUid, sanitizedOrganizer),
					method: "CANCEL",
					sequence: finalSeq,
					attendees: afterRecipients.recipients.map((participant) => participant.address!),
					organizer: sanitizedOrganizer,
					occurrence,
				}));
				const texts = cancellationMailTexts(after.title);
				for (const recipient of targets) {
					await addDraft({
						eventId, uid: effectiveUid, method: "CANCEL", recipient: recipient.address!, sequence: finalSeq,
						recurrenceId: occurrenceKey, mailboxId, fromAddress, subject: texts.subject, textBody: texts.text, icsBody: ics,
					});
				}
			};
			if (seriesRequestDue) {
				await buildBaseRequest(afterRecipients.recipients, before.isDraft ? "create" : "update");
				await buildRemovedCancel(removedRecipients);
			} else {
				// Added guests get the series invitation (not a CANCEL for an excluded occurrence); removed guests
				// get their own cancellation; existing guests get the occurrence CANCEL.
				if (addedRecipients.length > 0) await buildBaseRequest(addedRecipients, "create");
				await buildRemovedCancel(removedRecipients);
				const occurrenceCancels = [...new Set([...addedExcluded, ...removedAddedInstances])].sort((a, b) => a - b);
				if (occurrenceCancels.length > 0) {
					const addedLower = new Set(addedRecipients.map((participant) => participant.address!.toLowerCase()));
					const existingRecipients = afterRecipients.recipients.filter((participant) => !addedLower.has(participant.address!.toLowerCase()));
					for (const occurrenceKey of occurrenceCancels) await buildOccurrenceCancel(occurrenceKey, existingRecipients);
				}
			}
		}
	}

	if (!send) {
		return { ok: true, planId: encodeOutboxPlanId({ ids: [] }), statements, sequences, messageCount: 0 };
	}
	const rows = [...drafts.values()];
	const payload: OutboxPlanPayload = {
		ids: rows.map((row) => row.id),
		...(input.locale ? { locale: input.locale } : {}),
		...(input.timeZone ?? input.changes[0]?.after?.timeZone ?? input.changes[0]?.before?.timeZone ? { timeZone: input.timeZone ?? input.changes[0]?.after?.timeZone ?? input.changes[0]?.before?.timeZone ?? undefined } : {}),
		...(Object.keys(icloudMeta).length ? { icloud: icloudMeta } : {}),
	};
	const planId = encodeOutboxPlanId(payload);
	if (rows.length) {
		if (ready && v2) {
			// Newer rows supersede older pending rows (equal/higher sequence), content is stored once per change,
			// then all rows insert in multi-row statements within 100 bound parameters.
			statements.push(...outboxSupersedeStatements(db, rows, true));
			statements.push(...outboxContentStatements(db, rows, now));
			statements.push(...outboxInsertStatements(db, rows, now, true));
		} else {
			// Until migration 0004 is fully applied (including a failed 0004), keep plans in memory and deliver from there.
			storeFallbackOutboxPlan(planId, rows);
		}
	}
	if (rows.length && ready && v2) {
		for (const [eventId, uid] of sentUidUpdates) {
			statements.push(db.update(calendarEvents).set({ sentUid: uid }).where(and(eq(calendarEvents.id, eventId), eq(calendarEvents.userId, input.userId))));
		}
	}
	return { ok: true, planId, statements, sequences, messageCount: rows.length };
}

/** Runs the plan's sequence/outbox statements (in one batch) and delivers the planned mail. */
export async function commitSchedulingPlan(env: CloudflareEnv, plan: SchedulingPlan): Promise<SchedulingDeliveryResult> {
	if (plan.statements.length) await getDb(env).batch(plan.statements as never);
	if (plan.messageCount === 0) return { planId: plan.planId, delivered: [], failed: [] };
	return deliverScheduling(env, plan.planId);
}

/** Delivers the outbox rows committed with a plan; failures stay stored for the retry job. */
export async function deliverScheduling(env: CloudflareEnv, planId: string, options: SchedulingDeliveryOptions = {}): Promise<SchedulingDeliveryResult> {
	if (!decodeOutboxPlanId(planId)) return { planId, delivered: [], failed: [] };
	return deliverOutboxPlan(env, planId, options);
}
