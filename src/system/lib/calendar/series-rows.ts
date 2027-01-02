import { and, eq, gte, isNotNull, or } from "drizzle-orm";
import type { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEventOverrides, calendarEvents, calendarOccurrenceResponses } from "@mailflare/plugin-sdk/host/db/schema";
import { buildParticipantsJson, calendarEventColumns, calendarMultipleReady, calendarSchemaReady, defaultCalendarUid } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { effectiveCalendarId } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { davColorNameFor } from "@mailflare/plugin-sdk/host/lib/calendar/colors";
import { parseIcsDate } from "@mailflare/plugin-sdk/host/lib/calendar/invite";
import { listOwnAddresses } from "@mailflare/plugin-sdk/host/lib/calendar/invite-store";
import { insertCalendarEvent, updateCalendarEvent } from "@mailflare/plugin-sdk/host/lib/calendar/write-service";
import { isMissingColumnError, isMissingTableError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { calendarEventToJscalendar, jscalendarToIcalendar } from "./jscalendar";
import { firstRawProp, makeRawProp, parseRawCalendar, rawChildren, replaceRawProps, serializeRawCalendar } from "./jscalendar-ical";
import type { CalendarEventRow, CalendarEventOverrideRow, CalendarOccurrenceResponseRow } from "./jscalendar-types";

type Db = ReturnType<typeof getDb>;
type CalendarEventDbRow = typeof calendarEvents.$inferSelect;
type DavOverridePlan = {
	row: CalendarEventDbRow;
	occurrenceMs: number;
	startsAt: Date;
	endsAt: Date;
	statuses: Map<string, string>;
	representable: boolean;
	nativeId: string;
};
type MasterParticipant = { id: string; participant: Record<string, unknown> };

const RESPONSE_STATUSES = new Set(["needs-action", "accepted", "tentative", "declined", "delegated"]);

function parseJsonValue(value: unknown): unknown {
	if (typeof value !== "string") return value ?? null;
	try { return JSON.parse(value); } catch { return value; }
}

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function participantMap(value: unknown): Record<string, Record<string, unknown>> {
	const parsed = parseJsonValue(value);
	const out: Record<string, Record<string, unknown>> = {};
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
	for (const [id, raw] of Object.entries(parsed as Record<string, unknown>)) {
		if (raw && typeof raw === "object" && !Array.isArray(raw)) out[id] = raw as Record<string, unknown>;
	}
	return out;
}

function addressOf(value: unknown): string {
	const raw = typeof value === "string" ? value.trim() : "";
	if (!raw) return "";
	return raw.replace(/^mailto:/i, "").trim().toLowerCase();
}

function participantIdentity(participant: Record<string, unknown>): string {
	return addressOf(participant.email) || addressOf(participant.calendarAddress);
}

function participantStatus(participant: Record<string, unknown>): string | null {
	const raw = typeof participant.participationStatus === "string" ? participant.participationStatus.trim().toLowerCase() : "";
	return RESPONSE_STATUSES.has(raw) ? raw : null;
}

function participantFieldsDiffer(override: Record<string, unknown>, master: Record<string, unknown>): boolean {
	for (const [key, value] of Object.entries(override)) {
		if (key === "participationStatus" || value === undefined) continue;
		if (stableJson(value) !== stableJson(master[key])) return true;
	}
	return false;
}

function masterParticipantMap(insertValues: Record<string, unknown>): Map<string, MasterParticipant> {
	let participants = participantMap(insertValues.participants);
	if (!Object.keys(participants).length && (insertValues.organizer || insertValues.attendees)) {
		participants = participantMap(buildParticipantsJson({
			organizer: (insertValues.organizer as string | null | undefined) ?? null,
			attendees: insertValues.attendees as string | readonly string[] | undefined,
			attendeeResponses: (insertValues.attendeeResponses as string | null | undefined) ?? null,
			existing: null,
		}));
	}
	const byIdentity = new Map<string, MasterParticipant>();
	for (const [id, participant] of Object.entries(participants)) {
		const identity = participantIdentity(participant);
		if (identity && !byIdentity.has(identity)) byIdentity.set(identity, { id, participant });
	}
	return byIdentity;
}

function normalizedResponseStatus(value: unknown): string | null {
	const status = typeof value === "string" ? value.trim().toLowerCase() : "";
	if (status === "accepted" || status === "tentative" || status === "declined" || status === "cancelled") return status;
	return null;
}

function normalizedEventStatus(value: unknown): string {
	const status = typeof value === "string" ? value.trim().toLowerCase() : "";
	return status || "confirmed";
}

function normalizedAlerts(value: unknown): unknown {
	const parsed = parseJsonValue(value);
	return parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed as object).length ? parsed : null;
}

