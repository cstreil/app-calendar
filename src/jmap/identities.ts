import { and, eq } from "drizzle-orm";
import { domains, mailboxAliases, mailboxes, users } from "@mailflare/plugin-sdk/host/db/schema";
import type { JmapAreaContext, JmapMethodResult } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { calendarSchemaReady } from "@mailflare/plugin-sdk/host/lib/calendar/uid";

/** One own calendar address (draft-ietf-jmap-calendars-36 section 3). */
export type ParticipantIdentity = {
	id: string;
	calendarAddress: string;
	name: string;
	isDefault: boolean;
};

const IDENTITY_PROPERTIES: Record<string, true> = { id: true, calendarAddress: true, name: true, isDefault: true };
const IDENTITY_STATE_KEY = "calendars:participantIdentityState";

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Identities derived from the account e-mail, active mailbox addresses and enabled aliases. */
export async function listParticipantIdentities(ctx: JmapAreaContext): Promise<ParticipantIdentity[]> {
	const [user] = await ctx.db.select({ email: users.email, name: users.name }).from(users).where(eq(users.id, ctx.userId)).limit(1);
	const boxes = await ctx.db
		.select({ localPart: mailboxes.localPart, hostname: domains.hostname, displayName: mailboxes.displayName, primary: mailboxes.type })
		.from(mailboxes)
		.innerJoin(domains, eq(domains.id, mailboxes.domainId))
		.where(and(eq(mailboxes.userId, ctx.userId), eq(mailboxes.disabled, false)));
	const aliases = await ctx.db
		.select({ localPart: mailboxAliases.localPart, hostname: domains.hostname, label: mailboxAliases.label, mailboxName: mailboxes.displayName })
		.from(mailboxAliases)
		.innerJoin(mailboxes, eq(mailboxes.id, mailboxAliases.mailboxId))
		.innerJoin(domains, eq(domains.id, mailboxAliases.domainId))
		.where(and(eq(mailboxes.userId, ctx.userId), eq(mailboxes.disabled, false), eq(mailboxAliases.enabled, true)));
	const accountEmail = (user?.email ?? ctx.auth.email ?? "").trim().toLowerCase();
	const accountName = user?.name ?? ctx.auth.user?.name ?? "";
	const entries = new Map<string, { address: string; name: string; isDefault: boolean }>();
	if (accountEmail) entries.set(accountEmail, { address: accountEmail, name: accountName || accountEmail, isDefault: true });
	const primaryBox = boxes.find((box) => box.primary === "personal") ?? boxes[0];
	for (const box of boxes) {
		const address = `${box.localPart}@${box.hostname}`.toLowerCase();
		if (!address || entries.has(address)) continue;
		entries.set(address, { address, name: box.displayName || accountName || address, isDefault: false });
	}
	for (const alias of aliases) {
		const address = `${alias.localPart}@${alias.hostname}`.toLowerCase();
		if (!address || entries.has(address)) continue;
		entries.set(address, { address, name: alias.label || alias.mailboxName || accountName || address, isDefault: false });
	}
	if (![...entries.values()].some((entry) => entry.isDefault) && primaryBox) {
		const address = `${primaryBox.localPart}@${primaryBox.hostname}`.toLowerCase();
		const entry = entries.get(address);
		if (entry) entry.isDefault = true;
	}
	const sorted = [...entries.values()].sort((left, right) => (left.isDefault === right.isDefault ? left.address.localeCompare(right.address) : left.isDefault ? -1 : 1));
	const identities: ParticipantIdentity[] = [];
	for (const entry of sorted) {
		const calendarAddress = `mailto:${entry.address}`;
		const id = `pid_${(await sha256Hex(calendarAddress)).slice(0, 16)}`;
		identities.push({ id, calendarAddress, name: entry.name, isDefault: entry.isDefault });
	}
	return identities;
}

/** `pid:<sha256 of the sorted identities JSON>` (draft section 3.2). */
export async function participantIdentityState(ctx: JmapAreaContext): Promise<string> {
	const memo = ctx.memo;
	const run = async () => {
		const identities = await listParticipantIdentities(ctx);
		const sorted = [...identities].sort((left, right) => left.calendarAddress.localeCompare(right.calendarAddress));
		return `pid:${await sha256Hex(JSON.stringify(sorted))}`;
	};
	if (memo) {
		if (!memo[IDENTITY_STATE_KEY]) {
			const pending = run();
			memo[IDENTITY_STATE_KEY] = pending;
			pending.catch(() => {
				if (memo[IDENTITY_STATE_KEY] === pending) delete memo[IDENTITY_STATE_KEY];
			});
		}
		return memo[IDENTITY_STATE_KEY] as Promise<string>;
	}
	return run();
}

