import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-calendar-agenda-"));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
	entryPoints: {
		rows: join(root, "extensions/plugin-app-calendar/src/pages/(calendar)/calendar/agenda-rows.ts"),
		window: join(root, "extensions/plugin-app-calendar/src/pages/(calendar)/calendar/agenda-window.ts"),
		invite: join(root, "extensions/plugin-app-calendar/src/pages/(calendar)/calendar/invite-state.ts"),
		details: join(root, "extensions/plugin-app-calendar/src/pages/(calendar)/calendar/agenda-details-utils.ts"),
	},
	outdir: dir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	logLevel: "silent",
	alias: { "@": join(root, "src") },
	external: ["better-sqlite3", "pg", "postgres", "mysql2", "@neondatabase/serverless", "@planetscale/database", "@libsql/client", "@electric-sql/pglite", "bun:sqlite", "cloudflare:workers"],
});

// The browser keeps the chosen time zone in localStorage; node has no window, so give the shared helpers one.
globalThis.window = {
	localStorage: {
		getItem: (key) => (key === "mailflare-user-time-zone" ? JSON.stringify({ timeZone: "Europe/Berlin" }) : null),
	},
};
globalThis.document = { documentElement: { lang: "en-US" } };

const rowsModule = await import(pathToFileURL(join(dir, "rows.mjs")).href);
const {
	AGENDA_CHUNK_DAYS, agendaGapText, agendaWindowBounds, agendaWindowRange, anchorAt, buildAgendaRows,
	chunksNeeded, dateOfDayNumber, dayNumberOf, defaultSelectedRow, eventDaySpan, findAnchor, rowIndexForDay,
} = rowsModule;
const windowModule = await import(pathToFileURL(join(dir, "window.mjs")).href);
const {
	agendaFailedRequest, anchorRestoreScroll, applyAgendaChunk, agendaChunksContiguous, agendaLoadedRange,
	canLoadEdgeRange, clearFailedJump, clearFailedOnSuccess, clearFailedRequest, decidePendingOpen,
	jumpDayAfterFailure, pendingAfterJumpResult, pendingOpenFailed, pendingOpenReplaced,
	planAgendaNavigation, planAgendaReload, planAgendaRequestFailure, planAgendaVersionChange,
	planAgendaWindowSuccess, shrinkTailExtra,
} = windowModule;
const detailsModule = await import(pathToFileURL(join(dir, "details.mjs")).href);
const { guestRows, isReceivedInvite, ownInviteAnswer } = detailsModule;
const inviteModule = await import(pathToFileURL(join(dir, "invite.mjs")).href);
const {
	applyInviteOutcome, clearInviteResult, iCloudInvitationLink, inviteStatusView, inviteSuccessMessageKey,
	mapInviteServerAnswer, resultForMessage, retryInviteAnswer,
} = inviteModule;

const localDay = (y, m, d) => dayNumberOf(new Date(Date.UTC(y, m - 1, d, 12)));

function event(overrides) {
	return {
		id: "evt_1", title: "Event", description: "", startsAt: "", endsAt: "", location: "", attendees: "[]",
		color: "#2563eb", repeat: "none", repeatDays: "[]", repeatAnchorDay: null, repeatUntil: null,
		excludedOccurrences: "[]", allDay: false, ...overrides,
	};
}

function buildRows(overrides = {}) {
	const todayDay = localDay(2026, 11, 12);
	return buildAgendaRows({
		events: [], loadedStart: todayDay - 2, loadedEnd: todayDay + 3,
		windowStart: todayDay - 400, windowEnd: todayDay + 700,
		todayDay, nowMinute: 13 * 60 + 30, ...overrides,
	});
}

const rowsOn = (built, dayNumber) => built.rows.filter((row) => row.kind === "event" && row.day === dayNumber);

test("gap text names the month only outside today's month and the year only outside today's year", () => {
	const today = localDay(2026, 11, 12);
	assert.equal(agendaGapText(localDay(2026, 11, 16), localDay(2026, 11, 17), today), "Nothing on 16 Monday");
	assert.equal(agendaGapText(localDay(2026, 11, 16), localDay(2026, 11, 18), today), "Nothing on 16 Monday and 17 Tuesday");
	assert.equal(agendaGapText(localDay(2026, 11, 17), localDay(2026, 11, 23), today), "Nothing on 17 Tuesday to 22 Sunday");
	assert.equal(agendaGapText(localDay(2026, 12, 16), localDay(2026, 12, 18), today), "Nothing on Wed, Dec 16 and Thu, Dec 17");
	assert.equal(agendaGapText(localDay(2026, 11, 30), localDay(2026, 12, 3), today), "Nothing on Mon, Nov 30 to Wed, Dec 2");
	assert.equal(agendaGapText(localDay(2027, 1, 3), localDay(2027, 1, 8), today), "Nothing on Sun, Jan 3, 2027 to Thu, Jan 7, 2027");
	assert.equal(agendaGapText(localDay(2027, 1, 3), localDay(2027, 1, 4), today), "Nothing on Sunday, January 3, 2027");
});

test("today is always a day with its header, with No events when it is empty; gaps stop at today", () => {
	const todayDay = localDay(2026, 11, 12);
	const empty = buildRows({ events: [], loadedStart: todayDay - 3, loadedEnd: todayDay + 3, todayDay });
	assert.deepEqual(empty.rows.map((row) => row.kind), ["gap", "empty", "gap"]);
	const gapBefore = empty.rows[0];
	assert.equal(gapBefore.day, todayDay - 3);
	assert.equal(gapBefore.endDay, todayDay);
	const todayRow = empty.rows[1];
	assert.equal(todayRow.day, todayDay);
	assert.equal(todayRow.header, true);
	assert.equal(todayRow.separator, true);
	const gapAfter = empty.rows[2];
	assert.equal(gapAfter.day, todayDay + 1);
	assert.equal(gapAfter.endDay, todayDay + 3);

	const withEvents = buildRows({
		todayDay,
		events: [
			event({ id: "before", startsAt: new Date(Date.UTC(2026, 10, 11, 9)).toISOString(), endsAt: new Date(Date.UTC(2026, 10, 11, 10)).toISOString() }),
			event({ id: "after", startsAt: new Date(Date.UTC(2026, 10, 13, 9)).toISOString(), endsAt: new Date(Date.UTC(2026, 10, 13, 10)).toISOString() }),
		],
	});
	assert.equal(withEvents.rows.some((row) => row.kind === "empty" && row.day === todayDay), true);
	assert.equal(withEvents.rows.find((row) => row.kind === "event" && row.day === todayDay), undefined);
});

