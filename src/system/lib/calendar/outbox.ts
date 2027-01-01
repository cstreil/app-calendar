import { and, asc, eq, gte, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { getDb, type AppDatabase } from "@mailflare/plugin-sdk/host/db";
import { calendarEvents, calendarItipOutbox, calendarItipOutboxContent, davChanges, messageAttachments, messages, users } from "@mailflare/plugin-sdk/host/db/schema";
import { isEmailAppOn } from "@mailflare/plugin-sdk/host/lib/apps/mail-app";
import { calendarEventColumns, calendarMultipleReady, calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { answerICloudInvitation, dmarcDomainFromDetail, extractICloudInvitationLink, isAppleAuthenticatedSender, isICloudOrganizer, maskICloudSecret, parseStoredInviteAnswer } from "@mailflare/plugin-sdk/host/lib/calendar/icloud-reply";
import type { InviteResponse } from "@mailflare/plugin-sdk/host/lib/calendar/invite";
import { isMissingColumnError, isMissingTableError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { getEmailAddress, splitEmailAddressList } from "@mailflare/plugin-sdk/host/lib/email/address";
import { outboundFailureOf, readOutboundRecipientRefusal } from "@mailflare/plugin-sdk/host/lib/email/outbound-failure";
import { parseRawMime } from "@mailflare/plugin-sdk/host/lib/email/parse";
import { readCloudflareAuthentication, readSesAuthentication } from "@mailflare/plugin-sdk/host/lib/email/provider-trace";
import { sendEmail } from "@mailflare/plugin-sdk/host/lib/email/send";
import { listMailboxReceivingProviders } from "@mailflare/plugin-sdk/host/lib/mailboxes/domain-addresses";
import { isOffWorkers } from "@mailflare/plugin-sdk/host/lib/runtime";
import type { SchedulingDeliveryOptions } from "./scheduling-types";

/**
 * Scheduling outbox rules settled with Main (2026-12-31):
 * 1. Event writes and outbox rows are ONE batch on every path (web, JMAP, video, split, delete).
 *    Refused planning writes nothing and web answers 422; routes and planner share one address normaliser.
 * 2. A row is a fact "this recipient must learn this state": id key = event uid, recipient, method,
 *    recurrence id, sequence AND hash of meaningful content. A newer row for the same event, recipient
 *    (and occurrence) deletes older pending rows, so yes-then-no sends only no and two quick edits end last.
 * 3. States: pending, sending (own claim time per row, lease longer than the longest delivery), sent,
 *    refused (definite, final), unknown (handed over, result unclear: never sent automatically again, shown
 *    honestly where users look today), expired (older than 48 h). Only definite temporary failures back off
 *    over about 24 h. Every attempt discards its failed Sent copy (sendEmail discardFailedCopy "always").
 * 4. Event updates are conditional on the old sequence; a lost race is a 409/retry, never two mails with one sequence.
 * 5. The uid guests already got stays the uid in every later mail of that event (imported, CalDAV, <id>@mailflare).
 * 6. The iCloud token never reaches a row, log or error: masked before folding; tests scan the DB dump and logs.
 * 7. Deliver small portions (5 now, 20 per job) so 100 guests stay under 1,000 queries per invocation, first
 *    few sent right away; finished rows are purged after 7 days with addresses and ICS; index (status, next attempt).
 * 8. allowedMailboxIds is enforced in planning, delivery and retries; a disallowed row is never sent.
 * 9. One origin function (lib/calendar/origin) decides received vs own for web, JMAP, delete and transfer.
 * 10. Answers have a revision counter: yes -> no -> yes sends three mails, duplicate planning of the same
 *    state stays one idempotent row. A plan's successor only supersedes old pending rows with equal or lower
 *    sequence; stale rows expire before claiming and before any requeue when a newer row exists for the same
 *    event/recipient/occurrence. A series REPLY never removes occurrence REPLYs.
 * 11. Subject, text and ICS are stored once per change in calendar_itip_outbox_content; outbox rows hold only
 *    per-recipient fields and reference content_id. Inserts are multi-row within 100 parameters so 100 guests
 *    with 50 moved occurrences stay under 100 statements and 1 MB. Content is purged with unreferenced rows.
 * 12. The guests' last UID lives on calendar_events.sent_uid (backfilled for rows main invited); delivery state
 *    is persisted per guest in calendar_events.extra.inviteStatus (sent/refused/unknown/expired) and survives
 *    outbox purge. Retries only run through explicit user action; unknown asks first.
 * 13. With a queue (OUTBOUND_QUEUE) the next portion continues on the existing plugin job; without one the
 *    frequent app job finishes the rest.
 */

const MAX_INVITE_BYTES = 256 * 1024;
const MAX_ERROR_CHARS = 500;
const rawScanBytes = 1024 * 1024;

/** How many rows an immediate request sends before leaving the rest to the frequent job. */
export const IMMEDIATE_DELIVERY_ROWS = 5;
/** How many rows the frequent job sends per invocation (small enough for D1's query budget). */
export const JOB_DELIVERY_ROWS = 20;
/** A sending row whose claim is older than this had a dead worker: mark unknown, never resend automatically. */
export const CLAIM_LEASE_MS = 15 * 60_000;
/** Pending rows older than this never send; finished rows older than this are purged. */
export const OUTBOX_MAX_AGE_MS = 48 * 60 * 60_000;
export const OUTBOX_PURGE_AGE_MS = 7 * 24 * 60 * 60_000;
/** Definite temporary failures retry at these delays; after the last one (about 24 h) the row is refused. */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 6 * 60 * 60_000, 15 * 60 * 60_000];
const RETRY_WINDOW_MS = 24 * 60 * 60_000;

const FINISHED_STATUSES = ["sent", "refused", "unknown", "expired", "failed", "skipped"] as const;
const FAILED_DELIVERY_STATUSES = ["refused", "unknown", "expired", "failed", "skipped"] as const;
/** Failed cancellations stay visible for 30 days so a deleted event's failure remains findable. */
export const OUTBOX_FAILURE_PURGE_AGE_MS = 30 * 24 * 60 * 60_000;
/** Conservative D1 statement charge per delivered row when a Worker queue invocation shares one budget. */
export const OUTBOX_STATEMENTS_PER_ROW = 50;

export type OutboxDraft = {
	id: string;
	userId: string;
	eventId: string;
	uid: string;
	method: string;
	recipient: string;
	recurrenceId: string;
	sequence: number;
	revision: number;
	/** Shared content row id (computed from subject/text/ICS); inline fields stay for pre-0004 fallback. */
	contentId: string;
	mailboxId: string | null;
	fromAddress: string | null;
	subject: string | null;
	textBody: string | null;
	icsBody: string | null;
};

export type OutboxContentRow = {
	id: string;
	userId: string;
	eventId: string;
	subject: string | null;
	textBody: string | null;
	icsBody: string | null;
	createdAt?: Date | null;
	updatedAt?: Date | null;
};

export type OutboxContent = {
	id: string;
	subject: string | null;
	textBody: string | null;
	icsBody: string | null;
};

export type InviteDeliveryState = "pending" | "sent" | "refused" | "unknown" | "expired";

export type InviteDeliveryStatus = {
	state: InviteDeliveryState;
	error?: string | null;
	/** Short machine reason, e.g. "gone" when Apple deleted the event. */
	reason?: string;
	sequence?: number;
	revision?: number;
	updatedAt?: number;
};

export type ICloudDeliveryMeta = {
	inviteMessageId?: string | null;
	response?: InviteResponse;
	readFirst?: boolean;
};

export type OutboxPlanPayload = {
	ids: string[];
	locale?: string;
	timeZone?: string;
	icloud?: Record<string, ICloudDeliveryMeta>;
};

export type OutboxDeliveryResult = {
	planId: string;
	delivered: string[];
	failed: { recipient: string; error: string }[];
	unconfirmed?: { recipient: string; reason: string }[];
};

export type OutboxJobResult = {
	delivered: number;
	failed: number;
	skipped: number;
	refused: number;
	unknown: number;
	expired: number;
	purged: number;
};

type OutboxRow = {
	id: string;
	status?: string;
	userId: string;
	eventId: string;
	uid: string;
	method: string;
	recipient: string;
	recurrenceId: string;
	sequence: number;
	revision?: number | null;
	contentId?: string | null;
	mailboxId: string | null;
	fromAddress: string | null;
	subject: string | null;
	textBody: string | null;
	icsBody: string | null;
	attempts?: number | null;
	lastError?: string | null;
	createdAt?: Date | null;
	updatedAt?: Date | null;
	sentAt?: Date | null;
	nextAttemptAt?: Date | null;
	claimedAt?: Date | null;
};

const fallbackPlans = new Map<string, OutboxDraft[]>();
const readyCache = new WeakMap<object, true>();
const columnsCache = new WeakMap<object, true>();

export function storeFallbackOutboxPlan(planId: string, rows: OutboxDraft[]): void {
	fallbackPlans.set(planId, rows);
}

function base64UrlEncode(value: string): string {
	const bytes = new TextEncoder().encode(value);
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): string | null {
	try {
		const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
		const binary = atob(padded);
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
		return new TextDecoder().decode(bytes);
	} catch {
		return null;
	}
}

/** Compact plan id: the outbox row ids plus request-only metadata (locale/timezone, never a token). */
export function encodeOutboxPlanId(payload: OutboxPlanPayload): string {
	return `obp_${base64UrlEncode(JSON.stringify(payload))}`;
}

export function decodeOutboxPlanId(planId: string): OutboxPlanPayload | null {
	if (!planId.startsWith("obp_")) return null;
	const text = base64UrlDecode(planId.slice(4));
	if (!text) return null;
	try {
		const parsed = JSON.parse(text) as Partial<OutboxPlanPayload>;
		if (!parsed || !Array.isArray(parsed.ids) || !parsed.ids.every((id) => typeof id === "string")) return null;
		return {
			ids: parsed.ids,
			...(typeof parsed.locale === "string" ? { locale: parsed.locale } : {}),
			...(typeof parsed.timeZone === "string" ? { timeZone: parsed.timeZone } : {}),
			...(parsed.icloud && typeof parsed.icloud === "object" ? { icloud: parsed.icloud } : {}),
		};
	} catch {
		return null;
	}
}

/** True when the outbox table exists (0001-0003 or 0004); pre-migration databases use the in-memory fallback. */
export async function outboxTableReady(db: AppDatabase): Promise<boolean> {
	const key = db as unknown as object;
	if (key && readyCache.has(key)) return true;
	try {
		await db.select({ id: calendarItipOutbox.id }).from(calendarItipOutbox).limit(1);
		if (key) readyCache.set(key, true);
		return true;
	} catch (error) {
		if (isMissingTableError(error) || isMissingColumnError(error) || error instanceof TypeError) return false;
		throw error;
	}
}

/** True when migration 0004's next_attempt_at/claimed_at columns are present. */
export async function outboxColumnsReady(db: AppDatabase): Promise<boolean> {
	const key = db as unknown as object;
	if (key && columnsCache.has(key)) return true;
	try {
		await db.select({
			id: calendarItipOutbox.id,
			nextAttemptAt: calendarItipOutbox.nextAttemptAt,
			claimedAt: calendarItipOutbox.claimedAt,
			revision: calendarItipOutbox.revision,
			contentId: calendarItipOutbox.contentId,
		}).from(calendarItipOutbox).limit(1);
		await db.select({ id: calendarItipOutboxContent.id }).from(calendarItipOutboxContent).limit(1);
		if (key) columnsCache.set(key, true);
		return true;
	} catch (error) {
		if (isMissingColumnError(error) || isMissingTableError(error) || error instanceof TypeError) return false;
		throw error;
	}
}

const OUTBOX_BASE_COLUMNS = {
	id: calendarItipOutbox.id,
	userId: calendarItipOutbox.userId,
	eventId: calendarItipOutbox.eventId,
	uid: calendarItipOutbox.uid,
	method: calendarItipOutbox.method,
	recipient: calendarItipOutbox.recipient,
	recurrenceId: calendarItipOutbox.recurrenceId,
	sequence: calendarItipOutbox.sequence,
	mailboxId: calendarItipOutbox.mailboxId,
	fromAddress: calendarItipOutbox.fromAddress,
	subject: calendarItipOutbox.subject,
	textBody: calendarItipOutbox.textBody,
	icsBody: calendarItipOutbox.icsBody,
	status: calendarItipOutbox.status,
	attempts: calendarItipOutbox.attempts,
	lastError: calendarItipOutbox.lastError,
	createdAt: calendarItipOutbox.createdAt,
	updatedAt: calendarItipOutbox.updatedAt,
	sentAt: calendarItipOutbox.sentAt,
};

function outboxColumns(v2: boolean) {
	return v2 ? {
		...OUTBOX_BASE_COLUMNS,
		nextAttemptAt: calendarItipOutbox.nextAttemptAt,
		claimedAt: calendarItipOutbox.claimedAt,
		revision: calendarItipOutbox.revision,
		contentId: calendarItipOutbox.contentId,
	} : OUTBOX_BASE_COLUMNS;
}

function asDate(value: unknown): Date | null {
	if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
	if (typeof value === "number" && Number.isFinite(value)) return new Date(value > 10_000_000_000 ? value : value * 1000);
	if (typeof value === "string" && value.trim()) {
		const parsed = new Date(value);
		return Number.isFinite(parsed.getTime()) ? parsed : null;
	}
	return null;
}

/** Fresh wall time for one claim or mark, never the run's start; future test clocks are respected. */
function freshNow(reference: Date): Date {
	const current = new Date();
	return current.getTime() < reference.getTime() ? new Date(reference.getTime()) : current;
}

/** Deterministic content id for one change's subject/text/ICS, shared by all recipients of that change. */
export async function outboxContentId(userId: string, eventId: string, subject: string, textBody: string, icsBody: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode([userId, eventId, subject, textBody, icsBody].join("\n")));
	return `obc_${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function chunkRows<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
	return out;
}

/**
 * Shared content rows inserted once per (userId, event, subject, text, ICS) change. Multi-row inserts stay
 * within 100 bound parameters per statement (8 columns, at most 10 rows).
 */
export function outboxContentStatements(db: AppDatabase, drafts: OutboxDraft[], now: Date): unknown[] {
	const unique = new Map<string, typeof calendarItipOutboxContent.$inferInsert>();
	for (const draft of drafts) {
		if (unique.has(draft.contentId)) continue;
		unique.set(draft.contentId, {
			id: draft.contentId,
			userId: draft.userId,
			eventId: draft.eventId,
			subject: draft.subject,
			textBody: draft.textBody,
			icsBody: draft.icsBody,
			createdAt: now,
			updatedAt: now,
		});
	}
	const statements: unknown[] = [];
	for (const part of chunkRows([...unique.values()], 10)) {
		statements.push(db.insert(calendarItipOutboxContent).values(part).onConflictDoNothing());
	}
	return statements;
}

/** Outbox rows in multi-row inserts within 100 bound parameters (20 columns, at most 4 rows). */
export function outboxInsertStatements(db: AppDatabase, drafts: OutboxDraft[], now: Date, v2 = true): unknown[] {
	if (!drafts.length) return [];
	const rows = drafts.map((draft) => {
		const common = {
			id: draft.id,
			userId: draft.userId,
			eventId: draft.eventId,
			uid: draft.uid,
			method: draft.method,
			recipient: draft.recipient,
			recurrenceId: draft.recurrenceId,
			sequence: draft.sequence,
			mailboxId: draft.mailboxId,
			fromAddress: draft.fromAddress,
			status: "pending",
			attempts: 0,
			lastError: null,
			createdAt: now,
			updatedAt: now,
			sentAt: null,
		};
		if (!v2) {
			return {
				...common,
				subject: draft.subject,
				textBody: draft.textBody,
				icsBody: draft.icsBody,
			};
		}
		return {
			...common,
			nextAttemptAt: null,
			claimedAt: null,
			revision: draft.revision,
			contentId: draft.contentId,
		};
	});
	const statements: unknown[] = [];
	for (const part of chunkRows(rows, 4)) {
		statements.push(db.insert(calendarItipOutbox).values(part as unknown as typeof calendarItipOutbox.$inferInsert[]).onConflictDoNothing());
	}
	return statements;
}

/** Single-row wrapper kept for older callers; prefers new functions for batches. */
export function outboxInsertStatement(db: AppDatabase, draft: OutboxDraft, now: Date, v2 = true): unknown {
	return outboxInsertStatements(db, [draft], now, v2)[0];
}

/**
 * Newer rows supersede older pending rows for the same event/recipient/occurrence, only when the new row's
 * sequence is equal or higher. REPLYs only replace REPLYs (a series REPLY never removes occurrence REPLYs).
 * Grouped recipients are deleted in chunks that stay within 100 bound parameters.
 */
export function outboxSupersedeStatements(db: AppDatabase, input: OutboxDraft | OutboxDraft[], v2 = true): unknown[] {
	const drafts = Array.isArray(input) ? input : [input];
	const statements: unknown[] = [];
	if (!v2) {
		for (const draft of drafts) {
			const sameEvent = and(
				eq(calendarItipOutbox.userId, draft.userId),
				eq(calendarItipOutbox.eventId, draft.eventId),
				eq(calendarItipOutbox.recipient, draft.recipient),
				eq(calendarItipOutbox.status, "pending"),
				ne(calendarItipOutbox.id, draft.id),
				lte(calendarItipOutbox.sequence, draft.sequence),
			);
			const recurrence = draft.method === "REPLY"
				? and(eq(calendarItipOutbox.method, "REPLY"), eq(calendarItipOutbox.recurrenceId, draft.recurrenceId))
				: draft.recurrenceId === ""
					? undefined
					: eq(calendarItipOutbox.recurrenceId, draft.recurrenceId);
			statements.push(db.delete(calendarItipOutbox).where(recurrence ? and(sameEvent, recurrence) : sameEvent));
		}
		return statements;
	}
	const groups = new Map<string, OutboxDraft[]>();
	for (const draft of drafts) {
		const key = [draft.userId, draft.eventId, draft.method, draft.recurrenceId, draft.sequence, draft.revision].join("\u0000");
		const list = groups.get(key) ?? [];
		list.push(draft);
		groups.set(key, list);
	}
	for (const group of groups.values()) {
		const draft = group[0];
		const recipients = group.map((entry) => entry.recipient);
		for (const part of chunkRows(recipients, 70)) {
			const conditions = [
				eq(calendarItipOutbox.userId, draft.userId),
				eq(calendarItipOutbox.eventId, draft.eventId),
				eq(calendarItipOutbox.status, "pending"),
				inArray(calendarItipOutbox.recipient, part),
				lte(calendarItipOutbox.sequence, draft.sequence),
			];
			if (draft.method === "REPLY") {
				conditions.push(eq(calendarItipOutbox.method, "REPLY"), eq(calendarItipOutbox.recurrenceId, draft.recurrenceId));
				conditions.push(or(lt(calendarItipOutbox.revision, draft.revision), lt(calendarItipOutbox.sequence, draft.sequence))!);
			} else {
				if (draft.recurrenceId !== "") conditions.push(eq(calendarItipOutbox.recurrenceId, draft.recurrenceId));
				conditions.push(or(ne(calendarItipOutbox.method, draft.method), lt(calendarItipOutbox.revision, draft.revision), lt(calendarItipOutbox.sequence, draft.sequence))!);
			}
			statements.push(db.delete(calendarItipOutbox).where(and(...conditions)));
		}
	}
	return statements;
}

async function claimOutboxRow(db: AppDatabase, id: string, nowRef: Date, v2: boolean): Promise<boolean> {
	const claimAt = freshNow(nowRef);
	const values: Record<string, unknown> = {
		status: "sending",
		attempts: sql`${calendarItipOutbox.attempts} + 1`,
		updatedAt: claimAt,
	};
	if (v2) {
		values.claimedAt = claimAt;
		values.nextAttemptAt = null;
	}
	const claimed = await db.update(calendarItipOutbox)
		.set(values as Partial<typeof calendarItipOutbox.$inferInsert>)
		.where(and(
			eq(calendarItipOutbox.id, id),
			eq(calendarItipOutbox.status, "pending"),
			v2
				? or(isNull(calendarItipOutbox.nextAttemptAt), lte(calendarItipOutbox.nextAttemptAt, nowRef))
				: lte(calendarItipOutbox.updatedAt, nowRef),
		))
		.returning({ id: calendarItipOutbox.id });
	return Array.isArray(claimed) && claimed.length > 0;
}

async function markOutboxRow(db: AppDatabase, id: string, values: Record<string, unknown>): Promise<void> {
	await db.update(calendarItipOutbox).set(values as Partial<typeof calendarItipOutbox.$inferInsert>).where(eq(calendarItipOutbox.id, id));
}

/** True when a newer outbox row exists for the same event/recipient/occurrence (REPLY only compares REPLYs). */
async function hasNewerOutboxRow(db: AppDatabase, row: OutboxRow, v2: boolean): Promise<boolean> {
	try {
		const columns = v2
			? { id: calendarItipOutbox.id, sequence: calendarItipOutbox.sequence, revision: calendarItipOutbox.revision, method: calendarItipOutbox.method, recurrenceId: calendarItipOutbox.recurrenceId, createdAt: calendarItipOutbox.createdAt }
			: { id: calendarItipOutbox.id, sequence: calendarItipOutbox.sequence, method: calendarItipOutbox.method, recurrenceId: calendarItipOutbox.recurrenceId, createdAt: calendarItipOutbox.createdAt };
		const candidates = await db.select(columns as never).from(calendarItipOutbox)
			.where(and(eq(calendarItipOutbox.userId, row.userId), eq(calendarItipOutbox.eventId, row.eventId), eq(calendarItipOutbox.recipient, row.recipient), ne(calendarItipOutbox.id, row.id))) as unknown as Array<{ id: string; sequence: number; revision?: number | null; method: string; recurrenceId: string; createdAt?: Date | null }>;
		for (const candidate of candidates) {
			if (candidate.id === row.id) continue;
			if (row.method === "REPLY") {
				if (candidate.method !== "REPLY" || candidate.recurrenceId !== row.recurrenceId) continue;
			} else {
				if (candidate.method === "REPLY") continue;
				// A base series row is not stale because of an occurrence row; an occurrence row can be stale by a base row.
				if (row.recurrenceId === "" && candidate.recurrenceId !== "") continue;
				if (row.recurrenceId !== "" && candidate.recurrenceId !== "" && candidate.recurrenceId !== row.recurrenceId) continue;
			}
			if (candidate.sequence > row.sequence) return true;
			if (candidate.sequence < row.sequence) continue;
			if (v2 && (candidate.revision ?? 0) > (row.revision ?? 0)) return true;
			if (candidate.method !== row.method) {
				const candidateAt = asDate(candidate.createdAt)?.getTime() ?? 0;
				const rowAt = asDate(row.createdAt)?.getTime() ?? 0;
				if (candidateAt > rowAt) return true;
			}
		}
		return false;
	} catch (error) {
		if (isMissingTableError(error) || isMissingColumnError(error) || error instanceof TypeError) return false;
		throw error;
	}
}

/** True for a pending REQUEST whose event was deleted: it must never be sent after rollback/upgrade. REPLY and CANCEL still go out. */
async function eventDeletedForRow(db: AppDatabase, row: Pick<OutboxRow, "method" | "eventId" | "userId">): Promise<boolean> {
	if (row.method !== "REQUEST") return false;
	try {
		const [event] = await db.select({ id: calendarEvents.id }).from(calendarEvents)
			.where(and(eq(calendarEvents.id, row.eventId), eq(calendarEvents.userId, row.userId))).limit(1);
		if (event) return false;
		const [destroyed] = await db.select({ key: davChanges.objectKey }).from(davChanges)
			.where(and(eq(davChanges.collectionId, `cal:${row.userId}`), eq(davChanges.objectKey, row.eventId), eq(davChanges.changeType, "destroyed"))).limit(1);
		return !!destroyed;
	} catch (error) {
		if (isMissingTableError(error) || isMissingColumnError(error) || error instanceof TypeError) return false;
		throw error;
	}
}

async function expireStaleRow(db: AppDatabase, row: OutboxRow, v2: boolean, nowRef: Date, error = "A newer update replaced this notice"): Promise<void> {
	const doneAt = freshNow(nowRef);
	await markOutboxRow(db, row.id, {
		status: "expired",
		lastError: error,
		updatedAt: doneAt,
		...(v2 ? { claimedAt: null, nextAttemptAt: null } : {}),
	});
}

/** Parse the per-guest delivery states stored in calendar_events.extra.inviteStatus. */
export function parseInviteStatuses(extra: string | null | undefined): Record<string, InviteDeliveryStatus> {
	if (!extra) return {};
	let parsed: unknown;
	try { parsed = JSON.parse(extra); } catch { return {}; }
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	const raw = (parsed as Record<string, unknown>).inviteStatus;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const validStates: Record<string, true> = { pending: true, sent: true, refused: true, unknown: true, expired: true };
	const result: Record<string, InviteDeliveryStatus> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!value || typeof value !== "object" || Array.isArray(value)) continue;
		const entry = value as Record<string, unknown>;
		if (typeof entry.state !== "string" || validStates[entry.state] !== true) continue;
		const address = key.trim().toLowerCase();
		if (!address) continue;
		result[address] = {
			state: entry.state as InviteDeliveryState,
			...(typeof entry.reason === "string" && /^[a-z0-9_-]{1,64}$/i.test(entry.reason) ? { reason: entry.reason } : {}),
			...(typeof entry.sequence === "number" ? { sequence: entry.sequence } : {}),
			...(typeof entry.revision === "number" ? { revision: entry.revision } : {}),
			...(typeof entry.updatedAt === "number" ? { updatedAt: entry.updatedAt } : {}),
		};
	}
	return result;
}

/** Persists the last delivery state for one guest in calendar_events.extra (never the error text or token). */
async function recordInviteStatus(db: AppDatabase, row: OutboxRow, state: InviteDeliveryState, reason?: string): Promise<void> {
	try {
		const [eventRow] = await db.select({ extra: calendarEvents.extra }).from(calendarEvents)
			.where(and(eq(calendarEvents.id, row.eventId), eq(calendarEvents.userId, row.userId))).limit(1);
		if (!eventRow) return;
		let extra: Record<string, unknown> = {};
		if (eventRow.extra) {
			try {
				const parsed = JSON.parse(eventRow.extra) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) extra = parsed as Record<string, unknown>;
			} catch { extra = {}; }
		}
		const statuses = parseInviteStatuses(eventRow.extra);
		const key = row.recipient.trim().toLowerCase();
		const revision = row.revision ?? 0;
		const sequence = row.sequence ?? 0;
		const existing = statuses[key];
		const existingSequence = existing?.sequence ?? -1;
		if (existing && existingSequence > sequence) return;
		if (existing && existingSequence === sequence && (existing.revision ?? 0) > revision) return;
		statuses[key] = {
			state,
			...(reason && /^[a-z0-9_-]{1,64}$/i.test(reason) ? { reason } : {}),
			sequence,
			revision,
			updatedAt: Date.now(),
		};
		extra.inviteStatus = statuses;
		await db.update(calendarEvents).set({ extra: JSON.stringify(extra) })
			.where(and(eq(calendarEvents.id, row.eventId), eq(calendarEvents.userId, row.userId)));
	} catch (error) {
		if (isMissingTableError(error) || isMissingColumnError(error) || error instanceof TypeError) return;
		console.warn("Calendar delivery state could not be stored", { eventId: row.eventId, error: truncateError(error) });
	}
}

/** Delivery states for a list of event rows: stored extra state merged with newer outbox rows (before purge). */
export async function inviteStatusesForEvents(db: AppDatabase, rows: Array<{ id: string; extra?: string | null }>): Promise<Record<string, Record<string, InviteDeliveryStatus>>> {
	const result: Record<string, Record<string, InviteDeliveryStatus>> = {};
	for (const row of rows) result[row.id] = parseInviteStatuses(row.extra);
	if (!rows.length || !(await outboxTableReady(db))) return result;
	const v2 = await outboxColumnsReady(db);
	const columns = v2
		? { eventId: calendarItipOutbox.eventId, recipient: calendarItipOutbox.recipient, status: calendarItipOutbox.status, updatedAt: calendarItipOutbox.updatedAt, sequence: calendarItipOutbox.sequence, revision: calendarItipOutbox.revision }
		: { eventId: calendarItipOutbox.eventId, recipient: calendarItipOutbox.recipient, status: calendarItipOutbox.status, updatedAt: calendarItipOutbox.updatedAt, sequence: calendarItipOutbox.sequence };
	const ids = rows.map((row) => row.id);
	for (let index = 0; index < ids.length; index += 80) {
		const chunk = ids.slice(index, index + 80);
		const outboxRows = await db.select(columns as never).from(calendarItipOutbox).where(inArray(calendarItipOutbox.eventId, chunk)) as unknown as Array<{ eventId: string; recipient: string; status: string; updatedAt?: Date | null; sequence?: number | null; revision?: number | null }>;
		for (const outboxRow of outboxRows) {
			const state = normalizeDeliveryState(outboxRow.status);
			if (!state) continue;
			const map = result[outboxRow.eventId] ?? (result[outboxRow.eventId] = {});
			const key = outboxRow.recipient.trim().toLowerCase();
			if (!key) continue;
			const revision = outboxRow.revision ?? 0;
			const sequence = outboxRow.sequence ?? 0;
			const existing = map[key];
			const existingSequence = existing?.sequence ?? -1;
			if (existing && (existingSequence > sequence || (existingSequence === sequence && (existing.revision ?? 0) >= revision))) continue;
			map[key] = {
				state,
				sequence,
				revision,
				...(outboxRow.updatedAt ? { updatedAt: asDate(outboxRow.updatedAt)?.getTime() ?? Date.now() } : {}),
			};
		}
	}
	return result;
}

export type FailedCancellation = {
	id: string;
	eventId: string;
	uid: string;
	recipient: string;
	recurrenceId: string;
	sequence: number;
	revision: number;
	status: string;
	mailboxId: string | null;
	title: string;
	createdAt: number;
	updatedAt: number;
};

export type FailedCancellationDelivery = { ok: true; delivered: string[]; failed: { recipient: string; error: string }[]; unconfirmed?: { recipient: string; reason: string }[] } | { ok: false; code: "notFound" | "notFailed" | "confirmUnknown" | "contentMissing" | "forbidden"; error: string };

type CancellationRow = OutboxRow & { status?: string; lastError?: string | null; revision?: number | null };

async function cancellationRows(db: AppDatabase, userId: string, v2: boolean): Promise<CancellationRow[]> {
	const base = outboxColumns(v2) as never;
	return await db.select(base).from(calendarItipOutbox)
		.where(and(eq(calendarItipOutbox.userId, userId), eq(calendarItipOutbox.method, "CANCEL"))) as unknown as CancellationRow[];
}

function latestCancellations(rows: CancellationRow[]): CancellationRow[] {
	const latest = new Map<string, CancellationRow>();
	const rank = (row: CancellationRow) => [row.sequence ?? 0, row.revision ?? 0, asDate(row.updatedAt)?.getTime() ?? 0];
	for (const row of rows) {
		const key = `${row.eventId}\u0000${row.recipient.trim().toLowerCase()}\u0000${row.recurrenceId}`;
		const current = latest.get(key);
		if (!current) { latest.set(key, row); continue; }
		const a = rank(row); const b = rank(current);
		if (a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] >= b[2])))) latest.set(key, row);
	}
	return [...latest.values()];
}

function failedStatus(status: string | undefined): boolean {
	return status === "refused" || status === "unknown" || status === "expired" || status === "failed" || status === "skipped";
}

/** Failed cancellations for one user, including those of deleted events or removed guests; newest first. */
export async function listFailedCancellations(db: AppDatabase, userId: string): Promise<FailedCancellation[]> {
	if (!(await outboxTableReady(db))) return [];
	const v2 = await outboxColumnsReady(db);
	const rows = latestCancellations(await cancellationRows(db, userId, v2)).filter((row) => failedStatus(row.status));
	if (!rows.length) return [];
	const contentTitles = new Map<string, string>();
	const ids = [...new Set(rows.map((row) => row.contentId).filter((id): id is string => !!id))];
	if (v2 && ids.length) {
		for (let index = 0; index < ids.length; index += 80) {
			const part = await db.select({ id: calendarItipOutboxContent.id, subject: calendarItipOutboxContent.subject, textBody: calendarItipOutboxContent.textBody })
				.from(calendarItipOutboxContent).where(inArray(calendarItipOutboxContent.id, ids.slice(index, index + 80)));
			for (const content of part) contentTitles.set(content.id, content.subject ?? content.textBody ?? "");
		}
	}
	return rows.map((row) => {
		const subject = row.contentId ? contentTitles.get(row.contentId) ?? "" : row.subject ?? "";
		const title = subject.replace(/^Cancelled:\s*/i, "").trim() || row.eventId;
		return {
			id: row.id,
			eventId: row.eventId,
			uid: row.uid,
			recipient: row.recipient,
			recurrenceId: row.recurrenceId,
			sequence: row.sequence,
			revision: row.revision ?? 0,
			status: row.status ?? "refused",
			mailboxId: row.mailboxId ?? null,
			title,
			createdAt: asDate(row.createdAt)?.getTime() ?? 0,
			updatedAt: asDate(row.updatedAt)?.getTime() ?? 0,
		};
	}).sort((a, b) => b.updatedAt - a.updatedAt);
}

async function retryOutboxId(rowId: string, revision: number): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${rowId}\n${revision}`));
	return `obx_${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Sends a stored failed CANCEL row again with a fresh revision; unknown requires explicit confirmation. */
export async function resendFailedCancellation(env: CloudflareEnv, userId: string, rowId: string, options: { confirmUnknown?: boolean; allowedMailboxIds?: string[] | null; canSend?: (mailboxId: string | null) => boolean } = {}): Promise<FailedCancellationDelivery> {
	const db = getDb(env);
	if (!(await outboxTableReady(db))) return { ok: false, code: "notFound", error: "No failed cancellation was found" };
	const v2 = await outboxColumnsReady(db);
	const [row] = await db.select(outboxColumns(v2) as never).from(calendarItipOutbox)
		.where(and(eq(calendarItipOutbox.id, rowId), eq(calendarItipOutbox.userId, userId), eq(calendarItipOutbox.method, "CANCEL"))).limit(1) as unknown as CancellationRow[];
	if (!row) return { ok: false, code: "notFound", error: "No failed cancellation was found" };
	if (options.canSend && !options.canSend(row.mailboxId ?? null)) {
		return { ok: false, code: "forbidden", error: "Sending invitations requires mail send permission for this mailbox" };
	}
	if (!failedStatus(row.status)) return { ok: false, code: "notFailed", error: "This cancellation was already handled" };
	if (row.status === "unknown" && options.confirmUnknown !== true) {
		return { ok: false, code: "confirmUnknown", error: "Delivery could not be confirmed. Confirm sending the cancellation again." };
	}
	if (options.allowedMailboxIds && (!row.mailboxId || !options.allowedMailboxIds.includes(row.mailboxId))) {
		return { ok: false, code: "notFound", error: "Sending requires permission for this mailbox" };
	}
	if (v2) {
		if (!row.contentId) return { ok: false, code: "contentMissing", error: "The cancellation content is no longer available" };
		const [content] = await db.select({ id: calendarItipOutboxContent.id }).from(calendarItipOutboxContent).where(eq(calendarItipOutboxContent.id, row.contentId)).limit(1);
		if (!content) return { ok: false, code: "contentMissing", error: "The cancellation content is no longer available" };
	} else if (!row.icsBody) {
		return { ok: false, code: "contentMissing", error: "The cancellation content is no longer available" };
	}
	const revision = await nextOutboxRevision(db, { userId, eventId: row.eventId, uid: row.uid, method: row.method, recipient: row.recipient, recurrenceId: row.recurrenceId, sequence: row.sequence });
	const id = await retryOutboxId(row.id, revision);
	const now = new Date();
	const values: Record<string, unknown> = {
		id, userId, eventId: row.eventId, uid: row.uid, method: row.method, recipient: row.recipient,
		recurrenceId: row.recurrenceId, sequence: row.sequence, revision, mailboxId: row.mailboxId, fromAddress: row.fromAddress,
		status: "pending", attempts: 0, lastError: null, createdAt: now, updatedAt: now, sentAt: null,
	};
	if (v2) {
		values.contentId = row.contentId;
		values.nextAttemptAt = null;
		values.claimedAt = null;
	} else {
		values.subject = row.subject;
		values.textBody = row.textBody;
		values.icsBody = row.icsBody;
	}
	const statement = db.insert(calendarItipOutbox).values(values as typeof calendarItipOutbox.$inferInsert).onConflictDoNothing();
	if (typeof (db as unknown as { batch?: unknown }).batch === "function") await db.batch([statement] as never);
	else await statement;
	const delivered = await deliverOutboxPlan(env, encodeOutboxPlanId({ ids: [id] }), { allowedMailboxIds: options.allowedMailboxIds ?? null });
	return { ok: true, delivered: delivered.delivered, failed: delivered.failed, ...(delivered.unconfirmed ? { unconfirmed: delivered.unconfirmed } : {}) };
}

/** Hides failed cancellation notice rows for one id or event; frees their shared content when unreferenced. */
export async function dismissFailedCancellations(db: AppDatabase, userId: string, input: { id?: string; eventId?: string }): Promise<number> {
	if (!(await outboxTableReady(db))) return 0;
	const v2 = await outboxColumnsReady(db);
	const match = input.id
		? eq(calendarItipOutbox.id, input.id)
		: input.eventId ? eq(calendarItipOutbox.eventId, input.eventId) : undefined;
	if (!match) return 0;
	const rows = await db.select({ id: calendarItipOutbox.id }).from(calendarItipOutbox)
		.where(and(eq(calendarItipOutbox.userId, userId), eq(calendarItipOutbox.method, "CANCEL"), inArray(calendarItipOutbox.status, [...FAILED_DELIVERY_STATUSES]), match));
	let dismissed = 0;
	for (let index = 0; index < rows.length; index += 80) {
		const ids = rows.slice(index, index + 80).map((row) => row.id);
		await db.delete(calendarItipOutbox).where(and(eq(calendarItipOutbox.userId, userId), inArray(calendarItipOutbox.id, ids)));
		dismissed += ids.length;
	}
	if (v2 && dismissed) {
		await db.delete(calendarItipOutboxContent).where(sql`not exists (select 1 from ${calendarItipOutbox} where ${calendarItipOutbox.contentId} = ${calendarItipOutboxContent.id})`);
	}
	return dismissed;
}

/** Next revision for an explicit user retry of one guest's notice (never reused). */
export async function nextOutboxRevision(db: AppDatabase, input: { userId: string; eventId: string; uid: string; method: string; recipient: string; recurrenceId?: string; sequence: number }): Promise<number> {
	try {
		const v2 = await outboxColumnsReady(db);
		if (!v2) return 1;
		const rows = await db.select({ revision: calendarItipOutbox.revision }).from(calendarItipOutbox)
			.where(and(
				eq(calendarItipOutbox.userId, input.userId),
				eq(calendarItipOutbox.eventId, input.eventId),
				eq(calendarItipOutbox.uid, input.uid),
				eq(calendarItipOutbox.method, input.method),
				eq(calendarItipOutbox.recipient, input.recipient),
				eq(calendarItipOutbox.recurrenceId, input.recurrenceId ?? ""),
				eq(calendarItipOutbox.sequence, input.sequence),
			));
		return rows.reduce((max, row) => Math.max(max, row.revision ?? 0), 0) + 1;
	} catch (error) {
		if (isMissingTableError(error) || isMissingColumnError(error) || error instanceof TypeError) return 1;
		throw error;
	}
}

function normalizeDeliveryState(status: string | null | undefined): InviteDeliveryState | null {
	switch (status) {
		case "pending":
		case "sending":
			return "pending";
		case "sent":
			return "sent";
		case "refused":
		case "failed":
			return "refused";
		case "unknown":
			return "unknown";
		case "expired":
		case "skipped":
			return "expired";
		default:
			return null;
	}
}

function truncateError(error: unknown, token?: string | null): string {
	const message = error instanceof Error ? error.message : String(error ?? "unknown error");
	return maskICloudSecret(message, token).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, MAX_ERROR_CHARS);
}

async function loadMessage(env: CloudflareEnv, db: AppDatabase, messageId: string | null | undefined) {
	if (!messageId) return null;
	const [row] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
	return row ?? null;
}

async function messageAuthentication(env: CloudflareEnv, db: AppDatabase, message: typeof messages.$inferSelect): Promise<{ dmarc: "pass" | "fail" | undefined; signedBy: string | null; dmarcDomain: string | null }> {
	let signalResult: "pass" | "fail" | undefined;
	try {
		const signals = JSON.parse(message.spamSignals || "[]") as { id?: unknown }[];
		if (signals.some((signal) => signal.id === "dmarc_failed")) signalResult = "fail";
		else if (signals.some((signal) => signal.id === "dmarc_passed")) signalResult = "pass";
	} catch { /* no stored signals */ }
	if (signalResult === "fail") return { dmarc: "fail" as const, signedBy: null, dmarcDomain: null };
	if (!message.rawR2Key?.startsWith("inbound/") || !message.mailboxId) return { dmarc: signalResult, signedBy: null, dmarcDomain: null };
	const providers = await listMailboxReceivingProviders(db, [message.mailboxId]);
	const receivedByWorker = !isOffWorkers(env) && providers.length > 0 && providers.every((provider) => provider === "cloudflare");
	const receivedBySes = providers.length > 0 && providers.every((provider) => provider === "ses" || provider === "resend");
	if (!receivedByWorker && !receivedBySes) return { dmarc: signalResult, signedBy: null, dmarcDomain: null };
	const object = await env.BUCKET?.get(message.rawR2Key, { range: { offset: 0, length: 64 * 1024 } });
	if (!object) return { dmarc: signalResult, signedBy: null, dmarcDomain: null };
	const raw = await object.arrayBuffer();
	const fromAddress = getEmailAddress(message.fromAddr);
	const authentication = (receivedBySes ? readSesAuthentication(raw, fromAddress) : null)
		?? (receivedByWorker ? readCloudflareAuthentication(raw, fromAddress) : null);
	const status = authentication?.dmarc?.status?.toLowerCase();
	const dmarc = status === "pass" ? "pass" : status === "fail" ? "fail" : signalResult;
	return {
		dmarc,
		signedBy: authentication?.signedBy ?? null,
		dmarcDomain: dmarcDomainFromDetail(authentication?.dmarc?.detail),
	};
}

async function messageBodies(env: CloudflareEnv, message: typeof messages.$inferSelect) {
	let html = message.htmlBody;
	let text = message.textBody;
	let raw: string | null = null;
	if (message.rawR2Key) {
		try {
			const object = await env.BUCKET?.get(message.rawR2Key, { range: { offset: 0, length: rawScanBytes } });
			if (object) {
				const buffer = await object.arrayBuffer();
				raw = new TextDecoder().decode(buffer);
				try {
					const parsed = await parseRawMime(buffer);
					html = parsed.html ?? html;
					text = parsed.text ?? text;
				} catch { /* fall back to the stored bodies and text scan */ }
			}
		} catch { /* a missing object gives no link */ }
	}
	return { html, text, raw };
}

type FailureClass = "temporary" | "refused" | "unknown" | "deferred";

type DeliveryOutcome =
	| { ok: true; kind: "mail" | "icloud" }
	| { ok: false; kind: "mail" | "icloud"; failure: FailureClass; error: string; unconfirmed?: boolean };

function isICloudReplyRow(row: Pick<OutboxRow, "method" | "recipient">): boolean {
	return row.method === "REPLY" && isICloudOrganizer(row.recipient);
}

async function invitationOrganizerFromMessage(env: CloudflareEnv, db: AppDatabase, messageId: string | null): Promise<string | null> {
	if (!messageId) return null;
	try {
		const rows = await db.select({ contentType: messageAttachments.contentType, filename: messageAttachments.filename, r2Key: messageAttachments.r2Key, size: messageAttachments.size })
			.from(messageAttachments).where(eq(messageAttachments.messageId, messageId)).limit(10);
		const attachment = rows.find((entry) => /^text\/calendar/i.test(entry.contentType) || /\.ics$/i.test(entry.filename));
		if (!attachment || attachment.size > MAX_INVITE_BYTES) return null;
		const object = await env.BUCKET?.get(attachment.r2Key);
		if (!object) return null;
		const text = (await object.text()).replace(/\r?\n[ \t]/g, "");
		const match = /^ORGANIZER[^:]*:\s*(?:mailto:)?([^\r\n]+)/im.exec(text);
		const address = match ? getEmailAddress(match[1].trim()) : "";
		return address || null;
	} catch {
		return null;
	}
}

async function deliverICloudReply(env: CloudflareEnv, db: AppDatabase, row: OutboxRow, payload: OutboxPlanPayload): Promise<DeliveryOutcome> {
	const meta = payload.icloud?.[row.id];
	let organizerToken = "";
	try {
		const ready = await calendarSchemaReady(db);
		const multipleReady = ready && await calendarMultipleReady(db);
		const [eventRow] = await db.select(calendarEventColumns(ready, multipleReady)).from(calendarEvents)
			.where(and(eq(calendarEvents.id, row.eventId), eq(calendarEvents.userId, row.userId))).limit(1) as unknown as (typeof calendarEvents.$inferSelect)[];
		const messageId = meta?.inviteMessageId ?? eventRow?.inviteMessageId ?? null;
		const message = await loadMessage(env, db, messageId);
		if (!message) return { ok: false, kind: "icloud", failure: "refused", error: "icloud:no-invitation", unconfirmed: true };
		const storedOrganizer = getEmailAddress(eventRow?.organizer ?? "") || await invitationOrganizerFromMessage(env, db, messageId) || "";
		if (!storedOrganizer || !isICloudOrganizer(storedOrganizer)) return { ok: false, kind: "icloud", failure: "refused", error: "icloud:no-organizer", unconfirmed: true };
		organizerToken = storedOrganizer.slice(0, storedOrganizer.lastIndexOf("@"));
		const { dmarc, signedBy, dmarcDomain } = await messageAuthentication(env, db, message);
		if (!isAppleAuthenticatedSender({ from: message.fromAddr, dmarc, signedBy, dmarcDomain })) {
			return { ok: false, kind: "icloud", failure: "refused", error: "icloud:unverified-sender", unconfirmed: true };
		}
		const attendee = getEmailAddress(row.fromAddress ?? "").toLowerCase();
		const recipients = [...splitEmailAddressList(message.toAddr), ...splitEmailAddressList(message.ccAddr ?? "")].map((entry) => getEmailAddress(entry).toLowerCase());
		if (!attendee || !recipients.includes(attendee)) return { ok: false, kind: "icloud", failure: "refused", error: "icloud:attendee-mismatch", unconfirmed: true };
		const bodies = await messageBodies(env, message);
		const link = organizerToken ? extractICloudInvitationLink(bodies, row.uid, organizerToken) : null;
		if (!link) return { ok: false, kind: "icloud", failure: "refused", error: "icloud:no-link", unconfirmed: true };
		const response = meta?.response ?? (/PARTSTAT=(ACCEPTED|TENTATIVE|DECLINED)/i.exec(row.icsBody ?? "")?.[1]?.toLowerCase() as InviteResponse | undefined);
		if (response !== "accepted" && response !== "tentative" && response !== "declined") {
			return { ok: false, kind: "icloud", failure: "refused", error: "icloud:invalid-response", unconfirmed: true };
		}
		const [user] = await db.select({ timeZone: users.timeZone }).from(users).where(eq(users.id, row.userId)).limit(1);
		const timeZone = payload.timeZone ?? user?.timeZone ?? eventRow?.timeZone ?? "UTC";
		const readFirst = typeof meta?.readFirst === "boolean"
			? meta.readFirst
			: parseStoredInviteAnswer(message.inviteResponse)?.response === response;
		let outcome;
		try {
			outcome = await answerICloudInvitation({ link, response, timeZone, locale: payload.locale ?? "en", readFirst });
		} catch (error) {
			console.error("iCloud invitation reply failed", { eventId: row.eventId, error: maskICloudSecret(error instanceof Error ? error.message : String(error), organizerToken) });
			return { ok: false, kind: "icloud", failure: "unknown", error: "icloud:network", unconfirmed: true };
		}
		if (outcome.confirmed) return { ok: true, kind: "icloud" };
		if (outcome.reason === "gone") {
			// Apple deleted the event: declining needs no action and is done; accepting/tentative is final refused.
			if (response === "declined") return { ok: true, kind: "icloud" };
			return { ok: false, kind: "icloud", failure: "refused", error: "icloud:gone", unconfirmed: true };
		}
		console.error("iCloud invitation reply not confirmed", { eventId: row.eventId, reason: outcome.reason, status: outcome.status });
		// A response we definitely got with a 4xx is final; a timeout or failed read-back may have been accepted.
		const definite = outcome.reason === "invalid-link"
			|| outcome.reason === "redirect"
			|| (outcome.reason === "post-status" && outcome.status != null && outcome.status >= 400 && outcome.status < 500);
		return { ok: false, kind: "icloud", failure: definite ? "refused" : "unknown", error: `icloud:${outcome.reason}`, unconfirmed: true };
	} catch (error) {
		console.error("iCloud invitation reply failed", { eventId: row.eventId, error: truncateError(error, organizerToken) });
		return { ok: false, kind: "icloud", failure: "unknown", error: "icloud:error", unconfirmed: true };
	}
}

function classifyMailFailure(error: unknown): { failure: "temporary" | "refused" | "unknown"; error: string } {
	const message = truncateError(error);
	const refusal = readOutboundRecipientRefusal(error);
	if (refusal) return { failure: "refused", error: truncateError(refusal.message) };
	const failure = outboundFailureOf(error);
	if (failure) {
		if (failure.kind === "rejected" || failure.kind === "preparation") return { failure: "refused", error: message || failure.detail };
		if (failure.kind === "temporary" && failure.retrySafe) return { failure: "temporary", error: message || failure.detail };
		return { failure: "unknown", error: message || failure.detail };
	}
	if (/timeout|timed out|network error|fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED/i.test(message)) return { failure: "unknown", error: message };
	return { failure: "temporary", error: message };
}

async function deliverMail(env: CloudflareEnv, db: AppDatabase, row: OutboxRow, _payload: OutboxPlanPayload): Promise<DeliveryOutcome> {
	if (!(await isEmailAppOn(env))) return { ok: false, kind: "mail", failure: "deferred", error: "The email app is off" };
	let inReplyTo: string | null = null;
	let references: string[] | undefined;
	let threadId: string | null = null;
	if (row.method === "REPLY") {
		// The reply threads under the original invitation when its message is known.
		let messageId = _payload.icloud?.[row.id]?.inviteMessageId ?? null;
		if (!messageId) {
			try {
				const [eventRow] = await db.select({ inviteMessageId: calendarEvents.inviteMessageId }).from(calendarEvents)
					.where(and(eq(calendarEvents.id, row.eventId), eq(calendarEvents.userId, row.userId))).limit(1);
				messageId = eventRow?.inviteMessageId ?? null;
			} catch { /* legacy schema or deleted event: no threading header */ }
		}
		const message = messageId ? await loadMessage(env, db, messageId).catch(() => null) : null;
		if (message) {
			inReplyTo = message.providerMessageId;
			references = message.providerMessageId ? [message.providerMessageId] : undefined;
			threadId = message.threadId;
		}
	}
	const filename = row.method === "REPLY" ? "reply.ics" : "invite.ics";
	const type = row.method === "REPLY" ? "text/calendar; method=REPLY; charset=utf-8" : "text/calendar; charset=utf-8";
	try {
		await sendEmail(env, {
			userId: row.userId,
			mailboxId: row.mailboxId ?? "",
			from: row.fromAddress ?? "",
			to: row.method === "REPLY" ? [row.recipient] : row.recipient,
			subject: row.subject ?? "",
			text: row.textBody ?? "",
			...(inReplyTo ? { inReplyTo } : {}),
			...(references ? { references } : {}),
			...(threadId ? { threadId } : {}),
			// Scheduling retries must never leave one failed copy in Sent per attempt.
			discardFailedCopy: "always",
			attachments: [{ filename, type, content: new TextEncoder().encode(row.icsBody ?? "").buffer as ArrayBuffer }],
		});
		return { ok: true, kind: "mail" };
	} catch (error) {
		const classified = classifyMailFailure(error);
		return { ok: false, kind: "mail", failure: classified.failure, error: classified.error };
	}
}

async function deliverOutboxRow(env: CloudflareEnv, db: AppDatabase, row: OutboxRow, payload: OutboxPlanPayload): Promise<DeliveryOutcome> {
	if (isICloudReplyRow(row)) return deliverICloudReply(env, db, row, payload);
	return deliverMail(env, db, row, payload);
}

function safeRecipient(row: Pick<OutboxRow, "recipient">): string {
	return isICloudOrganizer(row.recipient) ? maskICloudSecret(row.recipient) : row.recipient;
}

function reportTerminalFailure(result: OutboxDeliveryResult, row: OutboxRow, error: string): void {
	const recipient = safeRecipient(row);
	if (isICloudReplyRow(row)) {
		(result.unconfirmed ??= []).push({ recipient, reason: error.replace(/^icloud:/, "") });
	} else {
		result.failed.push({ recipient, error });
	}
}

type DeliveryCategory = "delivered" | "temporary" | "refused" | "unknown" | "deferred" | "expired";

/**
 * Sends one already-claimed row and records its terminal/retry state. Returns the state category for the job
 * counters; failures are also added to `result` so immediate callers can report them in inviteErrors/unconfirmed.
 */
async function deliverAndRecord(
	env: CloudflareEnv,
	db: AppDatabase,
	row: OutboxRow,
	payload: OutboxPlanPayload,
	persisted: boolean,
	v2: boolean,
	nowRef: Date,
	result: OutboxDeliveryResult,
): Promise<DeliveryCategory> {
	let deliveryRow = row;
	let outcome: DeliveryOutcome | null = null;
	if (v2 && row.contentId) {
		const [content] = await db.select({ subject: calendarItipOutboxContent.subject, textBody: calendarItipOutboxContent.textBody, icsBody: calendarItipOutboxContent.icsBody })
			.from(calendarItipOutboxContent).where(eq(calendarItipOutboxContent.id, row.contentId)).limit(1);
		if (content) deliveryRow = { ...row, ...content };
		else outcome = { ok: false, kind: isICloudReplyRow(row) ? "icloud" : "mail", failure: "refused", error: "The invitation content is no longer available" };
	}
	if (!outcome) {
		try {
			outcome = await deliverOutboxRow(env, db, deliveryRow, payload);
		} catch (error) {
			outcome = {
				ok: false,
				kind: isICloudReplyRow(row) ? "icloud" : "mail",
				failure: "unknown",
				error: truncateError(error),
				...(isICloudReplyRow(row) ? { unconfirmed: true } : {}),
			};
		}
	}
	const doneAt = freshNow(nowRef);
	const recipient = safeRecipient(row);
	if (outcome.ok) {
		if (persisted) {
			await markOutboxRow(db, row.id, {
				status: "sent",
				sentAt: doneAt,
				lastError: null,
				updatedAt: doneAt,
				...(v2 ? { claimedAt: null, nextAttemptAt: null } : {}),
			});
			if (v2) await recordInviteStatus(db, row, "sent");
		}
		result.delivered.push(recipient);
		return "delivered";
	}
		if (outcome.failure === "deferred") {
		if (persisted) {
			if (await eventDeletedForRow(db, row)) {
				await expireStaleRow(db, row, v2, nowRef, "The event was deleted; this notice was not sent");
				return "expired";
			}
			if (v2 && await hasNewerOutboxRow(db, row, v2)) {
				await expireStaleRow(db, row, v2, nowRef);
				return "expired";
			}
			await markOutboxRow(db, row.id, {
				status: "pending",
				updatedAt: doneAt,
				...(v2 ? { claimedAt: null, nextAttemptAt: null } : {}),
			});
		}
		return "deferred";
	}
	let category: DeliveryCategory = outcome.failure;
	const error = outcome.error;
	if (persisted) {
		if (outcome.failure === "temporary") {
			if (await eventDeletedForRow(db, row)) {
				await expireStaleRow(db, row, v2, nowRef, "The event was deleted; this notice was not sent");
				return "expired";
			}
			if (v2 && await hasNewerOutboxRow(db, row, v2)) {
				await expireStaleRow(db, row, v2, nowRef);
				return "expired";
			}
			const attemptsAfter = (row.attempts ?? 0) + 1;
			const delay = RETRY_DELAYS_MS[attemptsAfter - 1];
			const createdAt = asDate(row.createdAt) ?? doneAt;
			const nextAttemptAt = typeof delay === "number" ? new Date(doneAt.getTime() + delay) : null;
			if (nextAttemptAt && nextAttemptAt.getTime() <= createdAt.getTime() + RETRY_WINDOW_MS) {
				await markOutboxRow(db, row.id, {
					status: "pending",
					lastError: error,
					...(v2
						? { nextAttemptAt, claimedAt: null, updatedAt: doneAt }
						: { updatedAt: nextAttemptAt }),
				});
			} else {
				category = "refused";
				await markOutboxRow(db, row.id, {
					status: "refused",
					lastError: error,
					updatedAt: doneAt,
					...(v2 ? { claimedAt: null, nextAttemptAt: null } : {}),
				});
				if (v2) await recordInviteStatus(db, row, "refused", error === "icloud:gone" ? "gone" : undefined);
			}
		} else if (outcome.failure === "refused") {
			await markOutboxRow(db, row.id, {
				status: "refused",
				lastError: error,
				updatedAt: doneAt,
				...(v2 ? { claimedAt: null, nextAttemptAt: null } : {}),
			});
			if (v2) await recordInviteStatus(db, row, "refused", error === "icloud:gone" ? "gone" : undefined);
		} else {
			await markOutboxRow(db, row.id, {
				status: "unknown",
				lastError: error,
				updatedAt: doneAt,
				...(v2 ? { claimedAt: null, nextAttemptAt: null } : {}),
			});
			if (v2) await recordInviteStatus(db, row, "unknown");
		}
	}
	if (outcome.kind === "icloud" || outcome.unconfirmed) {
		(result.unconfirmed ??= []).push({ recipient, reason: error.replace(/^icloud:/, "") });
	} else {
		if (category !== "temporary" || !persisted) console.warn(`Calendar scheduling mail to ${recipient} failed: ${error}`);
		result.failed.push({ recipient, error });
	}
	return category;
}

async function loadOutboxRows(db: AppDatabase, v2: boolean, ids?: string[]): Promise<OutboxRow[]> {
	if (ids) {
		const byId = new Map<string, OutboxRow>();
		for (let index = 0; index < ids.length; index += 80) {
			const chunk = ids.slice(index, index + 80);
			const rows = await db.select(outboxColumns(v2) as never).from(calendarItipOutbox).where(inArray(calendarItipOutbox.id, chunk)) as unknown as OutboxRow[];
			for (const row of rows) byId.set(row.id, row);
		}
		return ids.map((id) => byId.get(id)).filter((row): row is OutboxRow => !!row);
	}
	return await db.select(outboxColumns(v2) as never).from(calendarItipOutbox) as unknown as OutboxRow[];
}

function isMailRow(row: OutboxRow): boolean {
	return !isICloudReplyRow(row);
}

function terminalError(row: OutboxRow): string {
	if (row.lastError) return row.lastError;
	if (row.status === "expired") return "The invitation expired before it could be sent";
	if (row.status === "unknown") return "Delivery could not be confirmed; it will not be sent again automatically";
	return "The invitation was refused";
}

async function processFallbackRows(
	env: CloudflareEnv,
	db: AppDatabase,
	rows: OutboxDraft[],
	payload: OutboxPlanPayload,
	nowRef: Date,
	result: OutboxDeliveryResult,
	allowedMailboxes: Set<string> | null,
): Promise<void> {
	const emailOn = await isEmailAppOn(env);
	for (const draft of rows) {
		if (allowedMailboxes && (!draft.mailboxId || !allowedMailboxes.has(draft.mailboxId))) {
			if (!isICloudReplyRow(draft)) result.failed.push({ recipient: safeRecipient(draft), error: "Mailbox is not allowed for this key" });
			continue;
		}
		if (!isICloudReplyRow(draft) && !emailOn) continue;
		const row: OutboxRow = { ...draft, status: "pending", attempts: 0 };
		await deliverAndRecord(env, db, row, payload, false, false, nowRef, result);
	}
}

type OutboxQueue = { send: (message: unknown, options?: { delaySeconds?: number }) => Promise<unknown> };

function outboxQueue(env: CloudflareEnv): OutboxQueue | null {
	const queue = (env as unknown as { OUTBOUND_QUEUE?: OutboxQueue }).OUTBOUND_QUEUE;
	return queue && typeof queue.send === "function" ? queue : null;
}

async function hasDuePendingForContinuation(db: AppDatabase, v2: boolean, nowRef: Date, allowedMailboxes: Set<string> | null): Promise<boolean> {
	try {
		const dueCondition = v2
			? or(isNull(calendarItipOutbox.nextAttemptAt), lte(calendarItipOutbox.nextAttemptAt, nowRef))
			: lte(calendarItipOutbox.updatedAt, nowRef);
		const rows = await db.select({ id: calendarItipOutbox.id }).from(calendarItipOutbox)
			.where(and(
				eq(calendarItipOutbox.status, "pending"),
				dueCondition,
				gte(calendarItipOutbox.createdAt, new Date(nowRef.getTime() - OUTBOX_MAX_AGE_MS)),
				allowedMailboxes ? inArray(calendarItipOutbox.mailboxId, [...allowedMailboxes]) : undefined,
			))
			.limit(1);
		return rows.length > 0;
	} catch {
		return false;
	}
}

/** Continues the next portion on the existing outbound queue's plugin job; without a queue the app job finishes. */
async function maybeContinueOutbox(env: CloudflareEnv, db: AppDatabase, v2: boolean, nowRef: Date, allowedMailboxes: Set<string> | null, progress = true): Promise<void> {
	if (!progress) return;
	const queue = outboxQueue(env);
	if (!queue) return;
	if (!(await isEmailAppOn(env))) return;
	if (!(await hasDuePendingForContinuation(db, v2, nowRef, allowedMailboxes))) return;
	try {
		await queue.send({
			kind: "plugin.job",
			pluginId: "app-calendar",
			job: "calendar-itip-outbox",
			payload: allowedMailboxes ? { allowedMailboxIds: [...allowedMailboxes] } : {},
		});
	} catch (error) {
		console.warn("Calendar outbox continuation could not be queued", { error: truncateError(error) });
	}
}

export async function deliverOutboxPlan(env: CloudflareEnv, planId: string, options: SchedulingDeliveryOptions = {}): Promise<OutboxDeliveryResult> {
	const result: OutboxDeliveryResult = { planId, delivered: [], failed: [] };
	const payload = decodeOutboxPlanId(planId);
	if (!payload || payload.ids.length === 0) return result;
	const db = getDb(env);
	const nowRef = new Date();
	const allowedMailboxes = Array.isArray(options.allowedMailboxIds) ? new Set(options.allowedMailboxIds) : null;
	// A plan made before migration 0004 is kept in memory; deliver it even if the table appeared since.
	const fallback = fallbackPlans.get(planId);
	if (fallback) {
		fallbackPlans.delete(planId);
		await processFallbackRows(env, db, fallback, payload, nowRef, result, allowedMailboxes);
		if (result.unconfirmed && result.unconfirmed.length === 0) delete result.unconfirmed;
		return result;
	}
	if (!(await outboxTableReady(db))) {
		if (result.unconfirmed && result.unconfirmed.length === 0) delete result.unconfirmed;
		return result;
	}
	const v2 = await outboxColumnsReady(db);
	const rows = await loadOutboxRows(db, v2, payload.ids);
	const emailOn = await isEmailAppOn(env);
	const leaseCutoff = new Date(nowRef.getTime() - CLAIM_LEASE_MS);
	const expireCutoff = new Date(nowRef.getTime() - OUTBOX_MAX_AGE_MS);
	let attempted = 0;
	for (const row of rows) {
		if (row.status === "sent") continue;
		if (allowedMailboxes && (!row.mailboxId || !allowedMailboxes.has(row.mailboxId))) {
			// Never send outside the key's scope; leave the row for its owner, report the refusal to this caller.
			if (isICloudReplyRow(row)) (result.unconfirmed ??= []).push({ recipient: safeRecipient(row), reason: "mailbox not allowed" });
			else result.failed.push({ recipient: safeRecipient(row), error: "Mailbox is not allowed for this key" });
			continue;
		}
		if (row.status === "pending") {
			if (await eventDeletedForRow(db, row)) {
				await expireStaleRow(db, row, v2, nowRef, "The event was deleted; this notice was not sent");
				continue;
			}
			if (v2 && await hasNewerOutboxRow(db, row, v2)) {
				await expireStaleRow(db, row, v2, nowRef);
				continue;
			}
			const createdAt = asDate(row.createdAt);
			if (createdAt && createdAt.getTime() < expireCutoff.getTime()) {
				const doneAt = freshNow(nowRef);
				await markOutboxRow(db, row.id, {
					status: "expired",
					lastError: "The invitation expired before it could be sent",
					updatedAt: doneAt,
					...(v2 ? { claimedAt: null, nextAttemptAt: null } : {}),
				});
				if (v2) await recordInviteStatus(db, row, "expired");
				reportTerminalFailure(result, row, "The invitation expired before it could be sent");
				continue;
			}
			const dueAt = v2 ? asDate(row.nextAttemptAt) : asDate(row.updatedAt);
			if (dueAt && dueAt.getTime() > nowRef.getTime()) {
				reportTerminalFailure(result, row, row.lastError || "The invitation is waiting to retry");
				continue;
			}
			if (attempted >= IMMEDIATE_DELIVERY_ROWS) continue;
			if (isMailRow(row) && !emailOn) continue;
			if (!(await claimOutboxRow(db, row.id, nowRef, v2))) continue;
			attempted++;
			await deliverAndRecord(env, db, row, payload, true, v2, nowRef, result);
			continue;
		}
		if (row.status === "sending") {
			const claimedAt = v2 ? (asDate(row.claimedAt) ?? asDate(row.updatedAt)) : asDate(row.updatedAt);
			if (claimedAt && claimedAt.getTime() < leaseCutoff.getTime()) {
				if (v2 && await hasNewerOutboxRow(db, row, v2)) {
					await expireStaleRow(db, row, v2, nowRef);
					continue;
				}
				const doneAt = freshNow(nowRef);
				const error = "Delivery could not be confirmed after the worker stopped";
				await markOutboxRow(db, row.id, {
					status: "unknown",
					lastError: error,
					updatedAt: doneAt,
					...(v2 ? { claimedAt: null, nextAttemptAt: null } : {}),
				});
				if (v2) await recordInviteStatus(db, row, "unknown");
				reportTerminalFailure(result, row, error);
			}
			// A fresh sending row belongs to a parallel worker: do not send twice.
			continue;
		}
		// refused, unknown or expired rows are reported honestly where the caller looks today.
		reportTerminalFailure(result, row, terminalError(row));
	}
	if (result.unconfirmed && result.unconfirmed.length === 0) delete result.unconfirmed;
	await maybeContinueOutbox(env, db, v2, nowRef, allowedMailboxes, attempted > 0);
	return result;
}

export async function deliverPendingOutbox(env: CloudflareEnv, now: Date = new Date(), options: SchedulingDeliveryOptions = {}): Promise<OutboxJobResult> {
	const counts: OutboxJobResult = { delivered: 0, failed: 0, skipped: 0, refused: 0, unknown: 0, expired: 0, purged: 0 };
	const db = getDb(env);
	const allowedMailboxes = Array.isArray(options.allowedMailboxIds) ? new Set(options.allowedMailboxIds) : null;
	if (!(await outboxTableReady(db))) return counts;
	if (allowedMailboxes && allowedMailboxes.size === 0) return counts;
	const v2 = await outboxColumnsReady(db);
	const nowRef = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
	const leaseCutoff = new Date(nowRef.getTime() - CLAIM_LEASE_MS);
	const expireCutoff = new Date(nowRef.getTime() - OUTBOX_MAX_AGE_MS);
	const purgeCutoff = new Date(nowRef.getTime() - OUTBOX_PURGE_AGE_MS);

	// 1. A stale sending row had a dead worker: outcome unclear, mark unknown and never resend automatically.
	const sending = await db.select(outboxColumns(v2) as never).from(calendarItipOutbox).where(eq(calendarItipOutbox.status, "sending")) as unknown as OutboxRow[];
	const staleSending = sending.filter((row) => {
		const claimedAt = v2 ? (asDate(row.claimedAt) ?? asDate(row.updatedAt)) : asDate(row.updatedAt);
		return !!claimedAt && claimedAt.getTime() < leaseCutoff.getTime();
	});
	for (const row of staleSending) {
		if (v2 && await hasNewerOutboxRow(db, row, v2)) {
			await expireStaleRow(db, row, v2, nowRef);
			counts.expired++;
			continue;
		}
		const doneAt = freshNow(nowRef);
		await markOutboxRow(db, row.id, {
			status: "unknown",
			lastError: "Delivery could not be confirmed after the worker stopped",
			updatedAt: doneAt,
			...(v2 ? { claimedAt: null, nextAttemptAt: null } : {}),
		});
		if (v2) await recordInviteStatus(db, row, "unknown");
		counts.unknown++;
		counts.failed++;
	}

	// 2. Pending rows older than 48 h expire without sending.
	const stalePending = await db.select(outboxColumns(v2) as never).from(calendarItipOutbox)
		.where(and(eq(calendarItipOutbox.status, "pending"), lt(calendarItipOutbox.createdAt, expireCutoff))) as unknown as OutboxRow[];
	const doneAt = freshNow(nowRef);
	for (let index = 0; index < stalePending.length; index += 80) {
		const chunk = stalePending.slice(index, index + 80);
		const ids = chunk.map((row) => row.id);
		const values: Record<string, unknown> = {
			status: "expired",
			lastError: "The invitation expired before it could be sent",
			updatedAt: doneAt,
			...(v2 ? { claimedAt: null, nextAttemptAt: null } : {}),
		};
		await db.update(calendarItipOutbox).set(values as Partial<typeof calendarItipOutbox.$inferInsert>).where(inArray(calendarItipOutbox.id, ids));
		if (v2) for (const row of chunk) await recordInviteStatus(db, row, "expired");
	}
	counts.expired += stalePending.length;

	// 3. Sent rows are deleted after 7 days; failed rows (e.g. a deleted event's CANCEL) stay findable for 30 days.
	const failurePurgeCutoff = new Date(nowRef.getTime() - OUTBOX_FAILURE_PURGE_AGE_MS);
	const finished = await db.select({ id: calendarItipOutbox.id }).from(calendarItipOutbox)
		.where(or(
			and(inArray(calendarItipOutbox.status, [...FINISHED_STATUSES]), lt(calendarItipOutbox.updatedAt, purgeCutoff), or(ne(calendarItipOutbox.method, "CANCEL"), eq(calendarItipOutbox.status, "sent"))),
			and(eq(calendarItipOutbox.method, "CANCEL"), inArray(calendarItipOutbox.status, [...FAILED_DELIVERY_STATUSES]), lt(calendarItipOutbox.updatedAt, failurePurgeCutoff)),
		));
	for (let index = 0; index < finished.length; index += 80) {
		const ids = finished.slice(index, index + 80).map((row) => row.id);
		await db.delete(calendarItipOutbox).where(inArray(calendarItipOutbox.id, ids));
	}
	counts.purged += finished.length;
	if (v2) {
		await db.delete(calendarItipOutboxContent).where(sql`not exists (select 1 from ${calendarItipOutbox} where ${calendarItipOutbox.contentId} = ${calendarItipOutboxContent.id})`);
	}

	// 4. Small portion of due pending rows (index on status + next_attempt_at).
	const dueCondition = v2
		? or(isNull(calendarItipOutbox.nextAttemptAt), lte(calendarItipOutbox.nextAttemptAt, nowRef))
		: lte(calendarItipOutbox.updatedAt, nowRef);
	const allowedCondition = allowedMailboxes ? inArray(calendarItipOutbox.mailboxId, [...allowedMailboxes]) : undefined;
	const budget = options.statementBudget;
	const maxByBudget = budget ? Math.min(JOB_DELIVERY_ROWS, Math.max(0, Math.floor((budget.maxStatements - budget.statements) / OUTBOX_STATEMENTS_PER_ROW))) : JOB_DELIVERY_ROWS;
	if (budget && maxByBudget <= 0) {
		if (await hasDuePendingForContinuation(db, v2, nowRef, allowedMailboxes)) budget.deferred = true;
		return counts;
	}
	const rows = await db.select(outboxColumns(v2) as never).from(calendarItipOutbox)
		.where(and(
			eq(calendarItipOutbox.status, "pending"),
			dueCondition,
			gte(calendarItipOutbox.createdAt, expireCutoff),
			allowedCondition,
		))
		.orderBy(asc(calendarItipOutbox.createdAt), asc(calendarItipOutbox.id))
		.limit(maxByBudget) as unknown as OutboxRow[];
	if (!rows.length) return counts;
	const emailOn = await isEmailAppOn(env);
	const payload: OutboxPlanPayload = { ids: rows.map((row) => row.id) };
	const result: OutboxDeliveryResult = { planId: "", delivered: [], failed: [] };
	for (const row of rows) {
		if (allowedMailboxes && (!row.mailboxId || !allowedMailboxes.has(row.mailboxId))) { counts.skipped++; continue; }
		if (await eventDeletedForRow(db, row)) {
			await expireStaleRow(db, row, v2, nowRef, "The event was deleted; this notice was not sent");
			counts.expired++;
			continue;
		}
		if (v2 && await hasNewerOutboxRow(db, row, v2)) {
			await expireStaleRow(db, row, v2, nowRef);
			counts.expired++;
			continue;
		}
		if (isMailRow(row) && !emailOn) continue;
		if (!(await claimOutboxRow(db, row.id, nowRef, v2))) continue;
		if (budget) budget.statements += OUTBOX_STATEMENTS_PER_ROW;
		const category = await deliverAndRecord(env, db, row, payload, true, v2, nowRef, result);
		if (category === "delivered") counts.delivered++;
		else if (category === "deferred") counts.skipped++;
		else if (category === "expired") counts.expired++;
		else {
			counts.failed++;
			if (category === "refused") counts.refused++;
			else if (category === "unknown") counts.unknown++;
		}
	}
	await maybeContinueOutbox(env, db, v2, nowRef, allowedMailboxes, counts.delivered + counts.failed > 0);
	return counts;
}

