COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_internal_read_proxy_revocations_pending_attempt_created";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_internal_read_proxy_revocations_pending_attempt_created" ON "internal_read_proxy_revocations" USING btree ("attempt_count","created_at") WHERE "internal_read_proxy_revocations"."delivered_at" IS NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
