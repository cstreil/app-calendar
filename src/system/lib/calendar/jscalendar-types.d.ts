/**
 * Shared JSCalendar 2.0 types for the calendar converter (WP3), imported by the JMAP calendar methods (WP4).
 * These are pure data shapes: rows as they come from the calendar tables, JSCalendar objects as sent on the wire,
 * and the raw-preserving iCalendar model used to keep every unmapped line byte for byte.
 */

export type JsonObject = Record<string, unknown>;
/** A JSCalendar LocalDateTime: `YYYY-MM-DDTHH:MM:SS` in the event's time zone (floating when none is given). */
export type LocalDateTime = string;
/** A JSCalendar UTCDateTime: `YYYY-MM-DDTHH:MM:SSZ` (fractional seconds allowed). */
export type UTCDateTime = string;
/** An iCalendar / JSCalendar duration, e.g. `PT1H`, `P1D`. */
export type Duration = string;
export type JscalendarId = string;
export type IcalWeekday = "mo" | "tu" | "we" | "th" | "fr" | "sa" | "su";

export type JscalendarNDay = { "@type"?: "NDay"; day: IcalWeekday; nthOfPeriod?: number };

/** RecurrenceRule (jscal-bis section 3.3.3); `bySetPosition` is also accepted as `bySetPos` on input. */
export type JscalendarRecurrenceRule = {
	"@type"?: "RecurrenceRule";
	frequency: "secondly" | "minutely" | "hourly" | "daily" | "weekly" | "monthly" | "yearly";
	interval?: number;
	rscale?: string;
	skip?: "omit" | "backward" | "forward";
	firstDayOfWeek?: IcalWeekday;
	/** Accepted alias of `firstDayOfWeek` (RFC 5545 WKST). */
	wkst?: IcalWeekday;
	byDay?: JscalendarNDay[];
	byMonthDay?: number[];
	byMonth?: string[];
	byYearDay?: number[];
	byWeekNo?: number[];
	byHour?: number[];
	byMinute?: number[];
	bySecond?: number[];
	bySetPosition?: number[];
	/** Accepted alias of `bySetPosition`. */
	bySetPos?: number[];
	count?: number;
	until?: LocalDateTime;
	[key: string]: unknown;
};

export type JscalendarParticipant = {
	"@type"?: "Participant";
	name?: string;
	email?: string;
	calendarAddress?: string;
	kind?: string;
	role?: "chair" | "required" | "optional" | "informational";
	isOwner?: boolean;
	participationStatus?: "needs-action" | "accepted" | "declined" | "tentative" | "delegated";
	expectReply?: boolean;
	sentBy?: string;
	delegatedTo?: Record<string, boolean>;
	delegatedFrom?: Record<string, boolean>;
	memberOf?: Record<string, boolean>;
	scheduleSequence?: number;
	scheduleUpdated?: UTCDateTime;
	[key: string]: unknown;
};

export type JscalendarTrigger =
	| { "@type": "OffsetTrigger"; offset: Duration; relativeTo?: "start" | "end"; [key: string]: unknown }
	| { "@type": "AbsoluteTrigger"; when: UTCDateTime; [key: string]: unknown }
	| { "@type"?: string; [key: string]: unknown };

export type JscalendarRelation = {
	"@type"?: "Relation";
	relation?: Record<string, boolean>;
	[key: string]: unknown;
};

export type JscalendarAlert = {
	"@type"?: "Alert";
	action?: string;
	trigger?: JscalendarTrigger;
	acknowledged?: UTCDateTime;
	relatedTo?: Record<string, JscalendarRelation>;
	[key: string]: unknown;
};

export type JscalendarLocation = {
	"@type"?: "Location";
	name?: string;
	description?: string;
	locationTypes?: Record<string, boolean>;
	coordinates?: string;
	timeZone?: string;
	[key: string]: unknown;
};

export type JscalendarVirtualLocation = {
	"@type"?: "VirtualLocation";
	uri: string;
	name?: string;
	description?: string;
	[key: string]: unknown;
};

export type JscalendarLink = {
	"@type"?: "Link";
	href: string;
	contentType?: string;
	size?: number;
	rel?: string;
	cid?: string;
	title?: string;
	display?: Record<string, boolean>;
	blobId?: string;
	[key: string]: unknown;
};

