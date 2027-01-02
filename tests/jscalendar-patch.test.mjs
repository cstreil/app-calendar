import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-jscalendar-patch-"));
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
const {
	applyCalendarEventPatch, calendarEventToJscalendar, createCalendarEventState, parseIcalendarObjectRows, parseIcalendarToJscalendarEvents, validateJscalendarEvent,
} = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const options = {
	id: "evt_1",
	userId: "u1",
	calendarId: "cal-u1",
	accountTimeZone: "Europe/Berlin",
	ownAddresses: ["owner@example.test"],
	now: new Date("2026-11-01T00:00:00Z"),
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

/** Attributes every physical line of a canonical body to the iCalendar property or component that owns it. */
function lineOwners(body) {
	const physical = body.split("\r\n");
	const logical = [];
	for (let index = 0; index < physical.length; index++) {
		const line = physical[index];
		if ((line.startsWith(" ") || line.startsWith("\t")) && logical.length) logical[logical.length - 1].lines.push(index);
		else logical.push({ lines: [index], text: line, name: line.split(/[;:]/, 1)[0].trim().toUpperCase() });
	}
	const ranges = [];
	const stack = [];
	for (let index = 0; index < logical.length; index++) {
		const name = logical[index].name;
		const text = logical[index].text;
		if (name === "BEGIN") {
			const component = text.slice(text.indexOf(":") + 1).trim().toUpperCase();
			stack.push({ name: component, start: index, hasRecurrence: false });
		} else if (name === "END") {
			const component = stack.pop();
			if (component) ranges.push({ ...component, end: index });
		} else if (name === "RECURRENCE-ID" && stack.length) {
			for (let i = stack.length - 1; i >= 0; i--) {
				if (stack[i].name === "VEVENT") {
					stack[i].hasRecurrence = true;
					break;
				}
			}
		}
	}
	const owners = new Array(logical.length).fill(null);
	// Innermost first: VALARM lines belong to VALARM unless an override VEVENT then claims the whole block.
	for (const range of ranges.filter((entry) => entry.name === "VALARM")) {
		for (let i = range.start; i <= range.end; i++) owners[i] = "VALARM";
	}
	for (const range of ranges.filter((entry) => entry.name === "VTIMEZONE")) {
		for (let i = range.start; i <= range.end; i++) owners[i] = "VTIMEZONE";
	}
	for (const range of ranges.filter((entry) => entry.name === "VEVENT" && entry.hasRecurrence)) {
		for (let i = range.start; i <= range.end; i++) owners[i] = "OVERRIDE";
	}
	const physicalOwners = new Array(physical.length).fill("");
	for (let index = 0; index < logical.length; index++) {
		const owner = owners[index] ?? logical[index].name;
		for (const line of logical[index].lines) physicalOwners[line] = owner;
	}
	return physical.map((line, index) => ({ line, owner: physicalOwners[index] }));
}

/** LCS line diff: lines that were removed or added, with their owners. */
function changedPhysicalLines(before, after) {
	const a = before.split("\r\n");
	const b = after.split("\r\n");
	const ownersA = lineOwners(before);
	const ownersB = lineOwners(after);
	const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
		}
	}
	const removed = [];
	const added = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			i++;
			j++;
		} else if (table[i + 1][j] >= table[i][j + 1]) {
			removed.push(ownersA[i++]);
		} else added.push(ownersB[j++]);
	}
	while (i < a.length) removed.push(ownersA[i++]);
	while (j < b.length) added.push(ownersB[j++]);
	return [...removed, ...added].map((entry) => entry.owner);
}

function baseEvent(overrides = {}) {
	return {
		"@type": "Event",
		version: "2.0",
		uid: "uid-patch-1",
		title: "Planning",
		description: "Notes",
		start: "2026-11-02T09:00:00",
		duration: "PT1H",
		timeZone: "Europe/Berlin",
		showWithoutTime: false,
		recurrenceRule: { "@type": "RecurrenceRule", frequency: "weekly", byDay: [{ "@type": "NDay", day: "mo" }], count: 5 },
		status: "confirmed",
		privacy: "private",
		organizerCalendarAddress: "mailto:owner@example.test",
		participants: {
			p1: { "@type": "Participant", calendarAddress: "mailto:alice@example.test", email: "alice@example.test", name: "Alice", role: "required", participationStatus: "accepted", expectReply: true },
			p2: { "@type": "Participant", calendarAddress: "mailto:bob@example.test", email: "bob@example.test", name: "Bob", role: "optional", participationStatus: "tentative" },
		},
		alerts: { a1: { "@type": "Alert", action: "display", trigger: { "@type": "OffsetTrigger", offset: "-PT10M", relativeTo: "start" } } },
		locations: { l1: { "@type": "Location", name: "Room A" } },
		mainLocationId: "l1",
		color: "#112233",
		keywords: { work: true },
		categories: { "https://example.test/cat1": true },
		links: { l1: { "@type": "Link", href: "https://example.test/x", contentType: "text/plain", size: 12, rel: "enclosure" } },
		freeBusyStatus: "busy",
		priority: 3,
		locale: "en-US",
		"x-vendor:tag": "initial",
		...overrides,
	};
}

const ALLOWED_LINES = {
	title: ["SUMMARY"],
	description: ["DESCRIPTION"],
	start: ["DTSTART", "DTEND"],
	duration: ["DTSTART", "DTEND"],
	timeZone: ["DTSTART", "DTEND", "VTIMEZONE", "RRULE", "EXDATE", "RDATE", "RECURRENCE-ID", "OVERRIDE"],
	showWithoutTime: ["DTSTART", "DTEND"],
	recurrenceRule: ["RRULE"],
	recurrenceOverrides: ["OVERRIDE", "EXDATE", "RDATE"],
	status: ["STATUS"],
	privacy: ["CLASS"],
	organizerCalendarAddress: ["ORGANIZER"],
	participants: ["ATTENDEE"],
	alerts: ["VALARM"],
	useDefaultAlerts: ["VALARM"],
	locations: ["LOCATION"],
	mainLocationId: ["LOCATION"],
	color: ["COLOR"],
	keywords: ["CATEGORIES"],
	categories: ["CONCEPT"],
	links: ["ATTACH", "URL", "LINK", "IMAGE"],
	freeBusyStatus: ["TRANSP"],
	priority: ["PRIORITY"],
	locale: [],
	endTimeZone: [],
	updated: ["DTSTAMP", "LAST-MODIFIED"],
	sequence: ["SEQUENCE"],
};

test("one random patch changes only the lines of that property; an empty patch keeps every byte", () => {
	const state = createCalendarEventState(baseEvent(), options);
	assert.equal(state.ok, true, JSON.stringify(state.error));
	const input = inputOfState(state.state);
	const empty = applyCalendarEventPatch(input, {}, options);
	assert.equal(empty.ok, true);
	assert.equal(empty.changed, false);
	assert.equal(empty.state.body, state.state.body, "no patch: identical bytes");

	const patches = {
		title: () => ({ title: "New title" }),
		description: () => ({ description: "New description" }),
		start: () => ({ start: "2026-11-09T10:00:00" }),
		duration: () => ({ duration: "PT2H" }),
		timeZone: () => ({ timeZone: "America/New_York" }),
		showWithoutTime: () => ({ showWithoutTime: true }),
		recurrenceRule: () => ({ recurrenceRule: { "@type": "RecurrenceRule", frequency: "daily", count: 3 } }),
		recurrenceOverrides: () => ({ recurrenceOverrides: { "2026-11-09T09:00:00": { start: "2026-11-09T11:00:00", duration: "PT30M", title: "Moved" } } }),
		status: () => ({ status: "tentative" }),
		privacy: () => ({ privacy: "public" }),
		organizerCalendarAddress: () => ({ organizerCalendarAddress: "mailto:owner2@example.test" }),
		participants: () => ({ participants: { p1: baseEvent().participants.p1, p2: { ...baseEvent().participants.p2, participationStatus: "accepted" } } }),
		alerts: () => ({ alerts: { a1: { "@type": "Alert", action: "display", trigger: { "@type": "OffsetTrigger", offset: "-PT5M", relativeTo: "start" } } } }),
		locations: () => ({ locations: { l1: { "@type": "Location", name: "Room B" } } }),
		color: () => ({ color: "#445566" }),
		keywords: () => ({ keywords: { work: true, extra: true } }),
		categories: () => ({ categories: { "https://example.test/cat2": true } }),
		links: () => ({ links: { l1: { "@type": "Link", href: "https://example.test/y", contentType: "text/plain", size: 13, rel: "enclosure" } } }),
		freeBusyStatus: () => ({ freeBusyStatus: "free" }),
		priority: () => ({ priority: 7 }),
		locale: () => ({ locale: "de-DE" }),
		endTimeZone: () => ({ endTimeZone: "America/New_York" }),
		"x-vendor:tag": () => ({ "x-vendor:tag": "changed" }),
		updated: () => ({ updated: "2026-11-03T00:00:00Z" }),
		sequence: () => ({ sequence: 2 }),
	};
	for (const [property, makePatch] of Object.entries(patches)) {
		if (property === "showWithoutTime") continue; // needs floating or removing timeZone together; checked below.
		const result = applyCalendarEventPatch(input, makePatch(), options);
		assert.equal(result.ok, true, `${property}: ${JSON.stringify(result.error)}`);
		assert.ok(result.changedProperties.includes(property), property);
		const changed = changedPhysicalLines(state.state.body, result.state.body);
		const allowed = new Set(ALLOWED_LINES[property]);
		for (const owner of changed) assert.ok(allowed.has(owner), `${property} changed a line owned by ${JSON.stringify(owner)}`);
		if (allowed.size === 0) assert.equal(result.state.body, state.state.body, `${property}: no iCalendar line changes`);
	}
	// showWithoutTime on a floating event only rewrites its date lines.
	const floating = createCalendarEventState(baseEvent({ timeZone: undefined }), options);
	assert.equal(floating.ok, true, JSON.stringify(floating.error));
	const toggled = applyCalendarEventPatch(inputOfState(floating.state), { showWithoutTime: true }, options);
	assert.equal(toggled.ok, true, JSON.stringify(toggled.error));
	for (const owner of changedPhysicalLines(floating.state.body, toggled.state.body)) assert.ok(["DTSTART", "DTEND"].includes(owner), owner);
});

