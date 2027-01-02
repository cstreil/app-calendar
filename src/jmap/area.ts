import type { JmapAreaAdapter } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { calendarMultipleReady, calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { calendarChanges, calendarGet, calendarSet } from "./calendar";
import {
	CALENDARS_CAPABILITY,
	CALENDARS_PARSE_CAPABILITY,
	CALENDARS_VENDOR_CAPABILITY,
	CALENDAR_LIMITS,
	calendarEventChanges,
	calendarEventCopy,
	calendarEventGet,
	calendarEventSet,
	calendarStateToken,
	ensureCalendarReadReady,
} from "./events";
import { calendarEventQuery, calendarEventQueryChanges } from "./query";
import { calendarEventParse } from "./parse";
import { participantIdentityChanges, participantIdentityGet, participantIdentitySet, participantIdentityState } from "./identities";
import {
	calendarEventNotificationChanges,
	calendarEventNotificationGet,
	calendarEventNotificationQuery,
	calendarEventNotificationQueryChanges,
	calendarEventNotificationSet,
} from "./notifications";

async function calendarAccountCapability(ctx: Parameters<JmapAreaAdapter["accountCapability"]>[0]): Promise<Record<string, unknown> | null> {
	if (ctx.auth.user?.calendarEnabled === false) return null;
	if (!(await calendarSchemaReady(ctx.db))) return null;
	const multipleReady = await calendarMultipleReady(ctx.db);
	return {
		maxCalendarsPerEvent: CALENDAR_LIMITS.maxCalendarsPerEvent,
		minDateTime: CALENDAR_LIMITS.minDateTime,
		maxDateTime: CALENDAR_LIMITS.maxDateTime,
		maxExpandedQueryDuration: CALENDAR_LIMITS.maxExpandedQueryDuration,
		maxParticipantsPerEvent: CALENDAR_LIMITS.maxParticipantsPerEvent,
		mayCreateCalendar: multipleReady && ctx.auth.mailboxIds === null,
	};
}

async function calendarStates(ctx: Parameters<JmapAreaAdapter["states"]>[0]): Promise<Record<string, string>> {
	const [token, identityState] = await Promise.all([calendarStateToken(ctx), participantIdentityState(ctx)]);
	return { Calendar: token, CalendarEvent: token, ParticipantIdentity: identityState, CalendarEventNotification: token };
}

/** The calendars area: Calendar, CalendarEvent, ParticipantIdentity and CalendarEventNotification over the calendar rows. */
const adapter: JmapAreaAdapter = {
	area: "calendars",
	capability: CALENDARS_CAPABILITY,
	sessionCapability: {},
	extraCapabilities: [
		{ capability: CALENDARS_PARSE_CAPABILITY, sessionCapability: {} },
		{ capability: CALENDARS_VENDOR_CAPABILITY, sessionCapability: {}, accountCapability: {}, primaryAccount: true },
	],
	eventTypes: ["Calendar", "CalendarEvent", "ParticipantIdentity", "CalendarEventNotification"],
	accountCapability: calendarAccountCapability,
	methods: {
		"Calendar/get": calendarGet,
		"Calendar/changes": calendarChanges,
		"Calendar/set": calendarSet,
		"CalendarEvent/get": calendarEventGet,
		"CalendarEvent/changes": calendarEventChanges,
		"CalendarEvent/query": calendarEventQuery,
		"CalendarEvent/queryChanges": calendarEventQueryChanges,
		"CalendarEvent/set": calendarEventSet,
		"CalendarEvent/copy": calendarEventCopy,
		"CalendarEvent/parse": calendarEventParse,
		"ParticipantIdentity/get": participantIdentityGet,
		"ParticipantIdentity/changes": participantIdentityChanges,
		"ParticipantIdentity/set": participantIdentitySet,
		"CalendarEventNotification/get": calendarEventNotificationGet,
		"CalendarEventNotification/changes": calendarEventNotificationChanges,
		"CalendarEventNotification/set": calendarEventNotificationSet,
		"CalendarEventNotification/query": calendarEventNotificationQuery,
		"CalendarEventNotification/queryChanges": calendarEventNotificationQueryChanges,
	},
	collectionId: (ctx) => `cal:${ctx.userId}`,
	states: calendarStates,
	beforeRead: ensureCalendarReadReady,
};

export default adapter;
