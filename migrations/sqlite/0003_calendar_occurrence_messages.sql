-- Per-occurrence inbound invitation revision (SEQUENCE + DTSTAMP) for equal-SEQUENCE duplicate detection.
CREATE TABLE `calendar_invite_occurrence_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`event_id` text NOT NULL,
	`occurrence_ms` integer NOT NULL,
	`invite_sequence` integer DEFAULT 0 NOT NULL,
	`invite_dtstamp` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `calendar_events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `calendar_invite_occurrence_messages_event_idx` ON `calendar_invite_occurrence_messages` (`event_id`);
