COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_category_free_created";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_credit_transactions_category_free_created" ON "credit_transactions" USING btree ("credit_category","created_at" DESC NULLS FIRST) WHERE "credit_transactions"."is_free" = true;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