test("the now line sits among today's timed events and follows the minute", () => {
	const todayDay = localDay(2026, 11, 12);
	const events = [
		event({ id: "allday", title: "allday", allDay: true, startsAt: "2026-11-11T23:00:00.000Z", endsAt: "2026-11-12T23:00:00.000Z" }),
		event({ id: "early", startsAt: "2026-11-12T08:00:00.000Z", endsAt: "2026-11-12T09:00:00.000Z", title: "Early" }),
		event({ id: "noon", startsAt: "2026-11-12T11:00:00.000Z", endsAt: "2026-11-12T12:00:00.000Z", title: "Noon" }),
		event({ id: "late", startsAt: "2026-11-12T14:00:00.000Z", endsAt: "2026-11-12T15:00:00.000Z", title: "Late" }),
	];
	const kinds = (nowMinute) => buildRows({ todayDay, events, loadedStart: todayDay, loadedEnd: todayDay + 1, nowMinute })
		.rows.filter((row) => row.day === todayDay).map((row) => row.kind === "event" ? row.event.title : row.kind);
	assert.deepEqual(kinds(13 * 60), ["allday", "Early", "Noon", "now", "Late"]);
	assert.deepEqual(kinds(8 * 60), ["allday", "now", "Early", "Noon", "Late"]);
	assert.deepEqual(kinds(20 * 60), ["allday", "Early", "Noon", "Late", "now"]);
	assert.deepEqual(kinds(11 * 60 + 30), ["allday", "Early", "now", "Noon", "Late"]);
	// The now line is a row of its own with a stable id, so only its position changes with the clock.
	const built = buildRows({ todayDay, events, loadedStart: todayDay, loadedEnd: todayDay + 1, nowMinute: 13 * 60 });
	assert.equal(built.rows.find((row) => row.kind === "now").id, `n:${todayDay}`);
});

test("all-day, multi-day, midnight-ending and zero-length events cover the right days", () => {
	const todayDay = localDay(2026, 11, 12);
	// Berlin is UTC+1 in November.
	const events = [
		event({ id: "trip", title: "Trip", allDay: true, startsAt: "2026-11-09T23:00:00.000Z", endsAt: "2026-11-12T23:00:00.000Z" }),
		event({ id: "night", title: "Night", startsAt: "2026-11-12T21:00:00.000Z", endsAt: "2026-11-13T01:00:00.000Z" }),
		event({ id: "midnight", title: "Midnight", startsAt: "2026-11-12T21:00:00.000Z", endsAt: "2026-11-12T23:00:00.000Z" }),
		event({ id: "solo", title: "Solo", startsAt: "2026-11-12T10:00:00.000Z", endsAt: "2026-11-12T10:00:00.000Z" }),
	];
	const built = buildRows({ todayDay, events, loadedStart: localDay(2026, 11, 10), loadedEnd: localDay(2026, 11, 16) });
	const tripRows = built.rows.filter((row) => row.kind === "event" && row.event.id === "trip");
	assert.deepEqual(tripRows.map((row) => [row.day, row.dayOrdinal, row.spanDays]), [
		[localDay(2026, 11, 10), 1, 3],
		[localDay(2026, 11, 11), 2, 3],
		[localDay(2026, 11, 12), 3, 3],
	]);
	const nightRows = built.rows.filter((row) => row.kind === "event" && row.event.id === "night");
	assert.deepEqual(nightRows.map((row) => [row.day, row.dayOrdinal, row.spanDays]), [
		[localDay(2026, 11, 12), 1, 2],
		[localDay(2026, 11, 13), 2, 2],
	]);
	assert.deepEqual(rowsOn(built, localDay(2026, 11, 12)).filter((row) => row.event.id === "midnight").map((row) => row.spanDays), [1]);
	assert.deepEqual(rowsOn(built, localDay(2026, 11, 13)).filter((row) => row.event.id === "midnight"), []);
	assert.deepEqual(rowsOn(built, localDay(2026, 11, 12)).filter((row) => row.event.id === "solo").map((row) => row.spanDays), [1]);

	// An all-day end date is midnight after the last day: 5 to 7 January is three days, not four.
	const january = event({ id: "jan", allDay: true, startsAt: "2026-01-04T23:00:00.000Z", endsAt: "2026-01-07T23:00:00.000Z" });
	assert.deepEqual(eventDaySpan(january), {
		startDay: localDay(2026, 1, 5), endDayExclusive: localDay(2026, 1, 8), spanDays: 3,
	});
});

test("an overnight event's continuing day sorts first, before the now line", () => {
	const todayDay = localDay(2026, 11, 13);
	const night = event({
		id: "night", title: "Night", startsAt: "2026-11-12T21:00:00.000Z", endsAt: "2026-11-13T01:00:00.000Z",
	});
	const morning = event({
		id: "morning", title: "Morning", startsAt: "2026-11-13T08:00:00.000Z", endsAt: "2026-11-13T09:00:00.000Z",
	});
	const built = buildRows({
		todayDay, events: [night, morning],
		loadedStart: localDay(2026, 11, 12), loadedEnd: localDay(2026, 11, 14), nowMinute: 60,
	});
	const row13 = rowsOn(built, todayDay);
	assert.equal(row13[0].event.id, "night");
	const kinds = built.rows.filter((row) => row.day === todayDay).map((row) => row.kind === "event" ? row.event.id : row.kind);
	assert.deepEqual(kinds, ["night", "now", "morning"]);
});

test("the summer time change does not add or lose a day", () => {
	// Berlin switches to summer time on 29 March 2026: 28 March 00:00 is UTC+1, 31 March 00:00 is UTC+2.
	const allDay = event({ id: "dst", allDay: true, startsAt: "2026-03-27T23:00:00.000Z", endsAt: "2026-03-30T22:00:00.000Z" });
	assert.deepEqual(eventDaySpan(allDay), {
		startDay: localDay(2026, 3, 28), endDayExclusive: localDay(2026, 3, 31), spanDays: 3,
	});
	const timed = event({ id: "night", startsAt: "2026-03-28T23:30:00.000Z", endsAt: "2026-03-29T02:00:00.000Z" });
	assert.equal(eventDaySpan(timed).spanDays, 1);
	assert.equal(eventDaySpan(timed).startDay, localDay(2026, 3, 29));
	const built = buildRows({
		loadedStart: localDay(2026, 3, 28), loadedEnd: localDay(2026, 4, 2),
		todayDay: localDay(2026, 3, 29), events: [allDay, timed],
	});
	const dstRows = built.rows.filter((row) => row.kind === "event" && row.event.id === "dst");
	assert.deepEqual(dstRows.map((row) => row.day), [localDay(2026, 3, 28), localDay(2026, 3, 29), localDay(2026, 3, 30)]);
});

