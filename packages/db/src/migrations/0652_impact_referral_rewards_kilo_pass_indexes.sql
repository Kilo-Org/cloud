COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_impact_referral_rewards_kilo_pass_expirable";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_impact_referral_rewards_kilo_pass_expirable" ON "impact_referral_rewards" USING btree ("product","reward_kind","status","expires_at") WHERE "impact_referral_rewards"."status" IN ('pending', 'earned') AND "impact_referral_rewards"."applied_at" IS NULL AND "impact_referral_rewards"."consumed_kilo_pass_issuance_id" IS NULL AND "impact_referral_rewards"."expires_at" IS NOT NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_impact_referral_rewards_kilo_pass_redeemable_order";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_impact_referral_rewards_kilo_pass_redeemable_order" ON "impact_referral_rewards" USING btree ("earned_at","created_at") WHERE "impact_referral_rewards"."product" = 'kilo_pass' AND "impact_referral_rewards"."reward_kind" = 'kilo_pass_bonus' AND "impact_referral_rewards"."status" IN ('pending', 'earned', 'applied') AND "impact_referral_rewards"."reward_amount_usd" > 0;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
