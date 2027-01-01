import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadApp } from "../../../tests/helpers/real-db.mjs";
import { memoryBucket } from "../../../tests/helpers/memory-bucket.mjs";

const root = join(import.meta.dirname, "../../..");
const { app, newDatabase } = await loadApp("calendar-invitation-answer", `
	export { handleJmapRequest } from "./extensions/plugin-app-email/src/jmap/handler.ts";
	export { handleDavRequest } from "./src/lib/dav/handler.ts";
	export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
	export { generateAppPassword } from "./src/lib/api-keys.ts";
	export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
	export { clearJmapAreaCache as clearAreaCache } from "./src/lib/jmap/area.ts";
	export { calendarRowsHash } from "./src/lib/calendar/uid.ts";
`, {
	mocks: {
		"@/lib/cloudflare": "export const getEnv = () => globalThis.__jmapEnv;",
		"@mailflare/plugin-sdk/host/lib/cloudflare": "export const getEnv = () => globalThis.__jmapEnv;",
		"@mailflare/plugin-sdk/host/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
		"@mailflare/plugin-sdk/host/lib/email/send": "export const sendEmail = async (...args) => { (globalThis.__jmapMails ??= []).push(args); return { id: 'sent' }; };",
		"@mailflare/plugin-sdk/host/lib/activity/record": "export const recordActivity = async () => {}; export const recordActivities = async () => {}; export const isActivityOn = async () => false; export const recordAccessDenied = async () => {}; export const markForwardDraft = async () => {}; export const recordForwardSent = async () => {}; export const recordEditSession = async () => {};",
		"@/lib/activity/outside": "export const recordOutsideInvitation = async () => {};",
		"@mailflare/plugin-sdk/host/lib/meetings/service": "export class MeetingError extends Error { constructor(message, code) { super(message); this.code = code; } } export const ensureMeetingLink = async () => { throw new Error('no meetings'); }; export const findMeetingByRequest = async () => null; export const holdMeetingInvites = async () => {}; export const cancelMeetingForEvent = async () => {};",
	},
});

const ORIGIN = "https://mail.example.test";
const CAL = "/dav/calendars/u1/default/";
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:calendars"];
const USER_SEED = `
	INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, time_zone, created_at) VALUES
		('u1', 'owner@example.test', 'h', 'Owner', 'user', 1, 'Europe/Berlin', 1),
		('u2', 'team-owner@example.test', 'h', 'Team Owner', 'user', 1, 'Europe/Berlin', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES ('d1', 'u1', 'example.test', 'z1', 'active', 'cloudflare', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, display_name, type, disabled, created_at) VALUES
		('mb1', 'u1', 'd1', 'owner', 'Owner Mail', 'personal', 0, 1),
		('mb-team', 'u2', 'd1', 'team', 'Team Mail', 'shared', 0, 1);
	INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('ma1', 'mb-team', 'u1', 'full_access', 1);
	INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, label, enabled, created_at) VALUES
		('al1', 'mb1', 'd1', 'events', 'Events alias', 1, 1);
	INSERT INTO send_as_addresses (id, user_id, address, method, status, created_at) VALUES
		('sa1', 'u1', 'sendas@example.test', 'smtp', 'verified', 1);
`;
const sqlFile = (path) => readFileSync(join(root, path), "utf8").split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
const appMigration = (name) => sqlFile(`extensions/plugin-app-calendar/migrations/sqlite/${name}.sql`);
function upgrade(sqlite) {
	for (const name of ["0001_jmap_calendar", "0002_calendar_changelog", "0003_calendar_occurrence_messages", "0004_calendar_itip_outbox"]) {
		for (const statement of appMigration(name)) sqlite.exec(statement);
	}
	for (const statement of sqlFile("extensions/plugin-app-email/migrations/sqlite/0001_send_as.sql")) sqlite.exec(statement);
}

const STARTS = Math.floor(Date.parse("2027-03-01T09:00:00Z") / 1000);
const ENDS = STARTS + 3600;
const NOW = STARTS - 86_400;
const ics = (...lines) => `${lines.join("\r\n")}\r\n`;
const mailCount = () => (globalThis.__jmapMails ?? []).length;
const outboxCount = (f, method) => method
	? f.sqlite.prepare("SELECT count(*) AS n FROM calendar_itip_outbox WHERE method = ?").get(method).n
	: f.sqlite.prepare("SELECT count(*) AS n FROM calendar_itip_outbox").get().n;

async function newKey(f, scopes) {
	app.clearApiKeyVerificationCache();
	const key = await app.generateAppPassword();
	f.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES (?, 'u1', 'test', ?, ?, ?, 'app', ?, 1)")
		.run(`k_${crypto.randomUUID()}`, key.prefix, key.hash, key.sha256, JSON.stringify(scopes));
	return key.fullKey;
}

