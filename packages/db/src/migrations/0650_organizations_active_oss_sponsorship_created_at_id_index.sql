COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organizations_active_oss_sponsorship_created_at_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organizations_active_oss_sponsorship_created_at_id" ON "organizations" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "organizations"."settings"->>'oss_sponsorship_tier' IS NOT NULL AND "organizations"."deleted_at" IS NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
