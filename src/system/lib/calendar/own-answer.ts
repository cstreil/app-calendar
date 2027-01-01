import { calendarEventIsOrigin } from "@mailflare/plugin-sdk/host/lib/calendar/origin";
import { lowerAddress } from "./jscalendar-util";

/** The invitation answers that can be copied onto the user's own participant. */
export type OwnAnswerStatus = "needs-action" | "accepted" | "tentative" | "declined";
const OWN_ANSWER_STATUSES: Record<string, true> = { "needs-action": true, accepted: true, tentative: true, declined: true };

export function ownAnswerStatus(value: unknown): OwnAnswerStatus | null {
	if (typeof value !== "string") return null;
	const status = value.trim().toLowerCase();
	return OWN_ANSWER_STATUSES[status] ? status as OwnAnswerStatus : null;
}

export type InvitationRow = {
	id?: string | null;
	organizer?: string | null;
	inviteSender?: string | null;
	responseStatus?: string | null;
	inviteMessageId?: string | null;
	attendees?: string | readonly string[] | null;
};

export function isReceivedInvitation(row: InvitationRow, ownAddresses: readonly string[] | null | undefined): boolean {
	if (!ownAddresses || !ownAddresses.length) return false;
	return !calendarEventIsOrigin({
		id: row.id ?? null,
		organizer: row.organizer ?? null,
		responseStatus: row.responseStatus ?? null,
		inviteMessageId: row.inviteMessageId ?? null,
		inviteSender: row.inviteSender ?? null,
		attendees: row.attendees ?? null,
	}, ownAddresses);
}

/**
 * The answer on a received invitation row, or null for an event the user organizes.
 * `response_status` holds the user's answer to a received invitation; the participant map can be stale.
 */
export function receivedInvitationAnswer(row: InvitationRow, ownAddresses: readonly string[] | null | undefined): OwnAnswerStatus | null {
	if (!isReceivedInvitation(row, ownAddresses)) return null;
	return ownAnswerStatus(row.responseStatus);
}

function timeMs(value: unknown): number | null {
	if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

export type OccurrenceRowLike = {
	recurrenceId?: Date | string | null;
	responseStatus?: string | null;
	davObjectId?: string | null;
	updatedAt?: Date | string | number | null;
};

export type OccurrenceResponseLike = {
	occurrenceMs?: number | string | Date | null;
	guest?: string | null;
	status?: string | null;
	updatedAt?: Date | string | number | null;
};

/**
 * The own answer stored for each occurrence: the newest of the DAV override row's responseStatus and
 * calendar_occurrence_responses rows for the user's own address. Occurrence responses win ties.
 */
export function occurrenceOwnAnswers(input: {
	master: InvitationRow;
	overrides?: readonly OccurrenceRowLike[] | null;
	occurrenceResponses?: readonly OccurrenceResponseLike[] | null;
	ownAddresses?: readonly string[] | null;
}): Map<number, OwnAnswerStatus> {
	const answers = new Map<number, OwnAnswerStatus>();
	if (!isReceivedInvitation(input.master, input.ownAddresses)) return answers;
	const own = new Set((input.ownAddresses ?? []).map(lowerAddress).filter(Boolean));
	const chosen = new Map<number, { status: OwnAnswerStatus; at: number }>();
	const consider = (ms: number, status: OwnAnswerStatus, at: number) => {
		const previous = chosen.get(ms);
		if (!previous || at > previous.at) chosen.set(ms, { status, at });
	};
	for (const row of input.occurrenceResponses ?? []) {
		if (!row.guest) continue;
		const guest = lowerAddress(row.guest);
		if (!guest || !own.has(guest)) continue;
		const ms = timeMs(row.occurrenceMs);
		if (ms === null || ms <= 0) continue;
		const status = ownAnswerStatus(row.status);
		if (!status) continue;
		consider(ms, status, timeMs(row.updatedAt) ?? 0);
	}
	for (const row of input.overrides ?? []) {
		if (!row.recurrenceId || row.davObjectId == null || row.davObjectId !== input.master.id) continue;
		const ms = timeMs(row.recurrenceId);
		if (ms === null) continue;
		const status = ownAnswerStatus(row.responseStatus);
		if (!status) continue;
		consider(ms, status, timeMs(row.updatedAt) ?? 0);
	}
	for (const [ms, entry] of chosen) answers.set(ms, entry.status);
	return answers;
}

/** True when a participant's email or calendar address is one of the user's own addresses. */
export function participantIsOwn(participant: { email?: unknown; calendarAddress?: unknown }, own: ReadonlySet<string>): boolean {
	for (const value of [participant.email, participant.calendarAddress]) {
		if (typeof value !== "string" || !value) continue;
		const address = lowerAddress(value);
		if (address && own.has(address)) return true;
	}
	return false;
}

/**
 * Copies an answer onto every own participant already in the invitation. Never adds one.
 * Several own aliases are all the same user, so they all carry the row's single answer.
 */
export function applyOwnAnswer(participants: Record<string, unknown>, ownAddresses: readonly string[] | null | undefined, status: OwnAnswerStatus | null): void {
	if (!status || !ownAddresses || !ownAddresses.length) return;
	const own = new Set(ownAddresses.map(lowerAddress).filter(Boolean));
	if (!own.size) return;
	for (const participant of Object.values(participants)) {
		if (!participant || typeof participant !== "object" || Array.isArray(participant)) continue;
		const entry = participant as { email?: unknown; calendarAddress?: unknown; participationStatus?: unknown };
		if (participantIsOwn(entry, own)) entry.participationStatus = status;
	}
}

/**
 * Applies an occurrence's own answer: the stored occurrence answer when there is one, else a
 * client-written PARTSTAT other than needs-action stays, else the master answer fills in.
 */
export function applyOccurrenceOwnAnswer(
	participants: Record<string, unknown>,
	ownAddresses: readonly string[] | null | undefined,
	storedAnswer: OwnAnswerStatus | null,
	fallbackAnswer: OwnAnswerStatus | null,
): void {
	if (!ownAddresses || !ownAddresses.length) return;
	const own = new Set(ownAddresses.map(lowerAddress).filter(Boolean));
	if (!own.size) return;
	for (const participant of Object.values(participants)) {
		if (!participant || typeof participant !== "object" || Array.isArray(participant)) continue;
		const entry = participant as { email?: unknown; calendarAddress?: unknown; participationStatus?: unknown };
		if (!participantIsOwn(entry, own)) continue;
		if (storedAnswer) {
			entry.participationStatus = storedAnswer;
			continue;
		}
		const current = typeof entry.participationStatus === "string" ? entry.participationStatus.trim().toLowerCase() : "";
		if (current && current !== "needs-action") continue;
		if (fallbackAnswer) entry.participationStatus = fallbackAnswer;
	}
}
