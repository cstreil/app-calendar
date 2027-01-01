-- JMAP calendars schema (WP2): nullable columns on calendar_events, a unique uid per user, and the notification/outbox tables.
ALTER TABLE `calendar_events` ADD `uid` varchar(191);
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `organizer` longtext;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `privacy` longtext;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `event_status` longtext;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `participants` longtext;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `alerts` longtext;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `free_busy_status` longtext;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `invite_dtstamp` bigint;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `is_draft` boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `use_default_alerts` boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `extra` longtext;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `sent_uid` longtext;
--> statement-breakpoint
-- NULL uid (override rows) are distinct on SQLite, PostgreSQL and MySQL.
CREATE UNIQUE INDEX `calendar_events_user_uid_idx` ON `calendar_events` (`user_id`,`uid`);
--> statement-breakpoint
CREATE TABLE `calendar_event_notifications` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`created_at` bigint NOT NULL,
	`changed_by_name` longtext,
	`changed_by_email` longtext,
	`changed_by_calendar_address` longtext,
	`comment` longtext,
	`type` varchar(64) NOT NULL,
	`calendar_event_id` varchar(191) NOT NULL,
	`is_draft` boolean DEFAULT false NOT NULL,
	`event_before` longtext,
	`event_after` longtext,
	`event_patch` longtext,
	CONSTRAINT `calendar_event_notifications_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `calendar_event_notifications` ADD CONSTRAINT `calendar_event_notifications_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `calendar_event_notifications_user_created_idx` ON `calendar_event_notifications` (`user_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `calendar_event_notifications_event_idx` ON `calendar_event_notifications` (`calendar_event_id`);
--> statement-breakpoint
CREATE TABLE `calendar_itip_outbox` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`event_id` varchar(191) NOT NULL,
	`uid` longtext NOT NULL,
	`method` longtext NOT NULL,
	`recipient` longtext NOT NULL,
	`recurrence_id` longtext DEFAULT ('') NOT NULL,
	`sequence` bigint DEFAULT 0 NOT NULL,
	`mailbox_id` longtext,
	`from_address` longtext,
	`subject` longtext,
	`text_body` longtext,
	`ics_body` longtext,
	`status` longtext DEFAULT ('pending') NOT NULL,
	`attempts` bigint DEFAULT 0 NOT NULL,
	`last_error` longtext,
	`created_at` bigint NOT NULL,
	`updated_at` bigint NOT NULL,
	`sent_at` bigint,
	CONSTRAINT `calendar_itip_outbox_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `calendar_itip_outbox` ADD CONSTRAINT `calendar_itip_outbox_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `calendar_itip_outbox_user_idx` ON `calendar_itip_outbox` (`user_id`);
--> statement-breakpoint
CREATE INDEX `calendar_itip_outbox_event_idx` ON `calendar_itip_outbox` (`event_id`);
