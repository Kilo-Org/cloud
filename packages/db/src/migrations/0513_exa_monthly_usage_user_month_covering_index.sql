COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_exa_monthly_usage_user_month_covering";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_exa_monthly_usage_user_month_covering" ON "exa_monthly_usage" USING btree ("kilo_user_id","month","total_cost_microdollars","free_allowance_microdollars");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;