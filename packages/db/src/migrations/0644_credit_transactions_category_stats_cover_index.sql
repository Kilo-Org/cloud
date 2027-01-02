COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_category_stats_cover";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_credit_transactions_category_stats_cover" ON "credit_transactions" USING btree ("credit_category","kilo_user_id","created_at","amount_microdollars");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
