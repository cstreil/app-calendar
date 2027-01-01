import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-calendar-zone-count-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const contents = `
export * from "./extensions/plugin-app-calendar/src/system/lib/calendar/jscalendar.ts";
export { mergeCalendarBody } from "./extensions/plugin-app-calendar/src/dav/calendar-merge.ts";
export { parseCalendarObject } from "./extensions/plugin-app-calendar/src/dav/calendar-parse.ts";
export { renderCalendarObject } from "./extensions/plugin-app-calendar/src/dav/calendar-render.ts";
export { occursInRange } from "./extensions/plugin-app-calendar/src/dav/calendar-store.ts";
export { expandCalendarEvents, calendarTimeZone, calendarAnchorDay } from "./extensions/plugin-app-calendar/src/pages/(calendar)/calendar/utils.ts";
export { expandToolEvents } from "./src/lib/calendar/tool-occurrences.ts";
export { dueReminderOccurrences } from "./src/lib/calendar/reminder-utils.ts";
export { buildCalendarFeed } from "./extensions/plugin-app-calendar/src/system/lib/calendar/feed.ts";
export { busyCheck, repeatsDuring } from "./extensions/plugin-app-calendar/src/system/lib/calendar/booking-service.ts";
export { expandEventStarts } from "./src/lib/calendar/rrule.ts";
`;
await build({
	stdin: { contents, resolveDir: root, sourcefile: "calendar-zone-count-entry.ts", loader: "ts" },
	outfile: join(dir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	alias: { "@": join(root, "src") },
	external: [
		"better-sqlite3", "pg", "postgres", "mysql2", "@neondatabase/serverless", "@planetscale/database",
		"@libsql/client", "@electric-sql/pglite", "bun:sqlite", "cloudflare:workers",
	],
	logLevel: "silent",
});
const {
	createCalendarEventState, applyCalendarEventPatch, calendarEventToJscalendar, parseIcalendarObjectRows, mergeCalendarBody, parseCalendarObject,
	renderCalendarObject, occursInRange, expandCalendarEvents, calendarTimeZone, calendarAnchorDay, expandToolEvents, dueReminderOccurrences,
	buildCalendarFeed, busyCheck, repeatsDuring, expandEventStarts,
} = await import(pathToFileURL(join(dir, "entry.mjs")).href);

const options = {
	userId: "u1",
	calendarId: "cal-u1",
	accountTimeZone: "Europe/Berlin",
	ownAddresses: ["owner@example.test"],
	now: new Date("2026-10-01T00:00:00Z"),
};
const inputOfState = (state) => ({
	...options,
	master: state.master,
	davOverrides: state.davOverrides,
	occurrenceOverrides: state.occurrenceOverrides,
	occurrenceResponses: state.occurrenceResponses,
	storedBody: state.body,
	storedUid: state.uid,
});
const iso = (dates) => dates.map((date) => new Date(date).toISOString());
const webEvent = (row) => ({
	...row,
	startsAt: new Date(row.startsAt).toISOString(),
	endsAt: new Date(row.endsAt).toISOString(),
	repeatUntil: row.repeatUntil ? new Date(row.repeatUntil).toISOString() : null,
});

function assertReadersAgree(row, expectedInstants, slots) {
	const start = new Date("2026-10-01T00:00:00Z");
	const end = new Date("2026-11-10T00:00:00Z");
	assert.deepEqual(iso(expandEventStarts(row, start, end)), expectedInstants, "host rrule expansion");
	const web = webEvent(row);
	assert.equal(calendarTimeZone(web), "Europe/Berlin", "web reader uses the stored row zone");
	assert.deepEqual(iso(expandCalendarEvents([web], start, end).map((event) => event.startsAt)), expectedInstants, "web expansion");
	assert.deepEqual(iso(expandToolEvents([row], start, end).map((occurrence) => occurrence.startsAt)), expectedInstants, "tools/reminders expansion");
	for (const [occurrenceIso, reminderNow] of slots.reminders) {
		const due = dueReminderOccurrences({ ...row, reminderMinutes: 0, updatedAt: new Date("2026-10-01T00:00:00Z") }, new Date(reminderNow), 0, 5);
		assert.deepEqual(iso(due.map((occurrence) => occurrence.start)), [occurrenceIso], `reminder at ${reminderNow}`);
	}
	const feed = buildCalendarFeed([row], { name: "M", now: new Date("2026-10-01T00:00:00Z") });
	const parsedFeed = parseIcalendarObjectRows(feed, { ...options, id: "evt_feed" });
	assert.equal(parsedFeed.error, undefined, JSON.stringify(parsedFeed.error));
	assert.deepEqual(iso(expandEventStarts(parsedFeed.master, start, end)), expectedInstants, "feed expansion by a CalDAV client");
	const resource = { id: row.id, name: "a.ics", uid: row.uid, master: row, overrides: [] };
	const rendered = renderCalendarObject(resource, "Europe/Berlin");
	const parsedRendered = parseCalendarObject(rendered, "Europe/Berlin", []);
	assert.equal(parsedRendered.error, undefined, JSON.stringify(parsedRendered.error));
	assert.deepEqual(iso(expandEventStarts(parsedRendered.master, start, end)), expectedInstants, "CalDAV GET body expansion");
	const busy = busyCheck([row], start, end);
	for (const slot of slots.busy) {
		const [from, to, expected] = slot;
		const at = [new Date(from), new Date(to)];
		assert.equal(repeatsDuring(row, ...at), expected, `booking repeatsDuring ${from}`);
		assert.equal(busy(...at), expected, `booking busyCheck ${from}`);
		assert.equal(occursInRange(resource, ...at).match, expected, `CalDAV occursInRange ${from}`);
	}
}

test("floating series rows store the account zone and all readers agree across DST", () => {
	const created = createCalendarEventState({
		"@type": "Event", title: "float", start: "2026-10-19T09:00:00", duration: "PT1H",
		recurrenceRule: { "@type": "RecurrenceRule", frequency: "weekly", count: 3 },
	}, options);
	assert.equal(created.ok, true, JSON.stringify(created.error));
	assert.equal(created.state.master.timeZone, "Europe/Berlin", "floating rows store the account zone");
	assert.equal(created.state.master.startsAt.toISOString(), "2026-10-19T07:00:00.000Z");
	const jmap = calendarEventToJscalendar(inputOfState(created.state), { calendarId: options.calendarId });
	assert.equal(jmap.timeZone, undefined, "floating semantics stay from the body");
	assert.equal(jmap.start, "2026-10-19T09:00:00");
	assert.equal(jmap.recurrenceRule.count, 3);
	const expected = ["2026-10-19T07:00:00.000Z", "2026-10-26T08:00:00.000Z", "2026-11-02T08:00:00.000Z"];
	assertReadersAgree(created.state.master, expected, {
		reminders: [
			["2026-10-19T07:00:00.000Z", "2026-10-19T07:00:00.000Z"],
			["2026-10-26T08:00:00.000Z", "2026-10-26T08:00:00.000Z"],
		],
		busy: [
			["2026-10-19T07:15:00Z", "2026-10-19T07:30:00Z", true],
			["2026-10-19T08:15:00Z", "2026-10-19T08:30:00Z", false],
			["2026-10-26T07:15:00Z", "2026-10-26T07:30:00Z", false],
			["2026-10-26T08:15:00Z", "2026-10-26T08:30:00Z", true],
		],
	});
	const floatingBody = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:float-ics", "DTSTAMP:20261001T000000Z", "DTSTART:20261019T090000", "DTEND:20261019T100000", "RRULE:FREQ=WEEKLY;COUNT=3", "SUMMARY:x", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
	const parsedRows = parseIcalendarObjectRows(floatingBody, { ...options, id: "evt_float" });
	assert.equal(parsedRows.error, undefined);
	assert.equal(parsedRows.master.timeZone, "Europe/Berlin", "converter rows use the same account-zone rule");
	const parsedCalDav = parseCalendarObject(floatingBody, "Europe/Berlin", []);
	assert.equal(parsedCalDav.error, undefined);
	assert.equal(parsedCalDav.master.timeZone, "Europe/Berlin", "CalDAV rows use the same account-zone rule");
	assert.deepEqual(iso(expandEventStarts(parsedRows.master, new Date("2026-10-01"), new Date("2026-11-10"))), expected);
	const caldavInput = {
		...options, id: "evt_float", master: parsedCalDav.master, davOverrides: parsedCalDav.overrides, occurrenceOverrides: [],
		occurrenceResponses: [], storedBody: floatingBody, storedUid: parsedCalDav.uid,
	};
	const longer = applyCalendarEventPatch(caldavInput, { duration: "PT2H" }, options);
	assert.equal(longer.ok, true, JSON.stringify(longer.error));
	assert.equal(longer.state.master.timeZone, "Europe/Berlin", "a duration patch keeps the account zone in the row");
	assert.deepEqual(iso(expandEventStarts(longer.state.master, new Date("2026-10-01"), new Date("2026-11-10"))), expected);
});

test("all-day series rows store the account zone and all readers agree across DST", () => {
	const created = createCalendarEventState({
		"@type": "Event", title: "allday", start: "2026-10-19T00:00:00", duration: "P1D", showWithoutTime: true,
		recurrenceRule: { "@type": "RecurrenceRule", frequency: "weekly", count: 3, byDay: [{ "@type": "NDay", day: "mo" }] },
	}, options);
	assert.equal(created.ok, true, JSON.stringify(created.error));
	assert.equal(created.state.master.timeZone, "Europe/Berlin", "all-day rows store the account zone");
	assert.equal(created.state.master.allDay, true);
	assert.equal(created.state.master.startsAt.toISOString(), "2026-10-18T22:00:00.000Z");
	const jmap = calendarEventToJscalendar(inputOfState(created.state), { calendarId: options.calendarId });
	assert.equal(jmap.timeZone, undefined);
	assert.equal(jmap.showWithoutTime, true);
	assert.equal(jmap.start, "2026-10-19T00:00:00");
	assert.equal(jmap.recurrenceRule.count, 3);
	const expected = ["2026-10-18T22:00:00.000Z", "2026-10-25T23:00:00.000Z", "2026-11-01T23:00:00.000Z"];
	const localDates = expected.map((value) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value)));
	assert.deepEqual(localDates, ["2026-10-19", "2026-10-26", "2026-11-02"]);
	assertReadersAgree(created.state.master, expected, {
		reminders: [
			["2026-10-18T22:00:00.000Z", "2026-10-18T22:00:00.000Z"],
			["2026-10-25T23:00:00.000Z", "2026-10-25T23:00:00.000Z"],
		],
		busy: [
			["2026-10-19T12:00:00Z", "2026-10-19T12:30:00Z", true],
			["2026-10-25T12:00:00Z", "2026-10-25T12:30:00Z", false],
			["2026-10-25T22:30:00Z", "2026-10-25T22:45:00Z", false],
			["2026-10-25T23:15:00Z", "2026-10-25T23:30:00Z", true],
			["2026-10-26T12:00:00Z", "2026-10-26T12:30:00Z", true],
		],
	});
	const allDayBody = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:allday-ics", "DTSTAMP:20261001T000000Z", "DTSTART;VALUE=DATE:20261019", "DTEND;VALUE=DATE:20261020", "RRULE:FREQ=WEEKLY;COUNT=3;BYDAY=MO", "SUMMARY:x", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
	const parsedRows = parseIcalendarObjectRows(allDayBody, { ...options, id: "evt_allday" });
	assert.equal(parsedRows.error, undefined);
	assert.equal(parsedRows.master.timeZone, "Europe/Berlin");
	const parsedCalDav = parseCalendarObject(allDayBody, "Europe/Berlin", []);
	assert.equal(parsedCalDav.error, undefined);
	assert.equal(parsedCalDav.master.timeZone, "Europe/Berlin");
	assert.deepEqual(iso(expandEventStarts(parsedRows.master, new Date("2026-10-01"), new Date("2026-11-10"))), expected);
});

