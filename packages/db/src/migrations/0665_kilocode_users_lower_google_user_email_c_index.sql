COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_lower_google_user_email_c";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_lower_google_user_email_c" ON "kilocode_users" USING btree (lower("google_user_email") COLLATE "C");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
