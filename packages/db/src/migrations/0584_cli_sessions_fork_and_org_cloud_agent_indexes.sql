COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_kilo_user_forks";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_kilo_user_forks" ON "cli_sessions" USING btree ("kilo_user_id") WHERE "cli_sessions"."is_fork" = true;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_org_cloud_agent";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_org_cloud_agent" ON "cli_sessions" USING btree ("organization_id") WHERE "cli_sessions"."cloud_agent_session_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_org_cloud_agent";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_org_cloud_agent" ON "cli_sessions_v2" USING btree ("organization_id") WHERE "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
