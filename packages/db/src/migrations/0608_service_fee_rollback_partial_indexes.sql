COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_stripe_service_fee_assessments_rollback_candidates";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_stripe_service_fee_assessments_rollback_candidates" ON "stripe_service_fee_assessments" USING btree ("created_at","assessment_key") WHERE "stripe_service_fee_assessments"."outcome" = 'charged' AND "stripe_service_fee_assessments"."settled_at" IS NOT NULL AND "stripe_service_fee_assessments"."charged_fee_minor" > 0 AND ("stripe_service_fee_assessments"."charged_fee_minor" - "stripe_service_fee_assessments"."refunded_fee_minor" - "stripe_service_fee_assessments"."disputed_fee_minor") > 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_stripe_service_fee_assessments_unsettled_charged";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_stripe_service_fee_assessments_unsettled_charged" ON "stripe_service_fee_assessments" USING btree ("created_at") WHERE "stripe_service_fee_assessments"."outcome" = 'charged' AND "stripe_service_fee_assessments"."settled_at" IS NULL AND "stripe_service_fee_assessments"."charged_fee_minor" > 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_service_fee_rollback_refunds_pending_updated_at";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_service_fee_rollback_refunds_pending_updated_at" ON "service_fee_rollback_refunds" USING btree ("updated_at") WHERE "service_fee_rollback_refunds"."status" = 'pending';
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
