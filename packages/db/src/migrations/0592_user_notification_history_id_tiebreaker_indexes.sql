COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_notification_history_user_created_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_notification_history_user_created_id" ON "user_notification_history" USING btree ("user_id","created_at","id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_notification_history_user_category_created_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_notification_history_user_category_created_id" ON "user_notification_history" USING btree ("user_id","category","created_at","id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_notification_history_created_at_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_notification_history_created_at_id" ON "user_notification_history" USING btree ("created_at","id");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
