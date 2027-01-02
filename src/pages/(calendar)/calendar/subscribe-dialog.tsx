"use client";

import { useState } from "react";
import toast from "react-hot-toast";
import { Copy } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Alert, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input, Label, Select } from "@mailflare/plugin-sdk/host/design-system";
import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import type { CalendarListItem } from "./types";

export function CalendarSubscribeDialog({ open, onOpenChange, calendars = [] }: { open: boolean; onOpenChange: (open: boolean) => void; calendars?: readonly CalendarListItem[] }) {
	const { t } = useLanguage();
	const [url, setUrl] = useState("");
	const [calendarId, setCalendarId] = useState("");
	const [pending, setPending] = useState(false);

	async function createLink() {
		setPending(true);
		try {
			// A key that can only read the calendar: it cannot open mail, and Settings, API keys revokes it.
			const response = await authFetch("/api/api-keys", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: `Calendar subscription ${new Date().toISOString().slice(0, 10)}`, scopes: ["calendar:read"], mailboxIds: [] }),
			});
			const data = await response.json().catch(() => ({})) as { key?: string };
			if (!response.ok || !data.key) throw new Error(t("calendar.subscribe.failed"));
			const feed = new URL("/api/calendar/feed", window.location.origin);
			feed.searchParams.set("key", data.key);
			if (calendarId) feed.searchParams.set("calendar", calendarId);
			setUrl(feed.toString());
		} catch (error) {
			toast.error(error instanceof Error ? error.message : t("calendar.subscribe.failed"));
		} finally {
			setPending(false);
		}
	}

	async function copy() {
		try {
			await navigator.clipboard.writeText(url);
			toast.success(t("calendar.subscribe.copied"));
		} catch {
			toast.error(t("calendar.subscribe.copyFailed"));
		}
	}

	return (
		<Dialog open={open} onOpenChange={(next) => { if (!next) { setUrl(""); setCalendarId(""); } onOpenChange(next); }}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("calendar.subscribe.title")}</DialogTitle>
					<DialogDescription>{t("calendar.subscribe.description")}</DialogDescription>
				</DialogHeader>
				{url ? (
					<div className="space-y-4 text-sm text-fg-body">
						<div className="flex items-center gap-2">
							<Input readOnly value={url} aria-label={t("calendar.subscribe.link")} onFocus={(event) => event.currentTarget.select()} className="min-w-0 flex-1 text-xs" />
							<Button onClick={() => void copy()} variant="outline" className="shrink-0 px-3"><Copy className="h-4 w-4" />{t("calendar.subscribe.copy")}</Button>
						</div>
						<Alert tone="warning">{t("calendar.subscribe.once")}</Alert>
						{calendarId && <Alert tone="warning">{t("calendar.subscribe.calendarWarning")}</Alert>}
						<ul className="list-disc space-y-1 pl-5">
							<li>{t("calendar.subscribe.google")}</li>
							<li>{t("calendar.subscribe.outlook")}</li>
							<li>{t("calendar.subscribe.apple")}</li>
						</ul>
						<p className="text-fg-muted">{t("calendar.subscribe.revoke")}</p>
					</div>
				) : (
					<div className="space-y-4 text-sm text-fg-body">
						<p>{t("calendar.subscribe.explain")}</p>
						{calendars.length > 1 && (
							<div className="space-y-1.5">
								<Label htmlFor="subscribe-calendar">{t("calendar.subscribe.calendar")}</Label>
								<Select id="subscribe-calendar" value={calendarId} onChange={(event) => setCalendarId(event.target.value)} containerClassName="flex h-10 w-full" className="h-full w-full">
									<option value="">{t("calendar.subscribe.allCalendars")}</option>
									{calendars.map((calendar) => <option key={calendar.id} value={calendar.id}>{calendar.name}</option>)}
								</Select>
							</div>
						)}
						{calendarId && <Alert tone="warning">{t("calendar.subscribe.calendarWarning")}</Alert>}
						<Button disabled={pending} onClick={() => void createLink()}>{t("calendar.subscribe.create")}</Button>
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