test("recurrenceOverrides patches add, change and remove exclusions, moved occurrences and replies", () => {
	const created = createCalendarEventState(baseEvent(), options);
	assert.equal(created.ok, true);
	const input = inputOfState(created.state);
	const baseBody = created.state.body;

	const excluded = applyCalendarEventPatch(input, { recurrenceOverrides: { "2026-11-09T09:00:00": { excluded: true } } }, options);
	assert.equal(excluded.ok, true, JSON.stringify(excluded.error));
	assert.match(excluded.state.body, /EXDATE;TZID=Europe\/Berlin:20261109T090000/);
	assert.ok(JSON.parse(excluded.state.master.excludedOccurrences).includes(new Date("2026-11-09T08:00:00Z").getTime()));
	for (const owner of changedPhysicalLines(baseBody, excluded.state.body)) assert.ok(["EXDATE", "OVERRIDE", "RDATE"].includes(owner), owner);

	const removed = applyCalendarEventPatch(inputOfState(excluded.state), { "recurrenceOverrides/2026-11-09T09:00:00": null }, options);
	assert.equal(removed.ok, true, JSON.stringify(removed.error));
	assert.equal(removed.state.body, baseBody, "removing the only override restores the original bytes");

	const moved = applyCalendarEventPatch(input, { recurrenceOverrides: { "2026-11-09T09:00:00": { start: "2026-11-09T11:00:00", duration: "PT30M", title: "Moved" } } }, options);
	assert.equal(moved.ok, true, JSON.stringify(moved.error));
	assert.ok(moved.state.body.includes("RECURRENCE-ID;TZID=Europe/Berlin:20261109T090000"));
	assert.ok(moved.state.body.includes("DTSTART;TZID=Europe/Berlin:20261109T110000"));
	assert.ok(moved.state.body.includes("DTEND;TZID=Europe/Berlin:20261109T113000"));
	assert.ok(moved.state.body.includes("SUMMARY:Moved"));
	assert.ok(moved.state.body.includes("X-VENDOR") === false);
	assert.equal(moved.state.occurrenceOverrides.length, 1);
	assert.equal(moved.state.occurrenceOverrides[0].startsAt.toISOString(), "2026-11-09T10:00:00.000Z");
	for (const owner of changedPhysicalLines(baseBody, moved.state.body)) assert.ok(["EXDATE", "OVERRIDE", "RDATE"].includes(owner), owner);

	const retitled = applyCalendarEventPatch(inputOfState(moved.state), { "recurrenceOverrides/2026-11-09T09:00:00/title": "Moved again" }, options);
	assert.equal(retitled.ok, true, JSON.stringify(retitled.error));
	assert.ok(retitled.state.body.includes("SUMMARY:Moved again"));
	for (const owner of changedPhysicalLines(moved.state.body, retitled.state.body)) assert.equal(owner, "OVERRIDE", owner);

	// Per-occurrence reply in the override patch becomes an occurrence response row.
	const answered = applyCalendarEventPatch(input, { recurrenceOverrides: { "2026-11-09T09:00:00": { participants: { p1: { participationStatus: "declined" } } } } }, options);
	assert.equal(answered.ok, true, JSON.stringify(answered.error));
	assert.equal(answered.state.occurrenceResponses.length, 1);
	assert.deepEqual([answered.state.occurrenceResponses[0].guest, answered.state.occurrenceResponses[0].status], ["alice@example.test", "declined"]);

	// Forbidden override pointers are refused as invalidProperties; a direct participants/*/calendarAddress pointer is ignored.
	for (const pointer of ["uid", "privacy", "organizerCalendarAddress", "recurrenceRule", "method"]) {
		const refused = applyCalendarEventPatch(input, { [`recurrenceOverrides/2026-11-09T09:00:00/${pointer}`]: "x" }, options);
		assert.equal(refused.ok, false, pointer);
		assert.equal(refused.error.type, "invalidProperties", pointer);
		assert.ok(refused.error.properties.includes("recurrenceOverrides"), pointer);
	}
	const answeredInput = inputOfState(answered.state);
	const ignoredAddress = applyCalendarEventPatch(answeredInput, { "recurrenceOverrides/2026-11-09T09:00:00/participants/p1/calendarAddress": "x" }, options);
	assert.equal(ignoredAddress.ok, true, JSON.stringify(ignoredAddress));
	assert.equal((calendarEventToJscalendar(ignoredAddress.state).recurrenceOverrides["2026-11-09T09:00:00"].participants.p1.calendarAddress), "mailto:alice@example.test");
});

test("alerts stay untouched when other fields are patched, virtualLocations are read-only, unknown properties survive", () => {
	const created = createCalendarEventState(baseEvent(), options);
	assert.equal(created.ok, true);
	const input = inputOfState(created.state);
	const alertsJson = created.state.master.alerts;
	assert.ok(alertsJson && alertsJson.includes("a1"));
	const valarmBefore = created.state.body.slice(created.state.body.indexOf("BEGIN:VALARM"), created.state.body.indexOf("END:VALARM") + "END:VALARM".length);
	const changed = applyCalendarEventPatch(input, { title: "Other", start: "2026-11-10T09:00:00", participants: baseEvent().participants, locations: baseEvent().locations }, options);
	assert.equal(changed.ok, true, JSON.stringify(changed.error));
	assert.equal(changed.state.master.alerts, alertsJson, "alerts JSON (acknowledged/snooze included) is byte-identical when alerts is not patched");
	const valarmAfter = changed.state.body.slice(changed.state.body.indexOf("BEGIN:VALARM"), changed.state.body.indexOf("END:VALARM") + "END:VALARM".length);
	assert.equal(valarmAfter, valarmBefore, "VALARM lines survive other patches byte for byte");

	const ack = applyCalendarEventPatch(input, { "alerts/a1/acknowledged": "2026-11-01T08:00:00Z" }, options);
	assert.equal(ack.ok, true, JSON.stringify(ack.error));
	assert.equal(JSON.parse(ack.state.master.alerts).a1.acknowledged, "2026-11-01T08:00:00Z");
	const snoozed = applyCalendarEventPatch(input, { alerts: { a1: { "@type": "Alert", action: "display", trigger: { "@type": "AbsoluteTrigger", when: "2026-11-02T08:30:00Z" }, acknowledged: "2026-11-02T08:00:00Z", relatedTo: { a1: { "@type": "Relation", relation: { snooze: true } } } } } }, options);
	assert.equal(snoozed.ok, true, JSON.stringify(snoozed.error));
	assert.equal(JSON.parse(snoozed.state.master.alerts).a1.trigger.when, "2026-11-02T08:30:00Z");

	const withConference = applyCalendarEventPatch(input, { locations: baseEvent().locations }, options);
	assert.equal(withConference.ok, true);
	// Add a CONFERENCE line through a raw body fixture, read virtualLocations, then try to write it.
	const conferenceBody = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//x//EN\r\nBEGIN:VEVENT\r\nUID:uid-conf\r\nDTSTAMP:20261101T000000Z\r\nDTSTART:20261102T090000Z\r\nDTEND:20261102T100000Z\r\nSUMMARY:Call\r\nCONFERENCE;VALUE=URI;LABEL=\"Meet\":https://meet.example.test/abc\r\nX-GOOGLE-CONFERENCE:https://meet.google.com/xyz\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
	const parsed = parseIcalendarObjectRows(conferenceBody, options);
	assert.equal(parsed.error, undefined);
	const conferenceInput = { ...options, master: parsed.master, davOverrides: parsed.davOverrides, occurrenceOverrides: parsed.occurrenceOverrides, storedBody: conferenceBody, storedUid: parsed.uid };
	const event = calendarEventToJscalendar(conferenceInput, { calendarId: options.calendarId });
	assert.equal(event.virtualLocations.v1.uri, "https://meet.example.test/abc");
	assert.equal(event.virtualLocations.v2.uri, "https://meet.google.com/xyz");
	for (const patch of [{ virtualLocations: { v1: { uri: "https://evil.example.test" } } }, { "virtualLocations/v1/uri": "https://evil.example.test" }]) {
		const refused = applyCalendarEventPatch(conferenceInput, patch, options);
		assert.equal(refused.ok, false);
		assert.equal(refused.error.type, "invalidProperties");
		assert.ok(refused.error.properties.includes("virtualLocations"));
	}
	const edited = applyCalendarEventPatch(conferenceInput, { title: "Call 2" }, options);
	assert.equal(edited.ok, true, JSON.stringify(edited.error));
	assert.ok(edited.state.body.includes("CONFERENCE;VALUE=URI;LABEL=\"Meet\":https://meet.example.test/abc"));
	assert.ok(edited.state.body.includes("X-GOOGLE-CONFERENCE:https://meet.google.com/xyz"));

	// Unknown JSCalendar properties are accepted into extra, returned, and preserved across other patches.
	const unknown = applyCalendarEventPatch(input, { "x-vendor:flag": { nested: [1, 2, 3] } }, options);
	assert.equal(unknown.ok, true, JSON.stringify(unknown.error));
	assert.equal(unknown.state.body, created.state.body, "unknown JSCalendar property changes no iCalendar line");
	assert.deepEqual(JSON.parse(unknown.state.master.extra)["x-vendor:flag"], { nested: [1, 2, 3] });
	const reread = calendarEventToJscalendar(inputOfState(unknown.state), { calendarId: options.calendarId });
	assert.deepEqual(reread["x-vendor:flag"], { nested: [1, 2, 3] });
	const renamed = applyCalendarEventPatch(inputOfState(unknown.state), { title: "Still has extra" }, options);
	assert.deepEqual(JSON.parse(renamed.state.master.extra)["x-vendor:flag"], { nested: [1, 2, 3] });
	const dropped = applyCalendarEventPatch(inputOfState(unknown.state), { "x-vendor:flag": null }, options);
	assert.equal(dropped.ok, true);
	assert.equal(Object.hasOwn(JSON.parse(dropped.state.master.extra ?? "{}"), "x-vendor:flag"), false);
});

