"use client";

import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@mailflare/plugin-sdk/host/design-system";
import { useInviteResponse, InviteResponseControls } from "./invite-response";
import { formatEventRange } from "./utils";
import type { CalendarEvent } from "./types";

export function InviteResponseDialog({ event, onClose, onAnswered }: { event: CalendarEvent | null; onClose: () => void; onAnswered: () => void }) {
	const { t } = useLanguage();
	const state = useInviteResponse(event, onAnswered, onClose);

	return (
		<Dialog open={event !== null} onOpenChange={(open) => { if (!open && state.pending === null) onClose(); }}>
			<DialogContent className="max-h-[calc(100vh-4rem)] w-[min(480px,calc(100vw-32px))] overflow-y-auto">
				{event && (
					<>
						<DialogHeader>
							<DialogTitle className="break-words">{event.title}</DialogTitle>
							<DialogDescription>{t("invite.pending")}</DialogDescription>
						</DialogHeader>
						<div className="space-y-1 text-sm text-fg-body">
							<p>{formatEventRange(event)}</p>
							{event.location && <p className="break-words text-fg-muted">{event.location}</p>}
							{event.description && <p className="whitespace-pre-wrap break-words text-fg-muted">{event.description}</p>}
						</div>
						<InviteResponseControls event={event} state={state} />
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