function normalizedExtra(value: unknown): unknown {
	const parsed = parseJsonValue(value);
	return parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed as object).length ? parsed : null;
}

function labelledValue(value: unknown, fallback: string): string {
	const text = typeof value === "string" ? value.trim().toLowerCase() : "";
	return text || fallback;
}

function eventOwnColor(row: CalendarEventDbRow): string | null {
	if (typeof row.color !== "string") return null;
	const legacyChosen = !!row.color.trim() && row.color.trim().toLowerCase() !== "blue" && row.color.trim().toLowerCase() !== "#2563eb";
	if (row.useCalendarColor === false || (row.useCalendarColor === undefined && legacyChosen)) return davColorNameFor(row.color);
	return null;
}

function rowDefaults(row: Partial<CalendarEventDbRow>, fallback: { userId: string; now: Date }): CalendarEventDbRow {
	return {
		id: row.id ?? "", userId: row.userId ?? fallback.userId, mailboxId: row.mailboxId ?? null,
		title: row.title ?? "", description: row.description ?? "", location: row.location ?? "",
		attendees: row.attendees ?? "[]", attendeeResponses: row.attendeeResponses ?? null,
		color: row.color ?? "blue", repeat: row.repeat ?? "none", repeatDays: row.repeatDays ?? "[]",
		repeatAnchorDay: row.repeatAnchorDay ?? null, repeatUntil: row.repeatUntil ?? null, repeatInterval: row.repeatInterval ?? 1,
		repeatWeekday: row.repeatWeekday ?? null, repeatWeek: row.repeatWeek ?? null, excludedOccurrences: row.excludedOccurrences ?? "[]",
		timeZone: row.timeZone ?? null, startsAt: row.startsAt ?? fallback.now, endsAt: row.endsAt ?? fallback.now,
		reminderMinutes: row.reminderMinutes ?? null, lastRemindedStart: row.lastRemindedStart ?? null,
		responseStatus: row.responseStatus ?? null, inviteMessageId: row.inviteMessageId ?? null, inviteSender: row.inviteSender ?? null,
		inviteSequence: row.inviteSequence ?? null, eventSequence: row.eventSequence ?? 0, rrule: row.rrule ?? null,
		recurrenceId: row.recurrenceId ?? null, davObjectId: row.davObjectId ?? null, allDay: row.allDay ?? false,
		createdAt: row.createdAt ?? fallback.now, updatedAt: row.updatedAt ?? fallback.now,
		uid: row.uid ?? null, organizer: row.organizer ?? null, privacy: row.privacy ?? null,
		eventStatus: row.eventStatus ?? null, participants: row.participants ?? null, alerts: row.alerts ?? null,
		freeBusyStatus: row.freeBusyStatus ?? null, inviteDtstamp: row.inviteDtstamp ?? null, isDraft: row.isDraft ?? false,
		useDefaultAlerts: row.useDefaultAlerts ?? false, extra: row.extra ?? null,
		calendarId: row.calendarId ?? null, useCalendarColor: row.useCalendarColor ?? true,
		sentUid: row.sentUid ?? null,
	};
}

