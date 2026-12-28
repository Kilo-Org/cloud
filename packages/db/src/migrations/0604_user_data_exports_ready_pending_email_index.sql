COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_data_exports_ready_pending_email";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_data_exports_ready_pending_email" ON "user_data_exports" USING btree ("completed_at","id") WHERE "user_data_exports"."status" = 'ready' AND "user_data_exports"."email_status" = 'pending';
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_data_exports_ready_sending_email";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_data_exports_ready_sending_email" ON "user_data_exports" USING btree ("completed_at","id") WHERE "user_data_exports"."status" = 'ready' AND "user_data_exports"."email_status" = 'sending';
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