async function fixture(t) {
	const created = await newDatabase(t, "");
	upgrade(created.sqlite);
	created.sqlite.exec(USER_SEED);
	created.sqlite.exec("UPDATE app_settings SET dav_enabled = 1 WHERE id = 'default'");
	created.env.BUCKET = memoryBucket();
	globalThis.__jmapEnv = created.env;
	globalThis.__mailflareNodeEnv = created.env;
	globalThis.__jmapMails = [];
	app.clearAreaCache();
	app.clearDavEnabledCache();
	const row = created.sqlite.prepare("SELECT * FROM users WHERE id = 'u1'").get();
	globalThis.__jmapUser = { ...row, calendarEnabled: row.calendar_enabled === 1, timeZone: row.time_zone };
	t.after(() => {
		delete globalThis.__jmapEnv;
		delete globalThis.__mailflareNodeEnv;
		delete globalThis.__jmapUser;
		delete globalThis.__jmapMails;
	});
	const jmapKey = await newKey(created, ["jmap"]);
	const davKey = await newKey(created, ["dav"]);
	return { ...created, jmapKey, davKey, davEnv: { ...created.env, MAILFLARE_RUNTIME: undefined } };
}

async function api(f, methodCalls) {
	const response = await app.handleJmapRequest(new Request(`${ORIGIN}/jmap/api`, {
		method: "POST",
		headers: { Authorization: `Bearer ${f.jmapKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({ using: USING, methodCalls }),
	}), f.env);
	const text = await response.text();
	assert.equal(response.status, 200, text);
	return JSON.parse(text);
}

async function call(f, name, args = {}) {
	const body = await api(f, [[name, { accountId: "u1", ...args }, "c1"]]);
	const [tag, payload] = body.methodResponses[0];
	return tag === "error" ? { error: payload } : payload;
}

async function readEvent(f, id) {
	const result = await call(f, "CalendarEvent/get", { ids: [id] });
	assert.equal(result.error, undefined, JSON.stringify(result));
	return result.list[0];
}

const participant = (email, participationStatus, isOwner = false) => ({
	"@type": "Participant",
	email,
	calendarAddress: `mailto:${email}`,
	role: isOwner ? "chair" : "required",
	isOwner,
	participationStatus,
	expectReply: !isOwner,
});

function seedInvitation(f, options) {
	const id = options.id;
	const organizer = options.organizer ?? "org@example.test";
	const own = options.own ?? "owner@example.test";
	const participants = options.participants === undefined
		? JSON.stringify({ p1: participant(own, options.ownStatus ?? "needs-action"), p2: participant(organizer, "accepted", true) })
		: options.participants;
	const attendees = options.attendees ?? JSON.stringify([own, organizer]);
	const uid = options.uid ?? `${id}@example.test`;
	f.sqlite.prepare(`INSERT INTO calendar_events (id, user_id, mailbox_id, title, starts_at, ends_at, time_zone, repeat, repeat_days, excluded_occurrences, attendees, response_status, invite_message_id, invite_sender, invite_sequence, event_sequence, attendee_responses, uid, organizer, privacy, event_status, participants, is_draft, use_default_alerts, created_at, updated_at)
		VALUES (?, 'u1', 'mb1', ?, ?, ?, 'Europe/Berlin', ?, '[]', '[]', ?, ?, ?, ?, ?, 0, ?, ?, ?, 'public', ?, ?, 0, 0, ?, ?)`)
		.run(
			id, options.title ?? "Team sync", options.startsAt ?? STARTS, options.endsAt ?? ENDS, options.repeat ?? "none",
			attendees, options.responseStatus ?? "needs-action", options.inviteMessageId === undefined ? `msg-${id}` : options.inviteMessageId,
			options.inviteSender === undefined ? organizer : options.inviteSender, options.inviteSequence ?? 2,
			options.attendeeResponses ?? null, uid, organizer, options.eventStatus ?? null, participants,
			options.createdAt ?? NOW, options.updatedAt ?? NOW,
		);
	return { id, uid };
}

const basicFor = (f) => `Basic ${Buffer.from(`owner@example.test:${f.davKey}`).toString("base64")}`;

test("a web-answered invitation reads its answer on the own participant over JMAP", async (t) => {
	const f = await fixture(t);
	for (const [status, ownStatus] of [["accepted", "needs-action"], ["tentative", "needs-action"], ["declined", "needs-action"], ["needs-action", "accepted"]]) {
		const id = `evt_answer_${status}`;
		seedInvitation(f, { id, responseStatus: status, ownStatus });
		const event = await readEvent(f, id);
		assert.equal(event.isOrigin, false, status);
		assert.equal(event.participants.p1.participationStatus, status, status);
	}
	// A row answered before the fix: status on the row, participant map still stale.
	const fixedId = "evt_answer_before_fix";
	seedInvitation(f, { id: fixedId, responseStatus: "accepted", ownStatus: "needs-action", attendeeResponses: null });
	assert.equal((await readEvent(f, fixedId)).participants.p1.participationStatus, "accepted");
	// An old invitation row without a participants map is repaired too.
	const legacyId = "evt_answer_legacy";
	seedInvitation(f, { id: legacyId, responseStatus: "accepted", participants: null, attendeeResponses: null });
	assert.equal((await readEvent(f, legacyId)).participants.p1.participationStatus, "accepted");
});

test("own addresses match case-insensitively including aliases, and own events stay unchanged", async (t) => {
	const f = await fixture(t);
	const aliasId = "evt_answer_alias";
	seedInvitation(f, { id: aliasId, own: "Events@Example.Test", responseStatus: "accepted", attendees: JSON.stringify(["Events@Example.Test", "org@example.test"]) });
	assert.equal((await readEvent(f, aliasId)).participants.p1.participationStatus, "accepted");

	const multiId = "evt_answer_multi_own";
	seedInvitation(f, {
		id: multiId,
		responseStatus: "accepted",
		attendees: JSON.stringify(["owner@example.test", "events@example.test", "org@example.test"]),
		participants: JSON.stringify({
			p1: participant("owner@example.test", "needs-action"),
			p2: participant("events@example.test", "needs-action"),
			p3: participant("org@example.test", "accepted", true),
		}),
	});
	const multi = await readEvent(f, multiId);
	assert.equal(multi.participants.p1.participationStatus, "accepted");
	assert.equal(multi.participants.p2.participationStatus, "accepted");
	assert.equal(multi.participants.p3.participationStatus, "accepted");

	const ownId = "evt_answer_origin";
	seedInvitation(f, {
		id: ownId,
		organizer: "owner@example.test",
		responseStatus: "accepted",
		inviteMessageId: null,
		inviteSender: null,
		attendees: JSON.stringify(["owner@example.test", "guest@example.test"]),
		participants: JSON.stringify({
			p1: participant("owner@example.test", "tentative", true),
			p2: participant("guest@example.test", "needs-action"),
		}),
	});
	const own = await readEvent(f, ownId);
	assert.equal(own.isOrigin, true);
	assert.equal(own.participants.p1.participationStatus, "tentative");
	assert.equal(own.participants.p2.participationStatus, "needs-action");
});

test("a web answer moves CalendarEvent state and JMAP edits send no false reply", async (t) => {
	const f = await fixture(t);
	const id = "evt_web_answered";
	seedInvitation(f, { id, responseStatus: "needs-action", ownStatus: "needs-action", inviteSequence: 2 });
	const state0 = (await call(f, "CalendarEvent/get", { ids: [] })).state;
	f.sqlite.prepare("UPDATE calendar_events SET response_status = 'accepted', updated_at = updated_at + 1 WHERE id = ?").run(id);
	const changes = await call(f, "CalendarEvent/changes", { sinceState: state0 });
	assert.ok(changes.updated.includes(id), JSON.stringify(changes));
	assert.notEqual(changes.newState, state0);
	assert.equal((await readEvent(f, id)).participants.p1.participationStatus, "accepted");

	const alertPatch = await call(f, "CalendarEvent/set", {
		sendSchedulingMessages: true,
		update: { [id]: { alerts: { a1: { "@type": "Alert", action: "display", trigger: { "@type": "OffsetTrigger", offset: "-PT5M", relativeTo: "start" } } } } },
	});
	assert.equal(typeof alertPatch.updated?.[id]?.updated, "string", JSON.stringify(alertPatch));
	assert.equal(outboxCount(f), 0);
	assert.equal(mailCount(), 0);
	assert.equal((await readEvent(f, id)).participants.p1.participationStatus, "accepted");
	assert.equal(f.sqlite.prepare("SELECT response_status FROM calendar_events WHERE id = ?").get(id).response_status, "accepted");

	const titlePatch = await call(f, "CalendarEvent/set", { sendSchedulingMessages: true, update: { [id]: { title: "Changed" } } });
	assert.equal(titlePatch.notUpdated?.[id]?.type, "forbidden", JSON.stringify(titlePatch));
	assert.equal(outboxCount(f), 0);
	assert.equal(mailCount(), 0);

	const reply = await call(f, "CalendarEvent/set", { sendSchedulingMessages: true, update: { [id]: { "participants/p1/participationStatus": "declined" } } });
	assert.equal(typeof reply.updated?.[id]?.updated, "string", JSON.stringify(reply));
	assert.equal(outboxCount(f), 1);
	assert.equal(outboxCount(f, "REPLY"), 1);
	assert.equal(mailCount(), 1);
	const outbox = f.sqlite.prepare("SELECT method, recipient, sequence, from_address, content_id FROM calendar_itip_outbox WHERE event_id = ?").get(id);
	assert.deepEqual([outbox.method, outbox.recipient, outbox.sequence, outbox.from_address], ["REPLY", "org@example.test", 2, "owner@example.test"]);
	assert.match(f.sqlite.prepare("SELECT ics_body FROM calendar_itip_outbox_content WHERE id = ?").get(outbox.content_id).ics_body, /PARTSTAT=DECLINED/);
	assert.equal((await readEvent(f, id)).participants.p1.participationStatus, "declined");
	assert.equal(f.sqlite.prepare("SELECT response_status FROM calendar_events WHERE id = ?").get(id).response_status, "declined");

	const repeat = await call(f, "CalendarEvent/set", { sendSchedulingMessages: true, update: { [id]: { "participants/p1/participationStatus": "declined" } } });
	assert.equal(repeat.updated?.[id], null, JSON.stringify(repeat));
	assert.equal(outboxCount(f), 1);
	assert.equal(mailCount(), 1);
});

test("a per-occurrence answer wins over the master invitation answer", async (t) => {
	const f = await fixture(t);
	const id = "evt_answer_series";
	seedInvitation(f, { id, responseStatus: "accepted", ownStatus: "needs-action", repeat: "daily" });
	f.sqlite.prepare("INSERT INTO calendar_occurrence_responses (id, event_id, occurrence_ms, guest, status, updated_at) VALUES ('ocr_answer_1', ?, ?, 'owner@example.test', 'declined', ?)")
		.run(id, STARTS * 1000, NOW);
	const event = await readEvent(f, id);
	assert.equal(event.participants.p1.participationStatus, "accepted");
	const override = event.recurrenceOverrides?.["2027-03-01T10:00:00"];
	assert.ok(override, JSON.stringify(event.recurrenceOverrides));
	assert.equal(override.participants.p1.participationStatus, "declined");
});

test("CalDAV shows the own PARTSTAT after a web answer with and without a stored body", async (t) => {
	const f = await fixture(t);
	const basic = basicFor(f);
	const organizerLine = "ATTENDEE;CN=Organizer;ROLE=CHAIR;PARTSTAT=ACCEPTED:mailto:org@example.test";
	const ownLine = "ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:owner@example.test";

	const storedName = "cal-answer-stored.ics";
	const storedBody = ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:cal-answer-stored@example.test", "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
		"DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", "SUMMARY:Stored invite",
		"ORGANIZER;CN=Organizer:mailto:org@example.test", organizerLine, ownLine, "X-CLIENT-KEEP:exact",
		"END:VEVENT", "END:VCALENDAR",
	);
	const put = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${storedName}`, {
		method: "PUT",
		headers: { Authorization: basic, "Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*" },
		body: storedBody,
	}), f.davEnv);
	assert.equal(put.status, 201, await put.text());
	const storedId = f.sqlite.prepare("SELECT id FROM dav_calendar_objects WHERE name = ?").get(storedName).id;
	const before = f.sqlite.prepare("SELECT body, rows_hash FROM dav_calendar_objects WHERE id = ?").get(storedId);
	f.sqlite.prepare("UPDATE calendar_events SET response_status = 'accepted', updated_at = updated_at + 1 WHERE id = ?").run(storedId);

	// Stale rows hash: the stored body is merged, keeping the organizer's CHAIR line and other bytes unchanged.
	const gotStored = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${storedName}`, { headers: { Authorization: basic } }), f.davEnv);
	assert.equal(gotStored.status, 200, await gotStored.clone().text());
	const merged = await gotStored.text();
	assert.ok(merged.includes(`${organizerLine}\r\n`), merged);
	assert.match(merged, /ATTENDEE;CN=Owner;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:owner@example\.test\r\n/);
	assert.ok(merged.includes("X-CLIENT-KEEP:exact\r\n"));
	assert.equal(f.sqlite.prepare("SELECT body FROM dav_calendar_objects WHERE id = ?").get(storedId).body, before.body, "reading does not rewrite the client body");
	assert.equal(f.sqlite.prepare("SELECT rows_hash FROM dav_calendar_objects WHERE id = ?").get(storedId).rows_hash, before.rows_hash);

	// Matching rows hash: the stored body is returned unmerged, but the own PARTSTAT still follows response_status.
	const row = f.sqlite.prepare("SELECT * FROM calendar_events WHERE id = ?").get(storedId);
	const hash = await app.calendarRowsHash({
		title: row.title, description: row.description, location: row.location, attendees: row.attendees, attendeeResponses: row.attendee_responses,
		repeat: row.repeat, rrule: row.rrule, repeatDays: row.repeat_days, repeatAnchorDay: row.repeat_anchor_day,
		repeatUntil: row.repeat_until == null ? null : new Date(row.repeat_until * 1000), excludedOccurrences: row.excluded_occurrences,
		timeZone: row.time_zone, startsAt: new Date(row.starts_at * 1000), endsAt: new Date(row.ends_at * 1000), allDay: Boolean(row.all_day),
		reminderMinutes: row.reminder_minutes, responseStatus: row.response_status,
		recurrenceId: row.recurrence_id == null ? null : new Date(row.recurrence_id * 1000),
	});
	f.sqlite.prepare("UPDATE dav_calendar_objects SET rows_hash = ? WHERE id = ?").run(hash, storedId);
	const gotUnmerged = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${storedName}`, { headers: { Authorization: basic } }), f.davEnv);
	assert.equal(gotUnmerged.status, 200, await gotUnmerged.clone().text());
	const unmerged = await gotUnmerged.text();
	assert.ok(unmerged.includes(`${organizerLine}\r\n`), unmerged);
	assert.match(unmerged, /ATTENDEE;CN=Owner;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:owner@example\.test\r\n/);
	assert.match(unmerged, /SEQUENCE:0\r\n/);
	assert.ok(unmerged.includes("X-CLIENT-KEEP:exact\r\n"));

	// Without a stored body, rows render as before and emit no ATTENDEE lines.
	f.sqlite.prepare("UPDATE dav_calendar_objects SET body = NULL, rows_hash = NULL WHERE id = ?").run(storedId);
	const gotRows = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${storedName}`, { headers: { Authorization: basic } }), f.davEnv);
	assert.equal(gotRows.status, 200, await gotRows.clone().text());
	assert.doesNotMatch(await gotRows.text(), /(?:^|\r\n)ATTENDEE/);

	const nativeId = "evt_cal_native";
	seedInvitation(f, {
		id: nativeId,
		uid: "cal-answer-native@example.test",
		responseStatus: "accepted",
		ownStatus: "needs-action",
		attendees: JSON.stringify(["owner@example.test", "org@example.test"]),
		inviteMessageId: "msg-cal-native",
		inviteSequence: 0,
	});
	const gotNative = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${nativeId}.ics`, { headers: { Authorization: basic } }), f.davEnv);
	assert.equal(gotNative.status, 200, await gotNative.clone().text());
	assert.doesNotMatch(await gotNative.text(), /(?:^|\r\n)ATTENDEE/);
});

