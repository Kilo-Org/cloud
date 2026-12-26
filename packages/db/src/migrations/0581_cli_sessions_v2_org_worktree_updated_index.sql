COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_org_worktree_updated";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_org_worktree_updated" ON "cli_sessions_v2" USING btree ("organization_id","cloud_agent_worktree_id","updated_at") WHERE "cli_sessions_v2"."organization_id" IS NOT NULL AND "cli_sessions_v2"."cloud_agent_worktree_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
