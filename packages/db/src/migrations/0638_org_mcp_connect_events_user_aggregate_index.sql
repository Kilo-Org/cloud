COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_org_mcp_connect_events_org_identity_dec_client_user_created";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_org_mcp_connect_events_org_identity_dec_client_user_created" ON "organization_mcp_connect_events" USING btree ("organization_id","identity_key","decision","client","kilo_user_id","created_at");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
