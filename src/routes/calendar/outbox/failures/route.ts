import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { authorizeCalendarRequest } from "@mailflare/plugin-sdk/host/lib/calendar/api-auth";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { dismissFailedCancellations, listFailedCancellations, resendFailedCancellation } from "../../../../system/lib/calendar/outbox";

type FailureInput = { action?: "resend" | "dismiss"; id?: string; eventId?: string; confirmUnknown?: boolean };

async function getHandler(request: Request) {
	const env = getEnv();
	const { user, error } = await authorizeCalendarRequest(env, request, "calendar:read");
	if (error) return error;
	const failures = await listFailedCancellations(getDb(env), user.id);
	return NextResponse.json({ failures });
}

async function postHandler(request: Request) {
	const env = getEnv();
	const { user, key, error } = await authorizeCalendarRequest(env, request, "calendar:write");
	if (error) return error;
	const input = (await readJsonObject<FailureInput>(request)) ?? {};
	const db = getDb(env);
	if (input.action === "dismiss") {
		const dismissed = await dismissFailedCancellations(db, user.id, { id: input.id, eventId: input.eventId });
		return NextResponse.json({ ok: true, dismissed });
	}
	const rows = input.id
		? [{ id: input.id, status: "refused" }]
		: (await listFailedCancellations(db, user.id)).filter((row) => !input.eventId || row.eventId === input.eventId);
	if (!rows.length) return NextResponse.json({ error: "No failed cancellation was found" }, { status: 404 });
	if (!input.id && rows.some((row) => row.status === "unknown") && input.confirmUnknown !== true) {
		return NextResponse.json({ error: "Delivery could not be confirmed. Confirm sending the cancellation again.", code: "confirmUnknown" }, { status: 409 });
	}
	// For a single id the outbox row checks its own status (and asks for confirmation when unknown).
	const delivered: string[] = [];
	const failed: { recipient: string; error: string }[] = [];
	const unconfirmed: { recipient: string; reason: string }[] = [];
	for (const row of rows) {
		const result = await resendFailedCancellation(env, user.id, row.id, {
			confirmUnknown: input.confirmUnknown === true,
			allowedMailboxIds: key?.mailboxIds ?? null,
		});
		if (!result.ok) return NextResponse.json({ error: result.error, code: result.code }, { status: result.code === "confirmUnknown" ? 409 : 404 });
		delivered.push(...result.delivered);
		failed.push(...result.failed);
		if (result.unconfirmed) unconfirmed.push(...result.unconfirmed);
	}
	return NextResponse.json({
		ok: delivered.length > 0,
		delivered,
		...(failed.length ? { inviteErrors: [...new Set(failed.map((entry) => entry.recipient))] } : {}),
		...(unconfirmed.length ? { unconfirmed } : {}),
	});
}

export const GET = appGate("app-calendar", getHandler);
export const POST = appGate("app-calendar", postHandler);
