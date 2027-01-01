COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_stripe_early_fraud_warning_cases_warning_created_order";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_stripe_early_fraud_warning_cases_warning_created_order" ON "stripe_early_fraud_warning_cases" USING btree ("warning_created_at" DESC NULLS LAST,"created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_stripe_dispute_cases_status_due_order";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_stripe_dispute_cases_status_due_order" ON "stripe_dispute_cases" USING btree ("status","evidence_due_by","stripe_created_at" DESC NULLS FIRST,"created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