test("mergeCalendarBody keeps COUNT and never loses the last occurrence", () => {
	const body = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:count-rule", "DTSTAMP:20261001T000000Z", "DTSTART:20261102T100000Z", "DTEND:20261102T110000Z", "RRULE:FREQ=WEEKLY;COUNT=3", "SUMMARY:x", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
	const parsed = parseCalendarObject(body, "Europe/Berlin", []);
	assert.equal(parsed.error, undefined);
	const base = {
		id: "evt_count", userId: "u1", mailboxId: null, color: "blue", reminderMinutes: null, lastRemindedStart: null,
		inviteMessageId: null, inviteSender: null, inviteSequence: null, eventSequence: 0, attendeeResponses: null,
		repeatDays: "[]", repeatAnchorDay: null, repeatInterval: 1, repeatWeekday: null, repeatWeek: null, rrule: null,
		recurrenceId: null, davObjectId: "evt_count", createdAt: new Date("2026-10-01T00:00:00Z"), updatedAt: new Date("2026-10-02T00:00:00Z"),
		attendees: "[]", excludedOccurrences: "[]",
	};
	const master = { ...base, ...parsed.master, id: "evt_count", title: "changed", uid: "count-rule", excludedOccurrences: "[]" };
	const resource = { id: "evt_count", name: "a.ics", uid: parsed.uid, master, overrides: [] };
	const merged = mergeCalendarBody(body, resource, "Europe/Berlin");
	assert.ok(merged.includes("RRULE:FREQ=WEEKLY;COUNT=3"), merged);
	assert.ok(!merged.includes("UNTIL="), merged);
	const checkWanted = (text) => {
		const reparsed = parseCalendarObject(text, "Europe/Berlin", []);
		assert.equal(reparsed.error, undefined);
		const starts = expandEventStarts(reparsed.master, new Date("2026-10-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"));
		assert.deepEqual(iso(starts), ["2026-11-02T10:00:00.000Z", "2026-11-09T10:00:00.000Z", "2026-11-16T10:00:00.000Z"]);
	};
	checkWanted(merged);
	// An older row whose exclusive bound lost its one-second pad ends exactly at the last occurrence, which cannot be
	// told apart from a user deleting that occurrence: the row wins, COUNT=3 is dropped and only two occurrences remain.
	const offByOne = mergeCalendarBody(body, { ...resource, master: { ...master, repeatUntil: new Date("2026-11-16T10:00:00Z") } }, "Europe/Berlin");
	assert.ok(!offByOne.includes("COUNT=3"), offByOne);
	assert.match(offByOne, /RRULE:FREQ=WEEKLY;UNTIL=20261116T095959Z/);
	const reparsedOffByOne = parseCalendarObject(offByOne, "Europe/Berlin", []);
	assert.equal(reparsedOffByOne.error, undefined);
	assert.deepEqual(iso(expandEventStarts(reparsedOffByOne.master, new Date("2026-10-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"))), ["2026-11-02T10:00:00.000Z", "2026-11-09T10:00:00.000Z"]);
	const changedRule = mergeCalendarBody(body, { ...resource, master: { ...master, repeat: "daily", repeatUntil: new Date("2026-11-05T10:00:01Z") } }, "Europe/Berlin");
	assert.match(changedRule, /RRULE:FREQ=DAILY;UNTIL=20261105T100000Z/);
});

test("monthly anchor day is computed in the viewer zone being saved", () => {
	// 31 Jan 20:00 UTC is already 1 Feb in Tokyo, but the UTC viewer saves the event in UTC.
	const event = {
		id: "evt_tokyo", title: "Call", description: "", location: "", attendees: "[]", color: "#2563eb",
		startsAt: "2026-01-31T20:00:00.000Z", endsAt: "2026-01-31T21:00:00.000Z", repeat: "monthly",
		repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null, excludedOccurrences: "[]", timeZone: "Asia/Tokyo",
	};
	const instant = new Date("2026-01-31T20:00:00.000Z");
	assert.equal(calendarAnchorDay(event, instant, "UTC"), 31);
	assert.equal(calendarAnchorDay(event, instant), 31, "default is the viewer/time zone being saved");
	assert.equal(calendarAnchorDay(event, instant, "Asia/Tokyo"), 1, "the old event zone would have anchored on the 1st");
});
