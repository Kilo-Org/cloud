COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_user_free_created_category";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_credit_transactions_user_free_created_category" ON "credit_transactions" USING btree ("kilo_user_id","created_at","credit_category") WHERE "credit_transactions"."is_free" = true;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_stripe_service_fee_assessments_settled_at";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_stripe_service_fee_assessments_settled_at" ON "stripe_service_fee_assessments" USING btree ("settled_at") WHERE "stripe_service_fee_assessments"."settled_at" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