function planDavOverride(row: CalendarEventDbRow, insertValues: Record<string, unknown>, masterByIdentity: Map<string, MasterParticipant>, ownAddresses: Set<string>, forkId: string, shift: (at: Date) => Date): DavOverridePlan {
	const recurrence = row.recurrenceId!;
	const occurrenceMs = shift(recurrence).getTime();
	const startsAt = shift(row.startsAt);
	const delta = startsAt.getTime() - row.startsAt.getTime();
	const endsAt = new Date(row.endsAt.getTime() + delta);
	const statuses = new Map<string, string>();
	let representable = true;
	const masterUseColor = insertValues.useCalendarColor === undefined ? true : Boolean(insertValues.useCalendarColor);
	const rowUseColor = row.useCalendarColor === undefined ? true : Boolean(row.useCalendarColor);
	if (masterUseColor !== rowUseColor) representable = false;
	else if (!rowUseColor) {
		const masterColor = typeof insertValues.color === "string" ? insertValues.color.trim().toLowerCase() : "blue";
		const rowColor = typeof row.color === "string" ? row.color.trim().toLowerCase() : "blue";
		if (masterColor !== rowColor) representable = false;
	}
	if (normalizedEventStatus(row.eventStatus) !== normalizedEventStatus(insertValues.eventStatus)) representable = false;
	if (Boolean(row.allDay) !== Boolean(insertValues.allDay)) representable = false;
	if (labelledValue(row.privacy, "public") !== labelledValue(insertValues.privacy, "public")) representable = false;
	if ((row.freeBusyStatus ?? null) !== (insertValues.freeBusyStatus ?? null)) representable = false;
	if (stableJson(normalizedExtra(row.extra)) !== stableJson(normalizedExtra(insertValues.extra))) representable = false;
	if (row.organizer && row.organizer !== (insertValues.organizer ?? null)) representable = false;
	if (Boolean(row.isDraft) !== Boolean(insertValues.isDraft)) representable = false;
	if (Boolean(row.useDefaultAlerts) !== Boolean(insertValues.useDefaultAlerts)) representable = false;
	const rowAlerts = normalizedAlerts(row.alerts);
	if (rowAlerts !== null && stableJson(rowAlerts) !== stableJson(normalizedAlerts(insertValues.alerts))) representable = false;
	if (row.reminderMinutes !== null && row.reminderMinutes !== undefined && row.reminderMinutes !== (insertValues.reminderMinutes ?? null)) representable = false;

	const rowParticipants = participantMap(row.participants);
	if (Object.keys(rowParticipants).length) {
		for (const participant of Object.values(rowParticipants)) {
			const identity = participantIdentity(participant);
			if (!identity) { representable = false; continue; }
			const master = masterByIdentity.get(identity);
			if (!master) { representable = false; continue; }
			const status = participantStatus(participant);
			const masterStatus = participantStatus(master.participant);
			if (status && status !== masterStatus) statuses.set(identity, status);
			if (participantFieldsDiffer(participant, master.participant)) representable = false;
		}
	} else {
		const attendees = parseJsonValue(row.attendees);
		if (Array.isArray(attendees)) {
			for (const attendee of attendees) {
				const identity = typeof attendee === "string" ? addressOf(attendee) : "";
				if (identity && !masterByIdentity.has(identity)) representable = false;
			}
		}
		const legacyResponses = parseJsonValue(row.attendeeResponses);
		if (legacyResponses && typeof legacyResponses === "object" && !Array.isArray(legacyResponses)) {
			for (const [guest, rawStatus] of Object.entries(legacyResponses as Record<string, unknown>)) {
				const identity = addressOf(guest);
				const master = identity ? masterByIdentity.get(identity) : undefined;
				if (!master) { representable = false; continue; }
				const status = normalizedResponseStatus(rawStatus);
				if (status && status !== participantStatus(master.participant)) statuses.set(identity, status);
			}
		}
	}

	const rowResponse = normalizedResponseStatus(row.responseStatus);
	const masterResponse = normalizedResponseStatus(insertValues.responseStatus);
	if (rowResponse) {
		if (rowResponse === "cancelled") representable = false;
		else {
			const own = [...ownAddresses].filter((address) => masterByIdentity.has(address));
			if (own.length) for (const address of own) statuses.set(address, rowResponse);
			else if (rowResponse !== masterResponse) representable = false;
		}
	}
	return { row, occurrenceMs, startsAt, endsAt, statuses, representable, nativeId: `${forkId}_occ_${occurrenceMs}` };
}

/** Where a helper's write statements go: appended to the caller's one batch, or executed right away. */
export type SeriesWriteOptions = { batch?: unknown[]; now?: Date; expectedSequence?: number; shiftOccurrence?: (at: Date) => Date };