test("validation refuses read-only and invalid values", () => {
	const created = createCalendarEventState(baseEvent(), options);
	assert.equal(created.ok, true);
	const input = inputOfState(created.state);
	const cases = [
		[{ title: 3 }, "title"],
		[{ start: "2026-13-40T99:00:00" }, "start"],
		[{ "descriptionContentType": "text/html" }, "descriptionContentType"],
		[{ duration: "P" }, "duration"],
		[{ links: { l1: { href: "https://example.test/x", blobId: "blob-1" } } }, "links"],
		[{ recurrenceRule: { frequency: "weekly", byDay: Array.from({ length: 5000 }, () => ({ day: "mo" })) } }, "recurrenceRule"],
		[{ participants: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`p${i}`, { calendarAddress: `mailto:u${i}@example.test` }])) }, "participants"],
		[{ isDraft: true }, "isDraft"],
		[{ method: "REQUEST" }, "method"],
	];
	for (const [patch, property] of cases) {
		const refused = applyCalendarEventPatch(input, patch, options);
		assert.equal(refused.ok, false, JSON.stringify(patch).slice(0, 80));
		assert.equal(refused.error.type, "invalidProperties");
		assert.ok(refused.error.properties.includes(property), `${property}: ${JSON.stringify(refused.error)}`);
	}
	const badPointer = applyCalendarEventPatch(input, { "title/x": "y" }, options);
	assert.equal(badPointer.ok, false);
	assert.equal(badPointer.error.type, "invalidPatch");
	const tooDeep = applyCalendarEventPatch(input, { [`a/${"b/".repeat(100)}c`]: 1 }, options);
	assert.equal(tooDeep.ok, false);
	assert.equal(tooDeep.error.type, "invalidPatch");
});

test("utcStart and utcEnd translate to start and duration", () => {
	const created = createCalendarEventState(baseEvent(), options);
	const input = inputOfState(created.state);
	const moved = applyCalendarEventPatch(input, { utcStart: "2026-11-09T10:00:00Z", utcEnd: "2026-11-09T11:30:00Z" }, options);
	assert.equal(moved.ok, true, JSON.stringify(moved.error));
	assert.equal(moved.event.start, "2026-11-09T11:00:00");
	assert.equal(moved.event.duration, "PT1H30M");
	assert.equal(moved.state.master.startsAt.toISOString(), "2026-11-09T10:00:00.000Z");
	assert.equal(moved.state.master.endsAt.toISOString(), "2026-11-09T11:30:00.000Z");
	const both = applyCalendarEventPatch(input, { utcStart: "2026-11-09T10:00:00Z", start: "2026-11-09T10:00:00" }, options);
	assert.equal(both.ok, false);
	assert.equal(both.error.type, "invalidProperties");
});