test("all-day dates keep their day count in the event's own time zone, not the viewer's", () => {
	// 5 January all day in New York is 05:00 to 05:00 UTC; in Berlin it is still one day, 5 January.
	const oneDay = event({
		id: "ny-one", allDay: true, timeZone: "America/New_York",
		startsAt: "2027-01-05T05:00:00.000Z", endsAt: "2027-01-06T05:00:00.000Z",
	});
	assert.deepEqual(eventDaySpan(oneDay), {
		startDay: localDay(2027, 1, 5), endDayExclusive: localDay(2027, 1, 6), spanDays: 1,
	});
	const threeDays = event({
		id: "ny-three", allDay: true, timeZone: "America/New_York",
		startsAt: "2027-01-05T05:00:00.000Z", endsAt: "2027-01-08T05:00:00.000Z",
	});
	assert.deepEqual(eventDaySpan(threeDays), {
		startDay: localDay(2027, 1, 5), endDayExclusive: localDay(2027, 1, 8), spanDays: 3,
	});
	const built = buildRows({
		events: [threeDays],
		loadedStart: localDay(2027, 1, 4), loadedEnd: localDay(2027, 1, 10), todayDay: localDay(2027, 1, 5),
	});
	assert.deepEqual(built.rows.filter((row) => row.kind === "event" && row.event.id === "ny-three").map((row) => row.day), [
		localDay(2027, 1, 5), localDay(2027, 1, 6), localDay(2027, 1, 7),
	]);
});

test("all-day events come first, then by start time, then by title", () => {
	const todayDay = localDay(2026, 11, 12);
	const events = [
		event({ id: "b", title: "Beta", startsAt: "2026-11-12T08:00:00.000Z", endsAt: "2026-11-12T09:00:00.000Z" }),
		event({ id: "a", title: "Alpha", startsAt: "2026-11-12T08:00:00.000Z", endsAt: "2026-11-12T09:00:00.000Z" }),
		event({ id: "early", title: "Early", startsAt: "2026-11-12T07:00:00.000Z", endsAt: "2026-11-12T08:00:00.000Z" }),
		event({ id: "z", title: "Zeta", allDay: true, startsAt: "2026-11-11T23:00:00.000Z", endsAt: "2026-11-12T23:00:00.000Z" }),
		event({ id: "all", title: "All", allDay: true, startsAt: "2026-11-11T23:00:00.000Z", endsAt: "2026-11-12T23:00:00.000Z" }),
	];
	const built = buildRows({ todayDay, events, loadedStart: todayDay, loadedEnd: todayDay + 1 });
	assert.deepEqual(commandTitles(built, todayDay), ["All", "Zeta", "Early", "Alpha", "Beta"]);
});

function commandTitles(built, dayNumber) {
	return built.rows.filter((row) => row.kind === "event" && row.day === dayNumber).map((row) => row.event.title);
}

test("chunksNeeded asks only for the missing 28-day step, near the loaded edges and inside the window", () => {
	const todayDay = localDay(2026, 11, 12);
	const events = [event({ id: "a", startsAt: "2026-11-12T08:00:00Z", endsAt: "2026-11-12T09:00:00Z" })];
	const windowStart = todayDay - 365;
	const windowEnd = todayDay + 730;
	const mid = buildRows({
		events: [
			event({ id: "left", startsAt: "2026-09-03T08:00:00Z", endsAt: "2026-09-03T09:00:00Z" }),
			event({ id: "right", startsAt: "2027-01-21T08:00:00Z", endsAt: "2027-01-21T09:00:00Z" }),
		],
		loadedStart: todayDay - 100, loadedEnd: todayDay + 100, windowStart, windowEnd, todayDay,
	});
	const middleGap = mid.rows.findIndex((row) => row.kind === "gap" && row.day > todayDay - 80 && row.endDay < todayDay + 80);
	const atToday = mid.prefix[middleGap] + 5;
	// In the middle of the loaded range: nothing to load.
	assert.deepEqual(chunksNeeded({ rows: mid.rows, prefix: mid.prefix, loadedStart: todayDay - 100, loadedEnd: todayDay + 100, windowStart, windowEnd, height: 10, contentY: atToday }), { earlier: null, later: null });
	// Near the top of the loaded range: the previous 28 days are missing, the later ones are not.
	const wide = { rows: mid.rows, prefix: mid.prefix, loadedStart: todayDay - 100, loadedEnd: todayDay + 100, windowStart, windowEnd, height: 1 };
	const nearTop = chunksNeeded({ ...wide, contentY: 0 });
	assert.deepEqual(nearTop.earlier, { start: todayDay - 128, end: todayDay - 100 });
	assert.equal(nearTop.later, null);
	// Near the bottom: the next 28 days are missing, the earlier ones are not.
	const lastGap = mid.rows.length - 1;
	const nearBottom = chunksNeeded({ ...wide, contentY: mid.prefix[lastGap] + 1 });
	assert.equal(nearBottom.earlier, null);
	assert.deepEqual(nearBottom.later, { start: todayDay + 100, end: todayDay + 128 });
	// At the window ends nothing more is asked for.
	const atStart = buildRows({ events, loadedStart: windowStart, loadedEnd: windowStart + 28, windowStart, windowEnd, todayDay });
	const startNeed = chunksNeeded({ rows: atStart.rows, prefix: atStart.prefix, loadedStart: windowStart, loadedEnd: windowStart + 28, windowStart, windowEnd, height: 600, contentY: 0 });
	assert.equal(startNeed.earlier, null);
	const atEnd = buildRows({ events, loadedStart: windowEnd - 28, loadedEnd: windowEnd, windowStart, windowEnd, todayDay });
	const endNeed = chunksNeeded({ rows: atEnd.rows, prefix: atEnd.prefix, loadedStart: windowEnd - 28, loadedEnd: windowEnd, windowStart, windowEnd, height: 600, contentY: atEnd.totalHeight - 600 });
	assert.equal(endNeed.later, null);
});

test("loading earlier days keeps the row in view at the same place", () => {
	const todayDay = localDay(2026, 11, 12);
	const events = [
		event({ id: "today", startsAt: "2026-11-12T08:00:00Z", endsAt: "2026-11-12T09:00:00Z" }),
		event({ id: "later", startsAt: "2026-11-14T08:00:00Z", endsAt: "2026-11-14T09:00:00Z" }),
	];
	const loadedStart = todayDay - 7;
	const loadedEnd = todayDay + 10;
	const before = buildRows({ events, loadedStart, loadedEnd, todayDay });
	const contentY = before.prefix[rowIndexForDay(before.rows, todayDay)] + 10;
	const anchor = anchorAt(before.rows, before.prefix, contentY);
	assert.equal(anchor.kind, "event");
	const oldIndex = findAnchor(before.rows, anchor);
	assert.equal(before.prefix[oldIndex] + anchor.offset, contentY);

	// An earlier 28 days arrive with events and gaps of their own.
	const earlierEvents = [
		...events,
		event({ id: "older", startsAt: "2026-11-03T08:00:00Z", endsAt: "2026-11-03T09:00:00Z" }),
	];
	const earlierStart = loadedStart - AGENDA_CHUNK_DAYS;
	const after = buildRows({ events: earlierEvents, loadedStart: earlierStart, loadedEnd, todayDay });
	const newIndex = findAnchor(after.rows, anchor);
	assert.ok(newIndex >= 0);
	assert.equal(after.rows[newIndex].id, before.rows[oldIndex].id);
	const newScrollTop = after.prefix[newIndex] + anchor.offset;
	const prepended = after.prefix[newIndex] - before.prefix[oldIndex];
	assert.ok(prepended > 0);
	assert.equal(newScrollTop - contentY, prepended);
	// The same row keeps its offset inside the row and its screen position once scrollTop moves with it.
	const screenBefore = before.prefix[oldIndex] + anchor.offset - contentY;
	const screenAfter = after.prefix[newIndex] + anchor.offset - newScrollTop;
	assert.equal(screenAfter, screenBefore);
	assert.equal(after.rows[newIndex].day, before.rows[oldIndex].day);
});

