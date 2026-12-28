COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_coding_plan_sub_user_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_coding_plan_sub_user_id" ON "coding_plan_subscriptions" USING btree ("user_id");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
