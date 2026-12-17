COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_environment_vars_aws_ssm_parameter";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_environment_vars_aws_ssm_parameter" ON "cloud_agent_environment_vars" USING btree (("value"::jsonb -> 'aws' ->> 'parameter')) WHERE "cloud_agent_environment_vars"."is_secret" = true AND "cloud_agent_environment_vars"."value" LIKE '{"aws":%';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_env_setup_runs_prev_config_aws_ssm_parameters";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_env_setup_runs_prev_config_aws_ssm_parameters" ON "cloud_agent_environment_setup_runs" USING gin (("data" -> 'previous_configuration' -> 'awsSsmParameters'));--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_env_setup_runs_legacy_prev_config";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_env_setup_runs_legacy_prev_config" ON "cloud_agent_environment_setup_runs" USING btree ("id") WHERE "cloud_agent_environment_setup_runs"."data" -> 'previous_configuration' IS NOT NULL AND jsonb_typeof("cloud_agent_environment_setup_runs"."data" -> 'previous_configuration') = 'object' AND NOT (("cloud_agent_environment_setup_runs"."data" -> 'previous_configuration') ? 'awsSsmParameters');--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
