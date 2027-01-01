-- iTIP outbox state machine columns, shared content rows, reply revisions, the sent UID on events and retry scan index.
-- One row per (event, uid, method, recipient, recurrence_id, sequence, content hash, revision):
-- the deterministic primary key `id` is that key (calendarOutboxId); duplicate planning is a no-op and
-- a newer row with equal or higher sequence for the same event/recipient/occurrence supersedes older pending rows.
-- Subject, text and ICS live once per change in calendar_itip_outbox_content (referenced by content_id);
-- outbox rows hold only recipient-specific fields.
-- Backup decision: calendar_itip_outbox and calendar_itip_outbox_content are queue state, not derived; both are
-- listed in calendar mailflare.tables and backed up/restored. Finished rows are purged after 7 days together with
-- unreferenced content; pending rows expire after 48 hours and the iCloud token is never written into a row.
ALTER TABLE `calendar_itip_outbox` ADD `next_attempt_at` bigint;
--> statement-breakpoint
ALTER TABLE `calendar_itip_outbox` ADD `claimed_at` bigint;
--> statement-breakpoint
ALTER TABLE `calendar_itip_outbox` ADD `revision` bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `calendar_itip_outbox` ADD `content_id` varchar(191);
--> statement-breakpoint
CREATE TABLE `calendar_itip_outbox_content` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`event_id` varchar(191) NOT NULL,
	`subject` longtext,
	`text_body` longtext,
	`ics_body` longtext,
	`created_at` bigint NOT NULL,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `calendar_itip_outbox_content_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `calendar_itip_outbox` MODIFY `status` varchar(191) NOT NULL DEFAULT 'pending';
--> statement-breakpoint
ALTER TABLE `calendar_itip_outbox_content` ADD CONSTRAINT `calendar_itip_outbox_content_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `calendar_itip_outbox_pending_idx` ON `calendar_itip_outbox` (`status`, `next_attempt_at`);
--> statement-breakpoint
CREATE INDEX `calendar_itip_outbox_content_idx` ON `calendar_itip_outbox` (`content_id`);
--> statement-breakpoint
CREATE INDEX `calendar_itip_outbox_content_user_idx` ON `calendar_itip_outbox_content` (`user_id`);
--> statement-breakpoint
CREATE INDEX `calendar_itip_outbox_content_event_idx` ON `calendar_itip_outbox_content` (`event_id`);
