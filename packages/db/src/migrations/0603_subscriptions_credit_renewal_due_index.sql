COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kiloclaw_subscriptions_credit_renewal_due";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kiloclaw_subscriptions_credit_renewal_due" ON "kiloclaw_subscriptions" USING btree ("credit_renewal_at","id") WHERE "kiloclaw_subscriptions"."payment_source" = 'credits' AND "kiloclaw_subscriptions"."stripe_subscription_id" IS NULL AND "kiloclaw_subscriptions"."transferred_to_subscription_id" IS NULL AND "kiloclaw_subscriptions"."status" IN ('active', 'past_due') AND "kiloclaw_subscriptions"."credit_renewal_at" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
