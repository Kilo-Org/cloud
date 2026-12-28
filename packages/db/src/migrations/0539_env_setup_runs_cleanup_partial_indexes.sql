COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_env_setup_runs_abandon_due";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_env_setup_runs_abandon_due" ON "cloud_agent_environment_setup_runs" USING btree ("updated_at") WHERE "cloud_agent_environment_setup_runs"."status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict');--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_env_setup_runs_open_without_draft";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_env_setup_runs_open_without_draft" ON "cloud_agent_environment_setup_runs" USING btree ("id") WHERE "cloud_agent_environment_setup_runs"."status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict', 'failed') AND "cloud_agent_environment_setup_runs"."draft_environment_id" IS NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_env_setup_runs_stale_draft_due";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_env_setup_runs_stale_draft_due" ON "cloud_agent_environment_setup_runs" USING btree ("updated_at") WHERE "cloud_agent_environment_setup_runs"."status" IN ('cancelled', 'failed', 'reverted') AND "cloud_agent_environment_setup_runs"."draft_environment_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_env_setup_runs_previous_config_due";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_env_setup_runs_previous_config_due" ON "cloud_agent_environment_setup_runs" USING btree ("completed_at") WHERE "cloud_agent_environment_setup_runs"."status" = 'published' AND "cloud_agent_environment_setup_runs"."data"->>'previous_configuration' IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