test("a client's series accept and occurrence decline survive CalDAV GET and JMAP updates", async (t) => {
	const f = await fixture(t);
	const basic = basicFor(f);
	const name = "cal-occurrence-answer.ics";
	const masterOwn = "ATTENDEE;CN=Owner;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:owner@example.test";
	const declinedOwn = "ATTENDEE;CN=Owner;PARTSTAT=DECLINED;RSVP=TRUE:mailto:owner@example.test";
	const alarmOwn = "ATTENDEE:mailto:owner@example.test";
	const body = ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:cal-occurrence-answer@example.test", "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
		"DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", "RRULE:FREQ=DAILY;COUNT=2", "SUMMARY:Series invite",
		"ORGANIZER;CN=Organizer:mailto:org@example.test", masterOwn,
		"BEGIN:VALARM", "ACTION:EMAIL", "TRIGGER:-PT10M", alarmOwn, "SUMMARY:Alarm", "DESCRIPTION:Alarm", "END:VALARM",
		"END:VEVENT",
		"BEGIN:VEVENT", "UID:cal-occurrence-answer@example.test", "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
		"RECURRENCE-ID:20270302T090000Z", "DTSTART:20270302T090000Z", "DTEND:20270302T100000Z", "SUMMARY:Series invite",
		"ORGANIZER;CN=Organizer:mailto:org@example.test", declinedOwn,
		"END:VEVENT", "END:VCALENDAR",
	);
	const put = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, {
		method: "PUT",
		headers: { Authorization: basic, "Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*" },
		body,
	}), f.davEnv);
	assert.equal(put.status, 201, await put.text());
	const id = f.sqlite.prepare("SELECT id FROM dav_calendar_objects WHERE name = ?").get(name).id;
	const got = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, { headers: { Authorization: basic } }), f.davEnv);
	assert.equal(got.status, 200, await got.clone().text());
	assert.equal(await got.text(), body, "matching hash keeps the stored body, including VALARM, byte for byte");

	const event = await readEvent(f, id);
	assert.equal(event.isOrigin, false);
	const ownId = Object.entries(event.participants).find(([, participant]) => participant.email === "owner@example.test")?.[0];
	assert.ok(ownId, JSON.stringify(event.participants));
	assert.equal(event.participants[ownId].participationStatus, "accepted");
	const overrideKey = Object.keys(event.recurrenceOverrides ?? {}).find((key) => key.startsWith("2027-03-02"));
	assert.ok(overrideKey, JSON.stringify(event.recurrenceOverrides));
	assert.equal(event.recurrenceOverrides[overrideKey].participants[ownId].participationStatus, "declined");

	const titlePatch = await call(f, "CalendarEvent/set", { update: { [id]: { title: "Changed" } } });
	assert.equal(titlePatch.notUpdated?.[id]?.type, "forbidden", JSON.stringify(titlePatch));
	const afterTitle = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, { headers: { Authorization: basic } }), f.davEnv);
	assert.equal(afterTitle.status, 200);
	assert.equal(await afterTitle.text(), body, "a refused JMAP edit leaves the decline byte for byte");

	const alertPatch = await call(f, "CalendarEvent/set", {
		update: { [id]: { alerts: { a1: { "@type": "Alert", action: "display", trigger: { "@type": "OffsetTrigger", offset: "-PT5M", relativeTo: "start" } } } } },
	});
	assert.equal(typeof alertPatch.updated?.[id]?.updated, "string", JSON.stringify(alertPatch));
	const afterAlert = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, { headers: { Authorization: basic } }), f.davEnv);
	assert.equal(afterAlert.status, 200);
	const afterAlertText = await afterAlert.text();
	assert.ok(afterAlertText.includes(`${declinedOwn}\r\n`), afterAlertText);
	assert.ok(afterAlertText.includes(`${masterOwn}\r\n`), afterAlertText);
});

