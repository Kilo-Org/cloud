COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_web_session_revoked_sessions_kilo_user_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_web_session_revoked_sessions_kilo_user_id" ON "web_session_revoked_sessions" USING btree ("kilo_user_id");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
