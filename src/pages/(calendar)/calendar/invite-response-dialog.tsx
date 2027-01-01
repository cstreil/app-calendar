"use client";

import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Button } from "@mailflare/plugin-sdk/host/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@mailflare/plugin-sdk/host/components/ui/dialog";
import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { formatEventRange } from "./utils";
import type { CalendarEvent } from "./types";

type Answer = "accepted" | "tentative" | "declined";

export function InviteResponseDialog({ event, onClose, onAnswered }: { event: CalendarEvent | null; onClose: () => void; onAnswered: () => void }) {
	const { t } = useLanguage();
	const [pending, setPending] = useState<Answer | null>(null);

	const [unconfirmed, setUnconfirmed] = useState<{ answer: Answer; link: string | null; gone?: boolean } | null>(null);

	useEffect(() => {
		setUnconfirmed(null);
	}, [event?.inviteMessageId]);

	async function respond(answer: Answer) {
		if (!event?.inviteMessageId) return;
		setPending(answer);
		setUnconfirmed(null);
		try {
			const response = await authFetch(`/api/messages/${event.inviteMessageId}/invite`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ response: answer }) });
			const data = await response.json().catch(() => ({})) as { error?: string; icloudReply?: string; appleLink?: string };
			if (!response.ok) throw new Error(data.error ?? t("invite.failed"));
			const goneReply = data.icloudReply === "gone";
			const unconfirmedReply = data.icloudReply === "unconfirmed";
			const link = unconfirmedReply && typeof data.appleLink === "string" && data.appleLink.startsWith("https://www.icloud.com/calendar/event/#")
				? data.appleLink
				: null;
			if (goneReply) {
				setUnconfirmed({ answer, link: null, gone: true });
				onAnswered();
				return;
			}
			if (unconfirmedReply) {
				setUnconfirmed({ answer, link });
				onAnswered();
				return;
			}
			toast.success(answer === "declined" ? t("invite.declined") : t("invite.added"));
			onAnswered();
			onClose();
		} catch (error) {
			toast.error(error instanceof Error ? error.message : t("invite.failed"));
		} finally {
			setPending(null);
		}
	}

	return (
		<Dialog open={event !== null} onOpenChange={(open) => { if (!open && pending === null) { setUnconfirmed(null); onClose(); } }}>
			<DialogContent className="max-h-[calc(100vh-4rem)] w-[min(480px,calc(100vw-32px))] overflow-y-auto">
				{event && (
					<>
						<DialogHeader>
							<DialogTitle className="break-words">{event.title}</DialogTitle>
							<DialogDescription>{t("invite.pending")}</DialogDescription>
						</DialogHeader>
						<div className="space-y-1 text-sm text-neutral-700">
							<p>{formatEventRange(event)}</p>
							{event.location && <p className="break-words text-neutral-600">{event.location}</p>}
							{event.description && <p className="whitespace-pre-wrap break-words text-neutral-600">{event.description}</p>}
						</div>
						{!unconfirmed?.gone && (
							<div className="flex flex-wrap items-center gap-2">
								<Button disabled={pending !== null} onClick={() => void respond("accepted")}>{t("invite.accept")}</Button>
								<Button disabled={pending !== null} onClick={() => void respond("tentative")} variant="outline">{t("invite.maybe")}</Button>
								<Button disabled={pending !== null} onClick={() => void respond("declined")} variant="outline">{t("invite.decline")}</Button>
								<a href={`/inbox/${event.inviteMessageId}`} className="text-sm font-medium text-blue-700 hover:underline">{t("invite.openMessage")}</a>
							</div>
						)}
						{unconfirmed && (
							<div role="status" className="rounded-lg border border-line bg-surface p-3 text-xs text-fg-secondary">
								<p>{unconfirmed.gone ? t("invite.icloudEventGone") : unconfirmed.link ? t("invite.icloudNotConfirmed") : t("invite.icloudNotDelivered")}</p>
								<div className="mt-2 flex flex-wrap items-center gap-2">
									{!unconfirmed.gone && unconfirmed.link && (
										<a href={unconfirmed.link} target="_blank" rel="noopener noreferrer" className="inline-flex items-center rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-white hover:opacity-90">
											{t("invite.openAppleInvitation")}
										</a>
									)}
									{unconfirmed.gone ? (
										<Button size="sm" variant="outline" disabled={pending !== null} onClick={() => void respond("declined")} className="rounded-full px-3 text-xs">
											{t("invite.removeFromCalendar")}
										</Button>
									) : (
										<Button size="sm" variant="outline" disabled={pending !== null} onClick={() => void respond(unconfirmed.answer)} className="rounded-full px-3 text-xs">
											{t("undo.retry")}
										</Button>
									)}
								</div>
							</div>
						)}
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