test("a send-as address answered on the web reads accepted over JMAP and CalDAV", async (t) => {
	const f = await fixture(t);
	const basic = basicFor(f);
	const id = "evt_sendas_invite";
	seedInvitation(f, {
		id, uid: "cal-sendas@example.test", own: "sendas@example.test", responseStatus: "accepted", ownStatus: "needs-action",
		attendees: JSON.stringify(["sendas@example.test", "org@example.test"]), inviteMessageId: "msg-sendas", inviteSequence: 0,
	});
	f.sqlite.prepare("UPDATE calendar_events SET dav_object_id = ? WHERE id = ?").run(id, id);
	const storedBody = ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:cal-sendas@example.test", "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
		"DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", "SUMMARY:Send-as invite",
		"ORGANIZER;CN=Organizer:mailto:org@example.test",
		"ATTENDEE;CN=Owner;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:sendas@example.test",
		"END:VEVENT", "END:VCALENDAR",
	);
	f.sqlite.prepare("INSERT INTO dav_calendar_objects (id, user_id, collection_id, name, uid, body, rows_hash, size, created_at, updated_at) VALUES (?, 'u1', 'cal:u1', ?, ?, ?, NULL, ?, ?, ?)")
		.run(id, `${id}.ics`, "cal-sendas@example.test", storedBody, storedBody.length, NOW, NOW);

	const event = await readEvent(f, id);
	assert.equal(event.isOrigin, false);
	assert.equal(event.participants.p1.participationStatus, "accepted");
	const got = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${id}.ics`, { headers: { Authorization: basic } }), f.davEnv);
	assert.equal(got.status, 200, await got.clone().text());
	assert.match(await got.text(), /ATTENDEE;CN=Owner;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:sendas@example\.test\r\n/);
});

test("a JMAP answer takes the own participant that changed, in either address order", async (t) => {
	const f = await fixture(t);
	for (const [first, second] of [["owner@example.test", "events@example.test"], ["events@example.test", "owner@example.test"]]) {
		const id = `evt_two_own_${first.split("@")[0]}`;
		seedInvitation(f, {
			id, responseStatus: "needs-action", inviteMessageId: `msg-${id}`, inviteSender: "org@example.test",
			attendees: JSON.stringify([first, second, "org@example.test"]),
			participants: JSON.stringify({
				p1: participant(first, "needs-action"),
				p2: participant(second, "needs-action"),
				p3: participant("org@example.test", "accepted", true),
			}),
		});
		const result = await call(f, "CalendarEvent/set", {
			sendSchedulingMessages: true,
			update: { [id]: { "participants/p1/participationStatus": "accepted" } },
		});
		assert.equal(typeof result.updated?.[id]?.updated, "string", JSON.stringify(result));
		assert.equal(f.sqlite.prepare("SELECT response_status FROM calendar_events WHERE id = ?").get(id).response_status, "accepted", first);
		const stored = JSON.parse(f.sqlite.prepare("SELECT participants FROM calendar_events WHERE id = ?").get(id).participants);
		assert.equal(stored.p1.participationStatus, "accepted", first);
		assert.equal(stored.p2.participationStatus, "needs-action", first);
		const event = await readEvent(f, id);
		assert.equal(event.participants.p1.participationStatus, "accepted", first);
		const outbox = f.sqlite.prepare("SELECT method, recipient, from_address, content_id FROM calendar_itip_outbox WHERE event_id = ?").all(id);
		assert.equal(outbox.length, 1, JSON.stringify(outbox));
		assert.deepEqual([outbox[0].method, outbox[0].recipient, outbox[0].from_address], ["REPLY", "org@example.test", first]);
		assert.match(f.sqlite.prepare("SELECT ics_body FROM calendar_itip_outbox_content WHERE id = ?").get(outbox[0].content_id).ics_body, /PARTSTAT=ACCEPTED/);
	}
});

test("a shared mailbox occurrence declined by the phone PUT stays declined", async (t) => {
	const f = await fixture(t);
	const basic = basicFor(f);
	const id = "evt_shared_invite";
	seedInvitation(f, {
		id, uid: "cal-shared@example.test", own: "team@example.test", responseStatus: "accepted", ownStatus: "needs-action",
		attendees: JSON.stringify(["team@example.test", "org@example.test"]), inviteMessageId: "msg-shared", inviteSequence: 2, repeat: "daily",
	});
	const masterOwn = "ATTENDEE;CN=Team;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:team@example.test";
	const declinedOwn = "ATTENDEE;CN=Team;PARTSTAT=DECLINED;RSVP=TRUE:mailto:team@example.test";
	const body = ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:cal-shared@example.test", "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
		"DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", "RRULE:FREQ=DAILY;COUNT=2", "SUMMARY:Shared invite",
		"ORGANIZER;CN=Organizer:mailto:org@example.test", masterOwn,
		"END:VEVENT",
		"BEGIN:VEVENT", "UID:cal-shared@example.test", "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
		"RECURRENCE-ID:20270302T090000Z", "DTSTART:20270302T090000Z", "DTEND:20270302T100000Z", "SUMMARY:Shared invite",
		"ORGANIZER;CN=Organizer:mailto:org@example.test", declinedOwn,
		"END:VEVENT", "END:VCALENDAR",
	);
	const put = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${id}.ics`, {
		method: "PUT",
		headers: { Authorization: basic, "Content-Type": "text/calendar; charset=utf-8" },
		body,
	}), f.davEnv);
	assert.ok([200, 201, 204].includes(put.status), `${put.status}: ${await put.text()}`);
	const override = f.sqlite.prepare("SELECT response_status FROM calendar_events WHERE dav_object_id = ? AND recurrence_id IS NOT NULL").get(id);
	assert.equal(override.response_status, "declined");
	assert.equal(f.sqlite.prepare("SELECT response_status FROM calendar_events WHERE id = ?").get(id).response_status, "accepted");
	const got = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${id}.ics`, { headers: { Authorization: basic } }), f.davEnv);
	assert.equal(got.status, 200, await got.clone().text());
	const gotBody = await got.text();
	assert.ok(gotBody.includes(`${declinedOwn}\r\n`), gotBody);
	assert.ok(gotBody.includes(`${masterOwn}\r\n`), gotBody);

	const declineId = "evt_shared_declined";
	seedInvitation(f, {
		id: declineId, uid: "cal-shared-declined@example.test", own: "team@example.test", responseStatus: "accepted", ownStatus: "needs-action",
		attendees: JSON.stringify(["team@example.test", "org@example.test"]), inviteMessageId: "msg-shared-declined", inviteSequence: 2,
	});
	const declineBody = ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", "UID:cal-shared-declined@example.test", "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
		"DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", "SUMMARY:Shared declined",
		"ORGANIZER;CN=Organizer:mailto:org@example.test", declinedOwn,
		"END:VEVENT", "END:VCALENDAR",
	);
	const declinePut = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${declineId}.ics`, {
		method: "PUT",
		headers: { Authorization: basic, "Content-Type": "text/calendar; charset=utf-8" },
		body: declineBody,
	}), f.davEnv);
	assert.ok([200, 201, 204].includes(declinePut.status), `${declinePut.status}: ${await declinePut.text()}`);
	assert.equal(f.sqlite.prepare("SELECT response_status FROM calendar_events WHERE id = ?").get(declineId).response_status, "declined");
});

