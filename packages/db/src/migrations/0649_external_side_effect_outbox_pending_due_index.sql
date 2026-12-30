COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_external_side_effect_outbox_pending_due";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_external_side_effect_outbox_pending_due" ON "external_side_effect_outbox" USING btree ("operation",coalesce("next_attempt_at", '-infinity'::timestamptz),"created_at","id") WHERE "external_side_effect_outbox"."status" = 'pending';
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
