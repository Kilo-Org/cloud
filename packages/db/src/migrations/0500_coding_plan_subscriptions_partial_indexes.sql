COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_coding_plan_sub_installed_byok_key";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_coding_plan_sub_installed_byok_key" ON "coding_plan_subscriptions" USING btree ("installed_byok_key_id") WHERE "coding_plan_subscriptions"."installed_byok_key_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_coding_plan_sub_due_renewals";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_coding_plan_sub_due_renewals" ON "coding_plan_subscriptions" USING btree ("credit_renewal_at","id") WHERE "coding_plan_subscriptions"."status" IN ('active', 'past_due') AND "coding_plan_subscriptions"."cancel_at_period_end" = false;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_coding_plan_sub_due_cancel_period_end";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_coding_plan_sub_due_cancel_period_end" ON "coding_plan_subscriptions" USING btree ("current_period_end","id") WHERE "coding_plan_subscriptions"."status" = 'active' AND "coding_plan_subscriptions"."cancel_at_period_end" = true;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
