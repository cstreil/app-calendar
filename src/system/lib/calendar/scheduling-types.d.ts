/**
 * Contract between the JMAP calendar methods (WP4) and the scheduling/outbox module (WP5).
 *
 * Caller flow for CalendarEvent/set writes:
 * 1. Build `changes` with the stored snapshot (`before`, null on create) and the desired snapshot
 *    (`after`, null on destroy). `after.eventSequence` is the explicit client sequence or the
 *    current sequence when the client did not send one.
 * 2. await planScheduling(input) for every write, with `env` and sendSchedulingMessages true/false.
 *    With true, a refusal is returned before anything is written and carries the RFC 8620
 *    per-object SetError to put into notCreated/notUpdated/notDestroyed. With false it computes
 *    sequence rules only: no outbox rows, no mail and no refusal.
 * 3. Append `plan.statements` to the SAME db.batch as the event writes and commit. The statements
 *    insert the outbox rows (only when true) and, when needed, store the sequence the plan computed
 *    (plan.sequences[eventId]). Use plan.sequences in your own row write as well when convenient.
 * 4. After the batch committed, await deliverScheduling(env, plan.planId) when true. Failures are
 *    logged and stay in the outbox for the retry job; they never roll back the event.
 */

export type SchedulingDateValue = Date | string | number;

export type SchedulingParticipant = {
	email?: string | null;
	calendarAddress?: string | null;
	name?: string | null;
	kind?: string | null;
	role?: string | null;
	isOwner?: boolean;
	participationStatus?: string | null;
	expectReply?: boolean;
	scheduleSequence?: number | null;
	scheduleUpdated?: string | null;
	[key: string]: unknown;
};

export type SchedulingOverride = {
	/** Start of the occurrence this override replaces. */
	recurrenceId: SchedulingDateValue;
	startsAt?: SchedulingDateValue | null;
	endsAt?: SchedulingDateValue | null;
	/** True when the occurrence is excluded/cancelled instead of moved. */
	excluded?: boolean;
	title?: string | null;
	description?: string | null;
	location?: string | null;
	participants?: SchedulingParticipant[] | Record<string, SchedulingParticipant> | string | null;
	[key: string]: unknown;
};

/** Stored event snapshot accepted by planScheduling (row-like fields, dates as Date/ISO/ms). */
export type SchedulingEventState = {
	id: string;
	uid: string;
	title: string;
	description?: string | null;
	location?: string | null;
	startsAt: SchedulingDateValue;
	endsAt: SchedulingDateValue;
	allDay?: boolean;
	timeZone?: string | null;
	repeat?: string | null;
	repeatDays?: number[] | string | null;
	repeatAnchorDay?: number | null;
	repeatUntil?: SchedulingDateValue | null;
	repeatInterval?: number | null;
	repeatWeekday?: number | null;
	repeatWeek?: number | null;
	rrule?: string | null;
	/** Excluded occurrence starts (epoch ms, ISO or Date). */
	excludedOccurrences?: SchedulingDateValue[] | string | null;
	/** Overrides (moved/extra occurrences) known for this event. */
	overrides?: SchedulingOverride[];
	/** Alternative JSCalendar-style map (LocalDateTime or ISO keys) accepted as override source. */
	recurrenceOverrides?: Record<string, Record<string, unknown>> | null;
	organizer?: string | null;
	/** Participant map/array/JSON; legacy attendees/attendeeResponses are used as fallback. */
	participants?: SchedulingParticipant[] | Record<string, SchedulingParticipant> | string | null;
	attendees?: string[] | string | null;
	attendeeResponses?: Record<string, string> | string | null;
	responseStatus?: string | null;
	/** Outgoing revision stored on the event row (before/current) or requested on create (after). */
	eventSequence?: number | null;
	/** SEQUENCE of the received invitation revision; used for REPLY and CANCEL sequence rules. */
	inviteSequence?: number | null;
	inviteMessageId?: string | null;
	inviteSender?: string | null;
	isDraft?: boolean;
	mailboxId?: string | null;
	/** Explicit sender address chosen by the caller; falls back to organizer / own address. */
	fromAddress?: string | null;
	eventStatus?: string | null;
	reminderMinutes?: number | null;
	[key: string]: unknown;
};