test("the synced window reaches 12 months back and 24 months ahead, and a far jump loads 56 days around its day", () => {
	const today = new Date("2026-11-12T12:00:00Z");
	const window = agendaWindowBounds(today);
	assert.equal(window.start, localDay(2025, 11, 1));
	assert.equal(window.end, localDay(2028, 12, 1));
	const initial = agendaWindowRange(localDay(2026, 11, 12), window.start, window.end);
	assert.deepEqual(initial, { start: localDay(2026, 10, 29), end: localDay(2026, 12, 24) });
	const far = agendaWindowRange(localDay(2027, 4, 12), window.start, window.end);
	assert.deepEqual(far, { start: localDay(2027, 3, 29), end: localDay(2027, 5, 24) });
	assert.equal(agendaWindowRange(window.start - 1, window.start, window.end), null);
	assert.equal(agendaWindowRange(window.end, window.start, window.end), null);
	// Near the edge the 56-day window clamps to the synced bounds.
	const nearStart = agendaWindowRange(window.start + 2, window.start, window.end);
	assert.equal(nearStart.start, window.start);
	assert.equal(nearStart.end, window.start + 56);
});

test("opening selects the running or next timed event of today, then today's all-day event, then the next day", () => {
	const todayDay = localDay(2026, 11, 12);
	const nowMs = Date.parse("2026-11-12T11:30:00Z"); // 12:30 in Berlin
	const events = [
		event({ id: "done", title: "Done", startsAt: "2026-11-12T08:00:00Z", endsAt: "2026-11-12T09:00:00Z" }),
		event({ id: "running", title: "Running", startsAt: "2026-11-12T11:00:00Z", endsAt: "2026-11-12T12:00:00Z" }),
		event({ id: "later", title: "Later", startsAt: "2026-11-12T14:00:00Z", endsAt: "2026-11-12T15:00:00Z" }),
	];
	const built = buildRows({ todayDay, events, loadedStart: todayDay - 1, loadedEnd: todayDay + 2, nowMinute: 12 * 60 + 30 });
	const chosen = defaultSelectedRow({ rows: built.rows, todayDay, nowMs, todayLoaded: true });
	assert.equal(chosen.event.title, "Running");

	const allDayOnly = buildRows({
		todayDay,
		events: [event({ id: "all", title: "All day", allDay: true, startsAt: "2026-11-11T23:00:00Z", endsAt: "2026-11-12T23:00:00Z" })],
		loadedStart: todayDay, loadedEnd: todayDay + 1,
	});
	assert.equal(defaultSelectedRow({ rows: allDayOnly.rows, todayDay, nowMs, todayLoaded: true }).event.title, "All day");

	const tomorrow = buildRows({
		todayDay,
		events: [event({ id: "tmr", title: "Tomorrow", startsAt: "2026-11-13T08:00:00Z", endsAt: "2026-11-13T09:00:00Z" })],
		loadedStart: todayDay, loadedEnd: todayDay + 2,
	});
	assert.equal(defaultSelectedRow({ rows: tomorrow.rows, todayDay, nowMs, todayLoaded: true }).event.title, "Tomorrow");
});

test("a replaced window never keeps old chunks; edge chunks only extend a contiguous range", () => {
	const first = { start: 0, end: 10 };
	const earlier = { start: -10, end: 0 };
	const later = { start: 10, end: 20 };
	const far = { start: 100, end: 156 };
	// Earlier and later chunks extend the window only at its edges.
	const withEarlier = applyAgendaChunk([first], earlier, "earlier");
	assert.deepEqual(withEarlier, [earlier, first]);
	const withLater = applyAgendaChunk([first], later, "later");
	assert.deepEqual(withLater, [first, later]);
	assert.equal(agendaChunksContiguous(withLater), true);
	// A chunk with a hole or an overlap is refused, so an unloaded day can never show as an empty gap.
	assert.equal(applyAgendaChunk([first], { start: 15, end: 25 }, "later"), null);
	assert.equal(applyAgendaChunk([first], { start: 5, end: 15 }, "later"), null);
	assert.equal(applyAgendaChunk([first], { start: 20, end: 30 }, "later"), null);
	assert.equal(applyAgendaChunk([first], { start: -15, end: -5 }, "earlier"), null);
	// A stale edge response after a jump is not adjacent to the new window and is dropped.
	assert.equal(applyAgendaChunk([far], later, "later"), null);
	// Initial, reload, jump and midnight replace the whole window.
	for (const mode of ["initial", "reload", "jump"]) {
		assert.deepEqual(applyAgendaChunk([earlier, first, far], far, mode), [far]);
	}
	assert.deepEqual(agendaLoadedRange(withEarlier), { start: -10, end: 10 });
	assert.deepEqual(agendaLoadedRange(withLater), { start: 0, end: 20 });
	assert.equal(agendaLoadedRange([{ start: 0, end: 10 }, { start: 20, end: 30 }]), null);
	// While a window is replaced, edge loads are refused even when adjacent.
	assert.equal(canLoadEdgeRange({ chunks: [first], range: later, replacing: true }), false);
	assert.equal(canLoadEdgeRange({ chunks: [first], range: later, replacing: false }), true);
	assert.equal(canLoadEdgeRange({ chunks: [first], range: earlier, replacing: false }), true);
	assert.equal(canLoadEdgeRange({ chunks: [first], range: { start: 2, end: 8 }, replacing: false }), false);
	assert.equal(canLoadEdgeRange({ chunks: [first], range: { start: 15, end: 25 }, replacing: false }), false);
});

