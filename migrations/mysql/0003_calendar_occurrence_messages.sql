-- Per-occurrence inbound invitation revision (SEQUENCE + DTSTAMP) for equal-SEQUENCE duplicate detection.
CREATE TABLE `calendar_invite_occurrence_messages` (
	`id` varchar(191) NOT NULL,
	`event_id` varchar(191) NOT NULL,
	`occurrence_ms` bigint NOT NULL,
	`invite_sequence` bigint DEFAULT 0 NOT NULL,
	`invite_dtstamp` bigint NOT NULL,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `calendar_invite_occurrence_messages_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `calendar_invite_occurrence_messages` ADD CONSTRAINT `calendar_invite_occ_messages_event_fk` FOREIGN KEY (`event_id`) REFERENCES `calendar_events`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `calendar_invite_occurrence_messages_event_idx` ON `calendar_invite_occurrence_messages` (`event_id`);
