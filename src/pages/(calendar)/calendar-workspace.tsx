"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";
import type { Translator } from "@mailflare/plugin-sdk/host/lib/i18n/utils";
import type { CalendarListItem } from "./calendar/types";
import { CalendarApiError, calendarErrorMessage } from "./calendar/calendar-errors";
import { CalendarDialog } from "./calendar/calendar-dialog";
import { CalendarDeleteDialog, type CalendarDeleteChoice, type CalendarDeleteProgress } from "./calendar/calendar-delete-dialog";

export type CalendarEditInput = { name: string; color: string; inAvailability: boolean };
export type CalendarUpdateInput = Partial<CalendarEditInput> & { isVisible?: boolean };

type CalendarWorkspaceValue = {
	calendars: CalendarListItem[] | null;
	canManage: boolean;
	/** Bumped when a calendar deletion or move changed events, so views reload their events. */
	eventsRevision: number;
	/** Reloads the calendar list, for event refreshes, realtime changes and a visible tab. */
	refreshCalendars: () => Promise<void>;
	openCreate: (trigger?: HTMLElement | null) => void;
	openEdit: (calendar: CalendarListItem, trigger?: HTMLElement | null) => void;
	openDelete: (calendar: CalendarListItem, trigger?: HTMLElement | null) => void;
	setCreateTrigger: (trigger: HTMLElement | null) => void;
	createCalendar: (input: CalendarEditInput) => Promise<void>;
	updateCalendar: (id: string, input: CalendarUpdateInput) => Promise<void>;
	setDefault: (id: string) => Promise<void>;
	showOnly: (id: string) => Promise<void>;
	toggleVisibility: (calendar: CalendarListItem, visible: boolean) => Promise<void>;
	deleteCalendar: (id: string, choice: CalendarDeleteChoice, onProgress?: (progress: CalendarDeleteProgress) => void) => Promise<void>;
};

const CalendarWorkspaceContext = createContext<CalendarWorkspaceValue | null>(null);

async function apiRequest(t: Translator, url: string, init: RequestInit | undefined, fallbackKey: TranslationKey): Promise<unknown> {
	let response: Response;
	try {
		response = await authFetch(url, init);
	} catch {
		throw new Error(t(fallbackKey));
	}
	const body: unknown = await response.json().catch(() => null);
	if (!response.ok) {
		const code = body && typeof body === "object" && "code" in body && typeof body.code === "string" ? body.code : undefined;
		throw new CalendarApiError(calendarErrorMessage(t, body, fallbackKey), code, response.status);
	}
	return body;
}

function parseCalendarResponse(data: unknown): CalendarListItem | null {
	if (!data || typeof data !== "object" || !("calendar" in data)) return null;
	const calendar = data.calendar;
	if (!calendar || typeof calendar !== "object" || !("id" in calendar) || typeof calendar.id !== "string") return null;
	// The server sends the full calendar shape; the id guard is enough to merge it into the list.
	return calendar as CalendarListItem;
}

function parseCalendarList(data: unknown): { calendars: CalendarListItem[]; canManage: boolean } {
	if (!data || typeof data !== "object" || !("calendars" in data) || !Array.isArray(data.calendars)) throw new Error("Invalid calendar list");
	return { calendars: data.calendars as CalendarListItem[], canManage: "canManage" in data && data.canManage === true };
}

function focusedTrigger(): HTMLElement | null {
	if (typeof document === "undefined") return null;
	const active = document.activeElement;
	return active instanceof HTMLElement && active !== document.body && active !== document.documentElement ? active : null;
}

/** Tells other tabs of this browser that the calendar list changed. */
function notifyCalendarsChanged() {
	try {
		if (typeof BroadcastChannel === "undefined") return;
		const channel = new BroadcastChannel("mailflare:calendars");
		channel.postMessage({ type: "changed" });
		channel.close();
	} catch { /* blocked or unsupported */ }
}