/** Explicit message for legacy web flows that keep their exact wording/files (split, occurrence move, video retry). */
export type SchedulingManualMessage = {
	eventId: string;
	uid: string;
	method: "REQUEST" | "CANCEL" | "REPLY";
	sequence: number;
	recipients: string[];
	subject: string;
	text: string;
	ics: string;
	recurrenceId?: string | number | Date | null;
	mailboxId?: string | null;
	fromAddress?: string | null;
	filename?: string;
	attachmentType?: string;
	/** Explicit outbox revision for user-requested retries; omitted = deduplicated automatically. */
	revision?: number;
};

export type SchedulingChange = {
	action: "create" | "update" | "destroy";
	eventId: string;
	/** Row before this write; null on create. */
	before: SchedulingEventState | null;
	/** Row after this write; null on destroy. */
	after: SchedulingEventState | null;
	/** When set, only these messages are planned for the change (no diff-derived mail). */
	messages?: SchedulingManualMessage[];
};

export type SchedulingInput = {
	userId: string;
	/** Request environment carrying the database binding (passed by routes and JMAP context). */
	env?: CloudflareEnv;
	changes: SchedulingChange[];
	/** Only true sends mail; false/absent returns an empty plan and performs no side effect. */
	sendSchedulingMessages?: boolean;
	/** Mailbox-scoped API key scope: null/undefined unrestricted, an array allows only those mailbox ids. */
	allowedMailboxIds?: string[] | null;
	now?: Date;
	/** Own address list; loaded from the database when omitted. */
	ownAddresses?: string[];
	/** Interface language for mail text; defaults "en". */
	locale?: string;
	/** Fallback mailbox/from for changes whose snapshot lacks them. */
	mailboxId?: string | null;
	from?: string | null;
	/** Request time zone for all-day display; defaults to the event's or user's zone. */
	timeZone?: string | null;
};

/** RFC 8620 per-object SetError. */
export type SchedulingSetError = {
	type: "noSupportedScheduleMethods" | "forbidden";
	description?: string;
	[key: string]: unknown;
};

export type SchedulingRefusal = {
	ok: false;
	setError: SchedulingSetError;
	eventId: string;
	changeIndex: number;
};

export type SchedulingPlan = {
	ok: true;
	planId: string;
	/**
	 * Drizzle statements for the caller's db.batch: grouped supersede DELETEs, one shared content INSERT per
	 * change, multi-row outbox INSERTs, calendar_events.sent_uid and event_sequence UPDATEs when needed.
	 * With sendSchedulingMessages false only sequence updates can appear.
	 */
	statements: unknown[];
	/** Final event sequence per event id (create/update/destroy) that the caller should store. */
	sequences: Record<string, number>;
	/** Number of planned outbox messages (0 = nothing to deliver). */
	messageCount: number;
};

export type SchedulingDeliveryResult = {
	planId: string;
	delivered: string[];
	/** Refused, unknown/expired or waiting-to-retry rows, reported honestly to the immediate caller. */
	failed: { recipient: string; error: string }[];
	/** iCloud answers that could not be confirmed (no mail fallback). */
	unconfirmed?: { recipient: string; reason: string }[];
};

export type SchedulingDeliveryOptions = {
	/** Mailbox-scoped API key scope: null/undefined unrestricted; rows outside the list are never sent. */
	allowedMailboxIds?: string[] | null;
	/** Shared Worker invocation statement budget for built-in queue jobs. */
	statementBudget?: { statements: number; maxStatements: number; deferred?: boolean };
};

export declare function planScheduling(input: SchedulingInput): Promise<SchedulingPlan | SchedulingRefusal>;
export declare function deliverScheduling(env: CloudflareEnv, planId: string, options?: SchedulingDeliveryOptions): Promise<SchedulingDeliveryResult>;
