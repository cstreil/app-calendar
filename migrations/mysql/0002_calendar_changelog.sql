-- JMAP calendars change triggers (WP6). The event triggers watch every column except last_reminded_start,
-- override/occurrence/notification rows log their parents/objects, and a users.time_zone change moves the
-- calendar collection row.
DROP TRIGGER IF EXISTS dav_changes_calendar_events_ai;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_events_au;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_events_bd;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_events_ad;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_events_ai AFTER INSERT ON calendar_events FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (CONCAT('cal:', NEW.user_id), COALESCE(NEW.dav_object_id, NEW.id), CASE WHEN NEW.dav_object_id IS NULL OR CAST(NEW.dav_object_id AS BINARY) = CAST(NEW.id AS BINARY) THEN 'created' ELSE 'updated' END);
END;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_events_au AFTER UPDATE ON calendar_events FOR EACH ROW
BEGIN
	IF NOT (CAST(OLD.user_id AS BINARY) <=> CAST(NEW.user_id AS BINARY)) OR NOT (CAST(OLD.mailbox_id AS BINARY) <=> CAST(NEW.mailbox_id AS BINARY) AND CAST(OLD.title AS BINARY) <=> CAST(NEW.title AS BINARY) AND CAST(OLD.description AS BINARY) <=> CAST(NEW.description AS BINARY) AND CAST(OLD.location AS BINARY) <=> CAST(NEW.location AS BINARY) AND CAST(OLD.attendees AS BINARY) <=> CAST(NEW.attendees AS BINARY) AND CAST(OLD.color AS BINARY) <=> CAST(NEW.color AS BINARY) AND CAST(OLD.`repeat` AS BINARY) <=> CAST(NEW.`repeat` AS BINARY) AND CAST(OLD.repeat_days AS BINARY) <=> CAST(NEW.repeat_days AS BINARY) AND CAST(OLD.excluded_occurrences AS BINARY) <=> CAST(NEW.excluded_occurrences AS BINARY) AND CAST(OLD.time_zone AS BINARY) <=> CAST(NEW.time_zone AS BINARY) AND CAST(OLD.response_status AS BINARY) <=> CAST(NEW.response_status AS BINARY) AND CAST(OLD.invite_message_id AS BINARY) <=> CAST(NEW.invite_message_id AS BINARY) AND CAST(OLD.invite_sender AS BINARY) <=> CAST(NEW.invite_sender AS BINARY) AND CAST(OLD.attendee_responses AS BINARY) <=> CAST(NEW.attendee_responses AS BINARY) AND OLD.repeat_anchor_day <=> NEW.repeat_anchor_day AND OLD.repeat_until <=> NEW.repeat_until AND OLD.starts_at <=> NEW.starts_at AND OLD.ends_at <=> NEW.ends_at AND OLD.reminder_minutes <=> NEW.reminder_minutes AND OLD.invite_sequence <=> NEW.invite_sequence AND OLD.event_sequence <=> NEW.event_sequence AND OLD.repeat_interval <=> NEW.repeat_interval AND OLD.repeat_weekday <=> NEW.repeat_weekday AND OLD.repeat_week <=> NEW.repeat_week AND OLD.updated_at <=> NEW.updated_at AND CAST(OLD.rrule AS BINARY) <=> CAST(NEW.rrule AS BINARY) AND OLD.recurrence_id <=> NEW.recurrence_id AND CAST(OLD.dav_object_id AS BINARY) <=> CAST(NEW.dav_object_id AS BINARY) AND OLD.all_day <=> NEW.all_day AND CAST(OLD.uid AS BINARY) <=> CAST(NEW.uid AS BINARY) AND CAST(OLD.organizer AS BINARY) <=> CAST(NEW.organizer AS BINARY) AND CAST(OLD.privacy AS BINARY) <=> CAST(NEW.privacy AS BINARY) AND CAST(OLD.event_status AS BINARY) <=> CAST(NEW.event_status AS BINARY) AND CAST(OLD.participants AS BINARY) <=> CAST(NEW.participants AS BINARY) AND CAST(OLD.alerts AS BINARY) <=> CAST(NEW.alerts AS BINARY) AND CAST(OLD.free_busy_status AS BINARY) <=> CAST(NEW.free_busy_status AS BINARY) AND OLD.invite_dtstamp <=> NEW.invite_dtstamp AND OLD.is_draft <=> NEW.is_draft AND OLD.use_default_alerts <=> NEW.use_default_alerts AND CAST(OLD.extra AS BINARY) <=> CAST(NEW.extra AS BINARY)) THEN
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
CREATE TRIGGER dav_changes_calendar_events_bd BEFORE DELETE ON calendar_events FOR EACH ROW
BEGIN
	IF OLD.dav_object_id IS NULL OR CAST(OLD.dav_object_id AS BINARY) = CAST(OLD.id AS BINARY) THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type, resource_name) VALUES (CONCAT('cal:', OLD.user_id), OLD.id, 'destroyed', (SELECT name FROM dav_calendar_objects WHERE id = OLD.id));
	END IF;
