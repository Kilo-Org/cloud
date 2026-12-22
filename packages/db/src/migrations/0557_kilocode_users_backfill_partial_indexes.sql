COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_missing_normalized_email";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_missing_normalized_email" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."normalized_email" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %'));--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_missing_email_domain";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_missing_email_domain" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."email_domain" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %'));--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_missing_blocked_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_missing_blocked_at" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %'));--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_missing_blocked_user_pepper";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_missing_blocked_user_pepper" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;