test("hostile input is rejected in milliseconds", () => {
	const time = (label, fn) => {
		const start = performance.now();
		const result = fn();
		const ms = performance.now() - start;
		assert.ok(ms < 100, `${label} took ${ms.toFixed(1)}ms`);
		return result;
	};
	const deep = `BEGIN:VCALENDAR\r\n${"BEGIN:X\r\n".repeat(5000)}END:VCALENDAR\r\n`;
	assert.equal(time("deep iCalendar nesting", () => parseIcalendarObjectRows(deep, options)).error, "valid-calendar-object-resource");
	const hugeRule = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:u\r\nDTSTART:20261102T090000Z\r\nRRULE:FREQ=WEEKLY;BYDAY=${"MO,".repeat(100000)}MA\r\nSUMMARY:x\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
	const hugeParsed = time("huge RRULE body", () => parseIcalendarObjectRows(hugeRule, options));
	assert.equal(hugeParsed.error, undefined);
	const hugeEvent = baseEvent({ recurrenceRule: { frequency: "weekly", byDay: Array.from({ length: 100000 }, () => ({ day: "mo" })) } });
	const issues = time("huge recurrenceRule validation", () => validateJscalendarEvent(hugeEvent, { forWrite: true }));
	assert.ok(issues.some((issue) => issue.property === "recurrenceRule"));
	const manyOverrides = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 19), { excluded: true }]));
	const created = createCalendarEventState(baseEvent(), options);
	const input = inputOfState(created.state);
	const refused = time("5000 overrides patch", () => applyCalendarEventPatch(input, { recurrenceOverrides: manyOverrides }, options));
	assert.equal(refused.ok, false);
	assert.equal(refused.error.type, "invalidProperties");
	assert.ok(refused.error.properties.includes("recurrenceOverrides"));
	const manyPaths = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`x-prop-${i}`, i]));
	const refusedPaths = time("5000 patch paths", () => applyCalendarEventPatch(input, manyPaths, options));
	assert.equal(refusedPaths.ok, false);
	assert.equal(refusedPaths.error.type, "invalidPatch");
	const deepPatch = { [`a/${"b/".repeat(200)}c`]: 1 };
	assert.equal(time("deep patch pointer", () => applyCalendarEventPatch(input, deepPatch, options)).ok, false);
	const manyEvents = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${Array.from({ length: 500 }, (_, i) => `BEGIN:VEVENT\r\nUID:u\r\nDTSTAMP:20261101T000000Z\r\nRECURRENCE-ID:2026110${i % 9}T090000Z\r\nDTSTART:2026110${i % 9}T100000Z\r\nEND:VEVENT\r\n`).join("")}END:VCALENDAR\r\n`;
	assert.equal(time("500 VEVENTs", () => parseIcalendarObjectRows(manyEvents, options)).error, "max-instances");
});

test("property-based: a random event with one random property patch changes only that property's lines", () => {
	let seed = 0x5eed1234;
	const rand = () => {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		return seed / 0x100000000;
	};
	const pick = (items) => items[Math.floor(rand() * items.length)];
	const pad = (value) => String(value).padStart(2, "0");
	const token = () => `${Math.floor(rand() * 1e6).toString(36)}`;
	const localShift = (value, days, hours) => {
		const date = new Date(`${value.slice(0, 10)}T${value.slice(11, 19)}Z`);
		date.setUTCDate(date.getUTCDate() + days);
		date.setUTCHours(date.getUTCHours() + hours);
		return date.toISOString().slice(0, 19);
	};
	const randomEvent = () => {
		const showWithoutTime = rand() < 0.25;
		const day = 2 + Math.floor(rand() * 20);
		const hour = 8 + Math.floor(rand() * 8);
		const minute = pick([0, 15, 30, 45]);
		const start = showWithoutTime ? `2026-11-${pad(day)}T00:00:00` : `2026-11-${pad(day)}T${pad(hour)}:${pad(minute)}:00`;
		const duration = showWithoutTime ? pick(["P1D", "P2D"]) : pick(["PT30M", "PT1H", "PT90M", "PT2H"]);
		const timeZone = showWithoutTime ? undefined : pick(["Europe/Berlin", "America/New_York", "Etc/UTC", undefined]);
		const tag = token();
		const participants = {};
		const count = Math.floor(rand() * 3);
		for (let i = 0; i < count; i++) {
			participants[`p${i + 1}`] = {
				"@type": "Participant",
				calendarAddress: `mailto:user${i}-${tag}@example.test`,
				email: `user${i}-${tag}@example.test`,
				name: `User ${i} ${tag}`,
				role: pick(["required", "optional", "chair"]),
				kind: pick(["individual", "group", "location", "resource"]),
				participationStatus: pick(["needs-action", "accepted", "declined", "tentative"]),
				expectReply: rand() < 0.5,
			};
		}
		const event = {
			"@type": "Event",
			version: "2.0",
			uid: `uid-${tag}`,
			title: `Title ${tag}`,
			description: rand() < 0.8 ? `Description ${tag}` : undefined,
			start,
			duration,
			showWithoutTime,
			...(timeZone ? { timeZone } : {}),
			status: pick(["confirmed", "tentative", "cancelled"]),
			privacy: pick(["public", "private", "secret"]),
			...(count && rand() < 0.6 ? { organizerCalendarAddress: "mailto:owner@example.test" } : {}),
			...(count ? { participants } : {}),
			...(rand() < 0.6 ? { alerts: { a1: { "@type": "Alert", action: "display", trigger: { "@type": "OffsetTrigger", offset: `-PT${pick([5, 10, 30])}M`, relativeTo: "start" } } } } : {}),
			...(rand() < 0.6 ? { locations: { l1: { "@type": "Location", name: `Room ${tag}` } }, mainLocationId: "l1" } : {}),
			color: pick(["#112233", "#abcdef", "red", "blue"]),
			...(rand() < 0.5 ? { keywords: { [`key${tag}`]: true } } : {}),
			...(rand() < 0.4 ? { categories: { [`https://example.test/cat-${tag}`]: true } } : {}),
			...(rand() < 0.4 ? { links: { l1: { "@type": "Link", href: `https://example.test/${tag}`, contentType: "text/plain", size: 10, rel: "enclosure" } } } : {}),
			freeBusyStatus: pick(["free", "busy"]),
			priority: Math.floor(rand() * 9),
			locale: pick(["en-US", "de-DE", "fr-FR"]),
			[`x-vendor:${tag.slice(0, 4)}`]: tag,
		};
		if (rand() < 0.6) {
			event.recurrenceRule = rand() < 0.5
				? { "@type": "RecurrenceRule", frequency: "daily", interval: pick([1, 2]), count: 2 + Math.floor(rand() * 5) }
				: rand() < 0.5
					? { "@type": "RecurrenceRule", frequency: "weekly", byDay: [{ "@type": "NDay", day: pick(["mo", "tu", "we", "fr"]) }, { "@type": "NDay", day: pick(["th", "sa"]) }], count: 2 + Math.floor(rand() * 5) }
					: { "@type": "RecurrenceRule", frequency: "monthly", byMonth: [pick(["1", "3L", "12"])], count: 2 + Math.floor(rand() * 5) };
		}
		if (!event.description) delete event.description;
		return event;
	};
	const patchFor = (property, event) => {
		const tag = token();
		switch (property) {
			case "title": return { title: `New title ${tag}` };
			case "description": return { description: rand() < 0.2 ? null : `New description ${tag}` };
			case "start": {
				const next = event.showWithoutTime ? localShift(event.start, 1, 0) : localShift(event.start, 1, 2);
				return { start: event.showWithoutTime ? `${next.slice(0, 10)}T00:00:00` : next };
			}
			case "duration": {
				const choices = event.showWithoutTime ? ["P1D", "P2D", "P3D"] : ["PT15M", "PT45M", "PT3H"];
				return { duration: choices.find((choice) => choice !== event.duration) ?? choices[0] };
			}
			case "timeZone": return { timeZone: pick(["Europe/Berlin", "America/New_York", "Etc/UTC", null].filter((zone) => zone !== event.timeZone)) };
			case "showWithoutTime": return { showWithoutTime: !event.showWithoutTime };
			case "recurrenceRule": return { recurrenceRule: event.recurrenceRule ? null : { "@type": "RecurrenceRule", frequency: "daily", count: 4 } };
			case "recurrenceOverrides": {
				const moved = event.showWithoutTime ? `${localShift(event.start, 1, 0).slice(0, 10)}T00:00:00` : localShift(event.start, 1, 1);
				return { recurrenceOverrides: { [event.start]: rand() < 0.5 ? { excluded: true } : { start: moved, title: `Moved ${tag}` } } };
			}
			case "status": return { status: pick(["confirmed", "tentative", "cancelled"].filter((value) => value !== event.status)) };
			case "privacy": return { privacy: pick(["public", "private", "secret"].filter((value) => value !== event.privacy)) };
			case "organizerCalendarAddress": return { organizerCalendarAddress: `mailto:owner-${tag}@example.test` };
			case "participants": {
				const next = {};
				const existing = event.participants ?? {};
				const ids = Object.keys(existing);
				if (ids.length) {
					for (const id of ids) next[id] = { ...existing[id], name: `Changed ${tag}` };
				} else next.p1 = { "@type": "Participant", calendarAddress: `mailto:solo-${tag}@example.test`, email: `solo-${tag}@example.test`, participationStatus: "accepted" };
				return { participants: next };
			}
			case "alerts": return { alerts: { a1: { "@type": "Alert", action: "display", trigger: { "@type": "OffsetTrigger", offset: `-PT${pick([7, 21, 42])}M`, relativeTo: "start" } } } };
			case "locations": return { locations: { l1: { "@type": "Location", name: `Room ${tag}` } }, mainLocationId: "l1" };
			case "color": return { color: pick(["#334455", "#fedcba", "green", "orange"].filter((value) => value !== event.color)) };
			case "keywords": return { keywords: rand() < 0.2 ? null : { [`key${tag}`]: true } };
			case "categories": return { categories: rand() < 0.2 ? null : { [`https://example.test/cat-${tag}`]: true } };
			case "links": return { links: rand() < 0.2 ? null : { l1: { "@type": "Link", href: `https://example.test/${tag}`, contentType: "text/plain", size: 11, rel: "enclosure" } } };
			case "freeBusyStatus": return { freeBusyStatus: event.freeBusyStatus === "free" ? "busy" : "free" };
			case "priority": return { priority: (event.priority + 1) % 10 };
			case "locale": return { locale: event.locale === "en-US" ? "de-DE" : "en-US" };
			case "endTimeZone": return { endTimeZone: pick(["Europe/Berlin", "America/New_York"]) };
			case "updated": return { updated: `2027-01-0${1 + Math.floor(rand() * 8)}T00:00:00Z` };
			case "sequence": return { sequence: 2 + Math.floor(rand() * 5) };
			default: {
				const key = Object.keys(event).find((name) => name.startsWith("x-vendor:"));
				return { [key ?? "x-vendor:new"]: `value-${tag}` };
			}
		}
	};
	const properties = ["title", "description", "start", "duration", "timeZone", "showWithoutTime", "recurrenceRule", "recurrenceOverrides", "status", "privacy", "organizerCalendarAddress", "participants", "alerts", "locations", "color", "keywords", "categories", "links", "freeBusyStatus", "priority", "locale", "endTimeZone", "updated", "sequence", "unknown"];
	let applied = 0;
	for (let iteration = 0; iteration < 80; iteration++) {
		const event = randomEvent();
		const created = createCalendarEventState(event, options);
		assert.equal(created.ok, true, `iteration ${iteration}: ${JSON.stringify(created.error)}\n${JSON.stringify(event).slice(0, 600)}`);
		const input = inputOfState(created.state);
		const empty = applyCalendarEventPatch(input, {}, options);
		assert.equal(empty.ok, true);
		assert.equal(empty.state.body, created.state.body, `iteration ${iteration}: empty patch bytes`);
		let property = pick(properties);
		if (property === "showWithoutTime" && event.timeZone !== undefined) property = "title";
		if (property === "timeZone" && event.showWithoutTime) property = "title";
		if (property === "organizerCalendarAddress" && !event.participants) property = "title";
		const patch = { [property === "unknown" ? undefined : property]: undefined };
		delete patch.undefined;
		const actual = property === "unknown" ? patchFor("unknown", event) : patchFor(property, event);
		const result = applyCalendarEventPatch(input, actual, options);
		assert.equal(result.ok, true, `iteration ${iteration} ${property} ${JSON.stringify(actual).slice(0, 200)}: ${JSON.stringify(result.error)}\n${JSON.stringify(event).slice(0, 500)}`);
		const changed = changedPhysicalLines(created.state.body, result.state.body);
		const allowed = new Set(ALLOWED_LINES[property] ?? []);
		for (const owner of changed) assert.ok(allowed.has(owner), `iteration ${iteration} ${property}: changed owner ${owner}`);
		if (allowed.size === 0) assert.equal(result.state.body, created.state.body, `iteration ${iteration} ${property}: body should not change`);
		if (property !== "participants" && property !== "organizerCalendarAddress") {
			const reread = calendarEventToJscalendar(inputOfState(result.state), { calendarId: options.calendarId });
			for (const field of ["title", "description", "start", "duration", "showWithoutTime", "timeZone", "status", "privacy", "color", "keywords", "categories", "links", "freeBusyStatus", "priority", "locale", "alerts", "locations", "mainLocationId", "recurrenceRule", "recurrenceOverrides"]) {
				assert.deepEqual(reread[field] ?? null, result.event[field] ?? null, `iteration ${iteration} ${property}: reread ${field}`);
			}
		}
		applied++;
	}
	assert.equal(applied, 80);
});

function wrapIcal(...lines) {
	return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Mailflare Test//EN", ...lines, "END:VCALENDAR", ""].join("\r\n");
}
function vevent(...lines) {
	return ["BEGIN:VEVENT", ...lines, "END:VEVENT"];
}
function inputFromBody(body, id = "evt_1") {
	const parsed = parseIcalendarObjectRows(body, { id, userId: "u1", accountTimeZone: "Europe/Berlin", ownAddresses: ["owner@example.test"] });
	assert.equal(parsed.error, undefined, `${id}: ${JSON.stringify(parsed.error)}`);
	return {
		...options,
		id,
		master: parsed.master,
		davOverrides: parsed.davOverrides,
		occurrenceOverrides: parsed.occurrenceOverrides,
		occurrenceResponses: parsed.occurrenceResponses,
		storedBody: body,
		storedUid: parsed.uid,
	};
}

