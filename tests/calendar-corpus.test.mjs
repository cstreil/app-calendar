import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-calendar-corpus-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	stdin: { contents: `export * from "./extensions/plugin-app-calendar/src/system/lib/calendar/jscalendar.ts";`, resolveDir: root, sourcefile: "entry.ts" },
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
});
const converter = await import(pathToFileURL(join(outDir, "entry.mjs")).href);
const {
	calendarEventToJscalendar, createCalendarEventState, jscalendarToState, parseIcalendarObjectRows, parseIcalendarToJscalendarEvents, validateJscalendarEvent,
} = converter;

const corpusDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "corpus");
const files = readdirSync(corpusDir).filter((name) => name.endsWith(".ics")).sort();
const options = {
	id: "evt_corpus",
	userId: "u1",
	calendarId: "cal-u1",
	accountTimeZone: "Europe/Berlin",
	ownAddresses: ["alice@example.test"],
	now: new Date("2026-11-01T00:00:00Z"),
};
const inputOf = (body, parsed, id = options.id) => ({
	...options,
	id,
	master: parsed.master,
	davOverrides: parsed.davOverrides,
	occurrenceOverrides: parsed.occurrenceOverrides,
	occurrenceResponses: parsed.occurrenceResponses,
	storedBody: body,
	storedUid: parsed.uid,
});
const readEvent = (body, parsed, id = options.id) => calendarEventToJscalendar(inputOf(body, parsed, id), { calendarId: options.calendarId, accountTimeZone: options.accountTimeZone, ownAddresses: options.ownAddresses });
const writableCopy = (event) => {
	const copy = JSON.parse(JSON.stringify(event));
	delete copy.virtualLocations;
	delete copy.iCalendar;
	delete copy.method;
	return copy;
};

test("the invented iCloud, Google, Outlook and Fastmail corpus round-trips losslessly", () => {
	assert.ok(files.some((name) => name.startsWith("icloud-")));
	assert.ok(files.some((name) => name.startsWith("google-")));
	assert.ok(files.some((name) => name.startsWith("outlook-")));
	assert.ok(files.some((name) => name.startsWith("fastmail-")));
	for (const file of files) {
		const body = readFileSync(join(corpusDir, file), "utf8");
		assert.ok(body.includes("\r\n"), `${file}: CRLF fixture`);
		const parsed = parseIcalendarObjectRows(body, options);
		assert.equal(parsed.error, undefined, `${file}: ${JSON.stringify(parsed.error)}`);
		const event = readEvent(body, parsed);
		assert.deepEqual(validateJscalendarEvent(event, { forWrite: false }), [], `${file}: valid JSCalendar`);
		assert.equal(event["@type"], "Event");
		assert.equal(event.version, "2.0");
		assert.equal(event.uid, parsed.uid);

		// JSCalendar against the same rows and body: no property differs, so the raw body stays byte for byte.
		const same = jscalendarToState(event, inputOf(body, parsed), options);
		assert.equal(same.ok, true, file);
		assert.equal(same.changed, false, file);
		assert.equal(same.state.body, body, `${file}: stored body unchanged byte for byte`);

		// JSCalendar -> rows -> iCalendar with the stored body as the base keeps the exact shape and bytes.
		const created = createCalendarEventState(writableCopy(event), { ...options, baseBody: body });
		assert.equal(created.ok, true, `${file}: ${JSON.stringify(created.error)}`);
		assert.equal(created.state.body, body, `${file}: exact iCalendar shape`);
		assert.equal(created.state.master.uid, parsed.master.uid);
		assert.equal(created.state.master.startsAt.getTime(), parsed.master.startsAt.getTime());
		assert.equal(created.state.master.endsAt.getTime(), parsed.master.endsAt.getTime());
		assert.equal(created.state.master.timeZone, parsed.master.timeZone);
		assert.equal(created.state.master.allDay, parsed.master.allDay);
		assert.equal(created.state.master.organizer, parsed.master.organizer);
		assert.equal(created.state.master.privacy, parsed.master.privacy);
		assert.equal(created.state.davOverrides.length, parsed.davOverrides.length);

		// JSCalendar -> rows -> canonical iCalendar -> JSCalendar preserves every mapped property.
		const canonical = createCalendarEventState(writableCopy(event), options);
		assert.equal(canonical.ok, true, `${file}: ${JSON.stringify(canonical.error)}`);
		const reparsed = parseIcalendarObjectRows(canonical.state.body, { ...options, id: options.id });
		assert.equal(reparsed.error, undefined, `${file}: canonical parse`);
		const again = readEvent(canonical.state.body, reparsed);
		for (const property of ["uid", "title", "description", "start", "duration", "timeZone", "showWithoutTime", "recurrenceRule", "recurrenceOverrides", "status", "privacy", "organizerCalendarAddress", "participants", "alerts", "locations", "mainLocationId", "color", "keywords", "categories", "links", "freeBusyStatus", "priority"]) {
			assert.deepEqual(again[property], event[property], `${file}: ${property} survives the round trip`);
		}
	}
});

