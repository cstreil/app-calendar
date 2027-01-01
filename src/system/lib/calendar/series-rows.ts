import { and, eq, gte, isNotNull, or } from "drizzle-orm";
import type { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEventOverrides, calendarEvents } from "@mailflare/plugin-sdk/host/db/schema";
import { calendarMultipleReady, calendarSchemaReady, defaultCalendarUid } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { effectiveCalendarId } from "@mailflare/plugin-sdk/host/lib/calendar/calendars";
import { insertCalendarEvent, updateCalendarEvent } from "@mailflare/plugin-sdk/host/lib/calendar/write-service";
import { isMissingColumnError, isMissingTableError } from "@mailflare/plugin-sdk/host/lib/database-errors";

type Db = ReturnType<typeof getDb>;

/** Where a helper's write statements go: appended to the caller's one batch, or executed right away. */
export type SeriesWriteOptions = { batch?: unknown[]; now?: Date; expectedSequence?: number };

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

/** "This and following" edit: the new series takes over from `splitAt`, the old one is ended by `endPatch`, and the old series' overrides at or after the split are cut off with it. */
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
	if (options.batch) {
		await insertCalendarEvent(db, userId, insertValues as Record<string, unknown> & { id: string; userId: string }, { schemaReady: ready, multipleReady, batch: options.batch, now });
		await updateCalendarEvent(db, { id: existing.id, userId }, { ...endPatch, updatedAt: endPatch.updatedAt ?? now }, { schemaReady: ready, multipleReady, batch: options.batch, now, expectedSequence: options.expectedSequence });
		if (existing.davObjectId === existing.id) await deleteOverridesFrom(db, userId, existing.id, splitAt, options);
		return;
	}
	await insertCalendarEvent(db, userId, insertValues as Record<string, unknown> & { id: string; userId: string }, { schemaReady: ready, multipleReady, now });
	await updateCalendarEvent(db, { id: existing.id, userId }, { ...endPatch, updatedAt: endPatch.updatedAt ?? now }, { schemaReady: ready, multipleReady, now, expectedSequence: options.expectedSequence });
	if (existing.davObjectId === existing.id) await deleteOverridesFrom(db, userId, existing.id, splitAt);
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