/** A JSCalendar 2.0 Event. Unknown properties are kept as they were (jscal-bis section 1.7.4). */
export type JscalendarEvent = {
	"@type"?: "Event";
	version?: "2.0";
	id?: string | null;
	baseEventId?: string | null;
	uid?: string;
	created?: UTCDateTime;
	updated?: UTCDateTime;
	sequence?: number;
	calendarIds?: Record<string, boolean> | null;
	isOrigin?: boolean | null;
	isDraft?: boolean | null;
	useDefaultAlerts?: boolean;
	title?: string;
	description?: string | null;
	descriptionContentType?: "text/plain";
	start?: LocalDateTime;
	duration?: Duration;
	timeZone?: string | null;
	endTimeZone?: string | null;
	showWithoutTime?: boolean;
	recurrenceRule?: JscalendarRecurrenceRule | null;
	recurrenceOverrides?: Record<string, JscalendarPatchObject> | null;
	recurrenceId?: LocalDateTime | null;
	recurrenceIdTimeZone?: string | null;
	status?: "confirmed" | "tentative" | "cancelled";
	privacy?: "public" | "private" | "secret";
	organizerCalendarAddress?: string | null;
	participants?: Record<string, JscalendarParticipant> | null;
	relatedTo?: Record<string, JscalendarRelation> | null;
	alerts?: Record<string, JscalendarAlert> | null;
	locations?: Record<string, JscalendarLocation> | null;
	mainLocationId?: string | null;
	virtualLocations?: Record<string, JscalendarVirtualLocation> | null;
	color?: string;
	keywords?: Record<string, boolean>;
	categories?: Record<string, boolean>;
	links?: Record<string, JscalendarLink> | null;
	freeBusyStatus?: "free" | "busy";
	priority?: number;
	locale?: string;
	iCalendar?: ICalComponent | null;
	method?: string;
	[key: string]: unknown;
};

/** A flat JMAP patch object: keys are JSON Pointer paths (with or without a leading slash), values are replacements; null removes. */
export type JscalendarPatchObject = Record<string, unknown>;

/** A value of the raw iCalendar model (draft-calext-jscalendar-icalendar section 5.1, jCal arrays per RFC 7265). */
export type ICalProperty = {
	"@type"?: "ICalProperty";
	name: string;
	valueType?: string;
	parameters?: Record<string, string | string[]>;
};
export type ICalComponent = {
	"@type"?: "ICalComponent";
	name: string;
	properties?: unknown[][];
	components?: unknown[][];
	convertedProperties?: Record<string, ICalProperty>;
};

/** The calendar_events row shape the converter reads; the nullable columns added for JMAP are optional so old databases work too. */
export type CalendarEventRow = {
	id: string;
	userId?: string;
	mailboxId?: string | null;
	title: string;
	description: string;
	location: string;
	attendees: string;
	attendeeResponses?: string | null;
	color?: string | null;
	repeat: "none" | "daily" | "weekly" | "monthly" | "weekdays" | "yearly" | "custom";
	repeatDays: string;
	repeatAnchorDay: number | null;
	repeatUntil: Date | null;
	repeatInterval?: number | null;
	repeatWeekday?: number | null;
	repeatWeek?: number | null;
	excludedOccurrences: string;
	timeZone: string | null;
	startsAt: Date;
	endsAt: Date;
	reminderMinutes?: number | null;
	lastRemindedStart?: Date | null;
	responseStatus?: string | null;
	inviteMessageId?: string | null;
	inviteSender?: string | null;
	inviteSequence?: number | null;
	eventSequence?: number | null;
	rrule?: string | null;
	recurrenceId?: Date | null;
	davObjectId?: string | null;
	allDay: boolean;
	createdAt: Date;
	updatedAt: Date;
	/** Nullable columns added by the calendar JMAP migration; absent or null on the old schema. */
	uid?: string | null;
	organizer?: string | null;
	privacy?: string | null;
	eventStatus?: string | null;
	participants?: string | null;
	alerts?: string | null;
	freeBusyStatus?: string | null;
	inviteDtstamp?: Date | null;
	isDraft?: boolean | null;
	useDefaultAlerts?: boolean | null;
	extra?: string | null;
	/** Multiple calendars: collection id (null = base) and whether the event uses its calendar's colour. */
	calendarId?: string | null;
	useCalendarColor?: boolean;
};