test("VALARM and ATTENDEE lines keep their own parameters and lines across patches", () => {
	const body = wrapIcal(
		...vevent(
			"UID:evt-lines", "DTSTAMP:20261001T000000Z",
			"DTSTART;TZID=Europe/Berlin:20261102T090000", "DTEND;TZID=Europe/Berlin:20261102T100000",
			"SUMMARY:Series",
			"ORGANIZER;CN=Me:mailto:owner@example.test",
			"ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED;SCHEDULE-STATUS=1.2;X-NUM-GUESTS=2:mailto:alice@example.test",
			"ATTENDEE;CN=Bob;PARTSTAT=TENTATIVE:mailto:bob@example.test",
			"BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "DESCRIPTION:custom reminder", "X-WR-ALARMUID:AAA", "END:VALARM",
			"BEGIN:VALARM", "ACTION:EMAIL", "TRIGGER:-P1D", "ATTENDEE:mailto:owner@example.test", "SUMMARY:mail subject", "DESCRIPTION:mail body", "X-WR-ALARMUID:BBB", "END:VALARM",
		),
	);
	const input = inputFromBody(body);
	const event = calendarEventToJscalendar(input, { calendarId: options.calendarId });
	assert.equal(event.alerts.a1.action, "display");
	assert.equal(event.alerts.a1.iCalendar.name, "valarm");
	assert.ok(Array.isArray(event.alerts.a1.iCalendar.properties));
	assert.ok(event.alerts.a1.iCalendar.properties.every((entry) => Array.isArray(entry) && entry[0] === entry[0].toLowerCase()));
	assert.ok(event.alerts.a1.iCalendar.properties.some((entry) => entry[0] === "x-wr-alarmuid"));
	assert.equal(event.alerts.a2.action, "email");
	assert.ok(JSON.stringify(event.alerts.a2.iCalendar).includes("x-wr-alarmuid"));
	const participantIds = Object.fromEntries(Object.entries(event.participants).map(([id, p]) => [p.email, id]));
	const aliceId = participantIds["alice@example.test"];
	assert.ok(aliceId);
	// Organizer participant is not given role/participationStatus/expectReply defaults.
	const owner = event.participants[participantIds["owner@example.test"]];
	assert.equal(owner.isOwner, true);
	assert.equal(owner.role, undefined);
	assert.equal(owner.participationStatus, undefined);
	assert.equal(owner.expectReply, undefined);

	const renamed = applyCalendarEventPatch(input, { title: "Renamed" }, options);
	assert.equal(renamed.ok, true, JSON.stringify(renamed.error));
	const beforeAlarms = body.slice(body.indexOf("BEGIN:VALARM"));
	const afterAlarms = renamed.state.body.slice(renamed.state.body.indexOf("BEGIN:VALARM"));
	assert.equal(afterAlarms, beforeAlarms, "unrelated title patch keeps both VALARMs byte for byte");
	assert.equal(changedPhysicalLines(body, renamed.state.body).length, 2, "only SUMMARY changed (old + new)");

	const ack = applyCalendarEventPatch(input, { "alerts/a1/acknowledged": "2026-11-01T07:50:00Z" }, options);
	assert.equal(ack.ok, true, JSON.stringify(ack.error));
	assert.equal(changedPhysicalLines(body, ack.state.body).length, 1, "acknowledged alarm adds one line only");
	assert.ok(ack.state.body.includes("ACKNOWLEDGED:20261101T075000Z"));
	assert.ok(ack.state.body.includes("DESCRIPTION:custom reminder"));
	assert.ok(ack.state.body.includes("X-WR-ALARMUID:AAA"));
	assert.ok(ack.state.body.includes("X-WR-ALARMUID:BBB"));
	assert.ok(ack.state.body.includes("ACTION:EMAIL"));
	assert.ok(ack.state.body.includes("ATTENDEE:mailto:owner@example.test"));
	assert.equal(ack.state.body.slice(ack.state.body.indexOf("BEGIN:VALARM", ack.state.body.indexOf("ACTION:EMAIL") - 800)).includes("SUMMARY:mail subject"), true);

	const declined = applyCalendarEventPatch(input, { [`participants/${aliceId}/participationStatus`]: "declined" }, options);
	assert.equal(declined.ok, true, JSON.stringify(declined.error));
	const attendeeLine = declined.state.body.split("\r\n").find((line) => line.startsWith("ATTENDEE;CN=Alice"));
	assert.ok(attendeeLine?.includes("PARTSTAT=DECLINED"), attendeeLine);
	assert.ok(attendeeLine?.includes("SCHEDULE-STATUS=1.2"), attendeeLine);
	assert.ok(attendeeLine?.includes("X-NUM-GUESTS=2"), attendeeLine);
	const masterPart = declined.state.body.slice(0, declined.state.body.indexOf("BEGIN:VALARM"));
	assert.equal((masterPart.match(/^ATTENDEE/gm) ?? []).length, 2, "no synthetic ATTENDEE line for the organizer-only participant");
	assert.ok(declined.state.body.includes("ATTENDEE:mailto:owner@example.test"), "EMAIL alarm attendee survives");

	const coOwner = applyCalendarEventPatch(input, { "participants/p9": { "@type": "Participant", calendarAddress: "mailto:co@example.test", email: "co@example.test", isOwner: true, participationStatus: "accepted" } }, options);
	assert.equal(coOwner.ok, true, JSON.stringify(coOwner.error));
	assert.match(coOwner.state.body, /ATTENDEE;[^\r\n]*OWNER=TRUE[^\r\n]*:mailto:co@example\.test/);
	const coRead = calendarEventToJscalendar(inputOfState(coOwner.state), { calendarId: options.calendarId });
	assert.equal(Object.values(coRead.participants).find((p) => p.email === "co@example.test")?.isOwner, true);
});

test("an organizer who declined stays declined and optional", () => {
	const body = wrapIcal(
		...vevent(
			"UID:evt-owner", "DTSTAMP:20261001T000000Z",
			"DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SUMMARY:x",
			"ORGANIZER;CN=Me:mailto:owner@example.test",
			"ATTENDEE;CN=Me;PARTSTAT=DECLINED;ROLE=OPT-PARTICIPANT:mailto:owner@example.test",
		),
	);
	const input = inputFromBody(body);
	const event = calendarEventToJscalendar(input, { calendarId: options.calendarId });
	const owner = Object.values(event.participants).find((p) => p.email === "owner@example.test");
	assert.equal(owner.isOwner, true);
	assert.equal(owner.participationStatus, "declined");
	assert.equal(owner.role, "optional");
	assert.equal(owner.expectReply, undefined);
	const changed = applyCalendarEventPatch(input, { title: "y" }, options);
	assert.equal(changed.ok, true, JSON.stringify(changed.error));
	assert.ok(changed.state.body.includes("ATTENDEE;CN=Me;PARTSTAT=DECLINED;ROLE=OPT-PARTICIPANT:mailto:owner@example.test"));
});

test("new overrides inherit master alarms and leave existing overrides byte for byte", () => {
	const body = wrapIcal(
		...vevent(
			"UID:evt-series", "DTSTAMP:20261001T000000Z",
			"DTSTART;TZID=Europe/Berlin:20261102T090000", "DTEND;TZID=Europe/Berlin:20261102T100000",
			"RRULE:FREQ=WEEKLY;COUNT=5", "SUMMARY:series",
			"BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "DESCRIPTION:master alarm", "X-WR-ALARMUID:MASTER", "END:VALARM",
		),
		...vevent(
			"UID:evt-series", "DTSTAMP:20261001T000000Z",
			"RECURRENCE-ID;TZID=Europe/Berlin:20261116T090000",
			"DTSTART;TZID=Europe/Berlin:20261116T110000", "DTEND;TZID=Europe/Berlin:20261116T120000",
			"SUMMARY:moved", "X-KEEP:1",
			"BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT1H", "DESCRIPTION:ov alarm", "X-OV:KEEP", "END:VALARM",
		),
	);
	const input = inputFromBody(body);
	const recIndex = body.indexOf("RECURRENCE-ID;TZID=Europe/Berlin:20261116T090000");
	const existingOverride = body.slice(body.lastIndexOf("BEGIN:VEVENT", recIndex), body.indexOf("END:VEVENT", recIndex) + "END:VEVENT".length);
	const patch = applyCalendarEventPatch(input, { "recurrenceOverrides/2026-11-23T09:00:00": { start: "2026-11-23T10:00:00", title: "New" } }, options);
	assert.equal(patch.ok, true, JSON.stringify(patch.error));
	assert.ok(patch.state.body.includes("RECURRENCE-ID;TZID=Europe/Berlin:20261123T090000"));
	const createdSection = patch.state.body.slice(patch.state.body.indexOf("RECURRENCE-ID;TZID=Europe/Berlin:20261123T090000"));
	assert.ok(createdSection.includes("DESCRIPTION:master alarm"));
	assert.ok(createdSection.includes("X-WR-ALARMUID:MASTER"));
	assert.ok(createdSection.includes("SUMMARY:New"));
	assert.ok(!createdSection.includes("RRULE:"));
	assert.ok(patch.state.body.includes(existingOverride), "unchanged existing override VEVENT stays byte for byte");
});

