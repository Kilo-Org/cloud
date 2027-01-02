COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_referral_code_usages_referring_created_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_referral_code_usages_referring_created_id" ON "referral_code_usages" USING btree ("referring_kilo_user_id","created_at","id");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