/** One calendar_event_overrides row (a moved occurrence or an RDATE extra occurrence). */
export type CalendarEventOverrideRow = {
	id: string;
	eventId?: string;
	occurrenceMs: number;
	startsAt: Date;
	endsAt: Date;
	title?: string | null;
	description?: string | null;
	location?: string | null;
	createdAt?: Date;
	updatedAt?: Date;
};

/** One calendar_occurrence_responses row (a guest's answer for a single occurrence). */
export type CalendarOccurrenceResponseRow = {
	id: string;
	eventId?: string;
	occurrenceMs: number;
	guest: string;
	status: string;
	updatedAt?: Date;
};

/** Everything the converter needs to turn one event into JSCalendar. */
export type CalendarEventInput = {
	id?: string;
	userId?: string;
	calendarId?: string;
	master: CalendarEventRow;
	/** DAV override rows: calendar_events rows with davObjectId = master.id and recurrenceId set. */
	davOverrides?: CalendarEventRow[];
	occurrenceOverrides?: CalendarEventOverrideRow[];
	occurrenceResponses?: CalendarOccurrenceResponseRow[];
	storedBody?: string | null;
	storedUid?: string | null;
	ownAddresses?: string[];
	accountTimeZone?: string | null;
	/** Include the raw unknown parts of the stored body as `iCalendar` (only when explicitly requested). */
	includeICalendar?: boolean;
	/** Parse-output metadata (CalendarEvent/parse): id/baseEventId/calendarIds/isDraft/isOrigin are null. */
	parseOutput?: boolean;
};

/** The row state behind one JSCalendar event: master row, DAV override rows, occurrence overrides, occurrence replies and the stored iCalendar body. */
export type CalendarEventState = {
	uid: string;
	master: CalendarEventRow;
	davOverrides: CalendarEventRow[];
	occurrenceOverrides: CalendarEventOverrideRow[];
	occurrenceResponses: CalendarOccurrenceResponseRow[];
	body: string | null;
};

export type JscalendarReadOptions = {
	calendarId?: string;
	ownAddresses?: string[];
	accountTimeZone?: string | null;
	storedUid?: string | null;
	includeICalendar?: boolean;
	parseOutput?: boolean;
	now?: Date;
};

export type JscalendarWriteOptions = {
	userId?: string;
	calendarId?: string;
	ownAddresses?: string[];
	accountTimeZone?: string | null;
	/** Base stored body to merge into; null/undefined builds a fresh canonical VCALENDAR. */
	baseBody?: string | null;
	/** Server time and new uid for create. */
	now?: Date;
	uid?: string;
	/** Existing JSCalendar event, when validating a patch. */
	existing?: JscalendarEvent;
	/** True when the caller updates a received invitation (non-origin rules). */
	isOrigin?: boolean;
};

export type ValidationIssue = { property: string; description: string };

export type JscalendarPatchError = {
	type: "invalidPatch" | "invalidProperties" | "forbidden" | "invalidArguments" | "tooLarge";
	properties?: string[];
	description?: string;
};

export type JscalendarPatchResult =
	| { ok: true; event: JscalendarEvent; state: CalendarEventState; changed: boolean; changedProperties: string[] }
	| { ok: false; error: JscalendarPatchError };

/** The parsed rows of one stored iCalendar resource, with the original body kept as the raw source. */
export type ParsedCalendarRows = {
	uid: string;
	master: CalendarEventRow;
	davOverrides: CalendarEventRow[];
	occurrenceOverrides: CalendarEventOverrideRow[];
	occurrenceResponses: CalendarOccurrenceResponseRow[];
	body: string;
	method?: string;
};

/** A raw iCalendar line kept verbatim (folding and terminator included). */
export type RawIcsLine = { raw: string; text: string; eol: string };
export type RawIcsProperty = RawIcsLine & { name: string; params: Record<string, string>; value: string };
export type RawIcsComponent = {
	name: string;
	begin: RawIcsLine;
	end: RawIcsLine;
	items: (RawIcsProperty | RawIcsComponent | { kind: "junk"; raw: string })[];
};
export type RawIcsDocument = { root: RawIcsComponent; before: string; after: string; eol: string };
