"use client";

import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { Alert, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Radio, Select } from "@mailflare/plugin-sdk/host/design-system";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { CalendarApiError } from "./calendar-errors";
import type { CalendarListItem } from "./types";

export type CalendarDeleteChoice = { mode: "move"; targetId: string } | { mode: "delete" };
export type CalendarDeleteProgress = { deleted: number; moved: number };

type CalendarDeleteDialogProps = {
	open: boolean;
	calendar: CalendarListItem | null;
	calendars: readonly CalendarListItem[];
	onClose: () => void;
	onDelete: (id: string, choice: CalendarDeleteChoice, onProgress: (progress: CalendarDeleteProgress) => void) => Promise<void>;
};

export function CalendarDeleteDialog(props: CalendarDeleteDialogProps) {
	if (!props.open || !props.calendar) return null;
	return <CalendarDeleteDialogBody key={props.calendar.id} {...props} calendar={props.calendar} />;
}

type CalendarDeleteDialogBodyProps = Omit<CalendarDeleteDialogProps, "calendar" | "open"> & { calendar: CalendarListItem };

function CalendarDeleteDialogBody({ calendar, calendars, onClose, onDelete }: CalendarDeleteDialogBodyProps) {
	const { t } = useLanguage();
	const current = calendars.find((item) => item.id === calendar.id) ?? calendar;
	const others = calendars.filter((item) => item.id !== calendar.id);
	const preferred = others.find((item) => item.isDefault) ?? others.find((item) => item.isBase) ?? others[0];
	const [mode, setMode] = useState<"move" | "delete">("move");
	const [targetId, setTargetId] = useState(preferred?.id ?? "");
	const [pending, setPending] = useState(false);
	const [progress, setProgress] = useState<CalendarDeleteProgress | null>(null);
	const [error, setError] = useState<string | null>(null);
	const closingRef = useRef(false);
	const gone = !calendars.some((item) => item.id === calendar.id);

	// Another tab or window deleted the calendar while this dialog was open.
	useEffect(() => {
		if (!gone || pending || closingRef.current) return;
		closingRef.current = true;
		toast.error(t("calendar.errors.notFound"));
		onClose();
	}, [gone, onClose, pending, t]);

	async function confirm() {
		if (!calendar || pending) return;
		if (mode === "move" && !targetId) return;
		setPending(true);
		setProgress(null);
		setError(null);
		try {
			await onDelete(calendar.id, mode === "move" ? { mode: "move", targetId } : { mode: "delete" }, setProgress);
			closingRef.current = true;
			onClose();
		} catch (caught) {
			setProgress(null);
			const message = caught instanceof Error ? caught.message : t("calendar.errors.deleteFailed");
			if (caught instanceof CalendarApiError && caught.code === "notFound") {
				if (!closingRef.current) {
					closingRef.current = true;
					toast.error(message);
				}
				onClose();
				return;
			}
			setError(message);
		} finally {
			setPending(false);
		}
	}

	return (
		<Dialog open onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
			<DialogContent>
 				<DialogHeader>
 					<DialogTitle>{t("calendar.calendar.deleteTitle", { name: calendar.name })}</DialogTitle>
 					<DialogDescription aria-live="polite">
 						{t("calendar.calendar.eventCountLabel", {
 							count: Math.max(0, (current?.eventCount ?? 0) - (progress ? progress.deleted + progress.moved : 0)),
 						})}
 					</DialogDescription>
 				</DialogHeader>
				<div className="space-y-4">
					<fieldset className="space-y-2" disabled={pending}>
						<legend className="mb-2 text-sm font-medium text-fg">{t("calendar.calendar.deleteEvents")}</legend>
						<label className="flex cursor-pointer items-center gap-3 rounded-row border border-line px-3 py-2.5 text-sm text-fg-body">
							<Radio name="calendar-delete-mode" checked={mode === "move"} onChange={() => setMode("move")} />
							<span>{t("calendar.calendar.deleteMove")}</span>
						</label>
 						{mode === "move" && (
 							<div className="pl-7">
 								<Select value={targetId} onChange={(event) => setTargetId(event.target.value)} aria-label={t("calendar.calendar.deleteTarget")} containerClassName="flex h-10 w-full" className="h-full w-full">
 									{others.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
 								</Select>
 							</div>
 						)}
						<label className="flex cursor-pointer items-center gap-3 rounded-row border border-line px-3 py-2.5 text-sm text-fg-body">
							<Radio name="calendar-delete-mode" checked={mode === "delete"} onChange={() => setMode("delete")} />
							<span>{t("calendar.calendar.deleteRemove")}</span>
						</label>
 					</fieldset>
 					{mode === "delete" && <Alert tone="warning">{t("calendar.calendar.deleteNoCancel")}</Alert>}
					{error && <Alert tone="danger" role="alert">{error}</Alert>}
					<div className="flex justify-end gap-2">
						<Button type="button" variant="ghost" onClick={onClose} disabled={pending}>{t("common.cancel")}</Button>
						<Button type="button" variant="destructive" onClick={() => void confirm()} disabled={pending || (mode === "move" && !targetId)}>
							{pending ? t("common.saving") : t("calendar.calendar.deleteConfirm")}
						</Button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