test("a phone decline wins over an unchanged second own attendee line", async (t) => {
	const f = await fixture(t);
	const basic = basicFor(f);
	const line = (address, status) => `ATTENDEE;CN=Own;PARTSTAT=${status};RSVP=TRUE:mailto:${address}`;
	const cases = [
		{ invites: ["owner@example.test", "team@example.test"], declined: "owner@example.test" },
		{ invites: ["events@example.test", "owner@example.test"], declined: "events@example.test" },
	];
	let index = 0;
	for (const { invites, declined } of cases) {
		for (const order of [invites, [...invites].reverse()]) {
			index += 1;
			const id = `evt_put_decline_${index}`;
			const uid = `cal-put-decline-${index}@example.test`;
			seedInvitation(f, {
				id, uid, organizer: "org@example.test", inviteSender: "org@example.test", responseStatus: "accepted",
				inviteMessageId: `msg-put-decline-${index}`, attendees: JSON.stringify([...invites, "org@example.test"]),
				participants: JSON.stringify({
					p1: participant(invites[0], "accepted"),
					p2: participant(invites[1], "accepted"),
					p3: participant("org@example.test", "accepted", true),
				}),
			});
			const declinedLine = line(declined, "DECLINED");
			const body = ics(
				"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
				"BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
				"DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", "SUMMARY:Two own lines",
				"ORGANIZER;CN=Organizer:mailto:org@example.test",
				...order.map((address) => line(address, address === declined ? "DECLINED" : "ACCEPTED")),
				"END:VEVENT", "END:VCALENDAR",
			);
			const put = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${id}.ics`, {
				method: "PUT",
				headers: { Authorization: basic, "Content-Type": "text/calendar; charset=utf-8" },
				body,
			}), f.davEnv);
			assert.ok([200, 204].includes(put.status), `${put.status}: ${await put.text()}`);
			assert.equal(f.sqlite.prepare("SELECT response_status FROM calendar_events WHERE id = ?").get(id).response_status, "declined", `${order.join(",")}`);
			const stored = f.sqlite.prepare("SELECT body FROM dav_calendar_objects WHERE id = ?").get(id).body;
			assert.ok(stored.includes(`${declinedLine}\r\n`), stored);
			const event = await readEvent(f, id);
			const own = Object.values(event.participants).find((entry) => entry.email === declined);
			assert.equal(own?.participationStatus, "declined", `${order.join(",")}`);
			const got = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${id}.ics`, { headers: { Authorization: basic } }), f.davEnv);
			const afterGet = f.sqlite.prepare("SELECT body FROM dav_calendar_objects WHERE id = ?").get(id).body;
			assert.ok(afterGet.includes(`${declinedLine}\r\n`), `GET status ${got.status} kept ${declinedLine}`);
		}
	}
});

