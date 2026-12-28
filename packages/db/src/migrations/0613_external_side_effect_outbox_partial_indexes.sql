COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_external_side_effect_outbox_delivered_purge";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_external_side_effect_outbox_delivered_purge" ON "external_side_effect_outbox" USING btree ("delivered_at") WHERE "external_side_effect_outbox"."status" = 'delivered';
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_external_side_effect_outbox_failed_purge";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_external_side_effect_outbox_failed_purge" ON "external_side_effect_outbox" USING btree ("created_at") WHERE "external_side_effect_outbox"."status" = 'failed';
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_external_side_effect_outbox_pending_operation_created_at_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_external_side_effect_outbox_pending_operation_created_at_id" ON "external_side_effect_outbox" USING btree ("operation","created_at","id") WHERE "external_side_effect_outbox"."status" = 'pending';
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
