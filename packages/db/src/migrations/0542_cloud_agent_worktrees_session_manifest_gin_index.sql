COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_worktrees_session_manifest_gin";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_worktrees_session_manifest_gin" ON "cloud_agent_worktrees" USING gin ("session_manifest" jsonb_path_ops) WHERE "cloud_agent_worktrees"."deletion_started_at" IS NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
