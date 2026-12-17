COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_claude_billing_connections_kilo_user_id_organization_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_claude_billing_connections_kilo_user_id_organization_id" ON "claude_billing_connections" USING btree ("kilo_user_id","organization_id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_claude_billing_connections_organization_id_kilo_user_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_claude_billing_connections_organization_id_kilo_user_id" ON "claude_billing_connections" USING btree ("organization_id","kilo_user_id");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
