"use client";

import { useState } from "react";
import { Alert, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input, Label, Switch } from "@mailflare/plugin-sdk/host/design-system";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { FOLDER_COLOR_VALUES } from "@mailflare/plugin-sdk/host/lib/folders/colors";
import type { CalendarListItem } from "./types";
import { ColorSwatches } from "./color-swatches";

type CalendarDialogProps = {
	open: boolean;
	calendar: CalendarListItem | null;
	onClose: () => void;
	onCreate: (input: { name: string; color: string; inAvailability: boolean }) => Promise<void>;
	onUpdate: (id: string, input: { name: string; color: string; inAvailability: boolean }) => Promise<void>;
};

export function CalendarDialog(props: CalendarDialogProps) {
	if (!props.open) return null;
	return <CalendarDialogBody key={props.calendar?.id ?? "new"} {...props} />;
}

function CalendarDialogBody({ calendar, onClose, onCreate, onUpdate }: CalendarDialogProps) {
	const { t } = useLanguage();
	const [name, setName] = useState(calendar?.name ?? "");
	const [color, setColor] = useState<string>(calendar?.color ?? FOLDER_COLOR_VALUES[0]);
	const [inAvailability, setInAvailability] = useState(calendar?.inAvailability ?? true);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function save() {
		if (pending) return;
		const trimmed = name.trim();
		if (!trimmed) {
			setError(t("calendar.errors.invalidName"));
			return;
		}
		setPending(true);
		setError(null);
		try {
			if (calendar) await onUpdate(calendar.id, { name: trimmed, color, inAvailability });
			else await onCreate({ name: trimmed, color, inAvailability });
			onClose();
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : t("calendar.errors.saveFailed"));
		} finally {
			setPending(false);
		}
	}

	return (
		<Dialog open onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{calendar ? t("calendar.calendar.edit") : t("calendar.calendar.new")}</DialogTitle>
					<DialogDescription>{t("calendar.calendar.description")}</DialogDescription>
				</DialogHeader>
				<form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
					<div className="space-y-1.5">
						<Label htmlFor="calendar-name">{t("calendar.calendar.name")}</Label>
						<Input id="calendar-name" value={name} onChange={(event) => setName(event.target.value)} placeholder={t("calendar.calendar.namePlaceholder")} maxLength={255} autoComplete="off" autoFocus disabled={pending} />
					</div>
					<div className="space-y-1.5">
						<Label>{t("calendar.calendar.color")}</Label>
						<ColorSwatches value={color} onChange={setColor} label={t("calendar.calendar.color")} name="calendar-color" disabled={pending} />
					</div>
					<div className="flex items-center justify-between gap-4 rounded-row border border-line px-3 py-2.5">
						<Label htmlFor="calendar-busy" className="cursor-pointer">{t("calendar.calendar.busy")}</Label>
						<Switch id="calendar-busy" checked={inAvailability} onCheckedChange={setInAvailability} disabled={pending} />
					</div>
					{error && <Alert tone="danger" role="alert">{error}</Alert>}
					<div className="flex justify-end gap-2 pt-1">
						<Button type="button" variant="ghost" onClick={onClose} disabled={pending}>{t("common.cancel")}</Button>
						<Button type="submit" disabled={pending || !name.trim()}>{pending ? t("common.saving") : calendar ? t("calendar.calendar.save") : t("calendar.calendar.create")}</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}