/**
 * Deletes an event and, when it is the master of a DAV resource, the override rows (moved occurrences) that point at it.
 * One statement, so the change log sees the resource destroyed once and never an override "updated" under a missing parent.
 */
export async function deleteSeriesRows(db: Db, userId: string, id: string, options: SeriesWriteOptions = {}): Promise<void> {
	const statement = db.delete(calendarEvents).where(and(eq(calendarEvents.userId, userId), or(eq(calendarEvents.id, id), eq(calendarEvents.davObjectId, id))));
	if (options.batch) {
		options.batch.push(statement);
		return;
	}
	await statement;
}

/** "This and following": override rows that replace an occurrence at or after `from` are cut off with the series. */
export async function deleteOverridesFrom(db: Db, userId: string, masterId: string, from: Date, options: SeriesWriteOptions = {}): Promise<void> {
	const statement = db.delete(calendarEvents).where(and(eq(calendarEvents.userId, userId), eq(calendarEvents.davObjectId, masterId), gte(calendarEvents.recurrenceId, from)));
	if (options.batch) {
		options.batch.push(statement);
		return;
	}
	await statement;
}

/** Drops occurrence answers at or after `from` with the truncated end of a series. */
export async function deleteOccurrenceResponsesFrom(db: Db, masterId: string, from: Date, options: SeriesWriteOptions = {}): Promise<void> {
	try {
		await db.select({ id: calendarOccurrenceResponses.id }).from(calendarOccurrenceResponses).where(eq(calendarOccurrenceResponses.eventId, masterId)).limit(1);
	} catch (error) {
		if (isMissingTableError(error) || isMissingColumnError(error)) return;
		throw error;
	}
	const statement = db.delete(calendarOccurrenceResponses).where(and(
		eq(calendarOccurrenceResponses.eventId, masterId),
		gte(calendarOccurrenceResponses.occurrenceMs, from.getTime()),
	));
	if (options.batch) {
		options.batch.push(statement);
		return;
	}
	await statement;
}