test("master title and location changes propagate to copied override lines only", () => {
	const body = wrapIcal(
		...vevent(
			"UID:evt-prop", "DTSTAMP:20261001T000000Z",
			"DTSTART;TZID=Europe/Berlin:20261102T090000", "DTEND;TZID=Europe/Berlin:20261102T100000",
			"RRULE:FREQ=WEEKLY;COUNT=4", "SUMMARY:old title", "LOCATION:Old room",
		),
		...vevent(
			"UID:evt-prop", "DTSTAMP:20261001T000000Z",
			"RECURRENCE-ID;TZID=Europe/Berlin:20261109T090000",
			"DTSTART;TZID=Europe/Berlin:20261109T110000", "DTEND;TZID=Europe/Berlin:20261109T120000",
			"SUMMARY:old title", "LOCATION:Old room",
		),
		...vevent(
			"UID:evt-prop", "DTSTAMP:20261001T000000Z",
			"RECURRENCE-ID;TZID=Europe/Berlin:20261116T090000",
			"DTSTART;TZID=Europe/Berlin:20261116T110000", "DTEND;TZID=Europe/Berlin:20261116T120000",
			"SUMMARY:own title", "LOCATION:Own room",
		),
	);
	const input = inputFromBody(body);
	const renamed = applyCalendarEventPatch(input, { title: "new title", locations: { l1: { "@type": "Location", name: "New room" } } }, options);
	assert.equal(renamed.ok, true, JSON.stringify(renamed.error));
	const text = renamed.state.body;
	assert.equal((text.match(/^SUMMARY:new title$/gm) ?? []).length, 2);
	assert.equal((text.match(/^LOCATION:New room$/gm) ?? []).length, 2);
	assert.equal((text.match(/^SUMMARY:own title$/gm) ?? []).length, 1);
	assert.equal((text.match(/^LOCATION:Own room$/gm) ?? []).length, 1);
	assert.ok(!text.includes("SUMMARY:old title"));
});

test("timeZone changes keep recurrence keys and rewrite every zoned line consistently", () => {
	const body = wrapIcal(
		...vevent(
			"UID:evt-tz", "DTSTAMP:20261001T000000Z",
			"DTSTART;TZID=Europe/Berlin:20261102T090000", "DTEND;TZID=Europe/Berlin:20261102T100000",
			"RRULE:FREQ=WEEKLY;COUNT=5", "EXDATE;TZID=Europe/Berlin:20261109T090000", "SUMMARY:tz",
		),
		...vevent(
			"UID:evt-tz", "DTSTAMP:20261001T000000Z",
			"RECURRENCE-ID;TZID=Europe/Berlin:20261116T090000",
			"DTSTART;TZID=Europe/Berlin:20261116T110000", "DTEND;TZID=Europe/Berlin:20261116T120000", "SUMMARY:moved",
		),
	);
	const input = inputFromBody(body);
	const before = calendarEventToJscalendar(input, { calendarId: options.calendarId });
	const keysBefore = Object.keys(before.recurrenceOverrides ?? {}).sort();
	const changed = applyCalendarEventPatch(input, { timeZone: "America/New_York" }, options);
	assert.equal(changed.ok, true, JSON.stringify(changed.error));
	const text = changed.state.body;
	assert.ok(text.includes("DTSTART;TZID=America/New_York:20261102T090000"));
	assert.ok(text.includes("DTEND;TZID=America/New_York:20261102T100000"));
	assert.ok(text.includes("EXDATE;TZID=America/New_York:20261109T090000"));
	assert.ok(text.includes("RECURRENCE-ID;TZID=America/New_York:20261116T090000"));
	assert.ok(text.includes("DTSTART;TZID=America/New_York:20261116T110000"));
	assert.ok(!/(?:DTSTART|DTEND|EXDATE|RECURRENCE-ID);TZID=Europe\/Berlin/.test(text));
	const reread = calendarEventToJscalendar(inputOfState(changed.state), { calendarId: options.calendarId });
	assert.equal(reread.timeZone, "America/New_York");
	assert.equal(reread.start, "2026-11-02T09:00:00");
	assert.deepEqual(Object.keys(reread.recurrenceOverrides ?? {}).sort(), keysBefore);
	assert.equal(reread.recurrenceOverrides["2026-11-16T09:00:00"].start, "2026-11-16T11:00:00");
	assert.equal(reread.recurrenceOverrides["2026-11-09T09:00:00"].excluded, true);
	const utc = applyCalendarEventPatch(inputOfState(changed.state), { timeZone: "Etc/UTC" }, options);
	assert.equal(utc.ok, true, JSON.stringify(utc.error));
	assert.ok(utc.state.body.includes("DTSTART:20261102T090000Z"));
	assert.ok(utc.state.body.includes("EXDATE:20261109T090000Z"));
	assert.ok(utc.state.body.includes("RECURRENCE-ID:20261116T090000Z"));
	assert.ok(utc.state.body.includes("DTSTART:20261116T110000Z"));
	const utcRead = calendarEventToJscalendar(inputOfState(utc.state), { calendarId: options.calendarId });
	assert.deepEqual(Object.keys(utcRead.recurrenceOverrides ?? {}).sort(), keysBefore);
});

test("unknown TZID, DST day durations and floating DAV rows keep body semantics", () => {
	const unknown = wrapIcal(
		"BEGIN:VTIMEZONE", "TZID:Custom/Thing", "BEGIN:STANDARD", "DTSTART:19700101T000000", "TZOFFSETFROM:+0545", "TZOFFSETTO:+0545", "END:STANDARD", "END:VTIMEZONE",
		...vevent("UID:evt-custom", "DTSTAMP:20261001T000000Z", "DTSTART;TZID=Custom/Thing:20261102T090000", "DTEND;TZID=Custom/Thing:20261102T100000", "SUMMARY:x"),
	);
	const unknownInput = inputFromBody(unknown);
	const unknownChanged = applyCalendarEventPatch(unknownInput, { duration: "PT2H" }, options);
	assert.equal(unknownChanged.ok, true, JSON.stringify(unknownChanged.error));
	assert.ok(unknownChanged.state.body.includes("DTSTART;TZID=Custom/Thing:20261102T090000"));
	assert.ok(unknownChanged.state.body.includes("DTEND;TZID=Custom/Thing:20261102T110000"));
	assert.ok(!unknownChanged.state.body.includes("DTEND:20261102T110000"));
	const unknownRead = calendarEventToJscalendar(inputOfState(unknownChanged.state), { calendarId: options.calendarId });
	assert.equal(unknownRead.start, "2026-11-02T09:00:00");
	assert.equal(unknownRead.duration, "PT2H");
	const unknownExcluded = applyCalendarEventPatch(unknownInput, { recurrenceOverrides: { "2026-11-04T09:00:00": { excluded: true } } }, options);
	assert.equal(unknownExcluded.ok, true, JSON.stringify(unknownExcluded.error));
	assert.ok(unknownExcluded.state.body.includes("EXDATE;TZID=Custom/Thing:20261104T090000"));
	const unknownMoved = applyCalendarEventPatch(unknownInput, { recurrenceOverrides: { "2026-11-04T09:00:00": { start: "2026-11-04T11:00:00", title: "o" } } }, options);
	assert.equal(unknownMoved.ok, true, JSON.stringify(unknownMoved.error));
	assert.ok(unknownMoved.state.body.includes("RECURRENCE-ID;TZID=Custom/Thing:20261104T090000"));
	assert.ok(unknownMoved.state.body.includes("DTSTART;TZID=Custom/Thing:20261104T110000"));
	const unknownRdate = applyCalendarEventPatch(unknownInput, { recurrenceOverrides: { "2026-11-20T09:00:00": {} } }, options);
	assert.equal(unknownRdate.ok, true, JSON.stringify(unknownRdate.error));
	assert.ok(unknownRdate.state.body.includes("RDATE;TZID=Custom/Thing:20261120T090000"));

	const berlin = wrapIcal(...vevent("UID:evt-dst", "DTSTAMP:20261001T000000Z", "DTSTART;TZID=Europe/Berlin:20261024T120000", "DTEND;TZID=Europe/Berlin:20261025T120000", "SUMMARY:x"));
	const berlinInput = inputFromBody(berlin);
	const berlinRead = calendarEventToJscalendar(berlinInput, { calendarId: options.calendarId });
	assert.equal(berlinRead.duration, "P1D");
	const sameDuration = applyCalendarEventPatch(berlinInput, { duration: "P1D" }, options);
	assert.equal(sameDuration.ok, true);
	assert.equal(sameDuration.state.body, berlin, "same nominal P1D over DST rewrites nothing");

	const floatingBody = wrapIcal(...vevent("UID:evt-float", "DTSTAMP:20261001T000000Z", "DTSTART:20270327T023000", "DURATION:PT1H", "SUMMARY:x"));
	const floatingInput = inputFromBody(floatingBody);
	const floatingWithRowZone = { ...floatingInput, master: { ...floatingInput.master, timeZone: "Europe/Berlin" } };
	const floatingRead = calendarEventToJscalendar(floatingWithRowZone, { calendarId: options.calendarId });
	assert.equal(floatingRead.timeZone, undefined);
	assert.equal(floatingRead.start, "2027-03-27T02:30:00");
	assert.equal(floatingRead.duration, "PT1H");
	const floatingChanged = applyCalendarEventPatch(floatingWithRowZone, { duration: "PT2H" }, options);
	assert.equal(floatingChanged.ok, true, JSON.stringify(floatingChanged.error));
	assert.ok(floatingChanged.state.body.includes("DTSTART:20270327T023000"));
	assert.ok(floatingChanged.state.body.includes("DURATION:PT2H"));
	assert.ok(!floatingChanged.state.body.includes("TZID="));
});

