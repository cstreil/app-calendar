export type InviteAnswer = "accepted" | "tentative" | "declined";

export type InviteOutcome =
  | { status: "confirmed" }
  | { status: "unconfirmed"; link: string }
  | { status: "undelivered" }
  | { status: "gone" };

export type StoredInviteResult = {
  messageId: string;
  answer: InviteAnswer;
  link: string | null;
  gone?: boolean;
  title?: string;
};

export type InviteResults = Record<string, StoredInviteResult>;

const ICLOUD_INVITATION_PREFIX = "https://www.icloud.com/calendar/event/#";

/** Only Apple's event-invitation web link is kept; any other URL is dropped. */
export function iCloudInvitationLink(value: unknown): string | null {
  return typeof value === "string" && value.startsWith(ICLOUD_INVITATION_PREFIX) ? value : null;
}

/** Maps the answer endpoint's reply to what the UI must tell the user. */
export function mapInviteServerAnswer(input: { icloudReply?: unknown; appleLink?: unknown }): InviteOutcome {
  if (input.icloudReply === "gone") return { status: "gone" };
  if (input.icloudReply === "unconfirmed") {
    const link = iCloudInvitationLink(input.appleLink);
    return link ? { status: "unconfirmed", link } : { status: "undelivered" };
  }
  if (input.icloudReply === "undelivered") return { status: "undelivered" };
  return { status: "confirmed" };
}

/** Only a confirmed answer shows a success toast; unconfirmed, undelivered and gone never do. */
export function inviteSuccessMessageKey(
  outcome: InviteOutcome,
  answer: InviteAnswer,
): "invite.declined" | "invite.added" | null {
  if (outcome.status !== "confirmed") return null;
  return answer === "declined" ? "invite.declined" : "invite.added";
}

/** Records an answer result under the message id it was given for, never under another invitation. */
export function applyInviteOutcome(
  results: InviteResults,
  input: { messageId: string; answer: InviteAnswer; title?: string; outcome: InviteOutcome },
): InviteResults {
  if (input.outcome.status === "confirmed") return clearInviteResult(results, input.messageId);
  const result: StoredInviteResult = {
    messageId: input.messageId,
    answer: input.answer,
    link: input.outcome.status === "unconfirmed" ? input.outcome.link : null,
    gone: input.outcome.status === "gone" ? true : undefined,
    title: input.title,
  };
  return { ...results, [input.messageId]: result };
}

export function clearInviteResult(results: InviteResults, messageId: string): InviteResults {
  if (!(messageId in results)) return results;
  const next = { ...results };
  delete next[messageId];
  return next;
}

export function resultForMessage(results: InviteResults, messageId: string | null | undefined): StoredInviteResult | null {
  return messageId && Object.hasOwn(results, messageId) ? results[messageId] : null;
}

/** Retrying a gone result removes the event from the calendar, as the existing dialog does. */
export function retryInviteAnswer(result: StoredInviteResult): InviteAnswer {
  return result.gone ? "declined" : result.answer;
}

export type InviteStatusView = {
  label: "invite.icloudEventGone" | "invite.icloudNotConfirmed" | "invite.icloudNotDelivered";
  appleLink: string | null;
  action: "removeFromCalendar" | "retry";
  buttonKey: "invite.removeFromCalendar" | "undo.retry";
  retryAnswer: InviteAnswer;
};

/** What the notice for one stored result offers: gone removes from the calendar with no retry or Apple link. */
export function inviteStatusView(result: StoredInviteResult): InviteStatusView {
  if (result.gone) {
    return {
      label: "invite.icloudEventGone",
      appleLink: null,
      action: "removeFromCalendar",
      buttonKey: "invite.removeFromCalendar",
      retryAnswer: "declined",
    };
  }
  if (result.link) {
    return {
      label: "invite.icloudNotConfirmed",
      appleLink: result.link,
      action: "retry",
      buttonKey: "undo.retry",
      retryAnswer: result.answer,
    };
  }
  return {
    label: "invite.icloudNotDelivered",
    appleLink: null,
    action: "retry",
    buttonKey: "undo.retry",
    retryAnswer: result.answer,
  };
}
