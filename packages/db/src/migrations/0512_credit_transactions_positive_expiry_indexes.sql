COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_user_positive_expiry";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_credit_transactions_user_positive_expiry" ON "credit_transactions" USING btree ("kilo_user_id","expiry_date","id") WHERE "credit_transactions"."organization_id" IS NULL AND "credit_transactions"."amount_microdollars" > 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_org_positive_expiry";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_credit_transactions_org_positive_expiry" ON "credit_transactions" USING btree ("organization_id","expiry_date","id") WHERE "credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."amount_microdollars" > 0;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
