COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "cli_session_retirements_erase_null_tree";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "cli_session_retirements_erase_null_tree" ON "cli_session_retirements" USING btree ("kilo_user_id","erase_root_session_id") WHERE "cli_session_retirements"."erase_after" IS NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
