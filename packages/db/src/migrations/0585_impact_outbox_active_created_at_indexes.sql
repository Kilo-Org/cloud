COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_impact_advocate_reward_redemptions_active_created_at_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_impact_advocate_reward_redemptions_active_created_at_id" ON "impact_advocate_reward_redemptions" USING btree ("created_at","id") WHERE "impact_advocate_reward_redemptions"."state" IN ('queued', 'retrying');--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_impact_conversion_reports_active_created_at_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_impact_conversion_reports_active_created_at_id" ON "impact_conversion_reports" USING btree ("created_at","id") WHERE "impact_conversion_reports"."state" IN ('queued', 'retrying');--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