test("navigation keeps a reload or edge load, aborts a pending far jump and restarts a dropped reload", () => {
	const loaded = { start: 100, end: 200 };
	const todayDay = 150;
	const todayRange = { start: 86, end: 242 };
	const base = { loaded, windowStart: 0, windowEnd: 300, version: 1, failed: [] };
	// Reload in flight + Today: the reload keeps running and nothing new is requested.
	const reloadRequest = [{ mode: "reload", version: 1 }];
	assert.deepEqual(planAgendaNavigation({ ...base, day: todayDay, requests: reloadRequest, reloadNeeded: true }), {
		kind: "scroll", jumpDay: todayDay, abortJump: false, startReload: false,
	});
	// The reload response is current, so it satisfies the flag.
	assert.deepEqual(planAgendaWindowSuccess({ mode: "reload", requestVersion: 1, currentVersion: 1, reloadNeeded: true, aborted: false }), {
		apply: true, reloadNeeded: false, clearAllFailed: true,
	});
	// Reload in flight + far jump: the jump aborts everything but keeps the reload owed.
	const far = planAgendaNavigation({ ...base, day: 260, requests: reloadRequest, reloadNeeded: true });
	assert.equal(far.kind, "jump");
	assert.equal(far.jumpDay, 260);
	assert.equal(far.abortAll, true);
	assert.deepEqual(far.range, agendaWindowRange(260, 0, 300));
	// While the jump is in flight the reload waits instead of running beside it.
	assert.deepEqual(planAgendaReload({ reloadNeeded: true, requests: [{ mode: "jump", version: 1 }], failed: [], loaded, todayDay, todayRange, version: 1 }), { kind: "none" });
	// A successful jump of the current version is a full-window load and satisfies the reload.
	assert.deepEqual(planAgendaWindowSuccess({ mode: "jump", requestVersion: 1, currentVersion: 1, reloadNeeded: true, aborted: false }), {
		apply: true, reloadNeeded: false, clearAllFailed: true,
	});
	// A stale response never applies or satisfies the reload.
	assert.deepEqual(planAgendaWindowSuccess({ mode: "jump", requestVersion: 1, currentVersion: 2, reloadNeeded: true, aborted: false }), {
		apply: false, reloadNeeded: true, clearAllFailed: false,
	});
	assert.deepEqual(planAgendaWindowSuccess({ mode: "reload", requestVersion: 1, currentVersion: 1, reloadNeeded: true, aborted: true }), {
		apply: false, reloadNeeded: true, clearAllFailed: false,
	});
	assert.deepEqual(planAgendaWindowSuccess({ mode: "earlier", requestVersion: 1, currentVersion: 1, reloadNeeded: true, aborted: false }), {
		apply: true, reloadNeeded: true, clearAllFailed: false,
	});
});

test("a cancelled far jump restarts the reload it replaced, and a failed reload keeps its banner", () => {
	const loaded = { start: 100, end: 200 };
	const todayDay = 150;
	const todayRange = { start: 86, end: 242 };
	// The far jump replaced a reload (reloadNeeded is set); only the jump is in flight now.
	const cancelled = planAgendaNavigation({
		day: todayDay, loaded, windowStart: 0, windowEnd: 300,
		requests: [{ mode: "jump", version: 1 }], reloadNeeded: true, failed: [], version: 1,
	});
	assert.deepEqual(cancelled, { kind: "scroll", jumpDay: todayDay, abortJump: true, startReload: true });
	// After cancelling the jump, the owed reload is requested again for the loaded range.
	assert.deepEqual(planAgendaReload({ reloadNeeded: true, requests: [], failed: [], loaded, todayDay, todayRange, version: 1 }), {
		kind: "window", range: loaded, mode: "reload",
	});
	// A failed jump also keeps the reload owed, and restarts a dropped reload once the jump is gone.
	assert.deepEqual(planAgendaRequestFailure({ mode: "jump", requestVersion: 1, currentVersion: 1, reloadNeeded: true, aborted: false }), {
		recordFailure: true, reloadNeeded: true,
	});
	const failedJump = { start: 246, end: 300, mode: "jump", targetDay: 260, version: 1 };
	assert.deepEqual(planAgendaReload({ reloadNeeded: true, requests: [], failed: [failedJump], loaded, todayDay, todayRange, version: 1 }), {
		kind: "window", range: loaded, mode: "reload",
	});
	// A failed reload keeps its banner and Retry: navigation neither aborts it nor auto-retries it.
	const failedReload = { start: loaded.start, end: loaded.end, mode: "reload", version: 1 };
	assert.deepEqual(planAgendaRequestFailure({ mode: "reload", requestVersion: 1, currentVersion: 1, reloadNeeded: false, aborted: false }), {
		recordFailure: true, reloadNeeded: true,
	});
	assert.deepEqual(planAgendaNavigation({
		day: todayDay, loaded, windowStart: 0, windowEnd: 300,
		requests: [], reloadNeeded: true, failed: [failedReload], version: 1,
	}), { kind: "scroll", jumpDay: todayDay, abortJump: false, startReload: false });
	assert.deepEqual(planAgendaReload({ reloadNeeded: true, requests: [], failed: [failedReload], loaded, todayDay, todayRange, version: 1 }), { kind: "none" });
	// A failed reload from an older version does not block the current version's reload.
	assert.deepEqual(planAgendaReload({
		reloadNeeded: true, requests: [], failed: [{ ...failedReload, version: 0 }], loaded, todayDay, todayRange, version: 1,
	}), { kind: "window", range: loaded, mode: "reload" });
	// A first load interrupted by a version change reloads its initial window through the same plan.
	assert.deepEqual(planAgendaReload({ reloadNeeded: true, requests: [], failed: [], loaded: null, todayDay, todayRange, version: 1 }), {
		kind: "window", range: todayRange, mode: "initial", targetDay: todayDay,
	});
});

test("retry after a failed first load keeps today as its scroll target", () => {
	const todayDay = 150;
	const initial = { start: 86, end: 242, mode: "initial", version: 1, targetDay: todayDay };
	const entry = agendaFailedRequest(initial);
	assert.deepEqual(entry, { start: 86, end: 242, mode: "initial", version: 1, targetDay: todayDay });
	assert.equal(entry.targetDay, todayDay);
	// No mode drops its target; reload simply has none, and a jump keeps its far target.
	assert.deepEqual(agendaFailedRequest({ start: 100, end: 200, mode: "reload", version: 1 }), {
		start: 100, end: 200, mode: "reload", version: 1,
	});
	assert.equal(agendaFailedRequest({ start: 246, end: 300, mode: "jump", version: 1, targetDay: 260 }).targetDay, 260);
	assert.equal(agendaFailedRequest({ start: 0, end: 10, mode: "earlier", version: 1, targetDay: 120 }).targetDay, 120);
	// Retrying the initial request with the kept target lands on today's day as a full-window load.
	assert.deepEqual(planAgendaWindowSuccess({ mode: entry.mode, requestVersion: 1, currentVersion: 1, reloadNeeded: true, aborted: false }), {
		apply: true, reloadNeeded: false, clearAllFailed: true,
	});
});

test("a version change during a far jump repeats that jump instead of reloading the old range", () => {
	const loaded = { start: 100, end: 200 };
	const todayRange = { start: 86, end: 242 };
	const range = { start: 246, end: 300 };
	const jumpRequest = [{ mode: "jump", version: 1, start: range.start, end: range.end, targetDay: 260 }];
	assert.deepEqual(planAgendaVersionChange({
		requests: jumpRequest, loaded, todayDay: 150, todayRange, version: 2,
	}), { kind: "jump", jumpDay: 260, range });
	// The repeated jump belongs to the new version; its success satisfies the reload flag.
	assert.deepEqual(planAgendaWindowSuccess({ mode: "jump", requestVersion: 2, currentVersion: 2, reloadNeeded: true, aborted: false }), {
		apply: true, reloadNeeded: false, clearAllFailed: true,
	});
	// Without a jump in flight the version change reloads the loaded range instead.
	assert.deepEqual(planAgendaVersionChange({
		requests: [{ mode: "reload", version: 1, start: 100, end: 200 }], loaded, todayDay: 150, todayRange, version: 2,
	}), { kind: "window", range: loaded, mode: "reload" });
	// During the first load with no rows yet it starts the initial window for today.
	assert.deepEqual(planAgendaVersionChange({
		requests: [{ mode: "initial", version: 1, start: 86, end: 242 }], loaded: null, todayDay: 150, todayRange, version: 2,
	}), { kind: "window", range: todayRange, mode: "initial", targetDay: 150 });
});

