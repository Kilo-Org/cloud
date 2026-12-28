COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_worktrees_org_git_url_branch_live";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_worktrees_org_git_url_branch_live" ON "cloud_agent_worktrees" USING btree ("organization_id","git_url","git_branch") WHERE "cloud_agent_worktrees"."organization_id" IS NOT NULL AND "cloud_agent_worktrees"."git_url" IS NOT NULL AND "cloud_agent_worktrees"."git_branch" IS NOT NULL AND "cloud_agent_worktrees"."deletion_started_at" IS NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_worktrees_user_git_url_branch_live";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_worktrees_user_git_url_branch_live" ON "cloud_agent_worktrees" USING btree ("kilo_user_id","git_url","git_branch") WHERE "cloud_agent_worktrees"."organization_id" IS NULL AND "cloud_agent_worktrees"."git_url" IS NOT NULL AND "cloud_agent_worktrees"."git_branch" IS NOT NULL AND "cloud_agent_worktrees"."deletion_started_at" IS NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
