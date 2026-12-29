COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_credit_event_outbox_pending_due";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_bouncer_credit_event_outbox_pending_due" ON "bouncer_credit_event_outbox" USING btree (coalesce("next_attempt_at", '-infinity'::timestamptz),"created_at","id") WHERE "bouncer_credit_event_outbox"."status" = 'pending';
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
