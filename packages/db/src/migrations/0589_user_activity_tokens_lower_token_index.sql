COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_activity_tokens_lower_token";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_activity_tokens_lower_token" ON "user_activity_tokens" USING btree (lower("token"));--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
