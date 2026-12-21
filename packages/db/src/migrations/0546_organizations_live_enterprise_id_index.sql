COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organizations_live_enterprise_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organizations_live_enterprise_id" ON "organizations" USING btree ("id") WHERE "organizations"."plan" = 'enterprise' AND "organizations"."deleted_at" IS NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
