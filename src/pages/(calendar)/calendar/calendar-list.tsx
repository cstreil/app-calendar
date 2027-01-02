"use client";

import clsx from "clsx";
import { useRef } from "react";
import toast from "react-hot-toast";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Checkbox, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Skeleton } from "@mailflare/plugin-sdk/host/design-system";
import { Check, Edit04, MoreVertical, Plus, Star, Trash2 } from "@mailflare/plugin-sdk/host/components/icons";
import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";
import { useCalendarWorkspace } from "../calendar-workspace";
import type { CalendarListItem } from "./types";

async function runListAction(run: () => Promise<void>, t: (key: TranslationKey) => string, fallbackKey: TranslationKey) {
	try {
		await run();
	} catch (caught) {
		toast.error(caught instanceof Error ? caught.message : t(fallbackKey));
	}
}

type CalendarListProps = {
	/** Compact variant for the phone drawer. */
	className?: string;
};

function CalendarRow({ calendar, canManage }: { calendar: CalendarListItem; canManage: boolean }) {
	const { t } = useLanguage();
	const workspace = useCalendarWorkspace();
	// The menu button is the focus-return target after a dialog; it is an element ref, never a text lookup.
	const triggerRef = useRef<HTMLButtonElement | null>(null);

	return (
		<li className="group flex items-center gap-2 rounded-row px-1 py-1 hover:bg-surface-muted">
			{canManage ? (
				<Checkbox
					checked={calendar.isVisible}
					onChange={(event) => {
						const visible = event.target.checked;
						void runListAction(() => workspace.toggleVisibility(calendar, visible), t, "calendar.errors.saveFailed");
					}}
					aria-label={t("calendar.calendar.visibility", { name: calendar.name })}
					className="ml-1"
					style={{ accentColor: calendar.color, borderColor: calendar.color }}
				/>
			) : (
				<span className="ml-2 block size-3.5 shrink-0 rounded-full border border-line" style={{ backgroundColor: calendar.color }} aria-hidden="true" />
			)}
			<span className={clsx("min-w-0 flex-1 truncate text-sm", calendar.isVisible ? "text-fg" : "text-fg-muted")}>{calendar.name}</span>
			{calendar.isDefault && (
				<span
					role="img"
					aria-label={t("calendar.calendar.default")}
					title={t("calendar.calendar.default")}
					className="flex shrink-0 items-center justify-center text-fg-secondary"
				>
					<Star className="h-3.5 w-3.5" weight="fill" aria-hidden="true" />
				</span>
			)}
			{canManage && (
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<IconButton
							ref={triggerRef}
							aria-label={t("calendar.calendar.options", { name: calendar.name })}
							className="p-1 text-fg-muted opacity-70 group-hover:opacity-100 data-[state=open]:opacity-100"
						>
							<MoreVertical className="h-4 w-4" aria-hidden="true" />
						</IconButton>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" density="compact" highlight="neutral">
						<DropdownMenuItem icon={<Edit04 className="h-4 w-4" />} onSelect={() => workspace.openEdit(calendar, triggerRef.current)}>
							{t("calendar.calendar.edit")}
						</DropdownMenuItem>
						<DropdownMenuItem icon={<Check className="h-4 w-4" />} onSelect={() => void runListAction(() => workspace.showOnly(calendar.id), t, "calendar.errors.saveFailed")}>
							{t("calendar.calendar.only")}
						</DropdownMenuItem>
						{!calendar.isDefault && (
							<DropdownMenuItem icon={<Star className="h-4 w-4" weight="fill" />} onSelect={() => void runListAction(() => workspace.setDefault(calendar.id), t, "calendar.errors.saveFailed")}>
								{t("calendar.calendar.makeDefault")}
							</DropdownMenuItem>
						)}
						{!calendar.isBase && !calendar.isDefault && (
							<>
								<DropdownMenuSeparator />
								<DropdownMenuItem destructive icon={<Trash2 className="h-4 w-4" />} onSelect={() => workspace.openDelete(calendar, triggerRef.current)}>
									{t("calendar.calendar.delete")}
								</DropdownMenuItem>
							</>
						)}
					</DropdownMenuContent>
				</DropdownMenu>
			)}
		</li>
	);
}

/** The user's calendars: show/hide checkbox, name, and per-calendar actions. */
export function CalendarList({ className }: CalendarListProps) {
	const { t } = useLanguage();
	const workspace = useCalendarWorkspace();
	const rows = workspace.calendars;
	const canManage = workspace.canManage;

	// Before the migration (and for a read-only key with one calendar) the page looks as it does today: no list,
	// no controls whose routes answer 503/403. A read-only key with several calendars sees them without actions.
	if (!canManage && (rows === null || rows.length <= 1)) return null;

	return (
		<section aria-label={t("calendar.calendars")} className={clsx("space-y-1", className)}>
			<div className="flex items-center justify-between gap-2">
				<h2 className="text-sm font-semibold text-fg">{t("calendar.calendars")}</h2>
				{canManage && (
					<IconButton
						ref={(element) => workspace.setCreateTrigger(element)}
						aria-label={t("calendar.calendar.new")}
						onClick={(event) => workspace.openCreate(event.currentTarget)}
						className="-mr-1 p-1.5"
					>
						<Plus className="h-4 w-4" />
					</IconButton>
				)}
			</div>
			{rows === null ? (
				<div className="space-y-2 py-1" aria-hidden="true">
					<Skeleton className="h-5 w-32" />
					<Skeleton className="h-5 w-24" />
				</div>
			) : rows.length === 0 ? (
				<p className="py-1 text-xs text-fg-muted">{t("calendar.errors.loadFailed")}</p>
			) : (
				<ul className="space-y-0.5">
					{rows.map((calendar) => <CalendarRow key={calendar.id} calendar={calendar} canManage={canManage} />)}
				</ul>
			)}
		</section>
	);
}
