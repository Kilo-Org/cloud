COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_user_paid_positive_created_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_credit_transactions_user_paid_positive_created_id" ON "credit_transactions" USING btree ("kilo_user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "credit_transactions"."organization_id" IS NULL AND "credit_transactions"."is_free" = false AND "credit_transactions"."amount_microdollars" > 0;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
