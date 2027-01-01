"use client";

import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Button } from "@mailflare/plugin-sdk/host/design-system";
import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import type { Translator } from "@mailflare/plugin-sdk/host/lib/i18n/utils";
import type { CalendarEvent } from "./types";
import {
  inviteStatusView, inviteSuccessMessageKey, mapInviteServerAnswer,
  type InviteAnswer, type InviteOutcome, type StoredInviteResult,
} from "./invite-state";

export type { InviteAnswer, InviteOutcome, StoredInviteResult } from "./invite-state";

export type InviteResponseState = {
  t: Translator;
  pending: InviteAnswer | null;
  unconfirmed: StoredInviteResult | null;
  respond: (answer: InviteAnswer) => Promise<void>;
};

/** Sends one answer to the message the question came from and classifies the iCloud result. */
export async function submitInviteAnswer(messageId: string, answer: InviteAnswer, t: Translator): Promise<InviteOutcome> {
  const response = await authFetch(`/api/messages/${messageId}/invite`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ response: answer }),
  });
  const data = await response.json().catch(() => ({})) as { error?: string; icloudReply?: unknown; appleLink?: unknown };
  if (!response.ok) throw new Error(data.error ?? t("invite.failed"));
  return mapInviteServerAnswer(data);
}

/** One shared logic for the invitation dialog: answers, iCloud results and the mail link. */
export function useInviteResponse(event: CalendarEvent | null, onAnswered: () => void, onClose?: () => void): InviteResponseState {
  const { t } = useLanguage();
  const [pending, setPending] = useState<InviteAnswer | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<StoredInviteResult | null>(null);
  const [shownMessageId, setShownMessageId] = useState<string | null>(event?.inviteMessageId ?? null);
  const messageId = event?.inviteMessageId ?? null;
  if (messageId !== shownMessageId) {
    setShownMessageId(messageId);
    setUnconfirmed(null);
    setPending(null);
  }
  const messageIdRef = useRef<string | null>(messageId);
  useEffect(() => {
    messageIdRef.current = messageId;
  }, [messageId]);

  async function respond(answer: InviteAnswer) {
    const targetId = event?.inviteMessageId;
    if (!targetId) return;
    setPending(answer);
    setUnconfirmed(null);
    try {
      const outcome = await submitInviteAnswer(targetId, answer, t);
      if (messageIdRef.current !== targetId) return;
      if (outcome.status !== "confirmed") {
        setUnconfirmed({
          messageId: targetId,
          answer,
          link: outcome.status === "unconfirmed" ? outcome.link : null,
          gone: outcome.status === "gone" ? true : undefined,
        });
        onAnswered();
        return;
      }
      const successKey = inviteSuccessMessageKey(outcome, answer);
      if (successKey) toast.success(t(successKey));
      onAnswered();
      onClose?.();
    } catch (error) {
      if (messageIdRef.current !== targetId) return;
      toast.error(error instanceof Error ? error.message : t("invite.failed"));
    } finally {
      if (messageIdRef.current === targetId) setPending(null);
    }
  }

  return { t, pending, unconfirmed, respond };
}

/** Accept, Maybe, Decline and the mail link, shared by dialog and agenda details. */
export function InviteResponseButtons({
  messageId, pending, t, onRespond,
}: {
  messageId: string | null | undefined;
  pending: boolean;
  t: Translator;
  onRespond: (answer: InviteAnswer) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button disabled={pending} onClick={() => onRespond("accepted")}>{t("invite.accept")}</Button>
      <Button disabled={pending} onClick={() => onRespond("tentative")} variant="outline">{t("invite.maybe")}</Button>
      <Button disabled={pending} onClick={() => onRespond("declined")} variant="outline">{t("invite.decline")}</Button>
      {messageId && <a href={`/inbox/${messageId}`} className="text-sm font-medium text-accent-strong hover:underline">{t("invite.openMessage")}</a>}
    </div>
  );
}

/** The iCloud result of one invitation answer; bound to its own message id by the caller. */
export function InviteResponseStatus({
  result, pending, t, onRetry, onDismiss,
}: {
  result: StoredInviteResult;
  pending: boolean;
  t: Translator;
  onRetry: () => void;
  onDismiss?: () => void;
}) {
  const view = inviteStatusView(result);
  return (
    <div role="status" className="rounded-lg border border-line bg-surface p-3 text-xs text-fg-secondary">
      <p>{t(view.label)}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {view.appleLink && (
          <a href={view.appleLink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-on-fill hover:opacity-90">
            {t("invite.openAppleInvitation")}
          </a>
        )}
        <Button size="sm" variant="outline" disabled={pending} onClick={onRetry} className="rounded-full px-3 text-xs">
          {t(view.buttonKey)}
        </Button>
        {onDismiss && (
          <Button size="sm" variant="ghost" disabled={pending} onClick={onDismiss} className="rounded-full px-3 text-xs">
            {t("navigation.close")}
          </Button>
        )}
      </div>
    </div>
  );
}

/** The dialog's controls: local result state from `useInviteResponse`, hidden while gone. */
export function InviteResponseControls({ event, state }: { event: CalendarEvent; state: InviteResponseState }) {
  const result = state.unconfirmed?.messageId === event.inviteMessageId ? state.unconfirmed : null;
  return (
    <>
      {!result?.gone && (
        <InviteResponseButtons
          messageId={event.inviteMessageId}
          pending={state.pending !== null}
          t={state.t}
          onRespond={(answer) => void state.respond(answer)}
        />
      )}
      {result && (
        <InviteResponseStatus
          result={result}
          pending={state.pending !== null}
          t={state.t}
          onRetry={() => void state.respond(inviteStatusView(result).retryAnswer)}
        />
      )}
    </>
  );
}
