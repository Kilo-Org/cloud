COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_impact_referral_conversions_source_touch_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_impact_referral_conversions_source_touch_id" ON "impact_referral_conversions" USING btree ("source_touch_id");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
