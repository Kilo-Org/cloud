COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_claude_billing_connections_created_by_removed";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_claude_billing_connections_created_by_removed" ON "claude_billing_connections" USING btree ("created_by") WHERE "claude_billing_connections"."status" = 'removed';
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
