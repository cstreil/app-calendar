-- JMAP calendars schema (WP2): nullable columns on calendar_events, a unique uid per user, and the notification/outbox tables.
ALTER TABLE "calendar_events" ADD COLUMN "uid" text;
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "organizer" text;
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "privacy" text;
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "event_status" text;
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "participants" text;
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "alerts" text;
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "free_busy_status" text;
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "invite_dtstamp" bigint;
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "is_draft" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "use_default_alerts" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "extra" text;
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "sent_uid" text;
--> statement-breakpoint
-- NULL uid (override rows) are distinct on SQLite, PostgreSQL and MySQL.
CREATE UNIQUE INDEX "calendar_events_user_uid_idx" ON "calendar_events" USING btree ("user_id","uid");
--> statement-breakpoint
CREATE TABLE "calendar_event_notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"changed_by_name" text,
	"changed_by_email" text,
	"changed_by_calendar_address" text,
	"comment" text,
	"type" text NOT NULL,
	"calendar_event_id" text NOT NULL,
	"is_draft" boolean DEFAULT false NOT NULL,
	"event_before" text,
	"event_after" text,
	"event_patch" text
);
--> statement-breakpoint
ALTER TABLE "calendar_event_notifications" ADD CONSTRAINT "calendar_event_notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "calendar_event_notifications_user_created_idx" ON "calendar_event_notifications" USING btree ("user_id","created_at");
--> statement-breakpoint
CREATE INDEX "calendar_event_notifications_event_idx" ON "calendar_event_notifications" USING btree ("calendar_event_id");
--> statement-breakpoint
CREATE TABLE "calendar_itip_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"event_id" text NOT NULL,
	"uid" text NOT NULL,
	"method" text NOT NULL,
	"recipient" text NOT NULL,
	"recurrence_id" text DEFAULT '' NOT NULL,
	"sequence" bigint DEFAULT 0 NOT NULL,
	"mailbox_id" text,
	"from_address" text,
	"subject" text,
	"text_body" text,
	"ics_body" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" bigint DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"sent_at" bigint
);
--> statement-breakpoint
ALTER TABLE "calendar_itip_outbox" ADD CONSTRAINT "calendar_itip_outbox_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "calendar_itip_outbox_user_idx" ON "calendar_itip_outbox" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX "calendar_itip_outbox_event_idx" ON "calendar_itip_outbox" USING btree ("event_id");
