-- iTIP outbox state machine columns, shared content rows, reply revisions, the sent UID on events and retry scan index.
-- One row per (event, uid, method, recipient, recurrence_id, sequence, content hash, revision):
-- the deterministic primary key "id" is that key (calendarOutboxId); duplicate planning is a no-op and
-- a newer row with equal or higher sequence for the same event/recipient/occurrence supersedes older pending rows.
-- Subject, text and ICS live once per change in calendar_itip_outbox_content (referenced by content_id);
-- outbox rows hold only recipient-specific fields.
-- Backup decision: calendar_itip_outbox and calendar_itip_outbox_content are queue state, not derived; both are
-- listed in calendar mailflare.tables and backed up/restored. Finished rows are purged after 7 days together with
-- unreferenced content; pending rows expire after 48 hours and the iCloud token is never written into a row.
ALTER TABLE "calendar_itip_outbox" ADD COLUMN "next_attempt_at" bigint;
--> statement-breakpoint
ALTER TABLE "calendar_itip_outbox" ADD COLUMN "claimed_at" bigint;
--> statement-breakpoint
ALTER TABLE "calendar_itip_outbox" ADD COLUMN "revision" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "calendar_itip_outbox" ADD COLUMN "content_id" text;
--> statement-breakpoint
CREATE TABLE "calendar_itip_outbox_content" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"event_id" text NOT NULL,
	"subject" text,
	"text_body" text,
	"ics_body" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "calendar_itip_outbox_content" ADD CONSTRAINT "calendar_itip_outbox_content_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "calendar_itip_outbox_pending_idx" ON "calendar_itip_outbox" USING btree ("status", "next_attempt_at");
--> statement-breakpoint
CREATE INDEX "calendar_itip_outbox_content_idx" ON "calendar_itip_outbox" USING btree ("content_id");
--> statement-breakpoint
CREATE INDEX "calendar_itip_outbox_content_user_idx" ON "calendar_itip_outbox_content" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX "calendar_itip_outbox_content_event_idx" ON "calendar_itip_outbox_content" USING btree ("event_id");