export async function participantIdentityGet(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (!(await calendarSchemaReady(ctx.db))) return { type: "accountNotSupportedByMethod" };
	const ids = args.ids;
	if (ids !== undefined && ids !== null && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))) {
		return { type: "invalidArguments", description: "ids must be an array of ids or null" };
	}
	const properties = args.properties;
	if (properties !== undefined && properties !== null) {
		if (!Array.isArray(properties) || properties.some((name) => typeof name !== "string")) return { type: "invalidArguments", description: "properties must be an array of property names or null" };
		for (const name of properties as string[]) {
			if (!IDENTITY_PROPERTIES[name]) return { type: "invalidArguments", description: `Unknown ParticipantIdentity property ${name}` };
		}
	}
	const [identities, state] = await Promise.all([listParticipantIdentities(ctx), participantIdentityState(ctx)]);
	const pick = (identity: ParticipantIdentity): Record<string, unknown> => {
		if (properties === undefined || properties === null) return { ...identity };
		const out: Record<string, unknown> = { id: identity.id };
		for (const name of properties as string[]) if (Object.hasOwn(identity, name)) out[name] = identity[name as keyof ParticipantIdentity];
		return out;
	};
	if (ids === undefined || ids === null) {
		return { accountId: ctx.accountId, state, list: identities.map(pick), notFound: [] };
	}
	const requested = [...new Set(ids as string[])];
	const byId = new Map(identities.map((identity) => [identity.id, identity]));
	const list: Record<string, unknown>[] = [];
	const notFound: string[] = [];
	for (const id of requested) {
		const identity = byId.get(id);
		if (identity) list.push(pick(identity));
		else notFound.push(id);
	}
	return { accountId: ctx.accountId, state, list, notFound };
}

export async function participantIdentityChanges(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (typeof args.sinceState !== "string") return { type: "invalidArguments", description: "sinceState must be a string" };
	if (args.maxChanges !== undefined && args.maxChanges !== null && (typeof args.maxChanges !== "number" || !Number.isInteger(args.maxChanges) || args.maxChanges < 1)) {
		return { type: "invalidArguments", description: "maxChanges must be a positive integer" };
	}
	const state = await participantIdentityState(ctx);
	// The identity set has no per-object change log: any move means the client refetches the setup (draft section 3.2).
	if (args.sinceState !== state) return { type: "cannotCalculateChanges" };
	return { accountId: ctx.accountId, oldState: args.sinceState, newState: state, hasMoreChanges: false, created: [], updated: [], destroyed: [] };
}

export async function participantIdentitySet(ctx: JmapAreaContext, args: Record<string, unknown>): Promise<JmapMethodResult> {
	if (!(await calendarSchemaReady(ctx.db))) return { type: "accountNotSupportedByMethod" };
	if (args.ifInState !== undefined && args.ifInState !== null && typeof args.ifInState !== "string") return { type: "invalidArguments", description: "ifInState must be a state string" };
	if (args.onSuccessSetIsDefault !== undefined && args.onSuccessSetIsDefault !== null && typeof args.onSuccessSetIsDefault !== "string") {
		return { type: "invalidArguments", description: "onSuccessSetIsDefault must be an id or null" };
	}
	for (const key of ["create", "update"] as const) {
		if (args[key] !== undefined && args[key] !== null && (typeof args[key] !== "object" || Array.isArray(args[key]))) {
			return { type: "invalidArguments", description: `${key} must be an object` };
		}
	}
	if (args.destroy !== undefined && args.destroy !== null && (!Array.isArray(args.destroy) || args.destroy.some((id) => typeof id !== "string"))) {
		return { type: "invalidArguments", description: "destroy must be an array of ids" };
	}
	const state = await participantIdentityState(ctx);
	if (typeof args.ifInState === "string" && args.ifInState !== state) {
		return { type: "stateMismatch", description: "Participant identities changed" };
	}
	const createMap = args.create && typeof args.create === "object" && !Array.isArray(args.create) ? args.create as Record<string, unknown> : {};
	const updateMap = args.update && typeof args.update === "object" && !Array.isArray(args.update) ? args.update as Record<string, unknown> : {};
	const destroyIds = [...new Set(Array.isArray(args.destroy) ? args.destroy as string[] : [])];
	const notCreated: Record<string, Record<string, unknown>> = {};
	const notUpdated: Record<string, Record<string, unknown>> = {};
	const notDestroyed: Record<string, Record<string, unknown>> = {};
	for (const creationId of Object.keys(createMap)) {
		notCreated[creationId] = { type: "forbidden", description: "Participant identities are managed out of band" };
	}
	for (const id of Object.keys(updateMap)) {
		notUpdated[id] = { type: "forbidden", description: "Participant identities are managed out of band" };
	}
	for (const id of destroyIds) {
		notDestroyed[id] = { type: "forbidden", description: "Participant identities are managed out of band" };
	}
	const response: Record<string, unknown> = { accountId: ctx.accountId, oldState: state, newState: state };
	if (Object.keys(notCreated).length) response.notCreated = notCreated;
	if (Object.keys(notUpdated).length) response.notUpdated = notUpdated;
	if (Object.keys(notDestroyed).length) response.notDestroyed = notDestroyed;
	return response;
}
