COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_operation_ledgers_code_review_operation_key";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_operation_ledgers_code_review_operation_key" ON "operation_ledgers" USING btree ("operation_key") WHERE "operation_ledgers"."domain" = 'code_review';--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
