COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_data_exports_pending_notifications";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_data_exports_pending_notifications" ON "user_data_exports" USING btree ("completed_at","id") WHERE "user_data_exports"."status" = 'ready' AND "user_data_exports"."email_status" IN ('pending', 'sending') AND "user_data_exports"."email_attempt_count" < 4;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
