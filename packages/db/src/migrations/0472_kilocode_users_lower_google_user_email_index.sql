COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
-- A cancelled build leaves an INVALID index under this name; drop it so a retry rebuilds it.
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_lower_google_user_email";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_lower_google_user_email" ON "kilocode_users" USING btree (lower("google_user_email"));--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;