test("a full-window success clears all old failures, and starting a jump clears its matching failure", () => {
	const jumpA = { start: 246, end: 300, mode: "jump", targetDay: 260, version: 1 };
	const jumpB = { start: 320, end: 376, mode: "jump", targetDay: 340, version: 1 };
	const edge = { start: 0, end: 10, mode: "later", version: 1 };
	const failed = [jumpA, jumpB, edge];
	// Starting a new jump to A drops only A's old failure, so a link to that day is not marked failed at once.
	assert.deepEqual(clearFailedJump(failed, 260), [jumpB, edge]);
	assert.equal(clearFailedJump(failed, 999), failed);
	// A successful full-window jump to B clears both old jump failures and every other failure.
	assert.deepEqual(clearFailedOnSuccess(failed, { start: jumpB.start, end: jumpB.end, fullWindow: true }), []);
	// An edge success clears only its own range.
	assert.deepEqual(clearFailedOnSuccess(failed, { start: edge.start, end: edge.end, fullWindow: false }), [jumpA, jumpB]);
});

test("anchor restore uses the padded scroll height and then shrinks the padding", () => {
	// With 200px jump padding (total 1000, viewport 800), an anchor at 950 can restore to 400 instead of clamping to 200.
	assert.deepEqual(anchorRestoreScroll({ prefixY: 950, anchorOffset: 0, totalHeight: 1000, tailExtra: 200, viewportHeight: 800 }), {
		y: 400, extra: 200,
	});
	// Lower down, the padding shrinks only to what keeps the restored position valid.
	assert.deepEqual(anchorRestoreScroll({ prefixY: 250, anchorOffset: 0, totalHeight: 1000, tailExtra: 200, viewportHeight: 800 }), {
		y: 250, extra: 50,
	});
	assert.deepEqual(anchorRestoreScroll({ prefixY: 50, anchorOffset: 10, totalHeight: 1000, tailExtra: 200, viewportHeight: 800 }), {
		y: 60, extra: 0,
	});
	assert.deepEqual(anchorRestoreScroll({ prefixY: 250, anchorOffset: 10, totalHeight: 1000, tailExtra: 0, viewportHeight: 800 }), {
		y: 200, extra: 0,
	});
});

test("a date outside the synced window during the first load is ignored and does not stop that load", () => {
	const initial = [{ mode: "initial", version: 1 }];
	for (const day of [-1, 300]) {
		assert.deepEqual(planAgendaNavigation({
			day, loaded: null, windowStart: 0, windowEnd: 300,
			requests: initial, reloadNeeded: false, failed: [], version: 1,
		}), { kind: "ignore" });
	}
	// The first load is still in flight and lands normally.
	assert.deepEqual(planAgendaWindowSuccess({ mode: "initial", requestVersion: 1, currentVersion: 1, reloadNeeded: false, aborted: false }), {
		apply: true, reloadNeeded: false, clearAllFailed: true,
	});
	// A failed first load is recorded with Retry instead of silently spinning.
	assert.deepEqual(planAgendaRequestFailure({ mode: "initial", requestVersion: 1, currentVersion: 1, reloadNeeded: false, aborted: false }), {
		recordFailure: true, reloadNeeded: false,
	});
});

test("a pending linked event clears when its jump fails, is replaced or has no valid range", () => {
	const pending = { eventId: "evt_a", targetDay: 150, jump: "pending" };
	const otherRows = [{ event: { id: "evt_other" } }];
	const targetRows = [{ event: { id: "evt_a" } }];
	const occurrenceRows = [{ event: { id: "evt_a@123" } }];
	const window = { windowStart: 0, windowEnd: 300 };
	assert.deepEqual(decidePendingOpen({ pending, rows: otherRows, ...window }), { kind: "wait" });
	// Failed and replaced jumps clear even when the row exists, so the normal reconcile runs again.
	const failed = pendingOpenFailed(pending);
	assert.equal(failed.jump, "failed");
	assert.deepEqual(decidePendingOpen({ pending: failed, rows: otherRows, ...window }), { kind: "clear" });
	assert.deepEqual(decidePendingOpen({ pending: failed, rows: targetRows, ...window }), { kind: "clear" });
	assert.deepEqual(decidePendingOpen({ pending: pendingOpenReplaced(pending), rows: targetRows, ...window }), { kind: "clear" });
	// A jump without a valid range clears when there is nothing loaded; an existing row still opens.
	const invalid = pendingAfterJumpResult(pending, "outside");
	assert.equal(invalid.jump, "invalid");
	assert.deepEqual(decidePendingOpen({ pending: invalid, rows: otherRows, ...window }), { kind: "clear" });
	assert.deepEqual(decidePendingOpen({ pending: invalid, rows: targetRows, ...window }), { kind: "open", row: targetRows[0] });
	// A target day outside the window cannot stay pending, even if its jump was never marked invalid.
	assert.deepEqual(decidePendingOpen({ pending, rows: otherRows, windowStart: 0, windowEnd: 100 }), { kind: "clear" });
	// A landed jump with no row clears; a loaded row or series occurrence opens.
	assert.deepEqual(decidePendingOpen({ pending: pendingAfterJumpResult(pending, "loaded"), rows: otherRows, ...window }), { kind: "clear" });
	assert.deepEqual(decidePendingOpen({ pending, rows: targetRows, ...window }), { kind: "open", row: targetRows[0] });
	assert.deepEqual(decidePendingOpen({ pending, rows: occurrenceRows, ...window }), { kind: "open", row: occurrenceRows[0] });
	assert.equal(pendingAfterJumpResult(pending, "requested"), pending);
	assert.equal(pendingAfterJumpResult(null, "loaded"), null);
	// Once cleared, the pending id is gone and cannot block the rest of the reconcile.
	assert.deepEqual(decidePendingOpen({ pending: null, rows: otherRows, ...window }), { kind: "idle" });
});

test("bottom padding shrinks only as far as the current scrollTop allows", () => {
	// Total 1000, viewport 800, padding 200: at scrollTop 300 only 100 padding is needed.
	assert.equal(shrinkTailExtra(200, 300, 800, 1000), 100);
	// Scrolling down asks for more than the current padding; it stays as it is.
	assert.equal(shrinkTailExtra(200, 600, 800, 1000), 200);
	// Near the top no padding is needed at all.
	assert.equal(shrinkTailExtra(200, 100, 800, 1000), 0);
	assert.equal(shrinkTailExtra(0, 100, 800, 1000), 0);
	// Fractional scroll positions round up so the browser never clamps.
	assert.equal(shrinkTailExtra(100, 250.2, 800, 1000), 51);
});

