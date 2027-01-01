COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_user_updated_ms_session";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_user_updated_ms_session" ON "cli_sessions_v2" USING btree ("kilo_user_id",date_bin('1 millisecond', "updated_at", '1970-01-01 00:00:00+00'::timestamptz),"session_id") WHERE "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL AND "cli_sessions_v2"."parent_session_id" IS NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
