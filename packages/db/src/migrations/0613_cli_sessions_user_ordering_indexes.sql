COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_user_updated_session";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_user_updated_session" ON "cli_sessions" USING btree ("kilo_user_id","updated_at","session_id");
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_user_created_session";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_user_created_session" ON "cli_sessions" USING btree ("kilo_user_id","created_at","session_id");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
