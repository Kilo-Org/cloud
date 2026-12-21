COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_worktrees_live_organization";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_worktrees_live_organization" ON "cloud_agent_worktrees" USING btree ("organization_id") WHERE "cloud_agent_worktrees"."deletion_started_at" IS NULL AND "cloud_agent_worktrees"."deletion_completed_at" IS NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_worktrees_live_user";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_worktrees_live_user" ON "cloud_agent_worktrees" USING btree ("kilo_user_id","organization_id") WHERE "cloud_agent_worktrees"."deletion_started_at" IS NULL AND "cloud_agent_worktrees"."deletion_completed_at" IS NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_standalone_organization";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_standalone_organization" ON "cli_sessions_v2" USING btree ("organization_id") WHERE "cli_sessions_v2"."cloud_agent_worktree_id" IS NULL AND "cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_standalone_user";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_standalone_user" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id") WHERE "cli_sessions_v2"."cloud_agent_worktree_id" IS NULL AND "cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
