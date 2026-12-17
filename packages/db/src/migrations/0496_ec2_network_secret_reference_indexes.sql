COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_environment_vars_aws_ssm_parameter";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_environment_vars_aws_ssm_parameter" ON "cloud_agent_environment_vars" USING btree (substring("value" from '/kilo/[0-9a-f-]{36}/secrets/[0-9a-f-]{36}')) WHERE "cloud_agent_environment_vars"."is_secret" = true;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_env_setup_runs_previous_aws_ssm_parameters";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_env_setup_runs_previous_aws_ssm_parameters" ON "cloud_agent_environment_setup_runs" USING gin ((('[' || substr(regexp_replace(regexp_replace(coalesce(("data" -> 'previous_configuration' -> 'vars')::text, '') || ' /kilo/00000000-0000-0000-0000-000000000000/secrets/00000000-0000-0000-0000-000000000000', '(?:.|\n)*?(/kilo/[0-9a-f-]{36}/secrets/[0-9a-f-]{36})', ',"\1"', 'g'), ',"/kilo/00000000-0000-0000-0000-000000000000/secrets/00000000-0000-0000-0000-000000000000"$', ''), 2) || ']')::jsonb)) WHERE jsonb_typeof("cloud_agent_environment_setup_runs"."data" -> 'previous_configuration') = 'object';--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
