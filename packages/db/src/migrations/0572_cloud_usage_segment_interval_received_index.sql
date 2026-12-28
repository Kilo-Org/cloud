COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_container_usage_segment_interval_received";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_container_usage_segment_interval_received" ON "container_usage_segment" USING btree ("interval_id","received_at");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
