import type { JmapAreaContext, JmapMethodResult } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { readJmapUpload } from "@mailflare/plugin-sdk/host/lib/email/jmap-shared";
import { calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { isValidTimeZone, normalizeTimeZone } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { parseIcalendarToJscalendarEvents, MAX_CALENDAR_EVENT_BYTES } from "../system/lib/calendar/jscalendar";
import { calendarIdFor, calendarOwnAddresses, loadCalendarAccount } from "./events";

const UPLOAD_BLOB = /^up~upl_([A-Za-z0-9_-]+)$/;

/**
 * CalendarEvent/parse (draft-ietf-jmap-calendars-36 section 5.13): turns uploaded iCalendar blobs
 * into JSCalendar events without storing anything. Uses the converter caps (1 MiB, 40 VEVENTs)
 * and never fetches URLs.
 */
export async function calendarEventParse(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (!(await calendarSchemaReady(ctx.db))) return { type: "accountNotSupportedByMethod" };
	const blobIds = args.blobIds;
	if (!Array.isArray(blobIds) || blobIds.some((id) => typeof id !== "string")) {
		return { type: "invalidArguments", description: "blobIds must be an array of blob ids" };
	}
	const requested = [...new Set(blobIds as string[])];
	if (requested.length > 200) return { type: "requestTooLarge" };
	let timeZone: string | null = null;
	if (args.timeZone !== undefined && args.timeZone !== null) {
		if (typeof args.timeZone !== "string" || !isValidTimeZone(args.timeZone)) {
			return { type: "invalidArguments", description: "timeZone must be a valid IANA time zone" };
		}
		timeZone = normalizeTimeZone(args.timeZone);
	}
	const [account, ownAddresses] = await Promise.all([loadCalendarAccount(ctx), calendarOwnAddresses(ctx)]);
	const zone = timeZone ?? account.timeZone;
	const parsed: Record<string, unknown[]> = {};
	const notFound: string[] = [];
	const notParsable: string[] = [];
	for (const blobId of requested) {
		const match = UPLOAD_BLOB.exec(blobId);
		if (!match) {
			notFound.push(blobId);
			continue;
		}
		const upload = await readJmapUpload(ctx.env, ctx.userId, `upl_${match[1]}`);
		if (!upload) {
			notFound.push(blobId);
			continue;
		}
		if (upload.content.byteLength === 0 || upload.content.byteLength > MAX_CALENDAR_EVENT_BYTES) {
			notParsable.push(blobId);
			continue;
		}
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: false }).decode(upload.content);
		} catch {
			notParsable.push(blobId);
			continue;
		}
		const events = parseIcalendarToJscalendarEvents(text, {
			userId: ctx.userId,
			calendarId: calendarIdFor(ctx.userId),
			accountTimeZone: zone,
			ownAddresses,
		});
		if (!events.length) {
			notParsable.push(blobId);
			continue;
		}
		parsed[blobId] = events as unknown as unknown[];
	}
	return { accountId: ctx.accountId, parsed, notFound, notParsable };
}
