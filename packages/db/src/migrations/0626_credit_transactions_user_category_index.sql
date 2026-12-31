COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_user_category";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_credit_transactions_user_category" ON "credit_transactions" USING btree ("kilo_user_id","credit_category") WHERE "credit_transactions"."credit_category" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
