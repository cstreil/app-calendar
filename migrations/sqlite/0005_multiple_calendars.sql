-- Several calendars per person: events belong to a calendar collection, keep an optional own colour, and per-calendar
-- options live in calendar_options. The colour backfill runs before the update trigger knows the new columns, so it
-- writes no change rows. Backup decision: calendar_options is listed in the calendar mailflare.tables and restored
-- after dav_collections.
ALTER TABLE `calendar_events` ADD COLUMN `calendar_id` text;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD COLUMN `use_calendar_color` integer DEFAULT true NOT NULL;
--> statement-breakpoint
-- Blue (the legacy default) and #2563eb mean "use the calendar's colour"; every other stored colour was chosen.
UPDATE `calendar_events`
SET `use_calendar_color` = 0
WHERE lower(trim(`color`)) NOT IN ('blue', '#2563eb');
--> statement-breakpoint
CREATE TABLE `calendar_options` (
	`collection_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`is_visible` integer DEFAULT true NOT NULL,
	`in_availability` integer DEFAULT true NOT NULL,
	`is_default` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `calendar_options_user_idx` ON `calendar_options` (`user_id`);
--> statement-breakpoint
-- The event update trigger now also fires when the calendar or the colour flag changes.
DROP TRIGGER IF EXISTS `dav_changes_calendar_events_au`;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_events_au` AFTER UPDATE ON `calendar_events`
WHEN OLD.user_id <> NEW.user_id OR OLD.mailbox_id IS NOT NEW.mailbox_id OR OLD.title IS NOT NEW.title OR OLD.description IS NOT NEW.description OR OLD.location IS NOT NEW.location OR OLD.attendees IS NOT NEW.attendees OR OLD.color IS NOT NEW.color OR OLD.repeat IS NOT NEW.repeat OR OLD.repeat_days IS NOT NEW.repeat_days OR OLD.excluded_occurrences IS NOT NEW.excluded_occurrences OR OLD.time_zone IS NOT NEW.time_zone OR OLD.response_status IS NOT NEW.response_status OR OLD.invite_message_id IS NOT NEW.invite_message_id OR OLD.invite_sender IS NOT NEW.invite_sender OR OLD.attendee_responses IS NOT NEW.attendee_responses OR OLD.repeat_anchor_day IS NOT NEW.repeat_anchor_day OR OLD.repeat_until IS NOT NEW.repeat_until OR OLD.starts_at IS NOT NEW.starts_at OR OLD.ends_at IS NOT NEW.ends_at OR OLD.reminder_minutes IS NOT NEW.reminder_minutes OR OLD.invite_sequence IS NOT NEW.invite_sequence OR OLD.event_sequence IS NOT NEW.event_sequence OR OLD.repeat_interval IS NOT NEW.repeat_interval OR OLD.repeat_weekday IS NOT NEW.repeat_weekday OR OLD.repeat_week IS NOT NEW.repeat_week OR OLD.updated_at IS NOT NEW.updated_at OR OLD.rrule IS NOT NEW.rrule OR OLD.recurrence_id IS NOT NEW.recurrence_id OR OLD.dav_object_id IS NOT NEW.dav_object_id OR OLD.all_day IS NOT NEW.all_day OR OLD.uid IS NOT NEW.uid OR OLD.organizer IS NOT NEW.organizer OR OLD.privacy IS NOT NEW.privacy OR OLD.event_status IS NOT NEW.event_status OR OLD.participants IS NOT NEW.participants OR OLD.alerts IS NOT NEW.alerts OR OLD.free_busy_status IS NOT NEW.free_busy_status OR OLD.invite_dtstamp IS NOT NEW.invite_dtstamp OR OLD.is_draft IS NOT NEW.is_draft OR OLD.use_default_alerts IS NOT NEW.use_default_alerts OR OLD.extra IS NOT NEW.extra OR OLD.calendar_id IS NOT NEW.calendar_id OR OLD.use_calendar_color IS NOT NEW.use_calendar_color BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || OLD.user_id, OLD.id, 'destroyed' WHERE OLD.user_id <> NEW.user_id AND (OLD.dav_object_id IS NULL OR OLD.dav_object_id = OLD.id);
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	VALUES ('cal:' || NEW.user_id, coalesce(NEW.dav_object_id, NEW.id), CASE WHEN OLD.user_id <> NEW.user_id AND (NEW.dav_object_id IS NULL OR NEW.dav_object_id = NEW.id) THEN 'created' ELSE 'updated' END);
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || OLD.user_id, coalesce(OLD.dav_object_id, OLD.id), 'updated'
	WHERE OLD.user_id = NEW.user_id AND coalesce(OLD.dav_object_id, OLD.id) <> coalesce(NEW.dav_object_id, NEW.id);
END;
--> statement-breakpoint
-- Calendar option changes log the calendar itself as updated.
CREATE TRIGGER `dav_changes_calendar_options_ai` AFTER INSERT ON `calendar_options` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	VALUES ('cal:' || NEW.user_id, NEW.collection_id, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_options_au` AFTER UPDATE ON `calendar_options`
WHEN OLD.collection_id IS NOT NEW.collection_id OR OLD.user_id IS NOT NEW.user_id OR OLD.is_visible IS NOT NEW.is_visible OR OLD.in_availability IS NOT NEW.in_availability OR OLD.is_default IS NOT NEW.is_default BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	VALUES ('cal:' || NEW.user_id, NEW.collection_id, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_options_ad` AFTER DELETE ON `calendar_options` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	VALUES ('cal:' || OLD.user_id, OLD.collection_id, 'updated');
END;
--> statement-breakpoint
-- A changed event colour or colour flag makes a stored body stale; PUT writes its new hash afterwards.
DROP TRIGGER IF EXISTS `dav_calendar_event_color_hash_au`;
--> statement-breakpoint
CREATE TRIGGER `dav_calendar_event_color_hash_au` AFTER UPDATE ON `calendar_events`
WHEN OLD.color IS NOT NEW.color OR OLD.use_calendar_color IS NOT NEW.use_calendar_color BEGIN
	UPDATE `dav_calendar_objects`
	SET `rows_hash` = ''
	WHERE `user_id` = NEW.user_id AND `id` = coalesce(NEW.dav_object_id, NEW.id);
END;
--> statement-breakpoint
-- Changing a calendar's own colour stales stored bodies that still carry a COLOR, and logs those events updated.
-- Bodies without a COLOR stay untouched, and events with their own colour keep theirs.
DROP TRIGGER IF EXISTS `dav_calendar_collection_color_hash_ai`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_calendar_collection_color_hash_au`;
--> statement-breakpoint
CREATE TRIGGER `dav_calendar_collection_color_hash_ai` AFTER INSERT ON `dav_collections`
WHEN NEW.kind = 'calendar' AND NEW.color IS NOT NULL BEGIN
	UPDATE `dav_calendar_objects`
	SET `rows_hash` = ''
	WHERE `user_id` = NEW.user_id
		AND `id` IN (
			SELECT obj.id FROM `dav_calendar_objects` obj
			JOIN `calendar_events` ev ON ev.id = obj.id AND ev.user_id = obj.user_id
			WHERE obj.user_id = NEW.user_id
				AND ev.use_calendar_color = 1
				AND UPPER(coalesce(obj.body, '')) LIKE '%COLOR:%'
				AND (ev.calendar_id = NEW.id OR (NEW.id = 'cal:' || NEW.user_id AND ev.calendar_id IS NULL))
		);
	INSERT INTO `dav_changes` (collection_id, object_key, change_type)
	SELECT 'cal:' || obj.user_id, obj.id, 'updated'
	FROM `dav_calendar_objects` obj
	JOIN `calendar_events` ev ON ev.id = obj.id AND ev.user_id = obj.user_id
	WHERE obj.user_id = NEW.user_id
		AND ev.use_calendar_color = 1
		AND UPPER(coalesce(obj.body, '')) LIKE '%COLOR:%'
		AND (ev.calendar_id = NEW.id OR (NEW.id = 'cal:' || NEW.user_id AND ev.calendar_id IS NULL));
END;
--> statement-breakpoint
CREATE TRIGGER `dav_calendar_collection_color_hash_au` AFTER UPDATE ON `dav_collections`
WHEN OLD.kind = 'calendar' AND NEW.kind = 'calendar' AND OLD.color IS NOT NEW.color BEGIN
	UPDATE `dav_calendar_objects`
	SET `rows_hash` = ''
	WHERE `user_id` = NEW.user_id
		AND `id` IN (
			SELECT obj.id FROM `dav_calendar_objects` obj
			JOIN `calendar_events` ev ON ev.id = obj.id AND ev.user_id = obj.user_id
			WHERE obj.user_id = NEW.user_id
				AND ev.use_calendar_color = 1
				AND UPPER(coalesce(obj.body, '')) LIKE '%COLOR:%'
				AND (ev.calendar_id = NEW.id OR (NEW.id = 'cal:' || NEW.user_id AND ev.calendar_id IS NULL))
		);
	INSERT INTO `dav_changes` (collection_id, object_key, change_type)
	SELECT 'cal:' || obj.user_id, obj.id, 'updated'
	FROM `dav_calendar_objects` obj
	JOIN `calendar_events` ev ON ev.id = obj.id AND ev.user_id = obj.user_id
	WHERE obj.user_id = NEW.user_id
		AND ev.use_calendar_color = 1
		AND UPPER(coalesce(obj.body, '')) LIKE '%COLOR:%'
		AND (ev.calendar_id = NEW.id OR (NEW.id = 'cal:' || NEW.user_id AND ev.calendar_id IS NULL));
END;