test("relatedTo, categories, kind and iCalendar stay in the draft shapes", () => {
	const base = wrapIcal(...vevent(
		"UID:evt-shapes", "DTSTAMP:20261001T000000Z", "DTSTART:20261102T090000Z", "SUMMARY:x",
		"CONCEPT:https://example.test/a,https://example.test/b",
		"ATTENDEE;CUTYPE=ROOM;PARTSTAT=NEEDS-ACTION:mailto:room@example.test",
		"SUMMARY;X-FOO=bar:test", "X-BAR:bam",
		"BEGIN:X-BAZ", "UID:507A08F9-81D8-4D16-9480-D6D75E977943", "END:X-BAZ",
	));
	const input = inputFromBody(base);
	const event = calendarEventToJscalendar(input, { calendarId: options.calendarId, includeICalendar: true });
	assert.deepEqual(event.categories, { "https://example.test/a": true, "https://example.test/b": true });
	assert.equal(event.participants.p1.kind, "location");
	assert.equal(event.iCalendar.name, "vevent");
	assert.deepEqual(event.iCalendar.properties, [["x-bar", {}, "unknown", "bam"]]);
	assert.deepEqual(event.iCalendar.components, [["x-baz", [["uid", {}, "text", "507A08F9-81D8-4D16-9480-D6D75E977943"]], []]]);
	assert.deepEqual(event.iCalendar.convertedProperties.title, { "@type": "ICalProperty", name: "summary", parameters: { "x-foo": "bar" } });

	const shaped = applyCalendarEventPatch(input, {
		categories: { "https://example.test/c": true },
		participants: { p1: { "@type": "Participant", calendarAddress: "mailto:room@example.test", kind: "location" } },
		alerts: { a: { "@type": "Alert", trigger: { "@type": "OffsetTrigger", offset: "-PT5M" }, acknowledged: "2026-11-01T00:00:00Z" }, b: { "@type": "Alert", trigger: { "@type": "AbsoluteTrigger", when: "2026-11-02T08:00:00Z" }, relatedTo: { a: { "@type": "Relation", relation: { snooze: true } } } } },
	}, options);
	assert.equal(shaped.ok, true, JSON.stringify(shaped.error));
	assert.ok(shaped.state.body.includes("CONCEPT:https://example.test/c"));
	assert.ok(!shaped.state.body.includes("https://example.test/a"));
	assert.ok(shaped.state.body.includes("CUTYPE=ROOM"));
	assert.ok(shaped.state.body.includes("RELATED-TO;RELTYPE=SNOOZE:a"));
	const reread = calendarEventToJscalendar(inputOfState(shaped.state), { calendarId: options.calendarId });
	assert.deepEqual(reread.categories, { "https://example.test/c": true });
	assert.deepEqual(reread.alerts.b.relatedTo, { a: { "@type": "Relation", relation: { snooze: true } } });

	const badKind = applyCalendarEventPatch(input, { participants: { p1: { "@type": "Participant", calendarAddress: "mailto:room@example.test", kind: "room" } } }, options);
	assert.equal(badKind.ok, false);
	assert.ok(badKind.error.properties.includes("participants"));
	const badCategory = applyCalendarEventPatch(input, { categories: ["https://example.test/c"] }, options);
	assert.equal(badCategory.ok, false);
	assert.ok(badCategory.error.properties.includes("categories"));
	const badRelation = applyCalendarEventPatch(input, { alerts: { a: { "@type": "Alert", trigger: { "@type": "OffsetTrigger", offset: "-PT5M" }, relatedTo: { b: true } } } }, options);
	assert.equal(badRelation.ok, false);
	assert.ok(badRelation.error.properties.includes("alerts"));
});

test("patch paths need existing parents, no overlap and no array interior", () => {
	const withArray = createCalendarEventState(baseEvent({ "x-arr": [1, 2] }), options);
	assert.equal(withArray.ok, true, JSON.stringify(withArray.error));
	const input = inputOfState(withArray.state);
	for (const patch of [
		{ "participants/nope/participationStatus": "accepted" },
		{ participants: {}, "participants/p1/name": "q" },
		{ alerts: {}, "alerts/a1/action": "display" },
		{ "x-arr/0": 3 },
	]) {
		const refused = applyCalendarEventPatch(input, patch, options);
		assert.equal(refused.ok, false, JSON.stringify(patch));
		assert.equal(refused.error.type, "invalidPatch", JSON.stringify(refused.error));
	}
	const replaced = applyCalendarEventPatch(input, { "x-arr": [3, 4] }, options);
	assert.equal(replaced.ok, true, JSON.stringify(replaced.error));
});

test("hostile inputs finish fast with bounded output and clear refusals", () => {
	const timed = (label, fn) => {
		const start = performance.now();
		const result = fn();
		const ms = performance.now() - start;
		assert.ok(ms < 200, `${label} took ${ms.toFixed(0)}ms`);
		return result;
	};
	const participants = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`p${index}`, {
		"@type": "Participant", calendarAddress: `mailto:u${index}@example.test`, name: "n".repeat(900),
	}]));
	const overrides = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [
		new Date(Date.UTC(2027, 0, 1 + index, 9)).toISOString().slice(0, 19),
		{ title: `t${index}`, participants: { p1: { participationStatus: "accepted" } } },
	]));
	const refused = timed("create 1000 overrides x 100 participants", () => createCalendarEventState({
		"@type": "Event", title: "n", start: "2027-01-01T09:00:00", timeZone: "Europe/Berlin",
		recurrenceRule: { frequency: "daily" }, participants, recurrenceOverrides: overrides,
	}, { ...options, userId: "u" }));
	assert.equal(refused.ok, false);
	assert.equal(refused.error.type, "invalidProperties");
	assert.ok(JSON.stringify(refused.error).length < 1000);

	const tokens = Array.from({ length: 170000 }, (_, index) => index.toString(36));
	const concepts = wrapIcal(...vevent("UID:h-con", "DTSTART:20261102T090000Z", `CONCEPT:${tokens.join(",")}`));
	const conceptRows = timed("CONCEPT 170k", () => parseIcalendarObjectRows(concepts, options));
	assert.equal(conceptRows.error, undefined);
	assert.ok(Object.keys(JSON.parse(conceptRows.master.extra).categories).length <= 500);
	const categories = wrapIcal(...vevent("UID:h-cat", "DTSTART:20261102T090000Z", `CATEGORIES:${tokens.join(",")}`));
	const categoryRows = timed("CATEGORIES 170k", () => parseIcalendarObjectRows(categories, options));
	assert.equal(categoryRows.error, undefined);
	assert.ok(Object.keys(JSON.parse(categoryRows.master.extra).keywords).length <= 500);

	const rdates = Array.from({ length: 60 }, (_, row) => `RDATE;TZID=Europe/Berlin:${Array.from({ length: 1000 }, (_, index) => `2027${String(1 + (row % 12)).padStart(2, "0")}${String(1 + (index % 28)).padStart(2, "0")}T${String(index % 24).padStart(2, "0")}0000`).join(",")}`);
	const rdateBody = wrapIcal(...vevent("UID:h-rdate", "DTSTART:20261102T090000Z", ...rdates));
	const rdateRows = timed("RDATE 60k rows", () => parseIcalendarObjectRows(rdateBody, options));
	assert.equal(rdateRows.error, undefined);
	assert.ok(rdateRows.occurrenceOverrides.length <= 1000);
	const base = inputFromBody(wrapIcal(...vevent("UID:h-rdate", "DTSTART:20261102T090000Z")));
	const rdateRead = timed("RDATE 60k read", () => calendarEventToJscalendar({ ...base, storedBody: rdateBody, storedUid: "h-rdate" }, { calendarId: options.calendarId }));
	assert.ok(Object.keys(rdateRead.recurrenceOverrides ?? {}).length <= 1000);

	const manyLinks = wrapIcal(...vevent("UID:h-link", "DTSTART:20261102T090000Z", ...Array.from({ length: 19000 }, (_, index) => `ATTACH:x:y${index}`)));
	const linkRows = timed("19k ATTACH lines", () => parseIcalendarObjectRows(manyLinks, options));
	assert.equal(linkRows.error, undefined);
	assert.ok(Object.keys(JSON.parse(linkRows.master.extra).links).length <= 100);

	const manyConferences = wrapIcal(...vevent("UID:h-conf", "DTSTART:20261102T090000Z", ...Array.from({ length: 19000 }, (_, index) => `X-ZOOM-MEETING:x:y${index}`)));
	const confBase = inputFromBody(wrapIcal(...vevent("UID:h-conf", "DTSTART:20261102T090000Z")));
	const confRead = timed("19k conference lines", () => calendarEventToJscalendar({ ...confBase, storedBody: manyConferences, storedUid: "h-conf" }, { calendarId: options.calendarId }));
	assert.equal(confRead.error, undefined);
	assert.ok(Object.keys(confRead.virtualLocations ?? {}).length <= 100);

	const folded = wrapIcal(...vevent("UID:h-fold", "DTSTART:20261102T090000Z", `X:a${"\r\n a".repeat(250000)}`));
	const foldedRows = timed("folded 300k lines", () => parseIcalendarObjectRows(folded, options));
	if (!foldedRows.error) assert.ok((foldedRows.master.extra ?? "").length < 4096);
});