test("a phone accept wins when another own line still says needs action, also when the phone saves again", async (t) => {
	const f = await fixture(t);
	const basic = basicFor(f);
	const line = (address, status) => `ATTENDEE;CN=Own;PARTSTAT=${status};RSVP=TRUE:mailto:${address}`;
	const invites = ["owner@example.test", "team@example.test"];
	for (const [index, order] of [invites, [...invites].reverse()].entries()) {
		const id = `evt_put_accept_${index}`;
		const uid = `cal-put-accept-${index}@example.test`;
		seedInvitation(f, {
			id, uid, organizer: "org@example.test", inviteSender: "org@example.test", responseStatus: "needs-action", ownStatus: "needs-action",
			inviteMessageId: `msg-put-accept-${index}`, attendees: JSON.stringify([...invites, "org@example.test"]),
			participants: JSON.stringify({
				p1: participant(invites[0], "needs-action"),
				p2: participant(invites[1], "needs-action"),
				p3: participant("org@example.test", "accepted", true),
			}),
		});
		const body = ics(
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
			"BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
			"DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", "SUMMARY:One own line accepted",
			"ORGANIZER;CN=Organizer:mailto:org@example.test",
			...order.map((address) => line(address, address === "owner@example.test" ? "ACCEPTED" : "NEEDS-ACTION")),
			"END:VEVENT", "END:VCALENDAR",
		);
		for (const saved of [body, body.replace("SUMMARY:One own line accepted", "SUMMARY:Edited later")]) {
			const put = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${id}.ics`, {
				method: "PUT",
				headers: { Authorization: basic, "Content-Type": "text/calendar; charset=utf-8" },
				body: saved,
			}), f.davEnv);
			assert.ok([200, 204].includes(put.status), `${put.status}: ${await put.text()}`);
			assert.equal(f.sqlite.prepare("SELECT response_status FROM calendar_events WHERE id = ?").get(id).response_status, "accepted", order.join(","));
		}
		const got = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${id}.ics`, { headers: { Authorization: basic } }), f.davEnv);
		assert.equal(got.status, 200, order.join(","));
	}
});

