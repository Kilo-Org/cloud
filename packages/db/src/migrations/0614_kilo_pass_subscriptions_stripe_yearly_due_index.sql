COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilo_pass_subscriptions_stripe_yearly_due";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilo_pass_subscriptions_stripe_yearly_due" ON "kilo_pass_subscriptions" USING btree ("next_yearly_issue_at") WHERE "kilo_pass_subscriptions"."cadence" = 'yearly' AND "kilo_pass_subscriptions"."status" IN ('active', 'paused') AND "kilo_pass_subscriptions"."payment_provider" = 'stripe' AND "kilo_pass_subscriptions"."stripe_subscription_id" IS NOT NULL AND "kilo_pass_subscriptions"."next_yearly_issue_at" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
