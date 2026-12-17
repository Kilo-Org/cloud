COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_pr_watch_activity_watch_delivery";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_pr_watch_activity_watch_delivery" ON "cloud_agent_pr_watch_activity" USING btree ("watch_id","delivery_id") WHERE "cloud_agent_pr_watch_activity"."delivery_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
