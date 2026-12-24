COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_env_setup_runs_open_user_created";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_env_setup_runs_open_user_created" ON "cloud_agent_environment_setup_runs" USING btree ("owned_by_user_id","created_at") WHERE "cloud_agent_environment_setup_runs"."status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict', 'failed');--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_env_setup_runs_open_org_created";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_env_setup_runs_open_org_created" ON "cloud_agent_environment_setup_runs" USING btree ("owned_by_organization_id","created_at") WHERE "cloud_agent_environment_setup_runs"."status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict', 'failed');--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