test("fixture-specific shapes map to the designed rows and JSCalendar properties", () => {
	const parse = (name) => {
		const body = readFileSync(join(corpusDir, name), "utf8");
		const parsed = parseIcalendarObjectRows(body, options);
		assert.equal(parsed.error, undefined);
		return { body, parsed, event: readEvent(body, parsed) };
	};

	const request = parse("icloud-request.ics");
	assert.equal(request.parsed.uid, "icloud-req-1@example.test");
	assert.equal(request.parsed.master.organizer, "relay-7@imip.me.com");
	assert.equal(request.parsed.master.inviteSender, "relay-7@imip.me.com");
	assert.equal(request.parsed.master.timeZone, "America/Los_Angeles");
	assert.equal(request.parsed.master.reminderMinutes, 15);
	assert.equal(request.event.timeZone, "America/Los_Angeles");
	assert.equal(request.event.organizerCalendarAddress, "mailto:relay-7@imip.me.com");
	assert.equal(request.event.participants.p1.name, "Alice Example");
	assert.equal(request.event.participants.p1.role, "required");
	assert.equal(request.event.participants.p1.participationStatus, "needs-action");
	assert.equal(request.event.participants.p2.participationStatus, "accepted");
	assert.equal(request.event.alerts.a1.trigger.offset, "-PT15M");
	assert.equal(request.event.recurrenceOverrides, undefined);
	assert.ok(request.body.includes("X-APPLE-UNKNOWN:keep exactly"));
	const requestEvents = parseIcalendarToJscalendarEvents(request.body, options);
	assert.equal(requestEvents.length, 1);
	assert.equal(requestEvents[0].method, "request");
	assert.equal(requestEvents[0].id, null);
	assert.equal(requestEvents[0].baseEventId, null);
	assert.equal(requestEvents[0].calendarIds, null);
	assert.equal(requestEvents[0].isOrigin, null);
	assert.ok(requestEvents[0].iCalendar);

	const cancel = parse("icloud-cancel.ics");
	assert.equal(cancel.parsed.master.eventStatus, "cancelled");
	assert.equal(cancel.event.status, "cancelled");
	assert.equal(parseIcalendarToJscalendarEvents(cancel.body, options)[0].method, "cancel");

	const reply = parse("icloud-reply.ics");
	assert.equal(parseIcalendarToJscalendarEvents(reply.body, options)[0].method, "reply");
	assert.equal(reply.event.participants.p1.participationStatus, "accepted");

	const allday = parse("icloud-allday.ics");
	assert.equal(allday.parsed.master.allDay, true);
	assert.equal(allday.event.showWithoutTime, true);
	assert.equal(allday.event.timeZone, undefined);
	assert.equal(allday.event.start, "2026-11-10T00:00:00");
	assert.equal(allday.event.duration, "P1D");
	assert.equal(allday.event.recurrenceRule.frequency, "daily");
	assert.equal(allday.event.recurrenceRule.until, "2026-11-20T00:00:00");
	assert.equal(allday.event.recurrenceOverrides["2026-11-12T00:00:00"].excluded, true);

	const google = parse("google-meeting.ics");
	assert.equal(google.parsed.master.timeZone, "America/New_York");
	assert.equal(google.parsed.master.privacy, "secret");
	assert.equal(google.parsed.master.freeBusyStatus, "free");
	assert.equal(google.event.recurrenceRule.count, 6);
	assert.deepEqual(google.event.recurrenceRule.byDay, [{ "@type": "NDay", day: "mo" }, { "@type": "NDay", day: "we" }]);
	assert.equal(google.event.recurrenceOverrides["2026-11-04T09:00:00"].excluded, true);
	assert.equal(google.event.recurrenceOverrides["2026-11-05T09:00:00"].duration, "PT1H30M");
	assert.equal(google.event.recurrenceOverrides["2026-11-09T09:00:00"].title, "Moved sync");
	assert.equal(google.event.recurrenceOverrides["2026-11-09T09:00:00"].description, undefined);
	assert.equal(google.event.virtualLocations.v1.uri, "https://meet.google.com/abc-defg-hij");
	assert.equal(google.event.virtualLocations.v1.name, "Google Meet");
	assert.equal(google.event.links.l1.rel, "enclosure");
	assert.equal(google.event.links.l1.contentType, "application/pdf");
	assert.equal(google.event.keywords.work, true);
	assert.equal(google.event.keywords.team, true);
	assert.equal(google.event.organizerCalendarAddress, "mailto:team-cal@group.calendar.google.com");
	assert.equal(google.event.participants.p1.role, "chair");
	assert.equal(google.event.alerts.a1.trigger.offset, "-PT15M");
	const googleWithICal = calendarEventToJscalendar(inputOf(google.body, google.parsed), { calendarId: options.calendarId, includeICalendar: true });
	const icalText = JSON.stringify(googleWithICal.iCalendar);
	assert.equal(googleWithICal.iCalendar.name, "vevent");
	assert.match(icalText, /x-google-unknown/i);
	assert.ok(Array.isArray(googleWithICal.iCalendar.properties));
	assert.ok(googleWithICal.iCalendar.properties.every((entry) => Array.isArray(entry) && typeof entry[0] === "string" && entry[0] === entry[0].toLowerCase()));
	const googleState = parseIcalendarToJscalendarEvents(google.body, options);
	assert.equal(googleState.length, 1);
	assert.equal(googleState[0].recurrenceOverrides["2026-11-09T09:00:00"].start, "2026-11-09T11:00:00");

	const outlook = parse("outlook-windows.ics");
	assert.equal(outlook.parsed.master.timeZone, "America/New_York");
	assert.equal(outlook.parsed.master.privacy, "private");
	assert.equal(outlook.event.timeZone, "America/New_York");
	assert.equal(outlook.event.privacy, "private");
	assert.equal(outlook.event.recurrenceOverrides["2026-11-11T14:00:00"].start, "2026-11-11T16:00:00");
	assert.ok(outlook.body.includes("TZID=Eastern Standard Time"));
	assert.ok(outlook.body.includes("X-MICROSOFT-CDO-IMPORTANCE:1"));

	const floating = parse("outlook-floating.ics");
	assert.equal(floating.parsed.master.timeZone, "Europe/Berlin");
	assert.equal(floating.event.timeZone, undefined);
	assert.equal(floating.event.start, "2026-11-05T08:00:00");
	assert.equal(floating.event.duration, "PT1H");
	assert.equal(floating.event.recurrenceRule.count, 3);

	const fastmail = parse("fastmail-series.ics");
	assert.equal(fastmail.event.recurrenceRule.interval, 2);
	assert.deepEqual(fastmail.event.recurrenceRule.byDay, [{ "@type": "NDay", day: "mo" }, { "@type": "NDay", day: "we" }]);
	assert.equal(fastmail.event.recurrenceRule.until, "2027-01-15T11:00:00");
	assert.equal(Object.keys(fastmail.event.recurrenceOverrides).length, 4);
	assert.equal(fastmail.event.recurrenceOverrides["2026-11-23T10:00:00"].excluded, true);
	assert.equal(fastmail.event.recurrenceOverrides["2026-12-07T10:00:00"].excluded, true);
	assert.equal(fastmail.event.recurrenceOverrides["2026-12-14T10:00:00"].start, "2026-12-14T14:00:00");
	assert.equal(Object.keys(fastmail.event.alerts).length, 2);
	assert.equal(fastmail.parsed.master.reminderMinutes, 10);
	assert.ok(fastmail.body.includes("BEGIN:VTIMEZONE\r\nTZID:America/Chicago"));
	assert.ok(fastmail.body.includes("X-FASTMAIL-CUSTOM:keep fastmail line"));
	assert.equal((fastmail.body.match(/^EXDATE/gm) ?? []).length, 2, "two EXDATE lines survive");
});
