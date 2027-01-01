-- Several calendars per person: events belong to a calendar collection, keep an optional own colour, and per-calendar
-- options live in calendar_options. The colour backfill runs before the update trigger knows the new columns, so it
-- writes no change rows. Backup decision: calendar_options is listed in the calendar mailflare.tables and restored
-- after dav_collections. The SQLite twin is 0005_multiple_calendars.
ALTER TABLE "calendar_events" ADD COLUMN "calendar_id" text;
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "use_calendar_color" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
-- Blue (the legacy default) and #2563eb mean "use the calendar's colour"; every other stored colour was chosen.
UPDATE "calendar_events"
SET "use_calendar_color" = false
WHERE lower(btrim("color")) NOT IN ('blue', '#2563eb');
--> statement-breakpoint
CREATE TABLE "calendar_options" (
	"collection_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"is_visible" boolean DEFAULT true NOT NULL,
	"in_availability" boolean DEFAULT true NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "calendar_options" ADD CONSTRAINT "calendar_options_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "calendar_options_user_idx" ON "calendar_options" USING btree ("user_id");
--> statement-breakpoint
-- The event update trigger now also fires when the calendar or the colour flag changes.
DROP TRIGGER IF EXISTS dav_changes_calendar_events_au ON calendar_events;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_events_au AFTER UPDATE ON calendar_events
FOR EACH ROW WHEN (OLD.user_id <> NEW.user_id OR (OLD.mailbox_id, OLD.title, OLD.description, OLD.location, OLD.attendees, OLD.color, OLD.repeat, OLD.repeat_days, OLD.excluded_occurrences, OLD.time_zone, OLD.response_status, OLD.invite_message_id, OLD.invite_sender, OLD.attendee_responses, OLD.repeat_anchor_day, OLD.repeat_until, OLD.starts_at, OLD.ends_at, OLD.reminder_minutes, OLD.invite_sequence, OLD.event_sequence, OLD.repeat_interval, OLD.repeat_weekday, OLD.repeat_week, OLD.updated_at, OLD.rrule, OLD.recurrence_id, OLD.dav_object_id, OLD.all_day, OLD.uid, OLD.organizer, OLD.privacy, OLD.event_status, OLD.participants, OLD.alerts, OLD.free_busy_status, OLD.invite_dtstamp, OLD.is_draft, OLD.use_default_alerts, OLD.extra, OLD.calendar_id, OLD.use_calendar_color) IS DISTINCT FROM (NEW.mailbox_id, NEW.title, NEW.description, NEW.location, NEW.attendees, NEW.color, NEW.repeat, NEW.repeat_days, NEW.excluded_occurrences, NEW.time_zone, NEW.response_status, NEW.invite_message_id, NEW.invite_sender, NEW.attendee_responses, NEW.repeat_anchor_day, NEW.repeat_until, NEW.starts_at, NEW.ends_at, NEW.reminder_minutes, NEW.invite_sequence, NEW.event_sequence, NEW.repeat_interval, NEW.repeat_weekday, NEW.repeat_week, NEW.updated_at, NEW.rrule, NEW.recurrence_id, NEW.dav_object_id, NEW.all_day, NEW.uid, NEW.organizer, NEW.privacy, NEW.event_status, NEW.participants, NEW.alerts, NEW.free_busy_status, NEW.invite_dtstamp, NEW.is_draft, NEW.use_default_alerts, NEW.extra, NEW.calendar_id, NEW.use_calendar_color)) EXECUTE FUNCTION mailflare_dav_calendar_changed();
--> statement-breakpoint
-- Calendar option changes log the calendar itself as updated.
CREATE OR REPLACE FUNCTION mailflare_calendar_options_changed() RETURNS trigger AS $$
BEGIN
	IF TG_OP = 'DELETE' THEN
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES ('cal:' || OLD.user_id, OLD.collection_id, 'updated');
	ELSE
		INSERT INTO dav_changes (collection_id, object_key, change_type) VALUES ('cal:' || NEW.user_id, NEW.collection_id, 'updated');
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_options_ai ON calendar_options;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_options_au ON calendar_options;
--> statement-breakpoint
DROP TRIGGER IF EXISTS dav_changes_calendar_options_ad ON calendar_options;
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_options_ai AFTER INSERT ON calendar_options
FOR EACH ROW EXECUTE FUNCTION mailflare_calendar_options_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_options_au AFTER UPDATE ON calendar_options
FOR EACH ROW WHEN ((OLD.collection_id, OLD.user_id, OLD.is_visible, OLD.in_availability, OLD.is_default) IS DISTINCT FROM (NEW.collection_id, NEW.user_id, NEW.is_visible, NEW.in_availability, NEW.is_default)) EXECUTE FUNCTION mailflare_calendar_options_changed();
--> statement-breakpoint
CREATE TRIGGER dav_changes_calendar_options_ad AFTER DELETE ON calendar_options
FOR EACH ROW EXECUTE FUNCTION mailflare_calendar_options_changed();
