COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_profile_activity";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_profile_activity" ON "cli_sessions_v2" USING btree ("profile_id",coalesce("last_activity_at", "created_at") DESC) WHERE "cli_sessions_v2"."profile_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_agent_env_profile_repo_bindings_user_repo";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_agent_env_profile_repo_bindings_user_repo" ON "agent_environment_profile_repo_bindings" USING btree ("owned_by_user_id","repo_full_name") WHERE "agent_environment_profile_repo_bindings"."owned_by_user_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_agent_env_profile_repo_bindings_org_repo";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_agent_env_profile_repo_bindings_org_repo" ON "agent_environment_profile_repo_bindings" USING btree ("owned_by_organization_id","repo_full_name") WHERE "agent_environment_profile_repo_bindings"."owned_by_organization_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_agent_env_profile_repo_bindings_profile_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_agent_env_profile_repo_bindings_profile_id" ON "agent_environment_profile_repo_bindings" USING btree ("profile_id");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
