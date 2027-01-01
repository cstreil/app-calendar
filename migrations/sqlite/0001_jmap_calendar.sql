-- JMAP calendars schema (WP2): nullable columns on calendar_events, a unique uid per user, and the notification/outbox tables.
ALTER TABLE `calendar_events` ADD `uid` text;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `organizer` text;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `privacy` text;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `event_status` text;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `participants` text;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `alerts` text;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `free_busy_status` text;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `invite_dtstamp` integer;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `is_draft` integer DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `use_default_alerts` integer DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `extra` text;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `sent_uid` text;
--> statement-breakpoint
-- NULL uid (override rows) are distinct on SQLite, PostgreSQL and MySQL.
CREATE UNIQUE INDEX `calendar_events_user_uid_idx` ON `calendar_events` (`user_id`,`uid`);
--> statement-breakpoint
CREATE TABLE `calendar_event_notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`changed_by_name` text,
	`changed_by_email` text,
	`changed_by_calendar_address` text,
	`comment` text,
	`type` text NOT NULL,
	`calendar_event_id` text NOT NULL,
	`is_draft` integer DEFAULT false NOT NULL,
	`event_before` text,
	`event_after` text,
	`event_patch` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `calendar_event_notifications_user_created_idx` ON `calendar_event_notifications` (`user_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `calendar_event_notifications_event_idx` ON `calendar_event_notifications` (`calendar_event_id`);
--> statement-breakpoint
CREATE TABLE `calendar_itip_outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`event_id` text NOT NULL,
	`uid` text NOT NULL,
	`method` text NOT NULL,
	`recipient` text NOT NULL,
	`recurrence_id` text DEFAULT '' NOT NULL,
	`sequence` integer DEFAULT 0 NOT NULL,
	`mailbox_id` text,
	`from_address` text,
	`subject` text,
	`text_body` text,
	`ics_body` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`sent_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `calendar_itip_outbox_user_idx` ON `calendar_itip_outbox` (`user_id`);
--> statement-breakpoint
CREATE INDEX `calendar_itip_outbox_event_idx` ON `calendar_itip_outbox` (`event_id`);
