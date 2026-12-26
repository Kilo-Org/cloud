COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organizations_live_non_oss_name_trgm";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organizations_live_non_oss_name_trgm" ON "organizations" USING gin ("name" gin_trgm_ops) WHERE "organizations"."deleted_at" IS NULL AND "organizations"."settings"->>'oss_sponsorship_tier' IS NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
