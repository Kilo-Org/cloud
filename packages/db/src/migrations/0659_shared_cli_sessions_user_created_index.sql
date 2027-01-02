COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_shared_cli_sessions_user_created";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_shared_cli_sessions_user_created" ON "shared_cli_sessions" USING btree ("kilo_user_id","created_at");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
