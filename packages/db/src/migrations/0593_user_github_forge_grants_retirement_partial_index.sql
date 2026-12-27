COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_user_github_forge_grants_retirement_queued";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_user_github_forge_grants_retirement_queued" ON "user_github_forge_grants" USING btree ("environment","next_retire_attempt_at","grant_id") WHERE "user_github_forge_grants"."next_retire_attempt_at" < 'infinity'::timestamptz;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
