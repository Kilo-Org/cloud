COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_auto_routing_usage_hourly_hour_btree";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_auto_routing_usage_hourly_hour_btree" ON "auto_routing_usage_hourly" USING btree ("hour");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
