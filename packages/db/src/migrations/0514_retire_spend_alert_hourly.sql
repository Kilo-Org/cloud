COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_microdollar_usage_created_at_rollup";--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DROP TABLE IF EXISTS "spend_alert_hourly";--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
