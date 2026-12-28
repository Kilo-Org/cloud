COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_worktrees_deletion_in_flight";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_worktrees_deletion_in_flight" ON "cloud_agent_worktrees" USING btree ("deletion_started_at") WHERE "cloud_agent_worktrees"."deletion_started_at" IS NOT NULL AND "cloud_agent_worktrees"."deletion_completed_at" IS NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_worktrees_active_owner_created";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_worktrees_active_owner_created" ON "cloud_agent_worktrees" USING btree ("kilo_user_id","organization_id","created_at" DESC NULLS FIRST,"worktree_id" DESC NULLS FIRST) WHERE "cloud_agent_worktrees"."deletion_completed_at" IS NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
