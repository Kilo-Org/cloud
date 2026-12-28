COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_operation_ledgers_hosted_delete_due";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_operation_ledgers_hosted_delete_due" ON "operation_ledgers" USING btree ("lease_expires_at","kilo_user_id","operation_key") WHERE "operation_ledgers"."domain" = 'session' AND "operation_ledgers"."intent" = 'delete_hosted_session' AND "operation_ledgers"."status" IN ('admitted', 'reconcile_pending');--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