/** "This and following" edit: the new series takes over from `splitAt`, the old one is ended by `endPatch`, and the old series' overrides at or after the split move with the new series. */
export async function splitSeriesRows(db: Db, userId: string, existing: { id: string; davObjectId: string | null; calendarId?: string | null; useCalendarColor?: boolean }, splitAt: Date, fresh: typeof calendarEvents.$inferInsert, endPatch: Partial<typeof calendarEvents.$inferInsert>, options: SeriesWriteOptions = {}): Promise<void> {
	const ready = await calendarSchemaReady(db);
	const multipleReady = ready && await calendarMultipleReady(db);
	const now = options.now ?? new Date();
	const insertValues: Record<string, unknown> = { updatedAt: now, ...fresh, ...(fresh.id ? { uid: fresh.uid ?? defaultCalendarUid(fresh.id) } : {}) };
	// A fork continues its master's calendar membership and colour choice; a dangling inherited id counts as base.
	if (multipleReady) {
		const inheritedCalendarId = await effectiveCalendarId(db, userId, existing.calendarId);
		if (insertValues.calendarId === undefined || insertValues.calendarId === existing.calendarId) insertValues.calendarId = inheritedCalendarId;
		if (insertValues.useCalendarColor === undefined) insertValues.useCalendarColor = existing.useCalendarColor ?? true;
	}
	const forkId = typeof fresh.id === "string" ? fresh.id : null;
	const shift = options.shiftOccurrence ?? ((at: Date) => at);
	const moveStatements: unknown[] = [];
	let promotedBody: string | null = null;

	let oldOverrides: CalendarEventOverrideRow[] = [];
	let overridesAvailable = true;
	try {
		oldOverrides = await db.select().from(calendarEventOverrides)
			.where(and(eq(calendarEventOverrides.eventId, existing.id), gte(calendarEventOverrides.occurrenceMs, splitAt.getTime()))) as unknown as CalendarEventOverrideRow[];
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error)) throw error;
		overridesAvailable = false;
	}
	let oldResponses: CalendarOccurrenceResponseRow[] = [];
	let responsesAvailable = true;
	try {
		oldResponses = await db.select().from(calendarOccurrenceResponses)
			.where(and(eq(calendarOccurrenceResponses.eventId, existing.id), gte(calendarOccurrenceResponses.occurrenceMs, splitAt.getTime()))) as unknown as CalendarOccurrenceResponseRow[];
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error)) throw error;
		responsesAvailable = false;
	}
	let davRows: CalendarEventDbRow[] = [];
	try {
		const selected = await db.select(calendarEventColumns(ready, multipleReady)).from(calendarEvents)
			.where(and(eq(calendarEvents.userId, userId), eq(calendarEvents.davObjectId, existing.id), gte(calendarEvents.recurrenceId, splitAt)));
		davRows = (selected as unknown as CalendarEventDbRow[]).filter((row) => row.recurrenceId !== null);
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingColumnError(error)) throw error;
	}

	if (forkId) {
		let ownAddresses = new Set<string>();
		try { ownAddresses = await listOwnAddresses(db, userId); } catch { ownAddresses = new Set(); }
		const masterByIdentity = masterParticipantMap(insertValues);
		const davPlans = davRows.map((row) => planDavOverride(row, insertValues, masterByIdentity, ownAddresses, forkId, shift));
		const hasDavRows = davPlans.length > 0;
		const promoted = hasDavRows && (!overridesAvailable || !responsesAvailable || davPlans.some((plan) => !plan.representable));
		if (promoted) insertValues.davObjectId = forkId;

		const shiftedDavRows = davPlans.map((plan) => rowDefaults({
			...plan.row,
			davObjectId: forkId,
			recurrenceId: shift(plan.row.recurrenceId!),
			startsAt: plan.startsAt,
			endsAt: plan.endsAt,
			...(multipleReady ? { calendarId: insertValues.calendarId as string | null | undefined } : {}),
			updatedAt: now,
		}, { userId, now }));
		const movedOverrides = oldOverrides.map((row) => ({ ...row, eventId: forkId, occurrenceMs: shift(new Date(row.occurrenceMs)).getTime(), updatedAt: now }));
		const movedResponses = oldResponses.filter((row) => row.occurrenceMs > 0).map((row) => ({ ...row, eventId: forkId, occurrenceMs: shift(new Date(row.occurrenceMs)).getTime(), updatedAt: now }));

		if (overridesAvailable) {
			for (const row of oldOverrides) {
				moveStatements.push(db.update(calendarEventOverrides).set({ eventId: forkId, occurrenceMs: shift(new Date(row.occurrenceMs)).getTime(), updatedAt: now }).where(eq(calendarEventOverrides.id, row.id)));
			}
		}
		if (responsesAvailable) {
			for (const row of oldResponses) {
				if (row.occurrenceMs <= 0) continue;
				moveStatements.push(db.update(calendarOccurrenceResponses).set({ eventId: forkId, occurrenceMs: shift(new Date(row.occurrenceMs)).getTime(), updatedAt: now }).where(eq(calendarOccurrenceResponses.id, row.id)));
			}
		}
		if (promoted) {
			for (const row of shiftedDavRows) {
				moveStatements.push(db.update(calendarEvents).set({
					davObjectId: forkId,
					recurrenceId: row.recurrenceId,
					startsAt: row.startsAt,
					endsAt: row.endsAt,
					...(multipleReady ? { calendarId: insertValues.calendarId as string | null | undefined } : {}),
					updatedAt: now,
				}).where(and(eq(calendarEvents.userId, userId), eq(calendarEvents.id, row.id))));
			}
		} else if (overridesAvailable) {
			for (const plan of davPlans) {
				const content = {
					startsAt: plan.startsAt,
					endsAt: plan.endsAt,
					title: plan.row.title ?? null,
					description: plan.row.description ?? null,
					location: plan.row.location ?? null,
					updatedAt: now,
				};
				moveStatements.push(db.insert(calendarEventOverrides).values({
					id: plan.nativeId,
					eventId: forkId,
					occurrenceMs: plan.occurrenceMs,
					...content,
					createdAt: plan.row.createdAt ?? now,
				}).onConflictDoUpdate({
					target: [calendarEventOverrides.eventId, calendarEventOverrides.occurrenceMs],
					set: content,
				}));
			}
		}

		const generatedResponses: Array<{ id: string; eventId: string; occurrenceMs: number; guest: string; status: string; updatedAt: Date }> = [];
		if (responsesAvailable) {
			const responseKeys = new Set(movedResponses.map((row) => `${row.occurrenceMs}:${row.guest.toLowerCase()}`));
			for (const plan of davPlans) {
				for (const [guest, status] of plan.statuses) {
					const key = `${plan.occurrenceMs}:${guest}`;
					if (responseKeys.has(key)) continue;
					responseKeys.add(key);
					const responseRow = {
						id: `${forkId}_resp_${plan.occurrenceMs}_${guest}`,
						eventId: forkId,
						occurrenceMs: plan.occurrenceMs,
						guest,
						status,
						updatedAt: now,
					};
					generatedResponses.push(responseRow);
					moveStatements.push(db.insert(calendarOccurrenceResponses).values(responseRow).onConflictDoNothing());
				}
			}
		}

		if (promoted) {
			const masterRow = rowDefaults({
				...insertValues,
				id: forkId,
				userId,
				davObjectId: forkId,
				recurrenceId: null,
				createdAt: (insertValues.createdAt as Date | undefined) ?? now,
				updatedAt: (insertValues.updatedAt as Date | undefined) ?? now,
			} as Partial<CalendarEventDbRow>, { userId, now });
			try {
				const event = calendarEventToJscalendar({
					id: forkId,
					userId,
					calendarId: (insertValues.calendarId as string | undefined) ?? undefined,
					master: masterRow as unknown as CalendarEventRow,
					davOverrides: shiftedDavRows as unknown as CalendarEventRow[],
					occurrenceOverrides: movedOverrides as unknown as CalendarEventOverrideRow[],
					occurrenceResponses: [...movedResponses, ...generatedResponses] as never,
					ownAddresses: [...ownAddresses],
				}, { ownAddresses: [...ownAddresses], accountTimeZone: masterRow.timeZone });
				const body = jscalendarToIcalendar(event, { userId, ownAddresses: [...ownAddresses], accountTimeZone: masterRow.timeZone });
				promotedBody = applyDavOverrideColors(body, shiftedDavRows, masterRow.timeZone);
			} catch (error) {
				console.error("Could not render the split DAV body", error);
				promotedBody = null;
			}
		}

		const writeFork = async (writeOptions: { batch?: unknown[] }): Promise<void> => {
			await insertCalendarEvent(db, userId, insertValues as Record<string, unknown> & { id: string; userId: string }, {
				schemaReady: ready, multipleReady, now, ...writeOptions,
				...(promoted && promotedBody ? { rawBody: { body: promotedBody, uid: String(insertValues.uid), name: `${forkId}.ics` }, rawOverrides: shiftedDavRows as never } : {}),
			});
			await updateCalendarEvent(db, { id: existing.id, userId }, { ...endPatch, updatedAt: endPatch.updatedAt ?? now }, { schemaReady: ready, multipleReady, now, expectedSequence: options.expectedSequence, ...writeOptions });
			if (writeOptions.batch) {
				writeOptions.batch.push(...moveStatements);
				await deleteOverridesFrom(db, userId, existing.id, splitAt, options);
				return;
			}
			for (const statement of moveStatements) await statement;
			await deleteOverridesFrom(db, userId, existing.id, splitAt);
		};
		if (options.batch) {
			await writeFork({ batch: options.batch });
			return;
		}
		await writeFork({});
		return;
	}
	if (options.batch) {
		await insertCalendarEvent(db, userId, insertValues as Record<string, unknown> & { id: string; userId: string }, { schemaReady: ready, multipleReady, batch: options.batch, now });
		await updateCalendarEvent(db, { id: existing.id, userId }, { ...endPatch, updatedAt: endPatch.updatedAt ?? now }, { schemaReady: ready, multipleReady, batch: options.batch, now, expectedSequence: options.expectedSequence });
		return;
	}
	await insertCalendarEvent(db, userId, insertValues as Record<string, unknown> & { id: string; userId: string }, { schemaReady: ready, multipleReady, now });
	await updateCalendarEvent(db, { id: existing.id, userId }, { ...endPatch, updatedAt: endPatch.updatedAt ?? now }, { schemaReady: ready, multipleReady, now, expectedSequence: options.expectedSequence });
}

