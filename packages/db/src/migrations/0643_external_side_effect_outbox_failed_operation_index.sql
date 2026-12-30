COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_external_side_effect_outbox_failed_operation";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_external_side_effect_outbox_failed_operation" ON "external_side_effect_outbox" USING btree ("operation") WHERE "external_side_effect_outbox"."status" = 'failed';
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
