COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_operation_ledgers_session_create_cloud_session_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_operation_ledgers_session_create_cloud_session_id" ON "operation_ledgers" USING btree ("kilo_user_id",("canonical_result"->>'cloudAgentSessionId')) WHERE "operation_ledgers"."domain" = 'session' AND "operation_ledgers"."intent" = 'create_cloud' AND "operation_ledgers"."canonical_result"->>'cloudAgentSessionId' IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;