test("an occurrence PUT compares with its previous occurrence answer, else the master", async (t) => {
	const f = await fixture(t);
	const basic = basicFor(f);
	const name = "cal-occurrence-put-answer.ics";
	const line = (address, status) => `ATTENDEE;CN=Own;PARTSTAT=${status};RSVP=TRUE:mailto:${address}`;
	const uid = "cal-occurrence-put-answer@example.test";
	const initial = ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
		"DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", "RRULE:FREQ=DAILY;COUNT=3", "SUMMARY:Series",
		"ORGANIZER;CN=Organizer:mailto:org@example.test", line("owner@example.test", "ACCEPTED"),
		"END:VEVENT",
		"BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
		"RECURRENCE-ID:20270302T090000Z", "DTSTART:20270302T090000Z", "DTEND:20270302T100000Z", "SUMMARY:Series",
		"ORGANIZER;CN=Organizer:mailto:org@example.test", line("owner@example.test", "DECLINED"),
		"END:VEVENT", "END:VCALENDAR",
	);
	const first = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, {
		method: "PUT",
		headers: { Authorization: basic, "Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*" },
		body: initial,
	}), f.davEnv);
	assert.equal(first.status, 201, await first.text());
	const id = f.sqlite.prepare("SELECT id FROM dav_calendar_objects WHERE name = ?").get(name).id;
	const second = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, {
		method: "PUT",
		headers: { Authorization: basic, "Content-Type": "text/calendar; charset=utf-8" },
		body: ics(
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
			"BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
			"DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", "RRULE:FREQ=DAILY;COUNT=3", "SUMMARY:Series",
			"ORGANIZER;CN=Organizer:mailto:org@example.test", line("owner@example.test", "ACCEPTED"),
			"END:VEVENT",
			"BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
			"RECURRENCE-ID:20270302T090000Z", "DTSTART:20270302T090000Z", "DTEND:20270302T100000Z", "SUMMARY:Series",
			"ORGANIZER;CN=Organizer:mailto:org@example.test", line("owner@example.test", "ACCEPTED"), line("team@example.test", "DECLINED"),
			"END:VEVENT",
			"BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
			"RECURRENCE-ID:20270303T090000Z", "DTSTART:20270303T090000Z", "DTEND:20270303T100000Z", "SUMMARY:Series",
			"ORGANIZER;CN=Organizer:mailto:org@example.test", line("owner@example.test", "DECLINED"), line("team@example.test", "ACCEPTED"),
			"END:VEVENT", "END:VCALENDAR",
		),
	}), f.davEnv);
	assert.ok([200, 204].includes(second.status), `${second.status}: ${await second.text()}`);
	const overrides = f.sqlite.prepare("SELECT response_status FROM calendar_events WHERE dav_object_id = ? AND recurrence_id IS NOT NULL ORDER BY recurrence_id").all(id);
	assert.deepEqual(overrides.map((row) => row.response_status), ["accepted", "declined"]);
	const got = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${name}`, { headers: { Authorization: basic } }), f.davEnv);
	assert.equal(got.status, 200, await got.clone().text());
	const text = await got.text();
	const blocks = text.split("BEGIN:VEVENT").filter((block) => block.includes("RECURRENCE-ID:"));
	const fallback = blocks.find((block) => block.includes("RECURRENCE-ID:20270303T090000Z"));
	assert.ok(fallback, text);
	assert.ok(fallback.includes(`${line("owner@example.test", "DECLINED")}\r\n`), fallback);
});

test("a phone decline is recorded when the organizer is a shared mailbox", async (t) => {
	const f = await fixture(t);
	const basic = basicFor(f);
	const id = "evt_shared_organizer";
	const uid = `cal-shared-organizer@example.test`;
	seedInvitation(f, {
		id, uid, organizer: "team@example.test", inviteSender: "team@example.test", own: "owner@example.test",
		responseStatus: "accepted", ownStatus: "accepted", attendees: JSON.stringify(["owner@example.test", "team@example.test"]),
		inviteMessageId: "msg-shared-organizer",
	});
	const body = ics(
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
		"BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270101T000000Z", "SEQUENCE:0",
		"DTSTART:20270301T090000Z", "DTEND:20270301T100000Z", "SUMMARY:Shared organizer",
		"ORGANIZER;CN=Team:mailto:team@example.test",
		"ATTENDEE;CN=Owner;PARTSTAT=DECLINED;RSVP=TRUE:mailto:owner@example.test",
		"END:VEVENT", "END:VCALENDAR",
	);
	const put = await app.handleDavRequest(new Request(`${ORIGIN}${CAL}${id}.ics`, {
		method: "PUT",
		headers: { Authorization: basic, "Content-Type": "text/calendar; charset=utf-8" },
		body,
	}), f.davEnv);
	assert.ok([200, 204].includes(put.status), `${put.status}: ${await put.text()}`);
	const row = f.sqlite.prepare("SELECT response_status, invite_sender FROM calendar_events WHERE id = ?").get(id);
	assert.equal(row.response_status, "declined");
	assert.equal(row.invite_sender, "team@example.test");
});
