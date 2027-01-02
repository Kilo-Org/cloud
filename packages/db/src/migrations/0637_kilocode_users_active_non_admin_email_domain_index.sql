COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_active_non_admin_email_domain_email";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_active_non_admin_email_domain_email" ON "kilocode_users" USING btree ("email_domain","google_user_email") WHERE "kilocode_users"."blocked_at" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR "kilocode_users"."blocked_reason" = '') AND "kilocode_users"."is_admin" = false;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
