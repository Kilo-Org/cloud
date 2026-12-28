COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_org_visible_created_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_credit_transactions_org_visible_created_id" ON "credit_transactions" USING btree ("organization_id","created_at","id") WHERE "credit_transactions"."organization_id" IS NOT NULL AND ("credit_transactions"."credit_category" IS NULL OR "credit_transactions"."credit_category" NOT LIKE 'kpo:consumption:%');--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