/** Keeps a promoted fork's per-occurrence colour on its override VEVENTs, which JSCalendar does not carry. */
function applyDavOverrideColors(body: string, rows: CalendarEventDbRow[], masterZone: string | null | undefined): string {
	const doc = parseRawCalendar(body);
	if (!doc) return body;
	const byInstant = new Map<number, CalendarEventDbRow>();
	for (const row of rows) if (row.recurrenceId) byInstant.set(row.recurrenceId.getTime(), row);
	if (!byInstant.size) return body;
	for (const component of rawChildren(doc.root, "VEVENT")) {
		const recurrenceProp = firstRawProp(component, "RECURRENCE-ID");
		if (!recurrenceProp) continue;
		const parsed = parseIcsDate(recurrenceProp as never, masterZone && masterZone !== "Etc/UTC" ? masterZone : "UTC");
		const row = parsed ? byInstant.get(parsed.date.getTime()) : undefined;
		if (!row) continue;
		const color = eventOwnColor(row);
		const existing = firstRawProp(component, "COLOR");
		if (!color) {
			if (existing) replaceRawProps(component, ["COLOR"], []);
			continue;
		}
		const prop = makeRawProp("COLOR", {}, color, doc.eol);
		if (existing) replaceRawProps(component, ["COLOR"], [prop]);
		else component.items.push(prop);
	}
	return serializeRawCalendar(doc);
}

