COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_cloud_agent_code_reviews_org_created_at_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_cloud_agent_code_reviews_org_created_at_id" ON "cloud_agent_code_reviews" USING btree ("owned_by_organization_id","created_at" DESC NULLS FIRST,"id") WHERE "cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_cloud_agent_code_reviews_user_created_at_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_cloud_agent_code_reviews_user_created_at_id" ON "cloud_agent_code_reviews" USING btree ("owned_by_user_id","created_at" DESC NULLS FIRST,"id") WHERE "cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
