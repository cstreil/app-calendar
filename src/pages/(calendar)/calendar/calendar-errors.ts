import type { Translator } from "@mailflare/plugin-sdk/host/lib/i18n/utils";
import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";

export class CalendarApiError extends Error {
	readonly code?: string;
	readonly status?: number;

	constructor(message: string, code?: string, status?: number) {
		super(message);
		this.name = "CalendarApiError";
		this.code = code;
		this.status = status;
	}
}

const ERROR_KEYS: Record<string, TranslationKey> = {
	unavailable: "calendar.errors.unavailable",
	forbidden: "calendar.errors.forbidden",
	notFound: "calendar.errors.notFound",
	destinationNotFound: "calendar.errors.notFound",
	invalidInput: "calendar.errors.invalidInput",
	invalidName: "calendar.errors.invalidName",
	invalidSlug: "calendar.errors.invalidName",
	slugTaken: "calendar.errors.slugTaken",
	limitReached: "calendar.errors.limitReached",
	invalidColor: "calendar.errors.invalidColor",
	cannotDeleteBase: "calendar.errors.cannotDeleteBase",
	cannotDeleteDefault: "calendar.errors.cannotDeleteDefault",
	sameCalendar: "calendar.errors.sameCalendar",
};

/** The localized message for a calendar API error response, or the fallback for anything else. */
export function calendarErrorMessage(t: Translator, body: unknown, fallbackKey: TranslationKey): string {
	if (body && typeof body === "object" && "code" in body && typeof body.code === "string" && Object.hasOwn(ERROR_KEYS, body.code)) {
		return t(ERROR_KEYS[body.code]);
	}
	return t(fallbackKey);
}
