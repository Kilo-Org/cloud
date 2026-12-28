COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_env_setup_runs_previous_config_aws_parameters";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_env_setup_runs_previous_config_aws_parameters" ON "cloud_agent_environment_setup_runs" USING gin (array_remove(string_to_array(regexp_replace(regexp_replace(regexp_replace(jsonb_path_query_array("data"->'previous_configuration'->'vars', '$[*] ? (@.isSecret == true).value'::jsonpath)::text, '(/kilo/[0-9a-f-]{36}/secrets/[0-9a-f-]{36})', chr(1) || '\1' || chr(1), 'g'), '(' || chr(1) || '[^' || chr(1) || ']*' || chr(1) || ')[^' || chr(1) || ']*', '\1', 'g'), '^[^' || chr(1) || ']*', ''), chr(1)), '')) WHERE "cloud_agent_environment_setup_runs"."data"->>'previous_configuration' IS NOT NULL AND jsonb_typeof("cloud_agent_environment_setup_runs"."data"->'previous_configuration'->'vars') = 'array';
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_environment_vars_aws_parameter";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_environment_vars_aws_parameter" ON "cloud_agent_environment_vars" USING btree (substring("value" FROM '"parameter"[[:space:]]*:[[:space:]]*"(/kilo/[0-9a-f-]{36}/secrets/[0-9a-f-]{36})"')) WHERE "cloud_agent_environment_vars"."is_secret" = true AND "cloud_agent_environment_vars"."delivery" = 'network' AND substring("cloud_agent_environment_vars"."value" FROM '"parameter"[[:space:]]*:[[:space:]]*"(/kilo/[0-9a-f-]{36}/secrets/[0-9a-f-]{36})"') IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
