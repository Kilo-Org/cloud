COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_pending_uploads_user_pending";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_pending_uploads_user_live";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_pending_uploads_user_live" ON "cloud_agent_pending_uploads" USING btree ("kilo_user_id") WHERE "cloud_agent_pending_uploads"."status" IN ('pending', 'released');--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