test("showWithoutTime re-anchors exclusions and moved occurrences to date keys", () => {
	const body = wrapIcal(
		...vevent(
			"UID:evt-all", "DTSTAMP:20261001T000000Z",
			"DTSTART:20261102T090000", "DTEND:20261102T100000",
			"RRULE:FREQ=DAILY;COUNT=4", "EXDATE:20261104T090000", "SUMMARY:all",
		),
		...vevent(
			"UID:evt-all", "DTSTAMP:20261001T000000Z",
			"RECURRENCE-ID:20261103T090000",
			"DTSTART:20261106T090000", "DTEND:20261106T100000", "SUMMARY:all",
		),
	);
	const input = inputFromBody(body);
	const changed = applyCalendarEventPatch(input, { showWithoutTime: true }, options);
	assert.equal(changed.ok, true, JSON.stringify(changed.error));
	assert.equal(changed.event.start, "2026-11-02T00:00:00");
	assert.equal(changed.event.duration, "P1D");
	const text = changed.state.body;
	assert.ok(text.includes("DTSTART;VALUE=DATE:20261102"));
	assert.ok(text.includes("EXDATE;VALUE=DATE:20261104"));
	assert.ok(text.includes("RECURRENCE-ID;VALUE=DATE:20261103"));
	assert.ok(text.includes("DTSTART;VALUE=DATE:20261106"));
	const reread = calendarEventToJscalendar(inputOfState(changed.state), { calendarId: options.calendarId });
	assert.equal(reread.showWithoutTime, true);
	assert.equal(reread.start, "2026-11-02T00:00:00");
	assert.deepEqual(reread.recurrenceOverrides, {
		"2026-11-03T00:00:00": { start: "2026-11-06T00:00:00" },
		"2026-11-04T00:00:00": { excluded: true },
	});
});

test("event relatedTo converts to Relation objects and edits only its own lines", () => {
	const body = wrapIcal(
		...vevent(
			"UID:evt-rel", "DTSTAMP:20261001T000000Z", "DTSTART:20261102T090000Z", "SUMMARY:x",
			"RELATED-TO;RELTYPE=CHILD:4E05861C-A0C9-46AC-9A66-760FC1E0E167",
			"RELATED-TO:4120A9B1-1133-4AC0-9185-C4C8396048ED",
			"X-KEEP:1",
		),
	);
	const input = inputFromBody(body);
	const event = calendarEventToJscalendar(input, { calendarId: options.calendarId });
	assert.deepEqual(event.relatedTo, {
		"4E05861C-A0C9-46AC-9A66-760FC1E0E167": { "@type": "Relation", relation: { child: true } },
		"4120A9B1-1133-4AC0-9185-C4C8396048ED": { "@type": "Relation" },
	});
	const changed = applyCalendarEventPatch(input, {
		relatedTo: { "4E05861C-A0C9-46AC-9A66-760FC1E0E167": { "@type": "Relation", relation: { parent: true } }, newUid: { "@type": "Relation", relation: { snooze: true } } },
	}, options);
	assert.equal(changed.ok, true, JSON.stringify(changed.error));
	assert.ok(changed.state.body.includes("RELATED-TO;RELTYPE=PARENT:4E05861C-A0C9-46AC-9A66-760FC1E0E167"));
	assert.ok(changed.state.body.includes("RELATED-TO;RELTYPE=SNOOZE:newUid"));
	assert.ok(!changed.state.body.includes("4120A9B1-1133-4AC0-9185-C4C8396048ED"));
	assert.ok(changed.state.body.includes("X-KEEP:1"));
	const reread = calendarEventToJscalendar(inputOfState(changed.state), { calendarId: options.calendarId });
	assert.deepEqual(reread.relatedTo, {
		"4E05861C-A0C9-46AC-9A66-760FC1E0E167": { "@type": "Relation", relation: { parent: true } },
		newUid: { "@type": "Relation", relation: { snooze: true } },
	});
});

test("a DST-gap occurrence keeps its body local key for exclusions and overrides", () => {
	const body = wrapIcal(
		...vevent(
			"UID:evt-gap", "DTSTAMP:20261001T000000Z",
			"DTSTART;TZID=Australia/Melbourne:20261003T023000", "DURATION:PT1H",
			"RRULE:FREQ=DAILY;COUNT=4", "SUMMARY:gap",
		),
	);
	const input = inputFromBody(body);
	const excluded = applyCalendarEventPatch(input, { recurrenceOverrides: { "2026-10-04T02:30:00": { excluded: true } } }, options);
	assert.equal(excluded.ok, true, JSON.stringify(excluded.error));
	assert.ok(excluded.state.body.includes("EXDATE;TZID=Australia/Melbourne:20261004T023000"));
	const excludedRead = calendarEventToJscalendar(inputOfState(excluded.state), { calendarId: options.calendarId });
	assert.deepEqual(excludedRead.recurrenceOverrides, { "2026-10-04T02:30:00": { excluded: true } });
	const moved = applyCalendarEventPatch(input, { recurrenceOverrides: { "2026-10-04T02:30:00": { title: "gap title" } } }, options);
	assert.equal(moved.ok, true, JSON.stringify(moved.error));
	assert.ok(moved.state.body.includes("RECURRENCE-ID;TZID=Australia/Melbourne:20261004T023000"));
	const movedRead = calendarEventToJscalendar(inputOfState(moved.state), { calendarId: options.calendarId });
	assert.equal(movedRead.recurrenceOverrides["2026-10-04T02:30:00"].title, "gap title");
	assert.equal(movedRead.recurrenceOverrides["2026-10-04T03:30:00"], undefined);
});

test("COUNT rules stay COUNT in the converter and keep the last occurrence", () => {
	const event = baseEvent({
		recurrenceRule: { "@type": "RecurrenceRule", frequency: "weekly", byDay: [{ "@type": "NDay", day: "mo" }], count: 3 },
		recurrenceOverrides: undefined,
		alerts: undefined,
	});
	const created = createCalendarEventState(event, options);
	assert.equal(created.ok, true, JSON.stringify(created.error));
	assert.match(created.state.body, /RRULE:[^\r\n]*COUNT=3/);
	assert.doesNotMatch(created.state.body, /UNTIL=/);
	const parsed = parseIcalendarToJscalendarEvents(created.state.body, { ...options, id: "evt_1" });
	assert.equal(parsed[0].recurrenceRule.count, 3);
	const retitled = applyCalendarEventPatch(inputOfState(created.state), { title: "Renamed" }, options);
	assert.equal(retitled.ok, true, JSON.stringify(retitled.error));
	assert.match(retitled.state.body, /RRULE:[^\r\n]*COUNT=3/);
	assert.doesNotMatch(retitled.state.body, /UNTIL=/);
	const reread = calendarEventToJscalendar(inputOfState(retitled.state), { calendarId: options.calendarId });
	assert.equal(reread.recurrenceRule.count, 3);
});

test("the body size cap refuses huge override sets before cloning master blocks", () => {
	const big = wrapIcal(...vevent(
		"UID:evt-big", "DTSTAMP:20261001T000000Z", "DTSTART:20270101T090000Z", "RRULE:FREQ=DAILY", "SUMMARY:x",
		...Array.from({ length: 18000 }, () => `X-A:${"y".repeat(30)}`),
	));
	const input = inputFromBody(big);
	const overrides = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [
		new Date(Date.UTC(2027, 0, 1 + index, 9)).toISOString().slice(0, 19), { title: `t${index}` },
	]));
	const before = process.memoryUsage().rss;
	const start = performance.now();
	const refused = applyCalendarEventPatch(input, { recurrenceOverrides: overrides }, options);
	const elapsed = performance.now() - start;
	const growth = process.memoryUsage().rss - before;
	assert.equal(refused.ok, false);
	assert.equal(refused.error.type, "invalidProperties");
	assert.equal(refused.error.description, "resulting calendar object is too large");
	assert.ok(elapsed < 500, `refusal took ${elapsed.toFixed(0)}ms`);
	assert.ok(growth < 200 * 1024 * 1024, `refusal grew RSS by ${(growth / 1e6).toFixed(0)}MB`);

	const createBefore = process.memoryUsage().rss;
	const createStart = performance.now();
	const refusedCreate = createCalendarEventState({
		"@type": "Event", title: "n", description: "d".repeat(60000), start: "2027-01-01T09:00:00", timeZone: "Europe/Berlin",
		recurrenceRule: { frequency: "daily" }, recurrenceOverrides: overrides,
	}, { ...options, userId: "u" });
	const createElapsed = performance.now() - createStart;
	const createGrowth = process.memoryUsage().rss - createBefore;
	assert.equal(refusedCreate.ok, false);
	assert.equal(refusedCreate.error.type, "invalidProperties");
	assert.ok(createElapsed < 300, `create refusal took ${createElapsed.toFixed(0)}ms`);
	assert.ok(createGrowth < 100 * 1024 * 1024, `create refusal grew RSS by ${(createGrowth / 1e6).toFixed(0)}MB`);
});
