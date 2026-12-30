COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_user_org_updated";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_user_org_updated" ON "cli_sessions" USING btree ("kilo_user_id","organization_id","updated_at" DESC NULLS FIRST);
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_user_org_created";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_user_org_created" ON "cli_sessions" USING btree ("kilo_user_id","organization_id","created_at" DESC NULLS FIRST);
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_user_org_updated";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_user_org_updated" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id","updated_at" DESC NULLS FIRST);
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_user_org_created";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_user_org_created" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id","created_at" DESC NULLS FIRST);
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
