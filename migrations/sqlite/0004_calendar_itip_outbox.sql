-- iTIP outbox state machine columns, shared content rows, reply revisions, the sent UID on events and retry scan index.
-- One row per (event, uid, method, recipient, recurrence_id, sequence, content hash, revision):
-- the deterministic primary key `id` is that key (calendarOutboxId); duplicate planning is a no-op and
-- a newer row with equal or higher sequence for the same event/recipient/occurrence supersedes older pending rows.
-- Subject, text and ICS live once per change in calendar_itip_outbox_content (referenced by content_id);
-- outbox rows hold only recipient-specific fields.
-- Backup decision: calendar_itip_outbox and calendar_itip_outbox_content are queue state, not derived; both are
-- listed in calendar mailflare.tables and backed up/restored. Finished rows are purged after 7 days together with
-- unreferenced content; pending rows expire after 48 hours and the iCloud token is never written into a row.
ALTER TABLE `calendar_itip_outbox` ADD COLUMN `next_attempt_at` integer;
--> statement-breakpoint
ALTER TABLE `calendar_itip_outbox` ADD COLUMN `claimed_at` integer;
--> statement-breakpoint
ALTER TABLE `calendar_itip_outbox` ADD COLUMN `revision` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `calendar_itip_outbox` ADD COLUMN `content_id` text;
--> statement-breakpoint
CREATE TABLE `calendar_itip_outbox_content` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`event_id` text NOT NULL,
	`subject` text,
	`text_body` text,
	`ics_body` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `calendar_itip_outbox_pending_idx` ON `calendar_itip_outbox` (`status`, `next_attempt_at`);
--> statement-breakpoint
CREATE INDEX `calendar_itip_outbox_content_idx` ON `calendar_itip_outbox` (`content_id`);
--> statement-breakpoint
CREATE INDEX `calendar_itip_outbox_content_user_idx` ON `calendar_itip_outbox_content` (`user_id`);
--> statement-breakpoint
CREATE INDEX `calendar_itip_outbox_content_event_idx` ON `calendar_itip_outbox_content` (`event_id`);
