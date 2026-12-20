COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_web_session_signout_attempts_created_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_web_session_signout_attempts_created_at" ON "web_session_signout_attempts" USING btree ("created_at");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
