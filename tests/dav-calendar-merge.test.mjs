import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-dav-calendar-merge-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	stdin: { contents: `export { mergeCalendarBody } from "./extensions/plugin-app-calendar/src/dav/calendar-merge.ts";`, resolveDir: root, sourcefile: "entry.ts" },
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
});
const { mergeCalendarBody } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const now = new Date("2026-11-01T00:01:00Z");
const row = (overrides = {}) => ({
	id: "evt_1", userId: "u1", mailboxId: null, title: "Old title", description: "", location: "", attendees: '["ann@example.test"]',
	attendeeResponses: null, color: "blue", repeat: "none", repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null, repeatInterval: 1,
	repeatWeekday: null, repeatWeek: null, excludedOccurrences: "[]", timeZone: "Europe/Berlin",
	startsAt: new Date("2026-11-02T08:00:00Z"), endsAt: new Date("2026-11-02T09:00:00Z"), reminderMinutes: null, lastRemindedStart: null,
	responseStatus: null, inviteMessageId: null, inviteSender: null, inviteSequence: null, eventSequence: 0, attendeeResponses: null,
	rrule: null, recurrenceId: null, davObjectId: "evt_1", allDay: false, createdAt: now, updatedAt: now, ...overrides,
});

test("every unmapped line, parameter, fold and component survives a merge byte for byte", () => {
	const lines = [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Invented Phone//EN",
		"X-WR-CALNAME:My calendar",
		"BEGIN:VTIMEZONE",
		"TZID:Europe/Berlin",
		"BEGIN:STANDARD",
		"DTSTART:20251026T030000",
		"TZOFFSETFROM:+0200",
		"TZOFFSETTO:+0100",
		"X-TZ-NOTE:exact",
		"END:STANDARD",
		"END:VTIMEZONE",
		"BEGIN:VEVENT",
		"UID:uid-1",
		"DTSTAMP:20261001T000000Z",
		"DTSTART;TZID=Europe/Berlin:20261102T090000",
		"DTEND;TZID=Europe/Berlin:20261102T100000",
		"SUMMARY:Old title",
		"X-LONG;X-PARAM=\"a:b\":first part of a folded unmapped line that continues",
		" on the next physical line and stays exactly as written",
		"X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-APPLE-RADIUS=70:geo:37.33,-122.03",
		"ATTENDEE;CN=\"Ann: Lee\";PARTSTAT=ACCEPTED:mailto:ann@example.test",
		"BEGIN:VALARM",
		"ACTION:DISPLAY",
		"TRIGGER:-PT10M",
		"DESCRIPTION:Keep this alarm",
		"X-VALARM-UNMAPPED:exact",
		"END:VALARM",
		"BEGIN:VALARM",
		"ACTION:AUDIO",
		"TRIGGER:-PT1H",
		"END:VALARM",
		"END:VEVENT",
		"BEGIN:VEVENT",
		"UID:uid-1",
		"DTSTAMP:20261001T000000Z",
		"RECURRENCE-ID;TZID=Europe/Berlin:20261109T090000",
		"DTSTART;TZID=Europe/Berlin:20261109T110000",
		"DTEND;TZID=Europe/Berlin:20261109T120000",
		"SUMMARY:Old override",
		"X-OVERRIDE;X-KEEP=1:folded override line that is long enough to wrap onto the next line of the body",
		" continued exactly",
		"END:VEVENT",
		"BEGIN:VJOURNAL",
		"UID:uid-1",
		"SUMMARY:Unmapped component",
		"X-JOURNAL-NOTE:exact",
		"END:VJOURNAL",
		"END:VCALENDAR",
		"",
	];
	const raw = lines.join("\r\n");
	const resource = {
		id: "evt_1",
		name: "evt_1.ics",
		uid: "uid-1",
		master: row({ title: "New title" }),
		overrides: [row({ id: "evt_2", title: "New override", recurrenceId: new Date("2026-11-09T08:00:00Z"), startsAt: new Date("2026-11-09T10:00:00Z"), endsAt: new Date("2026-11-09T11:00:00Z"), davObjectId: "evt_1" })],
	};
	const merged = mergeCalendarBody(raw, resource, "Europe/Berlin");
	assert.ok(merged);
	for (const chunk of [
		"PRODID:-//Invented Phone//EN\r\nX-WR-CALNAME:My calendar\r\nBEGIN:VTIMEZONE\r\nTZID:Europe/Berlin\r\nBEGIN:STANDARD\r\nDTSTART:20251026T030000\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nX-TZ-NOTE:exact\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n",
		"X-LONG;X-PARAM=\"a:b\":first part of a folded unmapped line that continues\r\n on the next physical line and stays exactly as written\r\n",
		"X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-APPLE-RADIUS=70:geo:37.33,-122.03\r\n",
		"BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT10M\r\nDESCRIPTION:Keep this alarm\r\nX-VALARM-UNMAPPED:exact\r\nEND:VALARM\r\nBEGIN:VALARM\r\nACTION:AUDIO\r\nTRIGGER:-PT1H\r\nEND:VALARM\r\n",
		"X-OVERRIDE;X-KEEP=1:folded override line that is long enough to wrap onto the next line of the body\r\n continued exactly\r\n",
		"BEGIN:VJOURNAL\r\nUID:uid-1\r\nSUMMARY:Unmapped component\r\nX-JOURNAL-NOTE:exact\r\nEND:VJOURNAL\r\n",
	]) assert.ok(merged.includes(chunk), `unmapped bytes changed:\n${chunk}`);
	assert.ok(merged.includes("SUMMARY:New title\r\n"));
	assert.ok(merged.includes("SUMMARY:New override\r\n"));
	assert.ok(merged.includes("SEQUENCE:1\r\n"));
	assert.ok(merged.endsWith("END:VCALENDAR\r\n"));
	assert.equal(merged.replace(/\r\n/g, "").includes("\n"), false, "only CRLF line endings");
});

test("a purely LF body keeps LF on generated lines and every untouched byte", () => {
	const lines = [
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//LF//EN",
		"BEGIN:VEVENT", "UID:uid-lf", "DTSTAMP:20261001T000000Z",
		"DTSTART:20261102T090000Z", "DTEND:20261102T100000Z", "SUMMARY:Before",
		"X-UNMAPPED:kept with LF", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT5M", "DESCRIPTION:x", "END:VALARM", "END:VEVENT", "END:VCALENDAR", "",
	];
	const raw = lines.join("\n");
	const resource = { id: "evt_lf", name: "evt_lf.ics", uid: "uid-lf", master: row({ id: "evt_lf", title: "After", timeZone: null, davObjectId: "evt_lf" }), overrides: [] };
	const merged = mergeCalendarBody(raw, resource, "Europe/Berlin");
	assert.ok(merged);
	assert.equal(merged.replace(/\n/g, "").includes("\r"), false, "no CR was introduced");
	assert.ok(merged.includes("X-UNMAPPED:kept with LF\n"));
	assert.ok(merged.includes("SUMMARY:After\n"));
	assert.ok(merged.includes("BEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:-PT5M\nDESCRIPTION:x\nEND:VALARM\n"));
});
