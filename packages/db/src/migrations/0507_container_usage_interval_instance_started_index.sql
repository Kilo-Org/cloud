COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_container_usage_interval_instance_started";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_container_usage_interval_instance_started" ON "container_usage_interval" USING btree ("instance_id","started_at" DESC NULLS FIRST);--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
