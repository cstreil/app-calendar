-- Several calendars per person: events belong to a calendar collection, keep an optional own colour, and per-calendar
-- options live in calendar_options. The colour backfill runs before the update trigger knows the new columns, so it
-- writes no change rows. Backup decision: calendar_options is listed in the calendar mailflare.tables and restored
-- after dav_collections. The SQLite twin is 0005_multiple_calendars.
ALTER TABLE `calendar_events` ADD `calendar_id` longtext;
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `use_calendar_color` boolean DEFAULT true NOT NULL;
--> statement-breakpoint
-- Blue (the legacy default) and #2563eb mean "use the calendar's colour"; every other stored colour was chosen.
UPDATE `calendar_events`
SET `use_calendar_color` = false
WHERE LOWER(TRIM(`color`)) NOT IN ('blue', '#2563eb');
--> statement-breakpoint
CREATE TABLE `calendar_options` (
	`collection_id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`is_visible` boolean NOT NULL DEFAULT true,
	`in_availability` boolean NOT NULL DEFAULT true,
	`is_default` boolean NOT NULL DEFAULT false,
	CONSTRAINT `calendar_options_collection_id` PRIMARY KEY(`collection_id`)
);
--> statement-breakpoint
ALTER TABLE `calendar_options` ADD CONSTRAINT `calendar_options_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `calendar_options_user_idx` ON `calendar_options` (`user_id`);
--> statement-breakpoint
-- The event update trigger now also fires when the calendar or the colour flag changes.
DROP TRIGGER IF EXISTS dav_changes_calendar_events_au;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_events_au AFTER UPDATE ON calendar_events FOR EACH ROW
BEGIN
	IF NOT (CAST(OLD.user_id AS BINARY) <=> CAST(NEW.user_id AS BINARY)) OR NOT (CAST(OLD.mailbox_id AS BINARY) <=> CAST(NEW.mailbox_id AS BINARY) AND CAST(OLD.title AS BINARY) <=> CAST(NEW.title AS BINARY) AND CAST(OLD.description AS BINARY) <=> CAST(NEW.description AS BINARY) AND CAST(OLD.location AS BINARY) <=> CAST(NEW.location AS BINARY) AND CAST(OLD.attendees AS BINARY) <=> CAST(NEW.attendees AS BINARY) AND CAST(OLD.color AS BINARY) <=> CAST(NEW.color AS BINARY) AND CAST(OLD.`repeat` AS BINARY) <=> CAST(NEW.`repeat` AS BINARY) AND CAST(OLD.repeat_days AS BINARY) <=> CAST(NEW.repeat_days AS BINARY) AND CAST(OLD.excluded_occurrences AS BINARY) <=> CAST(NEW.excluded_occurrences AS BINARY) AND CAST(OLD.time_zone AS BINARY) <=> CAST(NEW.time_zone AS BINARY) AND CAST(OLD.response_status AS BINARY) <=> CAST(NEW.response_status AS BINARY) AND CAST(OLD.invite_message_id AS BINARY) <=> CAST(NEW.invite_message_id AS BINARY) AND CAST(OLD.invite_sender AS BINARY) <=> CAST(NEW.invite_sender AS BINARY) AND CAST(OLD.attendee_responses AS BINARY) <=> CAST(NEW.attendee_responses AS BINARY) AND OLD.repeat_anchor_day <=> NEW.repeat_anchor_day AND OLD.repeat_until <=> NEW.repeat_until AND OLD.starts_at <=> NEW.starts_at AND OLD.ends_at <=> NEW.ends_at AND OLD.reminder_minutes <=> NEW.reminder_minutes AND OLD.invite_sequence <=> NEW.invite_sequence AND OLD.event_sequence <=> NEW.event_sequence AND OLD.repeat_interval <=> NEW.repeat_interval AND OLD.repeat_weekday <=> NEW.repeat_weekday AND OLD.repeat_week <=> NEW.repeat_week AND OLD.updated_at <=> NEW.updated_at AND CAST(OLD.rrule AS BINARY) <=> CAST(NEW.rrule AS BINARY) AND OLD.recurrence_id <=> NEW.recurrence_id AND CAST(OLD.dav_object_id AS BINARY) <=> CAST(NEW.dav_object_id AS BINARY) AND OLD.all_day <=> NEW.all_day AND CAST(OLD.uid AS BINARY) <=> CAST(NEW.uid AS BINARY) AND CAST(OLD.organizer AS BINARY) <=> CAST(NEW.organizer AS BINARY) AND CAST(OLD.privacy AS BINARY) <=> CAST(NEW.privacy AS BINARY) AND CAST(OLD.event_status AS BINARY) <=> CAST(NEW.event_status AS BINARY) AND CAST(OLD.participants AS BINARY) <=> CAST(NEW.participants AS BINARY) AND CAST(OLD.alerts AS BINARY) <=> CAST(NEW.alerts AS BINARY) AND CAST(OLD.free_busy_status AS BINARY) <=> CAST(NEW.free_busy_status AS BINARY) AND OLD.invite_dtstamp <=> NEW.invite_dtstamp AND OLD.is_draft <=> NEW.is_draft AND OLD.use_default_alerts <=> NEW.use_default_alerts AND CAST(OLD.extra AS BINARY) <=> CAST(NEW.extra AS BINARY) AND CAST(OLD.calendar_id AS BINARY) <=> CAST(NEW.calendar_id AS BINARY) AND OLD.use_calendar_color <=> NEW.use_calendar_color) THEN
		IF NOT (CAST(OLD.user_id AS BINARY) <=> CAST(NEW.user_id AS BINARY)) AND (OLD.dav_object_id IS NULL OR CAST(OLD.dav_object_id AS BINARY) = CAST(OLD.id AS BINARY)) THEN
			INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (CONCAT('cal:', OLD.user_id), OLD.id, 'destroyed');
		END IF;
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (CONCAT('cal:', NEW.user_id), COALESCE(NEW.dav_object_id, NEW.id), CASE WHEN NOT (CAST(OLD.user_id AS BINARY) <=> CAST(NEW.user_id AS BINARY)) AND (NEW.dav_object_id IS NULL OR CAST(NEW.dav_object_id AS BINARY) = CAST(NEW.id AS BINARY)) THEN 'created' ELSE 'updated' END);
		IF CAST(OLD.user_id AS BINARY) <=> CAST(NEW.user_id AS BINARY) AND NOT (CAST(COALESCE(OLD.dav_object_id, OLD.id) AS BINARY) <=> CAST(COALESCE(NEW.dav_object_id, NEW.id) AS BINARY)) THEN
			INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (CONCAT('cal:', OLD.user_id), COALESCE(OLD.dav_object_id, OLD.id), 'updated');
		END IF;
	END IF;
END;
--> statement-breakpoint
-- Calendar option changes log the calendar itself as updated.
CREATE TRIGGER dav_changes_calendar_options_ai AFTER INSERT ON calendar_options FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (CONCAT('cal:', NEW.user_id), NEW.collection_id, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_options_au AFTER UPDATE ON calendar_options FOR EACH ROW
BEGIN
	IF NOT (CAST(OLD.collection_id AS BINARY) <=> CAST(NEW.collection_id AS BINARY) AND CAST(OLD.user_id AS BINARY) <=> CAST(NEW.user_id AS BINARY) AND OLD.is_visible <=> NEW.is_visible AND OLD.in_availability <=> NEW.in_availability AND OLD.is_default <=> NEW.is_default) THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (CONCAT('cal:', NEW.user_id), NEW.collection_id, 'updated');
	END IF;
END;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_options_ad AFTER DELETE ON calendar_options FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (CONCAT('cal:', OLD.user_id), OLD.collection_id, 'updated');
END;
--> statement-breakpoint
-- A changed event colour or colour flag makes a stored body stale; PUT writes its new hash afterwards.
DROP TRIGGER IF EXISTS dav_calendar_event_color_hash_au;
--> statement-breakpoint
CREATE TRIGGER dav_calendar_event_color_hash_au AFTER UPDATE ON calendar_events FOR EACH ROW
BEGIN
	IF NOT (CAST(OLD.color AS BINARY) <=> CAST(NEW.color AS BINARY)) OR NOT (OLD.use_calendar_color <=> NEW.use_calendar_color) THEN
		UPDATE dav_calendar_objects
		SET rows_hash = ''
		WHERE CAST(user_id AS BINARY) = CAST(NEW.user_id AS BINARY)
			AND CAST(id AS BINARY) = CAST(COALESCE(NEW.dav_object_id, NEW.id) AS BINARY);
	END IF;
END;
--> statement-breakpoint
-- Changing a calendar's own colour stales stored bodies that still carry a COLOR, and logs those events updated.
-- Bodies without a COLOR stay untouched, and events with their own colour keep theirs.
DROP TRIGGER IF EXISTS dav_calendar_collection_color_hash_ai;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_calendar_collection_color_hash_au;
--> statement-breakpoint
CREATE TRIGGER dav_calendar_collection_color_hash_ai AFTER INSERT ON dav_collections FOR EACH ROW
BEGIN
	IF NEW.kind = 'calendar' AND NEW.color IS NOT NULL THEN
		UPDATE dav_calendar_objects obj
		JOIN calendar_events ev ON ev.id = obj.id AND ev.user_id = obj.user_id
		SET obj.rows_hash = ''
		WHERE CAST(obj.user_id AS BINARY) = CAST(NEW.user_id AS BINARY)
			AND ev.use_calendar_color = 1
			AND UPPER(COALESCE(obj.body, '')) LIKE '%COLOR:%'
			AND (CAST(ev.calendar_id AS BINARY) = CAST(NEW.id AS BINARY) OR (CAST(NEW.id AS BINARY) = CAST(CONCAT('cal:', NEW.user_id) AS BINARY) AND ev.calendar_id IS NULL));
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		SELECT CONCAT('cal:', obj.user_id), obj.id, 'updated'
		FROM dav_calendar_objects obj
		JOIN calendar_events ev ON ev.id = obj.id AND ev.user_id = obj.user_id
		WHERE CAST(obj.user_id AS BINARY) = CAST(NEW.user_id AS BINARY)
			AND ev.use_calendar_color = 1
			AND UPPER(COALESCE(obj.body, '')) LIKE '%COLOR:%'
			AND (CAST(ev.calendar_id AS BINARY) = CAST(NEW.id AS BINARY) OR (CAST(NEW.id AS BINARY) = CAST(CONCAT('cal:', NEW.user_id) AS BINARY) AND ev.calendar_id IS NULL));
	END IF;
END;
--> statement-breakpoint
CREATE TRIGGER dav_calendar_collection_color_hash_au AFTER UPDATE ON dav_collections FOR EACH ROW
BEGIN
	IF OLD.kind = 'calendar' AND NEW.kind = 'calendar' AND NOT (CAST(OLD.color AS BINARY) <=> CAST(NEW.color AS BINARY)) THEN
		UPDATE dav_calendar_objects obj
		JOIN calendar_events ev ON ev.id = obj.id AND ev.user_id = obj.user_id
		SET obj.rows_hash = ''
		WHERE CAST(obj.user_id AS BINARY) = CAST(NEW.user_id AS BINARY)
			AND ev.use_calendar_color = 1
			AND UPPER(COALESCE(obj.body, '')) LIKE '%COLOR:%'
			AND (CAST(ev.calendar_id AS BINARY) = CAST(NEW.id AS BINARY) OR (CAST(NEW.id AS BINARY) = CAST(CONCAT('cal:', NEW.user_id) AS BINARY) AND ev.calendar_id IS NULL));
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		SELECT CONCAT('cal:', obj.user_id), obj.id, 'updated'
		FROM dav_calendar_objects obj
		JOIN calendar_events ev ON ev.id = obj.id AND ev.user_id = obj.user_id
		WHERE CAST(obj.user_id AS BINARY) = CAST(NEW.user_id AS BINARY)
			AND ev.use_calendar_color = 1
			AND UPPER(COALESCE(obj.body, '')) LIKE '%COLOR:%'
			AND (CAST(ev.calendar_id AS BINARY) = CAST(NEW.id AS BINARY) OR (CAST(NEW.id AS BINARY) = CAST(CONCAT('cal:', NEW.user_id) AS BINARY) AND ev.calendar_id IS NULL));
	END IF;
END;
