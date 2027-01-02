"use client";

import clsx from "clsx";
import { useId } from "react";
import { Radio } from "@mailflare/plugin-sdk/host/design-system";
import { FOLDER_COLOR_OPTIONS } from "@mailflare/plugin-sdk/host/lib/folders/colors";
import { folderColorKeys } from "@mailflare/plugin-sdk/host/lib/folders/color-keys";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";

type ColorSwatchesProps = {
	value: string;
	onChange: (value: string) => void;
	/** Extra first option that follows the selected calendar's colour. */
	calendarColor?: { value: string; selected: boolean; label: string; onSelect: () => void };
	name?: string;
	label?: string;
	disabled?: boolean;
};

/** Palette of the shared named colours as native radio buttons styled as circles. */
export function ColorSwatches({ value, onChange, calendarColor, name, label, disabled }: ColorSwatchesProps) {
	const { t } = useLanguage();
	const generated = useId();
	const groupName = name ?? generated;
	const palette: string[] = FOLDER_COLOR_OPTIONS.map((option) => option.value);
	const customColor = value.startsWith("#") && !palette.includes(value) ? value : null;
	return (
		<div role="radiogroup" aria-label={label ?? t("calendar.eventColor")} className="flex flex-wrap items-center gap-2">
			{calendarColor && (
				<label className="flex cursor-pointer items-center gap-1.5 rounded-full py-0.5 pr-1.5 text-xs font-medium text-fg-body">
					<Radio
						name={groupName}
						value="__calendar"
						className="peer sr-only"
						checked={calendarColor.selected}
						disabled={disabled}
						onChange={calendarColor.onSelect}
						aria-label={calendarColor.label}
					/>
					<span
						className={clsx(
							"block h-7 w-7 rounded-full border-2 transition-transform peer-focus-visible:ring-2 peer-focus-visible:ring-focus peer-focus-visible:ring-offset-2 hover:scale-110 motion-reduce:transition-none motion-reduce:hover:scale-100",
							calendarColor.selected ? "border-fg ring-2 ring-line-strong ring-offset-2" : "border-transparent",
						)}
						style={{ backgroundColor: calendarColor.value }}
					/>
					<span>{calendarColor.label}</span>
				</label>
			)}
			{customColor && (
				<label className="cursor-pointer">
					<Radio
						name={groupName}
						value={customColor}
						className="peer sr-only"
						checked
						disabled={disabled}
						onChange={() => onChange(customColor)}
						aria-label={t("calendar.calendar.color")}
						title={t("calendar.calendar.color")}
					/>
					<span
						aria-hidden="true"
						title={t("calendar.calendar.color")}
						className="block h-7 w-7 rounded-full border-2 border-fg ring-2 ring-line-strong ring-offset-2 transition-transform peer-focus-visible:ring-2 peer-focus-visible:ring-focus peer-focus-visible:ring-offset-2 hover:scale-110 motion-reduce:transition-none motion-reduce:hover:scale-100"
						style={{ backgroundColor: customColor }}
					/>
				</label>
			)}
			{FOLDER_COLOR_OPTIONS.map((option) => (
				<label key={option.value} className="cursor-pointer">
					<Radio
						name={groupName}
						value={option.value}
						className="peer sr-only"
						checked={value === option.value}
						disabled={disabled}
						onChange={() => onChange(option.value)}
						aria-label={t(folderColorKeys[option.value])}
						title={t(folderColorKeys[option.value])}
					/>
					<span
						aria-hidden="true"
						title={t(folderColorKeys[option.value])}
						className={clsx(
							"block h-7 w-7 rounded-full border-2 transition-transform peer-focus-visible:ring-2 peer-focus-visible:ring-focus peer-focus-visible:ring-offset-2 hover:scale-110 motion-reduce:transition-none motion-reduce:hover:scale-100",
							value === option.value ? "border-fg ring-2 ring-line-strong ring-offset-2" : "border-transparent",
						)}
						style={{ backgroundColor: option.value }}
					/>
				</label>
			))}
		</div>
	);
}
