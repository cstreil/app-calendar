-- JMAP calendars change triggers (WP6). The event triggers watch every column except last_reminded_start,
-- override/occurrence/notification rows log their parents/objects, and a users.time_zone change moves the
-- calendar collection row.
DROP TRIGGER IF EXISTS `dav_changes_calendar_events_ai`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_calendar_events_au`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_calendar_events_bd`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_calendar_events_ad`;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_events_ai` AFTER INSERT ON `calendar_events` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	VALUES ('cal:' || NEW.user_id, coalesce(NEW.dav_object_id, NEW.id), CASE WHEN NEW.dav_object_id IS NULL OR NEW.dav_object_id = NEW.id THEN 'created' ELSE 'updated' END);
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_events_au` AFTER UPDATE ON `calendar_events`
WHEN OLD.user_id <> NEW.user_id OR OLD.mailbox_id IS NOT NEW.mailbox_id OR OLD.title IS NOT NEW.title OR OLD.description IS NOT NEW.description OR OLD.location IS NOT NEW.location OR OLD.attendees IS NOT NEW.attendees OR OLD.color IS NOT NEW.color OR OLD.repeat IS NOT NEW.repeat OR OLD.repeat_days IS NOT NEW.repeat_days OR OLD.excluded_occurrences IS NOT NEW.excluded_occurrences OR OLD.time_zone IS NOT NEW.time_zone OR OLD.response_status IS NOT NEW.response_status OR OLD.invite_message_id IS NOT NEW.invite_message_id OR OLD.invite_sender IS NOT NEW.invite_sender OR OLD.attendee_responses IS NOT NEW.attendee_responses OR OLD.repeat_anchor_day IS NOT NEW.repeat_anchor_day OR OLD.repeat_until IS NOT NEW.repeat_until OR OLD.starts_at IS NOT NEW.starts_at OR OLD.ends_at IS NOT NEW.ends_at OR OLD.reminder_minutes IS NOT NEW.reminder_minutes OR OLD.invite_sequence IS NOT NEW.invite_sequence OR OLD.event_sequence IS NOT NEW.event_sequence OR OLD.repeat_interval IS NOT NEW.repeat_interval OR OLD.repeat_weekday IS NOT NEW.repeat_weekday OR OLD.repeat_week IS NOT NEW.repeat_week OR OLD.updated_at IS NOT NEW.updated_at OR OLD.rrule IS NOT NEW.rrule OR OLD.recurrence_id IS NOT NEW.recurrence_id OR OLD.dav_object_id IS NOT NEW.dav_object_id OR OLD.all_day IS NOT NEW.all_day OR OLD.uid IS NOT NEW.uid OR OLD.organizer IS NOT NEW.organizer OR OLD.privacy IS NOT NEW.privacy OR OLD.event_status IS NOT NEW.event_status OR OLD.participants IS NOT NEW.participants OR OLD.alerts IS NOT NEW.alerts OR OLD.free_busy_status IS NOT NEW.free_busy_status OR OLD.invite_dtstamp IS NOT NEW.invite_dtstamp OR OLD.is_draft IS NOT NEW.is_draft OR OLD.use_default_alerts IS NOT NEW.use_default_alerts OR OLD.extra IS NOT NEW.extra BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || OLD.user_id, OLD.id, 'destroyed' WHERE OLD.user_id <> NEW.user_id AND (OLD.dav_object_id IS NULL OR OLD.dav_object_id = OLD.id);
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	VALUES ('cal:' || NEW.user_id, coalesce(NEW.dav_object_id, NEW.id), CASE WHEN OLD.user_id <> NEW.user_id AND (NEW.dav_object_id IS NULL OR NEW.dav_object_id = NEW.id) THEN 'created' ELSE 'updated' END);
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || OLD.user_id, coalesce(OLD.dav_object_id, OLD.id), 'updated'
	WHERE OLD.user_id = NEW.user_id AND coalesce(OLD.dav_object_id, OLD.id) <> coalesce(NEW.dav_object_id, NEW.id);
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_events_bd` BEFORE DELETE ON `calendar_events` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type, resource_name)
	SELECT 'cal:' || OLD.user_id, OLD.id, 'destroyed', (SELECT name FROM dav_calendar_objects WHERE id = OLD.id) WHERE OLD.dav_object_id IS NULL OR OLD.dav_object_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_events_ad` AFTER DELETE ON `calendar_events` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || OLD.user_id, OLD.dav_object_id, 'updated'
	WHERE OLD.dav_object_id <> OLD.id AND EXISTS (SELECT 1 FROM calendar_events WHERE id = OLD.dav_object_id);
END;
--> statement-breakpoint
-- Override and per-occurrence rows log their parent master as updated (fallback for writers that did not touch it).
DROP TRIGGER IF EXISTS `dav_changes_calendar_event_overrides_ai`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_calendar_event_overrides_au`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_calendar_event_overrides_ad`;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_event_overrides_ai` AFTER INSERT ON `calendar_event_overrides` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = NEW.event_id;
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_event_overrides_au` AFTER UPDATE ON `calendar_event_overrides` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = NEW.event_id;
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE OLD.event_id <> NEW.event_id AND e.id = OLD.event_id;
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_event_overrides_ad` AFTER DELETE ON `calendar_event_overrides` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = OLD.event_id;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_calendar_occurrence_responses_ai`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_calendar_occurrence_responses_au`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_calendar_occurrence_responses_ad`;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_occurrence_responses_ai` AFTER INSERT ON `calendar_occurrence_responses` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = NEW.event_id;
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_occurrence_responses_au` AFTER UPDATE ON `calendar_occurrence_responses` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = NEW.event_id;
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE OLD.event_id <> NEW.event_id AND e.id = OLD.event_id;
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_occurrence_responses_ad` AFTER DELETE ON `calendar_occurrence_responses` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = OLD.event_id;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_calendar_event_notifications_ai`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_calendar_event_notifications_au`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_calendar_event_notifications_ad`;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_event_notifications_ai` AFTER INSERT ON `calendar_event_notifications` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES ('cal:' || NEW.user_id, NEW.id, 'created');
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_event_notifications_au` AFTER UPDATE ON `calendar_event_notifications` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES ('cal:' || NEW.user_id, NEW.id, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_calendar_event_notifications_ad` AFTER DELETE ON `calendar_event_notifications` BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES ('cal:' || OLD.user_id, OLD.id, 'destroyed');
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `dav_changes_users_time_zone_au`;
--> statement-breakpoint
CREATE TRIGGER `dav_changes_users_time_zone_au` AFTER UPDATE OF time_zone ON users
WHEN OLD.time_zone IS NOT NEW.time_zone BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES ('cal:' || NEW.id, 'cal:' || NEW.id, 'updated');
END;