export function CalendarWorkspaceProvider({ children }: { children: ReactNode }) {
	const { t } = useLanguage();
	const [calendars, setCalendars] = useState<CalendarListItem[] | null>(null);
	const [canManage, setCanManage] = useState(false);
	const [eventsRevision, setEventsRevision] = useState(0);
	const [dialog, setDialog] = useState<{ kind: "create" } | { kind: "edit"; calendar: CalendarListItem } | { kind: "delete"; calendar: CalendarListItem } | null>(null);
	const calendarsRef = useRef<CalendarListItem[] | null>(null);
	const dialogReturnFocus = useRef<HTMLElement | null>(null);
	const createTrigger = useRef<HTMLElement | null>(null);
	const setCreateTrigger = useCallback((trigger: HTMLElement | null) => {
		createTrigger.current = trigger;
	}, []);
	const openCreate = useCallback((trigger?: HTMLElement | null) => {
		const target = trigger ?? focusedTrigger() ?? createTrigger.current;
		if (target) createTrigger.current = target;
		dialogReturnFocus.current = target;
		setDialog({ kind: "create" });
	}, []);
	const openEdit = useCallback((calendar: CalendarListItem, trigger?: HTMLElement | null) => {
		dialogReturnFocus.current = trigger ?? focusedTrigger() ?? createTrigger.current;
		setDialog({ kind: "edit", calendar });
	}, []);
	const openDelete = useCallback((calendar: CalendarListItem, trigger?: HTMLElement | null) => {
		dialogReturnFocus.current = trigger ?? focusedTrigger() ?? createTrigger.current;
		setDialog({ kind: "delete", calendar });
	}, []);
	const closeDialog = useCallback(() => {
		setDialog(null);
		requestAnimationFrame(() => {
			const trigger = dialogReturnFocus.current;
			dialogReturnFocus.current = null;
			if (trigger?.isConnected) { trigger.focus(); return; }
			// The calendar was deleted (its menu button is gone) or the trigger unmounted: return to the list's + button.
			const fallback = createTrigger.current;
			if (fallback?.isConnected) fallback.focus();
		});
	}, []);

	useEffect(() => {
		calendarsRef.current = calendars;
	}, [calendars]);

	const fetchList = useCallback(async () => {
		const data = await apiRequest(t, "/api/calendar/calendars", undefined, "calendar.errors.loadFailed");
		return parseCalendarList(data);
	}, [t]);

	const load = useCallback(async () => {
		const parsed = await fetchList();
		setCalendars(parsed.calendars);
		setCanManage(parsed.canManage);
	}, [fetchList]);

	useEffect(() => {
		let active = true;
		void fetchList().then((parsed) => {
			if (!active) return;
			setCalendars(parsed.calendars);
			setCanManage(parsed.canManage);
		}).catch(() => undefined);
		return () => { active = false; };
	}, [fetchList]);

	useEffect(() => {
		const refresh = () => { void load().catch(() => undefined); };
		const onVisibility = () => { if (document.visibilityState === "visible") refresh(); };
		const onRealtime = () => refresh();
		let channel: BroadcastChannel | null = null;
		try {
			if (typeof BroadcastChannel !== "undefined") {
				channel = new BroadcastChannel("mailflare:calendars");
				channel.onmessage = refresh;
			}
		} catch { /* blocked or unsupported */ }
		document.addEventListener("visibilitychange", onVisibility);
		window.addEventListener("focus", refresh);
		window.addEventListener("mailflare:messages-changed", onRealtime);
		return () => {
			channel?.close();
			document.removeEventListener("visibilitychange", onVisibility);
			window.removeEventListener("focus", refresh);
			window.removeEventListener("mailflare:messages-changed", onRealtime);
		};
	}, [load]);

	const mergeCalendar = useCallback((item: CalendarListItem) => {
		setCalendars((current) => {
			if (!current) return current;
			if (current.some((calendar) => calendar.id === item.id)) {
				return current.map((calendar) => calendar.id === item.id ? { ...calendar, ...item, eventCount: item.eventCount ?? calendar.eventCount } : calendar);
			}
			return [...current, { ...item, eventCount: item.eventCount ?? 0 }];
		});
	}, []);

	const update = useCallback(async (id: string, input: CalendarUpdateInput) => {
		const previous = calendarsRef.current;
		setCalendars((current) => current?.map((calendar) => calendar.id === id ? { ...calendar, ...input } : calendar) ?? current);
		try {
			const data = await apiRequest(t, `/api/calendar/calendars/${encodeURIComponent(id)}`, {
				method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
			}, "calendar.errors.saveFailed");
			notifyCalendarsChanged();
			const updated = parseCalendarResponse(data);
			try { await load(); } catch { if (updated) mergeCalendar(updated); }
		} catch (caught) {
			setCalendars(previous);
			throw caught;
		}
	}, [load, mergeCalendar, t]);

	const createCalendar = useCallback(async (input: CalendarEditInput) => {
		const data = await apiRequest(t, "/api/calendar/calendars", {
			method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
		}, "calendar.errors.saveFailed");
		notifyCalendarsChanged();
		const created = parseCalendarResponse(data);
		try { await load(); } catch { if (created) mergeCalendar(created); }
	}, [load, mergeCalendar, t]);

	const setDefault = useCallback(async (id: string) => {
		const previous = calendarsRef.current;
		setCalendars((current) => current?.map((calendar) => ({ ...calendar, isDefault: calendar.id === id })) ?? current);
		try {
			await apiRequest(t, `/api/calendar/calendars/${encodeURIComponent(id)}`, {
				method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ isDefault: true }),
			}, "calendar.errors.saveFailed");
			notifyCalendarsChanged();
			try { await load(); } catch { /* the optimistic default stays */ }
		} catch (caught) {
			setCalendars(previous);
			throw caught;
		}
	}, [load, t]);

	const showOnly = useCallback(async (id: string) => {
		const previous = calendarsRef.current;
		if (!previous?.some((calendar) => calendar.id === id)) return;
		const requests: Promise<unknown>[] = [];
		for (const calendar of previous) {
			if (calendar.id === id) {
				if (!calendar.isVisible) requests.push(apiRequest(t, `/api/calendar/calendars/${encodeURIComponent(id)}`, {
					method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ isVisible: true }),
				}, "calendar.errors.saveFailed"));
			} else if (calendar.isVisible) {
				requests.push(apiRequest(t, `/api/calendar/calendars/${encodeURIComponent(calendar.id)}`, {
					method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ isVisible: false }),
				}, "calendar.errors.saveFailed"));
			}
		}
		setCalendars(previous.map((calendar) => ({ ...calendar, isVisible: calendar.id === id })));
		try {
			await Promise.all(requests);
			notifyCalendarsChanged();
			try { await load(); } catch { /* the optimistic visibility stays */ }
		} catch (caught) {
			setCalendars(previous);
			throw caught;
		}
	}, [load, t]);

	const deleteCalendar = useCallback(async (id: string, choice: CalendarDeleteChoice, onProgress?: (progress: CalendarDeleteProgress) => void) => {
		let deleted = 0;
		let moved = 0;
		let completed = false;
		try {
			for (;;) {
				const page = await apiRequest(t, `/api/calendar/calendars/${encodeURIComponent(id)}`, {
					method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify(choice),
				}, "calendar.errors.deleteFailed") as { done?: boolean; deleted?: number; moved?: number };
				deleted += Number(page?.deleted ?? 0);
				moved += Number(page?.moved ?? 0);
				onProgress?.({ deleted, moved });
				if (page?.done !== false) { completed = true; break; }
			}
		} finally {
			if (completed) setCalendars((current) => current?.filter((calendar) => calendar.id !== id) ?? current);
			// Both a finished delete and a request that died midway leave events to refresh; the calendar row stays until done.
			notifyCalendarsChanged();
			setEventsRevision((version) => version + 1);
			try { await load(); } catch { /* the optimistic state stays */ }
		}
	}, [load, t]);

	const toggleVisibility = useCallback((calendar: CalendarListItem, visible: boolean) => update(calendar.id, { isVisible: visible }), [update]);

	const value = useMemo<CalendarWorkspaceValue>(() => ({
		calendars,
		canManage,
		eventsRevision,
		refreshCalendars: load,
		openCreate,
		openEdit,
		openDelete,
		setCreateTrigger,
		createCalendar,
		updateCalendar: update,
		setDefault,
		showOnly,
		toggleVisibility,
		deleteCalendar,
	}), [calendars, canManage, createCalendar, deleteCalendar, eventsRevision, load, openCreate, openDelete, openEdit, setCreateTrigger, setDefault, showOnly, toggleVisibility, update]);

	return (
		<CalendarWorkspaceContext.Provider value={value}>
			{children}
			<CalendarDialog
				open={dialog?.kind === "create" || dialog?.kind === "edit"}
				calendar={dialog?.kind === "edit" ? dialog.calendar : null}
				onClose={closeDialog}
				onCreate={createCalendar}
				onUpdate={async (id, input) => { await update(id, input); }}
			/>
			<CalendarDeleteDialog
				open={dialog?.kind === "delete"}
				calendar={dialog?.kind === "delete" ? dialog.calendar : null}
				calendars={calendars ?? []}
				onClose={closeDialog}
				onDelete={deleteCalendar}
			/>
		</CalendarWorkspaceContext.Provider>
	);
}

export function useCalendarWorkspaceOptional(): CalendarWorkspaceValue | null {
	return useContext(CalendarWorkspaceContext);
}

export function useCalendarWorkspace(): CalendarWorkspaceValue {
	const value = useContext(CalendarWorkspaceContext);
	if (!value) throw new Error("CalendarWorkspaceProvider is missing");
	return value;
}
