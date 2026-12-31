-- JMAP calendars change triggers (WP6). The event triggers watch every column except last_reminded_start,
-- override/occurrence/notification rows log their parents/objects, and a users.time_zone change moves the
-- calendar collection row.
DROP TRIGGER IF EXISTS dav_changes_calendar_events_ai ON calendar_events;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_events_au ON calendar_events;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_events_bd ON calendar_events;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_events_ad ON calendar_events;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_events_ai AFTER INSERT ON calendar_events
FOR EACH ROW EXECUTE FUNCTION mailflare_dav_calendar_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_events_au AFTER UPDATE ON calendar_events
FOR EACH ROW WHEN (OLD.user_id <> NEW.user_id OR (OLD.mailbox_id, OLD.title, OLD.description, OLD.location, OLD.attendees, OLD.color, OLD.repeat, OLD.repeat_days, OLD.excluded_occurrences, OLD.time_zone, OLD.response_status, OLD.invite_message_id, OLD.invite_sender, OLD.attendee_responses, OLD.repeat_anchor_day, OLD.repeat_until, OLD.starts_at, OLD.ends_at, OLD.reminder_minutes, OLD.invite_sequence, OLD.event_sequence, OLD.repeat_interval, OLD.repeat_weekday, OLD.repeat_week, OLD.updated_at, OLD.rrule, OLD.recurrence_id, OLD.dav_object_id, OLD.all_day, OLD.uid, OLD.organizer, OLD.privacy, OLD.event_status, OLD.participants, OLD.alerts, OLD.free_busy_status, OLD.invite_dtstamp, OLD.is_draft, OLD.use_default_alerts, OLD.extra) IS DISTINCT FROM (NEW.mailbox_id, NEW.title, NEW.description, NEW.location, NEW.attendees, NEW.color, NEW.repeat, NEW.repeat_days, NEW.excluded_occurrences, NEW.time_zone, NEW.response_status, NEW.invite_message_id, NEW.invite_sender, NEW.attendee_responses, NEW.repeat_anchor_day, NEW.repeat_until, NEW.starts_at, NEW.ends_at, NEW.reminder_minutes, NEW.invite_sequence, NEW.event_sequence, NEW.repeat_interval, NEW.repeat_weekday, NEW.repeat_week, NEW.updated_at, NEW.rrule, NEW.recurrence_id, NEW.dav_object_id, NEW.all_day, NEW.uid, NEW.organizer, NEW.privacy, NEW.event_status, NEW.participants, NEW.alerts, NEW.free_busy_status, NEW.invite_dtstamp, NEW.is_draft, NEW.use_default_alerts, NEW.extra)) EXECUTE FUNCTION mailflare_dav_calendar_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_events_bd BEFORE DELETE ON calendar_events
FOR EACH ROW EXECUTE FUNCTION mailflare_dav_calendar_deleting();
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_events_ad AFTER DELETE ON calendar_events
FOR EACH ROW EXECUTE FUNCTION mailflare_dav_calendar_changed();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION mailflare_calendar_override_changed() RETURNS trigger AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = NEW.event_id;
	ELSIF TG_OP = 'UPDATE' THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = NEW.event_id;
		IF OLD.event_id IS DISTINCT FROM NEW.event_id THEN
			INSERT INTO dav_changes (collection_id, object_key, change_type)
			SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = OLD.event_id;
		END IF;
	ELSE
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = OLD.event_id;
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_event_overrides_ai ON calendar_event_overrides;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_event_overrides_au ON calendar_event_overrides;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_event_overrides_ad ON calendar_event_overrides;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_event_overrides_ai AFTER INSERT ON calendar_event_overrides
FOR EACH ROW EXECUTE FUNCTION mailflare_calendar_override_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_event_overrides_au AFTER UPDATE ON calendar_event_overrides
FOR EACH ROW EXECUTE FUNCTION mailflare_calendar_override_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_event_overrides_ad AFTER DELETE ON calendar_event_overrides
FOR EACH ROW EXECUTE FUNCTION mailflare_calendar_override_changed();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION mailflare_calendar_occurrence_response_changed() RETURNS trigger AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = NEW.event_id;
	ELSIF TG_OP = 'UPDATE' THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = NEW.event_id;
		IF OLD.event_id IS DISTINCT FROM NEW.event_id THEN
			INSERT INTO dav_changes (collection_id, object_key, change_type)
			SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = OLD.event_id;
		END IF;
	ELSE
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		SELECT 'cal:' || e.user_id, e.id, 'updated' FROM calendar_events e WHERE e.id = OLD.event_id;
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_occurrence_responses_ai ON calendar_occurrence_responses;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_occurrence_responses_au ON calendar_occurrence_responses;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_occurrence_responses_ad ON calendar_occurrence_responses;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_occurrence_responses_ai AFTER INSERT ON calendar_occurrence_responses
FOR EACH ROW EXECUTE FUNCTION mailflare_calendar_occurrence_response_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_occurrence_responses_au AFTER UPDATE ON calendar_occurrence_responses
FOR EACH ROW EXECUTE FUNCTION mailflare_calendar_occurrence_response_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_occurrence_responses_ad AFTER DELETE ON calendar_occurrence_responses
FOR EACH ROW EXECUTE FUNCTION mailflare_calendar_occurrence_response_changed();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION mailflare_calendar_notification_changed() RETURNS trigger AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES ('cal:' || NEW.user_id, NEW.id, 'created');
	ELSIF TG_OP = 'UPDATE' THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES ('cal:' || NEW.user_id, NEW.id, 'updated');
	ELSE
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES ('cal:' || OLD.user_id, OLD.id, 'destroyed');
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_event_notifications_ai ON calendar_event_notifications;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_event_notifications_au ON calendar_event_notifications;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_event_notifications_ad ON calendar_event_notifications;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_event_notifications_ai AFTER INSERT ON calendar_event_notifications
FOR EACH ROW EXECUTE FUNCTION mailflare_calendar_notification_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_event_notifications_au AFTER UPDATE ON calendar_event_notifications
FOR EACH ROW EXECUTE FUNCTION mailflare_calendar_notification_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_event_notifications_ad AFTER DELETE ON calendar_event_notifications
FOR EACH ROW EXECUTE FUNCTION mailflare_calendar_notification_changed();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION mailflare_calendar_user_timezone_changed() RETURNS trigger AS $$
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	VALUES ('cal:' || NEW.id, 'cal:' || NEW.id, 'updated');
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_users_time_zone_au ON users;
--> statement-breakpoint
CREATE TRIGGER dav_changes_users_time_zone_au AFTER UPDATE ON users
FOR EACH ROW WHEN (OLD.time_zone IS DISTINCT FROM NEW.time_zone)
EXECUTE FUNCTION mailflare_calendar_user_timezone_changed();
