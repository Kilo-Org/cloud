COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_session_closed_turns_org_page";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_session_closed_turns_org_page" ON "session_closed_turns" USING btree ("organization_id","session_id","kilo_user_id","turn_message_id");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
