COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_email_domain_backfill";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_email_domain_backfill" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."email_domain" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %'));--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_blocked_at_backfill";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_blocked_at_backfill" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND NOT ("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %');--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_blocked_user_pepper_backfill";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_blocked_user_pepper_backfill" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_safety_identifiers_backfill";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_safety_identifiers_backfill" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."openrouter_upstream_safety_identifier" IS NULL OR "kilocode_users"."openrouter_downstream_safety_identifier" IS NULL OR "kilocode_users"."vercel_downstream_safety_identifier" IS NULL;--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
