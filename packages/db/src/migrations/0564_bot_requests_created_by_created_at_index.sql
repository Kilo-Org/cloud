COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_bot_requests_created_by_created_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_bot_requests_created_by_created_at" ON "bot_requests" USING btree ("created_by","created_at");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
