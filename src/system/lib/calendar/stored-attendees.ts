export function isICloudOrganizerAddress(address: string | null | undefined): boolean {
	return (address ?? "").trim().toLowerCase().endsWith("@imip.me.com");
}

/** The organizer address carries a guest token, so it is never shown; without a stored CN the label is iCloud. */
export function displayStoredAttendee(address: string): string {
	return isICloudOrganizerAddress(address) ? "iCloud" : address;
}

export function displayStoredAttendees(attendees: string | null | undefined): string[] {
	return readStoredAttendees(attendees).map(displayStoredAttendee);
}

/** Keeps hidden iCloud organizer addresses when the visible guest string is saved back. */
export function storedAttendeesForSave(displayed: string, previous?: string | null): string[] {
	const hidden = readStoredAttendees(previous).filter(isICloudOrganizerAddress);
	let hiddenIndex = 0;
	const result: string[] = [];
	for (const raw of displayed.split(",")) {
		const value = raw.trim();
		if (!value) continue;
		if (value === "iCloud" && hiddenIndex < hidden.length) result.push(hidden[hiddenIndex++]);
		else if (value !== "iCloud") result.push(value);
	}
	return [...new Set(result)];
}

export function readStoredAttendees(attendees: string | null | undefined): string[] {
	if (!attendees) return [];
	try {
		const value: unknown = JSON.parse(attendees);
		return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
	} catch {
		return [];
	}
}