test("server invite answers map to confirmed, unconfirmed, undelivered and gone", () => {
	const link = "https://www.icloud.com/calendar/event/#abc";
	assert.equal(iCloudInvitationLink(link), link);
	assert.equal(iCloudInvitationLink("https://example.org/calendar/event/#abc"), null);
	assert.equal(iCloudInvitationLink("javascript:alert(1)"), null);
	assert.equal(iCloudInvitationLink(123), null);
	assert.deepEqual(mapInviteServerAnswer({}), { status: "confirmed" });
	assert.deepEqual(mapInviteServerAnswer({ icloudReply: "confirmed" }), { status: "confirmed" });
	assert.deepEqual(mapInviteServerAnswer({ icloudReply: "unconfirmed", appleLink: link }), { status: "unconfirmed", link });
	// Unconfirmed without a valid link is undelivered; any other link is dropped.
	assert.deepEqual(mapInviteServerAnswer({ icloudReply: "unconfirmed" }), { status: "undelivered" });
	assert.deepEqual(mapInviteServerAnswer({ icloudReply: "unconfirmed", appleLink: null }), { status: "undelivered" });
	assert.deepEqual(mapInviteServerAnswer({ icloudReply: "unconfirmed", appleLink: "https://evil.example/#abc" }), { status: "undelivered" });
	assert.deepEqual(mapInviteServerAnswer({ icloudReply: "unconfirmed", appleLink: "javascript:alert(1)" }), { status: "undelivered" });
	assert.deepEqual(mapInviteServerAnswer({ icloudReply: "undelivered" }), { status: "undelivered" });
	assert.deepEqual(mapInviteServerAnswer({ icloudReply: "gone", appleLink: link }), { status: "gone" });
	// Only confirmed answers get a success toast.
	const outcomes = [
		{ status: "unconfirmed", link },
		{ status: "undelivered" },
		{ status: "gone" },
	];
	for (const answer of ["accepted", "tentative", "declined"]) {
		for (const outcome of outcomes) assert.equal(inviteSuccessMessageKey(outcome, answer), null);
	}
	assert.equal(inviteSuccessMessageKey({ status: "confirmed" }, "accepted"), "invite.added");
	assert.equal(inviteSuccessMessageKey({ status: "confirmed" }, "tentative"), "invite.added");
	assert.equal(inviteSuccessMessageKey({ status: "confirmed" }, "declined"), "invite.declined");
});

test("gone invitations offer Remove from calendar and neither retry nor an Apple link", () => {
	const stored = applyInviteOutcome({}, {
		messageId: "msg_gone", answer: "tentative", title: "Gone",
		outcome: mapInviteServerAnswer({ icloudReply: "gone", appleLink: "https://www.icloud.com/calendar/event/#abc" }),
	});
	assert.deepEqual(stored.msg_gone, { messageId: "msg_gone", answer: "tentative", title: "Gone", link: null, gone: true });
	const goneView = inviteStatusView(stored.msg_gone);
	assert.deepEqual(goneView, {
		label: "invite.icloudEventGone", appleLink: null, action: "removeFromCalendar",
		buttonKey: "invite.removeFromCalendar", retryAnswer: "declined",
	});
	assert.notEqual(goneView.buttonKey, "undo.retry");
	assert.notEqual(goneView.action, "retry");
	assert.equal(inviteStatusView(stored.msg_gone).appleLink, null);
	// Unconfirmed with a valid link shows the Apple link and Retry; undelivered explains and retries.
	const unconfirmed = applyInviteOutcome({}, {
		messageId: "msg_unconf", answer: "accepted",
		outcome: mapInviteServerAnswer({ icloudReply: "unconfirmed", appleLink: "https://www.icloud.com/calendar/event/#abc" }),
	}).msg_unconf;
	assert.deepEqual(inviteStatusView(unconfirmed), {
		label: "invite.icloudNotConfirmed", appleLink: "https://www.icloud.com/calendar/event/#abc", action: "retry",
		buttonKey: "undo.retry", retryAnswer: "accepted",
	});
	const undelivered = applyInviteOutcome({}, {
		messageId: "msg_undelivered", answer: "tentative",
		outcome: mapInviteServerAnswer({ icloudReply: "unconfirmed", appleLink: "https://example.org/#bad" }),
	}).msg_undelivered;
	assert.deepEqual(undelivered, { messageId: "msg_undelivered", answer: "tentative", title: undefined, link: null, gone: undefined });
	assert.deepEqual(inviteStatusView(undelivered), {
		label: "invite.icloudNotDelivered", appleLink: null, action: "retry", buttonKey: "undo.retry", retryAnswer: "tentative",
	});
});

test("a failed request clears on success, and a failed jump clears only its own target day", () => {
	const failed = [
		{ start: 0, end: 10, mode: "earlier" },
		{ start: 100, end: 156, mode: "jump", targetDay: 120 },
	];
	assert.deepEqual(clearFailedRequest(failed, 0, 10), [failed[1]]);
	assert.equal(clearFailedRequest(failed, 50, 60), failed);
	// The header keeps the day the user was on when the jump failed, not the target.
	assert.equal(jumpDayAfterFailure(120, 120), null);
	assert.equal(jumpDayAfterFailure(119, 120), 119);
	assert.equal(jumpDayAfterFailure(120, undefined), 120);
	assert.equal(jumpDayAfterFailure(null, 120), null);
});

test("invitation results stay bound to their message id and dismiss or confirm by that id", () => {
	const unconfirmed = applyInviteOutcome({}, {
		messageId: "msg_a", answer: "tentative", title: "A",
		outcome: { status: "unconfirmed", link: "https://www.icloud.com/calendar/event/#a" },
	});
	assert.deepEqual(unconfirmed.msg_a, {
		messageId: "msg_a", answer: "tentative", title: "A",
		link: "https://www.icloud.com/calendar/event/#a", gone: undefined,
	});
	// Another invitation never sees that result.
	assert.equal(resultForMessage(unconfirmed, "msg_a")?.messageId, "msg_a");
	assert.equal(resultForMessage(unconfirmed, "msg_b"), null);
	assert.equal(resultForMessage(unconfirmed, null), null);
	assert.equal(resultForMessage(unconfirmed, "toString"), null);
	// A second result stays separate; confirming one clears only that one.
	const both = applyInviteOutcome(unconfirmed, { messageId: "msg_b", answer: "accepted", outcome: { status: "gone" } });
	assert.equal(both.msg_b.gone, true);
	assert.equal(both.msg_b.link, null);
	assert.equal(resultForMessage(both, "msg_a")?.answer, "tentative");
	assert.equal(clearInviteResult(both, "msg_b").msg_a.answer, "tentative");
	assert.equal(resultForMessage(clearInviteResult(both, "msg_b"), "msg_b"), null);
	assert.deepEqual(applyInviteOutcome(both, { messageId: "msg_a", answer: "accepted", outcome: { status: "confirmed" } }), { msg_b: both.msg_b });
	assert.deepEqual(applyInviteOutcome(both, { messageId: "msg_missing", answer: "accepted", outcome: { status: "confirmed" } }), both);
	// Retrying repeats the answer, or removes a gone invitation from the calendar.
	assert.equal(retryInviteAnswer(unconfirmed.msg_a), "tentative");
	assert.equal(retryInviteAnswer(both.msg_b), "declined");
	assert.equal(clearInviteResult(unconfirmed, "msg_missing"), unconfirmed);
});

