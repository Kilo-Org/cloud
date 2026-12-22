COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "cli_session_retirements_pending_user_due";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "cli_session_retirements_pending_user_due" ON "cli_session_retirements" USING btree ("kilo_user_id","erase_after","session_id") WHERE "cli_session_retirements"."erase_after" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