END;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_events_ad AFTER DELETE ON calendar_events FOR EACH ROW
BEGIN
	IF OLD.dav_object_id IS NOT NULL AND CAST(OLD.dav_object_id AS BINARY) <> CAST(OLD.id AS BINARY) AND EXISTS (SELECT 1 FROM calendar_events WHERE id = OLD.dav_object_id) THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (CONCAT('cal:', OLD.user_id), OLD.dav_object_id, 'updated');
	END IF;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_event_overrides_ai;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_event_overrides_au;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_event_overrides_ad;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_event_overrides_ai AFTER INSERT ON calendar_event_overrides FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT CONCAT('cal:', e.user_id), e.id, 'updated' FROM calendar_events e WHERE e.id = NEW.event_id;
END;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_event_overrides_au AFTER UPDATE ON calendar_event_overrides FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT CONCAT('cal:', e.user_id), e.id, 'updated' FROM calendar_events e WHERE e.id = NEW.event_id;
	IF NOT (CAST(OLD.event_id AS BINARY) <=> CAST(NEW.event_id AS BINARY)) THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		SELECT CONCAT('cal:', e.user_id), e.id, 'updated' FROM calendar_events e WHERE e.id = OLD.event_id;
	END IF;
END;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_event_overrides_ad AFTER DELETE ON calendar_event_overrides FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT CONCAT('cal:', e.user_id), e.id, 'updated' FROM calendar_events e WHERE e.id = OLD.event_id;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_occurrence_responses_ai;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_occurrence_responses_au;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_occurrence_responses_ad;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_occurrence_responses_ai AFTER INSERT ON calendar_occurrence_responses FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT CONCAT('cal:', e.user_id), e.id, 'updated' FROM calendar_events e WHERE e.id = NEW.event_id;
END;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_occurrence_responses_au AFTER UPDATE ON calendar_occurrence_responses FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT CONCAT('cal:', e.user_id), e.id, 'updated' FROM calendar_events e WHERE e.id = NEW.event_id;
	IF NOT (CAST(OLD.event_id AS BINARY) <=> CAST(NEW.event_id AS BINARY)) THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type)
		SELECT CONCAT('cal:', e.user_id), e.id, 'updated' FROM calendar_events e WHERE e.id = OLD.event_id;
	END IF;
END;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_occurrence_responses_ad AFTER DELETE ON calendar_occurrence_responses FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type)
	SELECT CONCAT('cal:', e.user_id), e.id, 'updated' FROM calendar_events e WHERE e.id = OLD.event_id;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_event_notifications_ai;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_event_notifications_au;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_event_notifications_ad;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_event_notifications_ai AFTER INSERT ON calendar_event_notifications FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (CONCAT('cal:', NEW.user_id), NEW.id, 'created');
END;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_event_notifications_au AFTER UPDATE ON calendar_event_notifications FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (CONCAT('cal:', NEW.user_id), NEW.id, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_event_notifications_ad AFTER DELETE ON calendar_event_notifications FOR EACH ROW
BEGIN
	INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (CONCAT('cal:', OLD.user_id), OLD.id, 'destroyed');
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_users_time_zone_au;
--> statement-breakpoint
CREATE TRIGGER dav_changes_users_time_zone_au AFTER UPDATE ON users FOR EACH ROW
BEGIN
	IF NOT (CAST(OLD.time_zone AS BINARY) <=> CAST(NEW.time_zone AS BINARY)) THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES (CONCAT('cal:', NEW.id), CONCAT('cal:', NEW.id), 'updated');
	END IF;
END;