test("organized events keep No answer yet for guests without a reply and leave the organizer out", () => {
	const organized = event({
		id: "evt_org", title: "Organized", organizer: "mara@example.com",
		attendees: JSON.stringify(["mara@example.com", "anna@example.org", "ben@example.org", "clara@example.org"]),
		attendeeResponses: JSON.stringify({ "anna@example.org": "accepted", "ben@example.org": "tentative" }),
	});
	const rows = guestRows(organized, JSON.parse(organized.attendees), {}, ["mara@example.com"]);
	assert.equal(isReceivedInvite(organized, ["mara@example.com"]), false);
	assert.deepEqual(rows, [
		{ email: "anna@example.org", answer: "accepted", isOwn: false, delivery: null },
		{ email: "ben@example.org", answer: "tentative", isOwn: false, delivery: null },
		{ email: "clara@example.org", answer: "none", isOwn: false, delivery: null },
	]);
	assert.equal(ownInviteAnswer(organized, ["mara@example.com"], rows), null);
});

test("a received invitation shows the user's own responseStatus on their address and excludes the organizer", () => {
	const received = event({
		id: "evt_inv", title: "Received", inviteMessageId: "msg_1", organizer: "sara.nabil@example.org",
		responseStatus: "accepted", attendeeResponses: null,
		attendees: JSON.stringify(["sara.nabil@example.org", "mara@example.com"]),
		participants: JSON.stringify({
			p1: { email: "sara.nabil@example.org", calendarAddress: "mailto:sara.nabil@example.org", participationStatus: "accepted" },
			p2: { email: "mara@example.com", calendarAddress: "mailto:mara@example.com", participationStatus: "needs-action" },
		}),
	});
	assert.equal(isReceivedInvite(received, ["mara@example.com"]), true);
	const rows = guestRows(received, JSON.parse(received.attendees), {}, ["MARA@example.com"]);
	assert.deepEqual(rows, [
		{ email: "mara@example.com", answer: "accepted", isOwn: true, delivery: null },
	]);
	assert.equal(rows.some((row) => row.email === "sara.nabil@example.org"), false);
	assert.equal(ownInviteAnswer(received, ["mara@example.com"], rows), null);
	// Without the user's address on the client, the own answer is available as a separate line.
	const anonymousRows = guestRows(received, JSON.parse(received.attendees), {}, []);
	assert.equal(anonymousRows.some((row) => row.isOwn), false);
	assert.equal(ownInviteAnswer(received, [], anonymousRows), "accepted");
});

test("an imported event with someone else as organizer asks for no own answer", () => {
  const imported = event({
    id: "evt_imported", title: "Imported", organizer: "organizer@example.org",
    inviteMessageId: null, responseStatus: null,
    attendees: JSON.stringify(["organizer@example.org", "mara@example.com"]),
  });
  assert.equal(isReceivedInvite(imported, ["mara@example.com"]), true);
  assert.equal(ownInviteAnswer(imported, ["mara@example.com"], []), null);
  assert.equal(ownInviteAnswer(imported, [], []), null);
});

test("received invitations show known participant answers and no status text for unknown guests", () => {
	const received = event({
		id: "evt_inv2", title: "Received answers", inviteMessageId: "msg_2", organizer: "sara.nabil@example.org",
		responseStatus: "tentative", attendeeResponses: null,
		attendees: JSON.stringify([
			"sara.nabil@example.org", "mara@example.com", "anna@example.org", "ben@example.org",
			"clara@example.org", "dora@example.org", "erin@example.org",
		]),
		participants: JSON.stringify({
			p1: { email: "sara.nabil@example.org", participationStatus: "accepted" },
			p2: { calendarAddress: "mailto:mara@example.com", participationStatus: "accepted" },
			p3: { calendarAddress: "mailto:anna@example.org", participationStatus: "accepted" },
			p4: { email: "ben@example.org", participationStatus: "declined" },
			p5: { email: "clara@example.org", participationStatus: "tentative" },
			p6: { email: "dora@example.org", participationStatus: "needs-action" },
		}),
	});
	const rows = guestRows(received, JSON.parse(received.attendees), {}, ["mara@example.com"]);
	assert.deepEqual(rows, [
		{ email: "mara@example.com", answer: "tentative", isOwn: true, delivery: null },
		{ email: "anna@example.org", answer: "accepted", isOwn: false, delivery: null },
		{ email: "ben@example.org", answer: "declined", isOwn: false, delivery: null },
		{ email: "clara@example.org", answer: "tentative", isOwn: false, delivery: null },
		{ email: "dora@example.org", answer: null, isOwn: false, delivery: null },
		{ email: "erin@example.org", answer: null, isOwn: false, delivery: null },
	]);
});

test("received invitations match the user's alias address and never guess the own row by position", () => {
	const attendees = ["sara.nabil@example.org", "anna@example.org", "mara+events@example.com", "ben@example.org"];
	const received = event({
		id: "evt_alias", title: "Alias", inviteMessageId: "msg_alias", organizer: "sara.nabil@example.org",
		responseStatus: "accepted", attendeeResponses: null, attendees: JSON.stringify(attendees),
		participants: JSON.stringify({
			p1: { email: "sara.nabil@example.org", participationStatus: "accepted" },
			p2: { email: "anna@example.org", participationStatus: "declined" },
			p3: { email: "mara+events@example.com", participationStatus: "needs-action" },
		}),
	});
	const rows = guestRows(received, attendees, {}, ["mara@example.com", "MARA+EVENTS@example.com"]);
	assert.deepEqual(rows, [
		{ email: "anna@example.org", answer: "declined", isOwn: false, delivery: null },
		{ email: "mara+events@example.com", answer: "accepted", isOwn: true, delivery: null },
		{ email: "ben@example.org", answer: null, isOwn: false, delivery: null },
	]);
	assert.equal(ownInviteAnswer(received, ["mara@example.com", "MARA+EVENTS@example.com"], rows), null);
	// The primary address alone does not match the alias row; the fallback line still shows the answer.
	const withoutAlias = guestRows(received, attendees, {}, ["mara@example.com"]);
	assert.equal(withoutAlias.some((row) => row.isOwn), false);
	assert.equal(ownInviteAnswer(received, ["mara@example.com"], withoutAlias), "accepted");
});

test("dateOfDayNumber returns a local noon of the same civil day", () => {
	const todayDay = localDay(2026, 11, 12);
	const date = dateOfDayNumber(todayDay);
	assert.equal(dayNumberOf(date), todayDay);
	assert.equal(new Date(date).getUTCHours(), 11);
});
