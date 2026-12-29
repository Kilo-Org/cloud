COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_worktree_org_verified_pr_updated";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_worktree_org_verified_pr_updated" ON "cli_sessions_v2" USING btree ("cloud_agent_worktree_id","organization_id","updated_at" DESC NULLS FIRST) WHERE "cli_sessions_v2"."cloud_agent_worktree_id" IS NOT NULL AND "cli_sessions_v2"."pr_url" IS NOT NULL AND "cli_sessions_v2"."pr_number" IS NOT NULL AND "cli_sessions_v2"."pr_link_verified_at" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
