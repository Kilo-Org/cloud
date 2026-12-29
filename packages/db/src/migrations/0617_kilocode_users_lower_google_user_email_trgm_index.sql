COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_lower_google_user_email_trgm";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_lower_google_user_email_trgm" ON "kilocode_users" USING gin (lower("google_user_email") gin_trgm_ops);
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
