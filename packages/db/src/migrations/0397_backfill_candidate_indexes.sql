COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_missing_blocked_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_missing_blocked_at" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND NOT ("kilocode_users"."blocked_reason" like 'soft-deleted at %' OR "kilocode_users"."blocked_reason" like 'deletion-in-progress at %');--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_missing_api_token_pepper";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_missing_api_token_pepper" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_missing_safety_identifiers";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_missing_safety_identifiers" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."openrouter_upstream_safety_identifier" IS NULL OR "kilocode_users"."openrouter_downstream_safety_identifier" IS NULL OR "kilocode_users"."vercel_downstream_safety_identifier" IS NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
