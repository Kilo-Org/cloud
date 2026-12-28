COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_impact_referrals_referrer_product_created_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_impact_referrals_referrer_product_created_id" ON "impact_referrals" USING btree ("referrer_user_id","product","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