async function webOverrideShiftStatements(db: Db, masterId: string, shift: (at: Date) => Date, now: Date): Promise<unknown[]> {
	try {
		const rows = await db.select({ id: calendarEventOverrides.id, occurrenceMs: calendarEventOverrides.occurrenceMs })
			.from(calendarEventOverrides).where(eq(calendarEventOverrides.eventId, masterId));
		const mapped = rows.map((row) => ({ ...row, next: shift(new Date(row.occurrenceMs)).getTime() }))
			.filter((row) => row.next !== row.occurrenceMs);
		if (!mapped.length) return [];
		// Move unique (event_id, occurrence_ms) keys without colliding with an unmoved neighbour.
		const positive = mapped.every((row) => row.next > row.occurrenceMs);
		const negative = mapped.every((row) => row.next < row.occurrenceMs);
		if (positive) mapped.sort((a, b) => b.occurrenceMs - a.occurrenceMs);
		else if (negative) mapped.sort((a, b) => a.occurrenceMs - b.occurrenceMs);
		return mapped.map((row) => db.update(calendarEventOverrides).set({ occurrenceMs: row.next, updatedAt: now }).where(eq(calendarEventOverrides.id, row.id)));
	} catch (error) {
		if (isMissingTableError(error) || isMissingColumnError(error) || error instanceof TypeError) return [];
		throw error;
	}
}

/** Moves each override's recurrence_id with its series (see shiftCustomSeries), so it still replaces the same occurrence. */
export async function shiftOverrides(db: Db, userId: string, masterId: string, shift: (at: Date) => Date, options: SeriesWriteOptions = {}): Promise<void> {
	const now = options.now ?? new Date();
	const rows = await db.select({ id: calendarEvents.id, recurrenceId: calendarEvents.recurrenceId }).from(calendarEvents)
		.where(and(eq(calendarEvents.userId, userId), eq(calendarEvents.davObjectId, masterId), isNotNull(calendarEvents.recurrenceId)));
	const webStatements = await webOverrideShiftStatements(db, masterId, shift, now);
	const statements = [
		...rows.map((row) => db.update(calendarEvents).set({ recurrenceId: shift(row.recurrenceId!), updatedAt: now }).where(eq(calendarEvents.id, row.id))),
		...webStatements,
		db.update(calendarEvents).set({ updatedAt: now }).where(and(eq(calendarEvents.userId, userId), eq(calendarEvents.id, masterId))),
	];
	if (options.batch) {
		options.batch.push(...statements);
		return;
	}
	for (const statement of statements) await statement;
}
